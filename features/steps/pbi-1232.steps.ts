// Step definitions for features/pbi-1232-git-process-count-same-every-run.feature.
//
// The test runs practice scenarios through #1136's harness (features/steps/pbi-1136.steps.ts): a scratch project with
// the suite's own support code and #18's run setup, one cucumber worker, and a stand-in `git` first on PATH that logs
// each git process it starts, with its arguments. src/bdd/git-processes.ts holds #1136's check, which both step files
// and the practice scenarios use.
//
// A practice scenario that leaves git running starts, after its run, a detached process whose environment marks it
// with the scenario's name ($PBI1232_LEFT_RUNNING), and which starts `git --version` every half second for 3 minutes.
// The stand-in logs that marker with each git process, so the test knows which processes the left-running one started,
// whatever the check counts. The practice run kills it once the run has ended.
//
// A practice scenario "whose steps start these git processes" runs no cell. It sets up a scratch repo, then, from its
// "start", runs each git command of its table, and then checks its git processes against
// its limit with #1136's check, which fails the scenario when they're over it.
//
// Steps this file shares with #1136's, #419's and #468's step files, such as "{string} is reported as failed", read
// the practice run through #1136's harness.
import { Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { showGitProcess as show, type GitStart } from "../../src/bdd/git-processes.ts";
import {
  addPractice,
  ctx as ctx1136,
  gitProcesses,
  gitWindow,
  lastRun,
  one,
  practiceResult,
  runInOneWorker,
  tail,
  type Practice,
  type Run,
} from "./pbi-1136.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const RUN_TIMEOUT_MS = 10 * 60_000;
/** Room for each practice run, and for the wait for a nested-run slot as well, behind other items' runs. */
const innerRuns = (n: number) => ({ timeout: n * RUN_TIMEOUT_MS + 30 * 60_000 });

type Ctx = { planned: Practice[][]; times?: number };

function ctx(world: object): Ctx {
  ctx1136(world); // so the steps #1136's, #419's and #468's step files share read this scenario's practice runs
  const w = world as { pbi1232?: Ctx };
  w.pbi1232 ??= { planned: [] };
  return w.pbi1232;
}

const leaving = (name: string): Practice => ({ name, changes: [], leavesGitRunning: true });
const signedOff = (name: string): Practice => ({ name, changes: [] });
const greenOnce = (name: string): Practice => ({ name, green: true, changes: [] });

/** The words of a table row's git arguments, a double-quoted one whole. */
function words(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

// ---- Givens ----

/** Plans a practice run of its own, asserting its scenarios' names differ, since one() looks up a practice's records by name. */
function planRun(world: object, ps: Practice[]): void {
  const names = ps.map((p) => p.name);
  assert.equal(new Set(names).size, names.length, `a practice run names a scenario twice: ${names.join(", ")}`);
  ctx(world).planned.push(ps);
}

Given(
  "a practice scenario {string} whose signed-off run the cell engine runs, and which then leaves a process running that starts a git process every half second for the next 3 minutes",
  function (name: string) {
    ctx(this);
    addPractice(this, leaving(name));
  },
);

Given(
  "a practice run of {string}, whose signed-off run the cell engine runs, then {string}, whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR",
  function (first: string, second: string) {
    planRun(this, [signedOff(first), greenOnce(second)]);
  },
);

Given(
  "a practice run of {string}, whose signed-off run the cell engine runs and which then leaves a process running that starts a git process every half second for the next 3 minutes, then {string}, whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR",
  function (first: string, second: string) {
    planRun(this, [leaving(first), greenOnce(second)]);
  },
);

Given(
  "a practice scenario {string} whose steps start these git processes, one after another, and whose limit is {int} git process(es):",
  function (name: string, limit: number, table: DataTable) {
    ctx(this);
    addPractice(this, { name, changes: [], git: { args: table.hashes().map((r) => words(r.arguments)), limit } });
  },
);

Given(
  "in the second of {int} runs, {string} then leaves a process running that starts a git process every half second for the next 3 minutes",
  function (times: number, name: string) {
    const c = ctx(this);
    c.times = times;
    const p = ctx1136(this).practices.find((x) => x.name === name);
    assert.ok(p, `there's no practice scenario "${name}"`);
    p.leavesGitRunning = 2;
  },
);

// ---- Whens ----

When(
  "each practice run runs in a single cucumber worker of its own, counting the git processes each scenario starts",
  innerRuns(2),
  async function () {
    const { planned } = ctx(this);
    assert.equal(planned.length, 2, "there aren't two practice runs");
    for (let i = 0; i < planned.length; i++) await runInOneWorker(this, planned[i], i + 1);
  },
);

When("the practice scenario runs in a single cucumber worker, counting the git processes it starts", innerRuns(1), async function () {
  ctx(this);
  assert.equal(ctx1136(this).practices.length, 1, "there isn't one practice scenario");
  await runInOneWorker(this);
});

When(
  "the two practice scenarios run one after the other in a single cucumber worker {int} times, counting the git processes each starts",
  innerRuns(3),
  async function (times: number) {
    const c = ctx(this);
    assert.equal(ctx1136(this).practices.length, 2, "there aren't two practice scenarios");
    assert.equal(c.times ?? times, times, `the runs were set up as ${c.times}, not ${times}`);
    for (let i = 1; i <= times; i++) await runInOneWorker(this, undefined, i);
  },
);

// ---- Thens ----

const runs = (world: object): Run[] => ctx1136(world).runs;

const list = (ss: GitStart[]) =>
  ss.map((s) => `  ${new Date(s.at).toISOString()} ${show(s)} in ${s.cwd ?? "a directory the log doesn't give"}${s.leftRunningBy ? ` (left running by "${s.leftRunningBy}")` : ""}`).join("\n");

/** Asserts that, in `run`, the process `left` left running started git processes while `name`'s setup and engine ran. */
function leftStartedDuring(world: object, run: Run, left: string, name: string): void {
  const w = gitWindow(world, name, run);
  const during = run.gitStarts.filter((s) => s.leftRunningBy === left && s.at >= w.start && s.at <= w.end);
  assert.ok(
    during.length > 0,
    `the process "${left}" left running started no git process from ${new Date(w.start).toISOString()} to ${new Date(w.end).toISOString()}, while "${name}" ran\n${tail(run)}`,
  );
}

function runsWhereLeft(world: object, left: string): Run[] {
  const rs = runs(world).filter((r) => r.records.some((x) => x.event === "left" && x.scenario === left));
  assert.ok(rs.length > 0, `"${left}" left no process running in any practice run`);
  return rs;
}

Then("the process {string} left running started git processes while {string}'s setup and the cell engine ran", function (left: string, name: string) {
  for (const run of runsWhereLeft(this, left)) leftStartedDuring(this, run, left, name);
});

Then("the process {string} left running started git processes while {string}'s steps ran", function (left: string, name: string) {
  for (const run of runsWhereLeft(this, left)) leftStartedDuring(this, run, left, name);
});

Then(
  "the process {string} left running in the second run started git processes while {string}'s setup and the cell engine ran",
  function (left: string, name: string) {
    const run = runs(this)[1];
    assert.ok(run, "there was no second practice run");
    one(this, "left", left, run);
    leftStartedDuring(this, run, left, name);
  },
);

Then("the git processes counted for {string} include one that pushes the run's branch to its origin", function (name: string) {
  const counted = gitProcesses(this, name);
  const pushes = counted.some((s) => s.args.includes("push") && s.args.includes("origin") && s.args.some((a) => a.endsWith(`refs/heads/${BRANCH}`) || a === BRANCH));
  assert.ok(pushes, `none of the ${counted.length} git processes counted for "${name}" pushes ${BRANCH} to its origin:\n${list(counted)}`);
});

Then("none of the git processes counted for {string} is one that {string} left running", function (name: string, left: string) {
  const theirs = gitProcesses(this, name).filter((s) => s.leftRunningBy === left);
  assert.equal(theirs.length, 0, `${theirs.length} of the git processes counted for "${name}" were started by the process "${left}" left running:\n${list(theirs)}`);
});

/** The count #1136's check gives `name` in each practice run, asserting each counted something. */
function counts(world: object, name: string, expected: number): number[] {
  const rs = runs(world);
  assert.equal(rs.length, expected, `there were ${rs.length} practice runs, not ${expected}`);
  return rs.map((run, i) => {
    const n = gitProcesses(world, name, run).length;
    assert.ok(n > 0, `no git process was counted for "${name}" in practice run ${i + 1}, so the stand-in git recorded nothing`);
    return n;
  });
}

function equalCounts(world: object, name: string, expected: number): void {
  const ns = counts(world, name, expected);
  const detail = runs(world)
    .map((run, i) => {
      const w = gitWindow(world, name, run);
      const counted = gitProcesses(world, name, run);
      return `practice run ${i + 1}, ${ns[i]} git processes from ${new Date(w.start).toISOString()} to ${new Date(w.end).toISOString()}:\n${list(counted)}`;
    })
    .join("\n");
  assert.ok(ns.every((n) => n === ns[0]), `"${name}" was counted ${ns.join(", ")} git processes in the practice runs\n${detail}`);
}

Then("{string} was counted the same number of git processes in both practice runs", function (name: string) {
  equalCounts(this, name, 2);
});

Then("{string} is reported as passed in each of the {int} runs", function (name: string, n: number) {
  const rs = runs(this);
  assert.equal(rs.length, n, `there were ${rs.length} practice runs, not ${n}`);
  rs.forEach((run, i) => {
    const r = practiceResult(this, name, run);
    assert.equal(r.verdict, "green", `in practice run ${i + 1}, "${name}" is reported ${r.verdict}${r.reason ? `: ${r.reason}` : ""}\n${tail(run)}`);
  });
});

Then("{string}'s {int} counts are equal", function (name: string, n: number) {
  equalCounts(this, name, n);
});

Then("none of {string}'s {int} counts is above {int}", function (name: string, n: number, limit: number) {
  const ns = counts(this, name, n);
  assert.ok(ns.every((x) => x <= limit), `"${name}" was counted ${ns.join(", ")} git processes, above ${limit}`);
});

/** The whole message of the step that failed `name`, from the practice run's Cucumber Messages report. */
function failureMessage(world: object, name: string): string {
  const run = lastRun(world);
  const pickles = new Map<string, string>();
  const cases = new Map<string, string>(); // testCase id -> pickle name
  const started = new Map<string, string>(); // testCaseStarted id -> testCase id
  const messages: string[] = [];
  for (const line of run.report.split("\n")) {
    if (!line.trim()) continue;
    let m: Record<string, any>;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.pickle) pickles.set(m.pickle.id, m.pickle.name);
    else if (m.testCase) cases.set(m.testCase.id, pickles.get(m.testCase.pickleId) ?? "");
    else if (m.testCaseStarted) started.set(m.testCaseStarted.id, m.testCaseStarted.testCaseId);
    else if (m.testStepFinished) {
      const f = m.testStepFinished;
      if (f.testStepResult?.status !== "FAILED") continue;
      if (cases.get(started.get(f.testCaseStartedId) ?? "") !== name) continue;
      messages.push(f.testStepResult.message ?? f.testStepResult.exception?.message ?? "");
    }
  }
  assert.ok(messages.length > 0, `no step of "${name}" failed in the practice run\n${tail(run)}`);
  return messages.join("\n");
}

Then("{string}'s failure message says it counted {int} git processes, more than its limit of {int}", function (name: string, n: number, limit: number) {
  const message = failureMessage(this, name);
  const says = `counted ${n} git processes, more than its limit of ${limit}`;
  assert.ok(message.includes(says), `"${name}"'s failure message doesn't say "${says}":\n${message}`);
});

Then("{string}'s failure message lists these git processes, in the order they started:", function (name: string, table: DataTable) {
  const message = failureMessage(this, name);
  const listed = message
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("git "));
  assert.deepEqual(listed, table.hashes().map((r) => `git ${r.arguments}`), `"${name}"'s failure message lists other git processes:\n${message}`);
});
