// Step definitions for features/pbi-713-self-review-push-integrates-moved-remote-branch.feature.
//
// Every engine scenario runs PBI 18's harness: the cell engine in a real temporary git checkout cloned from a bare
// origin, which is the repo host, against a recording cell API and a scripted agent. On top of it:
//
// - "The run's branch is X" moves the run's branch, holding the lock commit, to X on the repo host and in the checkout,
//   and the engine runs on X. The repo host refuses any update to a branch that isn't a fast-forward, so a forced push
//   can't land there. A quoted short hash such as "aaa1111" is a label for a real commit, and the steps keep the map.
//   A message names a label when it holds the first 7 characters of that commit's hash.
// - "The run's branch on the repo host is at L" pushes a commit, labelled L, that adds src/a.ts (five lines) and
//   src/b.ts. "The self-reviewer answers APPROVED after one round with one finding" is PBI 741's step: in its first
//   round the reviewer holds one finding, and it answers APPROVED in the next. "The fix pass" is self-review's fix call,
//   the call in the self-review stage with no named agent: it adds one commit, labelled as the scenario says, that
//   appends a line to the file, or replaces line 3 of it. "While the self-reviewer reviews, a commit lands" pushes that
//   commit to the branch on the repo host from another clone during the reviewer's first call; "differently" replaces
//   the same line 3 with other text, so it clashes with the fix pass's commit.
// - "The cell runs self-review" is a claim from self-review, with Red and Green passed in earlier claims (PBI 741's
//   claim). A drain is set once the stage passes, so the claim hands the run back at the boundary after it and opens no
//   PR. The engine gets `onPush`, which records each event the shared push step reports, and `pushIntegration` when the
//   scenario turns the integration on or off. Each git command the cell's git runs is recorded too, in one timeline
//   with those events.
// - The shared push step "pushed" once per `push` event it reported, and as many `git push` commands ran through the
//   cell's git. It "made an integration attempt" once per `integrate` event. A push "is rejected as non-fast-forward"
//   when its `push` event says so. "A push failure" is the shared push step's PushFailure: the error the cell exits on,
//   whose message, as the failed attempt's, names the branch and the commits.
// - "Self-review's attempt passes" is a passed self-review report with no error from the cell. "Fails" is a failed one;
//   on a push it ends the claim (PBI 634).
// - A replay of #680's self-review attempt 1 runs the same claim on the branch "factory/pbi-680-r1": the branch on the
//   repo host at Green's commit, one round with a finding, a fix pass that changes src/a.ts, and during the review
//   "the other commit", which changes src/b.ts, lands on the branch on the repo host. "When the replay's self-review
//   pushes its result" runs that claim. The other commit stands in for whatever moved #680's histories apart: the
//   replay shows the same rejection, and not necessarily its cause.
// - "The shared push step pushes the local branch" calls src/cell/push.ts's pushBranch directly, with the cell's git on
//   the run's branch, its command runner recording each command. "Before the second push" lands the commit just before
//   the second `git push` runs. "The repo host declines every push to the branch by a repository rule" installs a
//   pre-receive hook on the repo host that refuses the branch as GitHub's rulesets do.
// - A retry of self-review is the run's next claim, from self-review, run in a fresh clone of the run's branch on the
//   repo host, as src/cell/main.ts clones it for every claim, so the commit attempt 1 reviewed is only where attempt 1
//   kept it on the repo host. Its context carries, as the cell API's would, the run's highest attempts and
//   `passedReview` from the last self-review report attempt 1 sent with one. Attempt 1's claim's calls are kept as the
//   run's `earlierCalls`. "At local commit L" is the fix pass's commit in attempt 1, labelled L, after one round with
//   a finding; attempt 1 "failed on its push" when the repo host declined it. Attempt 1 "failed before the self-reviewer
//   answered APPROVED" when its fix pass's call failed after a round with a finding. In attempt 2 the self-reviewer, when
//   asked, answers APPROVED at once with no scenario note. An attempt "uses" a review result when its report's
//   `passedReview` is that result.
// - The push-path guard test is src/cell/push-path.test.ts, run with node's test runner and its TAP reporter against
//   the factory's source, or a copy of src/ with one more stage file, src/cell/ship-stage.ts, named by PUSH_GUARD_ROOT.
//   It "passes" when it exits 0. It "found" each place it reports as a `push site:` diagnostic.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { shellGit } from "../../src/cell/git.ts";
import { pushBranch, PushFailure, type PushEvent } from "../../src/cell/push.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const repo = process.cwd();
const LONG = { timeout: 120_000 };
const execAsync = promisify(execFile);
const SHARED = "src/cell/push.ts";
const STAGE_FILE = "src/cell/ship-stage.ts";

type Entry = { type: "git"; args: string[]; ok: boolean; stderr: string } | { type: "event"; e: PushEvent };
type Change = { label: string; file: string; line3: boolean };
type Report = Record<string, any>;

