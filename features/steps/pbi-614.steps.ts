// Step definitions for features/pbi-614-stage-never-rewrites-pushed-commits.feature. Each scenario runs PBI 18's
// engine harness, a real temporary git repo cloned from a bare origin, through PBI 152's scripted agent, PBI 142's
// open-pr run or a specify run of its own. "A run for item 482 that resumes at ..." is PBI 152's step (PBI 142's for
// open-pr). Right after it, these steps put the commits "Add order scenarios" and "Add failing order tests" on the
// run's branch and push them, so the branch on the origin, which stands in for GitHub, holds both. The origin then logs
// every push it takes, with the branch's commit before and after, and the cell API keeps a snapshot of the checkout and
// the origin each time a stage reports its attempt over, so a Then reads the state right after that stage's session.
import { AfterStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ensure, mine as pbi152 } from "./pbi-152.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const SCENARIOS_FILE = "notes/order-scenarios.md";
const TESTS_FILE = "features/steps/pbi-482-orders.steps.ts";
const RUN = { timeout: 60_000 };

/** The checkout and the origin when a stage reported an attempt over. */
type Snap = { status: string; head: string; headTree: string; tip: string | null; message: string; pushesBefore: number; pushesAfter: number };
type Push = { old: string; new: string; ref: string };

type Ctx = {
  prepared: boolean;
  pushLog: string;
  /** The commits on the branch on the origin before the run, by subject. */
  pushed: Map<string, string>;
  tipBefore: string;
  /** How many pushes the origin had logged when each stage's latest attempt started. */
  startedAt: Map<string, number>;
  /** Each stage's attempts' ends, in order. */
  snaps: Map<string, Snap[]>;
  /** What the agent left when its session ended: HEAD and the tree of the working tree, by role. */
  left: Map<string, { head: string; tree: string }>;
  /** The stage whose brief a scenario reads. */
  briefStage?: string;
};

