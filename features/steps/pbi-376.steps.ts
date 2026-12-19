// Step definitions for features/pbi-376-standby-takeover-passes-every-time.feature.
//
// Every scenario runs the real `npm run bdd:repeat` from the repo root as a child process and reads its exit code and
// its output, stdout and stderr together. The script is expected to:
// - run cucumber-js as `npm run bdd` does (the same `--import "features/steps/**/*.ts"`), in the directory named by
//   BDD_REPEAT_CWD when that is set and in the repo root otherwise, passing its own environment on to each run;
// - name each failed run with a line holding "run <i> of <n> failed";
// - end with "<passed> of <n> runs passed";
// - say `no scenario is named "<name>"` when no scenario has the name, and that "the run count must be a whole number
//   above zero" when --times isn't one, running nothing in that case;
// - print each failed run's own output, so the reason a run failed can be read from the script's output.
//
// Practice scenarios. A Given writes a small cucumber project into a temp directory: features/practice.feature holds
// one scenario per practice scenario named, and features/steps/practice.steps.ts holds its one step. node_modules is a
// link to the repo's. The step appends "start <i>" and "end <i>" to <scenario>.runs as each run starts and ends, and
// fails on the runs <scenario>.plan.json lists. So the test sets which runs pass, and reads how many ran and in what order.
//
// PBI 157's scenarios. The @ac-2 and @ac-3 scenarios run the real takeover and second worker scenarios. The @ac-4
// scenarios break the takeover on purpose through PBI376_FAULT, which the script passes on to each run. The hooks at the
// bottom of this file read it in that inner run, for @pbi-157 scenarios only, and do nothing when it isn't set:
// - "never": a session of the test's own waits on the worker lock before the first worker's lock connection is ended,
//   so Postgres hands the lock to it and not to the standby, and it keeps the lock until the scenario ends.
// - "late": the same, but the test's session gives the lock back 45 seconds after the first worker's lock session ended.
// - "first-keeps-working": the first worker's lock connection hides its own end from the worker, so the worker keeps
//   ticking without the lock. Each run under it notes for bdd:repeat's report how the first worker heard of its lost
//   lock, or that it never heard (PBI 571).
// PBI 435's scenarios run PBI 157's workers in their own process, and set the "never" and "late" faults with this file's
// Givens. So the hooks read the fault from the scenario's own context as well, for @pbi-435 scenarios, where no
// PBI376_FAULT is set. A PBI 435 scenario can also hand bdd:repeat more environment for its inner runs, through `env`.
import { After, AfterAll, AfterStep, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { HEARD_BY, LOCK_CHECK_MS, LostLock, WORKER_LOCK_KEY } from "../../src/worker/main.ts";
import { NOTE } from "../../src/bdd/repeat.ts";
import { inTurn } from "../../src/bdd/ahead.ts";
import { processIdentity } from "../../src/bdd/process-identity.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p157 } from "./pbi-157.steps.ts";
import { inNestedSlot } from "../support/nested-runs.ts";
import { clockTimeout, moved, onFakeClocks, passWithin } from "../support/worker-clocks.ts";

const repo = process.cwd();
/** Long enough for 20 runs of the takeover scenario back to back. */
const REPEAT_TIMEOUT_MS = 90 * 60_000;
const FAULT_ENV = "PBI376_FAULT";
type Fault = "never" | "late" | "first-keeps-working";
/** How long after the first worker loses its lock the "late" fault gives the lock back. */
const LATE_MS = 45_000;

type Practice = { dir: string; scenarios: Map<string, number[]> };
type Ctx = {
  practice?: Practice;
  fault?: Fault;
  result?: { code: number | null; signal: NodeJS.Signals | null; out: string };
  /** More environment for the script's runs, as PBI 435's late lock-loss notice. */
  env?: Record<string, string>;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi376?: Ctx };
  w.pbi376 ??= {};
  return w.pbi376;
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

// ---- Practice scenarios ----

const PRACTICE_STEPS = `import { Given } from "@cucumber/cucumber";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.PBI376_PRACTICE_DIR;
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

Given("the practice scenario {string} counts", async function (name) {
  if (!dir) throw new Error("PBI376_PRACTICE_DIR isn't set in the run");
  const runs = join(dir, slug(name) + ".runs");
  const before = existsSync(runs) ? readFileSync(runs, "utf8").split("\\n").filter((l) => l.startsWith("start ")).length : 0;
  const i = before + 1;
  appendFileSync(runs, "start " + i + "\\n");
  await new Promise((r) => setTimeout(r, 150));
  appendFileSync(runs, "end " + i + "\\n");
  const plan = JSON.parse(readFileSync(join(dir, slug(name) + ".plan.json"), "utf8"));
  if (plan.includes(i)) throw new Error("practice run " + i + " of " + name + " fails, as the test planned");
});
`;

function writePractice(p: Practice): void {
  mkdirSync(join(p.dir, "features", "steps"), { recursive: true });
  const scenarios = [...p.scenarios.keys()].map((name) => `  Scenario: ${name}\n    Given the practice scenario "${name}" counts\n`);
  writeFileSync(join(p.dir, "features", "practice.feature"), `Feature: Practice scenarios for PBI 376\n\n${scenarios.join("\n")}`);
  writeFileSync(join(p.dir, "features", "steps", "practice.steps.ts"), PRACTICE_STEPS);
  for (const [name, fails] of p.scenarios) writeFileSync(join(p.dir, `${slug(name)}.plan.json`), JSON.stringify(fails));
}

function practice(world: object): Practice {
  const c = ctx(world);
  if (!c.practice) {
    const dir = mkdtempSync(join(tmpdir(), "pbi376-practice-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pbi376-practice", private: true, type: "module" }));
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
    c.practice = { dir, scenarios: new Map() };
  }
  return c.practice;
}

