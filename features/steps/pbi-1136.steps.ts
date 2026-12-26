// Step definitions for features/pbi-1136-cell-engine-scenarios-share-prepared-repo.feature.
//
// The test runs practice scenarios with the suite's own support code (features/support), and PBI 18's run setup and
// engine harness (setUp and runTheCell), in a scratch project of its own, as PBI 468's steps do:
//   features/support   a link to the suite's own, so its hooks, and features/support/starting-repo.ts, are the suite's.
//   features/steps     the practice step file, PRACTICE_STEPS below, alone. It imports PBI 18's step file.
//   node_modules, src, sop, policy, config, scripts   links to the repo's.
// cucumber-js runs there through the shared helper, src/bdd/nested-run.ts, with --parallel 1: one cucumber worker, the
// scenarios one after another.
//
// What the test reads, all from the file PBI1136_RECORDS names:
// - "build": each build of the starting repo, written by features/support/starting-repo.ts's recordStartingRepoBuild,
//   with where it was built and the commits its origin holds.
// - "start" and "counted": when a practice scenario's first step began, and when its setup and the engine were done.
// - "repo": where a practice scenario's root, origin and checkout are, and the commits its origin held as it began.
// - "checkout" and "origin": what a scenario's checkout or origin held when it began, for "records ... when it begins".
// - "run": the stages a practice scenario's run went through, its PR bodies, and whether Green's commit reached its origin.
// - "left": the process a practice scenario left running, for #1232's, with its process id and start time, so
//   runInOneWorker ends it, and never another process that has been given its id since.
// Every git process the run starts goes through a stand-in `git` first on PATH, which writes the time it started, and
// its arguments, to the file PBI1136_GIT_LOG names and then runs the real git. src/bdd/git-processes.ts reads that log
// and counts a scenario's git processes, from its "start" to its "counted", that came from that scenario: a Before hook
// in the practice steps sets $PBI1136_SCENARIO to the scenario's name, which the processes it starts inherit (#1232).
//
// #1232's practice scenarios that start git processes of their own, from a list, and check them against a limit, read
// that list and limit from the file PBI1136_PRACTICES names.
//
// PBI 419's step file defines "the two practice scenarios run one after the other in a single cucumber worker" and
// "{string} is reported as failed", and PBI 468's "{string} is reported as passed". Those hand a scenario of this item's
// to runTwoPractices and practiceResult here.
import { After, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { checkGitProcessLimit, countedGitProcesses, gitStandInScript, parseGitLog, type GitStart, type GitWindow } from "../../src/bdd/git-processes.ts";
import { classify, type ScenarioResult } from "../../src/bdd/messages.ts";
import { nestedRun } from "../../src/bdd/nested-run.ts";
import { startTime } from "../../src/bdd/scenario-processes.ts";
import { signalGroup } from "../../src/core/process-group.ts";

const repo = process.cwd();
const BRANCH = "factory/pbi-482-r1";
const RUN_TIMEOUT_MS = 10 * 60_000;
/** Room for the wait for a nested-run slot as well, behind other items' runs, which can hold one for minutes. */
const innerRun = { timeout: RUN_TIMEOUT_MS + 30 * 60_000 };

type Change =
  | { kind: "commit-file"; file: string }
  | { kind: "branch"; branch: string }
  | { kind: "edit"; file: string; text: string }
  | { kind: "push-commit" }
  | { kind: "push-branch"; branch: string };

export type Practice = {
  name: string;
  /** For #1232: a scenario that runs no cell, but starts these git processes, one after another, in a scratch repo. */
  git?: { args: string[][]; limit: number };
  /** For #1232: whether, after its run, it leaves a process running that starts a git process every half second, in
   * every practice run, or only in the one of this number, counted from 1. */
  leavesGitRunning?: true | number;
  /** Whether the run resumes at Green, whose agent makes one commit, rather than a signed-off run from Red. */
  green?: boolean;
  /** What the scenario changes after its run, in its checkout or its origin. */
  changes: Change[];
  /** Whether it fails on its last step. */
  fails?: boolean;
  /** What it records as it begins. */
  records?: "checkout" | "origin";
};

type Build = { event: "build"; path: string; signedOff: boolean; refs: Record<string, string>; app: string };
type RepoRec = { event: "repo"; scenario: string; root: string; origin: string; dir: string; refs: Record<string, string> };
type CheckoutRec = { event: "checkout"; scenario: string; files: string[]; branches: string[]; app: string | null; head: string; branch: string };
type OriginRec = { event: "origin"; scenario: string; refs: Record<string, string> };
type RunRec = { event: "run"; scenario: string; stages: string[]; prBodies: string[]; greenOnOrigin: boolean; error: string | null };
type Rec =
  | Build
  | RepoRec
  | CheckoutRec
  | OriginRec
  | RunRec
  | { event: "start"; scenario: string; at: number }
  | { event: "counted"; scenario: string; at: number }
  | { event: "left"; scenario: string; pid: number; started?: string };

export type Run = { status: number | null; out: string; report: string; results: ScenarioResult[]; records: Rec[]; gitStarts: GitStart[] };

type Ctx = { practices: Practice[]; dirs: string[]; run?: Run; runs: Run[] };

export function ctx(world: object): Ctx {
  const w = world as { pbi1136?: Ctx };
  w.pbi1136 ??= { practices: [], dirs: [], runs: [] };
  return w.pbi1136;
}

/** Whether the scenario of `world` is one of this item's, for the steps PBI 419's and PBI 468's step files share with it. */
export const isPbi1136 = (world: object): boolean => !!(world as { pbi1136?: Ctx }).pbi1136;

After(function () {
  const c = (this as { pbi1136?: Ctx }).pbi1136;
  if (!c) return;
  for (const d of c.dirs) rmSync(d, { recursive: true, force: true });
});

/** Kills each process a practice scenario left running, with the git processes it started, that's still running, told by its start time (#1409). */
function endLeftRunning(records: Rec[]): void {
  for (const r of records) {
    if (r.event === "left" && r.started !== undefined && startTime(r.pid) === r.started) signalGroup(r.pid, "SIGKILL");
  }
}

// ---- the practice project ----

const url = (path: string) => JSON.stringify(pathToFileURL(join(repo, path)).href);

const PRACTICE_STEPS = `import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setUp, runTheCell } from ${url("features/steps/pbi-18.steps.ts")};
import { branchesOf } from ${url("features/support/starting-repo.ts")};
import { checkGitProcessLimit, countedGitProcesses, parseGitLog } from ${url("src/bdd/git-processes.ts")};
import { startTime } from ${url("src/bdd/scenario-processes.ts")};
import { waitFor } from ${url("src/testing/wait.ts")};

const BRANCH = ${JSON.stringify(BRANCH)};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (rec) => appendFileSync(process.env.PBI1136_RECORDS, JSON.stringify(rec) + "\\n");
const pbi18 = (world) => world.pbi18;

// #1232: every process this scenario starts, and the git processes they start, carry its name, so the stand-in git
// logs which scenario each git process came from, and a process an earlier scenario left running carries that one's.
Before(function ({ pickle }) {
  process.env.PBI1136_SCENARIO = pickle.name;
});

/**
 * For #1232: when an earlier practice scenario in this run left a process running, waits, through the suite's shared
 * wait helper, until that process has started a git process since \`since\`, so it surely starts git while this
 * scenario runs. On a busy machine the left-running process can take seconds to start its next one, so it waits as long
 * as any real wait in the suite does. It starts no git process of its own.
 */
async function awaitLeftRunning(since) {
  const left = readFileSync(process.env.PBI1136_RECORDS, "utf8").split("\\n").filter(Boolean).some((l) => JSON.parse(l).event === "left");
  if (!left) return;
  await waitFor("the process an earlier practice scenario left running has started a git process since this scenario began", () =>
    readFileSync(process.env.PBI1136_GIT_LOG, "utf8").split("\\n").filter(Boolean).map((l) => l.split("\\x1f")).some(([at, by]) => by && Number(at) >= since),
  );
}

async function begin(world, name, nextStage) {
  const at = Date.now();
  write({ event: "start", scenario: name, at });
  world.pbi1136Name = name;
  await awaitLeftRunning(at);
  const c = setUp(world, nextStage, true);
  write({ event: "repo", scenario: name, root: c.root, origin: c.origin, dir: c.dir, refs: branchesOf(c.origin, ["main", BRANCH]) });
}

// Room for awaitLeftRunning's wait, which can take the wait helper's whole 60 seconds, and the setup after it.
const SETUP_LIMIT = { timeout: 120_000 };

Given("the PBI 1136 practice scenario {string} sets up a signed-off run", SETUP_LIMIT, async function (name) {
  await begin(this, name, "red");
});

Given("the PBI 1136 practice scenario {string} sets up a run that resumes at Green", SETUP_LIMIT, async function (name) {
  await begin(this, name, "green");
});

Given("the PBI 1136 practice scenario records its checkout", function () {
  const c = pbi18(this);
  const files = [...git(c.dir, "ls-files").split("\\n"), ...git(c.dir, "ls-files", "--others", "--exclude-standard").split("\\n")].filter(Boolean);
  const branches = git(c.dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\\n").filter(Boolean);
  const app = existsSync(join(c.dir, "app.txt")) ? readFileSync(join(c.dir, "app.txt"), "utf8") : null;
  write({ event: "checkout", scenario: this.pbi1136Name, files, branches, app, head: git(c.dir, "rev-parse", "HEAD"), branch: git(c.dir, "rev-parse", "--abbrev-ref", "HEAD") });
});

Given("the PBI 1136 practice scenario records its origin", function () {
  const c = pbi18(this);
  const refs = {};
  for (const line of git(c.origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads").split("\\n").filter(Boolean)) {
    const [name, sha] = line.split(" ");
    refs[name] = sha;
  }
  write({ event: "origin", scenario: this.pbi1136Name, refs });
});

When("the PBI 1136 practice scenario's cell runs", { timeout: 120_000 }, async function () {
  await runTheCell(this);
  write({ event: "counted", scenario: this.pbi1136Name, at: Date.now() });
  const c = pbi18(this);
  const stages = c.calls.filter((x) => x.route === "/stage" && x.body.status === "started").map((x) => x.body.stageId).filter((s, i, all) => s !== all[i - 1]);
  let greenOnOrigin = false;
  try {
    greenOnOrigin = git(c.origin, "log", "--format=%s", BRANCH).split("\\n").includes("green: implementation");
  } catch {}
  write({ event: "run", scenario: this.pbi1136Name, stages, prBodies: c.prBodies, greenOnOrigin, error: c.error === null ? null : String(c.error) });
});

Then("the PBI 1136 practice scenario's cell ended without an error", function () {
  const c = pbi18(this);
  if (c.error !== null) throw new Error("the cell failed: " + String(c.error));
});

Then("the PBI 1136 practice scenario commits a new file {string} in its checkout", function (file) {
  const c = pbi18(this);
  writeFileSync(join(c.dir, file), "left behind\\n");
  git(c.dir, "add", "--", file);
  git(c.dir, "commit", "-q", "-m", "left behind");
});

Then("the PBI 1136 practice scenario creates the branch {string} in its checkout", function (branch) {
  git(pbi18(this).dir, "branch", branch);
});

Then("the PBI 1136 practice scenario changes {string} to {string} uncommitted in its checkout", function (file, text) {
  writeFileSync(join(pbi18(this).dir, file), text + "\\n");
});

Then("the PBI 1136 practice scenario pushes a commit to the run's branch", function () {
  const c = pbi18(this);
  writeFileSync(join(c.dir, "pushed.txt"), "pushed\\n");
  git(c.dir, "add", "--", "pushed.txt");
  git(c.dir, "commit", "-q", "-m", "pushed");
  git(c.dir, "push", "-q", "origin", "HEAD:" + BRANCH);
});

Then("the PBI 1136 practice scenario pushes the new branch {string} to its origin", function (branch) {
  const c = pbi18(this);
  git(c.dir, "push", "-q", "origin", "HEAD:refs/heads/" + branch);
});

Then("the PBI 1136 practice scenario fails", function () {
  throw new Error("this practice scenario fails on its last step");
});

// ---- #1232's ----

Then("the PBI 1136 practice scenario leaves a process running that starts a git process every half second for 3 minutes", function () {
  const loop = 'end=$(( $(date +%s) + 180 )); while [ "$(date +%s)" -lt "$end" ]; do git --version >/dev/null 2>&1 & sleep 0.5; done';
  const child = spawn("sh", ["-c", loop], { detached: process.platform !== "win32", stdio: "ignore", env: { ...process.env, PBI1232_LEFT_RUNNING: this.pbi1136Name } });
  child.unref();
  write({ event: "left", scenario: this.pbi1136Name, pid: child.pid, started: startTime(child.pid) });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const practice = (name) => JSON.parse(readFileSync(process.env.PBI1136_PRACTICES, "utf8"))[name];

After(function () {
  if (this.pbi1232Scratch) rmSync(this.pbi1232Scratch, { recursive: true, force: true });
});

Given("the PBI 1136 practice scenario {string} sets up a scratch repo", SETUP_LIMIT, async function (name) {
  const dir = mkdtempSync(join(tmpdir(), "pbi1232-scratch-"));
  this.pbi1232Scratch = dir;
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Practice");
  git(dir, "config", "user.email", "practice@example.com");
  git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  await sleep(20);
  this.pbi1232Start = Date.now();
  write({ event: "start", scenario: name, at: this.pbi1232Start });
  this.pbi1136Name = name;
  await awaitLeftRunning(this.pbi1232Start);
});

When("the PBI 1136 practice scenario starts its git processes", { timeout: 60_000 }, async function () {
  for (const args of practice(this.pbi1136Name).args) execFileSync("git", args, { cwd: this.pbi1232Scratch, encoding: "utf8" });
});

Then("the PBI 1136 practice scenario's git processes are within its limit", function () {
  const end = Date.now();
  write({ event: "counted", scenario: this.pbi1136Name, at: end });
  const window = { scenario: this.pbi1136Name, start: this.pbi1232Start, end };
  const counted = countedGitProcesses(parseGitLog(readFileSync(process.env.PBI1136_GIT_LOG, "utf8")), window);
  checkGitProcessLimit(this.pbi1136Name, counted, practice(this.pbi1136Name).limit);
});
`;

function practiceText(p: Practice, runNumber: number): string {
  const name = JSON.stringify(p.name);
  if (p.git) {
    return `  Scenario: ${p.name}\n${[
      `Given the PBI 1136 practice scenario ${name} sets up a scratch repo`,
      "When the PBI 1136 practice scenario starts its git processes",
      "Then the PBI 1136 practice scenario's git processes are within its limit",
    ].map((s) => `    ${s}\n`).join("")}`;
  }
  const steps = [
    p.green
      ? `Given the PBI 1136 practice scenario ${name} sets up a run that resumes at Green`
      : `Given the PBI 1136 practice scenario ${name} sets up a signed-off run`,
  ];
  if (p.records) steps.push(`And the PBI 1136 practice scenario records its ${p.records}`);
  steps.push("When the PBI 1136 practice scenario's cell runs", "Then the PBI 1136 practice scenario's cell ended without an error");
  for (const ch of p.changes) {
    switch (ch.kind) {
      case "commit-file":
        steps.push(`And the PBI 1136 practice scenario commits a new file ${JSON.stringify(ch.file)} in its checkout`);
        break;
      case "branch":
        steps.push(`And the PBI 1136 practice scenario creates the branch ${JSON.stringify(ch.branch)} in its checkout`);
        break;
      case "edit":
        steps.push(`And the PBI 1136 practice scenario changes ${JSON.stringify(ch.file)} to ${JSON.stringify(ch.text)} uncommitted in its checkout`);
        break;
      case "push-commit":
        steps.push("And the PBI 1136 practice scenario pushes a commit to the run's branch");
        break;
      case "push-branch":
        steps.push(`And the PBI 1136 practice scenario pushes the new branch ${JSON.stringify(ch.branch)} to its origin`);
        break;
    }
  }
  if (p.leavesGitRunning === true || p.leavesGitRunning === runNumber) {
    steps.push("And the PBI 1136 practice scenario leaves a process running that starts a git process every half second for 3 minutes");
  }
  if (p.fails) steps.push("And the PBI 1136 practice scenario fails");
  return `  Scenario: ${p.name}\n${steps.map((s) => `    ${s}\n`).join("")}`;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_|BDD_WORKERS$)/.test(k)) delete env[k];
  return env;
}

