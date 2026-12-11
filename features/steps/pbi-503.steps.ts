// Step definitions for features/pbi-503-cell-exits-when-claim-ends.feature.
//
// The scenarios not tagged @local run the cell's entry point, src/cell/main.ts, as a process of its own, as Docker
// does: `node src/cell/main.ts` with the Run contract 5 variables. One flag is added, `--import` of
// features/fixtures/pbi-503/preload.ts, which swaps the two imports of main.ts that leave the machine, the agent and
// the GitHub repo host, for stand-ins, and holds in the cell's process what a Given names: a repeating timer, an open
// connection, or a server slow to close. The cell's engine, its cell API client and its git run as they are.
//
// The cell API is a stand-in HTTP server in this process, answering Run contract 5's routes for one run and recording
// every call with when it came. CI on any commit has passed, and an upload goes to the stand-in itself.
//
// The practice repo is a bare repo in a temp directory. git's `url.<base>.insteadOf`, set through GIT_CONFIG_COUNT,
// turns the cell's `https://github.com/practice/repo.git` into it, so the cell clones and pushes it as it would GitHub.
// Its Definition of Done has one `run:` line, `sh tools/bdd.sh`, its BDD run, which the cell runs at address. A
// process that run leaves running is started with the run's output, as a server a test step starts with inherited
// output is, so it keeps that output open; the one @regression scenario's server writes elsewhere, so the run ends.
// Every process left running writes its pid to the scenario's pid directory, and the After hook stops each one.
//
// "Item A is on its last stage" is a run at address, after sign-off, with its PR open and one trusted review comment, so
// the stand-in addresser runs, and a repo host with no PR review, so the run is done once address passes. "Two stages
// left" gives the repo host the PR review's calls, so the stand-in PR reviewer approves after address.
//
// The @local scenarios run the real cell image, factory-cell:local, in the owner's Docker. "The factory runs in the
// owner's Docker" and "the factory starts a cell for item" are PBI 548's steps; this file hands PBI 548's context a
// launcher, the real dockerLauncher, whose `docker run` keeps every argument it chooses, --rm included, but puts the
// cell on Docker's default network with the host reachable, mounts the practice repo and this item's fixtures, and
// points the cell at this file's stand-in cell API. The container's log and exit code are followed from the start,
// since --rm removes both once it exits.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { loadSop } from "../../src/config/sop.ts";
import { CELL_NETWORK, dockerLauncher } from "../../src/scheduler/launcher.ts";

const repo = process.cwd();
const FIXTURES = join(repo, "features", "fixtures", "pbi-503");
const IMAGE = "factory-cell:local";
const ID = "9001";
const TAG = `@pbi-${ID}`;
const BRANCH = `factory/pbi-${ID}-r1`;
const FEATURE = `features/pbi-${ID}.feature`;
const FEATURE_TEXT = `${TAG}\nFeature: Practice\n\n  @ac-1\n  Scenario: It works\n    Given a thing\n    Then it works\n`;
const OUTCOMES = new Set(["done", "waiting", "failed", "stopped", "limited", "restarting"]);
/** How long a cell may take to reach its outcome before a Then gives up on it. A held command stops at 1 minute. */
const OUTCOME_MS = 150_000;
const EXIT_MS = 10_000;
const slow = { timeout: 240_000 };

type Line = { text: string; at: number };
type Call = { method: string; path: string; body: Record<string, any>; at: number };

type Ctx = {
  root: string;
  pids: string;
  /** What the run is at, and its repo. */
  stage: "last" | "two" | "specify";
  repoName: string;
  sopVersion?: string;
  nextStage?: string;
  /** A pr-review.md the cell can't read, so the item waits for the owner's input. */
  badPolicy: boolean;
  /** The practice repo's BDD run, as lines of tools/bdd.sh after its PIDS line. */
  bdd: string[];
  hold: string[];
  agent: string[];
  refuseToken: boolean;
  /** A file the practice repo's command touches as it ends; from then on the stand-in cell API fails every call. */
  failAfter?: string;
  firstRefused?: number;
  /** The server the cell's run connects to, which never closes a connection. */
  connServer?: NetServer;
  connSockets: Socket[];
  api?: HttpServer;
  apiPort?: number;
  runId: string;
  runToken: string;
  calls: Call[];
  context?: Record<string, unknown>;
  // The cell, run as a process or as a container.
  cell?: ChildProcess;
  out: Line[];
  err: string;
  exitAt?: number;
  exitCode?: number | null;
  /** @local */
  local: boolean;
  container?: string;
  followers: ChildProcess[];
  token: string;
};

