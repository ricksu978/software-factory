// Step definitions for features/pbi-725-address-waits-for-every-check-on-head.feature.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, on PBI
// 711's harness: its hooks (which take @pbi-725 too), its "the factory has current WIP ... and a review capacity of
// ...", its real scheduler tick, which runs on PBI 515's clock and records each cell it starts, its "exactly one cell
// has started, for item ..." and "item ... is new and Queued". PBI 515's "no cell has started for item ..." and "the
// clock reads ... UTC", PBI 735's "items ... are in that claim order", PBI 17's `item "A" is "Queued"` and PBI 853's
// config.yml steps, which put the file on the fake repo host's main here, are reused.
//
// The contract these steps set up, which the code reads:
// - "Item X has an open factory PR whose head is H" is an item InReview whose open run resumes at address, having
//   passed every stage up to pr-review, with its PR open on the repo host on its `factory/` branch and H as the PR's
//   head, and H on that branch's line, as a push leaves it (PBI 808's step of the same words hands over to this one
//   here). ", pushed 1 minute ago" says H is that new.
// - "Item X is Queued to address requested changes" is its `changes_requested` transition, InReview to Queued, at the
//   scenario's clock, its run still at address. ", waiting on H since T" puts that transition at T: the item began
//   waiting on its head H then, and the repo's pending-CI limit counts from T.
// - "Item X's address attempt 1 <ended>, and the item is Queued at address with a retry left": the item was claimed
//   at address and its attempt 1 there ended, as the cell API or the lease sweep ends one: `failed` is an attempt
//   reported failed, and the item's `attempt_failed` transition; `was interrupted` is an attempt stopped by a restart,
//   and the item's `lease_expired` transition with the reason `restart`; `lost its cell's lease` is an attempt still
//   started when the item's lease runs out, which the real expireLeases closes, moving the item through
//   `lease_expired`. No cell is recorded on the run, so "no cell has started" reads only the scheduler's starts.
// - Check runs on a commit are the fake repo host's: `ciChecks` names each with its conclusion, `pendingChecks` names
//   the ones still queued or in progress, and `checksOnSha` answers as GitHub's check runs do: failure when one failed
//   (a timed-out run fails), else pending while one is unfinished, else cancelled when one was, else success. A queued
//   check run reads as one in progress: both are unfinished.
// - Commit statuses are the fake repo host's `statuses` by `repo@sha`, which `reportedChecksOnSha` names. They don't
//   change what `checksOnSha` says, as GitHub's check runs don't count them, but `pendingChecksOnSha` lists a pending
//   one. A status that becomes success or error is final.
// - "The PR's branch rules require the checks ..." are the fake repo host's `branchRules` for the PR's base, main, which
//   `requiredChecks(repo, "main")` answers. "Nothing named N has reported on H" leaves no check run and no status named
//   N on H; "nothing has reported on H" leaves none at all.
// - "The repo host can't be read for the checks on H" puts H in the fake repo host's `unreadable`: every read of CI on
//   it rejects.
// - "A replay of the #468 sequence" is the item InReview with its PR's head H; "the PR review requests changes on item
//   X's PR, sending it to address" is its `changes_requested` transition.
// - "The address stage on item X is processed to completion" ticks the scheduler until it claims the item, at most
//   five times, and then finishes the claim as a cell whose address passes does: address's attempt passes and the item
//   goes back to InReview through `pr_opened`. Two more ticks follow, so a second claim would show.
//
// What the Thens read:
// - "Item X is shown as waiting on CI" reads Floor's Production Line, through `floor` in src/api/reads.ts with the
//   scenario's fake repo host and clock: X's row there says `waiting_on_ci`.
// - "That cell resumes item X at address": the last cell the scheduler started for X has X's open run at address, as
//   its RESUME_FROM, and the run's next stage, say.
// - "That claim moves item X to NeedsInput with the pending-CI question about H": the claim's cell context, from the
//   cell API, hands the cell the wait it resumes, `ciWait`, at address on H, begun no later than the repo's pending-CI
//   limit before the scheduler's clock. Given that, the cell reads CI on H once and asks the owner the pending-CI
//   question of PBI 234 at once, moving the item to NeedsInput, as PBI 515's and PBI 853's cell scenarios show.
// - An "address claim" of X is a cell the scheduler started for X while its run resumed at address. One "made after CI
//   on H had finished" was started after the step in which CI on H finished.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { CiCheck, CommitStatus } from "../../src/adapters/types.ts";
import { floor } from "../../src/api/reads.ts";
import { withTx } from "../../src/store/db.ts";
import { expireLeases, transitionItem } from "../../src/store/items.ts";
import { call } from "./pbi-140.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { itemOf, newItem } from "./pbi-265.steps.ts";
import { openPr, run, SO_FAR, stages } from "./pbi-320.steps.ts";
import { ctx as p515, host, repo, utc } from "./pbi-515-db.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const REPO = "octo/repo";
const BASE = "main";
const MIN = 60_000;
const URL = "https://github.com/acme/widgets/actions/runs/7201";
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;

