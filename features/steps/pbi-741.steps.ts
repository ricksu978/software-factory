// Step definitions for features/pbi-741-self-review-never-rewrites-pushed-commits.feature.
//
// Every scenario runs PBI 18's harness: the cell engine in a real temporary git checkout cloned from a bare origin,
// which is the repo host, against a recording cell API and a scripted agent. The run's branch starts at the lock commit,
// which holds the signed-off feature file.
//
// - "The repo's CLAUDE.md says ..." commits a CLAUDE.md at the checkout's root on the run's branch, and pushes it, before
//   any of the scenario's own commits. "Has a "Commits" section below several others" writes a CLAUDE.md with three
//   other sections first.
// - "The run's branch on the repo host has N commits ..." makes N commits on top of that, and pushes them. Those N are
//   "the branch's commits": its first commit is the first of them, its last the last. "Whose bodies say <text>" puts
//   <text> in each one's body. A quoted short hash such as "aaa1111" is a label for a real commit, and the steps keep the
//   map. A message names a label when it holds the first 7 characters of that commit's hash.
// - The self-reviewer is the default scripted reviewer, which judges every rubric line passed. In each round the
//   scenario has it hold a finding, it ends its answer with `OPEN: 1` after one finding line, and after those rounds it
//   answers APPROVED.
// - "The fix pass" is self-review's fix call, the call in the self-review stage with no named agent. The scenario's fix
//   runs real git in the checkout once the call is made: it adds a commit, rewords one, squashes two, drops the last,
//   or fetches the base and merges it. "The base has moved on by one commit" pushes one commit to the base on the repo
//   host just before the fix pass merges it, so the claim's own base merge as it starts has nothing to merge, and the
//   merge commit is the fix pass's.
// - "The cell runs self-review" is a claim from self-review, with Red and Green passed in earlier claims. A drain is set
//   once the stage passes, so the claim hands the run back at the boundary after it and opens no PR. "The cell runs Red"
//   and "Green" are claims from that stage, ended the same way once it passes. In each, the stage's agent changes a
//   file, so the stage commits.
// - "The stage pushes" is a `git push` the cell ran during self-review, through its git's command runner, that
//   succeeded. "Doesn't push" is no `git push` run during self-review at all.
// - "The attempt" is the self-review attempt. It fails when the cell reports it failed. Its message is that report's.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { sentences } from "./pbi-389.steps.ts";
import { pbi827TestRuns } from "./pbi-827-test-runs.steps.ts";
import { pbi713 } from "./pbi-713.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 120_000 };
const execAsync = promisify(execFile);

type Fix = "add" | "reword-head" | "reword-first" | "squash-first-two-then-add" | "drop-last" | "merge-base";
type GitRun = { stage: string; args: string[]; ok: boolean };

type Mine = {
  labels: Map<string, string>;
  /** The branch's commits the scenario made, oldest first, by hash. */
  commits: string[];
  /** The rounds in which the self-reviewer holds a finding. */
  findingRounds: number;
  fix: Fix | null;
  /** The label the fix pass leaves the local branch at. */
  fixLabel: string | null;
  /** The commits each fix pass made, in order. */
  fixCommits: string[];
  baseMoves: boolean;
  /** The branch head on the repo host as the claim started. */
  hostHeadAtStart: string | null;
  gitRuns: GitRun[];
  /** The stage the claim ran, for the @ac-4 briefs. */
  ran: string | null;
};

function mine(world: object): Mine {
  const w = world as { pbi741?: Mine };
  if (!w.pbi741) {
    w.pbi741 = { labels: new Map(), commits: [], findingRounds: 0, fix: null, fixLabel: null, fixCommits: [], baseMoves: false,
      hostHeadAtStart: null, gitRuns: [], ran: null };
  }
  return w.pbi741;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);

function sha(m: Mine, label: string): string {
  const s = m.labels.get(label);
  assert.ok(s, `no commit is labelled ${label}`);
  return s;
}

