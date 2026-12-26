// Step definitions for features/pbi-840-merge-changing-locked-file-asks-feature-change.feature.
//
// The cell scenarios run PBI 18's engine harness through PBI 152's steps: item 482's feature files locked at a fresh
// lock commit on factory/pbi-482-r1, every push the origin receives logged, and the agent scripted call by call. On top
// of that, these steps build the conflict the background describes, as PBI 331's do:
// - At the lock commit "features/pbi-482-orders.feature" holds the step "Given a customer with a basket", in its first
//   scenario (and the refunds file, when the scenario locks both, holds it too).
// - After the lock, the branch adds its own "src/app.ts" and is pushed. When the cell runs, "main" gains a commit of
//   its own "src/app.ts", the commit the claim fetches, so the claim's merge conflicts there and runs the `merge`
//   agent. "Conflicts nowhere" puts that commit's change in "docs/notes.md" instead.
// - The merge agent is the scripted agent while the engine reports the `merge` stage started. It does what the Givens
//   queue, in their order: it resolves "src/app.ts", edits or deletes feature files, and commits the merge. Every
//   other stage gets PBI 152's scripted agent, over PBI 18's default one.
// - A claim at green or address has PR 57 open, so the claim merges the base (PBI 754). At address the repo host
//   reports whether PR 57 conflicts with its base, unknown until "GitHub reports ..." says so (PBI 809). A claim at
//   open-pr has no PR yet, and merges the base before the PR opens.
//
// The contract these steps read, which the code meets:
// - The merge's request is the cell's `feature_change_requested` transition, as a stage's is (PBI 364): its body's
//   `featureChange` lists each locked file the merge's commit changed, with its `path`, its text at the lock commit as
//   `before`, the merge commit's text as `after` (empty for a file it deleted), and a `reason` that says the merge of
//   the base, named, changed it.
// - The merge attempt ends with a message that names each such file and says the merge asks to change it.
//
// The owner's decision runs on PBI 365's steps and PBI 4's shared test database. Once the cell has run, item 482 is
// stored as the cell API would leave it: InProgress at the stage the claim was at, its run's lock the sign-off commit,
// with the request the cell sent, if it sent one, stored through requestFeatureChange. PBI 365's comment, its
// "no longer in FeatureChangeRequest", its lock and its next claim then read that item.
import { After, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FeatureChangeFile } from "../../src/core/feature-change.ts";
import { withTx } from "../../src/store/db.ts";
import { requestFeatureChange } from "../../src/store/feature-change.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { at, ensure, featureText, lockText, mine as pbi152, pushedHead, ranClean } from "./pbi-152.steps.ts";
import { begin, built, comment, end } from "./pbi-365.steps.ts";
import { need } from "./pbi-8.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const BASE = "main";
const PR = 57;
const REPO = "acme/app";
const ORDERS = "features/pbi-482-orders.feature";
const OLD_STEP = "Given a customer with a basket";
const NEW_STEP = "Given a signed-in customer with a basket";
const RESOLVED = "export const side = 'branch and base';\n";
const OTHER = "features/pbi-17-scheduler.feature";
const EVENT = "feature_change_requested";

type Ctx = {
  stage: string;
  /** Where main's commit changes things: "src/app.ts", so it conflicts, or "docs/notes.md", so it doesn't. */
  conflict: boolean;
  /** What PR 57's state says of its merging with the base. */
  mergeable: boolean | null;
  /** The commit of main the claim fetches, once main has it. */
  baseSha: string | null;
  prepared: boolean;
  /** What the merge agent does, in order. */
  acts: ((cwd: string) => void)[];
  /** The merge agent's commit, once it made it. */
  mergeSha: string | null;
};

