// Step definitions for features/pbi-649-bdd-run-never-hangs.feature.
//
// The practice suites are PBI 390's (features/steps/pbi-390.steps.ts): a small cucumber project in a temp directory that
// `npm run bdd` runs with the repo's scripts/ and src/. This item adds kinds of practice scenario there:
// - a blocked one blocks its worker's thread for good with Atomics.wait, inside a function named for what it waits for
//   ("the desk key" gives waitForTheDeskKey), or inside blockSilently when it waits for nothing named. Its blocking
//   step is its second, unless its ending names another, and prints nothing;
// - a slow one works for some seconds, printing a line each second or nothing;
// - a contending one calls src/bdd/deadlock.ts's contend(), which contends for the shared resource the deadlock came
//   from.
//
// The settings: the worker count is BDD_WORKERS, and the idle window is src/bdd/run.ts's IDLE_SETTING, in seconds. The
// worker count the Green stage uses is what cell/Dockerfile's ENV lines set BDD_WORKERS to, since a cell's gates run
// bdd.run with the image's BDD_WORKERS (src/cell/engine.ts's commandEnv), or src/bdd/run.ts's default when they set
// none.
//
// What the run is expected to say:
// - at its start, among the first lines of its output, "idle window of <n> seconds";
// - when the watchdog stops it, a line holding "stopped" and "because no worker produced output and no scenario
//   finished for <n> seconds";
// - after that line, for each blocked worker, a line holding "blocked worker <id>", followed by what is said about
//   that worker until the next such line: the scenario it was running by name, the step it was blocked in by its text
//   and as "step <n>" or "<ordinal> step", and a stack dump of its thread, which holds the name of the function it was
//   blocked in.
//
// "No worker process of the run is still running": every process the run started carries PBI649_RUN with a value of
// this scenario's own in its environment, and none such may be left once the command has ended. An After hook kills
// any that are.
//
// The deadlock's regression test, and the files the fix changed, are what src/bdd/deadlock.ts's DEADLOCK names. The
// test runs as `node --test <file>`, with BDD_WORKERS set to the worker count the Green stage uses. "Main" is the
// commit where this branch left origin/main.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classify } from "../../src/bdd/messages.ts";
import { DEFAULT_WORKERS, IDLE_SETTING, SETTING, workerCount } from "../../src/bdd/run.ts";
import { DEADLOCK, putBackWithoutFix } from "../../src/bdd/deadlock.ts";
import {
  addFeature,
  blockerName,
  blockStepText,
  cleanEnv,

  ctx as pbi390,
  lastRun,
  needPractice,
  run,
  runInScratch,
  runPractice,
  scratchRepo,
  stepTexts,
  type Ending,
  type Kind,
  type PracticeScenario,
  type Run,
} from "./pbi-390.steps.ts";
import { envSettings } from "./pbi-559.steps.ts";
import { ranRepeat, repeatRunsPassed } from "./pbi-944.steps.ts";

const repo = process.cwd();
const MARKER = "PBI649_RUN";
/**
 * A run that blocks is killed after this, so a run the watchdog doesn't stop still ends, and its Then fails. The Then
 * checks the run ended by itself, not how long it took, so this is only the wait's own limit, well past the 3-second
 * idle window the scenarios set and inside the practice step's own timeout (#1210).
 */
const BLOCKED_RUN_LIMIT_MS = 2 * 60_000;
const PRACTICE_RUN_LIMIT_MS = 2 * 60_000;
const NUMBERS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const ORDINALS = ["first", "second", "third"];

export type Outcome = { status: number | null; out: string; stopped?: boolean; ms?: number; report?: string };
type Ctx = {
  marker: string;
  runs?: Outcome[];
  regression?: Outcome[];
  scratch?: { dir: string; putBack: string[]; problems: string[] };
  scratchRun?: Outcome;
  before?: Outcome;
  branch?: Outcome;
  told?: string[];
  blockedScenario?: string;
};

