// Step definitions for features/pbi-583-off-board-item-to-needs-input-after-two-polls.feature. The scenarios stand on
// PBI 520's board: the factory's own GitHub board adapter against PBI 470's stand-in for GitHub, through PBI 12's poll
// harness. PBI 520's Before and PBI 470's BeforeStep run for @pbi-583 too, so the shared steps that hold an item, shape
// a board read, read an item's state or its PR look at this board.
//
// The contract these steps set up, which the code reads:
// - A first miss is what src/store/board-misses.ts's firstMiss reads for the item: when a poll recorded it, or null.
// - An item's cell is its claim: "item <n>'s cell is running stage <s>" leases the item to a cell at that lease
//   generation, its open run at <s>. The cell is still running while that lease is current, InProgress and not run
//   out. It has stopped once its claim ends, so its next renewal is lost and it exits (PBI 503).
// - The item's question is its open `needs_input` question. Floor shows it as the item's row in "Waiting on you", read
//   from the SPA's Floor drawn from the API's GET /v1/floor answer. Its comment on the issue is one the factory posted
//   through the board adapter, which the stand-in keeps.
// - The factory's answer to the question leaves `answered_by` null, as PBI 260's, 305's and 317's do, and says the
//   item is back on the board. The owner answers through the API's POST /v1/items/{id}/decisions.
// - "The scheduler ticks once" runs the real scheduler on this board and its repo host, with a launcher that records
//   each cell it starts by ITEM_ID. A claim to resume at <s> is a cell started for the item while its open run, the run
//   it had before, resumes at <s>.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { apiApp } from "../../src/api/main.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { firstMiss } from "../../src/store/board-misses.ts";
import type { FloorData } from "../../web/src/api.ts";
import { prOf, likeHeld } from "./pbi-181.steps.ts";
import { ctx as p265 } from "./pbi-265.steps.ts";
import { floorModule, parse } from "./pbi-279.steps.ts";
import { ctx as p430, rowFor } from "./pbi-430.steps.ts";
import { edit, hold, issue, type Board, type Issue } from "./pbi-470.steps.ts";
import { boardOf, except, named, settled, shapeReads } from "./pbi-520.steps.ts";
import { long, need } from "./pbi-8.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";

const ISSUER = "https://issuer.pbi-583.test";
const OWNER = "owner-583";
const WAITING = "Waiting on you";

type Cell = { generation: number; stage: string };
type Ctx = {
  /** Each item's cell, by external id, as "item <n>'s cell is running stage <s>" leased it. */
  cells: Map<string, Cell>;
  /** The ITEM_ID of each cell the scheduler started, in order. */
  started: string[];
  /** Each item's open run before the scheduler ticked, by item id. */
  runsBefore: Map<string, string>;
};

const pool = () => need().pool;

function ctx(world: object): Ctx {
  const w = world as { pbi583?: Ctx };
  w.pbi583 ??= { cells: new Map(), started: [], runsBefore: new Map() };
  return w.pbi583;
}

function itemId(b: Board, text: string): string {
  const { ext } = named(text);
  const id = b.held.get(ext);
  assert.ok(id, `the factory doesn't hold item ${ext}`);
  return id;
}

Before({ tags: "@pbi-583", ...long }, async function () {
  await pool().query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  await pool().query(`insert into "user" (issuer, subject, role, github_login) values ($1, $2, 'owner', null)`, [ISSUER, OWNER]);
  ctx(this);
  // PBI 89's "the scheduler ticks once" runs the real scheduler on this board, keeping the WIP limit, so a free slot claims.
  p89(this).runTick = async () => {
    await schedulerTick(this);
  };
  // PBI 140's "the operator opens Floor" opens the SPA's Floor here, which PBI 430's list steps read.
  (this as { openFloor?: () => Promise<void> }).openFloor = () => openFloor(this);
});

After({ tags: "@pbi-583" }, function () {
  delete (this as { openFloor?: unknown }).openFloor;
});

// ---- the API, Floor and the scheduler ----

async function withApi<T>(fn: (app: ReturnType<typeof apiApp>["app"]) => Promise<T>): Promise<T> {
  const { app, close } = apiApp({
    pool: pool(), issuer: ISSUER, audience: "pbi-583", webhookSecret: "unused", readBlob: async () => null, env: {},
    verify: async (h) => (h ? { issuer: ISSUER, subject: OWNER } : null),
  });
  try {
    return await fn(app);
  } finally {
    await close();
  }
}