export const pbi840 = {
  active: (world: object): boolean => (world as { pbi840?: Ctx }).pbi840 !== undefined,
  changes(world: object, from: string, to: string, path: string): void {
    mine(world).acts.push((cwd) => {
      const file = join(cwd, path);
      const now = readFileSync(file, "utf8");
      assert.ok(now.includes(from), `${path} doesn't hold "${from}" when the merge agent edits it`);
      writeFileSync(file, now.replace(from, to));
    });
  },
  conflicting(world: object, n: number): void {
    assert.equal(n, PR);
    mine(world).mergeable = false;
  },
  async runClaim(world: object): Promise<void> {
    prepare(world);
    // PBI 365's "{string} comments {string} on item {int}" comments through `commentOn` when the world has one: on the
    // item as `store` leaves it after this claim.
    (world as { commentOn?: (login: string, body: string, n: number) => Promise<void> }).commentOn = async (login, body) => {
      await store(world);
      await comment(world, login, body);
    };
    await runTheCell(world);
  },
  attemptPassed(world: object, stage: string): void {
    const c = cell(world);
    ranClean(c);
    const ends = stageEnds(c, stage).map((x) => x.status);
    assert.ok(ends.length > 0, `no "${stage}" attempt ended`);
    assert.equal(ends.at(-1), "passed", `the "${stage}" attempt ended ${ends.at(-1)}`);
  },
  goesOnToGreen(world: object): void {
    const c = cell(world);
    ranClean(c);
    const starts = c.calls.filter((x) => x.route === "/stage" && x.body.status === "started").map((x) => x.body.stageId as string);
    const merge = starts.indexOf("merge");
    assert.ok(merge >= 0, `no merge attempt ran; the stages were ${JSON.stringify(starts)}`);
    assert.ok(starts.indexOf("green", merge) > merge, `the green stage didn't start after the merge; the stages were ${JSON.stringify(starts)}`);
  },
};

function mine(world: object): Ctx {
  const x = (world as { pbi840?: Ctx }).pbi840;
  assert.ok(x, "no item 482 claim was set up");
  return x;
}

