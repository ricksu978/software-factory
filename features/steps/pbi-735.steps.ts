// Step definitions for features/pbi-735-lend-pr-slot-while-ci-runs.feature.
//
// Every scenario runs on PBI 711's harness, whose hooks also run for @pbi-735: PBI 89's control plane on PBI 4's test
// database, with a fake board and a fake repo host, the real scheduler ticking on the real clock with a launcher that
// records each cell it starts, and the cell API on that same control plane. PBI 711's steps set up the WIP policy, the
// items with an open factory PR, CI running on a PR's head (PBI 515), new items and items part-way through their run,
// and read the items' states, the cells started and the renewals. PBI 562's steps set up item 480's merge into main and
// the standing break whose bug item a later step sets up, through its BeforeStep and AfterStep, which also run for
// @pbi-735. PBI 105's `item "BUG" is Queued` sets up that item on PBI 89's board here, through `itemIs`.
//
// The contract these steps set up, which the code reads:
// - Claim order is the scheduler's own (src/store/items.ts). "In that claim order" reorders the named items' board
//   ranks, keeping the places every other item holds. An item "next in line" has priority 1 and comes first on the
//   board, so no Queued item but a PR item or a standing break's bug item is claimed before it. An item "next in line
//   after" it has the priority it's given and the board place right after it.
// - "The cell started for item X" is the cell the scheduler started for X, named on X's open run (`run.execution_name`).
//   Its renewal goes through the real cell API. A renewal that tells the cell to end its claim at the next stage
//   boundary is the one a drain gives (PBI 379): `stop: false` with `restarting: true`. When no cell was started for X,
//   nothing renews, and "that renewal" is missing for the Thens to find.
// - A cell that runs a stage is the real cell engine with PBI 18's scripted agent, through PBI 301's runAsCell, whose
//   lease, stage and release calls go to the real cell API as the cell the scheduler started. It checks its lease at
//   the stage boundary, and ends its claim there when the lease answer says so. Its PR call goes to a fake and opens
//   nothing on the repo host; a PR that opened is one the cell asked for, or one on the repo host for the item's branch,
//   or one recorded on its run.
// - An open factory PR is PBI 711's: a PR recorded on an open run, on a `factory/` branch, open on the repo host.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { cellRun, renew } from "./pbi-140.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p265, inState, itemOf, newItem, orderBoard } from "./pbi-265.steps.ts";
import { finished, ranStage, runAsCell } from "./pbi-301.steps.ts";
import { run, setPriority, stages } from "./pbi-320.steps.ts";
import { ctx as p515, host, repo } from "./pbi-515-db.steps.ts";
import { ctx as p562 } from "./pbi-562.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const REPO = "octo/repo";
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;

type Answer = { status: number; body: Record<string, any> };

type Ctx = {
  /** The last renewal a step made, or the item no cell was started for, so nothing renewed. */
  renewal?: { cell: string; answer: Answer } | { item: string; missing: true };
  /** The cell the last runAsCell ran as, and the item it ran for. */
  ran?: { cell: string; item: string };
};

function ctx(world: object): Ctx {
  const w = world as { pbi735?: Ctx };
  w.pbi735 ??= {};
  return w.pbi735;
}

/** The stages a run has passed when it resumes from each stage, as PBI 711's are. */
const PASSED: Record<string, string[]> = {
  green: ["understand", "specify", "sign-off", "red"],
  "self-review": ["understand", "specify", "sign-off", "red", "green"],
  "open-pr": ["understand", "specify", "sign-off", "red", "green", "self-review"],
};

Before({ tags: "@pbi-735", ...long }, function ({ pickle }) {
  // PBI 562's standing break links its bug item once a later step sets it up, which it reads from the scenario's steps.
  p562(this).steps = pickle.steps.map((s) => s.text);
  // PBI 105's `item "BUG" is Queued` sets up the item on PBI 89's board, as PBI 265's scenarios do.
  (this as { itemIs?: (name: string, state: string) => Promise<void> }).itemIs = (name, state) => inState(this, name, state);
});

// ---- claim order ----