function addPractice(world: object, name: string, fails: number[]): void {
  const p = practice(world);
  p.scenarios.set(name, fails);
  writePractice(p);
}

/** The practice scenario's run log: "start <i>" and "end <i>" lines, in the order they were written. */
function runLog(world: object, name: string): string[] {
  const p = ctx(world).practice;
  assert.ok(p, "no practice scenario was set up");
  const file = join(p.dir, `${slug(name)}.runs`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

const starts = (log: string[]) => log.filter((l) => l.startsWith("start ")).length;

function onlyPractice(world: object): string {
  const p = ctx(world).practice;
  assert.ok(p && p.scenarios.size === 1, "the scenario names no single practice scenario");
  return [...p.scenarios.keys()][0];
}

/** "2 and 4", "1, 2 and 3" or "1" as numbers. */
function runList(text: string): number[] {
  return text.split(/,|\band\b/).map((s) => s.trim()).filter(Boolean).map(Number);
}

// ---- Running the script ----

type Result = NonNullable<Ctx["result"]>;
type Run = Promise<Result>;

/** Starts `npm run bdd:repeat -- <args>` from the repo root, with the practice project and the fault in its environment. */
function startRepeat(args: string[], opts: { practiceDir?: string; fault?: Fault; env?: Record<string, string>; base?: NodeJS.ProcessEnv }): Run {
  const env: NodeJS.ProcessEnv = { ...(opts.base ?? process.env) };
  delete env[FAULT_ENV];
  delete env.BDD_REPEAT_CWD;
  for (const k of EXTRA_ENV) delete env[k];
  Object.assign(env, opts.env);
  if (opts.practiceDir) {
    env.BDD_REPEAT_CWD = opts.practiceDir;
    env.PBI376_PRACTICE_DIR = opts.practiceDir;
  }
  if (opts.fault) env[FAULT_ENV] = opts.fault;
  const start = () => {
    const child = spawn("npm", ["run", "--silent", "bdd:repeat", "--", ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: string[] = [];
    for (const s of [child.stdout, child.stderr]) s.on("data", (b: Buffer) => out.push(b.toString()));
    return new Promise<Result>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal, out: out.join("") }));
    });
  };
  // A run of the repo's own scenarios loads the whole suite, so it takes one of the suite's few nested-run slots
  // (features/support/nested-runs.ts). A practice project's run is small and doesn't.
  const promise = opts.practiceDir ? start() : inNestedSlot(start);
  promise.catch(() => {});
  return promise;
}