/** The branch head on the repo host now. */
function hostHead(c: CellCtx): string {
  return git(c.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

function commitClaudeMd(c: CellCtx, text: string): void {
  writeFileSync(join(c.dir, "CLAUDE.md"), text);
  git(c.dir, "add", "CLAUDE.md");
  git(c.dir, "commit", "-q", "-m", "Add CLAUDE.md");
  git(c.dir, "push", "-q", "origin", BRANCH);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
}

function branchCommits(world: object, n: number, body: string | null): void {
  const c = cell(world);
  const m = mine(world);
  for (let i = 1; i <= n; i++) {
    writeFileSync(join(c.dir, `part-${i}.txt`), `part ${i}\n`);
    git(c.dir, "add", "-A");
    git(c.dir, "commit", "-q", "-m", body === null ? `Add part ${i}` : `Add part ${i}\n\nThis is part of ${body}.`);
    m.commits.push(git(c.dir, "rev-parse", "HEAD"));
  }
  git(c.dir, "push", "-q", "origin", BRANCH);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
}

// ---- Given: the repo ----

Given("the repo's CLAUDE.md says {string}", function (rule: string) {
  commitClaudeMd(cell(this), `# acme/app\n\n${rule}\n`);
});

Given("the repo's CLAUDE.md says nothing about commit messages", function () {
  commitClaudeMd(cell(this), "# acme/app\n\nRun `npm test` before you push.\n");
});

Given("the repo's CLAUDE.md has a {string} section below several others that says {string}", function (heading: string, rule: string) {
  commitClaudeMd(cell(this), [
    "# acme/app", "",
    "## Layout", "", "The app lives in `src/`, its tests next to it.", "",
    "## Testing", "", "Run `npm test` before you push.", "",
    "## Style", "", "Prefer small functions with plain names.", "",
    `## ${heading}`, "", rule, "",
  ].join("\n"));
});

Given("the run's branch on the repo host has {int} commits whose bodies say {string}", function (n: number, body: string) {
  branchCommits(this, n, body);
});

Given("the run's branch on the repo host has {int} commits", function (n: number) {
  branchCommits(this, n, null);
});

Given("the run's branch on the repo host has {int} commits, the last at {string}", function (n: number, label: string) {
  branchCommits(this, n, null);
  const m = mine(this);
  m.labels.set(label, m.commits.at(-1)!);
});

Given("the base has moved on by one commit", function () {
  mine(this).baseMoves = true;
});

// ---- Given: the self-reviewer and the fix pass ----

Given(/^the self-reviewer answers APPROVED after one round with one finding( on the diff)?$/, function (_onDiff?: string) {
  mine(this).findingRounds = 1;
});

Given("the self-reviewer holds one finding in its first round", function () {
  mine(this).findingRounds = 1;
});

Given("the self-reviewer answers APPROVED after two rounds, each with one finding", function () {
  mine(this).findingRounds = 2;
});

Given(/^the fix pass adds one commit that fixes the finding$|^each fix pass adds one commit$/, function () {
  mine(this).fix = "add";
});

Given("the fix pass adds one commit on top of {string}", function (label: string) {
  const m = mine(this);
  assert.equal(sha(m, label), m.commits.at(-1), `${label} isn't the branch head`);
  m.fix = "add";
});

Given("the fix pass rewords the message of commit {string}, leaving the local branch at {string}", function (label: string, at: string) {
  const m = mine(this);
  assert.equal(sha(m, label), m.commits.at(-1), `${label} isn't the branch's last commit`);
  m.fix = "reword-head";
  m.fixLabel = at;
});

Given("the fix pass rewords the message of the branch's first commit, leaving the local branch at {string}", function (at: string) {
  const m = mine(this);
  m.fix = "reword-first";
  m.fixLabel = at;
});

Given("the fix pass squashes the branch's first two commits and then adds one commit, leaving the local branch at {string}", function (at: string) {
  const m = mine(this);
  m.fix = "squash-first-two-then-add";
  m.fixLabel = at;
});

Given("the fix pass drops the branch's last commit, leaving the local branch at its second commit {string}", function (at: string) {
  const m = mine(this);
  m.fix = "drop-last";
  m.fixLabel = at;
});

Given("the fix pass merges the base into the branch", function () {
  mine(this).fix = "merge-base";
});

// ---- the scripted agent ----

/** Rebuilds `commits` (oldest first) as new commits with the same trees on `parent`, each with its message or `msg`. */
function rebuild(dir: string, parent: string, commits: { sha: string; msg?: string }[]): string {
  let at = parent;
  for (const x of commits) {
    const msg = x.msg ?? git(dir, "log", "-1", "--format=%B", x.sha);
    at = git(dir, "commit-tree", `${x.sha}^{tree}`, "-p", at, "-m", msg);
  }
  git(dir, "reset", "-q", "--hard", at);
  return at;
}

function addCommit(dir: string, n: number): string {
  writeFileSync(join(dir, `fix-${n}.txt`), `fix ${n}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `Fix the finding, round ${n}`);
  return git(dir, "rev-parse", "HEAD");
}

function moveBase(c: CellCtx): void {
  const other = join(c.root, "base-mover");
  git(c.root, "clone", "-q", "-b", "main", c.origin, other);
  git(other, "config", "user.email", "base@example.com");
  git(other, "config", "user.name", "base");
  writeFileSync(join(other, "base.txt"), "moved on\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "The base moves on");
  git(other, "push", "-q", "origin", "main");
}

function runFix(world: object, dir: string): void {
  const c = cell(world);
  const m = mine(world);
  const [first, second, third] = m.commits;
  const n = m.fixCommits.length + 1;
  switch (m.fix) {
    case "add":
      m.fixCommits.push(addCommit(dir, n));
      break;
    case "reword-head":
      git(dir, "commit", "-q", "--amend", "-m", "Add part 3, reworded");
      break;
    case "reword-first": {
      rebuild(dir, `${first}^`, [{ sha: first!, msg: "Add part 1, reworded" }, { sha: second! }, { sha: third! }]);
      break;
    }
    case "squash-first-two-then-add": {
      rebuild(dir, `${first}^`, [{ sha: second!, msg: "Add parts 1 and 2" }, { sha: third! }]);
      m.fixCommits.push(addCommit(dir, n));
      break;
    }
    case "drop-last":
      git(dir, "reset", "-q", "--hard", "HEAD~1");
      break;
    case "merge-base":
      if (m.baseMoves) moveBase(c);
      git(dir, "fetch", "-q", "origin", "main");
      git(dir, "merge", "-q", "--no-edit", "-m", "Merge origin/main", "origin/main");
      m.fixCommits.push(git(dir, "rev-parse", "HEAD"));
      break;
    case null:
      writeFileSync(join(dir, "app.txt"), `fixed ${n}\n`);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", `Fix the finding, round ${n}`);
      m.fixCommits.push(git(dir, "rev-parse", "HEAD"));
      break;
  }
  if (m.fixLabel) m.labels.set(m.fixLabel, git(dir, "rev-parse", "HEAD"));
}

function script(world: object): void {
  const c = cell(world);
  const m = mine(world);
  let reviews = 0;
  c.agent = async (a: any, base: (a: any) => Promise<any>) => {
    if (a.agent === "factory-self-reviewer") {
      reviews++;
      const r = await base(a);
      if (reviews > m.findingRounds) return r;
      const verdicts = String(r.text).split("\n").filter((l) => l.startsWith("{")).join("\n");
      return { ...r, text: `${verdicts}\n- app.txt:1: the greeting reads "foo", and the item asks for "bar".\nOPEN: 1` };
    }
    const r = await base(a);
    if (a.mode !== "cell" || a.agent) return r;
    if (c.stage === "self-review") {
      runFix(world, a.cwd);
      return { ...r, text: "Fixed the finding." };
    }
    if (c.stage === "red") {
      mkdirSync(join(a.cwd, "steps"), { recursive: true });
      writeFileSync(join(a.cwd, "steps", "item.steps.txt"), "the step definitions\n");
    }
    return r;
  };
}

/** Records each git command the cell's git runs, with the stage it ran in, and runs it with the real git. */
function recordGit(world: object): void {
  const c = cell(world);
  const m = mine(world);
  c.gitDeps = {
    exec: async (args: string[], opts: { cwd: string; timeout?: number; signal?: AbortSignal }) => {
      const run: GitRun = { stage: c.stage, args, ok: false };
      m.gitRuns.push(run);
      const r = await execAsync("git", args, { cwd: opts.cwd, timeout: opts.timeout, signal: opts.signal, maxBuffer: 64 * 1024 * 1024 });
      run.ok = true;
      return r;
    },
  };
}

/** Sets a drain once `stageId` passes, so the claim hands the run back at the boundary after it. */
function drainAfter(world: object, stageId: string): void {
  const c = cell(world);
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {} });
      const drain = c.calls.some((x) => x.route === "/stage" && x.body.stageId === stageId && x.body.status === "passed");
      return { stop: false, ...(drain ? { restarting: true } : {}) };
    },
    async release() { c.calls.push({ route: "/release", body: {} }); },
  };
}

const STAGES: Record<string, { stageId: string; attempts: Record<string, number> }> = {
  "Red": { stageId: "red", attempts: {} },
  "Green": { stageId: "green", attempts: { red: 1 } },
  "self-review": { stageId: "self-review", attempts: { red: 1, green: 1 } },
};

async function claim(world: object, stage: string): Promise<void> {
  const c = cell(world);
  const m = mine(world);
  const s = STAGES[stage]!;
  c.nextStage = s.stageId;
  c.context = { ...c.context, stageAttempts: s.attempts };
  m.hostHeadAtStart = hostHead(c);
  script(world);
  recordGit(world);
  drainAfter(world, s.stageId);
  await runTheCell(world);
}

// ---- When ----

When("the cell runs self-review", LONG, async function () {
  // PBI 827's test-run feature shares the words, and runs the cell from self-review with its own agent.
  if (pbi827TestRuns.active(this)) return pbi827TestRuns.run(this, "self-review");
  // #713's feature shares the words too, and runs self-review against a repo host whose branch moves meanwhile.
  if (pbi713.active(this)) return pbi713.runSelfReview(this);
  mine(this).ran = "self-review";
  await claim(this, "self-review");
});

When(/^the cell runs (Red|Green|self-review's fix pass) and it commits$/, LONG, async function (stage: string) {
  const m = mine(this);
  m.ran = stage;
  if (stage === "self-review's fix pass") {
    m.findingRounds = 1;
    await claim(this, "self-review");
  } else {
    await claim(this, stage);
  }
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const stageId = stage === "self-review's fix pass" ? "self-review" : STAGES[stage]!.stageId;
  const passed = c.calls.some((x) => x.route === "/stage" && x.body.stageId === stageId && x.body.status === "passed");
  assert.ok(passed, `${stage} didn't pass`);
  assert.notEqual(hostHead(c), m.hostHeadAtStart, `${stage} pushed no commit`);
});

// ---- Then: the self-reviewer's brief ----

function reviewBriefs(c: CellCtx): string[] {
  const briefs = c.agentCalls.filter((a) => a.agent === "factory-self-reviewer").map((a) => a.prompt);
  assert.ok(briefs.length, "the self-reviewer was never asked");
  return briefs;
}

const saysPushedMessagesArentFindings = (s: string) =>
  /\bpushed\b/i.test(s) && /\bcommits?\b/i.test(s) && /\bmessages?\b/i.test(s) && /\bfindings?\b/i.test(s)
  && /\b(not|aren't|isn't|never|no)\b/i.test(s);

Then("the self-reviewer's brief says the messages of commits already pushed aren't findings", function () {
  for (const b of reviewBriefs(cell(this))) {
    assert.ok(sentences(b).some(saysPushedMessagesArentFindings), `the self-reviewer's brief doesn't say pushed commits' messages aren't findings:\n${b}`);
  }
});

Then("the self-reviewer's brief names the branch head on the repo host as the last pushed commit", function () {
  const m = mine(this);
  assert.ok(m.hostHeadAtStart);
  const at = short(m.hostHeadAtStart);
  for (const b of reviewBriefs(cell(this))) {
    assert.ok(sentences(b).some((s) => s.includes(at) && /\bpushed\b/i.test(s)), `the self-reviewer's brief doesn't name ${at}, the branch head on the repo host, as the last pushed commit:\n${b}`);
  }
});

// ---- Then: the push ----

function pushes(m: Mine): GitRun[] {
  return m.gitRuns.filter((r) => r.stage === "self-review" && r.args[0] === "push");
}

Then("the stage pushes", function () {
  const p = pushes(mine(this));
  assert.ok(p.some((r) => r.ok), `self-review pushed nothing: ${JSON.stringify(p)}\nthe cell's error: ${String(cell(this).error)}`);
});

Then("the stage doesn't push", function () {
  const p = pushes(mine(this));
  assert.deepEqual(p.map((r) => r.args.join(" ")), [], "self-review ran a push");
});

Then("the branch on the repo host still holds the {int} earlier commits unchanged, their bodies still saying {string}", function (n: number, body: string) {
  const c = cell(this);
  const m = mine(this);
  assert.equal(m.commits.length, n);
  const head = hostHead(c);
  const onHost = git(c.origin, "rev-list", head).split("\n");
  for (const x of m.commits) {
    assert.ok(onHost.includes(x), `the branch on the repo host no longer holds ${short(x)}`);
    const msg = git(c.origin, "log", "-1", "--format=%B", x);
    assert.ok(msg.includes(body), `${short(x)}'s message no longer says ${body}: ${msg}`);
  }
});

Then("the branch head on the repo host is the fix pass's commit", function () {
  const m = mine(this);
  assert.equal(m.fixCommits.length, 1, `the fix pass made ${m.fixCommits.length} commits`);
  assert.equal(hostHead(cell(this)), m.fixCommits[0], "the branch head on the repo host isn't the fix pass's commit");
});

Then("the branch head on the repo host is still {string}", function (label: string) {
  if (pbi713.active(this)) return pbi713.hostHeadIsStill(this, label);
  assert.equal(short(hostHead(cell(this))), short(sha(mine(this), label)), `the branch head on the repo host isn't ${label}`);
});

Then("the branch on the repo host holds both fix passes' commits on top of {string}", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  assert.equal(m.fixCommits.length, 2, `the fix passes made ${m.fixCommits.length} commits`);
  const above = git(c.origin, "rev-list", "--reverse", `${sha(m, label)}..${hostHead(c)}`).split("\n").filter(Boolean);
  assert.deepEqual(above, m.fixCommits, `the branch on the repo host above ${label} isn't the two fix commits`);
});

Then("the branch head on the repo host is the merge commit, whose parents include {string}", function (label: string) {
  const c = cell(this);
  const m = mine(this);
  const head = hostHead(c);
  assert.deepEqual([head], m.fixCommits, "the branch head on the repo host isn't the fix pass's merge commit");
  const parents = git(c.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1);
  assert.ok(parents.length >= 2, `${short(head)} isn't a merge commit`);
  assert.ok(parents.includes(sha(m, label)), `the merge commit's parents don't include ${label}`);
});

// ---- Then: the attempt ----

function failedAttempt(c: CellCtx): Record<string, any> {
  const f = c.calls.find((x) => x.route === "/stage" && x.body.stageId === "self-review" && x.body.status === "failed");
  assert.ok(f, `the self-review attempt didn't fail: ${JSON.stringify(c.calls.filter((x) => x.route === "/stage").map((x) => x.body.status))}`);
  return f.body;
}

const rewritten = (msg: string) => /\bhistory\b/i.test(msg) && /\brewr(i|o)tten\b/i.test(msg);

Then("the attempt fails", function () {
  failedAttempt(cell(this));
});

Then("the attempt's message names the local HEAD {string}", function (label: string) {
  const msg = String(failedAttempt(cell(this)).message ?? "");
  const at = short(sha(mine(this), label));
  assert.ok(msg.includes(at), `the attempt's message doesn't name the local HEAD ${label} (${at}): ${msg}`);
});

Then("the attempt's message names the branch head {string}", function (label: string) {
  const msg = String(failedAttempt(cell(this)).message ?? "");
  const at = short(sha(mine(this), label));
  assert.ok(msg.includes(at), `the attempt's message doesn't name the branch head ${label} (${at}): ${msg}`);
});

Then("the attempt's message says the branch's history was rewritten", function () {
  const msg = String(failedAttempt(cell(this)).message ?? "");
  assert.ok(rewritten(msg), `the attempt's message doesn't say the branch's history was rewritten: ${msg}`);
});

Then("the attempt fails with a message that names {string}, {string} and that the branch's history was rewritten", function (local: string, host: string) {
  const m = mine(this);
  const msg = String(failedAttempt(cell(this)).message ?? "");
  for (const label of [local, host]) {
    const at = short(sha(m, label));
    assert.ok(msg.includes(at), `the attempt's message doesn't name ${label} (${at}): ${msg}`);
  }
  assert.ok(rewritten(msg), `the attempt's message doesn't say the branch's history was rewritten: ${msg}`);
});

Then("the attempt doesn't fail", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const failed = c.calls.filter((x) => x.route === "/stage" && x.body.status === "failed");
  assert.deepEqual(failed.map((x) => `${x.body.stageId}: ${x.body.message}`), [], "an attempt failed");
});

