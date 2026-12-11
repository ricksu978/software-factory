// Step definitions for features/pbi-468-scenario-bff-exits-with-its-scenario.feature.
//
// The test runs practice scenarios with the suite's own support code (features/support), in a scratch directory of its
// own, so a run's report never lands on the suite's own reports/bdd.ndjson:
//   features/support   a link to the suite's own, so its hooks are the very modules the suite runs.
//   features/steps     the practice step file, PRACTICE_STEPS below, alone. It imports PBI 288's step file, whose startBff
//                      is the shared BFF start step, and starts each BFF through it, with features/fixtures/pbi-468-bff.ts
//                      as the program in the BFF's place.
//   node_modules, src, scripts   links to the repo's.
// - @ac-1 and @ac-3 run cucumber-js there with --parallel 1: one cucumber worker, the scenarios one after another.
// - @ac-2 runs `node scripts/bdd.ts` there, the program `npm run bdd` runs, with BDD_WORKERS set, so the run's own end,
//   its signal handling included, is the suite's.
// Every stand-in BFF writes its process id and port to the file PBI468_RECORDS names when it starts. A practice Before,
// which runs after the suite's own, writes when its scenario began and every process running then, and a practice After,
// which runs before the suite's own, when it ended. "Comes next" writes the processes running at its first step too.
// The results come from each run's Cucumber Messages report. Whatever a run leaves running, the After here kills.
//
// PBI 419's step file defines "the two practice scenarios run one after the other in a single cucumber worker" and
// "{string} is reported as failed" too. Those hand a scenario of this item's to runTwoPractices and practiceResult.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { classify, type ScenarioResult } from "../../src/bdd/messages.ts";
import { freePort } from "../../src/bdd/ports.ts";
import { inNestedSlot } from "../support/nested-runs.ts";
import { answers } from "./pbi-288.steps.ts";
import { isPbi721, outsideStillAnswers } from "./pbi-721.steps.ts";

const repo = process.cwd();
const FAKE_BFF = join(repo, "features", "fixtures", "pbi-468-bff.ts");
const RUN_TIMEOUT_MS = 5 * 60_000;
/** Room for the wait for a nested-run slot as well, behind other items' runs, which can hold one for minutes. */
const innerRun = { timeout: RUN_TIMEOUT_MS + 30 * 60_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a practice scenario does. */
type Kind =
  | "passes"
  | "fails"
  | "stubborn"
  | "stubborn-fails"
  | "hangs"
  | "fails-starting"
  | "two"
  | "waits"
  | "comes-next";

type Practice = { name: string; kind: Kind };

type BffRecord = { event: "bff"; pid: number; port: number; mode: string; scenario: string | null; at: number };
type Rec =
  | BffRecord
  | { event: "start"; scenario: string; at: number; pids: number[] }
  | { event: "end"; scenario: string; at: number }
  | { event: "processes"; scenario: string; at: number; pids: number[] }
  | { event: "answered"; scenario: string; port: number; answered: boolean };

type Run = {
  status: number | null;
  signal: string | null;
  out: string;
  report: string;
  results: ScenarioResult[];
  records: Rec[];
  /** Whether the test had to kill the run because it didn't end on its own. */
  forced: boolean;
};

type Live = { child: ChildProcess; dir: string; out: string[]; ended: Promise<{ status: number | null; signal: string | null }> };

type Ctx = {
  practices: Practice[];
  workers?: number;
  run?: Run;
  live?: Live;
  /** The BFF the test started itself, outside any run. */
  outside?: { child: ChildProcess; pid: number; port: number };
  dirs: string[];
  pids: number[];
  children: ChildProcess[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi468?: Ctx };
  w.pbi468 ??= { practices: [], dirs: [], pids: [], children: [] };
  return w.pbi468;
}

/** Whether the scenario of `world` is one of this item's, for the steps PBI 419's step file shares with it. */
export const isPbi468 = (world: object): boolean => !!(world as { pbi468?: Ctx }).pbi468;

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already
  }
};

