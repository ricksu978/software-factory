// Step definitions for features/pbi-329-approved-or-answered-waits-for-a-cell.feature.
//
// Every scenario runs on PBI 430's set-up: PBI 89's control plane, its real handlers on a free port, on PBI 4's test
// database, with a fake board and a fake repo host, signed in as PBI 265's operator. PBI 430's Before and After take
// these scenarios too, so an item the feature names by number is that issue on the board, item 41 is issue #41, and
// PBI 430's items, its "Waiting on you" and "Production Line" readers and its GET /v1/floor reader are reused. "The
// operator opens Floor" is PBI 140's, which opens the SPA's Floor drawn from the orchestrator API (PBI 283).
//
// Nothing ticks the scheduler and no cell runs, so an approved or answered item stays where it is while a scenario
// reads it. Only "a cell is free and claims work" claims, through the store's own claimNext.
//
// The contract these steps set up, which the code reads:
// - The owner approves through the item page's sign-off form and a person answers through its answer form. Both send
//   the API's POST /v1/items/{id}/decisions, `kind` approve or answer with its `text`, and go through the real decision.
// - A question "asked at stage X" is the item's open run with `next_stage` X, as the stage that asks leaves it.
// - The item page is the SPA's Run detail, drawn from the API's GET /v1/items/{id}. Its state line is the first paragraph after its heading. It
//   "gives its state as X" when that line is X, or starts with X followed by a comma, a full stop or a space.
// - A row in a Floor list "reads X" when its text holds X.
// - A board status "the field map names" for a state is the backlog source's `field_map.statusFor` entry for it.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { withTx } from "../../src/store/db.ts";
import { claimNext } from "../../src/store/items.ts";
import { workOutbox } from "../../src/worker/outbox.ts";
import { ctx as p89, headers } from "./pbi-89.steps.ts";
import { ctx as p265, fetchPage, inState, itemOf } from "./pbi-265.steps.ts";
import { all, parse, text, type El } from "./pbi-279.steps.ts";
import { anHourAgo, asking, idOf, openRunId, readAnswer, rowFor, titled } from "./pbi-430.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const TITLE = `(?: "([^"]+)")?`;
const LIST_NAME = `"(Waiting on you|Production Line)"`;
/** The board statuses this feature's field map names. */
const STATUS_FOR: Record<string, string> = { SignOff: "Waiting for sign-off", NeedsInput: "Waiting for an answer" };

type Ctx = {
  /** The people signed in, by login, beyond PBI 265's operator. */
  people: Set<string>;
  /** The item page last opened, and the item it's for. */
  page?: { name: string; html: string };
  /** The outbox rows each item's last decision queued, by consumer. */
  queued: Map<string, string[]>;
  /** The last claim's outcome. */
  claim?: { itemId: string; runId: string } | null;
};

function ctx(world: object): Ctx {
  const w = world as { pbi329?: Ctx };
  w.pbi329 ??= { people: new Set(), queued: new Map() };
  return w.pbi329;
}

// ---- people ----

Given(re(`a product owner "([^"]+)" is signed in`), async function (login: string) {
  await pool().query(
    `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://unsigned.test/microsoft', $1, $1, 'viewer', true)
     on conflict (issuer, subject) do update set product_owner = true`,
    [login],
  );
  ctx(this).people.add(login);
});

// ---- items ----

/** Puts the item's open run at the stage its question was asked at, as the stage that asks leaves it. */
async function askedAt(world: object, n: string, stage: string): Promise<void> {
  await pool().query("update run set next_stage = $2 where id = $1", [await openRunId(idOf(world, n)), stage]);
}

Given(re(`item ([0-9]+)${TITLE} is in NeedsInput, waiting on (?:a question|the question "([^"]*)") asked at stage "([^"]+)"`),
  async function (n: string, title: string | undefined, q: string | undefined, stage: string) {
    await asking(this, n, "needs_input", [anHourAgo(this)], q ?? "Which way?");
    await titled(this, n, title);
    await askedAt(this, n, stage);
  });

Given(re(`item ([0-9]+)${TITLE} is in NeedsInput with (?:a|its) question (?:asked|answered) at stage "([^"]+)"(?: and answered)?`),
  long, async function (n: string, title: string | undefined, stage: string) {
    await asking(this, n, "needs_input", [anHourAgo(this)]);
    await titled(this, n, title);
    await askedAt(this, n, stage);
    await decide(this, "octo", n, "answer", "Go ahead");
  });