function cell(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const isAncestor = (cwd: string, a: string, b: string) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", a, b], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** PBI 152's feature text with the step the base renamed at the top of the first scenario. */
function lockedText(path: string): string {
  return featureText(path).replace(/^( {4})When /m, `$1${OLD_STEP}\n$1When `);
}

/** Changes a locked file the way the merge agent does when the scenario doesn't say how. */
function editFeature(cwd: string, path: string): void {
  const file = join(cwd, path);
  const now = readFileSync(file, "utf8");
  writeFileSync(file, now.includes(OLD_STEP) ? now.replace(OLD_STEP, NEW_STEP) : now.replace(/^( {4})Then .*$/m, "$1Then it is held for review"));
}

/** A claim of item 482 at `stage`, its feature files locked, its branch ahead of the lock with its own src/app.ts. */
function claim(world: object, stage: string): Ctx {
  const c = setUp(world, stage, true);
  const m = pbi152(world);
  m.texts = new Map(m.lockedFiles.map((p) => [p, lockedText(p)]));
  const x: Ctx = { stage, conflict: true, mergeable: null, baseSha: null, prepared: false, acts: [], mergeSha: null };
  (world as { pbi840?: Ctx }).pbi840 = x;
  if (stage !== "open-pr") c.prNumber = PR;
  if (stage === "address") c.trusted.push({ author: "owner", body: "Rename foo to something that says what it holds." });
  c.repoHost = {
    async openOrUpdatePr(p: { body: string }) { c.prBodies.push(p.body); return { number: PR, url: `https://github.com/${REPO}/pull/${PR}` }; },
    async requestReviewers() { return []; },
    async openReviewComments() { return []; },
    async prState() { return { open: true, merged: false, mergeSha: null, mergeable: x.mergeable, lastChangesRequestedAt: null }; },
    async replyToThread() {},
    async commentOnPr() {},
  };
  ensure(world);
  // The branch's own work since sign-off, pushed before the claim.
  write(c.dir, "src/app.ts", "export const side = 'branch';\n");
  git(c.dir, "add", "-A");
  git(c.dir, "commit", "-q", "-m", "the branch's work");
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
  // The merge agent, while the engine reports the merge stage, over PBI 152's agent.
  const inner = c.agent!;
  c.agent = async (a, base) => {
    if (c.stage === "merge") {
      for (const act of x.acts) act(a.cwd);
    }
    return inner(a, base);
  };
  return x;
}

/** main's commit, the one the claim fetches, landed on the origin before the cell runs. */
function prepare(world: object): void {
  const x = mine(world);
  if (x.prepared) return;
  x.prepared = true;
  const c = cell(world);
  const pusher = join(c.root, "pusher");
  git(c.root, "clone", "-q", "-b", BASE, c.origin, pusher);
  git(pusher, "config", "user.email", "someone@example.com");
  git(pusher, "config", "user.name", "someone");
  if (x.conflict) write(pusher, "src/app.ts", "export const side = 'base';\n");
  else write(pusher, "docs/notes.md", "Notes.\n");
  git(pusher, "add", "-A");
  git(pusher, "commit", "-q", "-m", "the base moves on");
  git(pusher, "push", "-q", "origin", BASE);
  x.baseSha = git(pusher, "rev-parse", "HEAD");
}

function transitions(c: CellCtx): Record<string, any>[] {
  return c.calls.filter((y) => y.route === "/transition").map((y) => y.body);
}

function stageEnds(c: CellCtx, stage: string): Record<string, any>[] {
  return c.calls.filter((y) => y.route === "/stage" && y.body.stageId === stage && y.body.status !== "started").map((y) => y.body);
}

function requestFiles(world: object): FeatureChangeFile[] {
  const c = cell(world);
  ranClean(c);
  const t = transitions(c).find((b) => b.event === EVENT);
  assert.ok(t, `the cell sent no feature change request; its transitions: ${transitions(c).map((b) => b.event).join(", ") || "none"}`);
  assert.ok(Array.isArray(t.featureChange) && t.featureChange.length > 0, `the request names no file: ${JSON.stringify(t)}`);
  return t.featureChange;
}

function requestFile(world: object, path: string): FeatureChangeFile {
  const files = requestFiles(world);
  const f = files.find((y) => y.path === path);
  assert.ok(f, `the request doesn't name ${path}; it names ${files.map((y) => y.path).join(", ")}`);
  return f;
}

const holds = (text: string | null, step: string) => (text ?? "").split("\n").some((l) => l.trim() === step);

function showPushed(c: CellCtx, path: string): string | null {
  try {
    return execFileSync("git", ["--git-dir", c.origin, "show", `${BRANCH}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

// ---- the claim ----

Given("an item {int} claim at the green stage", function (_item: number) {
  claim(this, "green");
});

Given("an item {int} claim at the open-pr stage", function (_item: number) {
  claim(this, "open-pr");
});

Given("an item {int} claim at the address stage with PR {int} open", function (_item: number, n: number) {
  assert.equal(n, PR);
  claim(this, "address");
});

Given("merging {string} into the branch conflicts nowhere", function (base: string) {
  assert.equal(base, BASE);
  mine(this).conflict = false;
});

// ---- the merge agent ----

Given("the merge agent resolves the conflict in {string}", function (path: string) {
  assert.equal(path, "src/app.ts");
  mine(this).acts.push((cwd) => write(cwd, path, RESOLVED));
});

Given("the merge agent edits both {string} and {string}", function (a: string, b: string) {
  mine(this).acts.push((cwd) => { editFeature(cwd, a); editFeature(cwd, b); });
});

Given("the merge agent edits only {string}", function (path: string) {
  mine(this).acts.push((cwd) => editFeature(cwd, path));
});

Given("the merge agent deletes {string}", function (path: string) {
  mine(this).acts.push((cwd) => rmSync(join(cwd, path)));
});

Given("the merge agent changes no feature file", function () {
  // The merge agent's queued acts touch only src/app.ts.
  mine(this);
});

Given("the merge agent edits {string}, which item {int} didn't lock", function (path: string, _item: number) {
  assert.equal(path, OTHER);
  assert.ok(!cell(this).lockedFiles.includes(path), `${path} is locked`);
  mine(this).acts.push((cwd) => {
    const file = join(cwd, path);
    const now = existsSync(file) ? readFileSync(file, "utf8") : "@pbi-17\nFeature: Scheduler\n";
    write(cwd, path, `${now}\n  # The base renamed a step this file uses.\n`);
  });
});

Given("the merge agent commits the merge", function () {
  const x = mine(this);
  x.acts.push((cwd) => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--no-edit");
    x.mergeSha = git(cwd, "rev-parse", "HEAD");
  });
});

