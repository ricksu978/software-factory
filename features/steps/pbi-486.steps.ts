// Step definitions for features/pbi-486-cell-reaps-orphans-and-bdd-postgres-stops.feature.
//
// @ac-1, untagged: the factory's real Docker launcher, dockerLauncher, runs against a stand-in for the `docker` command
// that records each `docker run` and answers it with a container ID. What the cell runs as its first process is read
// from that `docker run` and from cell/Dockerfile: Docker's own init (`--init`), or an entrypoint, given with
// `--entrypoint` or by the image's ENTRYPOINT, whose program is a known init that collects every process handed to it
// (tini, dumb-init, catatonit, docker-init). The cell's own program is `node src/cell/main.ts`, the image's CMD, run by
// that init: the command after the image, or the image's CMD when there's none and no `--entrypoint` clears it.
//
// @ac-1 @local: the owner's Docker builds cell/Dockerfile from this checkout as factory-cell:pbi-486, and the real
// dockerLauncher starts a cell from it with every argument it chooses, except that the cell is on no network, since it
// reaches nothing, and its own program, /app/src/cell/main.ts, is a stand-in mounted over it that stays up and does
// nothing else, as the real one does while it waits on its stage. So the cell runs as the factory runs it, whatever
// runs the program. Processes are started in the cell with `docker exec`, whose own process exits at once, so what it
// started is handed to the cell's first process. The process list is read from the cell's /proc; a `<defunct>` entry
// is a process in state Z.
//
// @ac-2 and @ac-3 run practice runs. A Given writes a small cucumber project into a temp directory, as PBI 390's
// practice suites do: the repo's package.json and cucumber config, a copy of scripts/, links to src/ and node_modules/,
// a copy of the suite's support code (what under features/ is neither a feature file, a fixture, nor an item's step
// file), and the practice features with features/steps/practice.steps.ts. The run is `npm run bdd` in that directory,
// in a process group of its own, as a cell runs a command, with FACTORY_PG_BIN set, as in a cell, so its scenarios
// start Postgres through src/store/test-db.ts's startTestDb from the cell's binaries. Where this process has no
// FACTORY_PG_BIN, it takes the newest /usr/lib/postgresql/<version>/bin.
// A practice scenario that starts a server writes its data directory, the postmaster's PID and its URL to the file
// PBI486_RECORDS names, once the server answers, and then closes its own connections, so only the server is left.
// A postmaster is running for a data directory when a live process, not a `<defunct>` one, runs `postgres -D <dir>`.
// A run SIGKILLed as a whole can only be cleaned up after by something outside it, so the Then that looks for servers
// allows the run's end SETTLE_MS before it gives its answer.
//
// This scenario's After stops every server a practice run or the test started that is still running, removes its
// directory, and SIGKILLs any practice run still going.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { STAGE_IDS } from "../../src/config/sop.ts";
import { classify, type ScenarioResult } from "../../src/bdd/messages.ts";
import { dockerLauncher, type Run as DockerRun } from "../../src/scheduler/launcher.ts";
import { startTestDb } from "../../src/store/test-db.ts";
import { startNestedRun, type NestedRun } from "../../src/bdd/nested-runs.ts";
import { GROUPS } from "../../src/core/process-group.ts";

const repo = process.cwd();
const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RUN_TIMEOUT_MS = 6 * 60_000;
const runStep = { timeout: RUN_TIMEOUT_MS + 60_000 };
const twoRuns = { timeout: 2 * RUN_TIMEOUT_MS + 60_000 };
const long = { timeout: 300_000 };
const build = { timeout: 60 * 60_000 };
/** How long after a run ends its servers have to be gone. */
const SETTLE_MS = 10_000;
/** The cell's grace between SIGTERM and SIGKILL for a command that runs out of time (STOP_GRACE_MS, src/cell/engine.ts). */
const CELL_GRACE_MS = 10_000;
const settle = { timeout: SETTLE_MS + 30_000 };

// ---- context ----

type How = "forgets" | "fails" | "child" | "waits" | "crashes";
type PracticeScenario = { name: string; servers: number; how: How; minutes?: number };
type Server = { scenario: string; data: string; pid: number; url: string };
type Output = { status: number | null; signal: NodeJS.Signals | null; out: string };
type PracticeRun = {
  name: string;
  dir: string;
  scenarios: PracticeScenario[];
  workers?: number;
  child?: ChildProcess;
  run?: NestedRun;
  ended?: Promise<Output>;
  output?: Output;
};

type Ctx = {
  runs: Map<string, PracticeRun>;
  outside?: { data: string; url: string; pool: { query(q: string): Promise<unknown> }; stop(): Promise<void> };
  // @ac-1, the stand-in Docker
  asked: string[][];
  // @ac-1 @local
  containers: string[];
  cell?: string;
  pgData?: string;
  grandchildGo?: string;
  cleanup: string[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi486?: Ctx };
  w.pbi486 ??= { runs: new Map(), asked: [], containers: [], cleanup: [] };
  return w.pbi486;
}

