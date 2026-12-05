// Step definitions for features/pbi-494-address-claim-ends-after-green-stays-final-stage.feature.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, set up
// as PBI 320's scenarios set theirs up. PBI 265's, PBI 320's, PBI 378's, PBI 430's and PBI 140's items, priorities,
// final-stage items, "bug" labels, dependencies, board order, polls, ticks, Floor, Production Line and Run detail steps
// are reused.
//
// The contract these steps set up, which the code reads:
// - An item whose address claim ended after <stage> passed is Queued, holds no lease, and its open run has an open PR
//   on the repo host. The run passed every stage up to pr-review, then address, then, on the pass back to Green that a
//   CI failure on address's commit sent it on, green and the stages up to <stage>, each a new attempt. Its next_stage
//   is the stage after <stage>, as stageAfter (src/config/sop.ts) leaves it: self-review after green, open-pr after
//   self-review, and open-pr still after open-pr.
// - An item at <stage> before its PR first opened has an open run with no PR, which passed the stages before <stage>,
//   with next_stage at <stage>. Queued, it holds no lease. InProgress, it holds the scheduler's lease and has a started
//   attempt at <stage>.
// - Run detail says `final-stage` for a final-stage item, and `final-stage because #E depends on it` for one in the
//   group only because of the dependent #E, as PBI 320's item page does. A Run detail whose item isn't final-stage
//   doesn't have the word "final-stage" in it.
import { After, Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { text } from "./pbi-175.steps.ts";
import { ctx as p265, inState, itemOf, newItem, openItem, orderBoard } from "./pbi-265.steps.ts";
import { lease, openPr, run, SO_FAR, setPriority, stages } from "./pbi-320.steps.ts";
import { carriesBug } from "./pbi-378.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ref = (world: object, name: string) => `#${itemOf(world, name).ext}`;
const finalStageIn = (t: string) => /\bfinal-stage\b/i.test(t);

Before({ tags: "@pbi-494", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  p89(this).runTick = async (once) => {
    await once();
  };
  (this as { itemIs?: (name: string, state: string) => Promise<void> }).itemIs = (name, state) => inState(this, name, state);
  (this as { finishKeepsSlotFree?: boolean }).finishKeepsSlotFree = true;
  p17(this).ticked = true;
  // PBI 17's waiting items ask their questions an hour before this, so none times out on a tick.
  p17(this).now = new Date();
});

After({ tags: "@pbi-494", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- the stages ----

const BUILD = ["red", "green", "self-review", "open-pr"] as const;
type Build = (typeof BUILD)[number];
const STAGE = `(${BUILD.join("|")})`;
const PASSED = `(green|self-review|open-pr)`;

/** The stages a first claim passes before `stage`, from understand on. */
function before(stage: Build): string[] {
  return SO_FAR.slice(0, SO_FAR.indexOf(stage));
}

/** The run's next_stage once `stage` passed on the pass back to Green: stageAfter's, and open-pr still after open-pr. */
const after = (stage: string) => (stage === "green" ? "self-review" : "open-pr");

async function firstOnBoard(world: object, name: string): Promise<void> {
  const items = p265(world).items;
  const others = [...items.entries()].filter(([n]) => n !== name).sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  await orderBoard(world, [name, ...others]);
}

// ---- items ----

/** An item with an open PR whose address claim ended at the boundary after `stage` passed, waiting in Queued. */
async function addressClaimEnded(world: object, name: string, stage: string): Promise<void> {
  const id = await newItem(world, name, "Queued");
  const runId = await run(id, after(stage));
  const back = BUILD.slice(BUILD.indexOf("green"), BUILD.indexOf(stage as Build) + 1);
  await stages(runId, [...SO_FAR, "address", ...back]);
  await openPr(world, name, runId);
}

Given(re(`item "([^"]+)" has an open PR, its address claim ended after ${PASSED} passed, and it waits in Queued(?: with priority (\\d+))?`), async function (name: string, stage: string, p?: string) {
  await addressClaimEnded(this, name, stage);
  if (p !== undefined) await setPriority(this, name, Number(p));
});

/** An item at `stage` of its first claim, with no PR opened yet. */
async function beforePr(world: object, name: string, stage: Build, state: "Queued" | "InProgress"): Promise<void> {
  const id = await newItem(world, name, state);
  const runId = await run(id, stage);
  await stages(runId, before(stage), state === "InProgress" ? stage : null);
  if (state === "InProgress") await lease(id);
}

Given(re(`item "([^"]+)" is Queued at ${STAGE} before its PR first opened, has priority (\\d+), and is first on the board`), async function (name: string, stage: Build, p: string) {
  await beforePr(this, name, stage, "Queued");
  await setPriority(this, name, Number(p));
  await firstOnBoard(this, name);
});

Given(re(`item "([^"]+)" is InProgress at ${STAGE} before its PR first opened`), async function (name: string, stage: Build) {
  await beforePr(this, name, stage, "InProgress");
});

Given(re(`item "([^"]+)" is in NeedsInput with its question answered, has priority (\\d+), and is first on the board`), async function (name: string, p: string) {
  await inState(this, name, "in NeedsInput with its question answered");
  await setPriority(this, name, Number(p));
  await firstOnBoard(this, name);
});

Given(re(`item "([^"]+)" is Queued, has priority (\\d+), carries the "bug" label, and is first on the board`), async function (name: string, p: string) {
  await newItem(this, name, "Queued");
  await setPriority(this, name, Number(p));
  await carriesBug(this, name);
  await firstOnBoard(this, name);
});

// ---- Run detail ----

/** The Run detail the operator last opened, through PBI 140's "the operator opens item's Run detail". */
function runDetail(world: object, name: string): string {
  const c = p89(world);
  assert.equal(c.status, 200, `item "${name}"'s Run detail didn't open: ${String(c.html).slice(0, 300)}`);
  assert.equal((c.json as { item?: { id?: string } } | undefined)?.item?.id, itemOf(world, name).id, `the Run detail open isn't item "${name}"'s`);
  return text(c.html!);
}

Then(re(`Run detail shows item "([^"]+)" is final-stage`), function (name: string) {
  const t = runDetail(this, name);
  assert.ok(finalStageIn(t), `item "${name}"'s Run detail doesn't show it as final-stage: ${t.slice(0, 400)}`);
});

Then(re(`Run detail shows item "([^"]+)" is final-stage because item "([^"]+)" depends on it`), function (name: string, dependent: string) {
  const t = runDetail(this, name);
  const because = new RegExp(`\\bfinal-stage because ${escape(ref(this, dependent))} depends on it\\b`, "i");
  assert.ok(because.test(t), `item "${name}"'s Run detail doesn't show it's final-stage because item "${dependent}" depends on it: ${t.slice(0, 400)}`);
});

Then(re(`item "([^"]+)"'s Run detail doesn't show it as final-stage`), async function (name: string) {
  const t = text(await openItem(this, name, p89(this).login!));
  assert.ok(!finalStageIn(t), `item "${name}"'s Run detail shows it as final-stage: ${t.slice(0, 400)}`);
});