function mine(world: object): Ctx {
  const w = world as { pbi614?: Ctx };
  w.pbi614 ??= { prepared: false, pushLog: "", pushed: new Map(), tipBefore: "", startedAt: new Map(), snaps: new Map(), left: new Map() };
  return w.pbi614;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const originTip = (c: CellCtx): string | null => {
  try {
    return git(c.root, "--git-dir", c.origin, "rev-parse", "--verify", "-q", `refs/heads/${BRANCH}`);
  } catch {
    return null;
  }
};
const subjectOf = (cwd: string, rev: string) => git(cwd, "log", "-1", "--format=%s", rev);
const treeOf = (cwd: string, rev: string) => git(cwd, "rev-parse", `${rev}^{tree}`);
const isAncestor = (cwd: string, a: string, b: string) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", a, b], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

function pushes(m: Ctx): Push[] {
  if (!m.pushLog || !existsSync(m.pushLog)) return [];
  return readFileSync(m.pushLog, "utf8").split("\n").filter(Boolean).map((l) => {
    const [old, nu, ref] = l.split(" ");
    return { old, new: nu, ref };
  });
}

/**
 * The tree of the working tree as it stands, untracked files included, without touching the checkout's index. It
 * starts from an empty index, so git hashes every file: a copy of the checkout's index would carry a newer mtime than
 * its entries, and a file rewritten at the same size within the same timestamp tick would read as unchanged.
 */
function workingTree(cwd: string): string {
  const tmp = join(dirname(cwd), `index-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmp };
  try {
    execFileSync("git", ["add", "-A"], { cwd, env, stdio: "ignore" });
    return execFileSync("git", ["write-tree"], { cwd, env, encoding: "utf8" }).trim();
  } finally {
    rmSync(tmp, { force: true });
  }
}

function commitAll(cwd: string, msg: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", msg);
}

/** The commit reachable from HEAD whose subject is `subject`. */
function commitNamed(cwd: string, subject: string): string {
  const line = git(cwd, "log", "--format=%H %s", "HEAD").split("\n").find((l) => l.slice(41) === subject);
  assert.ok(line, `HEAD's history holds no commit "${subject}"`);
  return line.slice(0, 40);
}

/**
 * Rebuilds HEAD's history from the parent of `first` on: the commits `first` to `last` become one commit with the
 * tree of `last` and the message `msg`, and every later commit is replayed with its own tree and message. The working
 * tree and the index stay as they were, as an interactive rebase that reworded or squashed would leave them.
 */
function rewrite(cwd: string, first: string, last: string, msg: string) {
  let base = git(cwd, "rev-parse", `${first}^`);
  base = git(cwd, "commit-tree", treeOf(cwd, last), "-p", base, "-m", msg);
  const after = git(cwd, "rev-list", "--reverse", `${last}..HEAD`).split("\n").filter(Boolean);
  for (const c of after) base = git(cwd, "commit-tree", treeOf(cwd, c), "-p", base, "-m", git(cwd, "log", "-1", "--format=%B", c));
  git(cwd, "reset", "-q", "--soft", base);
}

/**
 * Puts "Add order scenarios" and "Add failing order tests" on the run's branch and pushes them, then logs every later
 * push to the origin and snapshots each stage's ends. Runs once, right after the step that set the run up.
 */
function prepare(world: object) {
  const m = mine(world);
  if (m.prepared) return;
  m.prepared = true;
  const c = cell(world);
  mkdirSync(dirname(join(c.dir, SCENARIOS_FILE)), { recursive: true });
  writeFileSync(join(c.dir, SCENARIOS_FILE), "# Order scenarios\n\n- An order with no lines is refused.\n- An order with lines is accepted.\n");
  commitAll(c.dir, "Add order scenarios");
  mkdirSync(dirname(join(c.dir, TESTS_FILE)), { recursive: true });
  writeFileSync(join(c.dir, TESTS_FILE), 'import { Then } from "@cucumber/cucumber";\n// the order tests, failing\n');
  commitAll(c.dir, "Add failing order tests");
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  for (const s of ["Add order scenarios", "Add failing order tests"]) m.pushed.set(s, commitNamed(c.dir, s));
  m.tipBefore = git(c.dir, "rev-parse", "HEAD");
  c.startHead = m.tipBefore;

  // Every push from here on, with the branch's commit before and after. PBI 152's log, when it keeps one, goes on.
  m.pushLog = join(c.root, "pushes-614.log");
  writeFileSync(m.pushLog, "");
  const theirs = (world as { pbi152?: { pushLog: string } }).pbi152?.pushLog;
  const hook = join(c.origin, "hooks", "post-receive");
  writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do echo "$old $new $ref" >> "${m.pushLog}";${theirs ? ` echo "$ref $new" >> "${theirs}";` : ""} done\n`);
  chmodSync(hook, 0o755);

  c.apiExtra = {
    ...c.apiExtra,
    async stage(b: Record<string, any>) {
      c.calls.push({ route: "/stage", body: b, at: (c.now ?? (() => new Date()))().getTime() });
      if (b.status === "started") {
        c.stage = b.stageId;
        m.startedAt.set(b.stageId, pushes(m).length);
        return;
      }
      snap(c, m, b.stageId, b.status, b.message ?? "");
    },
  };
}

function snap(c: CellCtx, m: Ctx, stage: string, status: string, message: string) {
  const head = git(c.dir, "rev-parse", "HEAD");
  const list = m.snaps.get(stage) ?? [];
  list.push({ status, head, headTree: treeOf(c.dir, head), tip: originTip(c), message,
    pushesBefore: m.startedAt.get(stage) ?? 0, pushesAfter: pushes(m).length });
  m.snaps.set(stage, list);
}

AfterStep({ tags: "@pbi-614" }, function () {
  if ((this as { pbi18?: CellCtx }).pbi18) prepare(this);
});

/** Records what the agent in `role` left, after every other scripted action of its first call. */
function recordLeft(world: object, role: "green" | "fix") {
  const m = mine(world);
  ensure(world).m.actions.push({ role, n: 1, act: (cwd) => m.left.set(role, { head: git(cwd, "rev-parse", "HEAD"), tree: workingTree(cwd) }) });
}

/** Runs the cell, and snapshots a stage the run reached that never reported its attempt over, as when the cell failed. */
async function runIt(world: object) {
  const c = cell(world);
  const m = mine(world);
  await runTheCell(world);
  for (const stage of m.startedAt.keys()) if (!m.snaps.has(stage)) snap(c, m, stage, "unreported", "");
}

// ---- the run ----

Given(/^a run for item (\d+) that resumes at specify$/, function (_item: string) {
  setUp(this, "specify", false);
  prepare(this);
});

// ---- what the agents do ----

const act = (world: object, role: "green" | "fix", fn: (cwd: string) => void) => {
  prepare(world);
  ensure(world).m.actions.push({ role, n: 1, act: (cwd) => fn(cwd) });
};

Given("green's agent rewords the commit {string} to {string}", function (from: string, to: string) {
  act(this, "green", (cwd) => {
    const sha = commitNamed(cwd, from);
    rewrite(cwd, sha, sha, to);
  });
});

Given("green's agent squashes {string} and {string} into one commit", function (a: string, b: string) {
  act(this, "green", (cwd) => rewrite(cwd, commitNamed(cwd, a), commitNamed(cwd, b), `${a}, with ${b.toLowerCase()}`));
});

Given("green's agent commits {string}", function (msg: string) {
  act(this, "green", (cwd) => commitAll(cwd, msg));
});

Given("green's agent commits {string} and {string}", function (a: string, b: string) {
  act(this, "green", (cwd) => {
    commitAll(cwd, a);
    writeFileSync(join(cwd, "order-totals.txt"), "totals, tidied\n");
    commitAll(cwd, b);
  });
});

Given("green's agent commits {string} and then amends that commit", function (msg: string) {
  act(this, "green", (cwd) => {
    commitAll(cwd, msg);
    writeFileSync(join(cwd, "order-totals.txt"), "totals, amended in\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--amend", "--no-edit");
  });
});

Given("green's agent makes no other change", function () {
  // The harness's green agent writes app.txt. This one leaves the checkout as its rewording left it.
  act(this, "green", (cwd) => git(cwd, "checkout", "-q", "--", "app.txt"));
});

Given("green's agent makes no commit", function () {
  // The harness's green agent changes app.txt and commits nothing, so there's nothing more to script.
  prepare(this);
  ensure(this);
});

Given("the first fix pass amends the commit {string} with its fix", function (subject: string) {
  act(this, "fix", (cwd) => {
    assert.equal(subjectOf(cwd, "HEAD"), subject, `the fix pass found "${subjectOf(cwd, "HEAD")}" at HEAD, not "${subject}"`);
    writeFileSync(join(cwd, "app.txt"), "order-lines\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--amend", "--no-edit");
  });
});

// ---- the session ending ----

When(/^green's agent session ends$|^the green attempt ends$/, RUN, async function () {
  recordLeft(this, "green");
  await runIt(this);
});

When("the fix pass's agent session ends", RUN, async function () {
  recordLeft(this, "fix");
  await runIt(this);
});

When("the engine builds the {word} stage's brief", RUN, async function (stage: string) {
  prepare(this);
  mine(this).briefStage = stage;
  await runIt(this);
});

// ---- Thens ----

const STAGE_OF = { green: "green", fix: "self-review" } as const;

function snapOf(world: object, who: "green" | "fix"): Snap {
  const s = mine(world).snaps.get(STAGE_OF[who])?.at(0);
  assert.ok(s, `the ${STAGE_OF[who]} stage never ran`);
  return s;
}

const whoOf = (text: string): "green" | "fix" => (text.startsWith("green") ? "green" : "fix");

function tipIsAncestor(world: object, who: "green" | "fix") {
  const c = cell(world);
  const m = mine(world);
  const s = snapOf(world, who);
  const tip = s.tip ?? m.tipBefore;
  assert.ok(isAncestor(c.dir, tip, s.head),
    `the branch's tip on GitHub, ${tip.slice(0, 7)} "${subjectOf(c.dir, tip)}", isn't an ancestor of the cell's HEAD, ${s.head.slice(0, 7)} "${subjectOf(c.dir, s.head)}"`);
  // The commits GitHub held before the stage are all still in HEAD's history, unchanged.
  for (const [subject, sha] of m.pushed) assert.ok(isAncestor(c.dir, sha, s.head), `the pushed commit "${subject}" is no longer in the cell's history`);
}

Then("the branch's tip on GitHub is an ancestor of the cell's HEAD", function () {
  const m = mine(this);
  tipIsAncestor(this, m.snaps.has("self-review") && m.left.has("fix") ? "fix" : "green");
});

Then(/^the files at the cell's HEAD are exactly the files (green's agent|the fix pass's agent) left$/, function (who: string) {
  const w = whoOf(who);
  const left = mine(this).left.get(w);
  assert.ok(left, `${who} never ran`);
  const s = snapOf(this, w);
  const c = cell(this);
  const diff = git(c.dir, "diff", "--name-status", left.tree, s.headTree);
  assert.equal(diff, "", `the files at the cell's HEAD differ from what ${who} left:\n${diff}`);
});

Then("the files at the cell's HEAD are exactly the files on the branch on GitHub", function () {
  const c = cell(this);
  const s = snapOf(this, "green");
  const tip = s.tip ?? mine(this).tipBefore;
  const diff = git(c.dir, "diff", "--name-status", tip, s.headTree);
  assert.equal(diff, "", `the files at the cell's HEAD differ from the branch on GitHub:\n${diff}`);
});

function stagePushes(world: object, who: "green" | "fix"): Push[] {
  const m = mine(world);
  const s = snapOf(world, who);
  return pushes(m).slice(s.pushesBefore, s.pushesAfter).filter((p) => p.ref === `refs/heads/${BRANCH}`);
}

Then(/^(the green stage|the fix pass)'s push is a fast-forward$/, function (who: string) {
  const w = who === "the green stage" ? "green" : "fix";
  const c = cell(this);
  const s = snapOf(this, w);
  const got = stagePushes(this, w);
  assert.ok(got.length, `${who}'s push never reached the branch on GitHub, which is still at ${(s.tip ?? "nothing").slice(0, 7)} while the cell's HEAD is ${s.head.slice(0, 7)}`);
  for (const p of got) assert.ok(isAncestor(c.dir, p.old, p.new), `${who}'s push to the branch, ${p.old.slice(0, 7)} to ${p.new.slice(0, 7)}, isn't a fast-forward`);
  assert.equal(s.tip, s.head, `the branch on GitHub isn't at the cell's HEAD after ${who}'s push`);
});

