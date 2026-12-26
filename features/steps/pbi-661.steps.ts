// Step definitions for features/pbi-661-nested-runs-in-memory-bounded-child-processes.feature.
//
// The harness this item adds, as these steps read it:
// - src/bdd/memory.ts sets the suite's memory budget as one constant, MEMORY_BUDGET_BYTES, below 4 GiB, and the
//   threshold for how far a nested-run scenario may grow the test process's resident memory, NESTED_GROWTH_THRESHOLD_MIB.
//   Its comments are the harness's documentation: they state the threshold's value as "<n> MiB" and say it measures the
//   test process's resident memory growth across a nested-run scenario. NESTED_RUN_SCENARIOS lists, by name, the suite's
//   scenarios that start a nested suite or factory run. MEMORY_BUDGET_ENV, in MiB, sets the budget in its place, as a
//   practice run does.
// - src/bdd/nested-runs.ts's startNestedRun starts a nested run in a child process for the scenario running now, with an
//   explicit heap cap below 4 GiB, or the heapCapMiB the step asks for. runNested waits for it. A nested run that ends
//   on a signal, as SIGKILL from the out-of-memory killer, rejects with a message saying its nested run was killed, and
//   one that runs out of heap rejects saying its nested run ran out of heap. One that merely exits non-zero resolves
//   with its code. A nested run still running when its scenario finishes is stopped, and fails the scenario with a
//   message saying it was still running when the scenario finished, naming its process id.
// - `npm run bdd` writes the run's memory record, MemoryRecord in src/bdd/memory.ts, to MEMORY_RECORD in the directory it
//   runs in. A nested-run scenario that grows the test process by more than the threshold fails, with a message naming
//   the threshold, the increase it measured and the scenario. A run whose peak reaches the budget exits non-zero, with
//   a message naming the budget, the peak and the scenarios running at the peak. Sizes are written as "<n> MiB" or
//   "<n> GiB".
//
// "A practice run" is `node scripts/bdd.ts`, the program `npm run bdd` runs, in a scratch directory, so its report and
// its memory record never land on the suite's own. It runs with the worker count cell/Dockerfile sets, as a cell runs
// it, unless the scenario sets its own:
// - On practice scenarios: the scratch directory holds features/support, a link to the suite's own, so its hooks are
//   the very modules the suite runs, features/steps/practice.steps.ts, PRACTICE_STEPS below, and features/practice.feature.
//   The practice steps start their nested runs through startNestedRun and runNested, each running `node -e` on a small
//   program. The memory they hold, in the test process or in a nested run's child, is filled, so it is resident.
// - On the suite's own scenarios: the scratch directory links every top-level entry of the repo but reports, so the run
//   reads the suite as it stands and writes its report and memory record to the scratch directory's own reports.
// Each practice run takes one of the suite's nested-run slots (features/support/nested-runs.ts), and a run of the
// suite's own scenarios, which start nested runs of their own, takes every slot. A run of one suite scenario runs in one
// worker, and the scenarios that ask for a run of the same suite scenarios share one (sharedSuiteRun). A practice run
// is killed, with every process under it, if it outlives its time. The After here kills whatever a run left running.
//
// The @local scenarios start their cell through PBI 798's startCell, with a memory cap of 4 GiB in place of the
// launcher's, and run the suite through PBI 798's "the cell runs `npm run bdd -- --tags {string}` on this checkout".
// The memory record is read from the cell's copy of this checkout. The outer run prints nothing while the cell runs
// the suite, which takes well over an hour, and the watchdog (src/bdd/watchdog.ts) stops a run after BDD_IDLE_SECONDS
// of silence, 600 when unset. So run them with a longer idle window:
//   BDD_IDLE_SECONDS=14400 node scripts/bdd.ts --tags "@pbi-661 and @local"
// @ac-1's practice run of every scenario that starts a nested run is tagged @local too (#1285), since it took one of
// CI's test jobs over 10 minutes. It starts no cell and runs on this machine. CI runs #1285's sample of them instead.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as harness from "../../src/bdd/memory.ts";
import { MEMORY_BUDGET_ENV, MEMORY_RECORD, type MemoryRecord, type ScenarioMemory } from "../../src/bdd/memory.ts";
import { exactName } from "../../src/bdd/repeat.ts";
import { startNestedRun } from "../../src/bdd/nested-runs.ts";
import { processIdentity } from "../../src/bdd/process-identity.ts";
import { REGISTRY_ENV } from "../../src/store/test-db-registry.ts";
import { RUN_PROCESSES } from "../../src/bdd/scenario-processes.ts";
import { inAllNestedSlots, inNestedSlot } from "../support/nested-runs.ts";
import { ctx as p390 } from "./pbi-390.steps.ts";
import { cellRun, removeCells, startCell } from "./pbi-798.steps.ts";

const repo = process.cwd();
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const HARNESS_FILE = join(repo, "src", "bdd", "memory.ts");
const PRACTICE_RUN_MS = 10 * 60_000;
const SUITE_RUN_MS = 60 * 60_000;
/** Room for the wait for a nested-run slot as well, behind other items' runs, which can hold one for minutes. */
const SLOT_WAIT_MS = 30 * 60_000;
const practiceStep = { timeout: PRACTICE_RUN_MS + SLOT_WAIT_MS + 60_000 };
const suiteStep = { timeout: SUITE_RUN_MS + SLOT_WAIT_MS + 60_000 };
const CELL = { timeout: 3 * 60 * 60_000 };

type Kind =
  | "light"
  | "nested-passes"
  | "nested-fails"
  | "nested-killed"
  | "nested-never-exits"
  | "nested-takes-heap"
  | "nested-holds-256"
  | "nested-keeps-512"
  | "holds-256"
  | "holds-256-together"
  // #1317's: a scenario that holds 256 MiB in its worker, one that waits until it does, and the 512 MiB scenario
  // that starts after both and waits to hear the holder's worker's new size (features/steps/pbi-1317.steps.ts).
  | "pbi1317-holder"
  | "pbi1317-filler"
  | "pbi1317-keeps-512"
  // And the case where nothing is held back: a scenario that takes 450 MiB in its worker just after the nested-run
  // scenario "pbi1317-keeps-nothing" starts, and one that waits in the other worker until the taker has started, so that
  // scenario starts after it, in the other worker.
  | "pbi1317-takes-450"
  | "pbi1317-waits"
  | "pbi1317-keeps-nothing";

export type Practice = { name: string; kind: Kind };

type Run = {
  dir: string;
  pid: number | undefined;
  status: number | null;
  signal: string | null;
  out: string;
  report: string;
  record: MemoryRecord | null;
  /** Why the memory record couldn't be read, when it was there but wasn't JSON. */
  recordError?: string;
  forced: boolean;
};

type Ctx = {
  self?: string;
  practices: Practice[];
  env: NodeJS.ProcessEnv;
  /** The suite scenarios a practice run was asked to run. */
  selected?: string[];
  run?: Run;
  harness?: { text: string; budget: unknown; threshold: unknown };
  /** The practice scenario the Thens on "the scenario" and "its message" read, when the run ran more than one. */
  target?: string;
  children: ChildProcess[];
  dirs: string[];
};

export function ctx(world: object): Ctx {
  const w = world as { pbi661?: Ctx };
  w.pbi661 ??= { practices: [], env: {}, children: [], dirs: [] };
  return w.pbi661;
}

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already
  }
};

Before({ tags: "@pbi-661" }, function ({ pickle }) {
  ctx(this).self = pickle.name;
});

/**
 * Kills the processes a scenario's practice runs left running and deletes their scratch folders. #661's After calls it,
 * and so does the After of any scenario that starts a practice run through this file's exports (#1285).
 */