/** Writes the stand-in `git`, src/bdd/git-processes.ts's gitStandInScript, to `bin`, running the git now first on PATH. */
function gitStandIn(bin: string): void {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  assert.ok(real, "there's no git on PATH");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "git");
  writeFileSync(file, gitStandInScript(real));
  chmodSync(file, 0o755);
}

/**
 * Runs the practice scenarios, the world's unless `practices` names others, one after another in a single cucumber
 * worker, and waits for the run to end. `runNumber` counts the practice runs a scenario makes, from 1.
 */
export async function runInOneWorker(world: object, practices?: Practice[], runNumber = 1): Promise<Run> {
  const c = ctx(world);
  const ps = practices ?? c.practices;
  const dir = mkdtempSync(join(tmpdir(), "pbi1136-practice-"));
  c.dirs.push(dir);
  for (const d of ["node_modules", "src", "scripts", "sop", "policy", "config"]) {
    if (existsSync(join(repo, d))) symlinkSync(join(repo, d), join(dir, d), "dir");
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pbi1136-practice", private: true, type: "module" }));
  mkdirSync(join(dir, "features", "steps"), { recursive: true });
  symlinkSync(join(repo, "features", "support"), join(dir, "features", "support"), "dir");
  writeFileSync(join(dir, "features", "steps", "practice.steps.ts"), PRACTICE_STEPS);
  const feature = join(dir, "features", "practice.feature");
  writeFileSync(feature, `Feature: PBI 1136's practice scenarios\n\n${ps.map((p) => practiceText(p, runNumber)).join("\n")}`);
  const records = join(dir, "records.ndjson");
  const gitLog = join(dir, "git.log");
  writeFileSync(records, "");
  writeFileSync(gitLog, "");
  const practiceFile = join(dir, "practices.json");
  writeFileSync(practiceFile, JSON.stringify(Object.fromEntries(ps.filter((p) => p.git).map((p) => [p.name, p.git]))));
  const bin = join(dir, "bin");
  gitStandIn(bin);
  const env = cleanEnv();
  env.PBI1136_RECORDS = records;
  env.PBI1136_GIT_LOG = gitLog;
  env.PBI1136_PRACTICES = practiceFile;
  env.PATH = `${bin}${delimiter}${env.PATH ?? ""}`;
  const readRecords = () => (existsSync(records) ? readFileSync(records, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec);
  let result: Awaited<ReturnType<typeof nestedRun>>;
  try {
    result = await nestedRun({ cwd: dir, paths: ["features/practice.feature"], env, timeoutMs: RUN_TIMEOUT_MS });
  } finally {
    // A process a practice scenario left running has done its part once the run has ended, or failed to finish.
    endLeftRunning(readRecords());
  }
  const { status, out, report: text } = result;
  const records_ = readRecords();
  const run: Run = {
    status,
    out,
    report: text,
    results: [...classify(text).values()],
    records: records_,
    gitStarts: parseGitLog(readFileSync(gitLog, "utf8")),
  };
  c.run = run;
  c.runs.push(run);
  for (const p of ps) {
    assert.ok(run.results.some((r) => r.name === p.name), `the practice run didn't run "${p.name}":\n${tail(run)}`);
  }
  return run;
}

export const tail = (r: Run) => r.out.split("\n").slice(-40).join("\n");

/** PBI 419's "the two practice scenarios run one after the other in a single cucumber worker", for this item's. */
export async function runTwoPractices(world: object): Promise<void> {
  assert.equal(ctx(world).practices.length, 2, "there aren't two practice scenarios");
  await runInOneWorker(world);
}

export function lastRun(world: object): Run {
  const r = ctx(world).run;
  assert.ok(r, "no practice run ran");
  return r;
}

/**
 * How the practice run reported the practice scenario `name`: "red" when a step failed, wherever it was, "green" when
 * every step passed. src/bdd/messages.ts's classify counts a step that fails before the Then as a crash, as the Red
 * gate reads it, so that is put back as a failure here.
 */
export function practiceResult(world: object, name: string, run: Run = lastRun(world)): ScenarioResult {
  const r = run.results.find((x) => x.name === name);
  assert.ok(r, `the practice run reported no "${name}"`);
  return r.verdict === "crash" && r.reason.startsWith("FAILED ") ? { ...r, verdict: "red" } : r;
}

function passed(world: object, name: string): void {
  const r = practiceResult(world, name);
  assert.equal(r.verdict, "green", `"${name}" is reported ${r.verdict}${r.reason ? `: ${r.reason}` : ""}\n${tail(lastRun(world))}`);
}

export function one<T extends Rec>(world: object, event: T["event"], name: string, run: Run = lastRun(world)): T {
  const r = run.records.find((x) => x.event === event && "scenario" in x && x.scenario === name) as T | undefined;
  assert.ok(r, `the practice run has no "${event}" record of "${name}":\n${tail(run)}`);
  return r;
}

function builds(world: object): Build[] {
  return lastRun(world).records.filter((r): r is Build => r.event === "build");
}

/** The one build of the starting repo the run made for signed-off runs. */
function theBuild(world: object): Build {
  const bs = builds(world).filter((b) => b.signedOff);
  assert.equal(bs.length, 1, `the starting repo for a signed-off run was built ${bs.length} times:\n${bs.map((b) => `  in ${b.path}`).join("\n")}`);
  return bs[0];
}

const inside = (path: string, dir: string) => {
  const r = relative(dir, path);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

/** Asserts that `name` ran in a copy of the starting repo: outside where it was built, holding the commits it holds. */
function ranInCopy(world: object, name: string): RepoRec {
  const b = theBuild(world);
  const r = one<RepoRec>(world, "repo", name);
  for (const [what, path] of [["origin", r.origin], ["checkout", r.dir]] as const) {
    assert.ok(!inside(path, b.path), `"${name}"'s ${what} ${path} is the starting repo itself, built in ${b.path}, not a copy of it`);
  }
  assert.deepEqual(r.refs, b.refs, `"${name}"'s origin began with other commits than the starting repo holds`);
  return r;
}

function distinct(world: object, a: string, b: string): void {
  const ra = one<RepoRec>(world, "repo", a);
  const rb = one<RepoRec>(world, "repo", b);
  for (const x of [ra.origin, ra.dir]) {
    for (const y of [rb.origin, rb.dir]) {
      assert.ok(!inside(x, y) && !inside(y, x), `"${a}" used ${x}, and "${b}" used ${y}`);
    }
  }
}

// ---- Givens ----

/** Adds a practice scenario, asserting no other one already has its name, since one() looks up a practice's records by name. */
export function addPractice(world: object, p: Practice): void {
  const { practices } = ctx(world);
  assert.ok(!practices.some((q) => q.name === p.name), `a practice scenario named "${p.name}" is already set up`);
  practices.push(p);
}

const signedOff = (name: string, more: Partial<Practice> = {}): Practice => ({ name, changes: [], ...more });

Given("a practice scenario {string} whose signed-off run the cell engine runs", function (name: string) {
  addPractice(this, signedOff(name));
});

Given("a practice scenario {string} whose signed-off run the cell engine runs, and which then fails on its last step", function (name: string) {
  addPractice(this, signedOff(name, { fails: true }));
});

Given("three practice scenarios whose signed-off runs the cell engine runs", function () {
  for (const n of ["First of three", "Second of three", "Third of three"]) addPractice(this, signedOff(n));
});

const CHANGE_ROWS: [RegExp, (m: RegExpMatchArray) => Change][] = [
  [/^commits a new file "([^"]+)"$/, (m) => ({ kind: "commit-file", file: m[1] })],
  [/^creates the branch "([^"]+)"$/, (m) => ({ kind: "branch", branch: m[1] })],
  [/^changes "([^"]+)" to "([^"]*)" uncommitted$/, (m) => ({ kind: "edit", file: m[1], text: m[2] })],
];

Given(
  "a practice scenario {string} whose signed-off run the cell engine runs, and which then, in its checkout:",
  function (name: string, table: DataTable) {
    const changes = table.hashes().map((row) => {
      for (const [re, make] of CHANGE_ROWS) {
        const m = row.change.match(re);
        if (m) return make(m);
      }
      throw new Error(`no practice change reads "${row.change}"`);
    });
    addPractice(this, signedOff(name, { changes }));
  },
);

Given("a practice scenario {string} whose signed-off run the cell engine runs, and which records its checkout when it begins", function (name: string) {
  addPractice(this, signedOff(name, { records: "checkout" }));
});

Given("a practice scenario {string} whose signed-off run the cell engine runs, and which records its origin when it begins", function (name: string) {
  addPractice(this, signedOff(name, { records: "origin" }));
});

Given(
  "a practice scenario {string} whose signed-off run the cell engine runs, and which then pushes a commit to the run's branch and pushes the new branch {string} to its origin",
  function (name: string, branch: string) {
    addPractice(this, signedOff(name, { changes: [{ kind: "push-commit" }, { kind: "push-branch", branch }] }));
  },
);

Given(
  "a practice scenario {string} whose signed-off run the cell engine runs, and which then commits a new file {string}, creates the branch {string} and fails on its last step",
  function (name: string, file: string, branch: string) {
    addPractice(this, signedOff(name, { changes: [{ kind: "commit-file", file }, { kind: "branch", branch }], fails: true }));
  },
);

Given(
  "a practice scenario {string} whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR",
  function (name: string) {
    addPractice(this, { name, green: true, changes: [] });
  },
);

// ---- Whens ----

When("the three practice scenarios run one after the other in a single cucumber worker", innerRun, async function () {
  assert.equal(ctx(this).practices.length, 3, "there aren't three practice scenarios");
  await runInOneWorker(this);
});

When(
  "the two practice scenarios run one after the other in a single cucumber worker, counting the git processes each starts",
  innerRun,
  async function () {
    await runTwoPractices(this);
  },
);

// ---- Thens ----

Then("both practice scenarios are reported as passed", function () {
  for (const p of ctx(this).practices) passed(this, p.name);
});

Then("all three practice scenarios are reported as passed", function () {
  for (const p of ctx(this).practices) passed(this, p.name);
});

/** PBI 468's "{string} is reported as passed", for this item's. */
export function reportedPassed(world: object, name: string): void {
  passed(world, name);
}

Then("the starting repo was built once", function () {
  const bs = builds(this);
  assert.equal(bs.length, 1, `the starting repo was built ${bs.length} times:\n${bs.map((b) => `  in ${b.path}`).join("\n")}`);
});

Then("{string} and {string} each ran in a copy of the starting repo", function (a: string, b: string) {
  ranInCopy(this, a);
  ranInCopy(this, b);
});

Then("no origin or checkout {string} used is one {string} used", function (a: string, b: string) {
  distinct(this, a, b);
});

Then("each of the three ran in a copy of the starting repo that no other one used", function () {
  const names = ctx(this).practices.map((p) => p.name);
  for (const n of names) ranInCopy(this, n);
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) distinct(this, names[i], names[j]);
});