function ctx(world: object): Ctx {
  const w = world as { pbi649?: Ctx };
  w.pbi649 ??= { marker: randomBytes(8).toString("hex") };
  return w.pbi649;
}

function setEnv(world: object, name: string, value: string | undefined): void {
  const c = pbi390(world);
  c.extraEnv = { ...(c.extraEnv ?? {}), [name]: value };
}

Before({ tags: "@pbi-649" }, function () {
  setEnv(this, MARKER, ctx(this).marker);
});

After({ tags: "@pbi-649" }, function () {
  const c = (this as { pbi649?: Ctx }).pbi649;
  if (!c) return;
  for (const p of marked(c.marker)) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tail = (out: string, n = 40) => out.split("\n").slice(-n).join("\n");

/** The processes, other than this one, whose environment carries `marker`. */
function marked(marker: string): { pid: number; cmd: string }[] {
  const found: { pid: number; cmd: string }[] = [];
  const needle = `${MARKER}=${marker}`;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(needle)) continue;
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) continue;
      found.push({ pid: Number(name), cmd: readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" ").trim() });
    } catch {
      // gone, or not ours to read
    }
  }
  return found;
}

/** The worker count a cell's Green stage runs bdd.run with: cell/Dockerfile's BDD_WORKERS, or the default. */
export function greenWorkers(): number {
  const sets = envSettings(readFileSync(join(repo, "cell", "Dockerfile"), "utf8")).filter(([k]) => k === SETTING);
  if (sets.length === 0) return DEFAULT_WORKERS;
  const count = workerCount({ [SETTING]: sets.at(-1)![1] });
  assert.ok("workers" in count, `cell/Dockerfile sets ${SETTING} to ${sets.at(-1)![1]}`);
  return count.workers;
}

// ---- what the run says ----

const START_RE = /idle window of (\d+(?:\.\d+)?) seconds?/i;
const STOP_RE = /stopped[^\n]*because no worker produced output and no scenario finished for (\d+(?:\.\d+)?) seconds?/i;
const WATCHDOG_RE = /no worker produced output and no scenario finished/i;