type Mine = {
  branch: string;
  labels: Map<string, string>;
  /** The fix pass's commit, when the scenario names one. */
  fix: Change | null;
  /** Whether the fix pass's call fails, as in an attempt 1 that failed before the reviewer answered APPROVED. */
  fixFails: boolean;
  /** The commits that land on the branch on the repo host during the self-reviewer's first call. */
  duringReview: Change[];
  /** The commit that lands just before the second `git push`. */
  beforeSecondPush: string | null;
  /** The rounds in which the self-reviewer holds a finding, when the scenario sets them here rather than in PBI 741's step. */
  findingRounds: number | null;
  /** The scenario note the approving round writes. */
  note: string | null;
  fixCommits: string[];
  integrate: boolean | undefined;
  timeline: Entry[];
  pushError: unknown;
  pushed: boolean;
  /** The claim of a retry scenario: 1 or 2. */
  claim: number;
  firstClaim: { calls: CellCtx["calls"]; timeline: Entry[] } | null;
  guardRoot: string | null;
  guard: { code: number; out: string } | null;
};

function mine(world: object): Mine {
  const w = world as { pbi713?: Mine };
  if (!w.pbi713) {
    w.pbi713 = { branch: "", labels: new Map(), fix: null, fixFails: false, duringReview: [], beforeSecondPush: null, findingRounds: null,
      note: null, fixCommits: [], integrate: undefined, timeline: [], pushError: null, pushed: false, claim: 1,
      firstClaim: null, guardRoot: null, guard: null };
  }
  return w.pbi713;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

After(function () {
  const m = (this as { pbi713?: Mine }).pbi713;
  if (m?.guardRoot && m.guardRoot !== repo) rmSync(m.guardRoot, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);

function sha(m: Mine, label: string): string {
  const s = m.labels.get(label);
  assert.ok(s, `no commit is labelled ${label}`);
  return s;
}

function hostHead(c: CellCtx, m: Mine): string {
  return git(c.origin, "rev-parse", `refs/heads/${m.branch}`);
}

function onHost(c: CellCtx, m: Mine, commit: string): boolean {
  try {
    git(c.origin, "merge-base", "--is-ancestor", commit, hostHead(c, m));
    return true;
  } catch {
    return false;
  }
}

/** Each commit's whole message on the branch on the repo host. */
function hostMessages(c: CellCtx, m: Mine): string[] {
  return git(c.origin, "log", "--format=%B%x00", hostHead(c, m)).split("\0").map((s) => s.trim()).filter(Boolean);
}

/** Moves the run's branch to `name`, on the repo host and in the checkout, and has the engine run on it. */
function moveBranch(c: CellCtx, m: Mine, name: string): void {
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
  git(c.dir, "fetch", "-q", "origin");
  git(c.dir, "checkout", "-q", "-B", name, `origin/${name}`);
  git(c.origin, "config", "receive.denyNonFastForwards", "true");
  c.branch = name;
  m.branch = name;
}

const LINES = ["line 1", "line 2", "line 3", "line 4", "line 5"];

/** Changes `x.file` in `dir`: replaces its line 3 with `line3`, or appends a line naming `tag`. */
function change(dir: string, x: Change, line3: string, tag: string): void {
  const path = join(dir, x.file);
  mkdirSync(dirname(path), { recursive: true });
  if (x.line3) {
    const lines = readFileSync(path, "utf8").split("\n");
    lines[2] = line3;
    writeFileSync(path, lines.join("\n"));
  } else {
    appendFileSync(path, `${tag}\n`);
  }
}

/** A clone of the repo host's branch, other than the cell's, brought up to date. */
function otherClone(c: CellCtx, m: Mine): string {
  const dir = join(c.root, "other-713");
  if (!existsSync(dir)) {
    git(c.root, "clone", "-q", "-b", m.branch, c.origin, dir);
    git(dir, "config", "user.email", "other@example.com");
    git(dir, "config", "user.name", "other");
  } else {
    git(dir, "fetch", "-q", "origin");
    git(dir, "reset", "-q", "--hard", `origin/${m.branch}`);
  }
  return dir;
}

/** Lands a commit on the branch on the repo host from another clone, and labels it. */
function land(c: CellCtx, m: Mine, x: Change): string {
  const dir = otherClone(c, m);
  change(dir, x, "line 3, as another commit has it", `another change, ${x.label}`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `Change ${x.file} from elsewhere (${x.label})`);
  git(dir, "push", "-q", "origin", `HEAD:refs/heads/${m.branch}`);
  const at = git(dir, "rev-parse", "HEAD");
  m.labels.set(x.label, at);
  return at;
}

/** Pushes a commit, labelled `label`, that adds src/a.ts and src/b.ts to the run's branch on the repo host. */
function branchAt(c: CellCtx, m: Mine, label: string, msg: string): void {
  mkdirSync(join(c.dir, "src"), { recursive: true });
  writeFileSync(join(c.dir, "src/a.ts"), LINES.join("\n") + "\n");
  writeFileSync(join(c.dir, "src/b.ts"), "b 1\n");
  git(c.dir, "add", "-A");
  git(c.dir, "commit", "-q", "-m", msg);
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${m.branch}`);
  git(c.dir, "fetch", "-q", "origin");
  const at = git(c.dir, "rev-parse", "HEAD");
  m.labels.set(label, at);
  c.startHead = at;
}

/** The pre-receive hook that declines pushes to the run's branch while `declining` is on, as a GitHub ruleset does. */
function installDecline(c: CellCtx, m: Mine): string {
  const flag = join(c.root, "decline-713");
  const hook = join(c.origin, "hooks", "pre-receive");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, [
    "#!/bin/sh",
    `[ -f '${flag}' ] || exit 0`,
    "while read old new ref; do",
    `  if [ "$ref" = "refs/heads/${m.branch}" ]; then`,
    `    echo "error: GH013: Repository rule violations found for $ref." >&2`,
    `    echo "- Changes must be made through a pull request." >&2`,
    "    exit 1",
    "  fi",
    "done",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(hook, 0o755);
  return flag;
}

function declining(c: CellCtx, m: Mine, on: boolean): void {
  const flag = installDecline(c, m);
  if (on) writeFileSync(flag, "on\n");
  else rmSync(flag, { force: true });
}

// ---- the cell's git, recorded ----

function recorder(c: CellCtx, m: Mine) {
  return async (args: string[], opts: { cwd: string; timeout?: number; signal?: AbortSignal }) => {
    if (args[0] === "push" && m.beforeSecondPush && pushRuns(m).length === 1) {
      land(c, m, { label: m.beforeSecondPush, file: "src/b.ts", line3: false });
      m.beforeSecondPush = null;
    }
    const entry: Entry = { type: "git", args, ok: false, stderr: "" };
    m.timeline.push(entry);
    try {
      const r = await execAsync("git", args, { cwd: opts.cwd, timeout: opts.timeout, signal: opts.signal, maxBuffer: 64 * 1024 * 1024 });
      entry.ok = true;
      return r;
    } catch (e) {
      entry.stderr = String((e as { stderr?: unknown }).stderr ?? "");
      throw e;
    }
  };
}

const pushRuns = (m: Mine) => m.timeline.filter((x): x is Extract<Entry, { type: "git" }> => x.type === "git" && x.args[0] === "push");
const events = (m: Mine) => m.timeline.flatMap((x) => (x.type === "event" ? [x.e] : []));
const pushEvents = (m: Mine) => events(m).filter((e): e is Extract<PushEvent, { kind: "push" }> => e.kind === "push");
const integrations = (m: Mine) => events(m).filter((e): e is Extract<PushEvent, { kind: "integrate" }> => e.kind === "integrate");

// ---- the scripted agent and the claim ----

function findingRounds(world: object, m: Mine): number {
  if (m.findingRounds !== null) return m.findingRounds;
  // PBI 741's step "the self-reviewer answers APPROVED after one round with one finding" keeps the count in its state.
  return (world as { pbi741?: { findingRounds: number } }).pbi741?.findingRounds ?? 0;
}

function runFix(c: CellCtx, m: Mine, dir: string): void {
  const x = m.fix ?? { label: `fix-${m.fixCommits.length + 1}`, file: "fix.txt", line3: false };
  change(dir, x, "line 3, as the fix pass has it", `fixed by self-review, ${x.label}`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `Fix the review finding in ${x.file}\n\nSelf-review's fix pass, ${x.label}.`);
  const at = git(dir, "rev-parse", "HEAD");
  m.fixCommits.push(at);
  m.labels.set(x.label, at);
}

function script(world: object): void {
  const c = cell(world);
  const m = mine(world);
  const rounds = findingRounds(world, m);
  let reviews = 0;
  c.agent = async (a: any, base: (a: any) => Promise<any>) => {
    if (a.agent === "factory-self-reviewer") {
      reviews++;
      if (reviews === 1) for (const x of m.duringReview) land(c, m, x);
      const r = await base(a);
      const verdicts = String(r.text).split("\n").filter((l) => l.startsWith("{")).join("\n");
      if (reviews > rounds) return m.note ? { ...r, text: `${verdicts}\nSCENARIO NOTE: ${m.note}\nAPPROVED` } : r;
      return { ...r, text: `${verdicts}\n- app.txt:1: the greeting reads "foo", and the item asks for "bar".\nOPEN: 1` };
    }
    const r = await base(a);
    if (a.mode !== "cell" || a.agent) return r;
    if (c.stage === "self-review") {
      if (m.fixFails) throw new Error("the fix pass's call failed");
      runFix(c, m, a.cwd);
      return { ...r, text: "Fixed the finding." };
    }
    return r;
  };
}

/** Sets a drain once self-review passes, so the claim hands the run back at the boundary after it. */
function drainAfterSelfReview(c: CellCtx): void {
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {} });
      const drain = c.calls.some((x) => x.route === "/stage" && x.body.stageId === "self-review" && x.body.status === "passed");
      return { stop: false, ...(drain ? { restarting: true } : {}) };
    },
    async release() { c.calls.push({ route: "/release", body: {} }); },
  };
}