Given(re(`item ([0-9]+) is in SignOff with its sign-off approved`), long, async function (n: string) {
  // PBI 525 states it as a Then, of an item its scenario set up and approved: an item already set up is checked.
  if (p265(this).items.has(n)) {
    const id = idOf(this, n);
    const state = (await pool().query<{ state: string }>("select state from item where id = $1", [id])).rows[0]?.state;
    assert.equal(state, "SignOff", `item ${n} is in ${state}`);
    const q = (await pool().query<{ decision: string | null; open: boolean }>(
      `select decision, (answer is null and closed_at is null) as open from question where item_id = $1 and kind = 'sign_off'
       order by asked_at desc limit 1`, [id])).rows[0];
    assert.ok(q && !q.open && q.decision === "approve", `item ${n}'s sign-off question ${q ? (q.open ? "is still open" : `was decided ${q.decision}`) : "isn't there"}`);
    return;
  }
  await asking(this, n, "sign_off", [anHourAgo(this)], "Sign off the scenarios");
  await decide(this, ownerOf(this), n, "approve", "");
});

Given(re(`the factory asked item ([0-9]+) a newer question(?: "([^"]*)")? at stage "([^"]+)"`), async function (n: string, q: string | undefined, stage: string) {
  const id = idOf(this, n);
  await pool().query("insert into question (item_id, kind, body, asked_at) values ($1, 'needs_input', $2, now())", [id, q ?? "And the header row?"]);
  await askedAt(this, n, stage);
});

Given(re(`every cell is busy with another item`), async function () {
  // The WIP limit is 1 (PBI 430's set-up), and this item holds its one slot.
  await inState(this, "busy", "InProgress");
});

// ---- decisions ----

function ownerOf(world: object): string {
  const [owner] = ctx(world).people;
  assert.ok(owner, "no product owner is signed in");
  return owner;
}

/** Makes the decision through the item page's form, as `login`, and keeps the outbox rows it queued. */
async function decide(world: object, login: string, n: string, kind: "approve" | "answer", answer: string): Promise<void> {
  const c = p89(world);
  const id = idOf(world, n);
  const before = (await pool().query<{ seq: string }>("select seq::text from outbox where item_id = $1", [id])).rows.map((r) => r.seq);
  // The item page's Sign off and Answer forms send the decision to the API's POST /v1/items/{id}/decisions (PBI 283).
  const r = await fetch(`${c.origin}/v1/items/${id}/decisions`, {
    method: "POST", body: JSON.stringify({ kind, text: answer }),
    headers: { ...headers(login), "content-type": "application/json" },
  });
  const body = await r.text();
  assert.equal(r.status, 200, `the ${kind === "approve" ? "approval" : "answer"} was turned down with ${r.status}: ${body.slice(0, 300)}`);
  const rows = (await pool().query<{ seq: string; consumer: string }>("select seq::text, consumer from outbox where item_id = $1", [id])).rows;
  ctx(world).queued.set(n, rows.filter((x) => !before.includes(x.seq)).map((x) => x.consumer));
}

// Cucumber matches a step by its text alone, so these serve as both a Given and a When.
When(re(`"([^"]+)" approves the scenarios of item ([0-9]+)`), long, async function (login: string, n: string) {
  await decide(this, login, n, "approve", "");
});

When(re(`"([^"]+)" answers item ([0-9]+)'s (?:newer )?question with "([^"]*)"`), long, async function (login: string, n: string, answer: string) {
  await decide(this, login, n, "answer", answer);
});

// ---- the item page ----

/** The item page as `login` opens it: since PBI 283 the SPA's Run detail, drawn from the API's answer. */
async function itemPage(world: object, login: string, n: string): Promise<string> {
  return fetchPage(world, `/items/${idOf(world, n)}`, login);
}

When(re(`the operator opens item ([0-9]+)'s item page`), long, async function (n: string) {
  ctx(this).page = { name: n, html: await itemPage(this, p89(this).login!, n) };
});

When(re(`"([^"]+)" opens item ([0-9]+)'s item page`), long, async function (login: string, n: string) {
  ctx(this).page = { name: n, html: await itemPage(this, login, n) };
});

