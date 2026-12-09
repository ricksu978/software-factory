// Step definitions for the @db scenarios of features/pbi-550-green-gate-on-ci.feature. The rest of the feature runs
// the cell engine, in pbi-550.steps.ts.
//
// These run PBI 515's scheduler harness (pbi-515-db.steps.ts), whose hooks run for @pbi-550 @db scenarios too: PBI 89's
// control plane on PBI 4's test database, a fake board and a fake repo host, the real scheduler on the scenario's clock
// with a launcher that records each cell it starts, and PBI 515's items, priorities, CI and Thens. On top of them:
//
// - An item "at green" is one whose open run resumes at green, having passed every stage before it, with no PR open:
//   Green's gate pushes its commit to the item's branch before any PR exists.
// - Green ending its claim while CI on its commit still runs is the contract of PBI 515 at Green: the cell reports its
//   green attempt to the cell API's POST /stage as `stopped`, with `ciPending: { sha, since }`, the commit and when
//   Green began waiting on it. "Item X's Green pushed H at T and ended its claim" is an item already left that way: its
//   last green attempt stopped at T, and its last transition the `ci_pending` one for H since T.
// - "Item X is Queued at green with priority N, waiting on CI for its pushed commit H, with no PR open" is that item,
//   begun 5 minutes before the scenario's clock, with the board priority N.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { call } from "./pbi-140.steps.ts";
import { itemOf, newItem } from "./pbi-265.steps.ts";
import { lease, run, setPriority, stages } from "./pbi-320.steps.ts";
import { BEFORE, ciRunning, ctx, now, repo, stateAt, utc, waitingOnCi } from "./pbi-515-db.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const MIN = 60_000;
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;

Given(re(`item "([^"]+)" is InProgress at green in a cell, holding the only WIP slot`), long, async function (name: string) {
  await repo(this);
  const id = await newItem(this, name, "InProgress");
  const runId = await run(id, "green");
  ctx(this).runs.set(name, runId);
  await stages(runId, BEFORE.green, "green");
  await lease(id);
  await pool().query("update run set execution_name = $2 where id = $1", [runId, `cell-${name}`]);
  const w = (await pool().query<{ current_wip: number; running: number }>(
    "select current_wip, (select count(*)::int from item where state = 'InProgress') as running from wip_policy limit 1",
  )).rows[0];
  assert.equal(w.running, w.current_wip, `item "${name}" doesn't hold the only WIP slot: ${w.running} running under a WIP of ${w.current_wip}`);
});

Given(re(`item "([^"]+)" is Queued at green with priority (\\d+), waiting on CI for its pushed commit "([^"]+)", with no PR open`), long,
  async function (name: string, p: string, sha: string) {
    await waitingOnCi(this, name, sha, "green", new Date(now(this).getTime() - 5 * MIN), false);
    await setPriority(this, name, Number(p));
  });

Given(re(`item "([^"]+)"'s Green pushed "([^"]+)" at "([^"]+)" UTC and ended its claim`), long, async function (name: string, sha: string, when: string) {
  await waitingOnCi(this, name, sha, "green", utc(when), false);
});

Given(re(`item "([^"]+)" is Queued at green`), long, async function (name: string) {
  const r = (await pool().query<{ state: string; next_stage: string | null }>(
    "select i.state, r.next_stage from item i left join run r on r.item_id = i.id and r.ended_at is null where i.id = $1", [itemOf(this, name).id],
  )).rows[0];
  assert.deepEqual(r, { state: "Queued", next_stage: "green" }, `item "${name}" isn't Queued at green`);
});

When(re(`item "([^"]+)"'s cell ends its claim because CI on Green's commit "([^"]+)" is still running`), long, async function (name: string, sha: string) {
  ciRunning(this, sha);
  const it = itemOf(this, name);
  const runId = ctx(this).runs.get(name);
  assert.ok(runId, `item "${name}" has no run`);
  const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [it.id])).rows[0].g;
  const since = new Date(Date.now() - 2 * MIN).toISOString();
  const r = await call(this, { runId, generation }, "POST", "stage", {
    stageId: "green", attempt: 1, status: "stopped", model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0,
    message: `CI on ${sha} is still running, so the claim ends until it finishes.`, ciPending: { sha, since },
  });
  assert.equal(r.status, 200, `the cell API answered ${r.status}: ${JSON.stringify(r.body)}`);
});

Then(re(`item "([^"]+)" is "([^"]+)" at green`), long, async function (name: string, state: string) {
  const r = await stateAt(this, name);
  assert.deepEqual(r, { state, next_stage: "green" }, `item "${name}" is ${r.state} at ${r.next_stage}`);
});
