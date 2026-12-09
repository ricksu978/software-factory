// Step definitions for features/pbi-474-floor-failed-leaves-out-closed-issue.feature.
//
// Every scenario runs on PBI 337's set-up: PBI 89's control plane on PBI 4's test database, with a fake board and a
// fake repo host, signed in as PBI 265's operator, PBI 430's items, clock and Floors, and PBI 337's "Failed" list, its
// "the operator opens Floor again" and its re-queue. An item the feature names by number is that issue on the board:
// item 482 is issue #482.
//
// "The poller" is PBI 12's poller harness, the real pollOnce, on PBI 89's board and repo host, as PBI 562's scenarios
// have it. A person closing an issue closes it on the fake board. The fake board keeps no reason a closed issue was
// closed for, so "as completed" and "as not planned" each close it, and the factory treats both alike. Reopening the
// issue puts it back on the board open, as it was.
//
// The contract these steps set up, which the code reads:
// - A Failed item whose issue the board reads as closed isn't a row in Floor's "Failed" list, today's or the SPA's,
//   once a poll has read it. Reopened, it's a row again after the next poll, with when it last went to Failed and why.
// - An item that failed on main whose issue is closed isn't a row in "Waiting on you", and no row there shows
//   "Failed on main" for it.
import { BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as pollCtx } from "./pbi-12.steps.ts";
import { itemOf, seedBoard } from "./pbi-265.steps.ts";
import { at, failed, idOf, rowFor, rows, titled } from "./pbi-430.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const WAITING = "Waiting on you";
const FAILED_ON_MAIN = "Failed on main";

const re = (s: string) => new RegExp(`^${s}$`);

// PBI 12's "the poller runs once" polls PBI 89's board and repo host, which the Background has started by then.
BeforeStep({ tags: "@pbi-474" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the poller runs once") return;
  const control = p89(this);
  const poll = pollCtx(this);
  poll.fake = control.fake as never;
  poll.host = control.host as never;
  poll.sourceId = control.sourceId;
});

// ---- items and their issues ----

Given(re(`item ([0-9]+) "([^"]+)" went to Failed after the event "([^"]+)" at "([^"]+)" UTC`), long, async function (n: string, title: string, event: string, when: string) {
  const since = at(this, when);
  const id = await failed(this, n, event, since);
  await titled(this, n, title);
  const { rows: [item] } = await need().pool.query<{ state: string; title: string }>("select state, title from item where id = $1", [id]);
  assert.equal(item?.state, "Failed", `item ${n} isn't Failed`);
  assert.equal(item.title, title, `item ${n} isn't titled "${title}"`);
  const { rows: [last] } = await need().pool.query<{ at: Date; event: string }>(
    "select at, payload->>'event' as event from event where item_id = $1 and kind = 'transition' and payload->>'to' = 'Failed' order by at desc limit 1",
    [id],
  );
  assert.ok(last, `item ${n} has no move to Failed`);
  assert.equal(last.event, event, `item ${n} last went to Failed after "${last.event}", not "${event}"`);
  assert.equal(new Date(last.at).getTime(), since.getTime(), `item ${n} last went to Failed at ${new Date(last.at).toISOString()}, not ${since.toISOString()}`);
});

/** The item's issue as the board has it now. */
async function issueOf(world: object, n: string) {
  const fi = await p89(world).fake!.adapter.getItem(itemOf(world, n).ext);
  assert.ok(fi, `item ${n}'s issue isn't on the board`);
  return fi;
}

Given(re(`item ([0-9]+)'s issue is open`), async function (n: string) {
  assert.equal((await issueOf(this, n)).closed, false, `item ${n}'s issue is closed`);
});

When(re(`a person closes item ([0-9]+)'s issue as (completed|not planned)`), async function (n: string, _as: string) {
  // The fake board keeps no reason for a close: both close the issue.
  await p89(this).fake!.adapter.close(itemOf(this, n).ext);
  assert.equal((await issueOf(this, n)).closed, true, `item ${n}'s issue didn't close`);
});

When(re(`a person reopens item ([0-9]+)'s issue`), async function (n: string) {
  const it = itemOf(this, n);
  const fi = await issueOf(this, n);
  assert.equal(fi.closed, true, `item ${n}'s issue isn't closed`);
  await seedBoard(this, n, it.ext, it.rank, { ...fi, closed: false });
  assert.equal((await issueOf(this, n)).closed, false, `item ${n}'s issue didn't reopen`);
});

// ---- "Failed on main" in "Waiting on you" ----

Then(re(`item ([0-9]+)'s row in "Waiting on you" shows "Failed on main"`), function (n: string) {
  const r = rowFor(this, WAITING, n);
  assert.ok(r.text.includes(FAILED_ON_MAIN), `item ${n}'s row in "${WAITING}" doesn't show "${FAILED_ON_MAIN}": ${r.text}`);
});

Then(re(`no row in "Waiting on you" shows "Failed on main"(?: for item ([0-9]+))?`), function (n: string | null) {
  const id = n == null ? undefined : idOf(this, n);
  const showing = rows(this, WAITING).filter((r) => (id === undefined || r.id === id) && r.text.includes(FAILED_ON_MAIN));
  assert.equal(showing.length, 0, `"${WAITING}" has ${showing.length} row(s) showing "${FAILED_ON_MAIN}"${n ? ` for item ${n}` : ""}: ${showing.map((r) => r.text).join(" | ")}`);
});
