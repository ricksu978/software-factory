// Step definitions for features/pbi-1280-restart-goes-ahead-on-scripts-only-package-json-change.feature.
//
// "The restart checks the change" runs the real restart, `node .claude/skills/watch-floor/watch-floor.mjs --restart`,
// in a scratch git repo against a fake Floor, and records its output, its exit code and what it posted.
//
// The scratch repo is a clone of a bare `origin`. Its commits carry the scenario's names ("aaa111", "bbb222", ...),
// which map to real SHAs once built. "aaa111" holds a base package.json, web/package.json, both lock files, two files
// under aspire-apphost/ and two source files. Each later commit on the way to origin/main applies the changes its
// Givens name, and touches CHANGES.md so it is never empty. The commits are pushed to origin's main, and the checkout
// is put back on "aaa111", the commit the services run, so the restart's fetch finds origin/main ahead of it.
//
// The fake Floor is the BFF and Keycloak in one HTTP server: GET /auth/login answers a Keycloak-like sign-in form,
// whose POST sets the `factory_session` cookie. GET /bff/v1/floor shows the "restart needed" prompt, `cellImage.restart`
// at origin/main and `cellImage.started` at "aaa111", with no Prepare restart in force. POST /bff/v1/overrides records
// what is posted. Once a Prepare restart is posted, the Floor shows none in force, as though it were cleared at once,
// so a restart that gets past its checks ends on its drain's STOP line without touching Aspire.
//
// "The restart stops before posting anything" is a STOP line and no POST to /bff/v1/overrides. "The restart's line" is
// its first STOP line. "Doesn't stop at the check" is a posted Prepare restart with no STOP line before it.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const WATCH = join(process.cwd(), ".claude", "skills", "watch-floor", "watch-floor.mjs");
const long = { timeout: 120_000 };

type Json = Record<string, unknown> & { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
type Change = { json: Array<{ path: string; edit: (o: Json) => void }>; raw: Map<string, string>; files: string[] };
type Run = { code: number | null; out: string; posts: unknown[] };
type Ctx = {
  prompt: boolean;
  restartInForce: boolean;
  services?: string;
  tip?: string;
  chain: string[];
  base: Map<string, string>; // raw text of a file at the commit the services run, in place of the base
  changes: Map<string, Change>;
  dir?: string;
  server?: Server;
  run?: Run;
  shas?: Map<string, string>;
};

function ctx(world: object): Ctx {
  const w = world as { pbi1280?: Ctx };
  w.pbi1280 ??= { prompt: false, restartInForce: false, chain: [], base: new Map(), changes: new Map() };
  return w.pbi1280;
}

function change(world: object, commit: string): Change {
  const c = ctx(world);
  let ch = c.changes.get(commit);
  if (!ch) { ch = { json: [], raw: new Map(), files: [] }; c.changes.set(commit, ch); }
  return ch;
}

/** Asserts the scratch repo has the file. */
function baseFile(path: string): void {
  assert.ok(Object.hasOwn(BASE_FILES, path), `the scratch repo has no file ${path}`);
}

/** Asserts the scratch repo has the file as JSON, and answers its base object. */
function baseJson(path: string): Json {
  baseFile(path);
  const o = BASE_FILES[path];
  assert.ok(typeof o === "object", `${path} isn't a JSON file in the scratch repo`);
  return o;
}

/** Asserts the commit is one on the way to origin/main. */
function onChain(world: object, commit: string): void {
  const c = ctx(world);
  assert.ok(c.chain.includes(commit), `commit ${commit} isn't on the way from ${c.services} to origin/main (${c.chain.join(", ") || "none"})`);
}

function editJson(world: object, commit: string, path: string, edit: (o: Json) => void): void {
  change(world, commit).json.push({ path, edit });
}

After({ tags: "@pbi-1280" }, async function () {
  const c = ctx(this);
  if (c.server) await new Promise<void>((ok) => c.server!.close(() => ok()));
  if (c.dir) rmSync(c.dir, { recursive: true, force: true });
});

const BASE_FILES: Record<string, Json | string> = {
  "package.json": {
    name: "scratch", private: true, type: "module",
    scripts: { test: "node --test", build: "node build.ts", "old-build": "node old-build.ts" },
    dependencies: { zod: "4.1.0", yaml: "2.9.1" },
    devDependencies: { typescript: "5.9.0" },
  },
  "package-lock.json": { name: "scratch", lockfileVersion: 3, requires: true, packages: {} },
  "web/package.json": {
    name: "scratch-web", private: true, type: "module",
    scripts: { build: "vite build", dev: "vite" },
    dependencies: { react: "19.1.0", "react-dom": "19.1.0" },
  },
  "web/package-lock.json": { name: "scratch-web", lockfileVersion: 3, requires: true, packages: {} },
  "aspire-apphost/apphost.mts": "// the AppHost\nexport {};\n",
  "aspire-apphost/keycloak/factory-realm.json": { realm: "factory", users: [] },
  "src/worker/poller.ts": "export const poll = 1;\n",
  "src/scheduler/scheduler.ts": "export const schedule = 1;\n",
  "CHANGES.md": "# changes\n",
};

/** A git environment of the scenario's own: no GIT_* from whoever runs the suite, and no global or system config. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return {
    ...env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
}

/** Builds the scratch repo. Answers the checkout's path, the SHA of each named commit, and the environment to run in. */
function buildRepo(c: Ctx): { work: string; shas: Map<string, string>; env: NodeJS.ProcessEnv } {
  assert.ok(c.services, "no commit the services run");
  const dir = mkdtempSync(join(tmpdir(), "pbi-1280-"));
  c.dir = dir;
  const home = join(dir, "home");
  mkdirSync(home);
  writeFileSync(join(home, "gitconfig"), "");
  const env = gitEnv(home);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, work);
  git(work, "checkout", "-q", "-B", "main");

  const objs = new Map<string, Json>();
  const write = (path: string, text: string) => { mkdirSync(dirname(join(work, path)), { recursive: true }); writeFileSync(join(work, path), text); };
  const json = (o: unknown) => `${JSON.stringify(o, null, 2)}\n`;
  for (const [path, content] of Object.entries(BASE_FILES)) {
    if (typeof content === "string") write(path, content);
    else { const o = structuredClone(content); objs.set(path, o); write(path, json(o)); }
  }
  for (const [path, text] of c.base) write(path, text);
  const shas = new Map<string, string>();
  const commit = (name: string) => {
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", name);
    shas.set(name, git(work, "rev-parse", "HEAD"));
  };
  commit(c.services);

  for (const name of c.chain) {
    const ch = c.changes.get(name) ?? { json: [], raw: new Map(), files: [] };
    for (const { path, edit } of ch.json) {
      const o = objs.get(path);
      assert.ok(o, `the scratch repo has no JSON file ${path}`);
      edit(o);
      write(path, json(o));
    }
    for (const [path, text] of ch.raw) write(path, text);
    for (const path of ch.files) {
      const o = objs.get(path);
      if (o) { o[`changed-by-${name}`] = true; write(path, json(o)); }
      else appendFileSync(join(work, path), `// changed by ${name}\n`);
    }
    appendFileSync(join(work, "CHANGES.md"), `- ${name}\n`);
    commit(name);
  }
  git(work, "push", "-q", "origin", "main");
  git(work, "reset", "-q", "--hard", shas.get(c.services)!);
  return { work, shas, env };
}