function ctx(world: object): Ctx {
  const w = world as { pbi503?: Ctx };
  w.pbi503 ??= {
    root: "", pids: "", stage: "last", repoName: "practice/repo", badPolicy: false, bdd: [], hold: [], agent: [],
    refuseToken: false, connSockets: [], runId: randomUUID(), runToken: randomBytes(16).toString("hex"), calls: [],
    out: [], err: "", local: false, followers: [], token: `pbi503-${randomBytes(6).toString("hex")}`,
  };
  return w.pbi503;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// ---- the practice repo ----

let report: string | null = null;

/** A Cucumber Messages report of a dry run of the item's feature file, as bdd.parse writes it, made once per process. */
function dryRunReport(): string {
  if (report !== null) return report;
  const dir = mkdtempSync(join(tmpdir(), "pbi503-report-"));
  try {
    mkdirSync(join(dir, "features"));
    writeFileSync(join(dir, FEATURE), FEATURE_TEXT);
    const out = join(dir, "report.ndjson");
    spawnSync(process.execPath, [join(repo, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js"), "--dry-run", "--format", `message:${out}`, FEATURE],
      { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
    assert.ok(existsSync(out), "the dry run of the practice feature file wrote no report");
    report = readFileSync(out, "utf8");
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The bare origin under root/github/practice/repo.git, its main and, past specify, the run's branch with the locked file. */
function makePracticeRepo(c: Ctx): { configSha: string; lockSha: string | null } {
  const work = join(c.root, "work");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.name", "practice");
  git(work, "config", "user.email", "practice@example.com");
  mkdirSync(join(work, ".factory"));
  mkdirSync(join(work, "tools"));
  writeFileSync(join(work, "README.md"), "# Practice\n\nA repo the cell works on in PBI 503's scenarios.\n");
  writeFileSync(join(work, ".factory", "config.yml"), [
    "bdd:",
    "  parse: mkdir -p reports && cp tools/report.ndjson reports/bdd.ndjson",
    "  run: mkdir -p reports && cp tools/report.ndjson reports/bdd.ndjson",
    "  report: reports/bdd.ndjson",
    "commands:",
    "  test: \"true\"",
    "  lint: \"true\"",
    "command_timeout_minutes: 1",
    "",
  ].join("\n"));
  writeFileSync(join(work, ".factory", "dod.md"), "# Definition of Done\n\n- [ ] The practice suite passes. `run: sh tools/bdd.sh`\n");
  if (c.badPolicy) writeFileSync(join(work, ".factory", "pr-review.md"), "# PR review\n\n- [ ] The suite passes. `run: sh tools/bdd.sh`\n");
  const pids = c.local ? "" : c.pids;
  writeFileSync(join(work, "tools", "bdd.sh"), [`PIDS='${pids}'`, `TOKEN='${c.token}'`, ...c.bdd, "echo '1 scenario (1 passed)'", ""].join("\n"));
  copyFileSync(join(FIXTURES, "server.mjs"), join(work, "tools", "server.mjs"));
  copyFileSync(join(FIXTURES, "pg.mjs"), join(work, "tools", "pg.mjs"));
  writeFileSync(join(work, "tools", "report.ndjson"), dryRunReport());
  writeFileSync(join(work, ".gitignore"), "reports/\ntools/.pg-ready\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "practice repo");
  const configSha = git(work, "rev-parse", "HEAD");
  let lockSha: string | null = null;
  if (c.stage !== "specify") {
    git(work, "checkout", "-q", "-b", BRANCH);
    mkdirSync(join(work, "features"));
    writeFileSync(join(work, FEATURE), FEATURE_TEXT);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", `specify(${TAG}): scenarios`);
    lockSha = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "main");
  }
  const origin = join(c.root, "github", "practice", "repo.git");
  mkdirSync(join(c.root, "github", "practice"), { recursive: true });
  git(c.root, "clone", "-q", "--bare", work, origin);
  return { configSha, lockSha };
}

function sopVersion(): string {
  return loadSop(readFileSync(join(repo, "sop", "default.yml"), "utf8")).version;
}

function contextOf(c: Ctx, configSha: string, lockSha: string | null): Record<string, unknown> {
  const past = c.stage !== "specify";
  return {
    externalId: ID, title: "Practice item", acceptanceCriteria: ["The practice thing works."],
    nextStage: c.nextStage ?? (past ? "address" : "specify"),
    decision: null, lockSha, lockedFiles: past ? [FEATURE] : [], prNumber: past ? 7 : null,
    repo: c.repoName, base: "main", branch: BRANCH, configSha, sopVersion: c.sopVersion ?? sopVersion(),
    dodVerdicts: [], dodCheckedSha: null, effort: "medium", scenarioNotes: [],
    trustedComments: past ? [{ threadId: "t1", path: "README.md", line: 1, author: "owner", body: "Please say what the repo is for." }] : [],
    trustedBot: null, trustedLogins: ["owner"],
    stageAttempts: past ? { understand: 1, specify: 1, red: 1, green: 1, "self-review": 1, "open-pr": 1 } : {},
  };
}

// ---- the stand-in cell API ----

async function startApi(c: Ctx, host: string): Promise<void> {
  const base = `/internal/cells/${encodeURIComponent(c.runId)}`;
  c.api = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (b: Buffer) => chunks.push(b));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stand-in");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "PUT" && url.pathname.startsWith("/blob/")) {
        res.writeHead(201);
        res.end();
        return;
      }
      if (!url.pathname.startsWith(base)) return json(404, { error: "no such run" });
      const path = url.pathname.slice(base.length);
      let body: Record<string, any> = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      } catch {
        // Recorded as empty.
      }
      c.calls.push({ method: req.method ?? "", path, body, at: Date.now() });
      if (c.refuseToken || req.headers.authorization !== `Bearer ${c.runToken}`) return json(401, { error: "the run token isn't this run's" });
      if (c.failAfter && existsSync(c.failAfter)) {
        c.firstRefused ??= Date.now();
        return json(400, { error: "the stand-in cell API fails every call now" });
      }
      const at = `http://${req.headers.host}`;
      switch (`${req.method} ${path}`) {
        case "POST /lease": return json(200, { stop: false });
        case "GET /context": return json(200, c.context);
        case "POST /github-token": return json(200, { token: "practice-token" });
        case "GET /checks": return json(200, { status: "success", failedChecks: [] });
        case "GET /pending-checks": return json(200, { checks: [] });
        case "GET /ci-checks": return json(200, { checks: null });
        case "POST /upload-url": return json(200, { url: `${at}/blob/${randomUUID()}` });
        case "POST /stage": case "POST /transition": case "POST /policy-results": case "POST /pr":
        case "POST /release": case "POST /sop-move": case "POST /rerun-checks":
          return json(200, {});
        default: return json(404, { error: `no route ${req.method} ${path}` });
      }
    });
  });
  await new Promise<void>((r) => c.api!.listen(0, host, () => r()));
  const addr = c.api.address();
  assert.ok(addr && typeof addr === "object");
  c.apiPort = addr.port;
}