async function claimSelfReview(world: object, attempts: Record<string, number>, carry: Record<string, unknown> = {}): Promise<void> {
  const c = cell(world);
  const m = mine(world);
  c.nextStage = "self-review";
  c.context = { ...c.context, stageAttempts: attempts, ...carry };
  script(world);
  c.gitDeps = { exec: recorder(c, m), sleep: async () => {} };
  drainAfterSelfReview(c);
  c.deps = {
    ...c.deps,
    onPush: (e: PushEvent) => { m.timeline.push({ type: "event", e }); },
    ...(m.integrate === undefined ? {} : { pushIntegration: m.integrate }),
  };
  await runTheCell(world);
}

async function runSelfReview(world: object): Promise<void> {
  await claimSelfReview(world, { red: 1, green: 1 });
}

function selfReviewReports(calls: CellCtx["calls"], status?: string): Report[] {
  return calls.filter((x) => x.route === "/stage" && x.body.stageId === "self-review" && (status === undefined || x.body.status === status)).map((x) => x.body);
}

function failedAttempt(c: CellCtx): Report {
  const f = selfReviewReports(c.calls, "failed").at(-1);
  assert.ok(f, `self-review's attempt didn't fail: ${JSON.stringify(selfReviewReports(c.calls).map((r) => r.status))}; the cell's error: ${String(c.error)}`);
  return f;
}

