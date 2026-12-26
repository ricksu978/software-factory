// Step definitions for features/pbi-808-comment-during-address-ci-wait-is-addressed.feature.
//
// The cell scenarios run the engine through PBI 18's harness, with PBI 128's fake repo host, PR reviewer and PR
// addresser, PBI 130's run at address and person's thread `PT-1` by "owner", PBI 292's CI by commit, and PBI 423's and
// PBI 515's first claim that ends on running CI, next claim and fake clock. On top of them:
//
// - A comment "while CI on <commit> ran" is one the fake repo host holds from a minute after the first claim ended, on
//   PBI 515's clock, which then moves on another minute, so the next claim begins after it. One "in a new thread" opens
//   a person's thread of its own, `PT-<n>`, which PBI 128's scripted addresser answers as a step says. A reply "in the
//   thread" goes into that thread. Only "owner" and "octo" are people the repo trusts.
// - The next claim's context is what the cell API hands it: PBI 423's next claim reads its trusted comments from the
//   repo host's open review comments then, by a trusted person, and its thread comment counts from every open thread's
//   comments, as the cell API reads them, and adds the wait the first claim ended on, with the threads its addresser
//   fixed and those it left open.
// - "In the next claim the PR addresser <answers>" scripts the addresser's next pass, the one after the first claim's,
//   and stops PBI 292's reply to the person's thread, so that pass does only what the step says. A fix is reported
//   `fixed` in the reply file, as the address prompt asks.
// - "The earlier claim posted the reply <text>" is the first claim's scripted reply in that thread, with that text.
// - "The PR addresser fixes the person's thread with the commit <label>": the first claim's addresser fixes `PT-1` with
//   a commit, reported fixed, which is the commit address pushes (PBI 292's `address` role), and posts no reply.
//
// What the Thens read:
// - A comment is "unanswered" when the factory neither replied after it in its thread nor resolved its thread.
// - "The run doesn't count <comment> as seen": the run's reviews are seen up to the mark the next claim sets, as
//   reviewsSeenAtClaim in src/store/items.ts works it out from the claim's stage, its time on the fake clock and the wait
//   the first claim ended on, or else up to the first claim's start. A comment no newer than that mark counts as seen.
// - The factory "resolved the thread <t> after CI passed on that new commit" when it resolved the thread after a read
//   of CI on the commit address pushed in the next claim, and CI passed there.
//
// The @db scenarios run the real poller, through PBI 265's `poll`, and the real claim, claimNext, over PBI 4's test
// database, on PBI 89's control plane with its fake board and fake repo host, as PBI 515's @db scenarios do:
// - "Item X has an open factory PR whose head is H" names the head; "item X's address pushed H and ended its claim at T"
//   is PBI 515's item waiting on CI at address from T, with CI running on H, whose earlier claim at address marked its
//   reviews seen 10 minutes before T.
// - A comment "in an open thread on item X's PR at T" is an open thread on the PR by that person, submitted at T. "Octo"
//   is a user the factory trusts.
// - "Item X's next claim began at T, after CI passed on H" passes CI on H and claims the item at T with claimNext.
// - "That claim passed address ... and item X is InReview" records address's passed attempt and moves the item to
//   InReview through `pr_opened`, as the cell API does when the PR review hands the PR back. Replying and resolving adds
//   the factory's reply to the thread and resolves it on the repo host.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { withTx } from "../../src/store/db.ts";
import { claimNext, reviewsSeenAtClaim, transitionItem } from "../../src/store/items.ts";
import { endState, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128, newPass, type Ctx as ReviewCtx } from "./pbi-128.steps.ts";
import { ctx as ci292, shaOf } from "./pbi-292.steps.ts";
import { nextClaim } from "./pbi-423.steps.ts";
import { mine as mine515 } from "./pbi-515.steps.ts";
import { pbi1074 } from "./pbi-1074.steps.ts";
import { ciRunning, host as host515, utc, waitingOnCi } from "./pbi-515-db.steps.ts";
import { itemOf, poll, user } from "./pbi-265.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { pbi725 } from "./pbi-725.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "acme/app";
const PR = 57;
const KEY = `${REPO}#${PR}`;
const BRANCH = "factory/pbi-482-r1";
const BOT = "factory[bot]";
const TRUSTED = new Set(["owner", "octo"]);
const MIN = 60_000;
/** When the first claim began: PBI 515's fake clock starts there. */
const FIRST_CLAIM = Date.parse("2026-12-06T09:00:00Z");