export function cleanUpPracticeRuns(world: object): void {
  const c = (world as { pbi661?: Ctx }).pbi661;
  if (!c) return;
  for (const ch of c.children) if (ch.pid !== undefined && ch.exitCode === null && ch.signalCode === null) killTree(ch.pid);
  for (const d of c.dirs) for (const pid of recordedPids(d)) kill(pid);
  for (const d of c.dirs) rmSync(d, { recursive: true, force: true });
  c.children = [];
  c.dirs = [];
}

After({ tags: "@pbi-661", timeout: 120_000 }, function () {
  cleanUpPracticeRuns(this);
});

After({ tags: "@pbi-661 and @local", timeout: 120_000 }, function () {
  removeCells(this);
});

// ---- processes ----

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

function killTree(pid: number): void {
  for (const k of childrenOf(pid)) killTree(k);
  kill(pid);
}

// ---- sizes and messages ----

/** Every size `text` writes as "<n> MiB" or "<n> GiB", in bytes. */
export function sizes(text: string): number[] {
  return [...text.matchAll(/(\d+(?:\.\d+)?)\s*(MiB|GiB)/g)].map((m) => Number(m[1]) * (m[2] === "GiB" ? GIB : MIB));
}

const mib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;
const tail = (s: string, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

/** Each scenario of a Cucumber Messages report, by name: its worst step status, every message, and whether it finished. */
type Outcome = { status: string; messages: string[]; finished: boolean };

function outcomes(ndjson: string): Map<string, Outcome> {
  const pickles = new Map<string, string>();
  const cases = new Map<string, string>();
  const started = new Map<string, string>();
  const byStart = new Map<string, Outcome>();
  const byName = new Map<string, Outcome>();
  const rank = ["PASSED", "SKIPPED", "PENDING", "UNDEFINED", "AMBIGUOUS", "FAILED"];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    let m: Record<string, Record<string, unknown>>;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.pickle) pickles.set(m.pickle.id as string, m.pickle.name as string);
    else if (m.testCase) cases.set(m.testCase.id as string, m.testCase.pickleId as string);
    else if (m.testCaseStarted) {
      const id = m.testCaseStarted.id as string;
      started.set(id, m.testCaseStarted.testCaseId as string);
      const o: Outcome = { status: "PASSED", messages: [], finished: false };
      byStart.set(id, o);
      const name = pickles.get(cases.get(m.testCaseStarted.testCaseId as string) ?? "");
      if (name !== undefined) byName.set(name, o);
    } else if (m.testStepFinished) {
      const o = byStart.get(m.testStepFinished.testCaseStartedId as string);
      const r = m.testStepFinished.testStepResult as { status: string; message?: string };
      if (!o) continue;
      if (rank.indexOf(r.status) > rank.indexOf(o.status)) o.status = r.status;
      if (r.message) o.messages.push(r.message);
    } else if (m.testCaseFinished) {
      const o = byStart.get(m.testCaseFinished.testCaseStartedId as string);
      if (o) o.finished = true;
    }
  }
  return byName;
}

/**
 * The names of every scenario a report selected, run or not: those it made a test case for. cucumber-js writes a pickle
 * for every scenario of the suite, the ones its --name and --tags leave out included, so a pickle alone isn't one.
 */
function reportedNames(ndjson: string): string[] {
  const pickles = new Map<string, string>();
  const selected: string[] = [];
  for (const line of ndjson.split("\n")) {
    if (!line.includes('"pickle"') && !line.includes('"testCase"')) continue;
    try {
      const m = JSON.parse(line) as { pickle?: { id: string; name: string }; testCase?: { pickleId: string } };
      if (m.pickle) pickles.set(m.pickle.id, m.pickle.name);
      if (m.testCase) selected.push(m.testCase.pickleId);
    } catch {
      // cut short
    }
  }
  return selected.flatMap((id) => (pickles.has(id) ? [pickles.get(id)!] : []));
}

// ---- the practice project ----

const url = (path: string) => JSON.stringify(pathToFileURL(join(repo, path)).href);