function hostHeadIsStill(world: object, label: string): void {
  const c = cell(world);
  const m = mine(world);
  assert.equal(short(hostHead(c, m)), short(sha(m, label)), `the branch head on the repo host isn't ${label}`);
}

/** #713's hooks into PBI 741's steps, which share some of this feature's words. */
export const pbi713 = {
  active: (world: object) => (world as { pbi713?: Mine }).pbi713 !== undefined,
  runSelfReview,
  hostHeadIsStill,
};

// ---- Background ----

Given("the run's branch is {string}", function (name: string) {
  moveBranch(cell(this), mine(this), name);
});

// ---- Given: the branch, the fix pass and the commits that land meanwhile ----

Given("the run's branch on the repo host is at {string}", function (label: string) {
  branchAt(cell(this), mine(this), label, `Add src/a.ts and src/b.ts (${label})`);
});

Given("the fix pass adds commit {string} that changes {string}", function (label: string, file: string) {
  mine(this).fix = { label, file, line3: false };
});

Given("the fix pass adds commit {string} that changes line 3 of {string}", function (label: string, file: string) {
  mine(this).fix = { label, file, line3: true };
});

Given("while the self-reviewer reviews, another commit {string} that changes {string} lands on the branch on the repo host", function (label: string, file: string) {
  mine(this).duringReview.push({ label, file, line3: false });
});

Given("while the self-reviewer reviews, commits {string} and {string} that change {string} land on the branch on the repo host", function (a: string, b: string, file: string) {
  mine(this).duringReview.push({ label: a, file, line3: false }, { label: b, file, line3: false });
});

Given("while the self-reviewer reviews, another commit {string} that changes line 3 of {string} differently lands on the branch on the repo host", function (label: string, file: string) {
  mine(this).duringReview.push({ label, file, line3: true });
});

Given("nothing else lands on the branch on the repo host", function () {
  assert.deepEqual(mine(this).duringReview, []);
});

// ---- Given: #680's replay ----

Given(/^a replay of #680's self-review attempt 1, in which the remote branch "([^"]+)" gained another commit during the review$/, function (name: string) {
  const c = cell(this);
  const m = mine(this);
  moveBranch(c, m, name);
  branchAt(c, m, "green", "Green: make the item's scenarios pass");
  m.findingRounds = 1;
  m.fix = { label: "fix", file: "src/a.ts", line3: false };
  m.duringReview.push({ label: "other", file: "src/b.ts", line3: false });
});

Given("the shared push step's integration is turned off, so it pushes once as the code did for #680", function () {
  mine(this).integrate = false;
});

Given("the shared push step's integration is turned on", function () {
  mine(this).integrate = true;
});

// ---- Given: the push step on its own ----

Given("the local branch adds commit {string} on top of {string}", function (label: string, on: string) {
  const c = cell(this);
  const m = mine(this);
  assert.equal(git(c.dir, "rev-parse", "HEAD"), sha(m, on), `the local branch isn't at ${on}`);
  appendFileSync(join(c.dir, "src/a.ts"), `local change, ${label}\n`);
  git(c.dir, "add", "-A");
  git(c.dir, "commit", "-q", "-m", `Change src/a.ts locally (${label})`);
  m.labels.set(label, git(c.dir, "rev-parse", "HEAD"));
});

