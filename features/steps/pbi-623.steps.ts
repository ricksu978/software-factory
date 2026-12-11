// Step definitions for features/pbi-623-answered-item-in-production-line-claim-order.feature.
//
// Every scenario runs on PBI 430's set-up, as PBI 329's do: PBI 89's control plane, its real handlers on a free port, on
// PBI 4's test database, with a fake board and a fake repo host, signed in as PBI 265's operator, with a WIP limit of 1
// and a review capacity of 10. PBI 430's Before and After take these scenarios too. PBI 320's priorities, final-stage
// items and poll, PBI 494's item whose address claim ended at a boundary, PBI 265's "the operator opens Floor before the
// scheduler ticks", PBI 140's "the operator opens Floor", PBI 337's "the operator opens Floor again", PBI 329's product
// owner, busy cells, claim and GET /v1/floor, and PBI 430's readers of Floor's lists and the API's answer are reused.
// The items are named by letter, as PBI 320's are, each an issue on the board below the ones before it.
//
// The contract these steps set up, which the code reads:
// - An item "waiting on the owner" is one PBI 430's `asking` sets up: SignOff with an open sign_off question, its open
//   run at sign-off, or NeedsInput with an open needs_input question, its open run at green, asked an hour ago.
// - The owner approves, sends back or answers through the item page's forms, which send the API's
//   POST /v1/items/{id}/decisions with `kind` approve, changes or answer (PBI 329's `decide`).
// - "Its issue was opened on D" is the board item's `createdAt` and the factory's `issue_created_at`, as a poll copies.
// - Time passing moves the scenario's past back: every question's, event's and stage attempt's time is that much older.
// - The factory asking something new is a newer open needs_input question on the item.
// - The waiting brake is on when the items waiting on a person reach the review capacity, `wip_policy.review_capacity`.
// - `item "S" is InProgress` reads the state of an item a step before set up, rather than setting up another one.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { ctx as p265, fetchPage, inState, itemOf, newItem, poll, seedBoard } from "./pbi-265.steps.ts";
import { floorModule, parse } from "./pbi-279.steps.ts";
import { setPriority } from "./pbi-320.steps.ts";
import { decide } from "./pbi-329.steps.ts";
import { anHourAgo, answerList, asking, ctx as p430, floorOf, listed, listsInOrder, nameOf, readAnswer, rows, rowFor } from "./pbi-430.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const LINE = "Production Line";
const QUOTED = `((?:"[^"]+"(?:, | and )?)+)`;
const quoted = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

Before({ tags: "@pbi-623", ...long }, async function () {
  const w = this as { itemIs?: (name: string, state: string) => Promise<void> };
  // PBI 105's `item "A" is <State>` sets up an item. Here, once a step before set the item up, it reads its state.
  const setUp = w.itemIs;
  w.itemIs = async (name, state) => {
    if (!p265(this).items.has(name)) return setUp ? setUp(name, state) : inState(this, name, state);
    const got = (await pool().query<{ state: string }>("select state from item where id = $1", [itemOf(this, name).id])).rows[0]?.state;
    assert.equal(got, state, `item "${name}" is ${got}`);
  };
});

// ---- items ----

/** Puts the issue's creation time on the board and in the factory, as a poll copies it. */
async function openedOn(world: object, name: string, day: string): Promise<void> {
  const it = itemOf(world, name);
  const created = new Date(`${day}T09:00:00Z`);
  assert.ok(!Number.isNaN(created.getTime()), `"${day}" isn't a day`);
  const fi = await p89(world).fake!.adapter.getItem(it.ext);
  await seedBoard(world, name, it.ext, it.rank, { ...fi, createdAt: created.toISOString() });
  await pool().query("update item set issue_created_at = $2 where id = $1", [it.id, created]);
}

/** An item in SignOff or NeedsInput, waiting on the owner's sign-off or answer, asked an hour ago. */
async function waitingOnOwner(world: object, name: string, state: string): Promise<void> {
  if (state === "SignOff") await asking(world, name, "sign_off", [anHourAgo(world)], "Sign off the scenarios");
  else await asking(world, name, "needs_input", [anHourAgo(world)], "Which way?");
}

Given(re(`item "([^"]+)" is in (SignOff|NeedsInput), waiting on the owner(?:'s sign-off of its scenarios|'s answer to a question)?(?:, and has priority (\\d+))?`),
  async function (name: string, state: string, p?: string) {
    await waitingOnOwner(this, name, state);
    if (p !== undefined) await setPriority(this, name, Number(p));
  });

Given(re(`item "([^"]+)" is in SignOff, waiting on the owner's sign-off of its scenarios, has priority (\\d+), and its issue was opened on "([^"]+)"`),
  async function (name: string, p: string, day: string) {
    await waitingOnOwner(this, name, "SignOff");
    await setPriority(this, name, Number(p));
    await openedOn(this, name, day);
  });

Given(re(`item "([^"]+)" is Queued, has priority (\\d+), and its issue was opened on "([^"]+)"`), async function (name: string, p: string, day: string) {
  await newItem(this, name, "Queued");
  await setPriority(this, name, Number(p));
  await openedOn(this, name, day);
});

Given(re(`(\\d+) other items are Queued, each with priority (\\d+)`), async function (n: string, p: string) {
  for (let i = 1; i <= Number(n); i++) {
    await newItem(this, `other ${i}`, "Queued");
    await setPriority(this, `other ${i}`, Number(p));
  }
});