async function startConnServer(c: Ctx): Promise<string> {
  c.connServer = createNetServer((s) => {
    c.connSockets.push(s);
    s.on("error", () => {});
  });
  await new Promise<void>((r) => c.connServer!.listen(0, "127.0.0.1", () => r()));
  const addr = c.connServer.address();
  assert.ok(addr && typeof addr === "object");
  return `127.0.0.1:${addr.port}`;
}

/** Builds the practice repo and the stand-in cell API for the run, once, before the cell starts. */
async function prepare(c: Ctx, apiHost: string): Promise<void> {
  c.root = mkdtempSync(join(tmpdir(), "pbi503-"));
  c.pids = join(c.root, "pids");
  mkdirSync(c.pids);
  const { configSha, lockSha } = makePracticeRepo(c);
  c.context = contextOf(c, configSha, lockSha);
  await startApi(c, apiHost);
}

function follow(c: Ctx, child: ChildProcess) {
  createInterface({ input: child.stdout! }).on("line", (text) => c.out.push({ text: text.trim(), at: Date.now() }));
  child.stderr!.on("data", (b: Buffer) => { c.err += b.toString(); });
}

// ---- Givens ----

Given("item {string} is on its last stage", function (_item: string) {
  ctx(this).stage = "last";
});

Given("item {string} has two stages left", function (_item: string) {
  ctx(this).stage = "two";
});

