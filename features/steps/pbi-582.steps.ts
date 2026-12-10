// Step definitions for features/pbi-582-lost-lock-claims-nothing.feature.
//
// The workers are PBI 157's, PBI 156's and PBI 396's, on PBI 4's shared test database. "The worker" is PBI 156's single
// worker, on the pool, proxy and log PBI 157's hook gives it, and on a fake clock of its own. "The first worker" is
// PBI 157's. "A second worker ... standing by" is started by PBI 396's start(), on a fake clock moved with the
// scenario's, so it sits in PBI 157's list of workers and its hooks stop it. PBI 157's hooks run for @pbi-582 too.
//
// The pause. A hook patches pg.Client so that the claim query of the paused worker, claimNext's pick (the query that
// locks the item row `for update of i skip locked`), can be held on any of that worker's connections, which carry its
// application_name, its lock connection included:
// - "will pause after its lock check and before it claims" holds the pick before it is sent, so the tick has passed
//   its lock check and has claimed and row locked nothing yet;
// - "will pause while it holds item H's row lock" lets the pick run and holds its answer once it returns item H, so the
//   claim's transaction holds H's row lock.
// The pause catches one claim only. Letting it go hands the query on, or its answer back, as it would have gone.
// Without "stays paused until the test lets it go", the first worker's claim held on H's row lock goes on by itself as
// soon as Postgres has ended its lock session.
//
// The items queued before a paused worker starts are held (item.held) while it starts, so its start-up ticks claim
// none of them before the pause is set. Setting the pause clears those holds, so the paused tick's claim is the first
// that can reach them.
//
// "A row lock on item X" is probed from the test's own pool: `select ... for update skip locked` in a transaction that
// is rolled back. A row it can't lock is held by another session.
//
// "In that tick" and "in its first tick". The single worker's `now` counts each tick as it starts, and its launcher
// records the count with each cell, so a cell is put down to the tick that launched it. The second worker's first tick
// is the one that ends first after it takes the lock: it ticks every 15 seconds, so the next is far off.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import pg from "pg";
import type { Clock } from "../../src/clock.ts";
import type { FakeClock } from "../../src/clock.ts";
import { passUntil, workerClock } from "../support/worker-clocks.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p17, newItem } from "./pbi-17.steps.ts";
import { ctx as w156, learnItems, rehome, startWorker as startWorker156 } from "./pbi-156.steps.ts";
import { ctx as p157, lockSessions, terminate, watch } from "./pbi-157.steps.ts";
import { start as start396, standingBy, type W } from "./pbi-396.steps.ts";

/** claimNext's pick: the one query of a tick that row locks the item it claims. */
const PICK = (text: string) => /\bfor update of i\b/i.test(text) && /\bskip locked\b/i.test(text);
const SECOND_TICK_MS = 15_000;

type Gate = {
  /** The application_name of the paused worker's connections. */
  app: string;
  who: "the worker" | "the first worker";
  /** Hold the pick before it is sent, or hold its answer once it returns this item id. */
  mode: { before: true } | { after: string };
  fired: boolean;
  reached: boolean;
  released: Promise<void>;
  release: () => void;
  /** How many ticks the paused worker had ended when the pause was reached. */
  ticksAtReach?: number;
};

type Launch = { item: string; tick: number };

type Ctx = {
  gate?: Gate;
  /** Stay paused until the test lets the first worker's claim go. */
  stay?: boolean;
  /** The items held while the paused worker started, by id. */
  held: string[];
  /** Each item's lease generation and run ids when the pause was set, by name. */
  before: Map<string, { generation: number; runs: string[] }>;
  /** Ticks the single worker started, counted as each reads its time. */
  tickStarts: number;
  launches: Launch[];
  /** The single worker's cells put down to "that tick". */
  thatTick?: Launch[];
  second?: W;
  /** The cells the second worker launched in its first tick. */
  firstTick?: string[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi582?: Ctx };
  w.pbi582 ??= { held: [], before: new Map(), tickStarts: 0, launches: [] };
  return w.pbi582;
}