/** For PBI 134's `N seconds pass`, which waits that long in real time when the scenario is one of these. */
export function isPbi486(world: object): boolean {
  return (world as { pbi486?: Ctx }).pbi486 !== undefined;
}

export async function pass486(ms: number): Promise<void> {
  await sleep(ms);
}

After({ timeout: 120_000 }, async function () {
  const c = (this as { pbi486?: Ctx }).pbi486;
  if (!c) return;
  for (const r of c.runs.values()) {
    if (r.child?.pid && r.output === undefined) signalRun(r, "SIGKILL");
    await r.ended?.catch(() => undefined);
    for (const s of records(r)) stopServer(s.data, s.pid);
  }
  if (c.outside) {
    await c.outside.stop().catch(() => stopServer(c.outside!.data, null));
  }
  for (const id of c.containers) spawnSync("docker", ["rm", "-f", id], { encoding: "utf8", timeout: 60_000 });
  for (const p of c.cleanup) rmSync(p, { recursive: true, force: true });
});

// ---- postmasters on this machine ----

type Proc = { pid: number; state: string; args: string[] };

function processes(): Proc[] {
  const out: Proc[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
      out.push({ pid: Number(name), state, args });
    } catch {
      // gone while we looked
    }
  }
  return out;
}

/** The live postmasters that serve `data`, by their command line, and the one at `pid` if it is a live postgres. */
function postmastersFor(data: string, pid: number | null): Proc[] {
  return processes().filter((p) => {
    if (p.state === "Z" || p.args.length === 0 || !basename(p.args[0]).startsWith("postgres")) return false;
    const at = p.args.indexOf("-D");
    const dir = at >= 0 ? p.args[at + 1] : p.args.find((a) => a.startsWith("-D"))?.slice(2);
    return dir === data || (pid !== null && p.pid === pid);
  });
}

async function stillRunning(data: string, pid: number | null): Promise<Proc[]> {
  const until = Date.now() + SETTLE_MS;
  for (;;) {
    const found = postmastersFor(data, pid);
    if (found.length === 0 || Date.now() >= until) return found;
    await sleep(250);
  }
}

/**
 * Stops a server the scenario left running. pg_ctl's immediate stop comes first, since a postmaster that exits that way
 * removes its shared memory from /dev/shm; one that is SIGKILLed leaves it there, and a cell's /dev/shm is small
 * enough that a few dozen such servers fill it and every later initdb fails.
 */
function stopServer(data: string, pid: number | null): void {
  if (postmastersFor(data, pid).length > 0 && existsSync(data)) {
    spawnSync(join(pgBin(), "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "-t", "30", "stop"], { encoding: "utf8", timeout: 40_000 });
  }
  let killed = false;
  for (const p of postmastersFor(data, pid)) {
    try {
      process.kill(p.pid, "SIGKILL");
      killed = true;
    } catch {
      // gone already
    }
  }
  rmSync(dirname(data), { recursive: true, force: true });
  if (killed) sweepSharedMemory();
}

/**
 * Removes the Postgres shared memory in /dev/shm that this user owns and no live process maps, as a SIGKILLed server
 * leaves it. A segment younger than a minute is left alone, since a running server may not have mapped it yet.
 */
function sweepSharedMemory(): void {
  const shm = "/dev/shm";
  if (!existsSync(shm)) return;
  const mapped = new Set<string>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      for (const m of readFileSync(`/proc/${name}/maps`, "utf8").matchAll(/\/dev\/shm\/(\S+)/g)) mapped.add(m[1]);
    } catch {
      // gone, or not ours to read
    }
  }
  const uid = process.getuid?.();
  for (const name of readdirSync(shm)) {
    if (!name.startsWith("PostgreSQL.") || mapped.has(name)) continue;
    try {
      const st = statSync(join(shm, name));
      if (st.uid !== uid || Date.now() - st.mtimeMs < 60_000) continue;
      rmSync(join(shm, name), { force: true });
    } catch {
      // gone already
    }
  }
}

// ---- the cell's Postgres binaries ----

function pgBin(): string {
  if (process.env.FACTORY_PG_BIN) return process.env.FACTORY_PG_BIN;
  const root = "/usr/lib/postgresql";
  const versions = existsSync(root) ? readdirSync(root).filter((v) => existsSync(join(root, v, "bin", "pg_ctl"))) : [];
  versions.sort((a, b) => Number(b) - Number(a));
  assert.ok(versions.length > 0, "these scenarios need a cell's Postgres binaries: set FACTORY_PG_BIN, or install a Postgres server under /usr/lib/postgresql");
  return join(root, versions[0], "bin");
}

const dataOf = (url: string) => {
  const m = /[?&]host=([^&]+)/.exec(url);
  assert.ok(m, `the server's URL names no socket directory: ${url}`);
  return join(decodeURIComponent(m[1]), "data");
};

// ---- practice runs ----