Given("item {string} is about to be specified, and its scenarios then wait for the owner's sign-off", function (_item: string) {
  ctx(this).stage = "specify";
});

Given("item {string}'s repo has a policy file the cell can't read, so the item waits for the owner's input", function (_item: string) {
  ctx(this).badPolicy = true;
});

Given("item {string}'s run is pinned to an older SOP whose next stage the cell image's SOP doesn't have", function (_item: string) {
  const c = ctx(this);
  c.sopVersion = "0.0.1";
  c.nextStage = "build";
});

Given("item {string}'s repo can't be cloned", function (_item: string) {
  ctx(this).repoName = "practice/missing";
});

Given("the cell's process holds a repeating timer that nothing in the run ever stops", function () {
  ctx(this).hold.push("timer");
});

Given("the cell's run opens a connection to a server and leaves it open, and the server never closes it", function () {
  ctx(this).hold.push("connect");
});

Given("the cell's process holds a server that takes 60 seconds to close once it is asked to", function () {
  ctx(this).hold.push("slow-close");
});

Given("the stand-in agent starts a server inside the cell's process that keeps listening after the stage ends", function () {
  ctx(this).agent.push("server");
});

Given("the stand-in agent leaves its Claude Code process running after the stage ends", function () {
  ctx(this).agent.push("claude");
});

Given("the stand-in agent's test run starts a server that keeps running after the run ends", function () {
  ctx(this).agent.push("test-run");
});

Given("each stage's test run starts a server that keeps running after the run ends", function () {
  ctx(this).agent.push("test-run");
});

Given("the practice repo's BDD run starts a BFF server that keeps running after the run ends", function () {
  ctx(this).bdd.push(`node tools/server.mjs "$PIDS" "--token=$TOKEN" &`);
});

/** Waits for tools/pg.mjs's server to be up, for up to 50 seconds, and fails the run if it never is. */
const PG_READY = "i=0; while [ ! -f tools/.pg-ready ] && [ $i -lt 500 ]; do sleep 0.1; i=$((i+1)); done; [ -f tools/.pg-ready ] || exit 1";

Given("the practice repo's BDD run starts a Postgres server that keeps running after the run ends", function () {
  ctx(this).bdd.push(`node tools/pg.mjs "$PIDS" '${join(repo, "src", "store", "test-db.ts")}' "--token=$TOKEN" &`, PG_READY);
});

Given("the practice repo's BDD run starts a BFF server and a Postgres server that keep running after the run ends", function () {
  const c = ctx(this);
  c.bdd.push(`node tools/server.mjs "$PIDS" "--token=$TOKEN" &`);
  c.bdd.push(`node tools/pg.mjs "$PIDS" /app/src/store/test-db.ts "--token=$TOKEN" &`, PG_READY);
});

Given("the practice repo's test command starts a process that ignores being asked to stop and keeps running after the command ends", function () {
  ctx(this).bdd.push(`node tools/server.mjs "$PIDS" --ignore-term "--token=$TOKEN" &`);
});

Given("the practice repo's test command starts a process in a session of its own that keeps running after the command ends", function () {
  ctx(this).bdd.push(`setsid node tools/server.mjs "$PIDS" "--token=$TOKEN" &`);
});

Given("the practice repo's test command starts a process that keeps writing to the command's output after the command ends", function () {
  ctx(this).bdd.push(`node tools/server.mjs "$PIDS" --chatter "--token=$TOKEN" &`);
});