const pool = () => need().pool;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Moving the clocks on past a paused tick ----
//
// A fake clock's advance() waits for the work of each timer it fires, so a tick paused at the claim would hold up
// worker-clocks.ts's passUntil, and every move of every clock after it, until the pause is let go. These steps move the
// scenario's clocks on themselves instead: each clock a chunk at a time, and a clock whose last move hasn't ended, as the
// paused worker's, is left where it is until it has, while the others go on.

const CHUNK_MS = 250;
const moving = new WeakSet<FakeClock>();

function clocksOf(world: object): FakeClock[] {
  const all = [
    w156(world).deps?.clock as FakeClock | undefined,
    ...p157(world).workers.map((w) => w.clock),
    ctx(world).second?.clock,
  ];
  return [...new Set(all.filter((c): c is FakeClock => !!c && typeof c.advance === "function"))];
}

function nudge(world: object): void {
  for (const c of clocksOf(world)) {
    if (moving.has(c)) continue;
    moving.add(c);
    void c.advance(CHUNK_MS).catch(() => {}).finally(() => moving.delete(c));
  }
}

/** Waits until `ok` holds, within `realMs` real milliseconds, moving every clock on that isn't held by a paused tick. */
async function moveUntil(world: object, what: string, ok: () => boolean | Promise<boolean>, realMs = 30_000): Promise<void> {
  const end = Date.now() + realMs;
  while (!(await ok())) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    nudge(world);
    await sleep(10);
  }
}

// ---- The pause ----

type Patched = { query: pg.Client["query"] };
let patched: Patched | undefined;

function patchClaims(world: object): void {
  if (patched) return;
  const proto = pg.Client.prototype as unknown as Patched;
  patched = { query: proto.query };
  const original = patched.query as (...a: unknown[]) => unknown;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const g = ctx(world).gate;
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name;
    if (!g || g.fired || app !== g.app || !PICK(text) || typeof args.at(-1) === "function") return original.apply(this, args);
    if ("before" in g.mode) {
      g.fired = true;
      reach(world, g);
      return g.released.then(() => original.apply(this, args));
    }
    const item = g.mode.after;
    const r = original.apply(this, args);
    if (!(r instanceof Promise)) return r;
    return r.then(async (res: { rows?: { id?: string }[] }) => {
      if (!g.fired && res?.rows?.[0]?.id === item) {
        g.fired = true;
        reach(world, g);
        await g.released;
      }
      return res;
    });
  } as pg.Client["query"];
}

function reach(world: object, g: Gate): void {
  g.ticksAtReach = ticksOf(world, g.who);
  g.reached = true;
}

Before({ tags: "@pbi-582" }, function () {
  const c = ctx(this);
  patchClaims(this);
  // The single worker's `now` counts its ticks, and its launcher puts each cell down to the tick under way.
  const s = p17(this);
  const w = w156(this);
  w.deps = {
    ...w.deps,
    now: () => {
      c.tickStarts++;
      const clock = w.deps?.clock as Clock | undefined;
      return clock ? clock.now() : new Date();
    },
    launcher: {
      async start(env: Record<string, string>) {
        s.started.push(env);
        w.events.push(`cell:${env.ITEM_ID}`);
        w.launched.push(env.ITEM_ID);
        c.launches.push({ item: env.ITEM_ID, tick: c.tickStarts });
        return `cell-${s.started.length}`;
      },
      async stop(name: string) {
        s.stopped.push(name);
      },
    },
  };
});

After({ tags: "@pbi-582" }, function () {
  // A claim still paused is let go, so its worker can stop.
  ctx(this).gate?.release();
  if (!patched) return;
  (pg.Client.prototype as unknown as Patched).query = patched.query;
  patched = undefined;
});