async function openFloor(world: object): Promise<void> {
  const b = boardOf(world);
  // PBI 430's list steps name an item by the scenario's name for it, which here is its issue number.
  const items = p265(world).items;
  for (const [ext, id] of b.held) if (!items.has(ext)) items.set(ext, { id, ext, rank: items.size + 1 });
  const data = await withApi(async (app) => {
    const r = await app.request("/v1/floor", { headers: { authorization: "Bearer pbi-583" } });
    const body = await r.json() as FloorData;
    assert.equal(r.status, 200, `GET /v1/floor answered ${r.status}: ${JSON.stringify(body).slice(0, 300)}`);
    return body;
  });
  const { Floor } = await floorModule();
  p430(world).spa = parse(renderToString(createElement(Floor, { data, zone: "UTC", now: new Date() })));
}

async function openRun(itemId: string): Promise<{ id: string; next_stage: string | null } | undefined> {
  return (await pool().query<{ id: string; next_stage: string | null }>(
    "select id, next_stage from run where item_id = $1 and ended_at is null order by run_number desc limit 1", [itemId],
  )).rows[0];
}

async function schedulerTick(world: object): Promise<void> {
  const b = boardOf(world);
  const m = ctx(world);
  for (const id of b.held.values()) {
    const run = await openRun(id);
    if (run) m.runsBefore.set(id, run.id);
  }
  await tick({
    pool: pool(), now: new Date(), killFlag: false, repoHost: b.c.host!, backlogFor: () => b.adapter,
    secret: CELL_SECRET, controlUrl: "http://control.test", sopVersion: "0.1.0",
    launcher: {
      async start(env) {
        m.started.push(env.ITEM_ID);
        return `cell-${m.started.length}`;
      },
      async stop() {},
    },
  });
  // A Then on the factory's state may follow the tick with no poll between, as PBI 255's do.
  b.c.ranOther = "the scheduler's tick";
}

// ---- the board ----

function shapeAfter(world: object, shape: (all: Issue[]) => Issue[]): void {
  shapeReads(world, 1, shape);
}

const every = (all: Issue[]) => all;

Given("GitHub answers the board read after that with every item except {string}", function (text: string) {
  const { ext } = named(text);
  issue(boardOf(this), ext);
  shapeAfter(this, except([ext]));
});

Given("GitHub answers the board read after that with every item", function () {
  shapeAfter(this, every);
});

Given("GitHub answers the next board read with every item", function () {
  shapeAfter(this, every);
});

Given("GitHub answers every board read after that with every item", function () {
  const b = boardOf(this);
  b.always = every;
});

Given("GitHub answers every board read from now on with every item except {string}", function (text: string) {
  const b = boardOf(this);
  const { ext } = named(text);
  issue(b, ext);
  // Checks the read isn't short, as a shaped read is, and serves it to every read after the ones already shaped.
  shapeReads(this, 1, except([ext]));
  b.reads.pop();
  b.always = except([ext]);
});

When("a person closes issue {string}", function (text: string) {
  edit(boardOf(this), named(text).ext, (i) => { i.closed = true; });
});

When("a person removes the label {string} from issue {string}", function (label: string, text: string) {
  edit(boardOf(this), named(text).ext, (i) => { i.labels = i.labels.filter((l) => l !== label); });
});

// ---- the items the factory holds ----

Given("item {string}'s cell is running stage {string}", long, async function (text: string, stage: string) {
  const b = boardOf(this);
  const id = itemId(b, text);
  const lease = (await pool().query<{ state: string; lease_generation: number }>(
    `update item set lease_owner = 'cell-a', lease_expires = now() + interval '10 minutes' where id = $1
     returning state, lease_generation`, [id],
  )).rows[0];
  assert.equal(lease.state, "InProgress", `item ${text} isn't InProgress`);
  const run = await openRun(id);
  assert.ok(run, `item ${text} has no open run`);
  await pool().query("update run set next_stage = $2, execution_name = $3 where id = $1", [run.id, stage, `cell-${named(text).ext}`]);
  ctx(this).cells.set(named(text).ext, { generation: lease.lease_generation, stage });
});

Given("the factory holds item {string} in state {string} whose open run has PR {int} in {string}", long, async function (text: string, state: string, n: number, repo: string) {
  const b = boardOf(this);
  const { ext } = named(text);
  assert.equal(issue(b, ext).repo, repo, `issue ${ext} isn't in ${repo}`);
  const id = await hold(b, ext, state, { pr: n });
  likeHeld(this, n);
  if (state === "InReview") await pool().query("update run set next_stage = 'pr-review' where item_id = $1 and ended_at is null", [id]);
});