Then("{string} ran in a copy of the starting repo that {string} didn't use", function (name: string, other: string) {
  ranInCopy(this, name);
  distinct(this, name, other);
});

Then("{string}'s checkout has no file {string}", function (name: string, file: string) {
  const r = one<CheckoutRec>(this, "checkout", name);
  assert.ok(!r.files.includes(file), `"${name}"'s checkout has the file "${file}"`);
});

Then("{string}'s checkout has no branch {string}", function (name: string, branch: string) {
  const r = one<CheckoutRec>(this, "checkout", name);
  assert.ok(!r.branches.includes(branch), `"${name}"'s checkout has the branch "${branch}"`);
});

Then("{string}'s checkout holds {string} as the starting repo holds it", function (name: string, file: string) {
  assert.equal(file, "app.txt", "the starting repo's record holds only app.txt");
  const r = one<CheckoutRec>(this, "checkout", name);
  assert.equal(r.app, theBuild(this).app, `"${name}"'s checkout holds "${file}" as ${JSON.stringify(r.app)}`);
});

Then("{string}'s checkout is on the run's branch, at the commit the starting repo holds for it", function (name: string) {
  const r = one<CheckoutRec>(this, "checkout", name);
  assert.equal(r.branch, BRANCH, `"${name}"'s checkout is on ${r.branch}`);
  assert.equal(r.head, theBuild(this).refs[BRANCH], `"${name}"'s checkout is at ${r.head}`);
});