// The @regression scenario's server writes elsewhere, so the command ends while the server keeps running.
Given("the practice repo's test command starts a server that keeps running after the command ends", function () {
  ctx(this).bdd.push(`node tools/server.mjs "$PIDS" "--token=$TOKEN" > /dev/null 2>&1 &`);
});

Given("the stand-in cell API fails every call after that stage's command ends", function () {
  const c = ctx(this);
  c.failAfter = join(tmpdir(), `pbi503-ended-${c.token}`);
  c.bdd.push(`touch '${c.failAfter}'`);
});

Given("the stand-in cell API refuses the cell's run token", function () {
  ctx(this).refuseToken = true;
});

// ---- When: the cell's entry point as a process of its own ----

When("a cell takes item {string}", slow, async function (_item: string) {
  const c = ctx(this);
  await prepare(c, "127.0.0.1");
  const connect = c.hold.includes("connect") ? await startConnServer(c) : "";
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    CONTROL_URL: `http://127.0.0.1:${c.apiPort}`, RUN_ID: c.runId, RUN_TOKEN: c.runToken, GENERATION: "1", ITEM_ID: randomUUID(),
    RESUME_FROM: String(c.context!.nextStage),
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(c.root, "github")).href}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "*",
    PBI503_HOLD: c.hold.join(","), PBI503_CONNECT: connect, PBI503_AGENT: c.agent.join(","), PBI503_PIDS: c.pids,
    PBI503_REVIEWS: c.stage === "two" ? "1" : "0",
  };
  c.cell = spawn(process.execPath, ["--import", pathToFileURL(join(FIXTURES, "preload.ts")).href, "src/cell/main.ts"],
    { cwd: repo, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  follow(c, c.cell);
  c.cell.on("exit", (code) => { c.exitAt = Date.now(); c.exitCode = code; });
});

// ---- Thens about the cell's process ----

/** The cell's outcome line, once it prints one, or null when it exits or OUTCOME_MS passes first. */
async function outcome(c: Ctx): Promise<Line | null> {
  const end = Date.now() + OUTCOME_MS;
  for (;;) {
    const line = c.out.find((l) => OUTCOMES.has(l.text));
    if (line) return line;
    if (c.exitAt !== undefined || Date.now() > end) return null;
    await sleep(100);
  }
}

async function exited(c: Ctx, by: number): Promise<boolean> {
  while (c.exitAt === undefined && Date.now() <= by) await sleep(50);
  return c.exitAt !== undefined && c.exitAt <= by;
}

const tail = (c: Ctx) => `its output: ${JSON.stringify(c.out.map((l) => l.text).slice(-10))}; its error output: ${c.err.slice(-1500)}`;

Then("the cell prints {string}", slow, async function (want: string) {
  const c = ctx(this);
  const o = await outcome(c);
  assert.ok(o, `the cell printed no outcome within ${OUTCOME_MS / 1000}s${c.exitAt !== undefined ? ` and exited with ${c.exitCode}` : ""}; ${tail(c)}`);
  assert.equal(o.text, want, `the cell printed "${o.text}", not "${want}"; ${tail(c)}`);
});

Then("the cell's process exits within 10 seconds of printing {string}", slow, async function (want: string) {
  const c = ctx(this);
  const o = await outcome(c);
  assert.ok(o && o.text === want, `the cell never printed "${want}"; ${tail(c)}`);
  const ok = await exited(c, o.at + EXIT_MS);
  assert.ok(ok, c.exitAt === undefined
    ? `the cell's process was still running ${EXIT_MS / 1000}s after it printed "${want}"`
    : `the cell's process exited ${((c.exitAt - o.at) / 1000).toFixed(1)}s after it printed "${want}"`);
});

Then("the cell's process exits with status {int}", slow, async function (status: number) {
  const c = ctx(this);
  await exited(c, Date.now() + EXIT_MS);
  assert.ok(c.exitAt !== undefined, "the cell's process hasn't exited");
  assert.equal(c.exitCode, status, `the cell's process exited with ${c.exitCode}; ${tail(c)}`);
});

Then("{string} is the last line the cell printed", function (want: string) {
  const c = ctx(this);
  assert.ok(c.exitAt !== undefined, "the cell's process hasn't exited");
  const lines = c.out.filter((l) => l.text !== "");
  assert.equal(lines.at(-1)?.text, want, `the cell's last line was ${JSON.stringify(lines.at(-1)?.text)}; ${tail(c)}`);
});