// ---- what the claim did ----

Then("item {int} is not blocked", function (_item: number) {
  const c = cell(this);
  ranClean(c);
  const blocked = transitions(c).filter((t) => t.event === "blocked");
  assert.deepEqual(blocked.map((t) => t.question?.body), [], "the item was blocked");
});

Then("the request names {string}", function (path: string) {
  requestFile(this, path);
});

Then("the request doesn't name {string}", function (path: string) {
  const files = requestFiles(this);
  assert.ok(!files.some((f) => f.path === path), `the request names ${path}`);
});

Then("the request's text before for {string} is the file as it was at the lock commit", function (path: string) {
  const f = requestFile(this, path);
  assert.equal(f.before, lockText(cell(this), path), `the request's before for ${path} isn't its text at the lock commit`);
});

Then("the request's text after for {string} is the file as the merge's commit has it", function (path: string) {
  const f = requestFile(this, path);
  const x = mine(this);
  assert.ok(x.mergeSha, "the merge agent made no commit");
  const merged = at(cell(this).dir, x.mergeSha, path);
  assert.notEqual(merged, null, `the merge's commit holds no ${path}`);
  assert.equal(f.after, merged, `the request's after for ${path} isn't the merge commit's text`);
});

Then("the request's text after for {string} holds the step {string}", function (path: string, step: string) {
  const f = requestFile(this, path);
  assert.ok(holds(f.after, step), `the request's after for ${path} doesn't hold "${step}":\n${f.after}`);
});

Then("the request's reason for {string} says the merge of {string} changed it", function (path: string, base: string) {
  const f = requestFile(this, path);
  assert.match(f.reason, /\bmerg(e|ed|ing)\b/i, `the reason for ${path} doesn't say a merge changed it: ${f.reason}`);
  assert.ok(f.reason.includes(base), `the reason for ${path} doesn't name ${base}: ${f.reason}`);
});

Then("the {string} attempt's message says the merge asks to change {string}", function (stage: string, path: string) {
  const c = cell(this);
  ranClean(c);
  const last = stageEnds(c, stage).at(-1);
  assert.ok(last, `no "${stage}" attempt ended`);
  const message = String(last.message ?? "");
  assert.ok(message.includes(path), `the "${stage}" attempt's message doesn't name ${path}: ${message}`);
  assert.match(message, /\b(asks?|asking|requests?|requesting)\b/i, `the "${stage}" attempt's message doesn't say it asks for the change: ${message}`);
  assert.match(message, /\bchang(e|es|ing)\b/i, `the "${stage}" attempt's message doesn't say it asks to change ${path}: ${message}`);
});

Then("the merge agent's resolution of {string} is on the pushed branch", function (path: string) {
  const c = cell(this);
  ranClean(c);
  assert.equal(at(c.dir, pushedHead(c), path), RESOLVED, `${path} as pushed isn't the merge agent's resolution`);
});

Then("the pushed branch holds the commit of {string} the claim fetched", function (base: string) {
  assert.equal(base, BASE);
  const c = cell(this);
  ranClean(c);
  const x = mine(this);
  assert.ok(x.baseSha, "main never gained the commit the claim fetches");
  assert.ok(isAncestor(c.dir, x.baseSha, pushedHead(c)), `the pushed branch doesn't hold ${BASE}'s ${x.baseSha.slice(0, 7)}`);
});

Then("no agent runs for the open-pr stage", function () {
  const c = cell(this);
  ranClean(c);
  const calls = c.agentCalls.filter((a) => a.stage === "open-pr");
  assert.equal(calls.length, 0, `${calls.length} agent calls ran for the open-pr stage`);
});

Then("no {string} attempt is recorded", function (stage: string) {
  const c = cell(this);
  ranClean(c);
  const any = c.calls.filter((y) => y.route === "/stage" && y.body.stageId === stage);
  assert.equal(any.length, 0, `a "${stage}" attempt was recorded`);
});