After({ tags: "@pbi-468", timeout: 60_000 }, async function () {
  const c = (this as { pbi468?: Ctx }).pbi468;
  if (!c) return;
  for (const ch of c.children) if (ch.pid !== undefined && ch.exitCode === null && ch.signalCode === null) kill(ch.pid);
  // A BFF a practice run started may outlive the run: today nothing ends a BFF of a scenario with no BFF item's tag.
  for (const r of recordsIn(c)) if (r.event === "bff") kill(r.pid);
  for (const pid of c.pids) kill(pid);
  if (c.outside) kill(c.outside.pid);
  for (const d of c.dirs) rmSync(d, { recursive: true, force: true });
});

// ---- processes and ports ----

/** Whether a process with `pid` is running: it exists and isn't a zombie waiting to be reaped. */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
}

/** Whether a server of the test's own can listen on `port` on `host`, or on every address when `host` is undefined. */
function listenable(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

const free = async (port: number) => (await listenable(port, "127.0.0.1")) && (await listenable(port));

/** The process ids of `pid`'s children. */
function childrenOf(pid: number): number[] {
  const out: number[] = [];
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (ppid === pid) out.push(Number(e));
    } catch {
      // gone
    }
  }
  return out;
}

// ---- the practice project ----

const url = (path: string) => JSON.stringify(pathToFileURL(join(repo, path)).href);

const PRACTICE_STEPS = `import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { answers, ctx, startBff, stopBff } from ${url("features/steps/pbi-288.steps.ts")};
import { freePort } from ${url("src/bdd/ports.ts")};

const FAKE_BFF = ${JSON.stringify(FAKE_BFF)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = (entry) => appendFileSync(process.env.PBI468_RECORDS, JSON.stringify(entry) + "\\n");

function processes() {
  const pids = [];
  for (const e of readdirSync("/proc")) {
    if (!/^\\d+$/.test(e)) continue;
    try {
      const stat = readFileSync("/proc/" + e + "/stat", "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      if (state !== "Z" && state !== "X") pids.push(Number(e));
    } catch {}
  }
  return pids;
}

Before({ timeout: 60000 }, function ({ pickle }) {
  this.pbi468practice = pickle.name;
  record({ event: "start", scenario: pickle.name, at: Date.now(), pids: processes() });
});

After({ timeout: 60000 }, function ({ pickle }) {
  record({ event: "end", scenario: pickle.name, at: Date.now() });
});

/** Starts a stand-in BFF through PBI 288's startBff, the shared BFF start step, as a scenario of PBI 288's would. */
async function start(world, mode) {
  const c = ctx(world);
  c.port = await freePort();
  c.main = FAKE_BFF;
  c.env = {
    PORT: String(c.port),
    BFF_ORIGIN: "http://localhost:" + c.port,
    PBI468_MODE: mode,
    PBI468_RECORDS: process.env.PBI468_RECORDS,
    PBI468_SCENARIO: world.pbi468practice,
  };
  await startBff(c);
  return c;
}

Given("the PBI 468 practice scenario starts a {string} BFF", { timeout: 60000 }, async function (mode) {
  await start(this, mode);
});

Given("the PBI 468 practice scenario starts a {string} BFF and records whether it answers", { timeout: 60000 }, async function (mode) {
  const c = await start(this, mode);
  record({ event: "answered", scenario: this.pbi468practice, port: c.port, answered: await answers(c.port) });
});

Given("the PBI 468 practice scenario starts a BFF that never answers, and gives up on it after {int} seconds", { timeout: 3000 }, async function (_seconds) {
  await start(this, "silent");
});

When("the PBI 468 practice scenario stops its BFF and starts another on a new port", { timeout: 60000 }, async function () {
  await stopBff(ctx(this));
  await start(this, "plain");
});

When("the PBI 468 practice scenario runs a step that never finishes", { timeout: 2000 }, async function () {
  await new Promise(() => {});
});

When("the PBI 468 practice scenario waits", { timeout: 600000 }, async function () {
  await sleep(590000);
});

When("the PBI 468 practice scenario records the running processes", function () {
  record({ event: "processes", scenario: this.pbi468practice, at: Date.now(), pids: processes() });
});

Then("the PBI 468 practice scenario comes out {string}", function (how) {
  if (how === "wrong") throw new Error("the practice scenario fails on its last step, as the test planned");
});
`;