/** The idle window the output says at its start the run watches for, or null when its first lines say none. */
function startIdle(out: string): number | null {
  for (const line of out.split("\n").filter((l) => l.trim()).slice(0, 8)) {
    const m = START_RE.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

type Section = { id: string; text: string };

/** What the output says about each blocked worker after the watchdog's stop line, merged by worker. */
function blockedSections(out: string): Section[] {
  const stop = STOP_RE.exec(out);
  const from = stop ? stop.index : out.length;
  const text = out.slice(from);
  const re = /\bblocked worker ([^\s:,.;]+)/gi;
  const hits = [...text.matchAll(re)];
  const byId = new Map<string, string>();
  hits.forEach((m, i) => {
    const end = i + 1 < hits.length ? hits[i + 1]!.index : text.length;
    byId.set(m[1]!, (byId.get(m[1]!) ?? "") + text.slice(m.index, end));
  });
  return [...byId].map(([id, t]) => ({ id, text: t }));
}

function sectionFor(world: object, scenario: string): Section {
  const out = lastRun(world).out;
  const found = blockedSections(out).filter((s) => s.text.includes(scenario));
  assert.equal(found.length, 1, `the output names ${found.length} blocked workers running "${scenario}":\n${tail(out)}`);
  return found[0]!;
}

function scenarioNamed(world: object, name: string): PracticeScenario {
  const s = needPractice(world).features.flatMap((f) => f.scenarios).find((x) => x.name === name);
  assert.ok(s, `the practice suite holds no scenario "${name}"`);
  return s;
}

function assertDump(world: object, scenario: string, key: string): void {
  const section = sectionFor(world, scenario);
  const fn = blockerName(key);
  assert.ok(section.text.includes(fn), `the dump for the worker running "${scenario}" doesn't show it waits in ${fn}:\n${section.text}`);
}

// ---- reports ----

type Tally = { passed: number; failed: number; skipped: number; other: number };

/** How many of a report's scenarios passed, failed, were skipped, or ended otherwise, by each one's last attempt. */
export function tally(report: string): Tally {
  const testCases = new Map<string, string>();
  const started = new Map<string, string>();
  const statuses = new Map<string, string[]>();
  const last = new Map<string, string>();
  for (const line of report.split("\n")) {
    if (!line.trim()) continue;
    let m: Record<string, { id?: string; pickleId?: string; testCaseId?: string; testCaseStartedId?: string; testStepResult?: { status: string } }>;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.testCase) testCases.set(m.testCase.id!, m.testCase.pickleId!);
    if (m.testCaseStarted) {
      started.set(m.testCaseStarted.id!, testCases.get(m.testCaseStarted.testCaseId!)!);
      last.set(testCases.get(m.testCaseStarted.testCaseId!)!, m.testCaseStarted.id!);
      statuses.set(m.testCaseStarted.id!, []);
    }
    if (m.testStepFinished) statuses.get(m.testStepFinished.testCaseStartedId!)?.push(m.testStepFinished.testStepResult!.status);
  }
  const t: Tally = { passed: 0, failed: 0, skipped: 0, other: 0 };
  for (const id of last.values()) {
    const s = statuses.get(id) ?? [];
    if (s.includes("FAILED")) t.failed += 1;
    else if (s.length > 0 && s.every((x) => x === "PASSED")) t.passed += 1;
    else if (s.includes("SKIPPED") || s.includes("PENDING")) t.skipped += 1;
    else t.other += 1;
  }
  return t;
}

function runs(world: object, n: number): Outcome[] {
  const r = ctx(world).runs ?? [];
  assert.equal(r.length, n, `${r.length} runs were made`);
  return r;
}

// ---- git ----

function git(args: string[], cwd = repo): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** The commit where this branch left main. */
function mainBase(): string {
  for (const ref of ["origin/main", "main"]) {
    try {
      return git(["merge-base", "HEAD", ref]).trim();
    } catch {
      // try the next
    }
  }
  throw new Error("found neither origin/main nor main");
}

function onMain(base: string, file: string): string | null {
  try {
    return execFileSync("git", ["show", `${base}:${file}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

// ---- the regression test ----

const regressionPath = () => DEADLOCK.regressionTest.trim();

function regressionEnv(): NodeJS.ProcessEnv {
  const env = cleanEnv(String(greenWorkers()));
  delete env[IDLE_SETTING];
  return env;
}

export async function runRegression(root: string, limitMs: number): Promise<Outcome> {
  const out = await run(process.execPath, ["--test", regressionPath()], root, regressionEnv(), limitMs);
  return out;
}

export const testsRan = (out: string) => {
  const m = /^#?\s*(?:ℹ\s*)?tests (\d+)/m.exec(out);
  return m ? Number(m[1]) : 0;
};
export const testsFailed = (out: string) => {
  const m = /^#?\s*(?:ℹ\s*)?fail (\d+)/m.exec(out);
  return m ? Number(m[1]) : null;
};

export function describeOutcome(o: Outcome): string {
  if (o.stopped) return `stopped after ${Math.round((o.ms ?? 0) / 1000)} seconds, still running`;
  return `exited ${o.status} after ${Math.round((o.ms ?? 0) / 1000)} seconds, ${testsRan(o.out)} tests, ${testsFailed(o.out) ?? "?"} failed`;
}

export const passed = (o: Outcome) => !o.stopped && o.status === 0 && testsRan(o.out) > 0 && testsFailed(o.out) === 0;

// ---- Givens ----

function contending(n: number, prefix: string): PracticeScenario[] {
  return Array.from({ length: n }, (_, i) => ({ name: `${prefix} ${NUMBERS[i] ?? i + 1}`, tags: [], ends: "with every step passed" as Ending, kind: "contend" as Kind }));
}

Given("a practice suite whose scenarios contend, across workers, for the shared resource the deadlock came from", function () {
  addFeature(this, { tags: [], scenarios: contending(6, "Contends") });
});

Given("the practice suite also holds scenarios tagged @serial", function () {
  addFeature(this, { tags: ["@serial"], scenarios: contending(2, "Contends alone") });
});

Given("the worker count setting is the one the Green stage uses", function () {
  pbi390(this).workers = String(greenWorkers());
});

Given("the idle window setting is {int} seconds", function (n: number) {
  setEnv(this, IDLE_SETTING, String(n));
  pbi390(this).timeoutMs = BLOCKED_RUN_LIMIT_MS;
});

Given("the idle window setting is not set", function () {
  setEnv(this, IDLE_SETTING, undefined);
});

Given("a practice suite of {int} scenarios that each block forever, printing nothing", function (n: number) {
  addFeature(this, {
    tags: [],
    scenarios: Array.from({ length: n }, (_, i) => ({ name: `Holds still ${NUMBERS[i] ?? i + 1}`, tags: [], ends: "with every step passed" as Ending, kind: "block" as Kind, blockStep: 2 })),
  });
});

function slow(name: string, seconds: number, prints: boolean): PracticeScenario {
  return { name, tags: [], ends: "with every step passed", kind: "slow", seconds, prints };
}

Given("a practice scenario {string} that runs for {int} seconds and prints a line every second", function (name: string, n: number) {
  addFeature(this, { tags: [], scenarios: [slow(name, n, true)] });
});

Given("a practice scenario {string} that runs for {int} seconds and prints nothing", function (name: string, n: number) {
  addFeature(this, { tags: [], scenarios: [slow(name, n, false)] });
});

Given("{int} practice scenarios that each take {int} second(s), print nothing and pass", function (n: number, seconds: number) {
  addFeature(this, { tags: [], scenarios: Array.from({ length: n }, (_, i) => slow(`Takes a moment ${NUMBERS[i] ?? i + 1}`, seconds, false)) });
});

Given(
  "a scratch copy of the code in which the source files this item's fix changed are put back as they were on main, and the regression test is kept",
  function () {
    const dir = scratchRepo(this);
    const { putBack, problems } = putBackWithoutFix(repo, dir);
    assert.ok(existsSync(dir), `the scratch copy at ${dir} wasn't made`);
    assert.ok(putBack.length > 0, `putBackWithoutFix put back none of the fix's files: ${problems.join("; ")}`);
    ctx(this).scratch = { dir, putBack, problems };
  },
);

// ---- Whens ----

When("the practice suite runs {int} times in a row", { timeout: 60 * 60_000 }, async function (n: number) {
  const c = ctx(this);
  pbi390(this).timeoutMs = PRACTICE_RUN_LIMIT_MS;
  c.runs = [];
  for (let i = 1; i <= n; i++) {
    const r = await runPractice(this, "npm", ["run", "bdd"], pbi390(this).workers);
    c.runs.push(r);
    pbi390(this).run = r;
    console.log(`[pbi-649] practice run ${i} of ${n}: ${r.stopped ? "killed at its time limit" : `exit ${r.status}`} after ${Math.round((r.ms ?? 0) / 1000)} seconds`);
  }
});

When(
  "the owner runs `npm run bdd -- --tags \"not @local\"` {int} times in a row with the worker count the Green stage uses",
  { timeout: 7 * 24 * 60 * 60_000 },
  async function (n: number) {
    const c = ctx(this);
    c.runs = [];
    for (let i = 1; i <= n; i++) {
      const r: Run = await runInScratch(this, ["--tags", "not @local"], String(greenWorkers()));
      c.runs.push(r);
      const t = tally(r.report);
      console.log(`[pbi-649] whole-suite run ${i} of ${n}: exit ${r.status}, ${t.passed} passed, ${t.failed} failed, ${t.skipped} skipped`);
    }
  },
);

When("the deadlock's regression test runs {int} times in a row, with the worker count the Green stage uses", { timeout: 60 * 60_000 }, async function (n: number) {
  const c = ctx(this);
  c.regression = [];
  if (!regressionPath() || !existsSync(join(repo, regressionPath()))) return;
  for (let i = 1; i <= n; i++) {
    const r = await runRegression(repo, 3 * 60_000);
    c.regression.push(r);
    console.log(`[pbi-649] regression test run ${i} of ${n}: ${describeOutcome(r)}`);
  }
});

When("the deadlock's regression test runs against the scratch copy, stopped after {int} minutes if it hasn't ended", { timeout: 15 * 60_000 }, async function (minutes: number) {
  const c = ctx(this);
  assert.ok(c.scratch, "no scratch copy was made");
  if (!regressionPath() || !existsSync(join(c.scratch.dir, regressionPath()))) return;
  c.scratchRun = await runRegression(c.scratch.dir, minutes * 60_000);
  console.log(`[pbi-649] regression test against the scratch copy: ${describeOutcome(c.scratchRun)}`);
});

When("the owner runs the regression test against main as it was before this item, and then against this item's branch", { timeout: 30 * 60_000 }, async function () {
  const c = ctx(this);
  const file = regressionPath();
  assert.ok(file && existsSync(join(repo, file)), "src/bdd/deadlock.ts names no regression test that exists");
  const dir = mkdtempSync(join(tmpdir(), "pbi649-main-"));
  pbi390(this).cleanup.push(dir);
  execFileSync("sh", ["-c", `git archive ${mainBase()} | tar -x -C "${dir}"`], { cwd: repo });
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), readFileSync(join(repo, file)));
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
  c.before = await runRegression(dir, 2 * 60_000);
  c.branch = await runRegression(repo, 2 * 60_000);
  c.told = [`against main before this item: ${describeOutcome(c.before)}`, `against this item's branch: ${describeOutcome(c.branch)}`];
  for (const line of c.told) console.log(`[pbi-649] ${line}`);
});

// ---- Thens: runs in a row ----

Then("each of the {int} runs ended with an exit status of its own", function (n: number) {
  const bad = runs(this, n).map((r, i) => ({ r, i: i + 1 })).filter(({ r }) => r.stopped || r.status === null);
  assert.deepEqual(bad.map(({ i, r }) => `run ${i}: killed after ${Math.round((r.ms ?? 0) / 1000)} seconds\n${tail(r.out, 15)}`), []);
});

Then("each of the {int} runs said at its start that it watches for an idle window of {int} seconds", function (n: number, seconds: number) {
  const bad = runs(this, n).map((r, i) => ({ i: i + 1, said: startIdle(r.out), r })).filter((x) => x.said !== seconds);
  assert.deepEqual(bad.map((x) => `run ${x.i} said ${x.said === null ? "no idle window" : `${x.said} seconds`}:\n${tail(x.r.out, 10)}`), []);
});

Then("the watchdog stopped none of the {int} runs", function (n: number) {
  const bad = runs(this, n).map((r, i) => ({ i: i + 1, r })).filter((x) => WATCHDOG_RE.test(x.r.out));
  assert.deepEqual(bad.map((x) => `run ${x.i}:\n${tail(x.r.out, 15)}`), []);
});

Then("every practice scenario passed in each of the {int} runs", function (n: number) {
  const names = needPractice(this).features.flatMap((f) => f.scenarios.map((s) => s.name)).sort();
  const bad: string[] = [];
  runs(this, n).forEach((r, i) => {
    const results = [...classify(r.report ?? "").values()];
    const green = results.filter((x) => x.verdict === "green").map((x) => x.name).sort();
    if (JSON.stringify(green) !== JSON.stringify(names)) bad.push(`run ${i + 1}: passed ${green.join(", ") || "none"}; ${results.filter((x) => x.verdict !== "green").map((x) => `${x.name}: ${x.verdict}: ${x.reason}`).join("; ")}`);
  });
  assert.deepEqual(bad, []);
});

Then("the owner is told, for each run, its exit status and how many scenarios passed, failed and were skipped", function () {
  const all = ctx(this).runs ?? [];
  assert.ok(all.length > 0, "no run was made");
  const lines = all.map((r, i) => {
    const t = tally(r.report ?? "");
    assert.ok(t.passed + t.failed + t.skipped + t.other > 0, `run ${i + 1} wrote no scenario to its report:\n${tail(r.out, 15)}`);
    return `run ${i + 1}: exit ${r.status}, ${t.passed} passed, ${t.failed} failed, ${t.skipped} skipped`;
  });
  console.log(["[pbi-649] the whole suite's runs:", ...lines].join("\n"));
});

// ---- Thens: the regression test ----

Then("the regression test was found, and it drives the shared resource the deadlock came from", function () {
  const file = regressionPath();
  assert.ok(file, "src/bdd/deadlock.ts names no regression test");
  assert.match(file, /^(src|web\/src)\/.+\.test\.ts$/, `the regression test ${file} isn't a test file \`npm test\` runs`);
  assert.ok(existsSync(join(repo, file)), `the regression test ${file} doesn't exist`);
  assert.ok(DEADLOCK.resource.trim(), "src/bdd/deadlock.ts doesn't say what the shared resource is");
  const names = DEADLOCK.resourceNames.filter((n) => n.trim());
  assert.ok(names.length > 0, "src/bdd/deadlock.ts names nothing in the source that reaches the shared resource");
  const text = readFileSync(join(repo, file), "utf8");
  assert.ok(names.some((n) => text.includes(n)), `the regression test names none of ${names.join(", ")}`);
  assert.ok(DEADLOCK.fixFiles.length > 0, "src/bdd/deadlock.ts names no file the fix changed");
  const base = mainBase();
  for (const f of DEADLOCK.fixFiles) assert.ok(onMain(base, f) !== null, `${f}, which the fix changed, isn't on main`);
  const touching = DEADLOCK.fixFiles.filter((f) => existsSync(join(repo, f)) && names.some((n) => readFileSync(join(repo, f), "utf8").includes(n)));
  assert.ok(touching.length > 0, `no file the fix changed names any of ${names.join(", ")}`);
});

// PBI 944 uses the same words for the runs of `npm run bdd:repeat`, so a scenario that ran no regression test but ran
// bdd:repeat is checked by PBI 944's code. One definition keeps the step from matching two.
Then("each of the {int} runs passed", function (n: number) {
  if (ctx(this).regression === undefined && ranRepeat(this)) return repeatRunsPassed(this, n);
  const r = ctx(this).regression ?? [];
  assert.equal(r.length, n, `the regression test ran ${r.length} times`);
  const bad = r.map((o, i) => ({ o, i: i + 1 })).filter(({ o }) => !passed(o));
  assert.deepEqual(bad.map(({ o, i }) => `run ${i}: ${describeOutcome(o)}\n${tail(o.out, 15)}`), []);
});

Then("each of the {int} runs ended by itself, without being stopped", function (n: number) {
  const r = ctx(this).regression ?? [];
  assert.equal(r.length, n, `the regression test ran ${r.length} times`);
  const bad = r.map((o, i) => ({ o, i: i + 1 })).filter(({ o }) => o.stopped);
  assert.deepEqual(bad.map(({ o, i }) => `run ${i}: ${describeOutcome(o)}`), []);
});

Then("the regression test was found in the scratch copy", function () {
  const c = ctx(this);
  assert.ok(c.scratch, "no scratch copy was made");
  const file = regressionPath();
  assert.ok(file && existsSync(join(c.scratch.dir, file)), `the scratch copy holds no regression test${file ? ` at ${file}` : ""}`);
  assert.ok(
    c.scratch.problems.length === 0,
    `src/bdd/deadlock.ts's fixFiles name files that couldn't be put back as they stood before the fix:\n${c.scratch.problems.join("\n")}`,
  );
  assert.ok(c.scratch.putBack.length > 0, "no source file of the fix was put back as it stood before the fix, so the scratch copy is the fixed code");
  assert.ok(c.scratchRun, "the regression test didn't run against the scratch copy");
});

Then("the regression test did not pass against the scratch copy", function () {
  const r = ctx(this).scratchRun;
  assert.ok(r, "the regression test didn't run against the scratch copy");
  assert.ok(!passed(r), `the regression test passed against the scratch copy: ${describeOutcome(r)}`);
});

Then("it either was stopped while still blocked or ended with a failure", function () {
  const r = ctx(this).scratchRun;
  assert.ok(r, "the regression test didn't run against the scratch copy");
  if (r.stopped) return;
  assert.ok(r.status !== 0 && r.status !== null, `the regression test exited ${r.status}`);
  assert.ok(testsRan(r.out) > 0 && (testsFailed(r.out) ?? 0) > 0, `the regression test didn't end with a failing test, so it never ran:\n${tail(r.out, 20)}`);
});

Then("against main before this item it hangs or fails", function () {
  const r = ctx(this).before;
  assert.ok(r, "the regression test didn't run against main");
  assert.ok(r.stopped || (r.status !== 0 && testsRan(r.out) > 0), `against main: ${describeOutcome(r)}\n${tail(r.out, 20)}`);
});

Then("against this item's branch it passes", function () {
  const r = ctx(this).branch;
  assert.ok(r, "the regression test didn't run against the branch");
  assert.ok(passed(r), `against the branch: ${describeOutcome(r)}\n${tail(r.out, 20)}`);
});

Then("the owner is told both results", function () {
  const told = ctx(this).told ?? [];
  assert.equal(told.length, 2, "the owner wasn't told both results");
});

// ---- Thens: the watchdog ----

Then("the command ends by itself, stopped by its own watchdog", function () {
  const r = lastRun(this);
  assert.ok(!r.stopped, `the command was still running when the test killed it at the wait's limit:\n${tail(r.out)}`);
  assert.ok(STOP_RE.test(r.out), `the command ended, but not stopped by its own watchdog:\n${tail(r.out)}`);
});

Then("the output says the run was stopped because no worker produced output and no scenario finished for {int} seconds", function (n: number) {
  const out = lastRun(this).out;
  const m = STOP_RE.exec(out);
  assert.ok(m, `the output doesn't say the watchdog stopped the run:\n${tail(out)}`);
  assert.equal(Number(m[1]), n, `the output says the run went quiet for ${m[1]} seconds`);
});

// A wait for the processes to go ends as soon as they have, and gives up only after 60 seconds (#1210).
Then("no worker process of the run is still running", { timeout: 90_000 }, async function () {
  const marker = ctx(this).marker;
  let left = marked(marker);
  for (let i = 0; i < 240 && left.length > 0; i++) {
    await sleep(250);
    left = marked(marker);
  }
  assert.deepEqual(left.map((p) => `${p.pid}: ${p.cmd}`), [], "processes of the run are still running");
});

Then("the output says at its start the idle window the run watches for, in seconds", function () {
  const out = lastRun(this).out;
  assert.ok(startIdle(out) !== null, `the output doesn't say at its start the idle window it watches for:\n${out.split("\n").slice(0, 12).join("\n")}`);
});

Then("that idle window is longer than any one practice scenario takes", function () {
  const r = lastRun(this);
  const idle = startIdle(r.out);
  assert.ok(idle !== null, "the output says no idle window");
  const longest = Math.max(
    ...r.records.filter((x) => x.event === "start").map((s) => {
      const end = r.records.find((x) => x.event === "end" && x.scenario === s.scenario && x.at >= s.at);
      assert.ok(end, `practice scenario "${s.scenario}" never ended`);
      return end.at - s.at;
    }),
  );
  assert.ok(Number.isFinite(longest), "no practice scenario ran");
  assert.ok(idle * 1000 > longest, `the idle window of ${idle} seconds isn't longer than the ${longest} ms a practice scenario took`);
});

Then("the output says at its start that the run watches for an idle window of {int} seconds", function (n: number) {
  const out = lastRun(this).out;
  assert.equal(startIdle(out), n, `the output's first lines:\n${out.split("\n").slice(0, 12).join("\n")}`);
});

Then("the output doesn't say the watchdog stopped the run", function () {
  const out = lastRun(this).out;
  assert.ok(!WATCHDOG_RE.test(out), `the output says the watchdog stopped the run:\n${tail(out)}`);
});

Then("the output names {int} blocked worker(s)", function (n: number) {
  const out = lastRun(this).out;
  const found = blockedSections(out);
  assert.ok(STOP_RE.test(out), `the output doesn't say the watchdog stopped the run:\n${tail(out)}`);
  assert.equal(found.length, n, `the output names ${found.length} blocked workers (${found.map((s) => s.id).join(", ")}):\n${tail(out)}`);
});

Then("for the worker running {string}, the output names that scenario and shows a dump in which it waits for the {word} key", function (scenario: string, word: string) {
  assertDump(this, scenario, `${word} key`);
});

Then("the output names {string} as no blocked worker's scenario", function (scenario: string) {
  const out = lastRun(this).out;
  const found = blockedSections(out).filter((s) => s.text.includes(scenario));
  assert.deepEqual(found.map((s) => s.id), [], `the output names "${scenario}" as a blocked worker's scenario`);
});

Then("for the worker running {string}, the output names the step it was blocked in as its {word} step", function (scenario: string, ordinal: string) {
  const s = scenarioNamed(this, scenario);
  const at = ORDINALS.indexOf(ordinal) + 1;
  assert.ok(at > 0, `unknown ordinal ${ordinal}`);
  assert.equal(s.blockStep ?? 2, at, `"${scenario}" blocks in step ${s.blockStep ?? 2}`);
  const section = sectionFor(this, scenario);
  const text = stepTexts(s)[at - 1]!;
  assert.equal(text, blockStepText(s));
  assert.ok(section.text.includes(text), `the output doesn't name the step "${text}" for the worker running "${scenario}":\n${section.text}`);
  assert.match(section.text, new RegExp(`\\b(step ${at}|${ordinal} step)\\b`, "i"), `the output doesn't name the step as step ${at}:\n${section.text}`);
  ctx(this).blockedScenario = scenario;
});

Then("the dump for that worker shows it waits for the {word} key", function (word: string) {
  const scenario = ctx(this).blockedScenario;
  assert.ok(scenario, "no blocked worker was looked at");
  assertDump(this, scenario, `${word} key`);
});

// ---- Thens: results ----

Then("{string} passed", function (name: string) {
  const r = lastRun(this);
  const found = [...classify(r.report).values()].filter((x) => x.name === name);
  assert.equal(found.length, 1, `the report holds ${found.length} scenarios named "${name}":\n${tail(r.out)}`);
  assert.equal(found[0]!.verdict, "green", `"${name}": ${found[0]!.verdict}: ${found[0]!.reason}`);
});

Then("the command exits with the code cucumber-js gives a run with a failed scenario", function () {
  const r = lastRun(this);
  assert.equal(r.status, 1, `the command exited ${r.status}:\n${tail(r.out)}`);
});

Then("the report names {string} as failed and the other {int} as passed", function (name: string, n: number) {
  const r = lastRun(this);
  const results = [...classify(r.report).values()];
  assert.equal(results.length, n + 1, `the report holds ${results.length} scenarios:\n${tail(r.out)}`);
  const it = results.find((x) => x.name === name);
  assert.ok(it, `the report doesn't name "${name}"`);
  assert.equal(it.verdict, "red", `"${name}": ${it.verdict}: ${it.reason}`);
  const others = results.filter((x) => x !== it);
  assert.deepEqual(others.filter((x) => x.verdict !== "green").map((x) => `${x.name}: ${x.verdict}`), []);
});