const PRACTICE_STEPS = `import { Before, Given, Then } from "@cucumber/cucumber";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BroadcastChannel, threadId } from "node:worker_threads";
import { runNested, startNestedRun } from ${url("src/bdd/nested-runs.ts")};
import { runMemoryDir, SCENARIO_LINES } from ${url("src/bdd/memory.ts")};

const dir = process.env.PBI661_DIR;
const MIB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const record = (entry) => appendFileSync(join(dir, "records.ndjson"), JSON.stringify(entry) + "\\n");

const PROGRAMS = {
  passes: "process.exit(0)",
  fails: "console.error('the practice nested run fails, as the test planned'); process.exit(3)",
  killed: "process.kill(process.pid, 'SIGKILL')",
  "never-exits": "setInterval(() => {}, 1000)",
  "takes-heap": "const a = []; for (;;) a.push(new Array(100000).fill(a.length))",
  "holds-256": "const b = Buffer.alloc(256 * 1024 * 1024, 1); setTimeout(() => b.length, 4000)",
};

Before(function ({ pickle }) {
  this.pbi661practice = pickle.name;
});

Given("the PBI 661 practice scenario holds almost nothing", async function () {
  await sleep(500);
});

Given("the PBI 661 practice scenario holds {int} MiB for {int} seconds", async function (n, seconds) {
  let held = Buffer.alloc(n * MIB, 1);
  await sleep(seconds * 1000);
  held = null;
});

Given("the PBI 661 practice scenario holds {int} MiB until {string} has started too", { timeout: 180000 }, async function (n, other) {
  let held = Buffer.alloc(n * MIB, 1);
  writeFileSync(join(dir, slug(this.pbi661practice) + ".started"), "");
  const end = Date.now() + 120000;
  while (!existsSync(join(dir, slug(other) + ".started"))) {
    if (Date.now() > end) throw new Error("the practice scenario " + JSON.stringify(other) + " never started beside this one");
    await sleep(100);
  }
  await sleep(3000);
  held = null;
});

Given("the PBI 661 practice scenario runs a nested run that {string}", { timeout: 120000 }, async function (kind) {
  const spec = { command: process.execPath, args: ["-e", PROGRAMS[kind]] };
  if (kind === "takes-heap") spec.heapCapMiB = 128;
  if (kind === "never-exits") {
    const run = startNestedRun(spec);
    record({ event: "nested", scenario: this.pbi661practice, pid: run.pid });
    return;
  }
  const r = await runNested(spec);
  if (r.code !== 0 || r.signal) throw new Error("the practice nested run ended with code " + r.code + " and signal " + r.signal);
});

Given("the PBI 661 practice scenario keeps {int} MiB more in the test process", function (n) {
  globalThis.pbi661Kept ??= [];
  globalThis.pbi661Kept.push(Buffer.alloc(n * MIB, 1));
});

Then("the PBI 661 practice scenario passes", function () {});

// #1317's practice steps. PBI1317_MODE says which late report the run reproduces: "unheard", where the other worker
// sends no size at all until the 512 MiB scenario has started, or "stale", where the other worker told its size before
// it took 256 MiB more. 0-pbi1317-hold-reports.ts, in the run's support, drops a worker's size reports while its
// globalThis.pbi1317HoldReports is true.
const ISOLATES = "bdd-memory-isolates";
const WAIT_MS = 600000;

async function waitFor(file, what, every = 100) {
  const end = Date.now() + WAIT_MS;
  while (!existsSync(join(dir, file))) {
    if (Date.now() > end) throw new Error("the practice scenario waited " + WAIT_MS / 1000 + " seconds for " + what);
    await sleep(every);
  }
}

// Resolves on the second size report on the harness's channel that pred accepts, so the harness's own listener in this
// thread, which the same reports reach, has heard the first.
function hear(pred, what) {
  return new Promise((resolve, reject) => {
    const ch = new BroadcastChannel(ISOLATES);
    let n = 0;
    const timer = setTimeout(() => {
      ch.close();
      reject(new Error("the practice scenario never heard " + what));
    }, WAIT_MS);
    ch.onmessage = (e) => {
      if (!pred(e.data) || ++n < 2) return;
      clearTimeout(timer);
      ch.close();
      resolve(e.data);
    };
  });
}

// Waits until the harness has written what it recorded of the scenario name as it finished.
async function finished(name) {
  const file = join(runMemoryDir(process.env), SCENARIO_LINES);
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\\n").filter(Boolean) : [];
    if (lines.some((l) => { try { const r = JSON.parse(l); return r.event === "finish" && r.scenario && r.scenario.name === name; } catch { return false; } })) return;
    if (Date.now() > end) throw new Error("the practice scenario " + JSON.stringify(name) + " never finished beside this one");
    await sleep(100);
  }
}

Given("the PBI 1317 practice scenario takes 256 MiB into its worker's own memory before {string} starts", { timeout: 3 * WAIT_MS }, async function (first) {
  const me = slug(this.pbi661practice);
  writeFileSync(join(dir, me + ".thread"), JSON.stringify({ thread: threadId }));
  if (process.env.PBI1317_MODE === "stale") {
    await waitFor(me + ".heard", "the other worker to hear this worker's size");
    globalThis.pbi1317HoldReports = true;
  }
  let held = Buffer.alloc(256 * MIB, 1);
  writeFileSync(join(dir, me + ".held"), "");
  await waitFor(slug(first) + ".started", JSON.stringify(first) + " to start");
  globalThis.pbi1317HoldReports = false;
  await finished(first);
  if (held.length !== 256 * MIB) throw new Error("the practice scenario lost what it held");
  held = null;
});

Given("the PBI 1317 practice scenario waits until {string} holds its 256 MiB", { timeout: 2 * WAIT_MS }, async function (holder) {
  const h = slug(holder);
  if (process.env.PBI1317_MODE === "stale") {
    await waitFor(h + ".thread", JSON.stringify(holder) + " to start");
    const { thread } = JSON.parse(readFileSync(join(dir, h + ".thread"), "utf8"));
    await hear((d) => d.thread === thread, "the size of the worker running " + JSON.stringify(holder));
    writeFileSync(join(dir, h + ".heard"), "");
  }
  await waitFor(h + ".held", JSON.stringify(holder) + " to hold its 256 MiB");
});

Given("the PBI 1317 practice scenario hears {string}'s worker's new size", { timeout: 2 * WAIT_MS }, async function (holder) {
  writeFileSync(join(dir, slug(this.pbi661practice) + ".started"), "");
  // The channel opened here hears only what the holder's worker posts from now on, after it took the 256 MiB with its
  // reports held back, so each report it hears from that worker counts the 256 MiB.
  const { thread } = JSON.parse(readFileSync(join(dir, slug(holder) + ".thread"), "utf8"));
  await hear((d) => d.thread === thread && d.bytes >= 256 * MIB, "the new size of the worker running " + JSON.stringify(holder));
});

// The case where no report is held back: the other worker takes 450 MiB as soon as the nested-run scenario has started,
// well before its next periodic report, and holds it until the harness has recorded that scenario's finish. Every wait
// here ends on an event, so a slow machine only makes the run longer.
Given("the PBI 1317 practice scenario takes 450 MiB into its worker's own memory once {string} has started, until it has finished", { timeout: 3 * WAIT_MS }, async function (first) {
  writeFileSync(join(dir, slug(this.pbi661practice) + ".thread"), JSON.stringify({ thread: threadId }));
  await waitFor(slug(first) + ".started", JSON.stringify(first) + " to start", 20);
  // The harness's ask was posted before the start file was written, so it is already queued for this thread. Two turns
  // of the event loop let the harness's listener here answer it before the memory is taken.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  let held = Buffer.alloc(450 * MIB, 1);
  await finished(first);
  if (held.length !== 450 * MIB) throw new Error("the practice scenario lost what it held");
  held = null;
});

Given("the PBI 1317 practice scenario waits until {string} has started", { timeout: 2 * WAIT_MS }, async function (taker) {
  await waitFor(slug(taker) + ".thread", JSON.stringify(taker) + " to start");
});

// The nested run lasts until this scenario has heard the taker's worker's size with its 450 MiB in it, twice, so the
// harness's listener in this thread has heard it too before the scenario ends.
Given("the PBI 1317 practice scenario runs a nested run until {string}'s worker has told its 450 MiB, and keeps nothing", { timeout: 2 * WAIT_MS }, async function (taker) {
  const me = slug(this.pbi661practice);
  const end = join(dir, me + ".end");
  const { thread } = JSON.parse(readFileSync(join(dir, slug(taker) + ".thread"), "utf8"));
  const heard = hear((d) => d.thread === thread && d.bytes >= 450 * MIB, "the new size of the worker running " + JSON.stringify(taker));
  writeFileSync(join(dir, me + ".started"), "");
  const program = "const { existsSync } = require('node:fs'); const end = Date.now() + " + WAIT_MS + "; " +
    "const t = setInterval(() => { if (existsSync(process.argv[1])) { clearInterval(t); process.exit(0); } if (Date.now() > end) process.exit(4); }, 50);";
  const run = runNested({ command: process.execPath, args: ["-e", program, end] });
  try {
    await heard;
  } finally {
    writeFileSync(end, "");
  }
  const r = await run;
  if (r.code !== 0 || r.signal) throw new Error("the practice nested run ended with code " + r.code + " and signal " + r.signal);
});
`;

/** #1317's practice support file, loaded before features/support/memory.ts: it holds back a worker's size reports. */
const PBI1317_HOLD_REPORTS = `import { BroadcastChannel } from "node:worker_threads";

globalThis.pbi1317HoldReports = process.env.PBI1317_MODE === "unheard";
const post = BroadcastChannel.prototype.postMessage;
BroadcastChannel.prototype.postMessage = function (message) {
  // A size report is held back; the harness's ask for every thread's size, which carries no size, goes through.
  if (this.name === "bdd-memory-isolates" && globalThis.pbi1317HoldReports && !message?.ask) return;
  return post.call(this, message);
};
`;

function practiceText(p: Practice, all: Practice[]): string {
  const steps: string[] = [];
  switch (p.kind) {
    case "light":
      steps.push("Given the PBI 661 practice scenario holds almost nothing");
      break;
    case "nested-passes":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "passes"');
      break;
    case "nested-fails":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "fails"');
      break;
    case "nested-killed":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "killed"');
      break;
    case "nested-never-exits":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "never-exits"');
      break;
    case "nested-takes-heap":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "takes-heap"');
      break;
    case "nested-holds-256":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "holds-256"');
      break;
    case "nested-keeps-512":
      steps.push('Given the PBI 661 practice scenario runs a nested run that "passes"', "And the PBI 661 practice scenario keeps 512 MiB more in the test process");
      break;
    case "holds-256":
      steps.push("Given the PBI 661 practice scenario holds 256 MiB for 4 seconds");
      break;
    case "pbi1317-holder": {
      const first = all.find((q) => q.kind === "pbi1317-keeps-512");
      steps.push(`Given the PBI 1317 practice scenario takes 256 MiB into its worker's own memory before "${first?.name ?? p.name}" starts`);
      break;
    }
    case "pbi1317-filler": {
      const holder = all.find((q) => q.kind === "pbi1317-holder");
      steps.push(`Given the PBI 1317 practice scenario waits until "${holder?.name ?? p.name}" holds its 256 MiB`);
      break;
    }
    case "pbi1317-keeps-512": {
      const holder = all.find((q) => q.kind === "pbi1317-holder");
      steps.push(
        `Given the PBI 1317 practice scenario hears "${holder?.name ?? p.name}"'s worker's new size`,
        'And the PBI 661 practice scenario runs a nested run that "passes"',
        "And the PBI 661 practice scenario keeps 512 MiB more in the test process",
      );
      break;
    }
    case "pbi1317-takes-450": {
      const first = all.find((q) => q.kind === "pbi1317-keeps-nothing");
      steps.push(`Given the PBI 1317 practice scenario takes 450 MiB into its worker's own memory once "${first?.name ?? p.name}" has started, until it has finished`);
      break;
    }
    case "pbi1317-waits": {
      const taker = all.find((q) => q.kind === "pbi1317-takes-450");
      steps.push(`Given the PBI 1317 practice scenario waits until "${taker?.name ?? p.name}" has started`);
      break;
    }
    case "pbi1317-keeps-nothing": {
      const taker = all.find((q) => q.kind === "pbi1317-takes-450");
      steps.push(`Given the PBI 1317 practice scenario runs a nested run until "${taker?.name ?? p.name}"'s worker has told its 450 MiB, and keeps nothing`);
      break;
    }
    case "holds-256-together": {
      const other = all.find((q) => q.kind === "holds-256-together" && q.name !== p.name);
      steps.push(`Given the PBI 661 practice scenario holds 256 MiB until "${other?.name ?? p.name}" has started too`);
      break;
    }
  }
  steps.push("Then the PBI 661 practice scenario passes");
  return `  Scenario: ${p.name}\n${steps.map((s) => `    ${s}\n`).join("")}`;
}