/** The practice scenario's steps. */
function practiceText(p: Practice): string {
  const steps: string[] = [];
  const ok = 'Then the PBI 468 practice scenario comes out "right"';
  const wrong = 'Then the PBI 468 practice scenario comes out "wrong"';
  switch (p.kind) {
    case "passes":
      steps.push('Given the PBI 468 practice scenario starts a "plain" BFF and records whether it answers', ok);
      break;
    case "fails":
      steps.push('Given the PBI 468 practice scenario starts a "plain" BFF and records whether it answers', wrong);
      break;
    case "stubborn":
      steps.push('Given the PBI 468 practice scenario starts a "stubborn" BFF and records whether it answers', ok);
      break;
    case "stubborn-fails":
      steps.push('Given the PBI 468 practice scenario starts a "stubborn" BFF and records whether it answers', wrong);
      break;
    case "hangs":
      steps.push('Given the PBI 468 practice scenario starts a "plain" BFF', "When the PBI 468 practice scenario runs a step that never finishes", ok);
      break;
    case "fails-starting":
      steps.push("Given the PBI 468 practice scenario starts a BFF that never answers, and gives up on it after 3 seconds", ok);
      break;
    case "two":
      steps.push('Given the PBI 468 practice scenario starts a "plain" BFF', "When the PBI 468 practice scenario stops its BFF and starts another on a new port", ok);
      break;
    case "waits":
      steps.push('Given the PBI 468 practice scenario starts a "plain" BFF', "When the PBI 468 practice scenario waits", ok);
      break;
    case "comes-next":
      steps.push("When the PBI 468 practice scenario records the running processes", ok);
      break;
  }
  return `  Scenario: ${p.name}\n${steps.map((s) => `    ${s}\n`).join("")}`;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_|BDD_WORKERS$)/.test(k)) delete env[k];
  return env;
}

/** A scratch project with the suite's own support code and the practice step file and feature, and its records file. */
function scratch(c: Ctx): { dir: string; records: string; feature: string } {
  const dir = mkdtempSync(join(tmpdir(), "pbi468-practice-"));
  c.dirs.push(dir);
  for (const d of ["node_modules", "src", "scripts"]) symlinkSync(join(repo, d), join(dir, d), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pbi468-practice", private: true, type: "module" }));
  mkdirSync(join(dir, "features", "steps"), { recursive: true });
  symlinkSync(join(repo, "features", "support"), join(dir, "features", "support"), "dir");
  writeFileSync(join(dir, "features", "steps", "practice.steps.ts"), PRACTICE_STEPS);
  const feature = join(dir, "features", "practice.feature");
  writeFileSync(feature, `Feature: PBI 468's practice scenarios\n\n${c.practices.map(practiceText).join("\n")}`);
  const records = join(dir, "records.ndjson");
  writeFileSync(records, "");
  return { dir, records, feature };
}

const recordsFile = (c: Ctx) => (c.live ? join(c.live.dir, "records.ndjson") : undefined);

function readRecords(file: string | undefined): Rec[] {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as Rec];
    } catch {
      return [];
    }
  });
}

function recordsIn(c: Ctx): Rec[] {
  return c.dirs.flatMap((d) => readRecords(join(d, "records.ndjson")));
}

