// Step definitions for features/pbi-451-retro-after-close.feature.
//
// The contract these steps read (src/control/retro.ts):
// - The factory here is src/control/retro.ts over PBI 8's shared test database, with a fake board and a scripted Retro
//   agent. Each scenario has a backlog source of its own. An item is a board item on the fake board and an item row
//   whose external id is the board item's id. An item that closes as Done is Accepted until it does, and one "at Human
//   Review" is InReview. A split parent is a Split row whose split_child rows name its children, in order.
// - "X closes as Done" is closeItem(deps, id, "Done"), and "the Product Owner closes X as Not Done" is
//   closeItem(deps, id, "Not Done"). After the close, each runs the factory's Retro sweep, runDueRetros(deps), without
//   waiting on an agent call that hasn't replied: the close itself never waits for the Retro. "The time comes to try
//   the Retro again" moves the clock to the Retro's due time, retroWaiting's dueAt, or a day on when none is shown,
//   and runs the sweep. PBI 132's "the time is" sets the clock, and in a PBI 451 scenario runs the sweep too.
// - The final stage is finalStageOf's, and the board shows an item with its final stage's name as its status.
// - The records a Retro is given are deps.records(itemId), here the Background's table for its item and none for
//   any other. The effort is the effort setting (PBI 319), read when a call runs, and the model is deps.model.
// - The Retro agent's reply is the JSON object src/control/retro.ts describes, with the keys "What went well" and "What
//   can be improved". A scenario's table row becomes an entry under its section, with an empty cell left out, and a
//   section with no row is left out. A readable Retro has one entry under each, citing "Green attempt 1 transcript".
// - A call that ends in an API error is a result that isn't ok, and a call stopped by a usage limit is one with
//   `limit.resetsAt`, as runAgent reports them. A call that fails before using any tokens throws, as a run that never
//   started does. A call nothing is scripted for ends in an API error.
// - The sweep runs every Retro due in the database, so each scenario starts with none waiting.
// - Retros recorded are retrosOf's, calls recorded are retroCalls's, and a Retro waiting to finish or to be tried
//   again is retroWaiting's: waiting to be tried again means at least one call was made for it.
import { After, Before, Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { fakeBacklog } from "../../src/adapters/fake.ts";
import { OPT_IN_LABEL } from "../../src/adapters/contract.ts";
import type { AgentArgs, AgentResult } from "../../src/agent/run.ts";
import {
  closeItem, finalStageOf, retroCalls, retrosOf, retroWaiting, runDueRetros, type RetroDeps, type RetroRecord,
} from "../../src/control/retro.ts";
import { ctx as gateCtx } from "./pbi-13.steps.ts";
import { onTimeSet } from "./pbi-132.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const START = "2026-12-05T12:00:00Z";
const DAY_MS = 24 * 3600 * 1000;

type Row = Record<string, string>;
type Reply =
  | { kind: "retro"; rows: Row[]; tokensIn?: number; tokensOut?: number; costUsd?: number }
  | { kind: "text"; text: string }
  | { kind: "api"; tokensIn?: number; tokensOut?: number; costUsd?: number }
  | { kind: "limit"; resetsAt?: Date; tokensIn?: number; tokensOut?: number; costUsd?: number }
  | { kind: "throw" }
  | { kind: "hang" };

type Ctx = {
  board: ReturnType<typeof fakeBacklog>;
  sourceId?: string;
  items: Map<string, { id: string; ext: string }>;
  records: Map<string, RetroRecord[]>;
  model: string;
  /** The scripted replies, one per call in order, and the reply to every call after them. */
  replies: Reply[];
  every: Reply;
  calls: AgentArgs[];
  /** The sweeps started and not yet known to be finished. */
  sweeps: Promise<unknown>[];
  /** Ends every call left hanging. */
  release: () => void;
  released: Promise<void>;
  /** Resolves once a call is left hanging. */
  hung: Promise<void>;
  onHang: () => void;
};

function ctx(world: object): Ctx {
  const w = world as { pbi451?: Ctx };
  if (!w.pbi451) {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let onHang!: () => void;
    const hung = new Promise<void>((r) => (onHang = r));
    w.pbi451 = {
      board: fakeBacklog(), items: new Map(), records: new Map(), model: "claude-opus-5-5",
      replies: [], every: { kind: "api" }, calls: [], sweeps: [], release, released, hung, onHang,
    };
  }
  return w.pbi451;
}

const pool = () => need().pool;
const now = (world: object) => gateCtx(world).now?.() ?? new Date(START);
const setNow = (world: object, at: Date) => {
  gateCtx(world).now = () => at;
};

function readableRows(): Row[] {
  return [
    { section: "What went well", text: "Specify covered every criterion first time" },
    { section: "What can be improved", text: "Green broke the lint rule it was told about", kind: "mistake", stage: "Green", record: "Green attempt 1 transcript" },
  ];
}

/** The reply's text: one JSON object, each section a key holding its rows, an empty cell left out. */
function retroText(rows: Row[]): string {
  const out: Record<string, Row[]> = {};
  for (const { section, ...cells } of rows) {
    const entry = Object.fromEntries(Object.entries(cells).filter(([, v]) => v !== undefined && v.trim() !== ""));
    (out[section] ??= []).push(entry);
  }
  return JSON.stringify(out);
}

function agent(world: object): RetroDeps["agent"] {
  const c = ctx(world);
  return async (a: AgentArgs): Promise<AgentResult> => {
    const reply = c.replies[c.calls.length] ?? c.every;
    c.calls.push(a);
    const spend = (r: { tokensIn?: number; tokensOut?: number; costUsd?: number }) => ({
      model: a.model, tokensIn: r.tokensIn ?? 1000, tokensOut: r.tokensOut ?? 50, costUsd: r.costUsd ?? 0.01,
    });
    const base = { usage: null, transcript: "" };
    switch (reply.kind) {
      case "retro": return { ...base, ...spend(reply), ok: true, text: retroText(reply.rows), limit: null };
      case "text": return { ...base, ...spend({}), ok: true, text: reply.text, limit: null };
      case "api": return { ...base, ...spend(reply), ok: false, text: "API Error: 500 Internal server error", limit: null };
      case "limit": {
        const resetsAt = reply.resetsAt ?? new Date(now(world).getTime() + 3600_000);
        return { ...base, ...spend(reply), ok: false, text: "Claude AI usage limit reached", limit: { resetsAt: Math.floor(resetsAt.getTime() / 1000) } };
      }
      case "throw": throw new Error("API Error: connection refused before the request was sent");
      case "hang":
        c.onHang();
        await c.released;
        return { ...base, ...spend({}), ok: false, text: "API Error: the scenario ended", limit: null };
    }
  };
}

function deps(world: object): RetroDeps {
  const c = ctx(world);
  return {
    pool: pool(), board: c.board.adapter, agent: agent(world), model: c.model, now: () => now(world),
    records: async (itemId) => {
      const title = [...c.items].find(([, v]) => v.id === itemId)?.[0];
      return title ? (c.records.get(title) ?? []) : [];
    },
  };
}

/** Runs the factory's Retro sweep, and waits for it, or for a call that hasn't replied to be left hanging. */
async function sweep(world: object): Promise<void> {
  const c = ctx(world);
  const run = runDueRetros(deps(world));
  c.sweeps.push(run.catch(() => undefined));
  await Promise.race([run, c.hung]);
}

async function addItem(world: object, title: string, state: string): Promise<{ id: string; ext: string }> {
  const c = ctx(world);
  const ext = await c.board.seed({ title, labels: [OPT_IN_LABEL], status: "In Progress" });
  const id = (await pool().query<{ id: string }>(
    "insert into item (source_id, external_id, title, state) values ($1, $2, $3, $4) returning id", [c.sourceId, ext, title, state],
  )).rows[0].id;
  const it = { id, ext };
  c.items.set(title, it);
  return it;
}

function item(world: object, title: string): { id: string; ext: string } {
  const it = ctx(world).items.get(title);
  assert.ok(it, `no item "${title}" in this scenario`);
  return it;
}

async function splitInto(world: object, parent: string, children: string[]): Promise<void> {
  const c = ctx(world);
  const p = c.items.get(parent);
  if (p) await pool().query("update item set state = 'Split' where id = $1", [p.id]);
  const parentItem = p ?? (await addItem(world, parent, "Split"));
  for (const [i, title] of children.entries()) {
    const child = c.items.get(title) ?? (await addItem(world, title, "Accepted"));
    await pool().query(
      "insert into split_child (parent_id, position, external_id, title, url) values ($1, $2, $3, $4, $5)",
      [parentItem.id, i + 1, child.ext, title, `https://github.test/issues/${child.ext}`],
    );
  }
}

Before({ tags: "@pbi-451", ...long }, async function () {
  const db = await testDb();
  assert.ok(db, "src/store/test-db.ts doesn't exist");
  // A worker's scenarios share its database one at a time, and the sweep runs every Retro due in it. Retros an earlier
  // scenario left waiting, this feature's or any item another feature moved to Done, are cleared, so no scenario's
  // agent is called for an item it doesn't hold.
  await db.pool.query("delete from retro where recorded_at is null");
  const c = ctx(this);
  c.sourceId = (await db.pool.query<{ id: string }>(
    "insert into backlog_source (adapter, url) values ('fake', 'test:pbi-451:' || gen_random_uuid()) returning id",
  )).rows[0].id;
  onTimeSet.push(told);
});

After({ tags: "@pbi-451", ...long }, async function () {
  const c = ctx(this);
  c.release();
  await Promise.all(c.sweeps);
  const i = onTimeSet.indexOf(told);
  if (i >= 0) onTimeSet.splice(i, 1);
  await need().pool.query("update wip_policy set effort = default");
});

/** PBI 132's "the time is" in a PBI 451 scenario: once an item has closed, the factory runs the Retros due then. */
async function told(world: object): Promise<void> {
  const w = world as { pbi451?: Ctx };
  if (w.pbi451 && w.pbi451.sweeps.length > 0) await sweep(world);
}

// ---- the item, its records and the agent ----

Given("the Retro agent runs on the model {string}", function (model: string) {
  ctx(this).model = model;
});

Given("an item {string} whose run has these records:", long, async function (title: string, table: DataTable) {
  await addItem(this, title, "Accepted");
  ctx(this).records.set(title, table.hashes().map((r) => ({ stage: r.stage, record: r.record })));
});

Given("{string} is at Human Review", long, async function (title: string) {
  await pool().query("update item set state = 'InReview' where id = $1", [item(this, title).id]);
});

Given("a split parent {string} with the children {string} and {string}", long, async function (parent: string, a: string, b: string) {
  await splitInto(this, parent, [a, b]);
});

Given("{string} is a split parent with the children {string} and {string}", long, async function (parent: string, a: string, b: string) {
  await splitInto(this, parent, [a, b]);
});

Given("the Retro agent replies with a readable Retro", function () {
  ctx(this).replies = [{ kind: "retro", rows: readableRows() }];
});

Given("the Retro agent replies with a readable Retro on every call", function () {
  ctx(this).every = { kind: "retro", rows: readableRows() };
});

Given("the Retro agent hasn't replied yet", function () {
  ctx(this).every = { kind: "hang" };
});

Given("the Retro agent's first call ends in an API error", function () {
  ctx(this).replies[0] = { kind: "api" };
});

Given("the Retro agent's second call replies with a readable Retro", function () {
  ctx(this).replies[1] = { kind: "retro", rows: readableRows() };
});

Given("the Retro agent's first call replies {string} with neither section", function (text: string) {
  ctx(this).replies[0] = { kind: "text", text };
});

Given("the Retro agent's first call hits a usage limit that resets at {string}", function (iso: string) {
  ctx(this).replies[0] = { kind: "limit", resetsAt: new Date(iso) };
});

Given("every call to the Retro agent ends in an API error", function () {
  const c = ctx(this);
  c.replies = [];
  c.every = { kind: "api" };
});

Given("the Retro agent replies with this Retro:", function (table: DataTable) {
  ctx(this).replies = [{ kind: "retro", rows: table.hashes() }];
});

Given("the Retro agent's first call replies with this Retro:", function (table: DataTable) {
  ctx(this).replies[0] = { kind: "retro", rows: table.hashes() };
});

Given("the Retro agent replies with a readable Retro, using {int} tokens in and {int} out at a cost of ${float}",
  function (tokensIn: number, tokensOut: number, costUsd: number) {
    ctx(this).replies = [{ kind: "retro", rows: readableRows(), tokensIn, tokensOut, costUsd }];
  });

Given("the Retro agent's first call ends in an API error after using {int} tokens in and {int} out at a cost of ${float}",
  function (tokensIn: number, tokensOut: number, costUsd: number) {
    ctx(this).replies[0] = { kind: "api", tokensIn, tokensOut, costUsd };
  });

Given("the Retro agent's first call hits a usage limit after using {int} tokens in and {int} out at a cost of ${float}",
  function (tokensIn: number, tokensOut: number, costUsd: number) {
    ctx(this).replies[0] = { kind: "limit", tokensIn, tokensOut, costUsd };
  });

Given("the Retro agent's first call ends in an API error after spending ${float}", function (costUsd: number) {
  ctx(this).replies[0] = { kind: "api", costUsd };
});

Given("the Retro agent's second call replies with a readable Retro at a cost of ${float}", function (costUsd: number) {
  ctx(this).replies[1] = { kind: "retro", rows: readableRows(), costUsd };
});

Given("the Retro agent's first call ends in an API error before using any tokens", function () {
  ctx(this).replies[0] = { kind: "throw" };
});

// ---- closing ----

async function close(world: object, title: string, final: "Done" | "Not Done"): Promise<void> {
  await closeItem(deps(world), item(world, title).id, final);
  await sweep(world);
}

When("{string} closes as Done", long, async function (title: string) {
  await close(this, title, "Done");
});

When("{string} closes as Done at {string}", long, async function (title: string, iso: string) {
  setNow(this, new Date(iso));
  await close(this, title, "Done");
});

When("the Product Owner closes {string} as Not Done", long, async function (title: string) {
  await close(this, title, "Not Done");
});

When("the factory handles the close of {string} a second time", long, async function (title: string) {
  await close(this, title, "Done");
});

When("the time comes to try the Retro again", long, async function () {
  const c = ctx(this);
  const due = (await Promise.all([...c.items.values()].map((i) => retroWaiting(pool(), i.id))))
    .flatMap((w) => (w ? [w.dueAt.getTime()] : []));
  const at = due.length > 0 ? Math.max(now(this).getTime(), Math.min(...due)) : now(this).getTime() + DAY_MS;
  setNow(this, new Date(at));
  await sweep(this);
});

// ---- the Retro ran, and what it recorded ----

Then("a Retro runs on {string}", long, async function (title: string) {
  const asked = ctx(this).calls.filter((a) => a.prompt.includes(title));
  assert.ok(asked.length > 0, `no Retro call named "${title}": ${ctx(this).calls.length} call(s) in all`);
  assert.ok((await retrosOf(pool(), item(this, title).id)).length > 0, `no Retro was recorded for "${title}"`);
});

Then("{string} has one Retro recorded", long, async function (title: string) {
  const retros = await retrosOf(pool(), item(this, title).id);
  assert.equal(retros.length, 1, `"${title}" has ${retros.length} Retros recorded`);
});

Then("{string} has no Retro recorded", long, async function (title: string) {
  const retros = await retrosOf(pool(), item(this, title).id);
  assert.equal(retros.length, 0, `"${title}" has ${retros.length} Retros recorded`);
});

Then("the Retro agent was called once", function () {
  assert.equal(ctx(this).calls.length, 1);
});

Then("the Retro agent was called twice", function () {
  assert.equal(ctx(this).calls.length, 2);
});

Then("the Retro agent was called {int} times", function (n: number) {
  assert.equal(ctx(this).calls.length, n);
});

Then("the final stage of {string} is Done", long, async function (title: string) {
  assert.equal(await finalStageOf(pool(), item(this, title).id), "Done");
});

Then("the final stage of {string} is Not Done", long, async function (title: string) {
  assert.equal(await finalStageOf(pool(), item(this, title).id), "Not Done");
});

Then("the final stage of {string} is Partially Done", long, async function (title: string) {
  assert.equal(await finalStageOf(pool(), item(this, title).id), "Partially Done");
});

async function boardShows(world: object, title: string, status: string): Promise<void> {
  const onBoard = await ctx(world).board.adapter.getItem(item(world, title).ext);
  assert.equal(onBoard?.status, status, `the board shows "${title}" as ${JSON.stringify(onBoard?.status)}`);
}

Then("the board shows {string} with its Done status", async function (title: string) {
  await boardShows(this, title, "Done");
});

Then("the board shows {string} with its Not Done status", async function (title: string) {
  await boardShows(this, title, "Not Done");
});

Then("a Retro on {string} is waiting to finish", long, async function (title: string) {
  const id = item(this, title).id;
  assert.ok(await retroWaiting(pool(), id), `no Retro on "${title}" is waiting`);
  assert.equal((await retrosOf(pool(), id)).length, 0, `"${title}" already has a Retro recorded`);
});

async function waitingAgain(world: object, title: string) {
  const w = await retroWaiting(pool(), item(world, title).id);
  assert.ok(w, `no Retro on "${title}" is waiting`);
  assert.ok(w.tries >= 1, `the Retro on "${title}" is waiting but has made no call`);
  return w;
}

Then("a Retro on {string} is waiting to be tried again", long, async function (title: string) {
  await waitingAgain(this, title);
});

Then("a Retro on {string} is waiting to be tried again at {string}", long, async function (title: string, iso: string) {
  const w = await waitingAgain(this, title);
  assert.equal(w.dueAt.toISOString(), new Date(iso).toISOString());
});

Then("the Retro is not tried again before {string}", long, async function (iso: string) {
  const before = ctx(this).calls.length;
  setNow(this, new Date(new Date(iso).getTime() - 1000));
  await sweep(this);
  assert.equal(ctx(this).calls.length, before, `the Retro was tried again before ${iso}`);
});

Then("the Retro of {string} lists under {string}:", long, async function (title: string, section: string, table: DataTable) {
  const retros = await retrosOf(pool(), item(this, title).id);
  assert.equal(retros.length, 1, `"${title}" has ${retros.length} Retros recorded`);
  const [retro] = retros;
  if (section === "What went well") {
    assert.deepEqual(retro.wentWell.map((e) => ({ text: e.text })), table.hashes());
  } else {
    assert.equal(section, "What can be improved", `no section "${section}"`);
    assert.deepEqual(retro.canBeImproved.map((e) => ({ text: e.text, kind: e.kind, stage: e.stage, record: e.record })), table.hashes());
  }
});

function theCall(world: object): AgentArgs {
  const [call] = ctx(world).calls;
  assert.ok(call, "the Retro agent was never called");
  return call;
}

Then("the Retro call names each of these records of {string}:", function (title: string, table: DataTable) {
  const call = theCall(this);
  assert.ok(call.prompt.includes(title), `the Retro call doesn't name "${title}"`);
  for (const r of table.hashes()) {
    assert.ok(call.prompt.includes(r.record), `the Retro call doesn't name the record "${r.record}"`);
    assert.ok(call.prompt.includes(r.stage), `the Retro call doesn't name the stage "${r.stage}"`);
  }
});

Then("the Retro call asks for {string} and {string}", function (a: string, b: string) {
  const call = theCall(this);
  for (const s of [a, b]) assert.ok(call.prompt.includes(s), `the Retro call doesn't ask for "${s}"`);
});

Then("the Retro call asks that each item under {string} say whether it is a mistake or an inefficiency, its stage and its record",
  function (section: string) {
    const call = theCall(this);
    for (const s of [section, "mistake", "inefficiency", "stage", "record"]) {
      assert.ok(call.prompt.includes(s), `the Retro call doesn't mention "${s}"`);
    }
  });

// ---- what each call recorded ----

async function calls(world: object, title: string) {
  return retroCalls(pool(), item(world, title).id);
}

async function theRecordedCall(world: object) {
  const c = world as { pbi451Call?: Awaited<ReturnType<typeof calls>>[number] };
  assert.ok(c.pbi451Call, "no Retro call was recorded");
  return c.pbi451Call;
}

Then("one Retro call is recorded for {string}", long, async function (title: string) {
  const recorded = await calls(this, title);
  assert.equal(recorded.length, 1, `${recorded.length} Retro calls are recorded for "${title}"`);
  (this as { pbi451Call?: unknown }).pbi451Call = recorded[0];
});

Then("one Retro call is recorded for {string} with a cost of ${float}", long, async function (title: string, cost: number) {
  const recorded = await calls(this, title);
  assert.equal(recorded.length, 1, `${recorded.length} Retro calls are recorded for "${title}"`);
  assert.ok(Math.abs(recorded[0].costUsd - cost) < 1e-9, `the Retro call cost $${recorded[0].costUsd}`);
  (this as { pbi451Call?: unknown }).pbi451Call = recorded[0];
});

Then("two Retro calls are recorded for {string}", long, async function (title: string) {
  const recorded = await calls(this, title);
  assert.equal(recorded.length, 2, `${recorded.length} Retro calls are recorded for "${title}"`);
});

Then("the Retro calls for {string} cost ${float} in all", long, async function (title: string, cost: number) {
  const sum = (await calls(this, title)).reduce((s, c) => s + c.costUsd, 0);
  assert.ok(Math.abs(sum - cost) < 1e-9, `the Retro calls cost $${sum} in all`);
});

Then("that Retro call records the model {string}", async function (model: string) {
  assert.equal((await theRecordedCall(this)).model, model);
});

Then("that Retro call records the effort {string}", async function (effort: string) {
  assert.equal((await theRecordedCall(this)).effort, effort);
});

Then("that Retro call records {int} tokens in and {int} tokens out", async function (tokensIn: number, tokensOut: number) {
  const call = await theRecordedCall(this);
  assert.deepEqual({ tokensIn: call.tokensIn, tokensOut: call.tokensOut }, { tokensIn, tokensOut });
});

Then("that Retro call records a cost of ${float}", async function (cost: number) {
  const call = await theRecordedCall(this);
  assert.ok(Math.abs(call.costUsd - cost) < 1e-9, `the Retro call cost $${call.costUsd}`);
});

Then("that Retro call records that it ran at {string}", async function (iso: string) {
  assert.equal((await theRecordedCall(this)).ranAt.toISOString(), new Date(iso).toISOString());
});