type Comment = NonNullable<ReturnType<ReviewCtx["host"]["reviewComments"]["get"]>>[number];
type Mine = {
  /** The comments left while CI ran, each with its thread. */
  left: { author: string; body: string; threadId: string; submittedAt: string }[];
  /** Each thread the factory resolved in the next claim, with how many cell API calls the claim had made by then. */
  resolves: { threadId: string; at: number }[];
  /** The fake clock when the next claim began. */
  claimAt: number | null;
  /** The fake clock when the first claim began. */
  firstAt: number;
};

function mine(world: object): Mine {
  const w = world as { pbi808?: Mine };
  w.pbi808 ??= { left: [], resolves: [], claimAt: null, firstAt: FIRST_CLAIM };
  return w.pbi808;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const originHead = (run: CellCtx) => git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH);
const comments = (c: ReviewCtx): Comment[] => c.host.reviewComments.get(KEY) ?? [];

export const pbi808 = {
  active(world: object): boolean {
    return !!(world as { pbi808?: Mine }).pbi808;
  },
  /** PBI 258's "the factory resolved the thread <t>", for a person's thread on this file's PR. */
  resolvedThread(world: object, body: string) {
    settledNext(world);
    const c = pr128(world);
    const t = thread(c, body);
    assert.ok(c.host.resolvedThreads.some((r) => r.repo === REPO && r.threadId === t), `the factory didn't resolve the thread "${body}"`);
    assert.ok(comments(c).filter((x) => x.threadId === t).every((x) => x.resolved), `the thread "${body}" is open on the PR`);
  },
  /** PBI 258's "the factory posted the reply <r> in the thread <t>", for a person's thread on this file's PR. */
  postedReply(world: object, reply: string, body: string) {
    settledNext(world);
    const c = pr128(world);
    const t = thread(c, body);
    const posted = comments(c).filter((x) => x.threadId === t && x.author === BOT).map((x) => x.body);
    assert.ok(posted.includes(reply), `the factory didn't post "${reply}" in the thread "${body}": it posted ${JSON.stringify(posted)}`);
  },
};

/** The person's thread whose first comment is `body`. */
function thread(c: ReviewCtx, body: string): string {
  const p = c.personThreads.find((x) => x.body === body);
  assert.ok(p, `no person's thread "${body}"; they are ${JSON.stringify(c.personThreads.map((x) => x.body))}`);
  return p.threadId;
}