/** Starts `args` from `dir` and keeps its output. */
function launch(c: Ctx, dir: string, args: string[], env: NodeJS.ProcessEnv): Live {
  const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  c.children.push(child);
  const out: string[] = [];
  for (const s of [child.stdout!, child.stderr!]) s.on("data", (b: Buffer) => out.push(b.toString()));
  const ended = new Promise<{ status: number | null; signal: string | null }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal }));
  });
  const live = { child, dir, out, ended };
  c.live = live;
  return live;
}

/** Waits for the live run to end, killing it after `ms`, and reads what it left. */
async function finish(c: Ctx, ms = RUN_TIMEOUT_MS): Promise<Run> {
  const live = c.live;
  assert.ok(live, "no BDD run was started");
  let forced = false;
  const timer = setTimeout(() => {
    forced = true;
    if (live.child.pid !== undefined) {
      for (const k of childrenOf(live.child.pid)) if (!recordsIn(c).some((r) => r.event === "bff" && r.pid === k)) kill(k);
      kill(live.child.pid);
    }
  }, ms);
  const { status, signal } = await live.ended;
  clearTimeout(timer);
  const reportFile = join(live.dir, "report.ndjson");
  const scratchReport = join(live.dir, "reports", "bdd.ndjson");
  const report = existsSync(reportFile) ? readFileSync(reportFile, "utf8") : existsSync(scratchReport) ? readFileSync(scratchReport, "utf8") : "";
  const run: Run = {
    status,
    signal,
    out: live.out.join(""),
    report,
    results: [...classify(report).values()],
    records: readRecords(join(live.dir, "records.ndjson")),
    forced,
  };
  c.run = run;
  return run;
}

const tail = (r: Run) => r.out.split("\n").slice(-40).join("\n");

/** Runs the practice scenarios one after another in a single cucumber worker, and waits for the run to end. */
async function runInOneWorker(world: object): Promise<Run> {
  const c = ctx(world);
  const { dir, records, feature } = scratch(c);
  const env = cleanEnv();
  env.PBI468_RECORDS = records;
  const bin = join(dir, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js");
  const args = [
    bin,
    "--import", "features/support/**/*.ts",
    "--import", "features/steps/**/*.ts",
    "--format", `message:${join(dir, "report.ndjson")}`,
    "--format", "progress",
    "--parallel", "1",
    "--force-exit",
    feature,
  ];
  const run = await inNestedSlot(async () => {
    launch(c, dir, args, env);
    return finish(c);
  });
  for (const p of c.practices) {
    assert.ok(run.results.some((r) => r.name === p.name), `the practice run didn't run "${p.name}":\n${tail(run)}`);
  }
  return run;
}

/** PBI 419's "the two practice scenarios run one after the other in a single cucumber worker", for this item's. */
export async function runTwoPractices(world: object): Promise<void> {
  assert.equal(ctx(world).practices.length, 2, "there aren't two practice scenarios");
  await runInOneWorker(world);
}

function lastRun(world: object): Run {
  const r = ctx(world).run;
  assert.ok(r, "no practice run ran");
  return r;
}

/**
 * How the practice run reported the practice scenario `name`, as cucumber reports a scenario: "red" when a step failed,
 * wherever it was, "green" when every step passed, and "crash" otherwise. src/bdd/messages.ts's classify counts a step
 * that fails before the Then as a crash, as the Red gate reads it, so that is put back as a failure here.
 */
export function practiceResult(world: object, name: string): ScenarioResult {
  const r = lastRun(world).results.find((x) => x.name === name);
  assert.ok(r, `the practice run reported no "${name}"`);
  return r.verdict === "crash" && r.reason.startsWith("FAILED ") ? { ...r, verdict: "red" } : r;
}

const bffsOf = (run: Run, name: string) => run.records.filter((r): r is BffRecord => r.event === "bff" && r.scenario === name);

function startOf(run: Run, name: string): { at: number; pids: number[] } {
  const s = run.records.find((r) => r.event === "start" && r.scenario === name) as { at: number; pids: number[] } | undefined;
  assert.ok(s, `the practice run has no record of "${name}" beginning:\n${tail(run)}`);
  return s;
}

/** Asserts that every BFF `name` started had exited by the time `next` began, and that it started `count` of them. */
function exitedBefore(world: object, name: string, next: string, count: number): void {
  const run = lastRun(world);
  const bffs = bffsOf(run, name);
  assert.equal(bffs.length, count, `"${name}" started ${bffs.length} BFFs, not ${count}:\n${tail(run)}`);
  const began = startOf(run, next);
  const left = bffs.filter((b) => began.pids.includes(b.pid));
  assert.equal(left.length, 0, `when "${next}" began, ${left.map((b) => `the BFF ${b.pid} on port ${b.port}`).join(" and ")} that "${name}" started still ran`);
}

// ---- @ac-1 and @ac-3: practice scenarios in a single cucumber worker ----

const KINDS: [RegExp, Kind][] = [
  [/^that starts a BFF and then passes$/, "passes"],
  [/^that starts a BFF and then fails on its last step$/, "fails"],
  [/^that starts a BFF which keeps running when it is asked to stop$/, "stubborn"],
  [/^that starts a BFF, then runs a step that never finishes and times out$/, "hangs"],
  [/^whose BFF start step fails after the BFF's process has started but before it answers on its port$/, "fails-starting"],
  [/^that starts a BFF, stops it, and starts another on a new port$/, "two"],
  [/^that starts a BFF and records its process and port$/, "passes"],
  [/^that starts a BFF which keeps running when it is asked to stop, records its process and port, then fails on its last step$/, "stubborn-fails"],
];

Given(/^a practice scenario "([^"]*)" tagged with no BFF item's tag (.*)$/, function (name: string, rest: string) {
  const kind = KINDS.find(([re]) => re.test(rest))?.[1];
  assert.ok(kind, `PBI 468's steps can't make a practice scenario "${rest}"`);
  ctx(this).practices.push({ name, kind });
});