When("every required check on PR {int} passes", function (n: number) {
  const p = prOf(this, n);
  boardOf(this).c.host!.checks.set(`${p.repo}@${p.headSha}`, "success");
});

When("GitHub reports PR {int} as {string}, with no approval from an allowlisted user", long, async function (n: number, state: string) {
  const p = prOf(this, n);
  const trusted = new Set((await pool().query<{ github_login: string }>(`select github_login from "user" where github_login is not null`)).rows.map((u) => u.github_login));
  p.reviews = p.reviews.filter((r) => !(r.state === "approved" && trusted.has(r.author)));
  p.mergeState = state as typeof p.mergeState;
});

When("the owner answers item {string}'s question with {string}", long, async function (text: string, answer: string) {
  const id = itemId(boardOf(this), text);
  await withApi(async (app) => {
    const r = await app.request(`/v1/items/${id}/decisions`, {
      method: "POST", body: JSON.stringify({ kind: "answer", text: answer }),
      headers: { authorization: "Bearer pbi-583", "content-type": "application/json" },
    });
    const body = await r.text();
    assert.equal(r.status, 200, `the answer was turned down with ${r.status}: ${body.slice(0, 300)}`);
  });
});

// ---- the recorded miss ----

Then("the poll has recorded a first miss for item {string}", long, async function (text: string) {
  const b = boardOf(this);
  settled(b);
  assert.ok(await firstMiss(pool(), itemId(b, text)), `no first miss is recorded for item ${text}`);
});

Then("item {string} has no recorded miss", long, async function (text: string) {
  const b = boardOf(this);
  settled(b);
  const at = await firstMiss(pool(), itemId(b, text));
  assert.equal(at, null, `item ${text} has a miss recorded at ${at?.toISOString()}`);
});

Then("item {string} isn't withdrawn", long, async function (text: string) {
  const b = boardOf(this);
  settled(b);
  const id = itemId(b, text);
  const state = (await pool().query<{ state: string }>("select state from item where id = $1", [id])).rows[0].state;
  assert.notEqual(state, "Abandoned", `item ${text} is Abandoned`);
  const moves = (await pool().query<{ event: string }>(
    `select payload->>'event' as event from event where item_id = $1 and kind in ('transition', 'override')`, [id],
  )).rows.map((r) => r.event);
  assert.ok(!moves.includes("withdrawn"), `item ${text} was withdrawn: its moves are ${moves.join(", ")}`);
});

// ---- the cell ----

async function cellRunning(world: object, text: string): Promise<boolean> {
  const cell = ctx(world).cells.get(named(text).ext);
  assert.ok(cell, `no cell was running for item ${text}`);
  const r = await pool().query(
    `select 1 from item where id = $1 and state = 'InProgress' and lease_generation = $2 and lease_owner is not null and lease_expires > now()`,
    [itemId(boardOf(world), text), cell.generation],
  );
  return r.rowCount === 1;
}

Then("item {string}'s cell is still running", long, async function (text: string) {
  settled(boardOf(this));
  assert.ok(await cellRunning(this, text), `item ${text}'s cell lost its claim`);
});

Then("item {string}'s cell has stopped", long, async function (text: string) {
  settled(boardOf(this));
  assert.ok(!(await cellRunning(this, text)), `item ${text}'s cell still holds its claim`);
});

// ---- the question ----

type Question = { id: string; body: string; answer: string | null; answered_by: string | null; closed_at: Date | null };

async function questions(world: object, text: string): Promise<Question[]> {
  return (await pool().query<Question>(
    "select id, body, answer, answered_by, closed_at from question where item_id = $1 and kind = 'needs_input' order by asked_at, id",
    [itemId(boardOf(world), text)],
  )).rows;
}

const open = (q: Question) => q.answer === null && q.closed_at === null;

Then("item {string} has no open question", long, async function (text: string) {
  settled(boardOf(this));
  const got = (await questions(this, text)).filter(open).map((q) => q.body);
  assert.deepEqual(got, [], `item ${text} has open questions`);
});

Then("item {string} has exactly one open question", long, async function (text: string) {
  settled(boardOf(this));
  const got = (await questions(this, text)).filter(open).map((q) => q.body);
  assert.equal(got.length, 1, `item ${text} has ${got.length} open questions: ${JSON.stringify(got)}`);
});

