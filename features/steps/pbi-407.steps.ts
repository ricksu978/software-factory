// Step definitions for features/pbi-407-feature-change-request-on-floor-and-claim-keys.feature.
//
// Every scenario runs PBI 89's control plane, its real handlers on a free port, on PBI 4's test database, with a fake
// board and a fake repo host, signed in as PBI 265's operator, as PBI 430's scenarios do. PBI 430's numbered items, its
// clock and its way of reading Floor's two lists are reused, and so are PBI 320's final-stage items, priorities,
// dependencies, polls and its Floor and item page steps, PBI 265's board order and item pages, PBI 89's tick, PBI 140's
// "the operator opens Floor" and PBI 17's `item "A" is "Queued"`. PBI 366's `item "B" moved to FeatureChangeRequest 1
// hour ago` hands its work to this file through `movedToFeatureChangeRequest` on the world. An item the feature names by
// number is that issue on the board: item 48 is issue #48.
//
// The clock is PBI 430's: the scenario's real start is the feature's now, and a time a step names, "3 hours ago", is
// placed that far before it.
//
// The contract these steps set up, which the code reads:
// - An item gets to FeatureChangeRequest as PBI 364 moves it: an InProgress item whose open run at green, in the repo
//   octo/repo, asks to change a locked feature file through requestFeatureChange in src/store/feature-change.ts. When it
//   moved is the `at` of that transition event, which these steps set back to the time the scenario names.
// - The Product Owner approving the request is decideFeatureChange in src/control/decisions.ts by a product owner, with
//   a repo host that commits the proposed file. The item goes back to Queued.
// - A row in "Waiting on you" shows how long the item has waited as "waiting <n> <unit>", where "d" also reads as
//   "days" and "h" as "hours". An item in FeatureChangeRequest says it waits on "the Product Owner's decision on" its
//   (or the) "feature change request". A row that doesn't mention a feature change request has no "feature change
//   request" in its text, in any case.
// - An item shows on Floor once when exactly one row of "Waiting on you", "Production Line" and "Failed" is for it.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { decideFeatureChange } from "../../src/control/decisions.ts";
import type { FeatureChangeFile } from "../../src/core/feature-change.ts";
import { withTx } from "../../src/store/db.ts";
import { requestFeatureChange } from "../../src/store/feature-change.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { inState, itemOf } from "./pbi-265.steps.ts";
import { setPriority } from "./pbi-320.steps.ts";
import { asking, ctx as p430, floorOf, idOf, listed, openRunId, rowFor, rows, titled } from "./pbi-430.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "octo/repo";
const LOCKED = "features/pbi-407-orders.feature";
const BEFORE = "Feature: Orders\n  Scenario: An empty order\n    When a customer places an empty order\n    Then the order is refused\n";
const AFTER = BEFORE.replace("Then the order is refused", "Then the order is held for review");
const LOCK_SHA = "1ock000000000000000000000000000000000407";
const WAITING = "Waiting on you";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const AGO = `(\\d+) (hours?|days?) ago`;
const ms = (n: string, unit: string) => Number(n) * (unit.startsWith("day") ? DAY : HOUR);
const ago = (world: object, n: string, unit: string) => new Date(p430(world).start - ms(n, unit));

Before({ tags: "@pbi-407", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  const w = this as Record<string, unknown>;
  p430(this).start = Date.now();
  p89(this).runTick = async (once) => {
    await once();
  };
  w.itemIs = (name: string, state: string) => inState(this, name, state);
  w.extByName = true;
  w.finishKeepsSlotFree = true;
  w.floorTree = () => floorOf(this).root;
  w.controlEnv = { ...process.env };
  p17(this).ticked = true;
  p17(this).now = new Date();
  w.movedToFeatureChangeRequest = async (name: string, agoMs: number, title: string | undefined, approved: string | undefined) => {
    await featureChangeRequest(this, name, new Date(p430(this).start - agoMs), title);
    if (approved) await approve(this, name, approved);
  };
});