type Ctx = {
  /** Each item's PR head, by the feature's name for the item. */
  heads: Map<string, string>;
  /** How many cells the scheduler had started when CI on each commit finished, by commit. */
  ciFinished: Map<string, number>;
};

function mine(world: object): Ctx {
  const w = world as { pbi725?: Ctx };
  assert.ok(w.pbi725, "not a #725 scenario");
  return w.pbi725;
}

/** For PBI 808's step of the same words, which hands over to this feature's in its scenarios. */
export const pbi725 = {
  active: (world: object) => (world as { pbi725?: Ctx }).pbi725 !== undefined,
  openPr: (world: object, name: string, sha: string) => withHead(world, name, sha),
};

Before({ tags: "@pbi-725" }, function () {
  (this as { pbi725?: Ctx }).pbi725 = { heads: new Map(), ciFinished: new Map() };
  // PBI 853's config.yml steps put the file on the fake repo host's main, as in its own @db scenarios.
  (this as { pbi853db?: boolean }).pbi853db = true;
});

const now = (world: object) => p515(world).clock ?? new Date();

// ---- items and their PRs ----

/** An item InReview, its run at address with every stage before it passed, and its factory PR open with `sha` as its head. */
async function withHead(world: object, name: string, sha: string): Promise<void> {
  await repo(world);
  const id = await newItem(world, name, "InReview");
  const runId = await run(id, "address");
  p515(world).runs.set(name, runId);
  await stages(runId, SO_FAR);
  const pr = await openPr(world, name, runId);
  pr.headSha = sha;
  onPrBranch(world, pr.branch, sha);
  mine(world).heads.set(name, sha);
}

/** Puts `sha` at the head of the PR's branch on the fake repo host, as a push does, so the cell API takes it as the run's own. */
function onPrBranch(world: object, branch: string, sha: string): void {
  const key = `${REPO}@${branch}`;
  host(world).branches.set(key, [...(host(world).branches.get(key) ?? []), sha]);
}

function prOf(world: object, name: string) {
  const it = itemOf(world, name);
  const pr = host(world).prs.find((p) => p.repo === REPO && p.branch === `factory/pbi-${it.ext}-r1` && p.open);
  assert.ok(pr, `item "${name}" has no open PR`);
  return pr;
}

async function changesRequested(world: object, name: string, at: Date): Promise<void> {
  const id = itemOf(world, name).id;
  await withTx(pool(), (c) => transitionItem(c, id, "changes_requested", { actor: "system", actorId: "pbi-725" }, {}, { at }));
}

Given(re(`item "([^"]+)" has an open factory PR whose head is "([^"]+)", pushed (\\d+) minutes? ago`), long, async function (name: string, sha: string, mins: string) {
  assert.ok(Number(mins) < 10, "a head pushed this long ago is past the wait for checks to report");
  await withHead(this, name, sha);
});

Given(re(`a replay of the #468 sequence, where item "([^"]+)" has an open factory PR whose head is "([^"]+)"`), long, async function (name: string, sha: string) {
  await withHead(this, name, sha);
});

Given(re(`item "([^"]+)" is Queued to address requested changes`), long, async function (name: string) {
  await changesRequested(this, name, now(this));
});

Given(re(`item "([^"]+)" is Queued to address requested changes, waiting on "([^"]+)" since "([^"]+)" UTC`), long, async function (name: string, sha: string, when: string) {
  assert.equal(prOf(this, name).headSha, sha, `item "${name}"'s PR head isn't "${sha}"`);
  await changesRequested(this, name, utc(when));
});

Given(re(`the PR review requests changes on item "([^"]+)"'s PR, sending it to address`), long, async function (name: string) {
  await changesRequested(this, name, now(this));
});

Given(re(`a new commit "([^"]+)" has been pushed to item "([^"]+)"'s PR, making it the head`), function (sha: string, name: string) {
  const pr = prOf(this, name);
  pr.headSha = sha;
  onPrBranch(this, pr.branch, sha);
  mine(this).heads.set(name, sha);
});