/** Item `n`'s item page as "... opens item N's item page" last opened it. PBI 339's steps read it too. */
export function pageOf(world: object, n: string): El {
  const p = ctx(world).page;
  assert.ok(p, "no item page was opened");
  assert.equal(p.name, n, `item ${p.name}'s item page is the one open`);
  return parse(p.html);
}

/** The page's state line: the first paragraph after its heading. */
function stateLine(root: El): string {
  const els = all(root);
  const h1 = els.findIndex((e) => e.tag === "h1");
  assert.ok(h1 >= 0, "the item page has no heading");
  const p = els.slice(h1 + 1).find((e) => e.tag === "p");
  assert.ok(p, "the item page has no state line");
  return text(p);
}

const givesState = (line: string, state: string) => line === state || [",", ".", " "].some((s) => line.startsWith(state + s));

Then(re(`item ([0-9]+)'s item page gives its state as "([^"]+)"`), function (n: string, state: string) {
  const line = stateLine(pageOf(this, n));
  assert.ok(givesState(line, state), `item ${n}'s item page gives its state as "${line}"`);
});

Then(re(`item ([0-9]+)'s item page doesn't give its state as "([^"]+)"`), function (n: string, state: string) {
  const line = stateLine(pageOf(this, n));
  assert.ok(!givesState(line, state), `item ${n}'s item page gives its state as "${line}"`);
});

const readsWaitingForCell = (html: string) => /waiting for a cell/i.test(text(parse(html)));

Then(re(`item ([0-9]+)'s item page doesn't read "([^"]+)"`), long, async function (n: string, what: string) {
  // A scenario that opened no item page reads it here, as the operator.
  const p = ctx(this).page;
  const html = p && p.name === n ? p.html : await itemPage(this, p89(this).login!, n);
  assert.ok(what === "waiting for a cell" ? !readsWaitingForCell(html) : !text(parse(html)).includes(what), `item ${n}'s item page reads "${what}"`);
});

function offers(world: object, n: string, buttons: string[]): void {
  const got = all(pageOf(world, n)).filter((e) => e.tag === "button").map(text);
  for (const b of buttons) assert.ok(got.includes(b), `item ${n}'s item page doesn't offer "${b}": it offers ${got.join(", ") || "nothing"}`);
}

Then(re(`item ([0-9]+)'s item page offers "([^"]+)"`), function (n: string, a: string) {
  offers(this, n, [a]);
});

Then(re(`item ([0-9]+)'s item page offers "([^"]+)" and "([^"]+)"`), function (n: string, a: string, b: string) {
  offers(this, n, [a, b]);
});

Then(re(`item ([0-9]+)'s item page offers "([^"]+)", "([^"]+)" and "([^"]+)"`), function (n: string, a: string, b: string, c: string) {
  offers(this, n, [a, b, c]);
});

// ---- Floor's rows ----

