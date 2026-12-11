// Step definitions for features/pbi-337-floor-failed-list.feature.
//
// Every scenario runs PBI 89's control plane, its real handlers on a free port, on PBI 4's test database, with a fake
// board and a fake repo host, signed in as PBI 265's operator. PBI 430's items, its clock, its SPA Floor and its way of
// reading a Floor's lists are reused, and so are PBI 140's "the operator opens Floor", PBI 189's "the viewer's time zone
// is", PBI 168's "the factory holds item <n> in state" and PBI 440's "an operator re-queues item <n> with the reason",
// each handing its work to this file through a hook on the world. An item the feature names by number is that issue on
// the board: item 482 is issue #482.
//
// The clock is PBI 430's: the feature's "2026-11-27 12:00" UTC is the scenario's real start, and every time a step names
// is placed as far before it as the feature says. A time a Then names is read at that same shift, in the viewer's zone.
//
// A re-queue is the operator's requeue override, posted from the Controls as an operator would. "The operator opens
// Floor again" lets the scheduler tick once first, with no WIP slot so it starts no cell, as it does every few seconds
// between two loads of a page, and the tick applies the re-queue. The factory's re-check of a Failed item moves it to
// Accepted with the event "rechecked", as PBI 369's re-check does when the merge no longer counts as breaking main.
//
// The contract these steps set up, which the code reads:
// - Today's Floor and the SPA's Floor each show a list headed "Failed", a heading and what follows it up to the next
//   heading as high (PBI 279's sections), beside "Waiting on you" and "Production Line". Its rows are its outermost
//   list items and table rows that hold cells. A row is for the item its first link to a Run detail opens:
//   /items/{id} on today's Floor, /runs/{id} in the SPA, as in PBI 430's lists. Since PBI 283 the Floor the operator
//   opens is the SPA's too, drawn from the API's answer through the BFF.
// - A row shows the item's "#N" and its title, and the title is a link to the item's Run detail.
// - A row says when the item last went to Failed, as "YYYY-MM-DD HH:MM" in the viewer's time zone, and why: "ran out
//   of retries" (or the event's name, `retries_exhausted`) for a stage that ran out of retries, and "CI failed on its
//   merge to main" (or `dod_failed`) for a merge that failed CI on main.
// - With no Failed item, the list says "No item has failed".
// - The SPA's Floor reads the list from GET /v1/floor's answer, as web/src/api.ts's FloorData has it.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { localTime } from "../../src/http/format.ts";
import { fakeLauncher } from "../../src/scheduler/launcher.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { transitionItem } from "../../src/store/items.ts";
import { ctx as itemCtx } from "./pbi-131.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { all, section, text } from "./pbi-279.steps.ts";
import { fetchPage, inState, openRun, press } from "./pbi-265.steps.ts";
import { at, ctx as p430, failed, floorOf, idOf, listed, moved, nameOf, rowFor, rows, RUN_LINK, runLinks, type Row } from "./pbi-430.steps.ts";
import { CELL_SECRET, ctx as p89, headers } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const LIST = "Failed";
const REPO = "octo/repo";
const MERGE_SHA = "e3a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3";

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const nums = (list: string) => [...list.matchAll(/\d+/g)].map((m) => m[0]);

/** What a row says for each way an item fails. */
const WHY = {
  retries: { said: /\bran out of retries\b|\bretries_exhausted\b/i, label: "that a stage ran out of retries" },
  ci: { said: /\bCI failed on its merge to main\b|\bdod_failed\b/i, label: "that CI failed on its merge to main" },
};

// PBI 474's scenarios read the same "Failed" list with the same items, so they run on this set-up too.
Before({ tags: "@pbi-337 or @pbi-474", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 10, usage_paused_until = null");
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
  w.openFloor = () => openFloor(this);
  w.requeueItem = async (n: number, reason: string) => {
    await press(this, "requeue", String(n), reason);
    assert.equal(p89(this).status, 201, `the re-queue was turned down with ${p89(this).status}`);
  };
  w.holdsItemIn = async (n: number, state: string) => {
    const got = (await pool().query<{ state: string }>("select state from item where id = $1", [idOf(this, n)])).rows[0]?.state;
    assert.equal(got, state, `the factory holds item ${n} in state ${got}`);
  };
});