Then("{string}'s origin has no branch {string}", function (name: string, branch: string) {
  const r = one<OriginRec>(this, "origin", name);
  assert.ok(!(branch in r.refs), `"${name}"'s origin has the branch "${branch}"`);
});

Then("{string}'s origin holds the run's branch at the commit the starting repo holds for it", function (name: string) {
  const r = one<OriginRec>(this, "origin", name);
  assert.equal(r.refs[BRANCH], theBuild(this).refs[BRANCH], `"${name}"'s origin holds ${BRANCH} at ${r.refs[BRANCH]}`);
});

Then("{string}'s run went through these stages, in order:", function (name: string, table: DataTable) {
  const r = one<RunRec>(this, "run", name);
  assert.equal(r.error, null, `"${name}"'s cell failed: ${r.error}`);
  assert.deepEqual(r.stages, table.hashes().map((x) => x.stage));
});

Then("{string}'s origin holds Green's commit on the run's branch", function (name: string) {
  const r = one<RunRec>(this, "run", name);
  assert.ok(r.greenOnOrigin, `"${name}"'s origin doesn't hold Green's commit on ${BRANCH}`);
});

Then("{string}'s PR body holds {string}", function (name: string, text: string) {
  const r = one<RunRec>(this, "run", name);
  assert.ok(r.prBodies.length > 0, `"${name}" opened no PR`);
  assert.ok(r.prBodies.at(-1)!.includes(text), `"${name}"'s PR body doesn't hold "${text}":\n${r.prBodies.at(-1)}`);
});