Given("a practice scenario {string} that does nothing but record the running processes when it begins", function (name: string) {
  const c = ctx(this);
  assert.equal(c.practices.length, 1, `"${name}" must follow exactly one practice scenario, not ${c.practices.length}`);
  assert.ok(c.practices.every((p) => p.name !== name), `a practice scenario is already named "${name}"`);
  c.practices.push({ name, kind: "comes-next" });
});

When("{string} runs in a single cucumber worker and ends", innerRun, async function (name: string) {
  const c = ctx(this);
  assert.deepEqual(c.practices.map((p) => p.name), [name], `"${name}" isn't the one practice scenario`);
  await runInOneWorker(this);
});

Then("{string} is reported as passed", function (name: string) {
  const r = practiceResult(this, name);
  assert.equal(r.verdict, "green", `"${name}" is reported ${r.verdict}${r.reason ? `: ${r.reason}` : ""}`);
});

Then("the BFF that {string} started had exited before {string} began", function (name: string, next: string) {
  exitedBefore(this, name, next, 1);
});

Then("the BFF process that {string} started had exited before {string} began", function (name: string, next: string) {
  exitedBefore(this, name, next, 1);
});

Then("both BFFs that {string} started had exited before {string} began", function (name: string, next: string) {
  exitedBefore(this, name, next, 2);
});

Then("no process {string} recorded is the BFF that {string} started", function (next: string, name: string) {
  const run = lastRun(this);
  const bffs = bffsOf(run, name);
  assert.equal(bffs.length, 1, `"${name}" started ${bffs.length} BFFs, not one`);
  const seen = run.records.find((r) => r.event === "processes" && r.scenario === next) as { pids: number[] } | undefined;
  assert.ok(seen, `"${next}" recorded no processes`);
  assert.ok(!seen.pids.includes(bffs[0].pid), `"${next}" recorded the BFF ${bffs[0].pid} that "${name}" started, still running`);
});