Given("another commit {string} that doesn't clash lands on the branch on the repo host before the first push", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  land(c, m, { label, file: "src/b.ts", line3: false });
});

Given("another commit {string} that doesn't clash lands on the branch on the repo host after the integration and before the second push", function (label: string) {
  mine(this).beforeSecondPush = label;
});

Given("the repo host declines every push to the branch by a repository rule", function () {
  declining(cell(this), mine(this), true);
});

// ---- Given: an earlier self-review attempt on the run ----

Given("the self-reviewer answered APPROVED in self-review's attempt 1 on this run, at local commit {string}", function (label: string) {
  const m = mine(this);
  m.findingRounds = 1;
  m.fix = { label, file: "fix.txt", line3: false };
});

Given("the self-reviewer answered APPROVED in self-review's attempt 1 on this run with the scenario note {string}", function (note: string) {
  const m = mine(this);
  m.findingRounds = 1;
  m.fix = { label: "attempt-1-fix", file: "fix.txt", line3: false };
  m.note = note;
});

/** Runs attempt 1's claim and keeps its calls as the run's earlier ones. */
async function firstClaim(world: object): Promise<void> {
  const c = cell(world);
  const m = mine(world);
  await claimSelfReview(world, { red: 1, green: 1 });
  m.firstClaim = { calls: c.calls, timeline: m.timeline };
  failedAttempt(c);
}

Given("self-review's attempt 1 failed on its push", LONG, async function () {
  const c = cell(this);
  const m = mine(this);
  declining(c, m, true);
  await firstClaim(this);
  declining(c, m, false);
  assert.equal(failedAttempt(c).attempt, 1, "the failed self-review attempt isn't attempt 1");
});

Given("self-review's attempt 1 on this run failed before the self-reviewer answered APPROVED", LONG, async function () {
  const m = mine(this);
  m.findingRounds = 1;
  m.fixFails = true;
  await firstClaim(this);
  const c = cell(this);
  assert.equal(failedAttempt(c).attempt, 1, "the failed self-review attempt isn't attempt 1");
});

// ---- When ----

When("the replay's self-review pushes its result", LONG, async function () {
  await runSelfReview(this);
});

When("the shared push step pushes the local branch", LONG, async function () {
  const c = cell(this);
  const m = mine(this);
  const cellGit = shellGit(c.dir, m.branch, { exec: recorder(c, m), sleep: async () => {} });
  try {
    await pushBranch({ git: cellGit, branch: m.branch, knownTip: await cellGit.pushedTip(), onEvent: (e) => { m.timeline.push({ type: "event", e }); } });
    m.pushError = null;
  } catch (e) {
    m.pushError = e;
  }
  m.pushed = true;
});

/** A fresh clone of the run's branch on the repo host, as the cell clones it for each claim. */
function freshClone(c: CellCtx, m: Mine): string {
  const dir = mkdtempSync(join(c.root, "claim-"));
  git(c.root, "clone", "-q", "-b", m.branch, c.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  return dir;
}

/** The run's next claim of self-review, attempt 2, in a fresh clone of the branch on the repo host. */
async function retry(world: object): Promise<void> {
  const c = cell(world);
  const m = mine(world);
  assert.ok(m.firstClaim, "attempt 1 never ran");
  c.earlierCalls = [...(c.earlierCalls ?? []), ...c.calls];
  c.calls = [];
  c.agentCalls = [];
  c.error = null;
  c.result = null;
  m.timeline = [];
  m.claim = 2;
  // In attempt 2 the self-reviewer, when asked, answers APPROVED at once with no scenario note, and nothing is fixed.
  m.findingRounds = 0;
  m.note = null;
  m.fix = null;
  m.fixFails = false;
  // A real retry is a new claim, cloned afresh: nothing attempt 1's checkout held but didn't push reaches it.
  c.dir = freshClone(c, m);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
  assert.ok(!m.fixCommits.includes(c.startHead), "the retry's fresh clone already holds attempt 1's reviewed commit");
  const recorded = selfReviewReports(m.firstClaim.calls).filter((r) => r.passedReview).at(-1)?.passedReview;
  await claimSelfReview(world, { red: 1, green: 1, "self-review": 1 }, recorded ? { passedReview: recorded } : {});
}

When("self-review is retried on the same run as attempt 2", LONG, async function () {
  await retry(this);
});

When("self-review is retried on the same run as attempt 2 and its push succeeds", LONG, async function () {
  await retry(this);
});

// ---- Then: the attempt ----

Then("self-review's attempt passes", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.message : String(c.error)}`);
  const passed = selfReviewReports(c.calls, "passed");
  assert.ok(passed.length, `self-review's attempt didn't pass: ${JSON.stringify(selfReviewReports(c.calls).map((r) => `${r.status}: ${r.message ?? ""}`))}`);
});

Then("self-review's attempt fails with a push failure", function () {
  const c = cell(this);
  const f = failedAttempt(c);
  assert.equal(f.endsClaim, true, "the failed attempt doesn't end the claim, as a failed push's does");
  assert.ok(c.error instanceof PushFailure, `the cell didn't exit on the shared push step's push failure: ${c.error instanceof Error ? `${c.error.name}: ${c.error.message}` : String(c.error)}`);
});

Then("self-review's attempt fails with a message saying the push was rejected", function () {
  const msg = String(failedAttempt(cell(this)).message ?? "");
  assert.match(msg, /\brejected\b/i, `the attempt's message doesn't say the push was rejected: ${msg}`);
});

function pushFailureNames(world: object, what: string, text: string): void {
  const c = cell(world);
  assert.ok(c.error instanceof PushFailure, `the cell didn't exit on the shared push step's push failure: ${String(c.error)}`);
  assert.ok(c.error.message.includes(text), `the push failure doesn't name ${what} (${text}): ${c.error.message}`);
  const msg = String(failedAttempt(c).message ?? "");
  assert.ok(msg.includes(text), `the failed attempt's message doesn't name ${what} (${text}): ${msg}`);
}