const PRACTICE_CHILD = `// A separate program that starts a Postgres server the way a scenario does, and exits without stopping it.
import { startTestDb } from "./src/store/test-db.ts";
const d = await startTestDb();
await d.pool.query("select 1");
await d.pool.end();
process.stdout.write(JSON.stringify({ url: d.url }) + "\\n");
process.exit(0);
`;

const PRACTICE_STEPS = `import { Given, Then, When } from "@cucumber/cucumber";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestDb } from "../../src/store/test-db.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dataOf = (url) => join(decodeURIComponent(/[?&]host=([^&]+)/.exec(url)[1]), "data");
function record(scenario, url) {
  const data = dataOf(url);
  const pid = Number(readFileSync(join(data, "postmaster.pid"), "utf8").split("\\n")[0]);
  appendFileSync(process.env.PBI486_RECORDS, JSON.stringify({ scenario, data, pid, url }) + "\\n");
}

Given("the PBI 486 practice scenario starts {int} Postgres server(s)", { timeout: 300000 }, async function (n) {
  for (let i = 0; i < n; i++) {
    const d = await startTestDb();
    await d.pool.query("select 1");
    // Only the server is left: the scenario's own connections close, and nothing ever stops the server.
    await d.pool.end();
    record(this.pickle.name, d.url);
  }
});

Given("the PBI 486 practice scenario runs a separate program that starts a Postgres server and exits", { timeout: 300000 }, async function () {
  const child = spawn(process.execPath, [join(process.cwd(), "practice-child.ts")], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  const code = await new Promise((r) => child.on("close", r));
  if (code !== 0) throw new Error("the separate program exited with " + code);
  record(this.pickle.name, JSON.parse(out.trim().split("\\n").at(-1)).url);
});

When("the PBI 486 practice scenario waits {int} minutes", { timeout: 60 * 60000 }, async function (m) {
  await sleep(m * 60000);
});

When("the PBI 486 practice scenario makes its worker exit at once", function () {
  process.exit(70);
});

Then("the PBI 486 practice scenario comes out {string}", function (how) {
  if (how === "wrong") throw new Error("the practice scenario fails on its next step, as the test planned");
});
`;

// cucumber-js hands a step no pickle, so a Before of the practice's own keeps it on the world.
const PRACTICE_HOOKS = `import { Before } from "@cucumber/cucumber";
Before(function ({ pickle }) {
  this.pickle = pickle;
});
`;

function scenarioText(s: PracticeScenario): string {
  const lines =
    s.how === "child"
      ? ["Given the PBI 486 practice scenario runs a separate program that starts a Postgres server and exits"]
      : [`Given the PBI 486 practice scenario starts ${s.servers} Postgres server${s.servers === 1 ? "" : "s"}`];
  if (s.how === "waits") lines.push(`When the PBI 486 practice scenario waits ${s.minutes} minutes`);
  if (s.how === "crashes") lines.push("When the PBI 486 practice scenario makes its worker exit at once");
  lines.push(`Then the PBI 486 practice scenario comes out "${s.how === "fails" ? "wrong" : "right"}"`);
  return `  Scenario: ${s.name}\n${lines.map((l) => `    ${l}\n`).join("")}`;
}

/** Copies the suite's support code: what under features/ is neither a feature file, a fixture, nor an item's step file. */
function copySupport(from: string, to: string): void {
  if (!existsSync(from)) return;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const rel = relative(join(repo, "features"), src).split(sep).join("/");
    if (rel === "fixtures") continue;
    if (entry.isDirectory()) {
      copySupport(src, join(to, entry.name));
      continue;
    }
    if (entry.name.endsWith(".feature")) continue;
    if (rel.startsWith("steps/") && entry.name.startsWith("pbi-")) continue;
    mkdirSync(to, { recursive: true });
    cpSync(src, join(to, entry.name));
  }
}

function practiceRun(world: object, name = ""): PracticeRun {
  const c = ctx(world);
  let r = c.runs.get(name);
  if (!r) {
    const dir = mkdtempSync(join(tmpdir(), "pbi486-practice-"));
    c.cleanup.push(dir);
    r = { name, dir, scenarios: [] };
    c.runs.set(name, r);
  }
  return r;
}

function writePractice(r: PracticeRun): void {
  const dir = r.dir;
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
  symlinkSync(join(repo, "src"), join(dir, "src"), "dir");
  cpSync(join(repo, "package.json"), join(dir, "package.json"));
  for (const name of readdirSync(repo)) if (/^cucumber\.(js|cjs|mjs|json|ya?ml|ts|mts|cts)$/.test(name)) cpSync(join(repo, name), join(dir, name));
  cpSync(join(repo, "scripts"), join(dir, "scripts"), { recursive: true });
  copySupport(join(repo, "features"), join(dir, "features"));
  mkdirSync(join(dir, "features", "steps"), { recursive: true });
  mkdirSync(join(dir, "reports"), { recursive: true });
  writeFileSync(join(dir, "features", "steps", "practice.steps.ts"), PRACTICE_STEPS);
  writeFileSync(join(dir, "features", "steps", "practice.hooks.ts"), PRACTICE_HOOKS);
  writeFileSync(join(dir, "practice-child.ts"), PRACTICE_CHILD);
  writeFileSync(join(dir, "features", "practice.feature"), `Feature: PBI 486's practice scenarios\n\n${r.scenarios.map(scenarioText).join("\n")}`);
}