/** Holds every Queued item while a worker that will be paused starts, so none is claimed before the pause is set. */
async function holdQueued(world: object): Promise<void> {
  await rehome(world);
  const ids = (await pool().query<{ id: string }>("update item set held = true where state = 'Queued' and not held returning id")).rows.map((r) => r.id);
  ctx(world).held.push(...ids);
}

BeforeStep({ tags: "@pbi-582" }, async function ({ pickleStep }) {
  if (pickleStep.text === "the first worker is running") await holdQueued(this);
});

function itemId(world: object, name: string): string {
  const id = p17(world).items[name];
  assert.ok(id, `item ${name} was never queued`);
  return id;
}

function ticksOf(world: object, who: Gate["who"]): number {
  const runs = who === "the worker" ? w156(world).worker?.runs : p157(world).workers.find((w) => w.name === "first")?.running?.runs;
  return runs?.get("scheduler tick") ?? 0;
}

function appOf(world: object, who: Gate["who"]): string {
  if (who === "the worker") {
    const s = p157(world).single;
    assert.ok(s, "the worker has no pool of its own");
    return s.app;
  }
  return first(world).app;
}

function first(world: object) {
  const w = p157(world).workers.find((x) => x.name === "first");
  assert.ok(w, "no first worker was started");
  return w;
}

/** Sets the pause on the worker's next claim, notes each item as it stands, and clears the holds set while it started. */
async function setPause(world: object, who: Gate["who"], mode: Gate["mode"]): Promise<void> {
  const c = ctx(world);
  let release!: () => void;
  const released = new Promise<void>((resolve) => void (release = resolve));
  c.gate = { app: appOf(world, who), who, mode, fired: false, reached: false, released, release };
  for (const [name, id] of Object.entries(p17(world).items)) {
    const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [id])).rows[0]?.g;
    const runs = (await pool().query<{ id: string }>("select id from run where item_id = $1", [id])).rows.map((r) => r.id);
    c.before.set(name, { generation, runs });
  }
  if (c.held.length) await pool().query("update item set held = false where id = any($1)", [c.held]);
  c.held = [];
}

function gate(world: object): Gate {
  const g = ctx(world).gate;
  assert.ok(g, "no pause was set on a claim");
  return g;
}

async function reachPause(world: object): Promise<void> {
  const g = gate(world);
  await rehome(world);
  await moveUntil(world, `${g.who}'s tick reaches the pause`, () => g.reached);
}

/** Lets the paused claim go on, and waits for the tick it was in to end. */
async function goOn(world: object): Promise<void> {
  const g = gate(world);
  g.release();
  const n = g.ticksAtReach ?? 0;
  await moveUntil(world, `${g.who}'s paused tick ends`, () => ticksOf(world, g.who) > n);
  await learnItems(world);
}

/** Ends the worker's lock session as an administrator would. */
async function endLockSession(app: string, who: string): Promise<void> {
  const pids = await lockSessions(app);
  assert.ok(pids.length, `${who} held no advisory lock on a connection of its own`);
  await terminate(pids);
}

/** Whether some session holds item `id`'s row lock: the test's own pool can't lock the row. */
async function rowLocked(id: string): Promise<boolean> {
  const client = await pool().connect();
  try {
    await client.query("begin");
    const r = await client.query("select id from item where id = $1 for update skip locked", [id]);
    return r.rowCount === 0;
  } finally {
    await client.query("rollback").catch(() => {});
    client.release();
  }
}

async function stateOf(id: string): Promise<string | undefined> {
  return (await pool().query<{ state: string }>("select state from item where id = $1", [id])).rows[0]?.state;
}

// ---- Given ----

Given("the worker is running", long, async function () {
  await holdQueued(this);
  await startWorker156(this, 1);
  const worker = w156(this).worker;
  assert.ok(worker, "the worker didn't start");
  watch(worker, p157(this).single!);
});

/** Asserts that each named item was created Queued. */
async function assertQueued(world: object, names: string[]): Promise<void> {
  for (const name of names) assert.equal(await stateOf(itemId(world, name)), "Queued", `item ${name} wasn't created Queued`);
}