// ---- Then: the briefs of the stages that commit ----

/** The brief the stage's own agent got: its first call in the stage, with no named agent. */
function stageBrief(c: CellCtx, stage: string): string {
  const stageId = stage === "self-review's fix pass" ? "self-review" : STAGES[stage]!.stageId;
  const call = c.agentCalls.find((a) => a.stage === stageId && a.mode === "cell" && !a.agent);
  assert.ok(call, `the ${stage} agent was never asked`);
  return call.prompt;
}

Then(/^the brief the (Red|Green|self-review's fix pass) agent got names the repo's rule to write "([^"]+)", never "([^"]+)", in commit messages$/, function (stage: string, write: string, never: string) {
  const b = stageBrief(cell(this), stage);
  assert.ok(sentences(b).some((s) => s.includes(write) && s.includes(never) && /\bcommit messages?\b/i.test(s)),
    `the ${stage} brief doesn't name the repo's rule to write ${write}, never ${never}, in commit messages:\n${b}`);
});

Then("the brief the Green agent got names the repo's rule to reference issues as {string} in commit messages", function (as: string) {
  const b = stageBrief(cell(this), "Green");
  assert.ok(sentences(b).some((s) => s.includes(as) && /\breference issues\b/i.test(s) && /\bcommit messages?\b/i.test(s)),
    `the Green brief doesn't name the repo's rule to reference issues as ${as} in commit messages:\n${b}`);
});

/** #638: the self-reviewer holds a finding in each of its first `n` rounds, and answers APPROVED after them. */
export function selfReviewerFindingRounds(world: object, n: number): void {
  mine(world).findingRounds = n;
}