Given(re(`item "([^"]+)" is Queued with no stage behind it`), async function (name: string) {
  // No open run, so nothing has run for it yet, and the waiting brake holds it back.
  await newItem(this, name, "Queued");
});

Given(re(`the factory's review capacity is (\\d+)`), async function (n: string) {
  await pool().query("update wip_policy set review_capacity = $1", [Number(n)]);
});

// ---- the owner's decisions ----

When(re(`"([^"]+)" approves the scenarios of item "([^"]+)"`), long, async function (login: string, name: string) {
  await decide(this, login, name, "approve", "");
});

When(re(`"([^"]+)" sends back the scenarios with changes for item "([^"]+)"`), long, async function (login: string, name: string) {
  await decide(this, login, name, "changes", "Cover the empty list too");
});

When(re(`"([^"]+)" answers the question of item "([^"]+)"`), long, async function (login: string, name: string) {
  await decide(this, login, name, "answer", "Go ahead");
});

When(re(`the factory asks item "([^"]+)" a new question`), async function (name: string) {
  await pool().query("insert into question (item_id, kind, body, asked_at) values ($1, 'needs_input', 'And the header row?', now())", [itemOf(this, name).id]);
});

// ---- time ----

/** Moves the scenario's past back by `ms`, as if that much time had passed since. */
async function passes(ms: number): Promise<void> {
  const by = `${ms} milliseconds`;
  await pool().query(`update question set asked_at = asked_at - $1::interval, answered_at = answered_at - $1::interval,
    closed_at = closed_at - $1::interval`, [by]);
  await pool().query("update event set at = at - $1::interval", [by]);
  await pool().query("update stage_run set started_at = started_at - $1::interval, ended_at = ended_at - $1::interval", [by]);
}

When(re(`an hour passes`), async function () {
  await passes(3_600_000);
});

When(re(`(\\d+) minutes pass and the poller reads the board`), long, async function (n: string) {
  await passes(Number(n) * 60_000);
  await poll(this);
});

// ---- opening Floor ----

When(re(`the operator opens the SPA's Floor before the scheduler ticks`), long, async function () {
  const data = await readAnswer(this);
  const { Floor } = await floorModule();
  p430(this).spa = parse(renderToString(createElement(Floor, { data, zone: "UTC", now: new Date() })));
});

Given(re(`the operator has opened Floor and seen item "([^"]+)" in "Production Line"`), long, async function (name: string) {
  const c = p89(this);
  p430(this).spa = undefined;
  c.html = await fetchPage(this, "/", c.login!);
  c.status = 200;
  // What the operator saw is kept for the Thens: the row, when Floor listed it.
  seen.set(this, listed(this, LINE).includes(name));
});

const seen = new WeakMap<object, boolean>();

// ---- what Floor shows ----

Then(re(`the SPA's "Production Line" lists ${QUOTED}, in that order`), function (list: string) {
  assert.equal(floorOf(this).kind, "spa", "the SPA's Floor isn't open");
  listsInOrder(this, LINE, quoted(list));
});

Then(re(`the answer's "Production Line" lists ${QUOTED}, in that order`), function (list: string) {
  const want = quoted(list);
  const got = answerList(this, LINE).map((r) => nameOf(this, r.id));
  for (const n of want) assert.ok(got.includes(n), `the answer's "${LINE}" doesn't hold item ${n}: it holds ${got.join(", ") || "nothing"}`);
  assert.deepEqual(got.filter((n) => want.includes(n)), want, `the answer's "${LINE}" holds them in another order`);
});

Then(re(`the first two rows of "Production Line" are "([^"]+)", then "([^"]+)"`), function (a: string, b: string) {
  const got = listed(this, LINE);
  assert.deepEqual(got.slice(0, 2), [a, b], `"${LINE}" begins ${got.slice(0, 2).join(", ")}: ${got.join(", ")}`);
});

Then(re(`item "([^"]+)"'s row in "Production Line" reads "([^"]+)"`), function (name: string, what: string) {
  const r = rowFor(this, LINE, name);
  assert.ok(r.text.includes(what), `item "${name}"'s row in "${LINE}" doesn't read "${what}": ${r.text}`);
});

Then(re(`item "([^"]+)"'s row in "Production Line" doesn't read "([^"]+)"`), function (name: string, what: string) {
  const r = rowFor(this, LINE, name);
  assert.ok(!r.text.includes(what), `item "${name}"'s row in "${LINE}" reads "${what}": ${r.text}`);
});

Then(re(`"Production Line" lists item "([^"]+)" once, as in progress at stage "([^"]+)"`), function (name: string, stage: string) {
  assert.equal(seen.get(this), true, `Floor didn't list item "${name}" in "${LINE}" before the claim`);
  const id = itemOf(this, name).id;
  const mine = rows(this, LINE).filter((r) => r.id === id);
  assert.equal(mine.length, 1, `"${LINE}" lists item "${name}" ${mine.length} times: ${listed(this, LINE).join(", ")}`);
  assert.match(mine[0].text, /\bInProgress\b/, `item "${name}"'s row isn't in progress: ${mine[0].text}`);
  assert.match(mine[0].text, new RegExp(`\\b${stage}\\b`), `item "${name}"'s row isn't at stage "${stage}": ${mine[0].text}`);
});