Then("the push failure names the branch {string}", function (name: string) {
  pushFailureNames(this, "the branch", name);
});

Then("the push failure names the local commit {string}", function (label: string) {
  pushFailureNames(this, `the local commit ${label}`, short(sha(mine(this), label)));
});

Then("the push failure names the remote commit {string}", function (label: string) {
  pushFailureNames(this, `the remote commit ${label}`, short(sha(mine(this), label)));
});

// ---- Then: the repo host ----

Then("the branch on the repo host holds commit {string}", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  assert.ok(onHost(c, m, sha(m, label)), `the branch on the repo host doesn't hold ${label}`);
});

Then("the branch on the repo host holds commits {string} and {string}", function (a: string, b: string) {
  const c = cell(this);
  const m = mine(this);
  for (const label of [a, b]) assert.ok(onHost(c, m, sha(m, label)), `the branch on the repo host doesn't hold ${label}`);
});

Then("the branch on the repo host holds self-review's fix commit with the message of {string}", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  const msg = git(c.dir, "log", "-1", "--format=%B", sha(m, label)).trim();
  assert.ok(hostMessages(c, m).includes(msg), `the branch on the repo host holds no commit with ${label}'s message: ${JSON.stringify(msg)}`);
});

Then("the branch on the repo host still holds {string} unchanged", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  assert.ok(onHost(c, m, sha(m, label)), `the branch on the repo host no longer holds ${label} as it was`);
});

Then("no push to the repo host was forced", function () {
  const m = mine(this);
  const forced = pushRuns(m).filter((r) => r.args.some((a) => a === "-f" || a.startsWith("--force") || a.startsWith("+")));
  assert.deepEqual(forced.map((r) => r.args.join(" ")), [], "a push to the repo host was forced");
  assert.equal(git(cell(this).origin, "config", "receive.denyNonFastForwards"), "true");
});

Then("the branch head on the repo host is {string}", function (label: string) {
  hostHeadIsStill(this, label);
});

Then("the branch on the repo host is still at the other commit", function () {
  const c = cell(this);
  const m = mine(this);
  assert.equal(hostHead(c, m), sha(m, "other"), "the branch on the repo host isn't at the other commit");
});

Then("the branch on the repo host holds the other commit and self-review's commits", function () {
  const c = cell(this);
  const m = mine(this);
  assert.ok(onHost(c, m, sha(m, "other")), "the branch on the repo host doesn't hold the other commit");
  assert.ok(m.fixCommits.length, "self-review made no commit");
  const messages = hostMessages(c, m);
  for (const x of m.fixCommits) {
    const msg = git(c.dir, "log", "-1", "--format=%B", x).trim();
    assert.ok(messages.includes(msg), `the branch on the repo host doesn't hold self-review's commit ${short(x)}: ${JSON.stringify(msg)}`);
  }
});

// ---- Then: the shared push step ----

function assertPushCount(m: Mine, n: number): void {
  const got = pushEvents(m);
  assert.equal(got.length, n, `the shared push step reported ${got.length} pushes, not ${n}: ${JSON.stringify(events(m))}`);
  const runs = pushRuns(m);
  assert.equal(runs.length, n, `${runs.length} git pushes ran, not ${n}: ${JSON.stringify(runs.map((r) => r.args.join(" ")))}`);
}

Then("the shared push step pushed exactly once", function () {
  assertPushCount(mine(this), 1);
});

Then("the shared push step pushed exactly twice", function () {
  assertPushCount(mine(this), 2);
});

Then("the shared push step made no integration attempt", function () {
  const got = integrations(mine(this));
  assert.deepEqual(got, [], "the shared push step made an integration attempt");
});