// The @ac-4 scenarios each run the takeover scenario 3 times under one fault, and each of those runs waits out the
// whole 30 seconds before it fails, so the three one after another would take over 5 minutes of the 15 a cell gives
// `npm run bdd`. The faults don't touch each other: every inner run starts its own Postgres and its own workers. So
// the first of them starts the script for every fault with the same arguments, and each scenario reads the run made
// with its own fault, so the other two scenarios find theirs done or under way. A run no scenario reads, as when only
// one of them is selected, is waited for once the suite ends. It isn't killed, because the Postgres server each inner
// run starts outlives a killed run.
// cucumber-js runs its workers as threads of one process, each with its own module state, so "the first of them" is
// the first across every worker: the worker that makes the arguments' directory under AHEAD starts the runs, and
// writes each one's result there as it ends, and a scenario on any worker reads its fault's result from there. The
// three scripts run one after another, not at once. Each inner run loads the whole suite, and three of them beside
// the @ac-2 and @ac-3 runs and the suite's own workers ran a cell's 4 GiB out of memory.
// "first-keeps-working" holds in CI since #571, so its scenario runs there too and its runs are started ahead with the
// others.
export const FAULTS: Fault[] = ["never", "late", "first-keeps-working"];
/**
 * Where the runs started ahead leave their results, one directory per arguments, shared by this process's workers. It
 * is named for the process's id and start time, so a directory an earlier process with the same id left isn't taken
 * for this one's, whose scenarios would wait out REPEAT_TIMEOUT_MS for results no run writes (#649).
 */
const AHEAD = join(tmpdir(), `pbi376-ahead-${processIdentity()}`);
/** The runs this worker started ahead, which it waits for once the suite ends. */
const startedHere: Promise<void>[] = [];

function faultRun(fault: Fault, args: string[]): Run {
  const dir = join(AHEAD, createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16));
  mkdirSync(AHEAD, { recursive: true });
  try {
    mkdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return readAhead(join(dir, `${fault}.json`));
  }
  // The scenario's own fault first, then the others.
  const order = [fault, ...FAULTS.filter((f) => f !== fault)];
  // Each script starts under the environment as it is now, not as it is when its turn comes (src/bdd/ahead.ts).
  const all = inTurn(order, (f, base) =>
    // A script that couldn't start leaves its error as its output, so the scenario that reads it fails on it.
    startRepeat(args, { fault: f, base }).catch((e: unknown): Result => ({ code: null, signal: null, out: String(e) })),
  (f, r) => {
    writeFileSync(join(dir, `${f}.json.tmp`), JSON.stringify(r));
    renameSync(join(dir, `${f}.json.tmp`), join(dir, `${f}.json`));
  });
  startedHere.push(all);
  return readAhead(join(dir, `${fault}.json`));
}

