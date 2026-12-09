// Step definitions for features/pbi-435-late-takeover-passes-every-time.feature.
//
// The workers are PBI 157's and PBI 396's. "The first worker is running" is PBI 157's first worker, on a fake clock of
// its own from features/support/worker-clocks.ts. The second worker is started by PBI 396's start(), on a fake clock
// that reads the scenario's time, and that clock is added to the scenario's clocks, so moving "the second worker's fake
// clock" moves the first worker's on with it, as real time would. PBI 157's hooks run for @pbi-435, so the workers stop
// and their pools and proxies close once the scenario ends. The second worker sits in PBI 157's list of workers, so
// PBI 157's "launched no cell" and "exits with an error" steps read it.
//
// "The first worker will hear of its lost lock N seconds late". A hook patches pg.Client so that the first worker's lock
// client, the one of its clients that tried for the worker lock, gets its "error" and "end" events, and the failure of
// any query it sent, only N real seconds after the lock loss step began. Postgres has ended the session by then, so the
// lock is free from the start. In a run of `npm run bdd:repeat`, the same hook reads N from PBI435_LATE_NOTICE_S for
// PBI 157's scenarios, which "the first worker hears of its lost lock N seconds late in every run" sets through PBI
// 376's steps.
//
// PBI 376's "kept from ever taking the worker lock" and "takes the worker lock only 45 seconds after" Givens set their
// faults for @pbi-435 scenarios in this process: PBI 376's hooks read them from the scenario's own context.
//
// "Every scheduler tick of the second worker fails": the second worker is started with a `now` that reads its clock, and
// throws once this Given has run, so each tick fails as it starts. The worker reads that `now` once as each scheduler
// tick begins, only while it holds the worker lock, so the same `now` records each tick, with its clock's time, in
// `ticks` for PBI 581's steps. The second worker ticks SECOND_TICK_MS apart on its clock, 1 second, so a takeover late in
// the 30 seconds still leaves it ticks to claim the item (PBI 581).
//
// When "the second worker has launched a cell for item H" fails, its message says whether the second worker took the
// worker lock, and when on its clock, and lists each scheduler tick it ran after taking it, with its clock's time and
// the items that tick claimed, or "claimed nothing" (src/bdd/standby-ticks.ts).
//
// PBI 581's @ac-1 and @ac-3 scenarios run this file's steps and hooks in this process, as this file's own do.
//
// The log lines. PBI 157's logger stamps each line of the second worker's log with the time its clock read as the line
// was logged. "Shows the time on the second worker's clock when that step happened" means the line holds that time, as
// an ISO 8601 string, with or without its milliseconds. The worker is expected to log:
// - for the retry that found the lock free, a line saying it "retried the worker lock" and found it "free";
// - a line saying it "took the worker lock";
// - a line saying it "launched the cell for item <name>", the item's id or external id;
// - when it hasn't launched the cell 30 seconds after the lock loss, a line saying it "hasn't launched" (or "has not
//   launched") the cell "30 seconds after the lock loss", and "the last step it reached was" retrying the worker lock or
//   taking the worker lock.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import pg from "pg";
import { fakeClock } from "../../src/clock.ts";
import { describeTicks, type Tick } from "../../src/bdd/standby-ticks.ts";
import { addClock, pass, passWithin } from "../support/worker-clocks.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p17, newItem } from "./pbi-17.steps.ts";
import { learnItems, rehome } from "./pbi-156.steps.ts";
import { ctx as p157, sinceStop } from "./pbi-157.steps.ts";
import { ctx as p376 } from "./pbi-376.steps.ts";
import { start as start396, standingBy, type W } from "./pbi-396.steps.ts";

const LATE_ENV = "PBI435_LATE_NOTICE_S";
/** The takeover's deadline from the lock loss, on the second worker's clock. */
export const DEADLINE_S = 30;
/** Where the second worker's clock reads when the scenario names no time. */
const DEFAULT_START = "2026-01-01T00:00:00Z";

/** How far apart, on its clock, the second worker's scheduler ticks (PBI 581). */
export const SECOND_TICK_MS = 1_000;

/** One scheduler tick of the second worker: its clock's time as it began, and where w.launched stood then. */
export type { Tick };