Then("the shared push step made exactly one integration attempt", function () {
  const m = mine(this);
  const got = integrations(m);
  assert.equal(got.length, 1, `the shared push step made ${got.length} integration attempts: ${JSON.stringify(events(m))}`);
});

Then("the shared push step pushed nothing after that integration attempt", function () {
  const m = mine(this);
  const at = m.timeline.findIndex((x) => x.type === "event" && x.e.kind === "integrate");
  assert.ok(at >= 0, "the shared push step made no integration attempt");
  const after = m.timeline.slice(at + 1).filter((x) => (x.type === "event" && x.e.kind === "push") || (x.type === "git" && x.args[0] === "push"));
  assert.deepEqual(after, [], "the shared push step pushed after its integration attempt");
});

function rejectedAsNonFastForward(m: Mine, i: number, which: string): void {
  const e = pushEvents(m)[i];
  assert.ok(e, `the shared push step reported no ${which} push: ${JSON.stringify(events(m))}`);
  assert.equal(e.outcome, "non-fast-forward", `the ${which} push wasn't rejected as non-fast-forward: ${JSON.stringify(e)}`);
  const run = pushRuns(m)[i];
  assert.ok(run && !run.ok, `the ${which} git push didn't fail`);
  assert.match(run.stderr, /\[rejected\]|non-fast-forward|fetch first/, `the ${which} git push failed for another reason: ${run.stderr}`);
}

Then("the push is rejected as non-fast-forward", function () {
  rejectedAsNonFastForward(mine(this), 0, "first");
});

Then("the first push is rejected as non-fast-forward", function () {
  rejectedAsNonFastForward(mine(this), 0, "first");
});

Then("the second push is rejected as non-fast-forward", function () {
  rejectedAsNonFastForward(mine(this), 1, "second");
});

Then("the shared push step reports a push failure naming the branch {string}", function (name: string) {
  const m = mine(this);
  assert.ok(m.pushed, "the shared push step was never called");
  assert.ok(m.pushError instanceof PushFailure, `the shared push step didn't report a push failure: ${m.pushError instanceof Error ? `${m.pushError.name}: ${m.pushError.message}` : String(m.pushError)}`);
  assert.ok(m.pushError.message.includes(name), `the push failure doesn't name the branch ${name}: ${m.pushError.message}`);
});

Then("the push succeeds", function () {
  const c = cell(this);
  const m = mine(this);
  const last = pushEvents(m).at(-1);
  assert.ok(last, `the shared push step reported no push: ${JSON.stringify(events(m))}`);
  assert.equal(last.outcome, "pushed", `the shared push step's last push didn't land: ${JSON.stringify(last)}`);
  assert.ok(onHost(c, m, git(c.dir, "rev-parse", "HEAD")), "the branch on the repo host doesn't hold the local branch's head");
});

// ---- Then: the checkout ----

Then("the cell's checkout has no merge or rebase in progress", function () {
  const c = cell(this);
  const gitDir = git(c.dir, "rev-parse", "--absolute-git-dir");
  const left = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"].filter((f) => existsSync(join(gitDir, f)));
  assert.deepEqual(left, [], "the cell's checkout has a merge or rebase in progress");
  assert.equal(git(c.dir, "diff", "--name-only", "--diff-filter=U"), "", "the cell's checkout has paths in conflict");
});

Then("the cell's local branch is still at {string}", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  assert.equal(git(c.dir, "rev-parse", "--abbrev-ref", "HEAD"), m.branch, "the checkout isn't on the run's branch");
  assert.equal(short(git(c.dir, "rev-parse", "HEAD")), short(sha(m, label)), `the cell's local branch isn't at ${label}`);
});

// ---- Then: the retry ----

function reviewerCalls(c: CellCtx): number {
  return c.agentCalls.filter((a) => a.agent === "factory-self-reviewer").length;
}

/** The self-review reports of attempt 2, in the retry's claim. */
function attempt2(world: object): Report[] {
  const c = cell(world);
  assert.equal(mine(world).claim, 2, "self-review was never retried");
  const reports = selfReviewReports(c.calls).filter((r) => r.attempt === 2);
  assert.ok(reports.length, `the retry ran no self-review attempt 2: ${JSON.stringify(selfReviewReports(c.calls).map((r) => r.attempt))}`);
  return reports;
}

Then("the self-reviewer is not called in attempt 2", function () {
  attempt2(this);
  assert.equal(reviewerCalls(cell(this)), 0, "the self-reviewer was called in attempt 2");
});

Then("attempt 2 uses attempt 1's recorded review result", function () {
  const m = mine(this);
  const last = attempt2(this).at(-1)!;
  const used = last.passedReview;
  assert.ok(used, `attempt 2's report names no review result: ${JSON.stringify(last)}`);
  assert.equal(used.attempt, 1, `attempt 2 used attempt ${used.attempt}'s review, not attempt 1's`);
  assert.equal(used.sha, m.fixCommits[0], "attempt 2 used a review of another commit than the one attempt 1 approved");
});