Given(re(`item "([^"]+)"'s address attempt 1 (failed|was interrupted|lost its cell's lease), and the item is Queued at address with a retry left`), long,
  async function (name: string, ended: string) {
    const id = itemOf(this, name).id;
    const runId = p515(this).runs.get(name);
    assert.ok(runId, `item "${name}" has no run`);
    await changesRequested(this, name, new Date());
    await withTx(pool(), (c) => transitionItem(c, id, "claimed", { actor: "system", actorId: "scheduler" }));
    await pool().query("update item set lease_generation = lease_generation + 1, lease_owner = 'scheduler', lease_expires = now() + interval '5 minutes' where id = $1", [id]);
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, 'address', 1, 'started', now() - interval '2 minutes')", [runId]);
    const actor = { actor: "agent" as const, actorId: runId };
    if (ended === "failed") {
      const message = "The PR addresser's agent call failed.";
      await pool().query("update stage_run set status = 'failed', ended_at = now(), message = $2 where run_id = $1 and stage_id = 'address' and attempt = 1", [runId, message]);
      await withTx(pool(), (c) => transitionItem(c, id, "attempt_failed", actor, { stageId: "address", attempt: 1, status: "failed", message }));
    } else if (ended === "was interrupted") {
      await pool().query("update stage_run set status = 'stopped', ended_at = now(), message = 'The factory restarted.' where run_id = $1 and stage_id = 'address' and attempt = 1", [runId]);
      await withTx(pool(), (c) => transitionItem(c, id, "lease_expired", actor, { reason: "restart" }));
    } else {
      await pool().query("update item set lease_expires = now() - interval '1 minute' where id = $1", [id]);
      const expired = await withTx(pool(), (c) => expireLeases(c, new Date()));
      assert.deepEqual(expired, [id], `item "${name}"'s lease didn't run out`);
    }
    const r = (await pool().query<{ state: string; next_stage: string; attempts: number }>(
      `select i.state, r.next_stage, (select count(*)::int from stage_run s where s.run_id = r.id and s.stage_id = 'address') as attempts
       from item i join run r on r.item_id = i.id and r.ended_at is null where i.id = $1`, [id])).rows[0];
    assert.deepEqual(r, { state: "Queued", next_stage: "address", attempts: 1 }, `item "${name}" isn't Queued at address after one attempt`);
  });

// ---- check runs ----

function setCheck(world: object, sha: string, name: string, conclusion: CiCheck["conclusion"]): void {
  const h = host(world);
  const key = `${REPO}@${sha}`;
  const pending = (h.pendingChecks.get(key) ?? []).filter((x) => x !== name);
  if (conclusion === "pending") pending.push(name);
  h.pendingChecks.set(key, pending);
  const checks: CiCheck[] = [...(h.ciChecks.get(key) ?? []).filter((x) => x.name !== name),
    { name, conclusion, url: URL, ...(conclusion === "pending" ? {} : { completedAt: new Date().toISOString() }) }];
  h.ciChecks.set(key, checks);
  const has = (c: CiCheck["conclusion"]) => checks.some((x) => x.conclusion === c);
  h.checks.set(key, has("failure") ? "failure" : has("pending") ? "pending" : has("cancelled") ? "cancelled" : "success");
}

function setStatus(world: object, sha: string, context: string, state: CommitStatus["state"]): void {
  const h = host(world);
  const key = `${REPO}@${sha}`;
  h.statuses.set(key, [...(h.statuses.get(key) ?? []).filter((x) => x.context !== context), { context, state }]);
}

/** Every check run on `sha` finishes, passed but those `failed` names; a commit with none gets "ci". */
function finishAll(world: object, sha: string, failed: string[] = []): void {
  const h = host(world);
  const key = `${REPO}@${sha}`;
  const names = new Set([...(h.ciChecks.get(key) ?? []).map((x) => x.name), ...failed]);
  if (names.size === 0) names.add("ci");
  for (const n of names) setCheck(world, sha, n, failed.includes(n) ? "failure" : "success");
}

function ciFinishedOn(world: object, sha: string): void {
  mine(world).ciFinished.set(sha, p515(world).started.length);
}

Given(re(`the check run "([^"]+)" on "([^"]+)" is (?:queued|in progress)`), function (name: string, sha: string) {
  setCheck(this, sha, name, "pending");
});

Given(re(`the check runs "([^"]+)" and "([^"]+)" have passed on "([^"]+)"`), function (a: string, b: string, sha: string) {
  setCheck(this, sha, a, "success");
  setCheck(this, sha, b, "success");
});

Given(re(`the check run "([^"]+)" has (passed|failed) on "([^"]+)"`), function (name: string, how: string, sha: string) {
  setCheck(this, sha, name, how === "passed" ? "success" : "failure");
});