/** The one BFF the one practice scenario started. */
function theBff(world: object): BffRecord {
  const c = ctx(world);
  const run = lastRun(world);
  const bffs = bffsOf(run, c.practices[0].name);
  assert.equal(bffs.length, 1, `"${c.practices[0].name}" started ${bffs.length} BFFs, not one:\n${tail(run)}`);
  return bffs[0];
}

Then("the BFF answered on its recorded port while {string} ran", function (name: string) {
  const b = theBff(this);
  const a = lastRun(this).records.find((r) => r.event === "answered" && r.scenario === name) as { port: number; answered: boolean } | undefined;
  assert.ok(a, `"${name}" recorded no check of its BFF's port`);
  assert.equal(a.port, b.port, `"${name}" checked port ${a.port}, not its BFF's ${b.port}`);
  assert.ok(a.answered, `the BFF didn't answer on port ${b.port} while "${name}" ran`);
});

Then("no process with the BFF's recorded process id is running", function () {
  const b = theBff(this);
  assert.ok(!running(b.pid), `the BFF's process ${b.pid} is still running`);
});

Then("the test can open a server of its own on the BFF's recorded port", async function () {
  const b = theBff(this);
  assert.ok(await free(b.port), `the test can't open a server on port ${b.port}, the BFF's`);
});

// ---- @ac-2: a whole BDD run ----

const EACH = /^a BDD run of practice scenarios in (\d+) cucumber workers, none tagged with a BFF item's tag, each of which starts a BFF( and then waits)?$/;

Given(EACH, function (workers: string, waits: string | undefined) {
  const c = ctx(this);
  c.workers = Number(workers);
  assert.ok(Number.isInteger(c.workers) && c.workers > 0, `"${workers}" isn't a worker count`);
  assert.equal(c.practices.length, 0, "the BDD run already has practice scenarios");
  const count = waits ? c.workers : 4;
  for (let i = 1; i <= count; i++) c.practices.push({ name: `Practice ${i}`, kind: waits ? "waits" : "passes" });
});

Given("every practice scenario passes", function () {
  assert.ok(ctx(this).practices.every((p) => p.kind === "passes"), "not every practice scenario passes");
});

/** Turns the run's first practice scenario, which until now passes, into `kind`. */
function setFirstKind(world: object, kind: Kind): void {
  const first = ctx(world).practices[0];
  assert.ok(first, "the BDD run has no practice scenario to change");
  assert.equal(first.kind, "passes", `the first practice scenario is already "${first.kind}", not one that passes`);
  first.kind = kind;
}

Given("one practice scenario fails on its last step", function () {
  setFirstKind(this, "fails");
});

Given("one practice scenario's BFF keeps running when it is asked to stop", function () {
  setFirstKind(this, "stubborn");
});

Given("one practice scenario runs a step that times out", function () {
  setFirstKind(this, "hangs");
});

/** Starts the practice scenarios as `node scripts/bdd.ts`, what `npm run bdd` runs, in the scenario's worker count. */
function startBddRun(world: object): Live {
  const c = ctx(world);
  if (c.live) return c.live;
  const { dir, records, feature } = scratch(c);
  const env = cleanEnv();
  env.PBI468_RECORDS = records;
  env.BDD_WORKERS = String(c.workers ?? 2);
  return launch(c, dir, [join(dir, "scripts", "bdd.ts"), "--format", "progress", "--force-exit", feature], env);
}

const bffs = (c: Ctx) => readRecords(recordsFile(c)).filter((r): r is BffRecord => r.event === "bff");