Then(re(`item ([0-9]+)'s row in ${LIST_NAME} reads "([^"]+)"`), function (n: string, list: string, what: string) {
  const r = rowFor(this, list, n);
  assert.ok(r.text.includes(what), `item ${n}'s row in "${list}" doesn't read "${what}": ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in ${LIST_NAME} doesn't read "([^"]+)"`), function (n: string, list: string, what: string) {
  const r = rowFor(this, list, n);
  assert.ok(!r.text.includes(what), `item ${n}'s row in "${list}" reads "${what}": ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in ${LIST_NAME} shows "([^"]+)" and says it waits on the owner's sign-off`), function (n: string, list: string, state: string) {
  const r = rowFor(this, list, n);
  assert.ok(r.text.includes(state), `item ${n}'s row in "${list}" doesn't show "${state}": ${r.text}`);
  assert.match(r.text, /\bsign-off\b/i, `item ${n}'s row in "${list}" doesn't say it waits on the owner's sign-off: ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in ${LIST_NAME} shows "([^"]+)" and the question "([^"]*)"`), function (n: string, list: string, state: string, q: string) {
  const r = rowFor(this, list, n);
  assert.ok(r.text.includes(state), `item ${n}'s row in "${list}" doesn't show "${state}": ${r.text}`);
  assert.ok(r.text.includes(q), `item ${n}'s row in "${list}" doesn't show the question "${q}": ${r.text}`);
});

// ---- the state and the event log ----

Then(re(`item ([0-9]+)'s state is "([^"]+)"`), async function (n: string, state: string) {
  const got = (await pool().query<{ state: string }>("select state from item where id = $1", [idOf(this, n)])).rows[0]?.state;
  assert.equal(got, state, `item ${n} is ${got}`);
});

Then(re(`item ([0-9]+)'s event log holds the (approval|answer)'s decision event`), async function (n: string, which: string) {
  const kind = which === "approval" ? "approve" : "answer";
  const got = (await pool().query("select 1 from event where item_id = $1 and kind = 'decision' and payload->>'kind' = $2", [idOf(this, n), kind])).rowCount;
  assert.ok(got, `item ${n}'s event log holds no ${kind} decision event`);
});

Then(re(`item ([0-9]+)'s event log holds no transition out of (SignOff|NeedsInput)`), async function (n: string, state: string) {
  const got = (await pool().query<{ payload: unknown }>("select payload from event where item_id = $1 and kind = 'transition' and payload->>'from' = $2", [idOf(this, n), state])).rows;
  assert.deepEqual(got.map((r) => r.payload), [], `item ${n}'s event log holds a transition out of ${state}`);
});

// ---- the board ----

Given(re(`the fake board shows item ([0-9]+) at the status the field map names for (SignOff|NeedsInput)`), async function (n: string, state: string) {
  const c = p89(this);
  await pool().query("update backlog_source set field_map = $2 where id = $1", [c.sourceId, JSON.stringify({ statusFor: STATUS_FOR })]);
  await c.fake!.adapter.setStatus(itemOf(this, n).ext, STATUS_FOR[state]);
});

When(re(`the worker handles every outbox row`), long, async function () {
  const c = p89(this);
  await workOutbox({ pool: pool(), backlogFor: () => c.fake!.adapter, repoHost: c.host! });
});

Then(re(`the fake board still shows item ([0-9]+) at the status the field map names for (SignOff|NeedsInput)`), async function (n: string, state: string) {
  const got = (await p89(this).fake!.adapter.getItem(itemOf(this, n).ext))?.status;
  assert.equal(got, STATUS_FOR[state], `the fake board shows item ${n} at "${got}"`);
});

Then(re(`the decision queued no board mirror row for item ([0-9]+)`), function (n: string) {
  const got = ctx(this).queued.get(n);
  assert.ok(got, `no decision was made on item ${n}`);
  assert.ok(!got.includes("board_mirror"), `the decision queued a board mirror row for item ${n}: ${got.join(", ")}`);
});

// ---- the API ----

When(re(`the operator asks the API for GET /v1/floor`), long, async function () {
  (this as { pbi430?: { answer?: unknown } }).pbi430!.answer = await readAnswer(this);
});

Then(re(`the answer's "Production Line" row for item ([0-9]+) has the state "([^"]+)"`), function (n: string, state: string) {
  const a = (this as { pbi430?: { answer?: { productionLine?: { id: string; state?: string }[] } } }).pbi430?.answer;
  assert.ok(a?.productionLine, "the API gave no Production Line");
  const row = a.productionLine.find((r) => r.id === idOf(this, n));
  assert.ok(row, `the answer's "Production Line" doesn't hold item ${n}`);
  assert.equal(row.state, state, `the answer gives item ${n}'s state as ${row.state}`);
});

// ---- the claim ----

When(re(`a cell is free and claims work`), long, async function () {
  const got = await withTx(pool(), (c) => claimNext(c, "cell-pbi-329", new Date()));
  ctx(this).claim = got && { itemId: got.itemId, runId: got.runId };
});

Then(re(`the claim takes item ([0-9]+)`), function (n: string) {
  const got = ctx(this).claim;
  assert.ok(got, "the claim took no item");
  assert.equal(got.itemId, idOf(this, n), `the claim took another item`);
});

Then(re(`item ([0-9]+)'s run resumes at "([^"]+)"`), async function (n: string, stage: string) {
  const got = ctx(this).claim;
  assert.ok(got && got.itemId === idOf(this, n), `the claim didn't take item ${n}`);
  const next = (await pool().query<{ next_stage: string | null }>("select next_stage from run where id = $1", [got.runId])).rows[0]?.next_stage;
  assert.equal(next, stage, `item ${n}'s run resumes at ${next}`);
});