Given(re(`every check run on "([^"]+)" has passed`), function (sha: string) {
  finishAll(this, sha);
});

Given(re(`every check run on "([^"]+)" has finished with the check run "([^"]+)" failed`), function (sha: string, name: string) {
  finishAll(this, sha, [name]);
});

When(re(`the check run "([^"]+)" on "([^"]+)" (passes|fails|is cancelled|times out)`), function (name: string, sha: string, how: string) {
  const conclusion: CiCheck["conclusion"] = how === "passes" ? "success" : how === "is cancelled" ? "cancelled" : "failure";
  setCheck(this, sha, name, conclusion);
});

When(re(`CI on "([^"]+)" finishes with every check run passed`), function (sha: string) {
  finishAll(this, sha);
  ciFinishedOn(this, sha);
});

When(re(`CI on "([^"]+)" finishes with the check run "([^"]+)" failed`), function (sha: string, name: string) {
  finishAll(this, sha, [name]);
  ciFinishedOn(this, sha);
});

// ---- commit statuses, required checks and an unreadable host ----

Given(re(`the commit status "([^"]+)" on "([^"]+)" is pending`), function (context: string, sha: string) {
  setStatus(this, sha, context, "pending");
});

When(re(`the commit status "([^"]+)" on "([^"]+)" becomes (success|error)`), function (context: string, sha: string, state: string) {
  setStatus(this, sha, context, state as CommitStatus["state"]);
});

Given(re(`the PR's branch rules require the checks? ((?:"[^"]+"(?:, | and )?)+)`), function (list: string) {
  const names = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  host(this).branchRules.set(`${REPO}@${BASE}`, names);
});

function nothingNamed(world: object, sha: string, name: string | null): void {
  const h = host(world);
  const key = `${REPO}@${sha}`;
  const runs = (h.ciChecks.get(key) ?? []).filter((x) => name === null || x.name === name);
  const statuses = (h.statuses.get(key) ?? []).filter((x) => name === null || x.context === name);
  assert.deepEqual([...runs.map((x) => x.name), ...statuses.map((x) => x.context)], [], `something${name ? ` named "${name}"` : ""} has reported on "${sha}"`);
  if (name === null) assert.equal(h.checks.get(key), undefined, `CI has reported on "${sha}"`);
}

Given(re(`nothing named "([^"]+)" ever reports on "([^"]+)"`), function (name: string, sha: string) {
  nothingNamed(this, sha, name);
});

Given(re(`nothing named "([^"]+)" has reported on "([^"]+)"`), function (name: string, sha: string) {
  nothingNamed(this, sha, name);
});

Given(re(`nothing has reported on "([^"]+)"`), function (sha: string) {
  nothingNamed(this, sha, null);
});

When(re(`the repo host can't be read for the checks on "([^"]+)"`), function (sha: string) {
  host(this).unreadable.add(`${REPO}@${sha}`);
});

// ---- the address stage, run through ----

const startsFor = (world: object, name: string) => p17(world).started.filter((e) => e.ITEM_ID === itemOf(world, name).id);

When(re(`the address stage on item "([^"]+)" is processed to completion`), long, async function (name: string) {
  const id = itemOf(this, name).id;
  let claimed = false;
  for (let i = 0; i < 5 && !claimed; i++) {
    const before = startsFor(this, name).length;
    await p89(this).runTick!(async () => {});
    claimed = startsFor(this, name).length > before;
  }
  assert.ok(claimed, `the scheduler never claimed item "${name}" for address in five ticks`);
  const env = startsFor(this, name).at(-1)!;
  await pool().query(
    "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at) values ($1, 'address', (select coalesce(max(attempt), 0) + 1 from stage_run where run_id = $1 and stage_id = 'address'), 'passed', now(), now())",
    [env.RUN_ID]);
  await withTx(pool(), (c) => transitionItem(c, id, "pr_opened", { actor: "agent", actorId: env.RUN_ID }));
  for (let i = 0; i < 2; i++) await p89(this).runTick!(async () => {});
});

// ---- Thens ----

/** Each claim of the item at address, as the index of its start among every cell the scheduler started. */
function addressClaims(world: object, name: string): number[] {
  const id = itemOf(world, name).id;
  return p17(world).started.flatMap((e, i) => (e.ITEM_ID === id && e.RESUME_FROM === "address" ? [i] : []));
}