After({ tags: "@pbi-407", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- items ----

/** Moves item `name` from InProgress to FeatureChangeRequest as PBI 364's cell API does, at `at`. */
async function featureChangeRequest(world: object, name: string, at: Date, title?: string): Promise<string> {
  await inState(world, name, "InProgress");
  const id = idOf(world, name);
  const run = await openRunId(id);
  const ext = itemOf(world, name).ext;
  await pool().query(
    `update run set repo_id = (select id from repo where url = $2), branch = $3, features_lock_sha = $4, started_at = $5 where id = $1`,
    [run, `https://github.com/${REPO}`, `factory/pbi-${ext}-r1`, LOCK_SHA, new Date(at.getTime() - 2 * HOUR)],
  );
  const files: FeatureChangeFile[] = [{ path: LOCKED, reason: "An empty order is held, not refused", before: BEFORE, after: AFTER }];
  await withTx(pool(), (c) => requestFeatureChange(c, run, files));
  await pool().query(
    "update event set at = $2 where item_id = $1 and kind = 'transition' and payload->>'to' = 'FeatureChangeRequest'",
    [id, at],
  );
  await titled(world, name, title);
  return id;
}

/** The Product Owner approves item `name`'s request, which sends it to `expected`. */
async function approve(world: object, name: string, expected = "Queued"): Promise<void> {
  const id = idOf(world, name);
  const owner = (await pool().query<{ id: string }>(
    `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://unsigned.test/microsoft', 'pia', 'pia', 'viewer', true)
     on conflict (issuer, subject) do update set product_owner = true returning id`,
  )).rows[0].id;
  const outcome = await decideFeatureChange(
    { pool: pool(), repoHost: { commitFiles: async () => "a9900e0000000000000000000000000000000407" } },
    { itemId: id, userId: owner, kind: "approve", text: "", via: "comment" },
  );
  assert.equal(outcome, "applied", `the Product Owner's approval of item ${name}'s request was ${outcome}`);
  const state = (await pool().query<{ state: string }>("select state from item where id = $1", [id])).rows[0].state;
  assert.equal(state, expected, `item ${name} is ${state} after the approval`);
}

Given(re(`item ([0-9]+) "([^"]+)" moved to FeatureChangeRequest ${AGO}(, then the Product Owner approved the change and it is Queued)?`), long,
  async function (n: string, title: string, count: string, unit: string, approved?: string) {
    await featureChangeRequest(this, n, ago(this, count, unit), title);
    if (approved) await approve(this, n, "Queued");
  });

Given(re(`item "([^"]+)" moved to FeatureChangeRequest ${AGO} and has priority (\\d+)`), long, async function (name: string, count: string, unit: string, p: string) {
  await featureChangeRequest(this, name, ago(this, count, unit));
  await setPriority(this, name, Number(p));
});

Given(re(`item ([0-9]+) "([^"]+)" is in SignOff, waiting on the owner's sign-off since ${AGO}`), async function (n: string, title: string, count: string, unit: string) {
  await asking(this, n, "sign_off", [ago(this, count, unit)], "Sign off the scenarios");
  await titled(this, n, title);
});

Given(re(`item ([0-9]+) "([^"]+)" is in NeedsInput, waiting on a question asked ${AGO}`), async function (n: string, title: string, count: string, unit: string) {
  await asking(this, n, "needs_input", [ago(this, count, unit)], "Which way?");
  await titled(this, n, title);
});

Given(re(`item ([0-9]+) "([^"]+)" is InProgress in Green`), async function (n: string, title: string) {
  await inState(this, n, "InProgress");
  await pool().query("update run set next_stage = 'green' where id = $1", [await openRunId(idOf(this, n))]);
  await titled(this, n, title);
});

When(re(`the Product Owner approves item "([^"]+)"'s feature change request`), long, async function (name: string) {
  await approve(this, name, "Queued");
});

// ---- Floor ----

/** "3 h", "2 d", "2 days" or "45 min" as one form, so "d" reads as "days" and "h" as "hours". */
function waited(t: string): string {
  const m = /^(\d+)\s*(min|minutes?|h|hours?|d|days?)$/.exec(t.trim());
  assert.ok(m, `"${t}" isn't how long an item waited`);
  const unit = m[2].startsWith("min") ? "min" : m[2].startsWith("h") ? "h" : "d";
  return `${m[1]} ${unit}`;
}

Then(re(`item ([0-9]+)'s row in "(Waiting on you)" shows it has waited "([^"]+)"`), function (n: string, list: string, want: string) {
  const r = rowFor(this, list, n);
  const m = /\bwaiting (\d+\s*(?:min|minutes?|h|hours?|d|days?))\b/.exec(r.text);
  assert.ok(m, `item ${n}'s row in "${list}" doesn't show how long it has waited: ${r.text}`);
  assert.equal(waited(m[1]), waited(want), `item ${n}'s row in "${list}" shows it has waited "${m[1]}": ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "(Waiting on you)" says it waits on the Product Owner's decision on its feature change request`), function (n: string, list: string) {
  const r = rowFor(this, list, n);
  assert.ok(/\bProduct Owner's decision on (?:its|the) feature change request\b/i.test(r.text),
    `item ${n}'s row in "${list}" doesn't say it waits on the Product Owner's decision on its feature change request: ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "(Waiting on you)" doesn't mention a feature change request`), function (n: string, list: string) {
  const r = rowFor(this, list, n);
  assert.ok(!/feature change request/i.test(r.text), `item ${n}'s row in "${list}" mentions a feature change request: ${r.text}`);
});

Then(re(`item ([0-9]+) shows on Floor once, under "(Waiting on you)"`), function (n: string, list: string) {
  const id = idOf(this, n);
  const where = [WAITING, "Production Line", "Failed"].flatMap((l) => rows(this, l).filter((r) => r.id === id).map(() => l));
  assert.deepEqual(where, [list], `item ${n} shows on Floor under ${where.length ? where.map((l) => `"${l}"`).join(", ") : "no list"}: "${list}" lists ${listed(this, list).join(", ") || "nothing"}`);
});