Then("the green stage's push is not rejected", function () {
  const s = snapOf(this, "green");
  assert.equal(cell(this).error, null, `the cell failed: ${String(cell(this).error)}`);
  assert.equal(s.status, "passed", `green's attempt ended ${s.status}, with: ${s.message}`);
  assert.equal(s.tip, s.head, `the branch on GitHub, at ${(s.tip ?? "nothing").slice(0, 7)}, didn't take the cell's HEAD, ${s.head.slice(0, 7)}`);
});

Then("the green stage's work is on the branch on GitHub", function () {
  const c = cell(this);
  const s = snapOf(this, "green");
  const left = mine(this).left.get("green");
  assert.ok(left, "green's agent never ran");
  assert.ok(s.tip, "the branch is gone from GitHub");
  const diff = git(c.dir, "diff", "--name-status", left.tree, treeOf(c.dir, s.tip));
  assert.equal(diff, "", `the branch on GitHub doesn't hold what green's agent left:\n${diff}`);
  // The work lands as one new commit named for the stage (PBI 614), so it's the files that say it's there, and the
  // branch has moved past every commit pushed before the run.
  for (const [subject, sha] of mine(this).pushed) assert.notEqual(s.tip, sha, `the branch on GitHub is still at "${subject}"`);
});

// "the self-review stage passes" is PBI 152's step, which reads the same /stage reports.