/** The result a run started ahead writes to `file`, once it's there. */
async function readAhead(file: string): Promise<Result> {
  const until = Date.now() + REPEAT_TIMEOUT_MS;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`no run started ahead wrote ${file}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  const result = JSON.parse(readFileSync(file, "utf8")) as Result;
  rmSync(file, { force: true });
  return result;
}

AfterAll({ timeout: REPEAT_TIMEOUT_MS }, async function () {
  await Promise.allSettled(startedHere.splice(0));
});

async function repeat(world: object, args: string[]): Promise<void> {
  const c = ctx(world);
  const run = c.fault && !c.practice && !c.env ? faultRun(c.fault, args) : startRepeat(args, { practiceDir: c.practice?.dir, fault: c.fault, env: c.env });
  c.result = await run;
  process.stdout.write(c.result.out);
}

function result(world: object): NonNullable<Ctx["result"]> {
  const r = ctx(world).result;
  assert.ok(r, "the script never ran");
  return r;
}

/** The runs the script named as failed. */
export function failedRuns(out: string): number[] {
  return [...new Set([...out.matchAll(/\brun (\d+) of \d+ failed\b/gi)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

// ---- Hooks ----

After({ tags: "@pbi-376" }, function () {
  const p = ctx(this).practice;
  if (p) rmSync(p.dir, { recursive: true, force: true });
});

// ---- Given ----

Given("a practice scenario {string} that passes on every run", function (name: string) {
  addPractice(this, name, []);
});

Given("a practice scenario {string} that fails on runs {int} and {int} and passes on the others", function (name: string, a: number, b: number) {
  addPractice(this, name, [a, b]);
});

Given("a practice scenario {string} that fails on run {int} and passes on the others", function (name: string, a: number) {
  addPractice(this, name, [a]);
});

Given("the standby is kept from ever taking the worker lock", function () {
  ctx(this).fault = "never";
});

Given("the standby takes the worker lock only {int} seconds after the first worker loses it", function (s: number) {
  assert.equal(s * 1_000, LATE_MS, `the "late" fault gives the lock back ${LATE_MS / 1_000} seconds after, not ${s}`);
  ctx(this).fault = "late";
});

Given("the first worker keeps working after it loses its lock connection", function () {
  ctx(this).fault = "first-keeps-working";
});

// ---- When ----

When(/^the owner runs `npm run bdd:repeat -- --times (\d+) --name "(.*)"`$/, { timeout: REPEAT_TIMEOUT_MS }, async function (times: string, name: string) {
  await repeat(this, ["--times", times, "--name", name]);
});

When("the owner runs bdd:repeat {int} times on {string}", { timeout: REPEAT_TIMEOUT_MS }, async function (times: number, name: string) {
  await repeat(this, ["--times", String(times), "--name", name]);
});

When("the owner runs bdd:repeat for {string} with the run count {string}", long, async function (name: string, times: string) {
  await repeat(this, ["--times", times, "--name", name]);
});

When("the owner runs bdd:repeat for {string} with the run count missing", long, async function (name: string) {
  await repeat(this, ["--name", name]);
});

// ---- Then ----

Then("the script exits with code {int}", function (code: number) {
  const r = result(this);
  assert.equal(r.code, code, `the script exited with code ${r.code}, signal ${r.signal}:\n${r.out}`);
});

Then("the script exits with a non-zero code", function () {
  const r = result(this);
  assert.ok(r.code !== null && r.code !== 0, `the script exited with code ${r.code}, signal ${r.signal}:\n${r.out}`);
});

Then("the script reports that {int} of {int} runs passed", function (passed: number, n: number) {
  const r = result(this);
  const m = [...r.out.matchAll(/\b(\d+) of (\d+) runs passed\b/gi)].at(-1);
  assert.ok(m, `the script reports no count of runs passed:\n${r.out}`);
  assert.deepEqual([Number(m[1]), Number(m[2])], [passed, n], `the script reports ${m[0]}`);
});

Then(/^the script names runs? ([\d, and]+) as failed$/, function (list: string) {
  const r = result(this);
  const named = failedRuns(r.out);
  for (const i of runList(list)) assert.ok(named.includes(i), `the script doesn't name run ${i} as failed, only ${JSON.stringify(named)}:\n${r.out}`);
});

Then("the script names no other run as failed", function () {
  const r = result(this);
  // The scenario's own list: the practice scenario's planned failures.
  const p = ctx(this).practice!;
  const planned = [...p.scenarios.values()].flat().sort((a, b) => a - b);
  assert.deepEqual(failedRuns(r.out), planned, `the script names other runs as failed:\n${r.out}`);
});