/** Gives the named items, in that order, the board places they hold between them; every other item keeps its place. */
async function inClaimOrder(world: object, order: string[]): Promise<void> {
  const all = [...p265(world).items.entries()].sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  for (const name of order) assert.ok(all.includes(name), `no item "${name}" was set up`);
  const named = new Set(order);
  const queue = [...order];
  await orderBoard(world, all.map((n) => (named.has(n) ? queue.shift()! : n)));
}

Given(re(`items "([^"]+)" and "([^"]+)" are in that claim order`), long, async function (a: string, b: string) {
  await inClaimOrder(this, [a, b]);
});

Given(re(`items "([^"]+)", "([^"]+)" and "([^"]+)" are in that claim order`), long, async function (a: string, b: string, c: string) {
  await inClaimOrder(this, [a, b, c]);
});

/** Puts `name` on the board right after `after`, and every item after `after` one place further down. */
async function rightAfter(world: object, name: string, after: string): Promise<void> {
  const all = [...p265(world).items.entries()].sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n).filter((n) => n !== name);
  const at = all.indexOf(after);
  assert.ok(at >= 0, `no item "${after}" was set up`);
  await orderBoard(world, [...all.slice(0, at + 1), name, ...all.slice(at + 1)]);
}

async function partWay(world: object, name: string, stage: string): Promise<void> {
  const passed = PASSED[stage];
  assert.ok(passed, `no run resumes from "${stage}" here`);
  await repo(world);
  const id = await newItem(world, name, "Queued");
  const runId = await run(id, stage);
  p515(world).runs.set(name, runId);
  await stages(runId, passed);
}

Given(re(`item "([^"]+)" is Queued with its run part-way through, resuming from "([^"]+)", and next in line`), long, async function (name: string, stage: string) {
  await partWay(this, name, stage);
  await setPriority(this, name, 1);
  const others = [...p265(this).items.entries()].filter(([n]) => n !== name).sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  await orderBoard(this, [name, ...others]);
});

Given(re(`item "([^"]+)" is new and Queued, has priority (\\d+), and is next in line after "([^"]+)"`), long, async function (name: string, p: string, after: string) {
  await repo(this);
  await newItem(this, name, "Queued");
  await setPriority(this, name, Number(p));
  await rightAfter(this, name, after);
});

Given(re(`item "([^"]+)" is new and Queued, and the only other Queued item`), long, async function (name: string) {
  await repo(this);
  await newItem(this, name, "Queued");
  const queued = (await pool().query<{ id: string }>("select id from item where state = 'Queued'")).rows.map((r) => r.id);
  const items = p17(this).items;
  const named = queued.map((id) => Object.entries(items).find(([, v]) => v === id)?.[0] ?? id);
  assert.equal(named.length, 2, `the Queued items are ${JSON.stringify(named)}`);
  assert.ok(named.includes(name), `item "${name}" isn't Queued`);
});

// ---- the cell the scheduler started ----

/** The cell the scheduler started for the item, or null when it started none. */
async function cellFor(world: object, name: string): Promise<string | null> {
  const id = itemOf(world, name).id;
  if (!p515(world).started.includes(id)) return null;
  const r = await pool().query<{ execution_name: string | null }>(
    "select execution_name from run where item_id = $1 and ended_at is null order by started_at desc limit 1", [id]);
  return r.rows[0]?.execution_name ?? null;
}

async function startedCell(world: object, name: string): Promise<string> {
  const cell = await cellFor(world, name);
  assert.ok(cell, `no cell was started for item "${name}"`);
  return cell;
}

When(re(`the cell started for item "([^"]+)" renews its lease`), long, async function (name: string) {
  const cell = await cellFor(this, name);
  // With no cell started for the item, nothing renews: the Thens find no renewal, and say so.
  ctx(this).renewal = cell ? { cell, answer: await renew(this, cell) } : { item: name, missing: true };
});

function thatRenewal(world: object): { cell: string; answer: Answer } {
  const r = ctx(world).renewal;
  assert.ok(r, "no cell renewed its lease");
  assert.ok(!("missing" in r), `nothing renewed: no cell was started for item "${"item" in r ? r.item : ""}"`);
  assert.equal(r.answer.status, 200, `${r.cell}'s renewal wasn't answered: ${JSON.stringify(r.answer)}`);
  return r;
}