Then(/^the cell's HEAD is green's agent's (last|amended) commit, unchanged$/, function (_which: string) {
  const left = mine(this).left.get("green");
  assert.ok(left, "green's agent never ran");
  const s = snapOf(this, "green");
  assert.equal(s.head, left.head, `the cell's HEAD is ${s.head.slice(0, 7)} "${subjectOf(cell(this).dir, s.head)}", not green's agent's ${left.head.slice(0, 7)}`);
});

Then("the branch holds no commit the engine made for this", function () {
  const c = cell(this);
  const left = mine(this).left.get("green");
  assert.ok(left, "green's agent never ran");
  const s = snapOf(this, "green");
  assert.ok(s.tip, "the branch is gone from GitHub");
  const extra = git(c.dir, "log", "--format=%h %s", `${left.head}..${s.tip}`);
  assert.equal(extra, "", `the branch holds commits green's agent didn't make:\n${extra}`);
});

Then("the attempt's message names no rewritten commit", function () {
  const s = snapOf(this, "green");
  assert.doesNotMatch(s.message, /\brewr(ite|ites|itten|ote)\b|\bput back on top\b/i, `green's message names a rewrite: ${s.message}`);
  for (const subject of mine(this).pushed.keys()) assert.ok(!s.message.includes(subject), `green's message names "${subject}": ${s.message}`);
});

