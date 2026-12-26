// Step definitions for features/pbi-1040-scheduler-holds-item-on-cancelled-run.feature. The cell scenarios of #1040 are
// in pbi-1040.steps.ts.
//
// These run on PBI 515's @db hooks and helpers (pbi-515-db.steps.ts): PBI 89's control plane on the test database, with
// a fake board and PBI 12's fake repo host, the real scheduler ticking on the scenario's clock, and a launcher that
// records each cell it starts. Items are PBI 265's, named by their number, so PBI 358's `item 482 is "Queued"` reads
// them.
//
// The contract these steps set up, which the code reads:
// - A stage that ends its claim on a run a person cancelled, while the branch still points at the commit it waited on,
//   reports its attempt `stopped` with `ciPending: { sha, since, cancelledAt }`, as a stage that ends its claim on
//   pending CI does, with when the run was cancelled. The cell API sends the item back to Queued at that stage through
//   a `ci_pending` transition, whose payload carries `stageId`, `attempt`, `sha`, `since` and `cancelledAt`.
//   "Item 482 went back to Queued at <stage> ... whose check <c> a person cancelled at <time>" is an item in that state,
//   as PBI 515's waitingOnCi makes it, with `since` and `cancelledAt` both at that time, and its PR open on the fake repo
//   host with the commit as its head, the branch's line on the host holding that commit last.
// - CI on the commit is the fake repo host's: cancelled is `checksOnSha` answering `cancelled`, with the check named in
//   `ciChecks` as `cancelled`, its `completedAt` the cancellation. "A person re-runs the check ... and it is still
//   running" answers pending, with the check pending; "the re-run ... passes" answers success, with the check passed.
// - "A person pushes the commit <c> to item 482's branch" makes <c> the PR's head and the newest commit of the branch's
//   line on the fake repo host.
// - "No cell has started for item 482" when the scheduler's launcher started none with its ITEM_ID and its run has none.
//   "The owner is asked no question about item 482" when it has no question and no transition that asks one.
//
// Given and When only set up and record. Every assertion is in a Then.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { newItem, itemOf } from "./pbi-265.steps.ts";
import { ciRunning, ctx as db515, host, repo, stateAt, utc, waitingOnCi } from "./pbi-515-db.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const REPO = "octo/repo";
const CANCELLED_URL = "https://github.com/acme/widgets/actions/runs/7201";
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;

const key = (sha: string) => `${REPO}@${sha}`;
const branchOf = (world: object, n: string) => `factory/pbi-${itemOf(world, n).ext}-r1`;

/** CI on `sha` holds the check `check`, cancelled at `at`, and nothing else unfinished. */
function cancelled(world: object, sha: string, check: string, at: Date) {
  const h = host(world);
  h.checks.set(key(sha), "cancelled");
  h.pendingChecks.set(key(sha), []);
  h.ciChecks.set(key(sha), [...(h.ciChecks.get(key(sha)) ?? []).filter((x) => x.name !== check),
    { name: check, conclusion: "cancelled", url: CANCELLED_URL, completedAt: at.toISOString() }]);
}

async function wentBackOnCancelledRun(world: object, n: string, stage: string, sha: string, check: string, when: string) {
  const at = utc(when);
  const id = await waitingOnCi(world, n, sha, stage, at);
  await pool().query(
    `update event set payload = payload || jsonb_build_object('cancelledAt', $2::text)
     where id = (select id from event where item_id = $1 and kind = 'transition' order by at desc, id desc limit 1)`,
    [id, at.toISOString()],
  );
  host(world).branches.set(key(branchOf(world, n)), [sha]);
  cancelled(world, sha, check, at);
}

Given(re(`item ([0-9]+) went back to Queued at (open-pr) on its PR's head "([^"]+)", whose check "([^"]+)" a person cancelled at "([^"]+)" UTC`), long,
  async function (n: string, stage: string, sha: string, check: string, when: string) {
    await wentBackOnCancelledRun(this, n, stage, sha, check, when);
  });