Then("the stand-in cell API recorded the run as done before the cell's process exited", function () {
  const c = ctx(this);
  assert.ok(c.exitAt !== undefined, "the cell's process hasn't exited");
  const done = c.calls.filter((x) => x.path === "/transition" && x.body.event === "pr_opened");
  assert.equal(done.length, 1, `the stand-in cell API recorded ${done.length} transitions that end the run done`);
  assert.ok(done[0].at <= c.exitAt, "the run was recorded as done only after the cell's process exited");
});

Then("the cell's process exits with a status other than {int}", slow, async function (status: number) {
  const c = ctx(this);
  await exited(c, Date.now() + OUTCOME_MS);
  assert.ok(c.exitAt !== undefined, `the cell's process hasn't exited; ${tail(c)}`);
  assert.notEqual(c.exitCode, status, `the cell's process exited with ${c.exitCode}; ${tail(c)}`);
});

Then("the cell's error output says why it failed", function () {
  const c = ctx(this);
  assert.match(c.err, /\/context: 401/, `the cell's error output doesn't say its context call was refused: ${c.err.slice(-1500)}`);
});

Then("the cell's process exits within 10 seconds of failing", function () {
  const c = ctx(this);
  assert.ok(c.failAfter && existsSync(c.failAfter), "the stage's command never ended, so the stand-in cell API never failed a call");
  assert.ok(c.firstRefused !== undefined, "the stand-in cell API never failed a call");
  assert.ok(c.exitAt !== undefined, "the cell's process hasn't exited");
  assert.ok(c.exitAt - c.firstRefused <= EXIT_MS, `the cell's process exited ${((c.exitAt - c.firstRefused) / 1000).toFixed(1)}s after its first failed call`);
});

// ---- @local: a real cell in the owner's Docker ----

function docker(args: string[], timeout = 60_000): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** The `-e` variables of a `docker run`'s arguments. */
function vars(args: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < args.length - 1; i++) if (args[i] === "-e") m.set(args[i + 1].split("=")[0], args[i + 1].slice(args[i + 1].indexOf("=") + 1));
  return m;
}

Before({ tags: "@pbi-503 and @local" }, function () {
  const c = ctx(this);
  c.local = true;
  // PBI 548's context, with this item's launcher for "the factory starts a cell for item".
  const w = this as { pbi548?: Record<string, unknown> };
  w.pbi548 = { local: true, asked: [], started: [], envs: [], containers: [], cells: new Map(), held: new Map(), runs: [], launcher: localLauncher(c) };
});

function localLauncher(c: Ctx) {
  const run = async (_file: string, args: string[]): Promise<{ stdout: string }> => {
    if (args[0] !== "run") return { stdout: docker(args).out };
    const v = vars(args);
    c.runId = v.get("RUN_ID") ?? c.runId;
    c.runToken = v.get("RUN_TOKEN") ?? c.runToken;
    await prepare(c, "0.0.0.0");
    spawnSync("chmod", ["-R", "a+rwX", c.root]);
    const at = args.lastIndexOf(IMAGE);
    const opts = args.slice(0, at);
    const net = opts.indexOf("--network");
    if (net >= 0 && opts[net + 1] === CELL_NETWORK) opts.splice(net, 2);
    const extra: Record<string, string> = {
      CONTROL_URL: `http://host.docker.internal:${c.apiPort}`,
      NO_PROXY: "127.0.0.1,localhost,host.docker.internal", no_proxy: "127.0.0.1,localhost,host.docker.internal",
      HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "",
      NODE_OPTIONS: "--import /fixtures/preload.ts",
      GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "url.file:///practice/github/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "*",
      PBI503_HOLD: c.hold.join(","), PBI503_AGENT: c.agent.join(","), PBI503_PIDS: "", PBI503_REVIEWS: c.stage === "two" ? "1" : "0",
    };
    const full = [...opts, "--add-host", "host.docker.internal:host-gateway", "-v", `${c.root}:/practice`, "-v", `${FIXTURES}:/fixtures:ro`,
      ...Object.entries(extra).flatMap(([k, val]) => ["-e", `${k}=${val}`]), IMAGE];
    const r = docker(full);
    assert.equal(r.status, 0, `docker run failed: ${r.out}`);
    const id = r.out.trim().split("\n").at(-1)!;
    c.container = id;
    // --rm removes the log and the exit code once the cell exits, so both are followed from the start.
    const logs = spawn("docker", ["logs", "-f", id], { stdio: ["ignore", "pipe", "pipe"] });
    follow(c, logs);
    const wait = spawn("docker", ["wait", id], { stdio: ["ignore", "pipe", "ignore"] });
    let code = "";
    wait.stdout!.on("data", (b: Buffer) => { code += b.toString(); });
    wait.on("exit", () => {
      c.exitAt = Date.now();
      c.exitCode = code.trim() === "" ? null : Number(code.trim());
    });
    c.followers.push(logs, wait);
    return { stdout: `${id}\n` };
  };
  return dockerLauncher({ image: IMAGE, run });
}