Then("the practice scenario ran {int} times, one run after another", function (n: number) {
  const log = runLog(this, onlyPractice(this));
  assert.equal(starts(log), n, `the practice scenario ran ${starts(log)} times`);
  const inOrder = Array.from({ length: n }, (_, i) => [`start ${i + 1}`, `end ${i + 1}`]).flat();
  assert.deepEqual(log, inOrder, "the runs overlapped or ran out of order");
});

Then("the practice scenario ran {int} times", function (n: number) {
  const log = runLog(this, onlyPractice(this));
  assert.equal(starts(log), n, `the practice scenario ran ${starts(log)} times`);
});

Then("the practice scenario {string} ran {int} times", function (name: string, n: number) {
  const log = runLog(this, name);
  assert.equal(starts(log), n, `the practice scenario "${name}" ran ${starts(log)} times`);
});

Then("the practice scenario {string} never ran", function (name: string) {
  const log = runLog(this, name);
  assert.equal(starts(log), 0, `the practice scenario "${name}" ran ${starts(log)} times`);
});

Then("the script says no scenario is named {string}", function (name: string) {
  const r = result(this);
  assert.ok(r.out.includes(`no scenario is named "${name}"`), `the script doesn't say no scenario is named "${name}":\n${r.out}`);
});

Then("the script says the run count must be a whole number above zero", function () {
  const r = result(this);
  assert.match(r.out, /run count must be a whole number above zero/i);
});

Then("each run failed because the second worker launched no cell for item {string} within {int} seconds", function (name: string, s: number) {
  const r = result(this);
  // PBI 157's takeover Then times out with the first, once its seconds from the lock loss are up. PBI 435's Then "the
  // second worker has launched a cell for item" fails with the second (PBI 581).
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const because = new RegExp(`timed out waiting until the second worker launches item ${esc}'s cell`
    + `|the second worker launched no cell for item ${esc} within ${s} seconds of the lock loss`, "g");
  const n = failedRuns(r.out).length;
  assert.ok(n > 0, `the script names no run as failed:\n${r.out}`);
  const seen = [...r.out.matchAll(because)].length;
  assert.ok(seen >= n, `${seen} of the ${n} failed runs failed because the second worker launched no cell for item ${name} in time:\n${r.out}`);
  // And each run waited for this scenario's deadline: the inner run's hook below says what its Then waited for.
  const waits = [...r.out.matchAll(DEADLINE_LINE)].filter((m) => m[1] === name).map((m) => ({ deadline: Number(m[2]), gaveUpMs: Number(m[3]) }));
  assert.ok(waits.length >= n, `${waits.length} of the ${n} failed runs said what deadline they waited for:\n${r.out}`);
  for (const w of waits) {
    assert.equal(w.deadline, s, `a run waited ${w.deadline} seconds for item ${name}'s cell, not ${s}`);
    assert.ok(w.gaveUpMs >= s * 1_000 && w.gaveUpMs < s * 1_000 + DEADLINE_SLACK_MS, `a run gave up ${w.gaveUpMs} ms after the lock loss, not just after ${s} seconds`);
  }
});

// ---- PBI 157's faults, read in the inner run ----

/** The environment other features' scenarios hand the script's runs, which a run of the script doesn't inherit unless set. */
const EXTRA_ENV = ["PBI435_LATE_NOTICE_S", "PBI581_KEEP_FROM_CLAIMING", "PBI581_CI", "PBI571_NEWS_THROUGH", "PBI571_NEWS_RUN", "PBI571_RUN_COUNT"];

/** The fault of the run: PBI376_FAULT in a run of the script, or the PBI 435 scenario's own. */
const fault = (world: object, tags: readonly { name: string }[] = []) =>
  (process.env[FAULT_ENV] as Fault | undefined) ?? (tags.some((t) => t.name === "@pbi-435" || t.name === "@pbi-581") ? ctx(world).fault : undefined);