type Ctx = {
  /** How late, in real milliseconds, the first worker hears of its lost lock. */
  lateMs?: number;
  /** Every scheduler tick of the second worker fails. */
  failTicks?: boolean;
  second?: W;
  /** Each scheduler tick the second worker began, in order. */
  ticks: Tick[];
  /** The item the second worker's scheduler is kept from claiming (PBI 581). */
  keepFrom?: string;
  /** The scheduler tick, in ms on its clock, the second worker was started with (PBI 581). */
  tickMs?: number;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi435?: Ctx };
  w.pbi435 ??= { ticks: [] };
  return w.pbi435;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, ok: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    await sleep(25);
  }
}

// ---- The late lock-loss notice ----

type Patched = { query: pg.Client["query"]; emit: pg.Client["emit"] };
let patched: Patched | undefined;
/** The events held back, so the After hook can hand any still held to the client at once. */
let held: { timer: NodeJS.Timeout; fire: () => void }[] = [];

/** Holds back the first worker's lock client's news of its end until `lateMs()` after the lock loss. */
function delayNotice(world: object, lateMs: () => number | undefined): void {
  if (patched) return;
  const proto = pg.Client.prototype as unknown as Patched;
  patched = { query: proto.query, emit: proto.emit };
  const original = patched;
  const lockClients = new WeakSet<object>();
  const firstApp = () => p157(world).workers.find((w) => w.name === "first")?.app;
  /** The real milliseconds left until the first worker may hear of the loss: 0 until the loss, or with no delay set. */
  const left = () => {
    const late = lateMs();
    const lostAt = p157(world).stoppedAt;
    if (!late || lostAt === undefined) return 0;
    return Math.max(lostAt + late - Date.now(), 0);
  };
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name;
    if (app && app === firstApp() && text.includes("pg_try_advisory_lock")) lockClients.add(this);
    const r = (original.query as (...a: unknown[]) => unknown).apply(this, args);
    if (!lockClients.has(this) || !(r instanceof Promise)) return r;
    return r.catch(async (e: unknown) => {
      const ms = left();
      if (ms) await sleep(ms);
      throw e;
    });
  } as pg.Client["query"];
  proto.emit = function (this: pg.Client, event: string | symbol, ...args: unknown[]) {
    const ms = lockClients.has(this) && (event === "error" || event === "end") ? left() : 0;
    if (!ms) return (original.emit as (...a: unknown[]) => boolean).call(this, event, ...args);
    let done = false;
    const fire = () => {
      if (done) return;
      done = true;
      (original.emit as (...a: unknown[]) => boolean).call(this, event, ...args);
    };
    held.push({ timer: setTimeout(fire, ms), fire });
    return true;
  } as pg.Client["emit"];
}

const OWN_TAGS = "@pbi-435 or (@pbi-581 and (@ac-1 or @ac-3))";

Before({ tags: `@pbi-157 or ${OWN_TAGS}` }, function ({ pickle }) {
  const own = pickle.tags.some((t) => t.name === "@pbi-435" || t.name === "@pbi-581");
  const fromEnv = Number(process.env[LATE_ENV]);
  // In a run of bdd:repeat in CI's conditions (PBI 581), this file's own scenarios hear late by PBI435_LATE_NOTICE_S too,
  // unless the scenario sets its own delay.
  if (own) delayNotice(this, () => ctx(this).lateMs ?? (fromEnv > 0 ? fromEnv * 1_000 : undefined));
  else if (fromEnv > 0) {
    // Said in the run's output, so a run of bdd:repeat shows the fault was set.
    process.stderr.write(`PBI435: the first worker hears of its lost lock ${fromEnv} seconds late\n`);
    delayNotice(this, () => fromEnv * 1_000);
  }
});

After({ tags: `@pbi-157 or ${OWN_TAGS}` }, function () {
  if (!patched) return;
  const proto = pg.Client.prototype as unknown as Patched;
  proto.query = patched.query;
  proto.emit = patched.emit;
  patched = undefined;
  for (const h of held) {
    clearTimeout(h.timer);
    h.fire();
  }
  held = [];
});

// ---- The second worker ----

async function startSecond(world: object, at: string): Promise<void> {
  const c = ctx(world);
  const clock = fakeClock(new Date(at));
  addClock(world, clock);
  let w: W | undefined;
  // The worker reads `now` once as each scheduler tick begins, and only once it holds the worker lock, so each call is
  // one tick after it took the lock.
  const now = () => {
    c.ticks.push({ at: clock.now(), launchedFrom: w?.launched.length ?? 0 });
    if (c.failTicks) throw new Error("PBI 435: this scheduler tick fails, as the scenario set");
    return clock.now();
  };
  const intervals = { tickMs: SECOND_TICK_MS };
  c.tickMs = intervals.tickMs;
  w = await start396(world, { name: "second", clock, intervals, deps: { now } });
  c.second = w;
  if (w.running) await until("the second worker says it is standing by", () => standingBy(w), 10_000);
}