Given("items {string}, {string} and {string} are queued", long, async function (a: string, b: string, cc: string) {
  for (const name of [a, b, cc]) await newItem(p17(this), name, "Queued");
  await assertQueued(this, [a, b, cc]);
});

Given("items {string} and {string} are queued, {string} first in claim order", long, async function (a: string, b: string, firstName: string) {
  const [one, two] = firstName === a ? [a, b] : [b, a];
  await newItem(p17(this), one, "Queued", { rank: 1 });
  await newItem(p17(this), two, "Queued", { rank: 2 });
  await assertQueued(this, [one, two]);
  const ranks = (await pool().query<{ id: string }>(
    "select id from item where id = any($1) order by backlog_rank", [[itemId(this, one), itemId(this, two)]])).rows.map((r) => r.id);
  assert.deepEqual(ranks, [itemId(this, one), itemId(this, two)], `item ${firstName} isn't first in claim order`);
});

Given("item {string} is queued with an open run whose next stage is {string}", long, async function (name: string, stage: string) {
  const id = await newItem(p17(this), name, "Queued");
  const run = (await pool().query<{ id: string }>(
    "insert into run (item_id, next_stage, branch) values ($1, $2, 'factory/pbi-x-r1') returning id", [id, stage])).rows[0].id;
  await pool().query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'understand', 1, 'passed')", [run]);
  await assertQueued(this, [name]);
  const open = (await pool().query<{ next_stage: string }>(
    "select next_stage from run where item_id = $1 and ended_at is null", [id])).rows.map((r) => r.next_stage);
  assert.deepEqual(open, [stage], `item ${name} hasn't one open run whose next stage is ${stage}`);
});

/** Sets the pause, then asserts it is set, not yet reached, on the named worker's connections. */
async function pause(world: object, who: Gate["who"], mode: Gate["mode"]): Promise<void> {
  await setPause(world, who, mode);
  const g = gate(world);
  assert.equal(g.app, appOf(world, who), `the pause isn't set on ${who}'s connections`);
  assert.deepEqual(g.mode, mode);
  assert.equal(g.reached, false, `${who}'s claim was paused before the pause was set`);
}

Given("the worker's next tick will pause after its lock check and before it claims", long, async function () {
  await pause(this, "the worker", { before: true });
});

Given("the first worker's next tick will pause after its lock check and before it claims", long, async function () {
  await pause(this, "the first worker", { before: true });
});

Given("the worker's next claim will pause while it holds item {string}'s row lock", long, async function (name: string) {
  await pause(this, "the worker", { after: itemId(this, name) });
});

Given("the first worker's next claim will pause while it holds item {string}'s row lock", long, async function (name: string) {
  await pause(this, "the first worker", { after: itemId(this, name) });
});

Given("the first worker's claim stays paused until the test lets it go", function () {
  const g = gate(this);
  assert.equal(g.who, "the first worker", "the pause isn't on the first worker's claim");
  assert.ok("after" in g.mode, "no pause on a held row lock was set first");
  ctx(this).stay = true;
});

Given("a second worker has started beside it and is standing by", long, async function () {
  const w = await start396(this, { name: "second", clock: workerClock(this), intervals: { tickMs: SECOND_TICK_MS } });
  ctx(this).second = w;
  if (w.running) await passUntil(this, "the second worker says it is standing by", () => standingBy(w), 10_000);
});

// ---- When ----

When("the worker's tick passes its lock check", long, async function () {
  await reachPause(this);
});

When("the first worker's tick passes its lock check", long, async function () {
  await reachPause(this);
});

When("the worker's tick reaches that pause", long, async function () {
  await reachPause(this);
});

When("the first worker's tick reaches that pause", long, async function () {
  await reachPause(this);
});

When("Postgres ends the worker's lock session", long, async function () {
  const c = p157(this);
  watch(w156(this).worker, c.single!);
  c.stoppedAt = Date.now();
  await endLockSession(c.single!.app, "the worker");
});