/** The fake Floor: the BFF's sign-in, Floor and overrides, and Keycloak's sign-in form, on one local port. */
async function startFloor(c: Ctx, started: string, restartAt: string, posts: unknown[]): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, body: string, headers: Record<string, string> = {}) => { res.writeHead(status, headers); res.end(body); };
    if (req.method === "GET" && url.pathname === "/auth/login") {
      return send(200, `<html><form id="kc-form-login" action="/kc/login" method="post"></form></html>`, { "content-type": "text/html" });
    }
    if (req.method === "POST" && url.pathname === "/kc/login") {
      req.resume();
      return send(302, "", { location: "/", "set-cookie": "factory_session=s; Path=/; HttpOnly" });
    }
    if (req.method === "GET" && url.pathname === "/") return send(200, "<html>Floor</html>", { "content-type": "text/html" });
    if (req.method === "GET" && url.pathname === "/bff/v1/floor") {
      const inForce = c.restartInForce && posts.length === 0 ? { running: 0, reason: "r" } : null;
      const floor = {
        waitingOnYou: [], productionLine: [], productionMore: 0, failed: [], waitingCount: 0, capacity: 4, factory: [], keys: {},
        baseFails: [], mainBreaks: [], restart: inForce,
        cellImage: { started, restart: c.prompt ? restartAt : null },
        canOperate: true, claudeToken: null,
      };
      return send(200, JSON.stringify(floor), { "content-type": "application/json" });
    }
    if (req.method === "POST" && url.pathname === "/bff/v1/overrides") {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        try { posts.push(JSON.parse(body)); } catch { posts.push(body); }
        send(200, "{}", { "content-type": "application/json" });
      });
      return;
    }
    send(404, "{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  c.server = server;
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function run(c: Ctx): Run {
  assert.ok(c.run, "the restart didn't run");
  return c.run;
}

function stopLine(r: Run): string | undefined {
  return r.out.split("\n").find((l) => / STOP: /.test(` ${l}`));
}

function theLine(world: object): string {
  const r = run(ctx(world));
  const l = stopLine(r);
  assert.ok(l, `the restart printed no STOP line:\n${r.out}`);
  return l;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether a line names a path as itself, not as the tail of a longer path such as web/package.json. */
const namesPath = (line: string, path: string) => new RegExp(`(?<![\\w/.-])${esc(path)}(?![\\w/-])`).test(line);

// --- Background -----------------------------------------------------------------------------------------------------

Given("the Floor shows the {string} prompt", function (prompt: string) {
  assert.equal(prompt, "restart needed");
  ctx(this).prompt = true;
});

Given("no Prepare restart is in force", function () {
  const c = ctx(this);
  assert.equal(c.restartInForce, false, "an earlier step put a Prepare restart in force");
  c.restartInForce = false;
});

Given("the services run commit {string} of a scratch repo", function (commit: string) {
  const c = ctx(this);
  assert.equal(c.services, undefined, `the services already run commit ${c.services}`);
  assert.match(commit, /^\w+$/, `commit name ${commit} isn't a single word`);
  c.services = commit;
});

Given("the scratch repo's {string} is at commit {string}, which fast-forwards from {string}", function (ref: string, tip: string, from: string) {
  const c = ctx(this);
  assert.equal(ref, "origin/main");
  assert.equal(from, c.services);
  c.tip = tip;
  c.chain = [tip];
});

Given("the scratch repo's {string} is at commit {string}, which fast-forwards from {string} through commit {string}", function (ref: string, tip: string, from: string, through: string) {
  const c = ctx(this);
  assert.equal(ref, "origin/main");
  assert.equal(from, c.services);
  c.tip = tip;
  c.chain = [through, tip];
});

// --- What each commit changes ---------------------------------------------------------------------------------------

const changeScript = (world: object, commit: string, script: string, path: string) =>
  editJson(world, commit, path, (o) => {
    assert.ok(o.scripts && script in o.scripts, `${path} has no script ${script}`);
    o.scripts[script] = `${o.scripts[script]} --changed-by-${commit}`;
  });

Given("commit {string} changes the {string} script in {string} and nothing else in it", function (commit: string, script: string, path: string) {
  changeScript(this, commit, script, path);
});

Given("commit {string} changes the {string} script in {string}", function (commit: string, script: string, path: string) {
  changeScript(this, commit, script, path);
});

Given("commit {string} also changes {string}", function (commit: string, path: string) {
  onChain(this, commit);
  baseFile(path);
  change(this, commit).files.push(path);
});

// "commit {string} changes {string}" is PBI 957's step, which hands a @pbi-1280 scenario to this.
/** Whether a world is a @pbi-1280 scenario's, its Background having begun its context. */
export function isPbi1280(world: object): boolean {
  return (world as { pbi1280?: Ctx }).pbi1280 !== undefined;
}

/** "commit X changes P" for a @pbi-1280 scenario: the commit named changes the file. */
export function pbi1280Changes(world: object, commit: string, path: string): void {
  onChain(world, commit);
  baseFile(path);
  change(world, commit).files.push(path);
}

Given("commit {string} adds the script {string} to {string}", function (commit: string, script: string, path: string) {
  onChain(this, commit);
  const scripts = baseJson(path).scripts;
  assert.ok(!scripts || !Object.hasOwn(scripts, script), `${path} already has the script ${script}`);
  editJson(this, commit, path, (o) => { o.scripts = { ...o.scripts, [script]: `echo ${script}` }; });
});

Given("commit {string} removes the script {string} from {string}", function (commit: string, script: string, path: string) {
  editJson(this, commit, path, (o) => {
    assert.ok(o.scripts && script in o.scripts, `${path} has no script ${script}`);
    delete o.scripts[script];
  });
});

Given("commit {string} changes nothing else in {string}", function (commit: string, path: string) {
  assert.ok(!change(this, commit).files.includes(path), `commit ${commit} also changes ${path} outside its scripts`);
});

Given("commit {string} changes the version of {string} under {string} in {string}", function (commit: string, dep: string, key: string, path: string) {
  editJson(this, commit, path, (o) => {
    const deps = o[key] as Record<string, string> | undefined;
    assert.ok(deps && dep in deps, `${path} has no ${dep} under ${key}`);
    deps[dep] = `${deps[dep]}-next`;
  });
});

Given("commit {string} adds {string} under {string} in {string}", function (commit: string, dep: string, key: string, path: string) {
  onChain(this, commit);
  const deps = baseJson(path)[key] as Record<string, string> | undefined;
  assert.ok(!deps || !Object.hasOwn(deps, dep), `${path} already has ${dep} under ${key}`);
  editJson(this, commit, path, (o) => { o[key] = { ...(o[key] as Record<string, string> | undefined), [dep]: "1.3.0" }; });
});

Given("{string} at commit {string} is valid JSON", function (path: string, commit: string) {
  const c = ctx(this);
  assert.equal(commit, c.services);
  c.base.delete(path);
});

Given("{string} at commit {string} is text that isn't valid JSON", function (path: string, commit: string) {
  const c = ctx(this);
  assert.equal(commit, c.services);
  c.base.set(path, `{ "name": "scratch", "scripts": { "test": "node --test" }, <<<<<<< HEAD\n`);
});

Given("commit {string} leaves {string} as text that isn't valid JSON", function (commit: string, path: string) {
  onChain(this, commit);
  baseJson(path);
  const text = `{ "name": "scratch",, "dependencies": { "zod": "4.1.0" }\n`;
  assert.throws(() => JSON.parse(text), SyntaxError, `the text for ${path} parses as JSON`);
  change(this, commit).raw.set(path, text);
});

Given("commit {string} makes {string} valid JSON that differs only in its scripts", function (commit: string, path: string) {
  // The base object, which the text at the services' commit stood in for, with one script changed.
  changeScript(this, commit, "test", path);
});

// --- The restart ----------------------------------------------------------------------------------------------------

When("the restart checks the change", long, async function () {
  const c = ctx(this);
  const { work, shas, env } = buildRepo(c);
  const posts: unknown[] = [];
  const url = await startFloor(c, shas.get(c.services!)!, shas.get(c.tip!)!, posts);
  const out = await new Promise<{ code: number | null; out: string }>((ok) => {
    execFile(process.execPath, [WATCH, "--restart"], {
      cwd: work, encoding: "utf8", timeout: 90_000,
      env: { ...env, FLOOR_URL: url, FLOOR_USER: "owner", FLOOR_PASSWORD: "pw", PATH: process.env.PATH },
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      ok({ code, out: `${stdout}${stderr}` });
    });
  });
  c.run = { ...out, posts };
  c.shas = shas;
});

function sha(world: object, name: string): string {
  const s = ctx(world).shas?.get(name);
  assert.ok(s, `the scratch repo has no commit ${name}`);
  return s;
}

Then("the restart doesn't stop at the check", function () {
  const r = run(ctx(this));
  const lines = r.out.split("\n");
  const posted = lines.findIndex((l) => l.includes("posted Prepare restart"));
  const stopped = lines.findIndex((l) => / STOP: /.test(` ${l}`));
  assert.ok(stopped === -1 || (posted !== -1 && posted < stopped), `the restart stopped at the check: ${stopLine(r)}\n${r.out}`);
  assert.ok(posted !== -1, `the restart didn't get past the check:\n${r.out}`);
});

Then("the restart posts Prepare restart for commit {string}", function (name: string) {
  const r = run(ctx(this));
  const short = sha(this, name).slice(0, 7);
  const restarts = r.posts.filter((p) => (p as { kind?: string }).kind === "restart");
  assert.equal(restarts.length, 1, `the Floor received ${restarts.length} Prepare restart(s):\n${r.out}`);
  assert.ok(String((restarts[0] as { reason?: string }).reason).includes(short), `the Prepare restart isn't for ${name} (${short}): ${JSON.stringify(restarts[0])}`);
  assert.ok(r.out.includes(`posted Prepare restart for ${short}`), `the restart didn't say it posted Prepare restart for ${short}:\n${r.out}`);
});

Then("the restart stops before posting anything", function () {
  const r = run(ctx(this));
  assert.ok(stopLine(r), `the restart ended on no STOP line:\n${r.out}`);
  assert.deepEqual(r.posts, [], `the Floor received a post:\n${r.out}`);
  assert.ok(!r.out.includes("posted Prepare restart"), `the restart posted Prepare restart:\n${r.out}`);
  assert.notEqual(r.code, 0, `the restart exited 0:\n${r.out}`);
});

Then("the restart's line names {string}", function (path: string) {
  const l = theLine(this);
  assert.ok(namesPath(l, path), `the restart's line doesn't name ${path}: ${l}`);
});

Then("the restart's line names the key {string}", function (key: string) {
  const l = theLine(this);
  assert.ok(new RegExp(`(?<![\\w-])${esc(key)}(?![\\w-])`).test(l), `the restart's line doesn't name the key ${key}: ${l}`);
});

Then("the restart's line says {string} can't be read as JSON", function (path: string) {
  const l = theLine(this);
  assert.ok(namesPath(l, path), `the restart's line doesn't name ${path}: ${l}`);
  const says = /(can['’]?t|cannot|could ?n['’]?t|couldn['’]t)\s+(be\s+)?(read|parsed?)\b[^;]*\bJSON\b|\b(isn['’]t|is not|not)\s+(valid\s+)?JSON\b/i;
  assert.ok(says.test(l), `the restart's line doesn't say ${path} can't be read as JSON: ${l}`);
});