function addPractice(world: object, kind: Kind, name: string): void {
  ctx(world).practices.push({ kind, name });
}

/** The environment of a practice run: the test's own, without what an outer run or an item's step set. */
function practiceEnv(world: object): NodeJS.ProcessEnv {
  const c = ctx(world);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_)/.test(k)) delete env[k];
  for (const k of ["BDD_WORKERS", MEMORY_BUDGET_ENV, "NODE_OPTIONS", REGISTRY_ENV, RUN_PROCESSES]) delete env[k];
  const workers = (world as { pbi390?: unknown }).pbi390 ? p390(world).workers : undefined;
  // Run the way a cell runs it: with the worker count the cell image sets, unless the scenario sets its own. With
  // cucumber-js's default of 4, each practice run of the suite's own scenarios loaded the whole suite in 4 threads, and
  // two such runs at once took the full suite's peak over its memory budget.
  env.BDD_WORKERS = typeof workers === "string" ? workers : cellWorkers();
  return { ...env, ...c.env };
}

/** The worker count cell/Dockerfile sets. */
function cellWorkers(): string {
  const set = /^ENV\s+BDD_WORKERS=(\S+)/m.exec(readFileSync(join(repo, "cell", "Dockerfile"), "utf8"))?.[1];
  assert.ok(set, "cell/Dockerfile sets no BDD_WORKERS");
  return set;
}

function recordedPids(dir: string): number[] {
  const file = join(dir, "records.ndjson");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      const r = JSON.parse(l) as { pid?: unknown };
      return typeof r.pid === "number" ? [r.pid] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Runs `node scripts/bdd.ts <args>` from `dir` as a nested run of this scenario, killing it with everything under it
 * after `ms`. A practice run is a nested suite run, so it starts through startNestedRun like any other: with the
 * harness's heap cap, or the cap the scenario's own NODE_OPTIONS asks for, as the scenario that starts the practice run
 * as a test process with an 8 GiB cap does, and the harness records it under this scenario. It takes one nested-run
 * slot, or, with `allSlots`, every one, for a run of the suite's own scenarios, which start nested runs of their own.
 */
async function bddIn(world: object, dir: string, args: string[], env: NodeJS.ProcessEnv, ms: number, allSlots = false): Promise<Run> {
  const c = ctx(world);
  return (allSlots ? inAllNestedSlots : inNestedSlot)(async () => {
    const asked = /--max[-_]old[-_]space[-_]size=(\d+)/.exec(env.NODE_OPTIONS ?? "")?.[1];
    // startNestedRun beats while the run runs, so a practice run of many scenarios keeps the outer run's watchdog quiet.
    // Written as one list, so #681's check on the places that start a nested run sees that this one runs scripts/bdd.ts.
    const [command, script] = [process.execPath, "scripts/bdd.ts"];
    const nested = startNestedRun({
      command, args: [join(repo, script), ...args], cwd: dir, env,
      ...(asked ? { heapCapMiB: Number(asked) } : {}),
    });
    const child = nested.child;
    c.children.push(child);
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      // Through the run's own kill too, in the same turn, so the harness reads its end as the step's and not the
      // out-of-memory killer's.
      if (child.pid !== undefined) killTree(child.pid);
      nested.kill("SIGKILL");
    }, ms);
    let status: number | null;
    let signal: string | null;
    let out: string;
    try {
      const ended = await nested.ended;
      ({ code: status, signal, out } = ended);
    } catch (e) {
      // The practice run's output can hold an out-of-heap line of a nested run of its own, which `ended` reads as the
      // practice run's. The step judges the run by its exit and its report, so it takes them as they were.
      out = (e as { out?: string }).out ?? nested.output();
      if (!(e as { out?: string }).out) out += String(e);
      status = child.exitCode;
      signal = child.signalCode;
    }
    clearTimeout(timer);
    const reportFile = join(dir, "reports", "bdd.ndjson");
    const recordFile = join(dir, MEMORY_RECORD);
    let record: MemoryRecord | null = null;
    let recordError: string | undefined;
    if (existsSync(recordFile)) {
      try {
        record = JSON.parse(readFileSync(recordFile, "utf8")) as MemoryRecord;
      } catch (e) {
        recordError = String(e);
      }
    }
    const run: Run = {
      dir,
      pid: child.pid,
      status,
      signal,
      out,
      report: existsSync(reportFile) ? readFileSync(reportFile, "utf8") : "",
      record,
      recordError,
      forced,
    };
    c.run = run;
    return run;
  });
}