function settledNext(world: object) {
  nextClaim(world);
  const run = cell(world);
  assert.equal(run.error, null, `the next claim's cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
}

// ---- the next claim's context, as the cell API hands it ----

BeforeStep({ tags: "@pbi-808 and not @db" }, function ({ pickleStep }) {
  const w = this as { pbi18?: CellCtx; pbi128?: ReviewCtx };
  if (!w.pbi18 || pickleStep.text !== "the next claim's cell runs from address") return;
  const m = mine(this);
  const run = w.pbi18;
  const c = pr128(this);
  m.claimAt = mine515(this).t;
  // The threads the factory resolves in the next claim, in order with the claim's calls to the cell API.
  const host = c.host;
  const resolve = host.resolveThread.bind(host);
  host.resolveThread = async (repo: string, threadId: string) => {
    m.resolves.push({ threadId, at: run.calls.length });
    return resolve(repo, threadId);
  };
});

// ---- the cell's Givens ----

/** A comment left while CI on `label` ran, a minute after the first claim ended, with the clock moved on past it. */
function leave(world: object, label: string, author: string, body: string, threadId: string, path: string, line: number) {
  const r = mine515(world).running.get(label);
  assert.ok(r && !r.done, `CI on "${label}" isn't running`);
  const m = mine(world);
  const clock = mine515(world);
  const submittedAt = new Date(clock.t + MIN).toISOString();
  clock.t += 2 * MIN;
  const c = pr128(world);
  c.host.reviewComments.set(KEY, [...comments(c), { threadId, path, line, author, body, submittedAt }]);
  m.left.push({ author, body, threadId, submittedAt });
}

function newThread(world: object, label: string, author: string, body: string, path: string, line: number, trusted: boolean) {
  mine(world);
  const c = pr128(world);
  const threadId = `PT-${c.personThreads.length + 1 + (trusted ? 0 : 100)}`;
  leave(world, label, author, body, threadId, path, line);
  if (trusted) c.personThreads.push({ threadId, body });
}

Given("while CI on {string} ran, {string} commented {string} on line {int} of {string} in a new thread",
  function (label: string, author: string, body: string, line: number, path: string) {
    newThread(this, label, author, body, path, line, true);
  });

Given("while CI on {string} ran, {string}, whom the repo doesn't trust, commented {string} in a new thread", function (label: string, author: string, body: string) {
  assert.ok(!TRUSTED.has(author), `the repo trusts "${author}"`);
  newThread(this, label, author, body, "src/totals.ts", 1, false);
});

Given("while CI on {string} ran, {string} replied {string} in the thread {string}", function (label: string, author: string, body: string, first: string) {
  mine(this);
  const c = pr128(this);
  const t = thread(c, first);
  const head = comments(c).find((x) => x.threadId === t)!;
  leave(this, label, author, body, t, head.path!, head.line!);
});

Given("the earlier claim posted the reply {string} in the thread {string}", function (reply: string, first: string) {
  mine(this);
  const c = pr128(this);
  const t = thread(c, first);
  const replies = comments(c).filter((x) => x.threadId === t && x.author === BOT);
  assert.ok(replies.length > 0, `the earlier claim posted no reply in the thread "${first}"`);
  replies.at(-1)!.body = reply;
});

/** The PR addresser's pass in the next claim: the one after every pass it made in the first. */
function nextPass(world: object) {
  mine(world);
  const c = pr128(world);
  while (c.addresses.length < c.addresserCalls.length) c.addresses.push({ actions: new Map() });
  ci292(world).replyToPerson = false;
  return newPass(c);
}

Given("in the next claim the PR addresser fixes the thread {string} with a new commit", function (body: string) {
  thread(pr128(this), body);
  nextPass(this).actions.set(body, { kind: "fix", reported: true });
});

Given("in the next claim the PR addresser replies {string} on the thread {string}, with no code change", function (reply: string, body: string) {
  thread(pr128(this), body);
  nextPass(this).actions.set(body, { kind: "reply", body: reply });
});

Given("in the next claim the PR addresser neither fixes nor replies to the thread {string}", function (body: string) {
  thread(pr128(this), body);
  nextPass(this);
});

Given("the PR addresser fixes the person's thread with the commit {string}", function (label: string) {
  mine(this);
  const c = pr128(this);
  const person = c.personThreads[0];
  assert.ok(person, "no person's thread was set up");
  newPass(c).actions.set(person.body, { kind: "fix", reported: true });
  ci292(this).roles.set(label, { kind: "address" });
  if (pbi1074.active(this)) pbi1074.firstFix(this, label);
});

Given("no review or comment came on the PR since that claim's address attempt", function () {
  assert.deepEqual(mine(this).left, [], "people commented on the PR while CI ran");
  const c = pr128(this);
  const opened = new Set(c.personThreads.map((p) => p.body));
  const later = comments(c).filter((x) => x.author !== BOT && !opened.has(x.body));
  assert.deepEqual(later.map((x) => x.body), [], "people commented on the PR since the first claim");
  const reviews = c.host.prs.find((p) => p.repo === REPO && p.number === PR)?.reviews.filter((r) => r.author !== BOT) ?? [];
  assert.deepEqual(reviews, [], "people reviewed the PR since the first claim");
});

// ---- the cell's Thens ----

function addresserRuns(world: object) {
  settledNext(world);
  const c = pr128(world);
  const before = mine515(world).before;
  assert.ok(before, "the next claim never began");
  return c.addresserCalls.slice(before.addresser);
}

Then("in the next claim the PR addresser ran {int} time", function (n: number) {
  assert.equal(addresserRuns(this).length, n, "the PR addresser's runs in the next claim");
});

Then("in the next claim the PR addresser's brief holds {string}", function (text: string) {
  const runs = addresserRuns(this);
  assert.ok(runs.length > 0, "the PR addresser didn't run in the next claim");
  assert.ok(runs[0].prompt.includes(text), `the PR addresser's brief in the next claim lacks "${text}"`);
});

function pushedOnTop(world: object, label: string): string {
  settledNext(world);
  const run = cell(world);
  const before = mine515(world).before!;
  const head = originHead(run);
  const base = shaOf(world, label);
  assert.notEqual(head, before.origin, "the item's branch didn't move in the next claim");
  assert.notEqual(head, base, `the item's branch is still at ${short(base)}`);
  try {
    execFileSync("git", ["--git-dir", run.origin, "merge-base", "--is-ancestor", base, head], { cwd: run.root, stdio: "ignore" });
  } catch {
    assert.fail(`the commit the next claim pushed, ${short(head)}, isn't on top of ${short(base)}`);
  }
  return head;
}

Then("in the next claim address pushed a new commit on top of {string}", function (label: string) {
  pushedOnTop(this, label);
});

Then("the factory resolved the thread {string} after CI passed on that new commit", function (body: string) {
  const head = pushedOnTop(this, "m3rge01");
  const c = pr128(this);
  const t = thread(c, body);
  const res = mine(this).resolves.find((r) => r.threadId === t);
  assert.ok(res, `the factory didn't resolve the thread "${body}" in the next claim`);
  const calls = cell(this).calls;
  const read = calls.slice(0, res.at).some((x) => x.route === "/checks" && x.body.sha === head);
  assert.ok(read, `the factory resolved the thread "${body}" before it read CI on ${short(head)}`);
  const answers = mine515(this).answers.filter((a) => a.claim === 2 && a.sha === head);
  assert.ok(answers.some((a) => a.status === "success"), `CI on ${short(head)} never passed in the next claim: ${answers.map((a) => a.status).join(", ")}`);
});

Then("the next claim's address attempt didn't pass before the PR addresser ran", function () {
  const runs = addresserRuns(this);
  const calls = cell(this).calls;
  const passed = calls.findIndex((x) => x.route === "/stage" && x.body.stageId === "address" && x.body.status === "passed");
  assert.ok(runs.length > 0, `the PR addresser didn't run in the next claim${passed >= 0 ? ", and its address attempt passed" : ""}`);
  assert.ok(passed < 0 || passed > runs[0].index, "the next claim's address attempt passed before the PR addresser ran");
});

/** The comments by `author` that the factory neither replied after in their thread nor resolved the thread of. */
function unanswered(c: ReviewCtx, author: string): Comment[] {
  const all = comments(c);
  return all.filter((x, i) => x.author === author && !x.resolved && !all.slice(i + 1).some((y) => y.threadId === x.threadId && y.author === BOT));
}

Then("no thread with an unanswered comment by {string} is left on the PR when the item moves to InReview", function (author: string) {
  settledNext(this);
  assert.equal(endState(cell(this)), "InReview");
  const left = unanswered(pr128(this), author);
  assert.deepEqual(left.map((x) => x.body), [], `comments by "${author}" are left unanswered on the PR`);
});

Then("the run doesn't count {string}'s comment {string} as seen", function (author: string, body: string) {
  settledNext(this);
  const m = mine(this);
  const left = m.left.find((x) => x.author === author && x.body === body);
  assert.ok(left, `"${author}" left no comment "${body}" while CI ran`);
  assert.ok(m.claimAt !== null, "the next claim never began");
  const w = cell(this).context?.ciWait as { stageId: string; since: string } | undefined;
  const mark = reviewsSeenAtClaim("address", new Date(m.claimAt), w ? { stageId: w.stageId, since: new Date(w.since) } : null)
    ?? new Date(m.firstAt);
  assert.ok(mark.getTime() < Date.parse(left.submittedAt),
    `the next claim marked the run's reviews seen up to ${mark.toISOString()}, so "${author}"'s comment of ${left.submittedAt} counts as seen`);
});

// ---- the @db scenarios ----

Before({ tags: "@pbi-808 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
});

const pool = () => need().pool;
const DB_REPO = "octo/repo";

type Db = { heads: Map<string, string>; threads: number };

function db(world: object): Db {
  const w = world as { pbi808db?: Db };
  w.pbi808db ??= { heads: new Map(), threads: 0 };
  return w.pbi808db;
}

async function runOf(world: object, name: string): Promise<{ id: string; pr_number: number }> {
  const r = (await pool().query<{ id: string; pr_number: number }>(
    "select id, pr_number from run where item_id = $1 and ended_at is null order by started_at desc limit 1", [itemOf(world, name).id],
  )).rows[0];
  assert.ok(r, `item "${name}" has no open run`);
  return r;
}

Given("item {string} has an open factory PR whose head is {string}", long, async function (name: string, sha: string) {
  // #725's scenarios set up the item and its PR on these words, in features/steps/pbi-725.steps.ts.
  if (pbi725.active(this)) return pbi725.openPr(this, name, sha);
  db(this).heads.set(name, sha);
});

Given("item {string}'s address pushed {string} and ended its claim at {string} UTC while CI on it was still running", long,
  async function (name: string, sha: string, when: string) {
    assert.equal(db(this).heads.get(name), sha, `item "${name}"'s PR head isn't "${sha}"`);
    const since = utc(when);
    await waitingOnCi(this, name, sha, "address", since);
    ciRunning(this, sha);
    // The earlier claim that started the run's address marked the reviews before it seen.
    await pool().query("update run set reviews_seen_at = $2 where id = $1", [(await runOf(this, name)).id, new Date(since.getTime() - 10 * MIN)]);
  });

Given("{string} commented {string} in an open thread on item {string}'s PR at {string} UTC", long,
  async function (author: string, body: string, name: string, when: string) {
    await user(author, "operator");
    const pr = (await runOf(this, name)).pr_number;
    const key = `${DB_REPO}#${pr}`;
    const h = host515(this);
    const threadId = `T-${++db(this).threads}`;
    h.reviewComments.set(key, [...(h.reviewComments.get(key) ?? []),
      { threadId, path: "src/totals.ts", line: 40, author, body, submittedAt: utc(when).toISOString() }]);
  });

function ciPassed(world: object, sha: string) {
  const h = host515(world);
  const key = `${DB_REPO}@${sha}`;
  h.pendingChecks.set(key, []);
  h.ciChecks.set(key, [{ name: "ci", conclusion: "success", url: "https://github.com/acme/widgets/actions/runs/7201", completedAt: new Date().toISOString() }]);
  h.checks.set(key, "success");
}

Given("item {string}'s next claim began at {string} UTC, after CI passed on {string}", long, async function (name: string, when: string, sha: string) {
  ciPassed(this, sha);
  const id = itemOf(this, name).id;
  const claimed = await withTx(pool(), (c) => claimNext(c, "scheduler", utc(when), { only: [id] }));
  assert.equal(claimed?.itemId, id, `item "${name}" wasn't claimed`);
});

async function passedAddress(world: object, name: string) {
  const id = itemOf(world, name).id;
  const run = await runOf(world, name);
  await pool().query(
    "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at) values ($1, 'address', 2, 'passed', now(), now())", [run.id]);
  await withTx(pool(), (c) => transitionItem(c, id, "pr_opened", { actor: "agent", actorId: run.id }));
}

async function isState(name: string, world: object, state: string) {
  const got = (await pool().query<{ state: string }>("select state from item where id = $1", [p17(world).items[name]])).rows[0]?.state;
  assert.equal(got, state, `item "${name}" is ${got}`);
}

Given("that claim passed address without answering {string}'s comment, and item {string} is {string}", long,
  async function (author: string, name: string, state: string) {
    await passedAddress(this, name);
    await isState(name, this, state);
    const pr = (await runOf(this, name)).pr_number;
    const open = (host515(this).reviewComments.get(`${DB_REPO}#${pr}`) ?? []).filter((x) => x.author === author && !x.resolved);
    assert.ok(open.length > 0, `"${author}" has no open comment on item "${name}"'s PR`);
  });

Given("that claim's address replied to {string}'s comment and resolved its thread, and item {string} is {string}", long,
  async function (author: string, name: string, state: string) {
    const pr = (await runOf(this, name)).pr_number;
    const key = `${DB_REPO}#${pr}`;
    const h = host515(this);
    const theirs = (h.reviewComments.get(key) ?? []).filter((x) => x.author === author);
    assert.ok(theirs.length > 0, `"${author}" has no comment on item "${name}"'s PR`);
    for (const t of new Set(theirs.map((x) => x.threadId))) {
      await h.replyToThread(DB_REPO, t, "Named it MAX_RETRIES.");
      await h.resolveThread!(DB_REPO, t);
    }
    await passedAddress(this, name);
    await isState(name, this, state);
  });

When("the poller polls once", long, async function () {
  await poll(this);
});

Then("item {string}'s event log holds a {string} transition whose cause names {string}'s comment {string}", long,
  async function (name: string, event: string, author: string, body: string) {
    const rows = (await pool().query<{ payload: { cause?: { kind?: string; author?: string; body?: string } } }>(
      "select payload from event where item_id = $1 and kind = 'transition' and payload->>'event' = $2 order by at, id", [itemOf(this, name).id, event],
    )).rows;
    assert.ok(rows.length > 0, `item "${name}"'s event log holds no "${event}" transition`);
    const causes = rows.map((r) => r.payload.cause);
    assert.ok(causes.some((x) => x?.author === author && x.body === body),
      `no "${event}" transition names "${author}"'s comment "${body}": ${JSON.stringify(causes)}`);
  });