/** When `name`'s first step began, and when its setup and the engine were done, in `run`. */
export function gitWindow(world: object, name: string, run: Run = lastRun(world)): GitWindow {
  const start = one<{ event: "start"; scenario: string; at: number }>(world, "start", name, run).at;
  const end = one<{ event: "counted"; scenario: string; at: number }>(world, "counted", name, run).at;
  return { scenario: name, start, end };
}

/** The git processes #1136's check counts for `name`'s setup and the engine, in `run`. */
export function gitProcesses(world: object, name: string, run: Run = lastRun(world)): GitStart[] {
  return countedGitProcesses(run.gitStarts, gitWindow(world, name, run));
}

function atMost(world: object, name: string, n: number): void {
  const counted = gitProcesses(world, name);
  assert.ok(counted.length > 0, `no git process was counted for "${name}", so the stand-in git recorded nothing`);
  checkGitProcessLimit(name, counted, n);
}

Then(
  "{string}'s setup and the cell engine together started at most {int} git processes, half the {int} they started on main at b668862",
  function (name: string, n: number, before: number) {
    assert.equal(n * 2, before, `${n} isn't half of ${before}`);
    atMost(this, name, n);
  },
);

Then("{string}'s setup and the cell engine together started at most {int} git processes", function (name: string, n: number) {
  atMost(this, name, n);
});