/** A practice run on the practice scenarios the Givens set up. */
export async function practiceRun(world: object): Promise<Run> {
  const c = ctx(world);
  const dir = mkdtempSync(join(tmpdir(), "pbi661-practice-"));
  c.dirs.push(dir);
  for (const d of ["node_modules", "src", "scripts"]) symlinkSync(join(repo, d), join(dir, d), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pbi661-practice", private: true, type: "module" }));
  mkdirSync(join(dir, "features", "steps"), { recursive: true });
  if (c.practices.some((p) => p.kind.startsWith("pbi1317-"))) {
    // The suite's own support files, each linked, and #1317's, which sorts first, so it loads before memory.ts.
    mkdirSync(join(dir, "features", "support"));
    for (const e of readdirSync(join(repo, "features", "support"))) symlinkSync(join(repo, "features", "support", e), join(dir, "features", "support", e));
    writeFileSync(join(dir, "features", "support", "0-pbi1317-hold-reports.ts"), PBI1317_HOLD_REPORTS);
  } else symlinkSync(join(repo, "features", "support"), join(dir, "features", "support"), "dir");
  writeFileSync(join(dir, "features", "steps", "practice.steps.ts"), PRACTICE_STEPS);
  writeFileSync(join(dir, "features", "practice.feature"), `Feature: PBI 661's practice scenarios\n\n${c.practices.map((p) => practiceText(p, c.practices)).join("\n")}`);
  writeFileSync(join(dir, "records.ndjson"), "");
  return bddIn(world, dir, [], { ...practiceEnv(world), PBI661_DIR: dir }, PRACTICE_RUN_MS);
}

/** A practice run on the suite's own scenarios `names`, from a directory that links every entry of the repo but reports. */
async function suiteRun(world: object, names: string[]): Promise<Run> {
  const c = ctx(world);
  c.selected = names;
  const dir = mkdtempSync(join(tmpdir(), "pbi661-suite-"));
  c.dirs.push(dir);
  for (const e of readdirSync(repo)) if (e !== "reports") symlinkSync(join(repo, e), join(dir, e));
  mkdirSync(join(dir, "reports"));
  const args = ["--tags", "not @local", ...names.flatMap((n) => ["--name", exactName(n)])];
  const env = practiceEnv(world);
  // One scenario runs in one worker: a second would load the whole suite and wait idle.
  if (names.length === 1) env.BDD_WORKERS = "1";
  return bddIn(world, dir, args, env, SUITE_RUN_MS, true);
}

/**
 * `ndjson` without what it holds of the whole suite: the feature files' sources and parsed documents, the step
 * definitions, and the pickles of scenarios the run made no test case for. cucumber-js writes those for every scenario,
 * some 25 MB, and what the Thens read of a run is its selected scenarios' pickles, test cases and results. So the file
 * a shared run leaves in the temp directory after the test process ends is some tens of KB.
 */
function selectedOnly(ndjson: string): string {
  const lines = ndjson.split("\n");
  const selected = new Set<string>();
  for (const l of lines) {
    if (!l.startsWith('{"testCase":')) continue;
    try {
      selected.add((JSON.parse(l) as { testCase: { pickleId: string } }).testCase.pickleId);
    } catch {
      // a line cut short: kept below as it is
    }
  }
  return lines.filter((l) => {
    if (l.startsWith('{"source":') || l.startsWith('{"gherkinDocument":') || l.startsWith('{"stepDefinition":')) return false;
    if (!l.startsWith('{"pickle":')) return true;
    try {
      return selected.has((JSON.parse(l) as { pickle: { id: string } }).pickle.id);
    } catch {
      return true;
    }
  }).join("\n");
}

/** Where the test process keeps the practice runs of suite scenarios its scenarios share, named for the process. */
const SHARED_RUNS = join(tmpdir(), `pbi661-shared-runs-${processIdentity()}`);

/**
 * A practice run on the suite's own scenarios `names`, shared by every scenario of this test process that asks for a run
 * of the same scenarios. #661's @ac-2, @ac-3 and @ac-4 scenarios each read a different part of one run of #157's
 * standby takeover, and each such run holds every nested-run slot for a minute or more on a cell's 2 CPUs. The first
 * scenario to ask runs it and keeps what it left, its output, report and memory record, in SHARED_RUNS; one that asks
 * while it runs waits for it. cucumber-js's workers are threads with module state of their own, so the run is kept in a
 * file, and a directory made with mkdir marks the one running it. A run whose step failed is kept by no one, so the next
 * scenario to ask runs it again.
 */
async function sharedSuiteRun(world: object, names: string[]): Promise<Run> {
  const c = ctx(world);
  c.selected = names;
  mkdirSync(SHARED_RUNS, { recursive: true });
  const key = createHash("sha256").update(names.join("\n")).digest("hex").slice(0, 16);
  const file = join(SHARED_RUNS, `${key}.json`);
  const lock = join(SHARED_RUNS, `${key}.running`);
  for (;;) {
    if (existsSync(file)) {
      const run = JSON.parse(readFileSync(file, "utf8")) as Run;
      c.run = run;
      return run;
    }
    try {
      mkdirSync(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    try {
      const run = await suiteRun(world, names);
      writeFileSync(`${file}.tmp`, JSON.stringify({ ...run, report: selectedOnly(run.report) }));
      renameSync(`${file}.tmp`, file);
      return run;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

// ---- reading what a run left ----

function lastRun(world: object): Run {
  const r = ctx(world).run;
  assert.ok(r, "no practice run ran");
  return r;
}

function docker(args: string[]): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: 120_000, maxBuffer: 1024 ** 3 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** The run's memory record: the cell's, in a @local scenario, and the last practice run's otherwise. */
function memoryRecord(world: object): MemoryRecord {
  const cell = cellRun(world);
  if (cell.id) {
    const r = docker(["exec", cell.id, "cat", `/tmp/repo/${MEMORY_RECORD}`]);
    assert.equal(r.status, 0, `the run in the cell wrote no memory record at ${MEMORY_RECORD}: ${r.out}`);
    return JSON.parse(r.out) as MemoryRecord;
  }
  const run = lastRun(world);
  assert.ok(!run.recordError, `the practice run's memory record at ${MEMORY_RECORD} isn't JSON: ${run.recordError}`);
  assert.ok(run.record, `the practice run wrote no memory record at ${MEMORY_RECORD}:\n${tail(run.out)}`);
  return run.record;
}

/** The one scenario a practice run ran: the suite scenario it was asked for, or its one practice scenario. */
function target(world: object): string {
  const c = ctx(world);
  if (c.target) return c.target;
  if (c.selected?.length === 1) return c.selected[0];
  assert.equal(c.practices.length, 1, "the practice run ran no single scenario");
  return c.practices[0].name;
}

export function outcomeOf(world: object, name: string): Outcome {
  const run = lastRun(world);
  const o = outcomes(run.report).get(name);
  assert.ok(o, `the practice run reported no "${name}":\n${tail(run.out)}`);
  return o;
}

/** Everything the run said about scenario `name`: its steps' and hooks' messages, and the run's output. */
function messageOf(world: object, name: string): string {
  return [...outcomeOf(world, name).messages, lastRun(world).out].join("\n");
}

export function practiceOf(world: object, kind: Kind): Practice {
  const p = ctx(world).practices.find((q) => q.kind === kind);
  assert.ok(p, `no practice scenario of the kind "${kind}" was set up`);
  return p;
}

function scenarioMemory(world: object, name: string): ScenarioMemory {
  const record = memoryRecord(world);
  assert.ok(Array.isArray(record.scenarios), "the memory record lists no scenarios");
  const s = record.scenarios.find((x) => x.name === name);
  assert.ok(s, `the memory record holds nothing for "${name}"; it holds ${JSON.stringify(record.scenarios.map((x) => x.name))}`);
  return s;
}

function nestedRunsOf(world: object, name: string) {
  const s = scenarioMemory(world, name);
  assert.ok(Array.isArray(s.nestedRuns) && s.nestedRuns.length > 0, `the memory record holds no nested run for "${name}"`);
  return s.nestedRuns;
}

export function assertReports(world: object, name: string, status: "PASSED" | "FAILED"): void {
  const o = outcomeOf(world, name);
  assert.ok(o.finished, `"${name}" never finished:\n${tail(lastRun(world).out)}`);
  assert.equal(o.status, status, `"${name}" reported ${o.status}:\n${o.messages.join("\n") || tail(lastRun(world).out)}`);
}

function assertOutsideTestProcess(world: object, name: string): void {
  const record = memoryRecord(world);
  const runs = nestedRunsOf(world, name);
  assert.ok(typeof record.testPid === "number", "the memory record names no test process");
  for (const r of runs) {
    assert.ok(typeof r.pid === "number", `a nested run of "${name}" has no process id in the memory record`);
    assert.notEqual(r.pid, record.testPid, `a nested run of "${name}" ran in the test process, ${record.testPid}`);
    assert.notEqual(r.pid, lastRun(world).pid, `a nested run of "${name}" ran in the practice run's own process`);
  }
}

function assertExitedByEnd(world: object, name: string): void {
  const s = scenarioMemory(world, name);
  const runs = nestedRunsOf(world, name);
  for (const r of runs) {
    assert.ok(r.exitedAt !== null && r.exitedAt !== undefined, `nested run ${r.pid} of "${name}" never exited`);
    assert.ok(r.exitedAt <= s.finishedAt, `nested run ${r.pid} of "${name}" exited at ${r.exitedAt}, after the scenario finished at ${s.finishedAt}`);
    assert.equal(running(r.pid), false, `nested run ${r.pid} of "${name}" is still running`);
  }
}

export function threshold(): number {
  const t = harness.NESTED_GROWTH_THRESHOLD_MIB;
  assert.ok(typeof t === "number" && Number.isFinite(t) && t > 0, `the harness sets no threshold for a nested-run scenario's growth: NESTED_GROWTH_THRESHOLD_MIB is ${t}`);
  return t;
}

function budget(): number {
  const b = harness.MEMORY_BUDGET_BYTES;
  assert.ok(typeof b === "number" && Number.isFinite(b) && b > 0, `the harness sets no memory budget: MEMORY_BUDGET_BYTES is ${b}`);
  return b;
}

function assertCountsBoth(record: MemoryRecord): void {
  const counted = Array.isArray(record.counted) ? record.counted : [];
  assert.ok(counted.includes("test process") && counted.includes("child processes"), `the memory record counted ${JSON.stringify(record.counted)}, not the test process and its child processes together`);
}

/** The part of the run's output from its first line about the memory budget on. */
function budgetMessage(world: object): string {
  const out = lastRun(world).out;
  const lines = out.split("\n");
  const at = lines.findIndex((l) => /memory budget/i.test(l));
  assert.ok(at >= 0, `the run's output says nothing about its memory budget:\n${tail(out)}`);
  return lines.slice(at).join("\n");
}

/** Whether a scenario named `name` in the suite's feature files is tagged @local, itself or by its feature. */
function taggedLocal(name: string): boolean {
  for (const f of readdirSync(join(repo, "features")).filter((x) => x.endsWith(".feature"))) {
    const lines = readFileSync(join(repo, "features", f), "utf8").split("\n");
    const at = lines.findIndex((l) => l.trim().replace(/^Scenario( Outline)?:\s*/, "") === name && /^\s*Scenario/.test(l));
    if (at < 0) continue;
    const tags: string[] = [];
    for (let i = at - 1; i >= 0 && /^\s*@/.test(lines[i]); i--) tags.push(lines[i]);
    const featureTags = lines.slice(0, lines.findIndex((l) => /^\s*Feature:/.test(l))).join(" ");
    return /@local\b/.test(tags.join(" ")) || /@local\b/.test(featureTags);
  }
  return false;
}

// ---- Givens ----

Given("the worker count setting is 2, as the cell image sets it", function () {
  const set = /^ENV\s+BDD_WORKERS=(\S+)/m.exec(readFileSync(join(repo, "cell", "Dockerfile"), "utf8"))?.[1];
  assert.equal(set, "2", `cell/Dockerfile sets BDD_WORKERS to ${set}, not 2`);
  p390(this).workers = set;
});

Given("a practice scenario whose nested run is killed the way the out-of-memory killer kills a process", function () {
  addPractice(this, "nested-killed", "Starts a nested run that is killed the way the out-of-memory killer kills a process");
});

Given("two practice scenarios that start no nested run", function () {
  addPractice(this, "light", "Starts no nested run, one");
  addPractice(this, "light", "Starts no nested run, two");
});

Given("a practice scenario that starts no nested run", function () {
  addPractice(this, "light", "Starts no nested run");
});

Given("two practice scenarios that hold almost nothing", function () {
  addPractice(this, "light", "Holds almost nothing, one");
  addPractice(this, "light", "Holds almost nothing, two");
});

Given("a practice scenario whose nested run fails", function () {
  addPractice(this, "nested-fails", "Starts a nested run that fails");
});

Given("a practice scenario whose nested run never exits on its own", function () {
  addPractice(this, "nested-never-exits", "Starts a nested run that never exits on its own");
});

Given("the test process's environment asks Node for a heap cap of {int} GiB", function (gib: number) {
  ctx(this).env.NODE_OPTIONS = `--max-old-space-size=${gib * 1024}`;
});

Given("a practice scenario that starts a nested run", function () {
  addPractice(this, "nested-passes", "Starts a nested run");
});

Given("a practice scenario whose nested run keeps taking heap memory until it hits its heap cap", function () {
  addPractice(this, "nested-takes-heap", "Starts a nested run that keeps taking heap until it hits its heap cap");
});

Given("a practice scenario that starts a nested run and keeps {int} MiB more in the test process after it ends", function (n: number) {
  assert.equal(n, 512, "the practice scenario keeps 512 MiB");
  addPractice(this, "nested-keeps-512", "Starts a nested run and keeps 512 MiB more in the test process after it ends");
  // A run holds a nested-run scenario to the growth threshold where it's held to its budget (enforcesBudget in
  // src/bdd/memory.ts). GitHub Actions only reports both, unless the run is given a budget of its own, so the practice run
  // gets the suite's own budget and the threshold fails its scenario there too.
  ctx(this).env[MEMORY_BUDGET_ENV] ??= String(harness.MEMORY_BUDGET_BYTES / MIB);
});

// A precondition on the harness: until it sets a threshold there is nothing to hold it to, and the Thens that read the
// threshold fail.
Given("the harness's threshold is below {int} MiB", function (n: number) {
  const t = harness.NESTED_GROWTH_THRESHOLD_MIB;
  if (t !== undefined) assert.ok(t < n, `the harness's threshold is ${t} MiB, not below ${n} MiB`);
});

Given("the suite's memory budget is set to {int} MiB", function (n: number) {
  ctx(this).env[MEMORY_BUDGET_ENV] = String(n);
});

Given("the suite's memory budget is set to {int} GiB", function (n: number) {
  ctx(this).env[MEMORY_BUDGET_ENV] = String(n * 1024);
});

Given("a practice scenario that holds {int} MiB while it runs", function (n: number) {
  assert.equal(n, 256, "the practice scenario holds 256 MiB");
  addPractice(this, "holds-256", "Holds 256 MiB while it runs");
});

Given("two practice scenarios that each hold {int} MiB while they wait for each other to start", function (n: number) {
  assert.equal(n, 256, "the practice scenarios hold 256 MiB");
  addPractice(this, "holds-256-together", "Holds 256 MiB while it waits for the other, one");
  addPractice(this, "holds-256-together", "Holds 256 MiB while it waits for the other, two");
});

Given("a practice scenario whose nested run holds {int} MiB in its child process while the scenario runs", function (n: number) {
  assert.equal(n, 256, "the practice nested run holds 256 MiB");
  addPractice(this, "nested-holds-256", "Starts a nested run that holds 256 MiB in its child process");
});

Given("a fresh cell started from the cell image built from this checkout's `cell\\/Dockerfile`, with a limit of 2 CPUs and 4 GiB of memory", CELL, async function () {
  await startCell(this, { memory: "4g" });
});

// ---- Whens ----

When("a practice run runs that scenario", practiceStep, async function () {
  await practiceRun(this);
});

When("a practice run runs those two scenarios", practiceStep, async function () {
  await practiceRun(this);
});

When("a practice run runs those three scenarios", practiceStep, async function () {
  await practiceRun(this);
});

When("a practice run runs the scenario {string}", suiteStep, async function (name: string) {
  await sharedSuiteRun(this, [name]);
});

// With no scenario listed there is nothing to run, and the run's whole suite would take hours, so nothing runs and the
// Thens fail on the empty list.
When("a practice run runs every scenario that starts a nested run, except this one", { timeout: 3 * 60 * 60_000 }, async function () {
  const c = ctx(this);
  const names = harness.NESTED_RUN_SCENARIOS.filter((n) => n !== c.self);
  c.selected = names;
  if (names.length === 0) return;
  await suiteRun(this, names);
});

When("the test harness is read", function () {
  ctx(this).harness = {
    text: existsSync(HARNESS_FILE) ? readFileSync(HARNESS_FILE, "utf8") : "",
    budget: harness.MEMORY_BUDGET_BYTES,
    threshold: harness.NESTED_GROWTH_THRESHOLD_MIB,
  };
});

// ---- Thens: results ----

Then("every one of those scenarios reports a result", function () {
  assertSelectedReported(this, "the harness lists no scenario that starts a nested run, so the practice run ran none");
});

/**
 * A practice run on the suite's scenarios `names`, as #661's @ac-1 runs them, which the memory record's Thens here read
 * (#1285). With no name there is nothing to run, so nothing runs and assertSelectedReported fails on the empty list.
 */
export async function practiceRunOfSuiteScenarios(world: object, names: readonly string[]): Promise<void> {
  const c = ctx(world);
  c.selected = [...names];
  if (names.length === 0) return;
  await suiteRun(world, [...names]);
}

/** The names of the scenarios the last practice run's report selected, each once, sorted (#1285). */
export function lastRunReportedNames(world: object): string[] {
  return [...new Set(reportedNames(lastRun(world).report))].sort();
}

/** Asserts each scenario the last practice run was asked to run reported a result, `none` the message when it was asked to run none. */
export function assertSelectedReported(world: object, none: string): void {
  const c = ctx(world);
  assert.ok(c.selected && c.selected.length > 0, none);
  const run = lastRun(world);
  const reported = outcomes(run.report);
  const missing = c.selected.filter((n) => !reported.get(n)?.finished && !taggedLocal(n));
  assert.deepEqual(missing, [], `these scenarios reported no result:\n${tail(run.out)}`);
  const unfinished = reportedNames(run.report).filter((n) => !reported.get(n)?.finished);
  assert.deepEqual(unfinished, [], `these scenarios the run selected never finished:\n${tail(run.out)}`);
}

Then("the scenario reports passed", function () {
  assertReports(this, target(this), "PASSED");
});

Then("the scenario reports failed", function () {
  assertReports(this, target(this), "FAILED");
});

Then("the two other scenarios report passed", function () {
  const lights = ctx(this).practices.filter((p) => p.kind === "light");
  assert.equal(lights.length, 2, "there aren't two other practice scenarios");
  for (const p of lights) assertReports(this, p.name, "PASSED");
});

Then("the other scenario reports passed", function () {
  assertReports(this, practiceOf(this, "light").name, "PASSED");
});

Then("the scenario whose nested run was killed fails, saying its nested run was killed", function () {
  const name = practiceOf(this, "nested-killed").name;
  assertReports(this, name, "FAILED");
  assert.match(outcomeOf(this, name).messages.join("\n"), /nested run\b[^\n]*\bwas killed/i, `"${name}" failed without saying its nested run was killed`);
});

Then("the scenario whose nested run hit its heap cap fails, saying its nested run ran out of heap", function () {
  const name = practiceOf(this, "nested-takes-heap").name;
  assertReports(this, name, "FAILED");
  assert.match(outcomeOf(this, name).messages.join("\n"), /nested run\b[^\n]*\bran out of heap/i, `"${name}" failed without saying its nested run ran out of heap`);
});

Then("the test process was not killed", function () {
  const run = lastRun(this);
  const record = memoryRecord(this);
  assert.ok(run.report.includes('"testRunFinished"'), `the test process never finished its run:\n${tail(run.out)}`);
  assert.ok(Array.isArray(record.oomKills), "the memory record holds no list of processes killed for running out of memory");
  assert.ok(!record.oomKills.some((k) => k.pid === record.testPid), "the memory record shows the test process was killed");
});

// ---- Thens: the nested run's process ----

Then("the harness recorded that the scenario's workers ran in a process other than the test process", function () {
  assertOutsideTestProcess(this, target(this));
});

Then("the harness recorded that the scenario's nested run ran in a process other than the test process", function () {
  assertOutsideTestProcess(this, target(this));
});

Then("the harness recorded that its nested run ran in a process other than the test process", function () {
  assertOutsideTestProcess(this, target(this));
});

Then("that process had exited when the scenario finished", function () {
  assertExitedByEnd(this, target(this));
});

function neverExitingPid(world: object): number {
  const run = lastRun(world);
  const pid = recordedPids(run.dir)[0];
  assert.ok(pid !== undefined, `the practice scenario's nested run never started:\n${tail(run.out)}`);
  return pid;
}

Then("its message says its nested run was still running when the scenario finished, and names that process", function () {
  const name = target(this);
  const message = outcomeOf(this, name).messages.join("\n");
  assert.match(message, /nested run\b[^\n]*\bstill running when (its|the) scenario finished/i, `"${name}" failed without saying its nested run was still running:\n${message}`);
  const pid = neverExitingPid(this);
  assert.match(message, new RegExp(`\\b${pid}\\b`), `"${name}"'s message doesn't name process ${pid}:\n${message}`);
});

Then("that process is no longer running when the practice run ends", function () {
  const pid = neverExitingPid(this);
  assert.equal(running(pid), false, `the nested run's process ${pid} is still running`);
});

// ---- Thens: heap caps ----

Then("the harness recorded that the scenario's nested run started with a heap cap of its own", function () {
  for (const r of nestedRunsOf(this, target(this))) {
    assert.ok(typeof r.heapCapBytes === "number" && r.heapCapBytes > 0, `nested run ${r.pid} started with no heap cap of its own`);
  }
});

Then("that heap cap is below 4 GiB", function () {
  for (const r of nestedRunsOf(this, target(this))) {
    assert.ok(typeof r.heapCapBytes === "number" && r.heapCapBytes < 4 * GIB, `nested run ${r.pid} started with a heap cap of ${r.heapCapBytes} bytes`);
  }
});

Then("the harness recorded that the nested run started with a heap cap below 4 GiB", function () {
  for (const r of nestedRunsOf(this, target(this))) {
    assert.ok(typeof r.heapCapBytes === "number" && r.heapCapBytes > 0, `nested run ${r.pid} started with no heap cap of its own`);
    assert.ok(r.heapCapBytes < 4 * GIB, `nested run ${r.pid} started with a heap cap of ${mib(r.heapCapBytes)}`);
  }
});

Then("the nested run didn't start with the test process's 8 GiB heap cap", function () {
  for (const r of nestedRunsOf(this, target(this))) assert.notEqual(r.heapCapBytes, 8 * GIB, `nested run ${r.pid} started with the test process's 8 GiB heap cap`);
});

// ---- Thens: the threshold ----

Then("it sets a threshold, in MiB, for how much a nested-run scenario may grow the test process's resident memory", function () {
  const h = ctx(this).harness;
  assert.ok(h, "the harness wasn't read");
  threshold();
  assert.match(h.text, /export const NESTED_GROWTH_THRESHOLD_MIB\b/, "src/bdd/memory.ts doesn't set NESTED_GROWTH_THRESHOLD_MIB");
});

Then("its documentation states that threshold's value and what it measures", function () {
  const h = ctx(this).harness;
  assert.ok(h, "the harness wasn't read");
  const t = threshold();
  const comments = [...h.text.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g)].map((m) => m[0]).join("\n");
  assert.match(comments, new RegExp(`\\b${t} MiB\\b`), `the harness's documentation doesn't state the threshold's value, ${t} MiB`);
  assert.match(comments, /resident memory/i, "the harness's documentation doesn't say the threshold measures resident memory");
  assert.match(comments, /test process/i, "the harness's documentation doesn't say the threshold measures the test process");
  assert.match(comments, /nested[- ]run scenario/i, "the harness's documentation doesn't say the threshold is for a nested-run scenario");
});

Then("the harness recorded the test process's resident memory just before the scenario and just after it", function () {
  const s = scenarioMemory(this, target(this));
  assert.ok(Number.isFinite(s.rssBeforeBytes) && s.rssBeforeBytes > 0, `the memory record holds no resident memory before "${s.name}"`);
  assert.ok(Number.isFinite(s.rssAfterBytes) && s.rssAfterBytes > 0, `the memory record holds no resident memory after "${s.name}"`);
});

Then("the increase between the two is at most the harness's threshold", function () {
  const s = scenarioMemory(this, target(this));
  const t = threshold();
  const grew = s.rssAfterBytes - s.rssBeforeBytes;
  assert.ok(grew <= t * MIB, `"${s.name}" grew the test process by ${mib(grew)}, more than the threshold of ${t} MiB`);
});

Then("its message names the harness's threshold", function () {
  const t = threshold();
  const message = outcomeOf(this, target(this)).messages.join("\n");
  assert.match(message, new RegExp(`\\b${t} MiB\\b`), `the scenario's message doesn't name the threshold of ${t} MiB:\n${message}`);
});

Then("its message names the test process's resident memory increase it measured", function () {
  const t = threshold();
  const message = outcomeOf(this, target(this)).messages.join("\n");
  const increase = sizes(message).filter((b) => b > t * MIB && b >= 400 * MIB && b <= 2 * GIB);
  assert.ok(increase.length > 0, `the scenario's message names no increase near the 512 MiB it kept:\n${message}`);
});

Then("its message names the scenario", function () {
  const name = target(this);
  const message = outcomeOf(this, name).messages.join("\n");
  assert.ok(message.includes(name), `the scenario's message doesn't name "${name}":\n${message}`);
});

// ---- Thens: the run and its budget ----

/**
 * "the run exits non-zero" for a scenario that ran a practice run, which features/steps/pbi-726.steps.ts's one
 * definition of that step hands over to. False when the scenario ran no practice run, so the step is #726's to judge.
 */
export function practiceRunExitedNonZero(world: object): boolean {
  if (!(world as { pbi661?: Ctx }).pbi661?.run) return false;
  const run = lastRun(world);
  assert.ok(run.status !== 0, `the run exited ${run.status}:\n${tail(run.out)}`);
  return true;
}

/**
 * "the run exits 0" for a scenario that ran a practice run, which features/steps/pbi-1072.steps.ts's one definition of
 * that step hands over to. False when the scenario ran no practice run, so the step is #1072's to judge.
 */
export function practiceRunExitedZero(world: object): boolean {
  const run = (world as { pbi661?: Ctx }).pbi661?.run;
  if (!run) return false;
  assert.equal(run.status, 0, `the run exited ${run.status}:\n${tail(run.out)}`);
  return true;
}

Then("its message names the budget of {int} MiB", function (n: number) {
  const message = budgetMessage(this);
  assert.ok(sizes(message).includes(n * MIB), `the run's message doesn't name the budget of ${n} MiB:\n${message}`);
});

Then("its message names the peak resident memory it measured, above {int} MiB", function (n: number) {
  const message = budgetMessage(this);
  const peaks = message.split("\n").filter((l) => /peak/i.test(l)).flatMap(sizes).filter((b) => b > n * MIB);
  assert.ok(peaks.length > 0, `the run's message names no peak above ${n} MiB:\n${message}`);
});

Then("its message names the scenario that holds 256 MiB as the one running at the peak", function () {
  const name = practiceOf(this, "holds-256").name;
  const message = budgetMessage(this);
  assert.ok(message.includes(name), `the run's message doesn't name "${name}" as running at the peak:\n${message}`);
  for (const p of ctx(this).practices.filter((q) => q.kind === "light")) assert.ok(!message.includes(p.name), `the run's message names "${p.name}" as running at the peak too:\n${message}`);
});

Then("its message says the run's peak went over its memory budget of {int} MiB", function (n: number) {
  const message = budgetMessage(this);
  const line = message.split("\n").find((l) => /memory budget/i.test(l) && /\b(over|exceed|reach)/i.test(l) && sizes(l).includes(n * MIB));
  assert.ok(line, `the run's message doesn't say its peak went over its memory budget of ${n} MiB:\n${message}`);
});

Then("its message names both scenarios as running at the peak", function () {
  const message = budgetMessage(this);
  for (const p of ctx(this).practices) assert.ok(message.includes(p.name), `the run's message doesn't name "${p.name}" as running at the peak:\n${message}`);
});

Then("its output says nothing about going over the memory budget", function () {
  const run = lastRun(this);
  const line = run.out.split("\n").find((l) => /memory budget/i.test(l) && /\b(over|exceed|reach)/i.test(l));
  assert.equal(line, undefined, `the run's output speaks of going over the memory budget:\n${tail(run.out)}`);
});

// ---- Thens: the memory record ----

Then("the run's memory record names the budget of {int} GiB and a peak below it", function (n: number) {
  const record = memoryRecord(this);
  assert.equal(record.budgetBytes, n * GIB, `the memory record names a budget of ${record.budgetBytes} bytes, not ${n} GiB`);
  assert.ok(Number.isFinite(record.peakBytes) && record.peakBytes > 0, "the memory record names no peak");
  assert.ok(record.peakBytes < record.budgetBytes, `the memory record's peak, ${mib(record.peakBytes)}, isn't below its budget`);
});

Then("the run's memory record shows no process of the run was killed for running out of memory", function () {
  const record = memoryRecord(this);
  assert.ok(Array.isArray(record.oomKills), "the memory record holds no list of processes killed for running out of memory");
  assert.deepEqual(record.oomKills, [], "processes of the run were killed for running out of memory");
});

Then("the run's memory record shows a peak for the test process and its child processes together below 4 GiB", function () {
  const record = memoryRecord(this);
  assertCountsBoth(record);
  assert.ok(Number.isFinite(record.peakBytes) && record.peakBytes > 0, "the memory record names no peak");
  assert.ok(record.peakBytes < 4 * GIB, `the run's peak was ${mib(record.peakBytes)}`);
});

Then("the run's memory record shows the test process stayed below 4 GiB", function () {
  const record = memoryRecord(this);
  assert.ok(Number.isFinite(record.testProcessPeakBytes) && record.testProcessPeakBytes > 0, "the memory record names no peak for the test process");
  assert.ok(record.testProcessPeakBytes < 4 * GIB, `the test process's peak was ${mib(record.testProcessPeakBytes)}`);
});

Then("the run's memory record says it counted the test process and its child processes together", function () {
  assertCountsBoth(memoryRecord(this));
});

Then("the run's memory record shows a peak at least 256 MiB above the test process's own resident memory at the start", function () {
  const record = memoryRecord(this);
  assert.ok(Number.isFinite(record.testProcessStartBytes) && record.testProcessStartBytes > 0, "the memory record names no resident memory for the test process at the start");
  assert.ok(Number.isFinite(record.peakBytes), "the memory record names no peak");
  assert.ok(record.peakBytes >= record.testProcessStartBytes + 256 * MIB, `the run's peak, ${mib(record.peakBytes)}, isn't 256 MiB above the test process's ${mib(record.testProcessStartBytes)} at the start`);
});

Then("the run's memory record shows a peak for the test process and its child processes together below the suite's memory budget", function () {
  const record = memoryRecord(this);
  const b = budget();
  assertCountsBoth(record);
  assert.equal(record.budgetBytes, b, `the memory record names a budget of ${record.budgetBytes} bytes, not the suite's ${b}`);
  assert.ok(record.peakBytes < b, `the run's peak, ${mib(record.peakBytes)}, isn't below the budget of ${mib(b)}`);
});

// ---- Thens: the harness's budget ----

Then("it sets the suite's memory budget as one constant", function () {
  const h = ctx(this).harness;
  assert.ok(h, "the harness wasn't read");
  budget();
  const declared = h.text.match(/export const MEMORY_BUDGET_BYTES\b/g) ?? [];
  assert.equal(declared.length, 1, `src/bdd/memory.ts declares MEMORY_BUDGET_BYTES ${declared.length} times`);
});

Then("that budget is below 4 GiB", function () {
  const b = budget();
  assert.ok(b < 4 * GIB, `the suite's memory budget is ${mib(b)}`);
});

Then("the suite's memory budget is below 4 GiB", function () {
  const b = budget();
  assert.ok(b < 4 * GIB, `the suite's memory budget is ${mib(b)}`);
});

// ---- Thens: @local, the suite in a cell ----

Then("the run ends with every scenario it selected reporting a result", function () {
  const { ran } = cellRun(this);
  assert.ok(ran, "nothing ran in the cell");
  const reported = outcomes(ran.report);
  const names = reportedNames(ran.report);
  assert.ok(names.length > 0, `the run in the cell reported no scenario:\n${tail(ran.out)}`);
  const unfinished = names.filter((n) => !reported.get(n)?.finished);
  assert.deepEqual(unfinished, [], `these scenarios reported no result:\n${tail(ran.out)}`);
});
