// Step definitions for features/pbi-718-reply-while-address-waits-on-ci.feature.
//
// The real poller, the real claim and the real cell API run over PBI 4's shared database, on PBI 12's harness: its fake
// board, its fake repo host and its InReview item with an open PR. PBI 130's steps name the repo's trusted bot and
// allowlist the people. PBI 191's helpers serve the cell API over HTTP on a clock the steps set, poll with Date.now()
// set to the step's time and claim as the scheduler does, so every time here is on PBI 191's day, in UTC. PBI 12's
// "the factory holds the item in state" and "the item's run resumes from", PBI 130's "doesn't resume from", PBI 258's
// thread and cause steps, PBI 191's "the poller runs once at" and "the address run claims the item at ... and asks for
// its context", and PBI 28's "its trusted comments hold" read the same state.
//
// The address run's life, as the cell lives it:
// - The poll at 09:05 sends the item back to address: the run's review clock stood at 08:00, before octo's thread.
// - "claimed the item at 10:00 and read its threads" is a claim at 10:00, then the cell asking the cell API for its
//   context, which hands it the PR's threads, and reporting address's first attempt started.
// - "pushed the commit and ended its claim while CI on it was still running" moves the PR's head to the commit, with CI
//   on it pending on the repo host, and reports address's attempt stopped with `ciPending`, as PBI 515's cell does. The
//   cell API ends the claim through `ci_pending`, and the item goes back to Queued at address.
// - "claimed again at address and went on without the PR addresser running" is the claim after CI finished. The cell
//   asks for its context, which hands it the wait, and reports the same address attempt passed, as the engine does
//   when address goes on from its CI read without the addresser running.
// - "reached InReview" reports the PR review stage started and passed, then `pr_opened`, as the engine hands the item
//   back after an address run. PBI 258's "since it came back to InReview" counts events from that moment on.
import { After, Before, Given } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { CiCheck } from "../../src/adapters/types.ts";
import { ctx as pbi12, REPO } from "./pbi-12.steps.ts";
import { at, call, claim, ctx as pbi191, mods, pollAt, SECRET } from "./pbi-191.steps.ts";
import { prComments } from "./pbi-258.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO_URL = `https://github.com/${REPO}`;
const MODEL = { model: "claude-opus-5-5", effort: "medium" };

Before({ tags: "@pbi-718 and @db", ...long }, async function () {
  const d = await testDb();
  if (d) await d.pool.query('truncate item, backlog_source, repo, "user" cascade');
  // An address claim that finds the item still InReview starts no run, so its context holds no comment.
  pbi191(this).nothingToClaim = true;
});

After({ tags: "@pbi-718 and @db" }, async function () {
  const s = (this as { pbi191?: { server?: { close: (cb: () => void) => void } } }).pbi191?.server;
  if (s) await new Promise<void>((r) => s.close(() => r()));
});

const bot = (world: object) => (world as { pbi130?: { bot: string } }).pbi130?.bot ?? "factory[bot]";

function fakePr(world: object) {
  const c = pbi12(world);
  const p = c.host?.prs.find((x) => x.repo === REPO && x.number === c.pr);
  assert.ok(p, "the item has no PR");
  return p;
}

/** The id of the thread whose first comment reads `body`. */
function threadOf(world: object, body: string): string {
  const all = prComments(world);
  const first = all.find((x) => x.body === body && all.find((y) => y.threadId === x.threadId) === x);
  assert.ok(first, `no thread opens with "${body}"`);
  return first.threadId;
}

function addReply(world: object, login: string, body: string, thread: string, h: number, mi: number) {
  const id = threadOf(world, thread);
  const first = prComments(world).find((x) => x.threadId === id)!;
  prComments(world).push({ threadId: id, path: first.path, line: first.line, author: login, body, submittedAt: at(h, mi).toISOString() });
}

async function stateOf(world: object): Promise<string | undefined> {
  const c = pbi12(world);
  const r = await need().pool.query<{ state: string }>("select state from item where source_id = $1 and external_id = $2", [c.sourceId, c.extIds[0]]);
  return r.rows[0]?.state;
}

async function stage(world: object, stageId: string, attempt: number, status: string, h: number, mi: number, extra: object = {}) {
  await call(world, "stage", { stageId, attempt, status, ...MODEL, ...extra }, at(h, mi));
}

Given("{string} opened a thread of their own, {string}, on line {int} of {string} in the item's PR at {int}:{int}", function (login: string, body: string, line: number, path: string, h: number, mi: number) {
  const all = prComments(this);
  all.push({ threadId: `thread-718-${all.length + 1}`, path, line, author: login, body, submittedAt: at(h, mi).toISOString() });
});