Then(re(`item "([^"]+)" is shown as waiting on CI`), long, async function (name: string) {
  const id = itemOf(this, name).id;
  const f = await floor(pool(), { repoHost: host(this), now: now(this) });
  const rows = f.productionLine.filter((r) => r.id === id) as { waiting_on_ci?: boolean }[];
  assert.ok(rows.length > 0, `item "${name}" isn't on Floor's Production Line`);
  assert.ok(rows.every((r) => r.waiting_on_ci === true), `item "${name}"'s row on Floor's Production Line doesn't say it is waiting on CI: ${JSON.stringify(rows)}`);
});

Then(re(`that cell resumes item "([^"]+)" at (address)`), long, async function (name: string, stage: string) {
  const env = startsFor(this, name).at(-1);
  assert.ok(env, `no cell started for item "${name}"`);
  assert.equal(env.RESUME_FROM, stage, `the cell started for item "${name}" resumes from ${env.RESUME_FROM}`);
  const r = (await pool().query<{ next_stage: string; item_id: string; ended_at: Date | null }>("select next_stage, item_id, ended_at from run where id = $1", [env.RUN_ID])).rows[0];
  assert.deepEqual(r, { next_stage: stage, item_id: itemOf(this, name).id, ended_at: null }, `the cell's run isn't item "${name}"'s open run at ${stage}`);
});

Then(re(`that claim moves item "([^"]+)" to NeedsInput with the pending-CI question about "([^"]+)"`), long, async function (name: string, sha: string) {
  const config = host(this).files.get(`${REPO}@${BASE}:.factory/config.yml`) ?? "";
  const minutes = Number(/^ci_pending_minutes:\s*(\d+)/m.exec(config)?.[1] ?? 60);
  const env = startsFor(this, name).at(-1);
  assert.ok(env, `no cell started for item "${name}"`);
  const answer = await call(this, { runId: env.RUN_ID, generation: Number(env.GENERATION) }, "GET", "context");
  assert.equal(answer.status, 200, `the cell API answered the claim's context with ${answer.status}: ${JSON.stringify(answer.body)}`);
  const context = answer.body;
  const wait = context.ciWait as { stageId?: string; sha?: string; since?: string } | undefined;
  assert.ok(wait, `the claim's cell isn't handed the wait on CI it resumes, so it won't ask the pending-CI question: ${JSON.stringify(context.ciWait)}`);
  assert.equal(wait.stageId, "address", `the claim's wait on CI is at ${wait.stageId}`);
  assert.equal(wait.sha, sha, `the claim's wait on CI is on ${wait.sha}`);
  const since = Date.parse(wait.since ?? "");
  assert.ok(since <= now(this).getTime() - minutes * MIN,
    `the claim's wait on CI began at ${wait.since}, less than the ${minutes}-minute limit before ${now(this).toISOString()}, so the cell would wait on CI rather than ask`);
  // The cell reads CI on that head through the cell API, which must read it by the scheduler's own rule: a pending
  // status or a required check that never reported is still pending there, so the cell asks, and the question names it.
  const run = { runId: env.RUN_ID, generation: Number(env.GENERATION) };
  const checks = await call(this, run, "GET", `checks?sha=${sha}`);
  assert.equal(checks.status, 200, `the cell API answered the claim's read of CI on ${sha} with ${checks.status}: ${JSON.stringify(checks.body)}`);
  assert.equal(checks.body.status, "pending", `the cell API reads CI on ${sha} as ${checks.body.status}, so the cell won't ask the pending-CI question`);
  const pending = await call(this, run, "GET", `pending-checks?sha=${sha}`);
  assert.equal(pending.status, 200, `the cell API answered the pending checks on ${sha} with ${pending.status}: ${JSON.stringify(pending.body)}`);
  assert.ok((pending.body.checks as string[]).length > 0, `the pending-CI question about ${sha} would name no check: ${JSON.stringify(pending.body)}`);
});

Then(re(`item "([^"]+)" has had no address claim`), function (name: string) {
  assert.deepEqual(addressClaims(this, name), [], `item "${name}" was claimed for address`);
});

Then(re(`item "([^"]+)" has had exactly one address claim`), function (name: string) {
  const claims = addressClaims(this, name);
  assert.equal(claims.length, 1, `item "${name}" had ${claims.length} address claims`);
});

Then(re(`that address claim was made after CI on "([^"]+)" had finished`), function (sha: string) {
  const finished = mine(this).ciFinished.get(sha);
  assert.ok(finished !== undefined, `CI on "${sha}" never finished`);
  const names = Object.keys(p17(this).items);
  const claims = names.flatMap((n) => addressClaims(this, n));
  assert.equal(claims.length, 1, `${claims.length} address claims were made`);
  assert.ok(claims[0] >= finished, `the address claim was made before CI on "${sha}" had finished`);
});