const LOSS_STEP = "the first worker's lock connection is ended by Postgres";
/** PBI 157's takeover Then, whose deadline the "never" and "late" faults make it wait out. */
const TAKEOVER_STEP = /^within (\d+) seconds the second worker launches a cell for item "(.*)"$/;
/** The line the inner run prints when that Then fails: item, the seconds it was given, and when it gave up. */
const DEADLINE_LINE = /PBI376: the takeover Then for item "(.*?)" waited (\d+) seconds and gave up (\d+) ms after the lock loss/g;
/** How long past its deadline the Then may give up: one poll and its queries. Well under the "late" fault's 15 seconds more. */
const DEADLINE_SLACK_MS = 5_000;

type Holder = { client: pg.PoolClient; granted: Promise<unknown>; timer?: NodeJS.Timeout; cancel?: () => void; released?: boolean };
const holders = new WeakMap<object, Holder>();

// "never" and "late": a session of the test's own queues on the worker lock while the first worker still holds it.
// Postgres grants a waiter as soon as the holder's session ends, and a standby's pg_try_advisory_lock fails while one waits.
BeforeStep({ tags: "@pbi-157 or @pbi-435 or (@pbi-581 and (@ac-1 or @ac-3))", ...long }, async function ({ pickle, pickleStep }) {
  const f = fault(this, pickle.tags);
  if ((f !== "never" && f !== "late") || pickleStep.text !== LOSS_STEP) return;
  const client = await need().pool.connect();
  const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
  const granted = client.query("select pg_advisory_lock($1)", [WORKER_LOCK_KEY]);
  granted.catch(() => {});
  holders.set(this, { client, granted });
  const end = Date.now() + 10_000;
  for (;;) {
    const r = await need().pool.query("select 1 from pg_locks where locktype = 'advisory' and not granted and pid = $1", [pid]);
    if (r.rowCount) break;
    assert.ok(Date.now() < end, "the test's session never queued on the worker lock");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
});

AfterStep({ tags: "@pbi-157 or @pbi-435 or (@pbi-581 and (@ac-1 or @ac-3))", ...long }, async function ({ pickle, pickleStep }) {
  if (fault(this, pickle.tags) !== "late" || pickleStep.text !== LOSS_STEP) return;
  const h = holders.get(this);
  if (!h) return;
  await h.granted;
  const release = () => {
    h.released = true;
    return h.client.query("select pg_advisory_unlock($1)", [WORKER_LOCK_KEY]).catch(() => {});
  };
  // On fake clocks (PBI 396) the 45 seconds are the workers' own, as the takeover Then's 30 are, so a slow machine
  // can't bring the release inside the Then's window. With no fake clock they stay real.
  const c = p157(this);
  if (onFakeClocks(this)) {
    h.cancel = clockTimeout(this, release, Math.max(LATE_MS - (moved(this) - (c.stoppedMoved ?? moved(this))), 0));
    return;
  }
  const lostAt = c.stoppedAt ?? Date.now();
  h.timer = setTimeout(() => void release(), Math.max(lostAt + LATE_MS - Date.now(), 0));
});

/** Says, in an inner run, what deadline a takeover Then for item `name` waited for when it failed, and when it gave up. */
export function sayDeadline(name: string, s: number, gaveUpMs: number): void {
  process.stderr.write(`PBI376: the takeover Then for item "${name}" waited ${s} seconds and gave up ${gaveUpMs} ms after the lock loss\n`);
}

// Under a fault, says what deadline PBI 157's takeover Then waited for when it failed, so the outer Then can check it.
AfterStep({ tags: "@pbi-157" }, function ({ pickleStep, result }) {
  if (!fault(this) || result.status !== "FAILED") return;
  const m = TAKEOVER_STEP.exec(pickleStep.text);
  const lostAt = p157(this).stoppedAt;
  if (!m || lostAt === undefined) return;
  // On fake clocks (PBI 396) the Then's seconds are the workers' own time, so it gave up when they'd moved that far on.
  const ms = onFakeClocks(this) ? moved(this) - (p157(this).stoppedMoved ?? 0) : Date.now() - lostAt;
  sayDeadline(m[2], Number(m[1]), ms);
});

After({ tags: "@pbi-157 or @pbi-435 or (@pbi-581 and (@ac-1 or @ac-3))" }, async function () {
  const h = holders.get(this);
  if (!h) return;
  clearTimeout(h.timer);
  h.cancel?.();
  // Destroyed, not returned to the pool, so its session ends and gives the lock back.
  h.client.release(true);
});

// "first-keeps-working": the first worker's lock client swallows its own error and end, and answers queries once dead.
// The worker also asks Postgres through its pool whether its lock session still holds the lock (PBI 435), so the first
// worker's pool clients answer that question for the lock session as Postgres would were the session still alive:
// it holds the lock. Without that, the worker hears of its lost lock from the pool and stops, and the fault is gone.
// PBI 571's "lets the news through" fault undoes one of those three for the run: newsThrough() below.
// The lock session is known by its pid from its first lock query, not from its error or end: those reach the client
// late (PBI 435), and a pool check in between would hear the truth. Any lock-client query that fails is swallowed the
// same way and marks the client dead, as when the timed check's `select 1` is under way when Postgres ends the session.
// Claims run on the lock client (PBI 582), so a dead lock client sends every query but its lock queries and the
// check's `select 1` to a stand-in client on the same database, opened once. The first worker then still claims and
// commits under the fault, as it did through the pool before, and the takeover still fails as the fault means it to.
type Patched = { query: pg.Client["query"]; emit: pg.Client["emit"] };
let patched: Patched | undefined;
let standIns: Promise<pg.Client>[] = [];

/** Whether the fault answers `text` on a dead lock client itself rather than through its stand-in. */
function deadLockQuery(text: string): boolean {
  return text.includes("advisory") || text.trim() === "select 1";
}

/**
 * The way PBI 571's "lets the news through" fault passes the lost lock on to the first worker in this run, if any:
 * PBI571_NEWS_THROUGH names it, and PBI571_NEWS_RUN, when set, limits it to that run of bdd:repeat. The runs are counted
 * in the file PBI571_RUN_COUNT names, one line per run, since each run is its own process.
 */
type NewsWay = "error" | "end" | "pg_locks";
function newsThrough(): NewsWay | undefined {
  const way = process.env.PBI571_NEWS_THROUGH as NewsWay | undefined;
  if (!way) return undefined;
  const only = process.env.PBI571_NEWS_RUN;
  if (!only) return way;
  const counter = process.env.PBI571_RUN_COUNT;
  assert.ok(counter, "PBI571_NEWS_RUN is set without PBI571_RUN_COUNT");
  appendFileSync(counter, "run\n");
  const run = readFileSync(counter, "utf8").split("\n").filter(Boolean).length;
  return String(run) === only ? way : undefined;
}

/** The way the news of the lost lock is let through in the scenario, when it is. */
const newsWays = new WeakMap<object, NewsWay>();

Before({ tags: "@pbi-157" }, function () {
  if (fault(this) !== "first-keeps-working") return;
  const world = this;
  const through = newsThrough();
  if (through) newsWays.set(world, through);
  const proto = pg.Client.prototype as unknown as Patched;
  patched = { query: proto.query, emit: proto.emit };
  const original = patched;
  const lockClients = new WeakSet<object>();
  const dead = new WeakSet<object>();
  const lockPids = new Set<number>();
  const firstApp = () => p157(world).workers.find((w) => w.name === "first")?.app;
  const deadAnswer = { rows: [{ locked: false }], rowCount: 1 };
  const standInOf = new WeakMap<object, Promise<pg.Client>>();
  const standIn = (c: pg.Client): Promise<pg.Client> => {
    let s = standInOf.get(c);
    if (!s) {
      const params = (c as unknown as { connectionParameters: pg.ClientConfig }).connectionParameters;
      // pg keeps `password` non-enumerable on both the client and its parameters, so a spread drops it; pass it on.
      const password = (c as unknown as { password?: pg.ClientConfig["password"] }).password ?? params.password;
      const sub = new pg.Client({ ...params, password });
      sub.on("error", () => {});
      s = sub.connect().then(() => sub);
      standInOf.set(c, s);
      standIns.push(s);
    }
    return s;
  };
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name;
    if (app && app === firstApp() && text.includes("pg_try_advisory_lock")) {
      lockClients.add(this);
      const own = (this as unknown as { processID?: number | null }).processID;
      if (own) lockPids.add(own);
    }
    if (dead.has(this)) {
      const cb = args.find((a) => typeof a === "function");
      if (deadLockQuery(text) || cb) return Promise.resolve(deadAnswer);
      return standIn(this).then((s) => (original.query as (...a: unknown[]) => Promise<unknown>).apply(s, args));
    }
    const values = Array.isArray(args[1]) ? args[1] : (args[0] as { values?: unknown[] } | undefined)?.values;
    const pid = Number(values?.[0]);
    if (through !== "pg_locks" && app && app === firstApp() && text.includes("pg_locks") && text.includes("pid = $1") && lockPids.has(pid)) {
      const held = { rows: [{ "?column?": 1 }], rowCount: 1 };
      const cb = args.find((a) => typeof a === "function") as ((e: Error | null, r: unknown) => void) | undefined;
      if (cb) return void setImmediate(() => cb(null, held));
      return Promise.resolve(held);
    }
    const out = (original.query as (...a: unknown[]) => unknown).apply(this, args);
    if (!lockClients.has(this) || !(out instanceof Promise)) return out;
    return out.catch((e: unknown) => {
      dead.add(this);
      // Let through, a failed query is an error on the lock connection the worker hears of.
      if (through === "error") throw e;
      return deadAnswer;
    });
  } as pg.Client["query"];
  proto.emit = function (this: pg.Client, event: string | symbol, ...args: unknown[]) {
    if (lockClients.has(this) && (event === "error" || event === "end")) {
      dead.add(this);
      if (through !== event) return true;
    }
    return (original.emit as (...a: unknown[]) => boolean).call(this, event, ...args);
  } as pg.Client["emit"];
});