function cleanEnv(r: PracticeRun): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_)/.test(k)) delete env[k];
  env.FACTORY_PG_BIN = pgBin();
  env.PBI486_RECORDS = join(r.dir, "records.ndjson");
  if (r.workers !== undefined) env.BDD_WORKERS = String(r.workers);
  return env;
}

/**
 * Starts `npm run bdd` in the practice project, in a process group of its own, as a cell runs a command. It's a nested
 * suite run, so it runs through src/bdd/nested-runs.ts, with the harness's heap cap (#661), and the steps that signal
 * its group do it through the nested run, so a kill the test means isn't taken for the out-of-memory killer's.
 */
function startRun(r: PracticeRun): void {
  assert.ok(r.scenarios.length > 0, `practice run "${r.name}" has no scenarios`);
  writePractice(r);
  const run = startNestedRun({ command: "npm", args: ["run", "bdd"], cwd: r.dir, env: cleanEnv(r), detached: GROUPS });
  r.child = run.child;
  r.run = run;
  const timer = setTimeout(() => signalRun(r, "SIGKILL"), RUN_TIMEOUT_MS);
  const ended = run.ended.then(
    ({ code, signal, out }) => {
      clearTimeout(timer);
      r.output = { status: code, signal, out };
      return r.output;
    },
    (e: unknown) => {
      clearTimeout(timer);
      throw e;
    },
  );
  ended.catch(() => {});
  r.ended = ended;
}

/** Sends `signal` to the practice run's whole process group. */
function signalRun(r: PracticeRun, signal: NodeJS.Signals): void {
  r.run?.kill(signal, { group: true });
}

async function ended(r: PracticeRun): Promise<Output> {
  assert.ok(r.ended, `practice run "${r.name}" never started`);
  return r.ended;
}

function records(r: PracticeRun): Server[] {
  const file = join(r.dir, "records.ndjson");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Server) : [];
}

async function untilServer(r: PracticeRun, scenario?: string): Promise<Server> {
  const end = Date.now() + RUN_TIMEOUT_MS;
  for (;;) {
    const s = records(r).find((x) => scenario === undefined || x.scenario === scenario);
    if (s) return s;
    assert.ok(r.output === undefined, `practice run "${r.name}" ended before its server answered:\n${tail(r.output?.out ?? "")}`);
    assert.ok(Date.now() < end, `practice run "${r.name}" started no server within ${RUN_TIMEOUT_MS / 1000}s`);
    await sleep(250);
  }
}

const tail = (out: string) => out.split("\n").slice(-30).join("\n");

function report(r: PracticeRun): ScenarioResult[] {
  const file = join(r.dir, "reports", "bdd.ndjson");
  return existsSync(file) ? [...classify(readFileSync(file, "utf8")).values()] : [];
}

async function assertNoneRunning(r: PracticeRun): Promise<void> {
  const servers = records(r);
  assert.ok(servers.length > 0, `practice run "${r.name}" recorded no server it started:\n${tail(r.output?.out ?? "")}`);
  const until = Date.now() + SETTLE_MS;
  let left: string[];
  for (;;) {
    left = servers.flatMap((s) => {
      const found = postmastersFor(s.data, s.pid);
      return found.length ? [`${s.data} (started by "${s.scenario}"): postmaster PID ${found.map((p) => p.pid).join(", ")}`] : [];
    });
    if (left.length === 0 || Date.now() >= until) break;
    await sleep(250);
  }
  assert.deepEqual(left, [], `${left.length} of the ${servers.length} Postgres servers the practice run started ${left.length === 1 ? "is" : "are"} still running ${SETTLE_MS / 1000}s after it ended:\n${left.join("\n")}`);
}