Given(re(`item ([0-9]+) went back to Queued at (address) on the commit "([^"]+)", whose check "([^"]+)" a person cancelled at "([^"]+)" UTC`), long,
  async function (n: string, stage: string, sha: string, check: string, when: string) {
    await wentBackOnCancelledRun(this, n, stage, sha, check, when);
  });

Given(re(`nothing was pushed to item ([0-9]+)'s branch after "([^"]+)"`), function (n: string, sha: string) {
  const line = host(this).branches.get(key(branchOf(this, n))) ?? [];
  assert.equal(line.at(-1), sha, `item ${n}'s branch ends at ${line.at(-1)}, not "${sha}"`);
});

Given(re(`item ([0-9]+) is Queued and comes after item ([0-9]+) in the claim order`), long, async function (n: string, before: string) {
  await repo(this);
  await newItem(this, n, "Queued");
  assert.ok(itemOf(this, n).rank > itemOf(this, before).rank, `item ${n} isn't below item ${before} on the board`);
});

Given(re(`no one re-runs CI on "([^"]+)"`), function (sha: string) {
  assert.equal(host(this).checks.get(key(sha)), "cancelled", `CI on "${sha}" isn't cancelled`);
});

When(re(`a person re-runs the check "([^"]+)" on "([^"]+)", and it is still running`), function (check: string, sha: string) {
  ciRunning(this, sha, check);
});

When(re(`the re-run of the check "([^"]+)" on "([^"]+)" passes`), function (check: string, sha: string) {
  const h = host(this);
  h.pendingChecks.set(key(sha), (h.pendingChecks.get(key(sha)) ?? []).filter((x) => x !== check));
  const checks = [...(h.ciChecks.get(key(sha)) ?? []).filter((x) => x.name !== check),
    { name: check, conclusion: "success" as const, url: `${CANCELLED_URL}/rerun`, completedAt: (db515(this).clock ?? new Date()).toISOString() }];
  h.ciChecks.set(key(sha), checks);
  h.checks.set(key(sha), "success");
});

When(re(`a person pushes the commit "([^"]+)" to item ([0-9]+)'s branch`), function (sha: string, n: string) {
  const h = host(this);
  const branch = branchOf(this, n);
  const pr = h.prs.find((p) => p.repo === REPO && p.branch === branch);
  assert.ok(pr, `item ${n} has no PR`);
  pr.headSha = sha;
  h.branches.set(key(branch), [...(h.branches.get(key(branch)) ?? []), sha]);
});

Then(re(`no cell has started for item ([0-9]+)`), long, async function (n: string) {
  const id = itemOf(this, n).id;
  assert.ok(!db515(this).started.includes(id), `a cell started for item ${n}`);
  const cells = (await pool().query<{ execution_name: string }>("select execution_name from run where item_id = $1 and execution_name is not null", [id])).rows;
  assert.deepEqual(cells, [], `item ${n}'s run has a cell`);
});

Then(re(`item ([0-9]+)'s claim resumes its run from "([^"]+)"`), long, async function (n: string, stage: string) {
  const id = itemOf(this, n).id;
  assert.ok(db515(this).started.includes(id), `no cell started for item ${n}`);
  const r = await stateAt(this, n);
  assert.deepEqual(r, { state: "InProgress", next_stage: stage }, `item ${n} is ${r.state} at ${r.next_stage}`);
});

Then(re(`the owner is asked no question about item ([0-9]+)`), long, async function (n: string) {
  const id = itemOf(this, n).id;
  const questions = (await pool().query<{ body: string }>("select body from question where item_id = $1", [id])).rows;
  assert.deepEqual(questions.map((q) => q.body), [], `item ${n} was asked a question`);
  const asking = (await pool().query<{ payload: unknown }>(
    "select payload from event where item_id = $1 and kind = 'transition' and payload ? 'question'", [id])).rows;
  assert.deepEqual(asking.map((r) => r.payload), [], `a transition of item ${n} asks a question`);
});