// Let through by pg_locks, the news reaches the first worker only at its next lock check or tick, which its fake clock
// sets (PBI 396). #157's Then that it exits waits in real time and moves no clock, so once its lock connection is
// ended the clocks are moved on until it has exited, by no more than two of its lock checks.
AfterStep({ tags: "@pbi-157", ...long }, async function ({ pickleStep }) {
  if (newsWays.get(this) !== "pg_locks" || pickleStep.text !== LOSS_STEP) return;
  const first = p157(this).workers.find((w) => w.name === "first");
  await passWithin(this, 15_000, () => first?.exit !== undefined, 2 * LOCK_CHECK_MS);
});

/**
 * What the run says, for bdd:repeat's report of it, of how the first worker heard of its lost lock under the fault
 * (PBI 571): by the way its LostLock names, or never, when it hadn't stopped on one by the scenario's end.
 */
export function heardNote(exit: { error?: unknown } | undefined): string {
  const e = exit?.error;
  return e instanceof LostLock ? `${NOTE}the first worker heard of its lost lock by ${HEARD_BY[e.heardBy]}` : `${NOTE}the first worker never heard of its lost lock`;
}

After({ tags: "@pbi-157" }, async function () {
  if (!patched) return;
  // Said before the fault is undone and the workers stopped, either of which would let the news through after all.
  process.stderr.write(`${heardNote(p157(this).workers.find((w) => w.name === "first")?.exit)}\n`);
  const proto = pg.Client.prototype as unknown as Patched;
  proto.query = patched.query;
  proto.emit = patched.emit;
  patched = undefined;
  const opened = standIns;
  standIns = [];
  await Promise.all(opened.map((s) => s.then((c) => c.end()).catch(() => {})));
});