When("Postgres ends the first worker's lock session", long, async function () {
  const c = p157(this);
  c.stoppedAt = Date.now();
  await endLockSession(first(this).app, "the first worker");
  // A claim held on a row lock goes on by itself once the session has ended, unless the scenario keeps it paused.
  const g = ctx(this).gate;
  if (g && "after" in g.mode && g.reached && !ctx(this).stay) await goOn(this);
});

When("the worker's tick goes on", long, async function () {
  await goOn(this);
});

When("the first worker's tick goes on", long, async function () {
  await goOn(this);
});

When("the worker's claim goes on", long, async function () {
  await goOn(this);
});

When("the test lets the first worker's claim go on", long, async function () {
  await goOn(this);
});

When("the worker's claim transaction has ended", long, async function () {
  const app = gate(this).app;
  const end = Date.now() + 15_000;
  for (;;) {
    const open = (await pool().query("select 1 from pg_stat_activity where application_name = $1 and xact_start is not null", [app])).rowCount!;
    if (!open) return;
    assert.ok(Date.now() < end, "the worker's claim transaction never ended");
    await sleep(25);
  }
});

When("the second worker takes the lock", long, async function () {
  const w = ctx(this).second;
  assert.ok(w?.running, "no second worker is running");
  await rehome(this);
  await moveUntil(this, "the second worker takes the worker lock", async () => (await lockSessions(w.app)).length > 0, 60_000);
});

When("the second worker runs its first tick", long, async function () {
  const c = ctx(this);
  const w = c.second!;
  const ticks = () => w.running?.runs.get("scheduler tick") ?? 0;
  await moveUntil(this, "the second worker ends its first tick", () => ticks() >= 1, 60_000);
  c.firstTick = [...w.launched];
  await learnItems(this);
});

When("the worker ticks once more", long, async function () {
  const c = ctx(this);
  await rehome(this);
  // The tick under way now, if any, started before the item was queued. "That tick" is the next to start, or that one.
  const q = c.tickStarts;
  const from = c.launches.length;
  await passUntil(this, "the worker ends the tick after the item was queued", () => c.tickStarts >= q + 2, 30_000);
  c.thatTick = c.launches.slice(from).filter((l) => l.tick <= q + 1);
  await learnItems(this);
});

// ---- Then ----

Then("the worker launched no cell for item {string}", function (name: string) {
  const id = itemId(this, name);
  assert.ok(!w156(this).launched.includes(id), `the worker launched a cell for item ${name}`);
});

Then("the worker launched no cell", function () {
  const names = Object.entries(p17(this).items).filter(([, id]) => w156(this).launched.includes(id)).map(([n]) => n);
  assert.deepEqual(w156(this).launched, [], `the worker launched cells for items ${JSON.stringify(names)}`);
});

Then("the first worker launched no cell", function () {
  assert.deepEqual(first(this).launched, [], "the first worker launched a cell");
});

Then("item {string}'s lease generation is unchanged", async function (name: string) {
  const id = itemId(this, name);
  const was = ctx(this).before.get(name);
  assert.ok(was, `item ${name}'s lease generation wasn't noted before the pause`);
  const now = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [id])).rows[0]?.g;
  assert.equal(now, was.generation, `item ${name}'s lease generation went from ${was.generation} to ${now}`);
});

Then("no session holds a row lock on item {string}", async function (name: string) {
  assert.ok(!(await rowLocked(itemId(this, name))), `a session holds item ${name}'s row lock`);
});

Then("no session holds a row lock on any of items {string}, {string} and {string}", async function (a: string, b: string, cc: string) {
  const locked: string[] = [];
  for (const name of [a, b, cc]) if (await rowLocked(itemId(this, name))) locked.push(name);
  assert.deepEqual(locked, [], `sessions hold the row locks of items ${JSON.stringify(locked)}`);
});

