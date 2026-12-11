// Step definitions for features/pbi-451-retro-after-close.feature.
//
// The contract these steps read (src/control/retro.ts):
// - The factory here is its production close path over PBI 8's shared test database, with a fake board and a scripted
//   Retro agent. Each scenario has a backlog source of its own, whose field map names a board status for Done and for
//   Not Done. An item is a board item on the fake board and an item row whose external id is the board item's id. An
//   item that closes as Done is Accepted until it does, and one "at Human Review" is InReview. A split parent is a
//   Split row whose split_child rows name its children, in order.
// - "X closes as Done" is the scheduler's dod_verified, and "the Product Owner closes X as Not Done" is the board's
//   withdrawal of X, `withdrawn`, as the poller or webhook fires it when the Product Owner closes the issue or its PR.
//   An item still Accepted is put at Human Review first, since a merged item has no withdrawal. Each move goes through
//   transitionItem at the scenario's time. After it, the poller's closeSplitParent closes each split parent whose
//   children have all closed, as its "closing split parents" step does, until none is left to close. The worker's
//   board mirror then handles the scenario's board mirror outbox rows, and the factory's Retro sweep, runDueRetros(deps),
//   runs without waiting on an agent call that hasn't replied: the close itself never waits for the Retro. A close
//   handled a second time is a dod_verified the state machine refuses, as the scheduler's would be. "The time comes
//   to try the Retro again" moves the clock to the Retro's due time, retroWaiting's dueAt, or a day on when none is
//   shown, and runs the sweep. PBI 132's "the time is" sets the clock, and in a PBI 451 scenario runs the sweep too.
// - The final stage is finalStageOf's, and the board shows an item with its final stage's name as its status.
// - The records a Retro is given are deps.records(itemId), here the Background's table, for its item and for every
//   other item the scenario adds, so a readable Retro on a split child cites a record that child was given. A Retro
//   citing a record its call wasn't given isn't readable. The effort is the effort setting (PBI 319), read when a call
//   runs, and the model is deps.model.
// - The Retro agent's reply is the JSON object src/control/retro.ts describes, with the keys "What went well" and "What
//   can be improved". A scenario's table row becomes an entry under its section, with an empty cell left out, and a
//   section with no row is left out. A readable Retro has one entry under each, citing "Green attempt 1 transcript".
//   Each improvement says it is about "code" (PBI 452), as does one from a table without an `about` column.
// - A call that ends in an API error is a result that isn't ok, and a call stopped by a usage limit is one with
//   `limit.resetsAt`, as runAgent reports them. A call that fails before using any tokens throws, as a run that never
//   started does. A call nothing is scripted for ends in an API error.
// - The sweep runs every Retro due in the database, so each scenario starts with none waiting.
// - Retros recorded are retrosOf's, calls recorded are retroCalls's, and a Retro waiting to finish or to be tried
//   again is retroWaiting's: waiting to be tried again means at least one call was made for it. A recorded Retro whose
//   filing (PBI 452) is neither finished nor given up is waiting to be tried again as well (PBI 752).
import { After, Before, Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { fakeBacklog } from "../../src/adapters/fake.ts";
import { OPT_IN_LABEL } from "../../src/adapters/contract.ts";
import type { AgentArgs, AgentResult } from "../../src/agent/run.ts";
import type { RepoHost } from "../../src/adapters/types.ts";
import { runRowEffects } from "../../src/worker/outbox.ts";
import { CONSUMER } from "../../src/store/outbox.ts";
import { withTx } from "../../src/store/db.ts";
import { IllegalTransition, transitionItem } from "../../src/store/items.ts";
import { closedChildren, splitChildren } from "../../src/store/splits.ts";
import { closeSplitParent } from "../../src/watcher/poller.ts";
import {
  finalStageOf, retroCalls, retrosOf, retroWaiting, runDueRetros, type RetroDeps, type RetroRecord,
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

export type Ctx = {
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

export function ctx(world: object): Ctx {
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
export const now = (world: object) => gateCtx(world).now?.() ?? new Date(START);
export const setNow = (world: object, at: Date) => {
  gateCtx(world).now = () => at;
};

function readableRows(): Row[] {
  return [
    { section: "What went well", text: "Specify covered every criterion first time" },
    { section: "What can be improved", text: "Green broke the lint rule it was told about", kind: "mistake", stage: "Green", record: "Green attempt 1 transcript", about: "code" },
  ];
}

/**
 * A table's rows as the reply's entries. Since PBI 452 each improvement also says whether it is about the factory's
 * process or the PBI's code. This feature's tables predate that, so an improvement row from a table without an `about`
 * column says "code".
 */
function tableRows(table: DataTable): Row[] {
  return table.hashes().map((r) => ("about" in r || r.section !== "What can be improved" ? r : { ...r, about: "code" }));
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
    pool: pool(), agent: agent(world), model: c.model, now: () => now(world),
    records: async (itemId) => {
      const title = [...c.items].find(([, v]) => v.id === itemId)?.[0];
      if (!title) return [];
      return c.records.get(title) ?? [...c.records.values()][0] ?? [];
    },
  };
}

/**
 * What runs after each Retro sweep has finished, in order, as PBI 452's filing of the Retros recorded. Each hook does
 * nothing for a scenario it doesn't belong to.
 */
export const onSweep: ((world: object) => Promise<void>)[] = [];

/** Runs the factory's Retro sweep, and waits for it, or for a call that hasn't replied to be left hanging. */
export async function sweep(world: object): Promise<void> {
  const c = ctx(world);
  const run = runDueRetros(deps(world)).then(async () => {
    for (const h of onSweep) await h(world);
  });
  c.sweeps.push(run.catch(() => undefined));
  await Promise.race([run, c.hung]);
}

/** The stage id of a record's stage, as the SOP names it: "Self Review" is "self-review". */
const stageId = (stage: string) => stage.trim().toLowerCase().replace(/\s+/g, "-");

/**
 * Gives the item a stage attempt for each record of a stage the SOP runs (PBI 710), in its latest run, which is opened
 * when it has none. A readiness check, a question or a CI re-run is no stage attempt. "Green attempt 2 transcript" is
 * Green's second attempt, and a record naming no attempt, such as a review round's findings, is its stage's first.
 */
export async function ranStages(itemId: string, records: RetroRecord[]): Promise<void> {
  const runId = (await pool().query<{ id: string }>(
    "select id from run where item_id = $1 order by run_number desc, started_at desc limit 1", [itemId],
  )).rows[0]?.id ?? (await openRunOf(itemId));
  const seen = new Set<string>();
  for (const r of records) {
    if (/^(readiness|ci|needsinput|signoff)$/i.test(r.stage.replace(/\s+/g, ""))) continue;
    const attempt = Number(/attempt (\d+)/.exec(r.record)?.[1] ?? 1);
    const key = `${stageId(r.stage)}#${attempt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await pool().query(
      "insert into stage_run (run_id, stage_id, attempt, status, ended_at) values ($1, $2, $3, 'passed', now())",
      [runId, stageId(r.stage), attempt],
    );
  }
}

/** Opens a run for the item with no stage attempt in it, and gives back its id. */
export async function openRunOf(itemId: string): Promise<string> {
  const n = (await pool().query<{ n: number }>("select coalesce(max(run_number), 0)::int + 1 as n from run where item_id = $1", [itemId])).rows[0].n;
  return (await pool().query<{ id: string }>(
    "insert into run (item_id, run_number, config_sha, sop_version, scenarios_sha) values ($1, $2, 'pinned', 'default@1', 'scen') returning id",
    [itemId, n],
  )).rows[0].id;
}

/** A stage attempt a scenario's item ran when the scenario names none: Green's first, the record readableRows cites. */
const ONE_STAGE: RetroRecord[] = [{ stage: "Green", record: "Green attempt 1 transcript" }];

async function addItem(world: object, title: string, state: string, records: RetroRecord[] = ONE_STAGE): Promise<{ id: string; ext: string }> {
  const c = ctx(world);
  const ext = await c.board.seed({ title, labels: [OPT_IN_LABEL], status: "In Progress" });
  const id = (await pool().query<{ id: string }>(
    "insert into item (source_id, external_id, title, state) values ($1, $2, $3, $4) returning id", [c.sourceId, ext, title, state],
  )).rows[0].id;
  const it = { id, ext };
  c.items.set(title, it);
  // Every item this feature closes was worked on, so it ran at least one stage and gets its Retro (PBI 710).
  if (state !== "Split") await ranStages(id, records);
  return it;
}

export function item(world: object, title: string): { id: string; ext: string } {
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

/**
 * Gives the scenario a backlog source of its own, whose field map names a board status for each final stage. PBI 453's
 * set-up, which clears the database for its control plane, calls it again.
 */
export async function newSource(world: object): Promise<void> {
  ctx(world).sourceId = (await need().pool.query<{ id: string }>(
    `insert into backlog_source (adapter, url, field_map) values ('fake', 'test:pbi-451:' || gen_random_uuid(), $1) returning id`,
    [{ statusFor: { Done: "Done", "Not Done": "Not Done", "Partially Done": "Partially Done" } }],
  )).rows[0].id;
}

// PBI 452 and PBI 453 run on the same close path and Retro sweep, so their scenarios get this set-up too.
Before({ tags: "@pbi-451 or @pbi-452 or @pbi-453 or @pbi-547 or @pbi-710 or @pbi-752", ...long }, async function () {
  const db = await testDb();
  assert.ok(db, "src/store/test-db.ts doesn't exist");
  // A worker's scenarios share its database one at a time, and the sweep runs every Retro due in it. Retros an earlier
  // scenario left waiting, this feature's or any item another feature moved to Done, are cleared, so no scenario's
  // agent is called for an item it doesn't hold.
  await db.pool.query("delete from retro where recorded_at is null");
  await newSource(this);
  onTimeSet.push(told);
});

After({ tags: "@pbi-451 or @pbi-452 or @pbi-453 or @pbi-547 or @pbi-710 or @pbi-752", ...long }, async function () {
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
  const records = table.hashes().map((r) => ({ stage: r.stage, record: r.record }));
  await addItem(this, title, "Accepted", records);
  ctx(this).records.set(title, records);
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
  ctx(this).replies = [{ kind: "retro", rows: tableRows(table) }];
});

Given("the Retro agent's first call replies with this Retro:", function (table: DataTable) {
  ctx(this).replies[0] = { kind: "retro", rows: tableRows(table) };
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

export const po = { actor: "human" as const, actorId: "pbi-451-product-owner" };
const scheduler = { actor: "system" as const, actorId: "scheduler" };

/** Closes each split parent of the scenario whose children have all closed, as the poller's step 5 does, until none. */
export async function closeParents(world: object): Promise<void> {
  const c = ctx(world);
  for (;;) {
    const parents = (await pool().query<{ id: string; external_id: string }>(
      "select id, external_id from item where source_id = $1 and state = 'Split'", [c.sourceId],
    )).rows;
    let any = false;
    for (const p of parents) {
      const kept = (await splitChildren(pool(), [p.id])).get(p.id)?.map(({ externalId, title, url }) => ({ externalId, title, url }));
      const closed = kept && (await closedChildren(pool(), c.sourceId!, kept));
      if (!closed) continue;
      await closeSplitParent(pool(), c.board.adapter, p, closed);
      any = true;
    }
    if (!any) return;
  }
}

/** The worker's board mirror, over the board mirror outbox rows of this scenario's items, in the order they were written. */
export async function mirrorBoard(world: object): Promise<void> {
  const c = ctx(world);
  const ids = [...c.items.values()].map((i) => i.id);
  const deps = { pool: pool(), backlogFor: () => c.board.adapter, repoHost: {} as RepoHost };
  const rows = (await pool().query<{ seq: string; event_id: string; item_id: string }>(
    "select seq, event_id, item_id from outbox where consumer = $1 and item_id = any($2) order by seq", [CONSUMER.boardMirror, ids],
  )).rows;
  for (const r of rows) {
    await runRowEffects(deps, { seq: r.seq, consumer: CONSUMER.boardMirror, eventId: r.event_id, itemId: r.item_id });
    await pool().query("delete from outbox where seq = $1", [r.seq]);
  }
}

export async function close(world: object, title: string, final: "Done" | "Not Done", again = false): Promise<void> {
  const it = item(world, title);
  if (final === "Not Done") await pool().query("update item set state = 'InReview' where id = $1 and state = 'Accepted'", [it.id]);
  const event = final === "Done" ? "dod_verified" : "withdrawn";
  try {
    await withTx(pool(), (c) => transitionItem(c, it.id, event, final === "Done" ? scheduler : po, {}, { at: now(world) }));
  } catch (e) {
    if (!(again && e instanceof IllegalTransition)) throw e;
  }
  await closeParents(world);
  await mirrorBoard(world);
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
  await close(this, title, "Done", true);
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

/**
 * PBI 752: a recorded Retro whose filing (PBI 452) has been tried at least once and is neither finished nor given up, so a
 * later sweep tries it again. A Retro no filing has been tried on isn't waiting to be tried *again*.
 */
async function filingWaiting(itemId: string): Promise<boolean> {
  const r = await pool().query(
    "select 1 from retro where item_id = $1 and recorded_at is not null and filing_tries > 0 and filed_at is null and filing_given_up_at is null",
    [itemId],
  );
  return (r.rowCount ?? 0) > 0;
}

async function waitingAgain(world: object, title: string) {
  const w = await retroWaiting(pool(), item(world, title).id);
  assert.ok(w, `no Retro on "${title}" is waiting`);
  assert.ok(w.tries >= 1, `the Retro on "${title}" is waiting but has made no call`);
  return w;
}

// A recorded Retro whose filing failed and is tried again later (PBI 452, PBI 752) is waiting to be tried again too.
Then("a Retro on {string} is waiting to be tried again", long, async function (title: string) {
  if (await filingWaiting(item(this, title).id)) return;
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