Then("the cell's HEAD is the branch's tip on GitHub", function () {
  const s = snapOf(this, "green");
  assert.equal(s.head, s.tip, `the cell's HEAD is ${s.head.slice(0, 7)}, and the branch on GitHub is at ${(s.tip ?? "nothing").slice(0, 7)}`);
});

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/);

Then("the attempt's message names the commit {string} as rewritten", function (subject: string) {
  const s = snapOf(this, "green");
  const naming = sentences(s.message).filter((x) => x.includes(subject));
  assert.ok(naming.length, `green's message doesn't name "${subject}": ${s.message}`);
  assert.ok(naming.some((x) => /\brewr(ite|ites|itten|ote)\b|\breword(ed)?\b|\bsquash(ed)?\b|\bamend(ed)?\b/i.test(x)) || /\brewritten\b/i.test(s.message),
    `green's message names "${subject}" but not as rewritten: ${s.message}`);
});

Then("the attempt's message says the work was put back on top of the branch's tip on GitHub", function () {
  const s = snapOf(this, "green");
  assert.ok(sentences(s.message).some((x) => /\bon top of\b/i.test(x) && /\b(GitHub|origin|remote)\b/i.test(x) && /\btip\b|\bbranch\b/i.test(x)),
    `green's message doesn't say the work was put back on top of the branch's tip on GitHub: ${s.message}`);
});

/** A sentence that says commits already on the branch on GitHub are never rewritten. */
function saysNeverRewritten(prompt: string): boolean {
  return sentences(prompt).some((x) => /\b(never|don't|do not|must not|mustn't)\b/i.test(x)
    && /\brewr(ite|ites|itten|iting|ote)\b/i.test(x)
    && /\b(GitHub|origin|remote|pushed)\b/i.test(x));
}

Then("the brief says commits already on the branch on GitHub are never rewritten", function () {
  const c = cell(this);
  const stage = mine(this).briefStage;
  assert.ok(stage, "no stage's brief was built");
  const call = c.agentCalls.find((a) => a.stage === stage && a.mode === "cell" && !/^\{"index":\d+,"criterion":/m.test(a.prompt));
  assert.ok(call, `the ${stage} stage's agent was never briefed${c.error ? `; the cell failed: ${String(c.error)}` : ""}`);
  assert.ok(saysNeverRewritten(call.prompt), `the ${stage} stage's brief doesn't say commits already on the branch on GitHub are never rewritten`);
});

Then("the fix pass's brief says commits already on the branch on GitHub are never rewritten", function () {
  const fix = pbi152(this).seen.find((s) => s.role === "fix" && s.n === 1);
  assert.ok(fix, "the fix pass never ran");
  assert.ok(saysNeverRewritten(fix.prompt), "the fix pass's brief doesn't say commits already on the branch on GitHub are never rewritten");
});