// ---- the owner's decision ----

/**
 * Stores item 482 as the cell API leaves it after the claim: InProgress, at the stage the claim was at, its run locked
 * at the sign-off commit, then moved to FeatureChangeRequest with the cell's request when the cell sent one.
 */
async function store(world: object): Promise<void> {
  const c = cell(world);
  const x = mine(world);
  const sent = transitions(c).find((b) => b.event === EVENT)?.featureChange as FeatureChangeFile[] | undefined;
  await begin(world);
  const y = (world as { pbi365: Record<string, any> }).pbi365;
  y.stage = x.stage;
  y.built = true;
  y.signOff = c.lockSha;
  y.askedHead = pushedHead(c);
  y.files = sent ?? [];
  const pool = need().pool;
  await y.board.seed({ externalId: "482", title: "Orders", repo: REPO });
  y.sourceId = (await pool.query("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id")).rows[0].id;
  const repoId = (await pool.query(`insert into repo (host_adapter, url) values ('github', 'https://github.com/${REPO}') returning id`)).rows[0].id;
  y.itemId = (await pool.query(
    `insert into item (source_id, external_id, title, state, lease_generation) values ($1, '482', 'Orders', 'InProgress', 1) returning id`,
    [y.sourceId])).rows[0].id;
  const pr = c.prNumber;
  y.runId = (await pool.query(
    `insert into run (item_id, repo_id, run_number, sop_version, config_sha, branch, next_stage, scenarios_sha, features_lock_sha, locked_files,
       signed_off_by, signed_off_at, pr_number, pr_url)
     values ($1, $2, 1, '0.1.0', 'c0ffee', $3, $4, $5, $5, $6, (select id from "user" where github_login = 'pia'), now(), $7, $8) returning id`,
    [y.itemId, repoId, BRANCH, x.stage, c.lockSha, c.lockedFiles, pr, pr ? `https://github.com/${REPO}/pull/${pr}` : null])).rows[0].id;
  await pool.query(
    `insert into stage_run (run_id, stage_id, attempt, model, status, ended_at, message) values ($1, 'merge', 1, 'claude-opus-5-5', 'failed', now(), $2)`,
    [y.runId, `The merge of ${BASE} asks to change a locked feature file.`]);
  if (sent?.length) await withTx(pool, (t) => requestFeatureChange(t, y.runId, sent));
}

Given("item {int} waits in FeatureChangeRequest on the merge's request to change {string}", { timeout: 60_000 }, async function (_item: number, path: string) {
  await begin(this);
  const y = (this as unknown as { pbi365: Record<string, any> }).pbi365;
  y.stage = "green";
  pbi152(this).texts = new Map([[path, lockedText(path)]]);
  // The rest of the merge is on the branch, the feature file as it was at sign-off.
  y.beforeAsk.push((dir: string) => {
    write(dir, "src/app.ts", RESOLVED);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `merge ${BASE}`);
  });
  await built(this);
  const pool = need().pool;
  const before = lockedText(path);
  const files: FeatureChangeFile[] = [{ path, merge: true, reason: `The merge of ${BASE} changed it to fit the base.`, before, after: before.replace(OLD_STEP, NEW_STEP) }];
  await pool.query("update run set feature_change = $2 where id = $1", [y.runId, JSON.stringify(files)]);
  await pool.query("update stage_run set stage_id = 'merge', message = $2 where run_id = $1", [y.runId, `The merge of ${BASE} asks to change ${path}.`]);
});

Then("{string} at the head of the item's branch holds the step {string}", function (path: string, step: string) {
  const text = showPushed(cell(this), path);
  assert.ok(holds(text, step), `${path} at the head of the item's branch doesn't hold "${step}":\n${text}`);
});

Then("{string} at the head of the item's branch matches the lock commit", function (path: string) {
  const c = cell(this);
  assert.equal(showPushed(c, path), lockText(c, path), `${path} at the head of the item's branch differs from the lock commit`);
});

After({ tags: "@pbi-840" }, async function () {
  await end(this);
});