async function answers(url: string): Promise<void> {
  const { createPool } = await import("../../src/store/db.ts");
  const pool = createPool(url);
  try {
    await pool.query("select 1");
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// ---- @ac-2: the practice scenarios ----

const forgets = (name: string): PracticeScenario => ({ name, servers: 1, how: "forgets" });

Given("a practice scenario {string} that starts a Postgres server the way a scenario does, and never stops it", function (name: string) {
  practiceRun(this).scenarios.push(forgets(name));
});

Given("a practice scenario {string} that starts a Postgres server the way a scenario does, then fails on its next step", function (name: string) {
  practiceRun(this).scenarios.push({ name, servers: 1, how: "fails" });
});

Given(
  "a practice scenario {string} that runs a separate program, which starts a Postgres server the way a scenario does and exits without stopping it",
  function (name: string) {
    practiceRun(this).scenarios.push({ name, servers: 1, how: "child" });
  },
);

Given("{int} practice scenarios that each start {int} Postgres servers the way a scenario does, and never stop them", function (n: number, servers: number) {
  const r = practiceRun(this);
  for (let i = 1; i <= n; i++) r.scenarios.push({ name: `Starts ${servers} servers, number ${i}`, servers, how: "forgets" });
});

Given("a practice scenario {string} that starts a Postgres server the way a scenario does, then waits {int} minutes", function (name: string, minutes: number) {
  practiceRun(this).scenarios.push({ name, servers: 1, how: "waits", minutes });
});

Given("a practice scenario {string} that starts a Postgres server the way a scenario does, then makes its worker exit at once", function (name: string) {
  practiceRun(this).scenarios.push({ name, servers: 1, how: "crashes" });
});

Given("a Postgres server the test started the way a scenario does, outside any BDD run", long, async function () {
  const c = ctx(this);
  const saved = process.env.FACTORY_PG_BIN;
  process.env.FACTORY_PG_BIN = pgBin();
  try {
    const d = await startTestDb();
    c.outside = { data: dataOf(d.url), url: d.url, pool: d.pool, stop: () => d.stop() };
  } finally {
    if (saved === undefined) delete process.env.FACTORY_PG_BIN;
    else process.env.FACTORY_PG_BIN = saved;
  }
});

Given("a practice run {string} whose scenario starts a Postgres server the way a scenario does, and never stops it", function (name: string) {
  practiceRun(this, name).scenarios.push(forgets(`${name} starts and forgets`));
});

Given("a practice run {string} whose scenario starts a Postgres server the way a scenario does, then waits {int} minutes", function (name: string, minutes: number) {
  practiceRun(this, name).scenarios.push({ name: `${name} starts and waits`, servers: 1, how: "waits", minutes });
});

When("the practice run ends with every scenario passed", runStep, async function () {
  const r = practiceRun(this);
  startRun(r);
  await ended(r);
});

When("the practice run ends", runStep, async function () {
  const r = practiceRun(this);
  startRun(r);
  await ended(r);
});

When("the practice run runs them in {int} workers and ends", runStep, async function (workers: number) {
  const r = practiceRun(this);
  r.workers = workers;
  startRun(r);
  await ended(r);
});

When(/^the practice run is (.+) once its server answers$/, runStep, async function (how: string) {
  const r = practiceRun(this);
  startRun(r);
  await untilServer(r);
  if (how === "interrupted, as Ctrl-C at a terminal does") {
    // A terminal sends Ctrl-C's SIGINT to every process in its foreground process group.
    signalRun(r, "SIGINT");
  } else if (how === "sent SIGTERM to its whole process group, as a cell does when a command runs out of time") {
    signalRun(r, "SIGTERM");
  } else if (how === "sent SIGTERM to its whole process group, then SIGKILL after the cell's grace period") {
    signalRun(r, "SIGTERM");
    await Promise.race([ended(r), sleep(CELL_GRACE_MS)]);
    signalRun(r, "SIGKILL");
  } else if (how === "sent SIGKILL to its whole process group at once") {
    signalRun(r, "SIGKILL");
  } else {
    assert.fail(`PBI 486's steps don't know how to stop a run "${how}"`);
  }
});

When("the practice run has ended", runStep, async function () {
  await ended(practiceRun(this));
});

When("both practice runs start in the same cell", runStep, async function () {
  const first = practiceRun(this, "First");
  const second = practiceRun(this, "Second");
  startRun(first);
  startRun(second);
  await untilServer(second);
});

When("{string} ends while {string} is still waiting", twoRuns, async function (name: string, other: string) {
  const r = ctx(this).runs.get(name);
  const o = ctx(this).runs.get(other);
  assert.ok(r && o, `there are no practice runs "${name}" and "${other}"`);
  await ended(r);
  assert.equal(o.output, undefined, `"${other}" ended before "${name}" did:\n${tail(o.output?.out ?? "")}`);
});

// ---- @ac-2: Thens ----

Then("the practice run reports {string} as passed", function (name: string) {
  const r = practiceRun(this);
  const s = report(r).find((x) => x.name === name);
  assert.ok(s, `the practice run reported no "${name}":\n${tail(r.output?.out ?? "")}`);
  assert.equal(s.verdict, "green", `"${name}" is reported ${s.verdict}: ${s.reason}`);
});

Then("the practice run reports {string} as failed", function (name: string) {
  const r = practiceRun(this);
  const s = report(r).find((x) => x.name === name);
  assert.ok(s, `the practice run reported no "${name}":\n${tail(r.output?.out ?? "")}`);
  assert.equal(s.verdict, "red", `"${name}" is reported ${s.verdict}${s.reason ? `: ${s.reason}` : ""}`);
});

Then("no Postgres server the practice run started is still running", settle, async function () {
  await assertNoneRunning(practiceRun(this));
});

Then("the practice run started {int} Postgres servers", function (n: number) {
  const r = practiceRun(this);
  const servers = records(r);
  assert.equal(new Set(servers.map((s) => s.data)).size, n, `the practice run started ${servers.length} Postgres servers:\n${tail(r.output?.out ?? "")}`);
});

Then("the practice run doesn't pass", function () {
  const r = practiceRun(this);
  assert.ok(r.output, "the practice run hasn't ended");
  assert.notEqual(r.output.status, 0, `the practice run passed:\n${tail(r.output.out)}`);
});

Then("the Postgres server the test started outside the run still answers", long, async function () {
  const o = ctx(this).outside;
  assert.ok(o, "the test started no server outside the run");
  assert.ok(postmastersFor(o.data, null).length > 0, `the server the test started for ${o.data} isn't running`);
  await answers(o.url);
});

Then("no Postgres server {string} started is still running", settle, async function (name: string) {
  const r = ctx(this).runs.get(name);
  assert.ok(r, `there is no practice run "${name}"`);
  await assertNoneRunning(r);
});

Then("the Postgres server {string} started still answers", long, async function (name: string) {
  const r = ctx(this).runs.get(name);
  assert.ok(r, `there is no practice run "${name}"`);
  const s = records(r)[0];
  assert.ok(s, `"${name}" started no server`);
  assert.ok(postmastersFor(s.data, s.pid).length > 0, `the server "${name}" started for ${s.data} isn't running`);
  await answers(s.url);
});

// ---- @ac-3 ----

Given("a practice scenario that starts a cell's Postgres the way a scenario does, records its data directory, and never stops it", function () {
  practiceRun(this).scenarios.push({ name: "Starts a cell's Postgres", servers: 1, how: "forgets" });
});

Given(/^the practice scenario then (passes|fails on its next step)$/, function (how: string) {
  const s = practiceRun(this).scenarios.at(-1);
  assert.ok(s, "there is no practice scenario");
  s.how = how === "passes" ? "forgets" : "fails";
});

Given(
  "a practice scenario that starts two cell Postgres servers the way a scenario does, records both data directories, and never stops either",
  function () {
    practiceRun(this).scenarios.push({ name: "Starts two cell Postgres servers", servers: 2, how: "forgets" });
  },
);

async function assertNoPostmaster(world: object, n: number): Promise<void> {
  const r = practiceRun(world);
  const s = records(r)[n];
  assert.ok(s, `the practice scenario recorded ${records(r).length} data directories:\n${tail(r.output?.out ?? "")}`);
  const found = await stillRunning(s.data, s.pid);
  assert.deepEqual(found.map((p) => `PID ${p.pid}: ${p.args.join(" ")}`), [], `a postmaster is still running for ${s.data} ${SETTLE_MS / 1000}s after the run ended`);
}

Then("no postmaster is running for the data directory the practice scenario recorded", settle, async function () {
  await assertNoPostmaster(this, 0);
});

Then(/^no postmaster is running for the (first|second) data directory the practice scenario recorded$/, settle, async function (which: string) {
  await assertNoPostmaster(this, which === "first" ? 0 : 1);
});

// ---- @ac-1: what the launcher asks Docker to run ----

const IMAGE = "factory-cell:local";
const OWN_PROGRAM = "src/cell/main.ts";
/** Inits that collect every process handed to them, by the name of their program. */
const REAPERS = ["tini", "tini-static", "dumb-init", "catatonit", "docker-init"];

function cellEnv(item: number): Record<string, string> {
  return {
    RUN_ID: randomUUID(),
    ITEM_ID: String(item),
    GENERATION: "1",
    RUN_TOKEN: randomBytes(16).toString("hex"),
    CONTROL_URL: "http://host.docker.internal",
    RESUME_FROM: STAGE_IDS[0],
  };
}

Given("the launcher starts cells through a Docker that records what it is asked to run", function () {
  ctx(this);
});

When("the launcher starts a cell for item {int}", async function (item: number) {
  const c = ctx(this);
  const run: DockerRun = async (file, args) => {
    assert.equal(file, "docker");
    if (args[0] === "run") c.asked.push([...args]);
    return { stdout: `${randomBytes(32).toString("hex")}\n` };
  };
  await dockerLauncher({ image: IMAGE, run }).start(cellEnv(item));
});

/** The image's ENTRYPOINT and CMD from cell/Dockerfile, each as an argv; the shell form runs under `/bin/sh -c`. */
function imageDefaults(): { entrypoint: string[]; cmd: string[] } {
  const text = readFileSync(join(repo, "cell", "Dockerfile"), "utf8").replace(/\\\r?\n/g, " ");
  const read = (word: string): string[] => {
    const line = text.split(/\r?\n/).filter((l) => new RegExp(`^\\s*${word}\\s`, "i").test(l)).at(-1);
    if (!line) return [];
    const value = line.trim().slice(word.length).trim();
    if (value.startsWith("[")) return JSON.parse(value) as string[];
    return ["/bin/sh", "-c", value];
  };
  return { entrypoint: read("ENTRYPOINT"), cmd: read("CMD") };
}

type Started = { init: boolean; entrypoint: string[]; command: string[] };

/** What the cell started by `args` runs: Docker's init or not, its entrypoint and its command. */
function startedBy(args: string[]): Started {
  const at = args.lastIndexOf(IMAGE);
  assert.ok(at > 0, `the cell wasn't started from ${IMAGE}: docker ${args.join(" ")}`);
  const opts = args.slice(1, at);
  const after = args.slice(at + 1);
  let init = false;
  let entry: string | null = null;
  for (let i = 0; i < opts.length; i++) {
    if (opts[i] === "--init" || opts[i] === "--init=true") init = true;
    if (opts[i] === "--init=false") init = false;
    if (opts[i] === "--entrypoint") entry = opts[i + 1] ?? "";
    if (opts[i].startsWith("--entrypoint=")) entry = opts[i].slice("--entrypoint=".length);
  }
  const image = imageDefaults();
  if (entry !== null) return { init, entrypoint: entry === "" ? [] : [entry], command: after };
  return { init, entrypoint: image.entrypoint, command: after.length ? after : image.cmd };
}

function lastAsked(world: object): string[] {
  const asked = ctx(world).asked;
  assert.equal(asked.length, 1, `Docker was asked to start ${asked.length} cells`);
  return asked[0];
}

const isReaper = (program: string | undefined) => program !== undefined && REAPERS.includes(basename(program));

Then("the cell Docker is asked to start runs, as its first process, one that collects every process handed to it", function () {
  const args = lastAsked(this);
  const s = startedBy(args);
  assert.ok(
    s.init || isReaper(s.entrypoint[0]),
    `the cell's first process is ${JSON.stringify([...s.entrypoint, ...s.command].join(" "))}, which collects nothing it didn't start: ` +
      `no --init, and no entrypoint that is one of ${REAPERS.join(", ")}\ndocker ${args.join(" ")}`,
  );
});

Then("that first process runs the cell's own program", function () {
  const s = startedBy(lastAsked(this));
  // Docker's init runs the entrypoint and command; an init entrypoint runs what follows its own options.
  let rest = s.init ? [...s.entrypoint, ...s.command] : [...s.entrypoint.slice(1), ...s.command];
  while (rest.length && rest[0].startsWith("-")) rest = rest.slice(1);
  assert.ok(
    rest.length >= 2 && basename(rest[0]) === "node" && rest.slice(1).some((a) => a === OWN_PROGRAM || a.endsWith(`/${OWN_PROGRAM}`)),
    `the cell's first process runs ${JSON.stringify(rest.join(" "))}, not node ${OWN_PROGRAM}`,
  );
});

// ---- @ac-1 @local: a cell from the image built from this checkout ----

const LOCAL_IMAGE = "factory-cell:pbi-486";
let built = false;

function docker(args: string[], timeout = 120_000): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout, maxBuffer: 1024 ** 3 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Stays up and does nothing else, as the cell's own program does while it waits on its stage. */
const STAND_IN = `// PBI 486's stand-in for the cell's own program.
setInterval(() => {}, 1 << 30);
`;

Given("a cell started from the cell image built from this checkout", build, async function () {
  const c = ctx(this);
  if (!built) {
    const b = docker(["build", "-f", "cell/Dockerfile", "-t", LOCAL_IMAGE, "."], build.timeout);
    assert.equal(b.status, 0, `the cell image didn't build:\n${tail(b.out)}`);
    built = true;
  }
  const dir = mkdtempSync(join(tmpdir(), "pbi486-cell-"));
  c.cleanup.push(dir);
  const standIn = join(dir, "main.ts");
  writeFileSync(standIn, STAND_IN);
  const run: DockerRun = async (file, args) => {
    if (args[0] !== "run") return execFileAsync(file, args);
    const at = args.lastIndexOf(LOCAL_IMAGE);
    const opts = args.slice(0, at).map((a, i, all) => (all[i - 1] === "--network" ? "none" : a.startsWith("--network=") ? "--network=none" : a));
    const r = await execFileAsync(file, [...opts, "-v", `${standIn}:/app/${OWN_PROGRAM}:ro`, ...args.slice(at)]);
    c.containers.push(r.stdout.trim());
    return r;
  };
  const id = await dockerLauncher({ image: LOCAL_IMAGE, run }).start(cellEnv(486));
  c.cell = id;
  const end = Date.now() + 60_000;
  while (!cellProcesses(c).some(ownProgram)) {
    assert.ok(Date.now() < end, `the cell's own program didn't start within 60s:\n${docker(["logs", "--tail", "40", id]).out}`);
    await sleep(500);
  }
});

function cellOf(c: Ctx): string {
  assert.ok(c.cell, "no cell was started");
  return c.cell;
}

const PS = `for p in /proc/[0-9]*; do s=$(cat "$p/stat" 2>/dev/null) || continue; a=$(tr '\\0' ' ' < "$p/cmdline" 2>/dev/null); printf '%s\\t%s\\n' "$s" "$a"; done`;

type CellProc = { pid: number; ppid: number; comm: string; state: string; args: string };

function cellProcesses(c: Ctx): CellProc[] {
  const r = docker(["exec", cellOf(c), "sh", "-c", PS]);
  assert.equal(r.status, 0, `couldn't read the cell's process list: ${r.out}`);
  return r.out.split("\n").filter(Boolean).map((line) => {
    const [stat, args = ""] = line.split("\t");
    const close = stat.lastIndexOf(")");
    const [state, ppid] = stat.slice(close + 2).split(" ");
    return { pid: Number(stat.slice(0, stat.indexOf(" "))), comm: stat.slice(stat.indexOf("(") + 1, close), state, ppid: Number(ppid), args: args.trim() };
  });
}

const ownProgram = (p: CellProc) => p.state !== "Z" && p.args.includes(OWN_PROGRAM);
const show = (ps: CellProc[]) => ps.map((p) => `${p.pid} (parent ${p.ppid}) ${p.state} ${p.comm}: ${p.args || "<defunct>"}`).join("\n");

/** Runs `script` in the cell under sh; its own process exits once the script does, whatever the script left running. */
function inCell(c: Ctx, script: string, timeout = 120_000): string {
  const r = docker(["exec", cellOf(c), "sh", "-c", script], timeout);
  assert.equal(r.status, 0, `the cell couldn't run ${JSON.stringify(script)}: ${r.out}`);
  return r.out;
}

When("a process in the cell starts a child that runs for {int} seconds, and exits at once", function (s: number) {
  inCell(ctx(this), `sleep ${s} >/dev/null 2>&1 & exit 0`);
});

When("a process in the cell starts a child that starts a grandchild, and each parent exits before its own child", function () {
  const c = ctx(this);
  c.grandchildGo = `/tmp/pbi486-go-${randomBytes(4).toString("hex")}`;
  // The grandchild waits for the go file, so its parent and grandparent have both exited before it does.
  const grandchild = `while [ ! -e ${c.grandchildGo} ]; do sleep 0.1; done`;
  const child = `sh -c '${grandchild}' >/dev/null 2>&1 & exit 0`;
  inCell(c, `sh -c "${child}" >/dev/null 2>&1 & exit 0`);
});

When("the grandchild exits {int} seconds later", async function (s: number) {
  const c = ctx(this);
  assert.ok(c.grandchildGo, "no grandchild was started");
  await sleep(s * 1000);
  inCell(c, `touch ${c.grandchildGo}`);
});

When("a process in the cell starts {int} children that each run for {int} seconds, and exits at once", function (n: number, s: number) {
  inCell(ctx(this), `i=0; while [ $i -lt ${n} ]; do sleep ${s} >/dev/null 2>&1 & i=$((i+1)); done; exit 0`);
});

const START_PG = `import { startTestDb } from "/app/src/store/test-db.ts";
const d = await startTestDb();
await d.pool.query("select 1");
await d.pool.end();
process.stdout.write(JSON.stringify({ url: d.url }) + "\\n");
process.exit(0);`;

Given("a process in the cell started a Postgres server the way a scenario does, and exited", long, function () {
  const c = ctx(this);
  const r = docker(["exec", "-w", "/app", cellOf(c), "node", "--input-type=module", "-e", START_PG], 240_000);
  assert.equal(r.status, 0, `the process in the cell didn't start a Postgres server: ${r.out}`);
  const line = r.out.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  assert.ok(line, `the process in the cell gave no server: ${r.out}`);
  c.pgData = dataOf((JSON.parse(line) as { url: string }).url);
  assert.ok(cellProcesses(c).some((p) => p.state !== "Z" && p.args.includes(c.pgData!)), `no postmaster runs for ${c.pgData} in the cell`);
});

When("the Postgres server is stopped", long, function () {
  const c = ctx(this);
  assert.ok(c.pgData, "no Postgres server was started in the cell");
  inCell(c, `"$FACTORY_PG_BIN/pg_ctl" -D ${c.pgData} -m fast -w stop`);
});

Then("the cell's process list has no `<defunct>` entry", function () {
  const ps = cellProcesses(ctx(this));
  const defunct = ps.filter((p) => p.state === "Z");
  assert.deepEqual(defunct.map((p) => `${p.pid} ${p.comm}`), [], `the cell's process list has ${defunct.length} <defunct> entries:\n${show(ps)}`);
});

Then("no Postgres process is left in the cell's process list", function () {
  const ps = cellProcesses(ctx(this));
  const pg = ps.filter((p) => p.comm.startsWith("postgres") || p.comm.startsWith("postmaster") || /\/postgres\s/.test(`${p.args} `));
  assert.deepEqual(pg.map((p) => `${p.pid} ${p.state} ${p.comm}`), [], `Postgres processes are left in the cell:\n${show(ps)}`);
});

Then("the cell's own program is still running", function () {
  const ps = cellProcesses(ctx(this));
  assert.ok(ps.some(ownProgram), `the cell's own program, node ${OWN_PROGRAM}, isn't running:\n${show(ps)}`);
});