Given("every practice scenario's BFF answers on its port", innerRun, async function () {
  const c = ctx(this);
  const live = startBddRun(this);
  const end = Date.now() + RUN_TIMEOUT_MS;
  for (;;) {
    const list = bffs(c);
    if (list.length === c.practices.length) {
      const up = await Promise.all(list.map((b) => answers(b.port)));
      if (up.every(Boolean)) return;
    }
    const done = live.child.exitCode !== null || live.child.signalCode !== null;
    assert.ok(!done && Date.now() < end, `the practice scenarios' BFFs didn't all answer: ${list.length} of ${c.practices.length} started:\n${live.out.join("").split("\n").slice(-40).join("\n")}`);
    await sleep(250);
  }
});

When("the BDD run ends", innerRun, async function () {
  const c = ctx(this);
  await inNestedSlot(async () => {
    startBddRun(this);
    await finish(c);
  });
});

When(/^the run is sent (SIGINT|SIGTERM)$/, function (signal: NodeJS.Signals) {
  const live = ctx(this).live;
  assert.ok(live, "no BDD run is running");
  assert.ok(live.child.kill(signal), `the run couldn't be sent ${signal}`);
});

When("one cucumber worker's process is killed outright", function () {
  const live = ctx(this).live;
  assert.ok(live?.child.pid !== undefined, "no BDD run is running");
  // cucumber-js runs its workers as threads of the one cucumber-js process `npm run bdd` starts.
  const cucumber = childrenOf(live.child.pid).filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("cucumber");
    } catch {
      return false;
    }
  });
  assert.equal(cucumber.length, 1, `the run has ${cucumber.length} cucumber-js processes`);
  process.kill(cucumber[0], "SIGKILL");
});

When("the run ends", innerRun, async function () {
  await finish(ctx(this), 60_000);
});

Then(/^the run's exit code says it (passed|failed|did not pass)$/, function (outcome: string) {
  const r = lastRun(this);
  const code = r.status === null ? `signal ${r.signal}` : `code ${r.status}`;
  if (outcome === "passed") assert.equal(r.status, 0, `the run exited with ${code}:\n${tail(r)}`);
  else assert.ok(r.status !== 0, `the run exited with ${code}:\n${tail(r)}`);
});

function runBffs(world: object): BffRecord[] {
  const r = lastRun(world);
  const list = r.records.filter((x): x is BffRecord => x.event === "bff");
  assert.ok(list.length > 0, `the run started no BFF:\n${tail(r)}`);
  return list;
}

Then("no BFF process the run started is still running", function () {
  const left = runBffs(this).filter((b) => running(b.pid));
  assert.equal(left.length, 0, `${left.length} BFFs the run started still run: ${left.map((b) => `${b.pid} on port ${b.port}, of "${b.scenario}"`).join("; ")}`);
});

Then("every port a BFF in the run listened on is free", async function () {
  const taken: number[] = [];
  for (const b of runBffs(this)) if (!(await free(b.port))) taken.push(b.port);
  assert.deepEqual(taken, [], `ports ${taken.join(", ")}, which the run's BFFs listened on, are taken`);
});

Given("a BFF the test started itself, outside any BDD run, answering on its port", { timeout: 60_000 }, async function () {
  const c = ctx(this);
  const port = await freePort();
  const child = spawn(process.execPath, [FAKE_BFF], { cwd: repo, env: { PATH: process.env.PATH ?? "", PORT: String(port) }, stdio: "ignore" });
  c.children.push(child);
  assert.ok(child.pid !== undefined, "the test's own BFF didn't start");
  c.outside = { child, pid: child.pid, port };
  const end = Date.now() + 30_000;
  while (!(await answers(port))) {
    assert.ok(child.exitCode === null && Date.now() < end, `the test's own BFF didn't answer on port ${port}`);
    await sleep(100);
  }
});

Then("the BFF the test started itself is still running and answering on its port", async function () {
  if (isPbi721(this)) return outsideStillAnswers(this);
  const o = ctx(this).outside;
  assert.ok(o, "the test started no BFF of its own");
  assert.ok(running(o.pid), `the test's own BFF ${o.pid} isn't running`);
  assert.ok(await answers(o.port), `the test's own BFF doesn't answer on port ${o.port}`);
});