Given("the poller sent the item back to address at {int}:{int}", long, async function (h: number, mi: number) {
  const c = pbi12(this);
  const m = await mods();
  assert.ok(m && c.sourceId, "the poller's harness isn't set up");
  const pool = need().pool;
  // The repo's trusted bot step ran before the repo existed, so the repo row takes it here, and the run names its repo
  // and the SOP and config the cell API reads. The review clock stood before octo's thread.
  await pool.query("update repo set trusted_bot = $2 where url = $1", [REPO_URL, bot(this)]);
  await pool.query("update item set repo = $3 where source_id = $1 and external_id = $2", [c.sourceId, c.extIds[0], REPO]);
  const run = await pool.query<{ id: string }>(
    `update run set repo_id = (select id from repo where url = $3), sop_version = 'default@1', config_sha = 'c1', reviews_seen_at = $4
     where ended_at is null and item_id in (select id from item where source_id = $1 and external_id = $2) returning id`,
    [c.sourceId, c.extIds[0], REPO_URL, at(8, 0)],
  );
  const own = pbi191(this);
  own.runId = run.rows[0].id;
  const fake = c.fake!;
  const api = m.cellApi.cellApi({
    pool, secret: SECRET, repoHost: c.host, backlogFor: () => fake.adapter, stageAfter: (_v: string | null, stageId: string) => m.sop.stageAfter(m.sop.sop, stageId), now: () => own.now,
    uploadUrl: async (path: string) => path, gateway: { upstream: "http://127.0.0.1:1", ownerToken: () => "owner-secret" }, webToolsOf: () => [],
  });
  own.server = await m.server.startServer([api], { port: 0 });
  await pollAt(this, h, mi);
  assert.equal(await stateOf(this), "Queued", "the poll didn't send the item back");
  const r = await pool.query<{ next_stage: string }>("select next_stage from run where id = $1", [own.runId]);
  assert.equal(r.rows[0]?.next_stage, "address", "the poll didn't send the run back to address");
});

Given("the address run claimed the item at {int}:{int} and read its threads", long, async function (h: number, mi: number) {
  assert.ok(await claim(this, h, mi), "the address run found nothing to claim");
  const context = (await call(this, "context", {}, at(h, mi))) as { nextStage?: string };
  assert.equal(context.nextStage, "address", `the claim resumes at ${context.nextStage}`);
  await stage(this, "address", 1, "started", h, mi);
});

Given("the factory replied {string} inside the thread {string} at {int}:{int}", function (body: string, thread: string, h: number, mi: number) {
  addReply(this, bot(this), body, thread, h, mi);
});

Given("{string} replied {string} inside the thread {string} at {int}:{int}", function (login: string, body: string, thread: string, h: number, mi: number) {
  addReply(this, login, body, thread, h, mi);
});

Given("address pushed the commit {string} and ended its claim at {int}:{int} while CI on it was still running", long, async function (sha: string, h: number, mi: number) {
  const host = pbi12(this).host!;
  fakePr(this).headSha = sha;
  host.heads.set(REPO, sha);
  const key = `${REPO}@${sha}`;
  host.checks.set(key, "pending");
  host.pendingChecks.set(key, ["ci"]);
  host.ciChecks.set(key, [{ name: "ci", conclusion: "pending", url: "https://github.com/octo/repo/actions/runs/718" }]);
  await stage(this, "address", 1, "stopped", h, mi, { ciPending: { sha, since: at(h, mi).toISOString() } });
  assert.equal(await stateOf(this), "Queued", "ending the claim on running CI didn't send the item back to Queued");
});

Given("CI passed on {string} at {int}:{int}", function (sha: string, h: number, mi: number) {
  const host = pbi12(this).host!;
  const key = `${REPO}@${sha}`;
  host.pendingChecks.set(key, []);
  const checks: CiCheck[] = [{ name: "ci", conclusion: "success", url: "https://github.com/octo/repo/actions/runs/718", completedAt: at(h, mi).toISOString() }];
  host.ciChecks.set(key, checks);
  host.checks.set(key, "success");
});

Given("the item was claimed again at address at {int}:{int} and went on without the PR addresser running", long, async function (h: number, mi: number) {
  assert.ok(await claim(this, h, mi), "the claim after CI found nothing to claim");
  const context = (await call(this, "context", {}, at(h, mi))) as { nextStage?: string; ciWait?: { stageId: string } | null };
  assert.equal(context.nextStage, "address", `the claim after CI resumes at ${context.nextStage}`);
  assert.equal(context.ciWait?.stageId, "address", "the claim after CI wasn't handed address's wait on CI");
  await stage(this, "address", 1, "passed", h, mi);
});

Given("the item reached InReview at {int}:{int}", long, async function (h: number, mi: number) {
  await stage(this, "pr-review", 1, "started", h, mi);
  await stage(this, "pr-review", 1, "passed", h, mi);
  const r = (await call(this, "transition", { event: "pr_opened", prNumber: pbi12(this).pr, prUrl: `${REPO_URL}/pull/${pbi12(this).pr}`, tier: "Low" }, at(h, mi))) as { state?: string };
  assert.equal(r.state, "InReview", `pr_opened left the item in ${r.state}`);
  // PBI 258's "since it came back to InReview" reads events from here on.
  (this as { pbi258?: { backAt?: Date } }).pbi258 = {
    backAt: (await need().pool.query<{ now: Date }>("select clock_timestamp() as now")).rows[0].now,
  };
});

Given("{string} submitted a review requesting changes, {string}, on the item's PR at {int}:{int}", function (login: string, body: string, h: number, mi: number) {
  fakePr(this).reviews.push({ state: "changes_requested", author: login, body, submittedAt: at(h, mi).toISOString() });
});