Then("attempt 2 pushes commit {string} through the shared push step", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  attempt2(this);
  const at = sha(m, label);
  const pushed = pushEvents(m).filter((e) => e.sha === at && e.outcome === "pushed");
  assert.ok(pushed.length, `the shared push step didn't push ${label} in attempt 2: ${JSON.stringify(events(m))}`);
  assert.ok(onHost(c, m, at), `the branch on the repo host doesn't hold ${label}`);
});

Then("the run keeps the scenario note {string} for the PR body", function (note: string) {
  const passed = attempt2(this).filter((r) => r.status === "passed").at(-1);
  assert.ok(passed, `attempt 2 didn't pass: ${JSON.stringify(attempt2(this).map((r) => `${r.status}: ${r.message ?? ""}`))}`);
  assert.ok((passed.scenarioNotes ?? []).includes(note), `attempt 2's passed report doesn't keep the scenario note: ${JSON.stringify(passed.scenarioNotes)}`);
});

Then("the self-reviewer is called in attempt 2", function () {
  const c = cell(this);
  const reports = attempt2(this);
  assert.ok(reviewerCalls(c) > 0, "the self-reviewer wasn't called in attempt 2");
  // The review attempt 2 rests on is its own, at the commit it reviewed, not one carried from attempt 1.
  const last = reports.at(-1)!;
  assert.ok(last.passedReview, `attempt 2's report names no review result: ${JSON.stringify(last)}`);
  assert.equal(last.passedReview.attempt, 2, `attempt 2 rests on attempt ${last.passedReview.attempt}'s review, not its own`);
  assert.equal(last.passedReview.sha, git(c.dir, "rev-parse", "HEAD"), "attempt 2's review names another commit than the one it reviewed");
});

// ---- the push-path guard ----

const STAGE_FILES: Record<string, string> = {
  'running "git push" directly': [
    'import { execFile } from "node:child_process";',
    'import { promisify } from "node:util";',
    "",
    "const run = promisify(execFile);",
    "",
    "export async function ship(dir: string, branch: string): Promise<void> {",
    '  await run("git", ["push", "origin", `HEAD:refs/heads/${branch}`], { cwd: dir });',
    "}",
    "",
  ].join("\n"),
  "calling the git helper's push": [
    'import type { Git } from "./git.ts";',
    "",
    "export async function ship(git: Git): Promise<void> {",
    "  await git.push();",
    "}",
    "",
  ].join("\n"),
  "calling GitHub's API to update a branch ref": [
    "type Octokit = { request: (route: string, params: Record<string, unknown>) => Promise<unknown> };",
    "",
    "export async function ship(octokit: Octokit, branch: string, sha: string): Promise<void> {",
    '  await octokit.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { owner: "acme", repo: "app", ref: `heads/${branch}`, sha });',
    "}",
    "",
  ].join("\n"),
};

Given("the factory's source tree as this change leaves it", function () {
  mine(this).guardRoot = repo;
});

Given(/^the factory's source tree with a stage file that pushes by (.+), outside the shared push step$/, function (how: string) {
  const text = STAGE_FILES[how];
  assert.ok(text, `no stage file pushes by ${how}`);
  const root = mkdtempSync(join(tmpdir(), "pbi713-guard-"));
  cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
  writeFileSync(join(root, STAGE_FILE), text);
  mine(this).guardRoot = root;
});

When("the push-path guard test runs", LONG, function () {
  const m = mine(this);
  assert.ok(m.guardRoot);
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", join(repo, "src/cell/push-path.test.ts")],
    { cwd: repo, env: { ...process.env, PUSH_GUARD_ROOT: m.guardRoot }, encoding: "utf8", timeout: 100_000 });
  m.guard = { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  // "it passes" and "it fails" are shared steps (pbi-1168's and pbi-1083's) that read the world's `unitTest`.
  (this as { unitTest?: { code: number; stdout: string; stderr: string } }).unitTest =
    { code: m.guard.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
});

function guard(world: object): { code: number; out: string } {
  const g = mine(world).guard;
  assert.ok(g, "the push-path guard test never ran");
  return g;
}

Then("it found the shared push step as the only place in stage or cell code that pushes", function () {
  const g = guard(this);
  const files = [...g.out.matchAll(/# push site: (\S+?):\d+/g)].map((x) => x[1]!);
  assert.ok(files.length, `the push-path guard test found no place that pushes:\n${g.out}`);
  assert.deepEqual([...new Set(files)], [SHARED], `the push-path guard test found other places that push:\n${g.out}`);
});

Then("its failure names that stage file", function () {
  const g = guard(this);
  assert.ok(g.out.includes(STAGE_FILE), `the push-path guard test's failure doesn't name ${STAGE_FILE}:\n${g.out}`);
});