const endsAtBoundary = (a: Answer) => a.body.restarting === true;

Then(re(`that renewal tells the cell to carry on`), function () {
  const r = thatRenewal(this);
  assert.equal(r.answer.body.stop, false, `${r.cell}'s renewal told it to stop: ${JSON.stringify(r.answer.body)}`);
});

Then(re(`that renewal tells the cell to end its claim at the next stage boundary`), function () {
  const r = thatRenewal(this);
  assert.ok(endsAtBoundary(r.answer), `${r.cell}'s renewal doesn't tell it to end its claim at the next stage boundary: ${JSON.stringify(r.answer.body)}`);
});

Then(re(`that renewal doesn't tell the cell to end its claim at the next stage boundary`), function () {
  const r = thatRenewal(this);
  assert.ok(!endsAtBoundary(r.answer), `${r.cell}'s renewal tells it to end its claim at the next stage boundary: ${JSON.stringify(r.answer.body)}`);
});

// ---- the cell runs a stage ----

/** The calls the cell made after its report that `stage` passed. */
function afterPassed(world: object, stage: string) {
  const p = finished(world);
  const passed = p.calls.findIndex((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status === "passed");
  assert.ok(passed >= 0, `the cell didn't report ${stage} passed`);
  return { p, after: p.calls.slice(passed + 1) };
}

When(re(`green passes and the cell started for item "([^"]+)" ends its claim at the stage boundary`), long, async function (name: string) {
  const cell = await startedCell(this, name);
  ctx(this).ran = { cell, item: name };
  await runAsCell(this, cell);
  ranStage(this, "green");
  assert.ok(afterPassed(this, "green").after.some((x) => x.route === "/release"), `${cell} didn't end its claim after green`);
});

When(re(`self-review passes in the cell started for item "([^"]+)"`), long, async function (name: string) {
  const cell = await startedCell(this, name);
  ctx(this).ran = { cell, item: name };
  await runAsCell(this, cell);
  ranStage(this, "self-review");
});

Then(re(`that cell ends its claim at the stage boundary`), function () {
  const ran = ctx(this).ran;
  assert.ok(ran, "no cell ran a stage");
  const { after } = afterPassed(this, "self-review");
  const next = after.find((x) => x.route === "/stage" && x.body.status === "started");
  assert.equal(next, undefined, `${ran.cell} started ${next?.body.stageId} after self-review instead of ending its claim`);
  assert.ok(after.some((x) => x.route === "/release"), `${ran.cell} didn't end its claim after self-review`);
});

Then(re(`no PR has opened for item "([^"]+)"`), long, async function (name: string) {
  const it = itemOf(this, name);
  const ran = ctx(this).ran;
  if (ran?.item === name) {
    const asked = finished(this).calls.filter((x) => x.route === "/pr");
    assert.deepEqual(asked.map((x) => x.body), [], `the cell for item "${name}" asked for a PR`);
  }
  const onHost = host(this).prs.filter((p) => p.repo === REPO && p.branch.startsWith(`factory/pbi-${it.ext}-`));
  assert.deepEqual(onHost.map((p) => p.number), [], `item "${name}" has a PR on the repo host`);
  const recorded = await pool().query("select pr_number from run where item_id = $1 and pr_number is not null", [it.id]);
  assert.equal(recorded.rowCount, 0, `item "${name}"'s run records a PR`);
});

Then(re(`the factory has (\\d+) open factory PRs`), long, async function (n: string) {
  const runs = (await pool().query<{ pr_number: number; branch: string }>(
    "select pr_number, branch from run where ended_at is null and pr_number is not null and branch like 'factory/%'")).rows;
  const open = runs.filter((r) => host(this).prs.some((p) => p.repo === REPO && p.number === r.pr_number && p.open && !p.merged));
  assert.equal(open.length, Number(n), `the open factory PRs are ${JSON.stringify(open)}`);
});