Then("item {string}'s question has been answered by the factory, saying the item is back on the board", long, async function (text: string) {
  settled(boardOf(this));
  const all = await questions(this, text);
  const answered = all.filter((q) => q.answer !== null && q.answered_by === null && /back on the board/i.test(q.answer));
  assert.equal(answered.length, 1, `no question of item ${text} was answered by the factory saying it's back on the board: ${JSON.stringify(all)}`);
});

// What the question says, on Floor and in its comment.
const TAKEN_OFF = /(taken|removed|left) off the board/i;
const BACK_ON = /(put|add)\w*\b.*\bback on the board/i;
const CARRIES_ON = /(carr(y|ies) on|resume|continue)/i;
const WITHDRAWS = /withdraw/i;

function sentences(body: string): string[] {
  return body.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

function saysBackOn(body: string): boolean {
  return sentences(body).some((s) => BACK_ON.test(s) && CARRIES_ON.test(s));
}

function saysWithdraws(body: string, label: string): boolean {
  return sentences(body).some((s) => /clos(e|es|ing)\b/i.test(s) && /remov(e|es|ing)\b/i.test(s) && s.includes(label) && WITHDRAWS.test(s));
}

function floorQuestion(world: object, text: string): string {
  return rowFor(world, WAITING, named(text).ext).text;
}

Then("item {string}'s question on Floor says the item was taken off the board while its issue is still open and labelled {string}", function (text: string, label: string) {
  const row = floorQuestion(this, text);
  assert.ok(TAKEN_OFF.test(row) && /\bopen\b/i.test(row) && row.includes(label),
    `item ${text}'s question on Floor doesn't say it was taken off the board while its issue is open and labelled "${label}": ${row}`);
});

Then("item {string}'s question on Floor says that putting the item back on the board carries on its run", function (text: string) {
  const row = floorQuestion(this, text);
  assert.ok(saysBackOn(row), `item ${text}'s question on Floor doesn't say putting it back on the board carries on its run: ${row}`);
});

Then("item {string}'s question on Floor says that closing issue {string} or removing its label {string} withdraws the item", function (text: string, issueText: string, label: string) {
  const row = floorQuestion(this, text);
  assert.ok(saysWithdraws(row, label), `item ${text}'s question on Floor doesn't say closing issue ${issueText} or removing its label "${label}" withdraws it: ${row}`);
});

function comments(world: object, text: string): string[] {
  const b = boardOf(world);
  settled(b);
  return b.comments.get(named(text).ext) ?? [];
}

const asksToWithdraw = (body: string) => TAKEN_OFF.test(body) && WITHDRAWS.test(body);

Then("issue {string} has a comment that says putting the item back on the board carries on its run", function (text: string) {
  const all = comments(this, text);
  assert.ok(all.some((c) => asksToWithdraw(c) && saysBackOn(c)), `no comment on issue ${text} says putting the item back on the board carries on its run: ${JSON.stringify(all)}`);
});

Then("issue {string}'s comment says that closing the issue or removing its label {string} withdraws the item", function (text: string, label: string) {
  const all = comments(this, text);
  assert.ok(all.some((c) => asksToWithdraw(c) && saysWithdraws(c, label)), `no comment on issue ${text} says closing it or removing its label "${label}" withdraws the item: ${JSON.stringify(all)}`);
});

Then("issue {string} has exactly one comment asking whether to withdraw the item", function (text: string) {
  const all = comments(this, text);
  const asking = all.filter(asksToWithdraw);
  assert.equal(asking.length, 1, `issue ${text} has ${asking.length} comments asking whether to withdraw the item: ${JSON.stringify(all)}`);
});

// ---- the scheduler ----

function claimed(world: object, text: string): boolean {
  return ctx(world).started.includes(itemId(boardOf(world), text));
}

Then("the scheduler has claimed item {string}", function (text: string) {
  assert.ok(claimed(this, text), `the scheduler started cells for ${ctx(this).started.join(", ") || "no item"}, not item ${text}`);
});

Then("the scheduler hasn't claimed item {string}", function (text: string) {
  assert.ok(!claimed(this, text), `the scheduler claimed item ${text}`);
});

Then("the scheduler has claimed item {string} to resume its run at {string}", long, async function (text: string, stage: string) {
  assert.ok(claimed(this, text), `the scheduler started cells for ${ctx(this).started.join(", ") || "no item"}, not item ${text}`);
  const id = itemId(boardOf(this), text);
  const run = await openRun(id);
  assert.ok(run, `item ${text} has no open run`);
  assert.equal(run.id, ctx(this).runsBefore.get(id), `item ${text}'s claim started a new run`);
  assert.equal(run.next_stage, stage, `item ${text}'s run resumes at ${run.next_stage}`);
});