const listed = (id: string) => docker(["ps", "-a", "-q", "--no-trunc", "--filter", `id=${id}`]).out.trim() !== "";

Then("the cell's log shows {string}", slow, async function (want: string) {
  const c = ctx(this);
  const o = await outcome(c);
  assert.ok(o, `the cell's log showed no outcome within ${OUTCOME_MS / 1000}s; ${tail(c)}`);
  assert.equal(o.text, want, `the cell's log shows "${o.text}", not "${want}"; ${tail(c)}`);
});

Then("within 10 seconds of the cell printing {string}, Docker no longer lists the cell's container", slow, async function (want: string) {
  const c = ctx(this);
  const o = c.out.find((l) => l.text === want);
  assert.ok(o && c.container, `the cell never printed "${want}"`);
  while (listed(c.container) && Date.now() <= o.at + EXIT_MS) await sleep(250);
  assert.ok(!listed(c.container), `Docker still lists the cell's container ${EXIT_MS / 1000}s after it printed "${want}"`);
});

Then("no process the cell's run started is still running on the owner's machine", function () {
  const c = ctx(this);
  const ps = spawnSync("ps", ["-eo", "pid,args"], { encoding: "utf8" });
  const left = (ps.stdout ?? "").split("\n").filter((l) => l.includes(c.token));
  assert.deepEqual(left, [], "processes the cell's run started are still running");
});

Then("the cell's container exits with a status other than {int}", slow, async function (status: number) {
  const c = ctx(this);
  await exited(c, Date.now() + OUTCOME_MS);
  assert.ok(c.exitAt !== undefined, "the cell's container hasn't exited");
  assert.notEqual(c.exitCode, status, `the cell's container exited with ${c.exitCode}; ${tail(c)}`);
});

Then("Docker no longer lists the cell's container", slow, async function () {
  const c = ctx(this);
  assert.ok(c.container, "no cell container was started");
  const end = Date.now() + 30_000;
  while (listed(c.container) && Date.now() <= end) await sleep(250);
  assert.ok(!listed(c.container), "Docker still lists the cell's container");
});

// ---- cleanup ----

After({ tags: "@pbi-503" }, async function () {
  const c = ctx(this);
  if (c.cell?.pid !== undefined && c.exitAt === undefined) {
    try { process.kill(-c.cell.pid, "SIGKILL"); } catch { /* gone */ }
  }
  if (c.container) docker(["rm", "-f", c.container]);
  for (const f of c.followers) f.kill("SIGKILL");
  if (c.pids && existsSync(c.pids)) {
    for (const f of readdirSync(c.pids)) {
      const pid = Number(readFileSync(join(c.pids, f), "utf8"));
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  for (const s of c.connSockets) s.destroy();
  await new Promise<void>((r) => (c.connServer ? c.connServer.close(() => r()) : r()));
  c.api?.closeAllConnections();
  await new Promise<void>((r) => (c.api ? c.api.close(() => r()) : r()));
  if (c.failAfter) rmSync(c.failAfter, { force: true });
  if (c.root) rmSync(c.root, { recursive: true, force: true });
});