export function second(world: object): W {
  const w = ctx(world).second;
  assert.ok(w, "no second worker was started");
  const c = p157(world);
  if (c.missing) assert.fail(c.missing);
  if (w.startError !== undefined) {
    const e = w.startError;
    assert.fail(`the second worker failed to start: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  }
  return w;
}

function first(world: object) {
  const w = p157(world).workers.find((x) => x.name === "first");
  assert.ok(w, "no first worker was started");
  return w;
}

export function itemId(world: object, name: string): string {
  const id = p17(world).items[name];
  assert.ok(id, `item ${name} was never queued`);
  return id;
}

// ---- Given ----

Given("a second worker on a fake clock has started beside it and is standing by", long, async function () {
  await startSecond(this, DEFAULT_START);
});

Given("a second worker on a fake clock that reads {string} has started beside it and is standing by", long, async function (at: string) {
  await startSecond(this, at);
});

Given("the first worker will hear of its lost lock {float} seconds late", function (s: number) {
  ctx(this).lateMs = s * 1_000;
});

Given("the first worker hears of its lost lock {float} seconds late in every run", function (s: number) {
  p376(this).env = { [LATE_ENV]: String(s) };
});

Given("every scheduler tick of the second worker fails", function () {
  ctx(this).failTicks = true;
});

// ---- When ----

When("item {string} is queued before the first worker hears of its lost lock", long, async function (name: string) {
  const late = ctx(this).lateMs;
  const lostAt = p157(this).stoppedAt;
  assert.ok(late, "the scenario set no delay before the first worker hears of its lost lock");
  assert.ok(lostAt !== undefined, "the first worker's lock connection wasn't ended before the item was queued");
  await newItem(p17(this), name, "Queued");
  // The first worker's notice is held back until lostAt + late on the real clock, so it hasn't come yet if that's ahead.
  const left = lostAt + late - Date.now();
  assert.ok(left > 0, `item ${name} was queued ${-left} ms after the first worker heard of its lost lock, not before`);
  assert.equal(first(this).exit, undefined, "the first worker had already stopped when the item was queued");
});

When("the second worker's fake clock moves at most {int} seconds on from the lock loss", long, async function (s: number) {
  const w = ctx(this).second;
  await rehome(this);
  // Every clock of the scenario moves on together, until the second worker has launched a cell or the seconds are up.
  await passWithin(this, 120_000, async () => {
    await rehome(this);
    return (w?.launched.length ?? 0) > 0;
  }, sinceStop(this, s));
  await rehome(this);
  await learnItems(this);
});

When("the second worker's fake clock moves {int} seconds on from the lock loss", long, async function (s: number) {
  await rehome(this);
  await pass(this, sinceStop(this, s));
  await rehome(this);
  await learnItems(this);
});

// ---- Then: the takeover ----

/** The check of the Then below: that the second worker has launched a cell for item `name`. PBI 581 makes it too. */
export async function launchedCheck(world: object, name: string): Promise<void> {
  const w = second(world);
  const id = itemId(world, name);
  if (w.launched.includes(id)) return;
  const state = (await need().pool.query<{ state: string }>("select state from item where id = $1", [id])).rows[0]?.state;
  const took = w.log.lines.findIndex(TOOK);
  const names = Object.fromEntries(Object.entries(p17(world).items).map(([n, i]) => [i, n]));
  const ticks = describeTicks({ tookAt: took < 0 ? undefined : w.log.at[took], ticks: ctx(world).ticks, launched: w.launched, names });
  assert.fail(`the second worker launched no cell for item ${name} within ${DEADLINE_S} seconds of the lock loss on its clock. `
    + `Item ${name} is ${state}, the first worker launched ${JSON.stringify(first(world).launched.includes(id) ? [name] : [])} and the second `
    + `${JSON.stringify(w.launched)}.\n${ticks}\nThe second worker's log:\n${w.log.lines.join("\n")}`);
}

Then("the second worker has launched a cell for item {string}", long, async function (name: string) {
  await launchedCheck(this, name);
});

Then("the first worker launched no cell for item {string}", function (name: string) {
  const id = itemId(this, name);
  assert.ok(!first(this).launched.includes(id), `the first worker launched a cell for item ${name}`);
});

// ---- Then: the second worker's log ----

const RETRIED = (l: string) => /retried the worker lock/i.test(l) && /\bfree\b/i.test(l);
export const TOOK = (l: string) => /took the worker lock/i.test(l);
const launchedLine = (id: string, name: string) => (l: string) =>
  /launched the cell for item/i.test(l) && (l.includes(id) || new RegExp(`\\bitem "?${name}"?(?![\\w-])`).test(l));
const NOT_LAUNCHED = (l: string) => /(hasn't|has not) launched/i.test(l) && /30 seconds after the lock loss/i.test(l);

/** Whether `line` holds `at`, as an ISO 8601 string with or without its milliseconds. */
function shows(line: string, at: Date | undefined): boolean {
  if (!at) return false;
  const iso = at.toISOString();
  return line.includes(iso) || line.includes(iso.replace(/\.\d{3}Z$/, "Z"));
}

/** The index of the one line of the second worker's log that `is` matches. */
function onlyLine(world: object, what: string, is: (l: string) => boolean): number {
  const w = second(world);
  const at = w.log.lines.flatMap((l, i) => (is(l) ? [i] : []));
  assert.equal(at.length, 1, `the second worker's log has ${at.length} lines saying ${what}, not one:\n${w.log.lines.join("\n")}`);
  return at[0];
}

const takeoverLines = (world: object, name: string) => [
  onlyLine(world, "it retried the worker lock and found it free", RETRIED),
  onlyLine(world, "it took the worker lock", TOOK),
  onlyLine(world, `it launched the cell for item ${name}`, launchedLine(itemId(world, name), name)),
];

/** The item whose cell the scenario's takeover lines are about: the one item it queued. */
function queuedName(world: object): string {
  const names = Object.keys(p17(world).items);
  assert.equal(names.length, 1, `the scenario queued ${JSON.stringify(names)}, not one item`);
  return names[0];
}

Then("the second worker's log has exactly one line saying it retried the worker lock and found it free", function () {
  onlyLine(this, "it retried the worker lock and found it free", RETRIED);
});

Then("the second worker's log has exactly one line saying it took the worker lock", function () {
  onlyLine(this, "it took the worker lock", TOOK);
});

Then("the second worker's log has exactly one line saying it launched the cell for item {string}", function (name: string) {
  onlyLine(this, `it launched the cell for item ${name}`, launchedLine(itemId(this, name), name));
});

Then("those three lines come in that order", function () {
  const at = takeoverLines(this, queuedName(this));
  assert.deepEqual([...at].sort((a, b) => a - b), at, `the lines came at ${JSON.stringify(at)} in the second worker's log`);
});

Then("each of those lines shows the time on the second worker's clock when that step happened", function () {
  const w = second(this);
  for (const i of takeoverLines(this, queuedName(this))) {
    assert.ok(shows(w.log.lines[i], w.log.at[i]), `"${w.log.lines[i]}" doesn't show ${w.log.at[i]?.toISOString()}, the second worker's clock as it logged it`);
  }
});

// ---- Then: no cell 30 seconds after the lock loss ----

function notLaunched(world: object): number {
  const w = second(world);
  const at = w.log.lines.flatMap((l, i) => (NOT_LAUNCHED(l) ? [i] : []));
  assert.ok(at.length, `the second worker's log doesn't say it hasn't launched the cell 30 seconds after the lock loss:\n${w.log.lines.join("\n")}`);
  return at.at(-1)!;
}

Then("the second worker's log says it hasn't launched the cell 30 seconds after the lock loss", function () {
  notLaunched(this);
});

Then("that line says the last step it reached was retrying the worker lock", function () {
  const l = second(this).log.lines[notLaunched(this)];
  assert.match(l, /last step it reached was (retrying|it retried) the worker lock/i);
});

Then("that line says the last step it reached was taking the worker lock", function () {
  const l = second(this).log.lines[notLaunched(this)];
  assert.match(l, /last step it reached was (taking|it took) the worker lock/i);
});

Then("that line shows the time on the second worker's clock", function () {
  const w = second(this);
  const i = notLaunched(this);
  assert.ok(shows(w.log.lines[i], w.log.at[i]), `"${w.log.lines[i]}" doesn't show ${w.log.at[i]?.toISOString()}, the second worker's clock as it logged it`);
});