async function eachIs(world: object, names: string[], expected: string): Promise<void> {
  const states = await Promise.all(names.map(async (n) => [n, await stateOf(itemId(world, n))] as const));
  const off = states.filter(([, s]) => s !== expected);
  assert.deepEqual(off, [], `not every item is ${expected}: ${JSON.stringify(Object.fromEntries(states))}`);
}

Then("items {string}, {string} and {string} are each {string}", long, async function (a: string, b: string, cc: string, expected: string) {
  await eachIs(this, [a, b, cc], expected);
});

Then("items {string} and {string} are each {string}", long, async function (a: string, b: string, expected: string) {
  await eachIs(this, [a, b], expected);
});

Then("exactly {int} of items {string}, {string} and {string} are {string}", long, async function (n: number, a: string, b: string, cc: string, expected: string) {
  const states = await Promise.all([a, b, cc].map(async (x) => [x, await stateOf(itemId(this, x))] as const));
  assert.equal(states.filter(([, s]) => s === expected).length, n, `items' states: ${JSON.stringify(Object.fromEntries(states))}`);
});

Then("the worker's claim of item {string} did not commit", async function (name: string) {
  const id = itemId(this, name);
  const was = ctx(this).before.get(name);
  assert.ok(was, `item ${name} wasn't noted before the pause`);
  const row = (await pool().query<{ state: string; g: number; owner: string | null }>(
    "select state, lease_generation as g, lease_owner as owner from item where id = $1", [id])).rows[0];
  assert.ok(row.state !== "InProgress" && row.g === was.generation,
    `the worker's claim of item ${name} committed: it is ${row.state} at lease generation ${row.g} (was ${was.generation}), leased to ${row.owner}`);
});

Then("item {string} has no run the claim started", async function (name: string) {
  const id = itemId(this, name);
  const was = ctx(this).before.get(name)?.runs ?? [];
  const runs = (await pool().query<{ id: string }>("select id from run where item_id = $1", [id])).rows.map((r) => r.id);
  const started = runs.filter((r) => !was.includes(r));
  assert.deepEqual(started, [], `item ${name} has ${started.length} run(s) the claim started`);
});

Then("item {string}'s open run still has the next stage {string}", async function (name: string, stage: string) {
  const id = itemId(this, name);
  const runs = (await pool().query<{ next_stage: string | null }>("select next_stage from run where item_id = $1 and ended_at is null", [id])).rows;
  assert.equal(runs.length, 1, `item ${name} has ${runs.length} open runs`);
  assert.equal(runs[0].next_stage, stage);
});

Then("the second worker launched a cell for item {string} in its first tick", function (name: string) {
  const id = itemId(this, name);
  const got = ctx(this).firstTick;
  assert.ok(got, "the second worker never ran its first tick");
  assert.ok(got.includes(id), `the second worker's first tick launched ${JSON.stringify(got)}, no cell for item ${name}`);
});

Then("the second worker launched cells for items {string} and {string} in its first tick", function (a: string, b: string) {
  const got = ctx(this).firstTick;
  assert.ok(got, "the second worker never ran its first tick");
  const missing = [a, b].filter((n) => !got.includes(itemId(this, n)));
  assert.deepEqual(missing, [], `the second worker's first tick launched no cell for items ${JSON.stringify(missing)}`);
});

Then("the worker launched a cell for item {string} in that tick", function (name: string) {
  const got = ctx(this).thatTick;
  assert.ok(got, "the worker never ticked once more");
  assert.ok(got.some((l) => l.item === itemId(this, name)), `the worker launched no cell for item ${name} in that tick: ${JSON.stringify(got)}`);
});

Then("the worker launched cells for {int} items in that tick", function (n: number) {
  const got = ctx(this).thatTick;
  assert.ok(got, "the worker never ticked once more");
  assert.equal(new Set(got.map((l) => l.item)).size, n, `the worker launched ${JSON.stringify(got)} in that tick`);
});