After({ tags: "@pbi-337 or @pbi-474", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- items ----

/** The viewer's time zone, as PBI 189's step set it, or UTC. */
const zoneOf = (world: object) => itemCtx(world).viewerZone ?? "UTC";

/** A Failed item with an open run, whose PR merged into `branch` as the factory recorded, or that has no merged PR. */
async function failedWithRun(world: object, n: string, event: string, merged: string | null): Promise<void> {
  const id = await failed(world, n, event, new Date(p430(world).start - 3_600_000));
  await openRun(id, "green");
  if (merged === null) return;
  assert.equal(merged, "main", `the factory's items merge into "main", not "${merged}"`);
  await pool().query("update run set pr_number = 57, pr_url = $2, merge_sha = $3 where item_id = $1",
    [id, `https://github.com/${REPO}/pull/57`, MERGE_SHA]);
}

Given(re(`item ([0-9]+) is Failed after the event "([^"]+)", and its PR didn't merge`), long, async function (n: string, event: string) {
  await failedWithRun(this, n, event, null);
});

Given(re(`item ([0-9]+) is Failed after the event "([^"]+)", and its PR merged into "([^"]+)"`), long, async function (n: string, event: string, branch: string) {
  await failedWithRun(this, n, event, branch);
});

Given(re(`an operator re-queued item ([0-9]+) at "([^"]+)" UTC`), long, async function (n: string, when: string) {
  const id = idOf(this, n);
  await moved(id, "Failed", "Queued", "requeued", at(this, when));
  await pool().query("update item set state = 'Queued' where id = $1", [id]);
});

Given(re(`item ([0-9]+) went to Failed again after the event "([^"]+)" at "([^"]+)" UTC`), long, async function (n: string, event: string, when: string) {
  const id = idOf(this, n);
  const t = at(this, when);
  // The re-queued item was claimed again before it failed again.
  await moved(id, "Queued", "InProgress", "claimed", new Date(t.getTime() - 3_600_000));
  await moved(id, event === "dod_failed" ? "Accepted" : "InProgress", "Failed", event, t);
  await pool().query("update item set state = 'Failed' where id = $1", [id]);
});

When(re(`the factory re-checks item ([0-9]+) and finds its merge no longer counts as breaking main`), long, async function (n: string) {
  await withTx(pool(), (c) => transitionItem(c, idOf(this, n), "rechecked", { actor: "system", actorId: "scheduler" }));
});

// ---- opening Floor ----

/**
 * Opens Floor as the signed-in operator, in the viewer's time zone: since PBI 283 the SPA's Floor, drawn from the API's
 * answer read through the BFF.
 */
async function openFloor(world: object): Promise<void> {
  const c = p89(world);
  p430(world).spa = undefined;
  c.html = await fetchPage(world, "/", c.login!, zoneOf(world));
  c.status = 200;
}

/** The scheduler's tick, with no WIP slot, so it applies the operators' overrides and starts no cell. */
async function tickOnce(world: object): Promise<void> {
  const c = p89(world);
  await pool().query("update wip_policy set current_wip = 0");
  try {
    await tick({ pool: pool(), launcher: fakeLauncher(), now: new Date(), killFlag: false, repoHost: c.host!, backlogFor: () => c.fake!.adapter,
      secret: CELL_SECRET, controlUrl: "http://control.test", sopVersion: "0.1.0" });
  } finally {
    await pool().query("update wip_policy set current_wip = 1");
  }
}

Given(re(`the operator has opened Floor`), long, async function () {
  await openFloor(this);
  assert.equal(p89(this).status, 200, `Floor didn't open: ${String(p89(this).html).slice(0, 300)}`);
});

When(re(`the operator opens Floor again`), long, async function () {
  await tickOnce(this);
  await openFloor(this);
});

// ---- the "Failed" list ----

function failedList(world: object) {
  return section(floorOf(world).root, LIST);
}

const EMPTY = /\bno item has failed\b/i;

Then(re(`Floor shows a list headed "Failed"`), function () {
  assert.equal(floorOf(this).kind, "today", "the SPA's Floor is open, not today's");
  failedList(this);
});

Then(re(`the SPA's Floor shows a list headed "Failed"`), function () {
  assert.equal(floorOf(this).kind, "spa", "the SPA's Floor isn't open");
  failedList(this);
});

function saysEmpty(world: object): void {
  const t = text(failedList(world));
  assert.match(t, EMPTY, `"${LIST}" doesn't say no item has failed: ${t.slice(0, 300)}`);
}

Then(re(`Floor shows a list headed "Failed" that says no item has failed`), function () {
  assert.equal(floorOf(this).kind, "today", "the SPA's Floor is open, not today's");
  saysEmpty(this);
});

Then(re(`the SPA's Floor shows a list headed "Failed" that says no item has failed`), function () {
  assert.equal(floorOf(this).kind, "spa", "the SPA's Floor isn't open");
  saysEmpty(this);
});

Then(re(`the "Failed" list doesn't say no item has failed`), function () {
  const t = text(failedList(this));
  assert.doesNotMatch(t, EMPTY, `"${LIST}" says no item has failed: ${t.slice(0, 300)}`);
});

/** The "Failed" list's rows, read once Floor shows the list. */
function failedRows(world: object): Row[] {
  failedList(world);
  return rows(world, LIST);
}

function failedRow(world: object, n: string): Row {
  failedRows(world);
  return rowFor(world, LIST, n);
}

Then(re(`"Failed" lists item ([0-9]+) as "#([0-9]+)" with the title "([^"]+)"`), function (n: string, ref: string, title: string) {
  const r = failedRow(this, n);
  assert.ok(new RegExp(`#${ref}\\b`).test(r.text), `item ${n}'s row in "${LIST}" doesn't show "#${ref}": ${r.text}`);
  assert.ok(r.text.includes(title), `item ${n}'s row in "${LIST}" doesn't show the title "${title}": ${r.text}`);
});

Then(re(`the title "([^"]+)" in item ([0-9]+)'s row in "Failed" opens item ([0-9]+)'s Run detail`), function (title: string, n: string, opens: string) {
  const r = failedRow(this, n);
  const link = all(r.el).find((e) => e.tag === "a" && text(e).trim() === title);
  assert.ok(link, `item ${n}'s row in "${LIST}" has no link "${title}": ${r.text}`);
  const m = RUN_LINK.exec(link.attrs.href ?? "");
  assert.ok(m, `"${title}" links to ${link.attrs.href}, not to a Run detail`);
  assert.equal(nameOf(this, m[1]), opens, `"${title}" opens another item's Run detail`);
  assert.ok(runLinks(r.el).includes(link), `"${title}" isn't a Run detail link`);
});

Then(re(`"Failed" lists items? ([0-9]+(?:(?:, | and )[0-9]+)*), and no others`), function (ns: string) {
  failedRows(this);
  const got = listed(this, LIST);
  assert.deepEqual([...got].sort(), [...nums(ns)].sort(), `"${LIST}" lists ${got.join(", ") || "nothing"}`);
});

Then(re(`"Failed" lists item ([0-9]+)`), function (n: string) {
  failedRow(this, n);
});

Then(re(`"Failed" lists item ([0-9]+) once`), function (n: string) {
  failedRows(this);
  const got = listed(this, LIST);
  assert.equal(got.filter((x) => x === n).length, 1, `"${LIST}" doesn't list item ${n} once: it lists ${got.join(", ") || "nothing"}`);
});

Then(re(`"Failed" doesn't list item ([0-9]+)`), function (n: string) {
  failedRows(this);
  const got = listed(this, LIST);
  assert.ok(!got.includes(n), `"${LIST}" lists item ${n}`);
});

Then(re(`"Failed" lists no items`), function () {
  const got = failedRows(this);
  assert.equal(got.length, 0, `"${LIST}" lists ${got.map((r) => nameOf(this, r.id)).join(", ")}`);
});

// ---- what a row says ----

Then(re(`item ([0-9]+)'s row in "Failed" says it failed at (\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d)`), function (n: string, when: string) {
  const r = failedRow(this, n);
  // The feature's time is the viewer's, so it's read back to UTC at the feature's own date, then shifted to the
  // scenario's clock and shown in the viewer's zone, as the row shows it.
  const zone = zoneOf(this);
  const asUtc = Date.parse(`${when.replace(" ", "T")}:00Z`);
  const offset = Date.parse(`${localTime(new Date(asUtc), zone).replace(" ", "T")}:00Z`) - asUtc;
  const utc = new Date(asUtc - offset).toISOString().slice(0, 16).replace("T", " ");
  const want = localTime(at(this, utc), zone);
  assert.ok(r.text.includes(want), `item ${n}'s row in "${LIST}" doesn't say it failed at ${want} (the feature's ${when} in ${zone}): ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "Failed" says it failed because a stage ran out of retries`), function (n: string) {
  const r = failedRow(this, n);
  assert.match(r.text, WHY.retries.said, `item ${n}'s row in "${LIST}" doesn't say ${WHY.retries.label}: ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "Failed" says it failed because CI failed on its merge to main`), function (n: string) {
  const r = failedRow(this, n);
  assert.match(r.text, WHY.ci.said, `item ${n}'s row in "${LIST}" doesn't say ${WHY.ci.label}: ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "Failed" doesn't say a stage ran out of retries`), function (n: string) {
  const r = failedRow(this, n);
  assert.doesNotMatch(r.text, WHY.retries.said, `item ${n}'s row in "${LIST}" says ${WHY.retries.label}: ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "Failed" doesn't say CI failed on its merge to main`), function (n: string) {
  const r = failedRow(this, n);
  assert.doesNotMatch(r.text, WHY.ci.said, `item ${n}'s row in "${LIST}" says ${WHY.ci.label}: ${r.text}`);
});

