// Step definitions for features/pbi-377-worker-started-again-after-lost-lock.feature.
//
// Apart from the @local scenarios, the worker resource is src/worker/restart.ts's superviseWorker, started in this
// process as the AppHost's worker resource is to start it under `aspire run`: each start runs src/worker/main.ts's
// startWorker. The worker it starts is PBI 156's single worker, on the pool, proxy, log and fake clock PBI 157's hook
// gives that worker, so PBI 157's steps that end its lock connection, cut its network and read its exit work on it
// unchanged, and the supervisor's own lines land in the same log, as they would in the resource's console. The
// supervisor's waits run on that same fake clock (PBI 396), so a scenario's minutes pass in seconds.
//
// Each start is recorded here, with the fake clock's time it began at, and its exit: code 0 when the worker's `done`
// resolves, as it does after stop(); code 1 when the start throws or `done` rejects, as it does once the worker lost the
// worker lock. A wait before a start is the time from the exit before it to that start, on the fake clock.
//
// The database goes down at the worker's proxy: PBI 157's proxy refuses new connections and cuts the open ones, or
// stalls, holding every byte until it answers again.
//
// A Given that needs the worker started again (the database went down and it was started again 4 times, say) does what
// it can and notes what didn't happen, rather than failing, so the scenario fails on the Then that checks the restart.
//
// The @local scenarios run the owner's real `aspire run`, as PBI 158's do. They record what they see in Given and When,
// and assert in Then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import pg from "pg";
import type { FakeClock } from "../../src/clock.ts";
import type { Supervisor, SupervisedRun } from "../../src/worker/restart.ts";
import { LOCK_CHECK_MS, WORKER_LOCK_KEY } from "../../src/worker/main.ts";
import { startedWorker } from "../support/started-workers.ts";
import { pass, passWithin, workerClock } from "../support/worker-clocks.ts";
import { load, long, need } from "./pbi-8.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { board, ctx as w156, fakes, learnItems, rehome, type Running } from "./pbi-156.steps.ts";
import { ctx as c157, handOver, lockSessions, logger, ownPool, terminate, watch, type Log, type Proxy } from "./pbi-157.steps.ts";

/** One start of the worker, and its exit once it has one. Times are the fake clock's, in milliseconds. */
type Start = {
  at: number;
  /** How many lines the worker's log held as it started, so a step can read only this start's lines. */
  logFrom: number;
  /** How many times the board had been polled as it started. */
  polls: number;
  exitAt?: number;
  code?: number;
  error?: unknown;
  /** How many cells had started, by any worker, as it exited. */
  cellsAtExit?: number;
  run?: Running;
};

type Second = { app: string; pool: pg.Pool; proxy: Proxy; log: Log; launched: string[]; running?: Running; stoppedAt?: number };

type Ctx = {
  supervisor?: Supervisor;
  starts: Start[];
  /** Cells started, by any worker, at each start, by its index in `starts`. */
  cellsAtStart: number[];
  missing?: string;
  /** What a Given or When couldn't bring about, for the Then that fails on it. */
  notes: string[];
  /** When the minutes a Then counts starts in began: the database went down, or the worker resource started. */
  periodFrom?: number;
  backAt?: number;
  /** How many starts there had been when the database came back. */
  startsAtBack?: number;
  endedAt?: number;
  startsAtEnd?: number;
  second?: Second;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi377?: Ctx };
  w.pbi377 ??= { starts: [], cellsAtStart: [], notes: [] };
  return w.pbi377;
}

/** Whether the scenario is one of this file's that run a worker in this process, whose minutes PBI 134's step passes here. */
export function isPbi377(world: object): boolean {
  return (world as { pbi377?: Ctx }).pbi377 !== undefined;
}

/** Moves the scenario's fake clocks `ms` on, as PBI 134's "{n} minutes pass" does for these scenarios. */
export async function pass377(world: object, ms: number): Promise<void> {
  await pass(world, ms);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const bounded = (p: Promise<unknown> | undefined, ms = 10_000) => Promise.race([Promise.resolve(p).catch(() => undefined), sleep(ms)]);

/** The real time a step waits for something the fake clock bounds, before it gives up on a hung run. */
const GUARD_MS = 180_000;
/** How long a step waits, in real time, for a worker to exit once its lock connection is gone. */
const EXIT_WITHIN_MS = 15_000;
/** How often the second worker, a standby, tries for the worker lock again. */
const STANDBY_RETRY_MS = 200;
/** One chunk of PBI 396's fake clocks, which a time read on them can be late by. */
const SLACK_MS = 250;

/** The clock PBI 157's hook gave the single worker, which the supervisor runs on too. */
function clock(world: object): FakeClock {
  const c = w156(world).deps?.clock as FakeClock | undefined;
  assert.ok(c, "PBI 157's hook gave the worker no fake clock");
  return c;
}
const now = (world: object) => clock(world).now().getTime();

function single(world: object) {
  const s = c157(world).single;
  assert.ok(s, "PBI 157's hook made no pool for the worker");
  return s;
}

const polls = async (world: object) => (await board(world)).calls.filter((call) => call.method === "listEligible").length;
const cells = (world: object) => p17(world).started.length;
const restarts = (c: Ctx) => Math.max(c.starts.length - 1, 0);
const lockHeld = async (world: object) => (await lockSessions(single(world).app)).length > 0;

async function until(what: string, ok: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    await sleep(25);
  }
}

async function within(ms: number, ok: () => boolean | Promise<boolean>): Promise<boolean> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() >= end) return false;
    await sleep(25);
  }
  return true;
}

function fmt(ms: number): string {
  return ms >= 60_000 ? `${(ms / 60_000).toFixed(2)} minutes` : `${(ms / 1000).toFixed(1)} seconds`;
}

/** The waits before each new start, in order: from the exit before it to that start. */
function waits(c: Ctx): number[] {
  return c.starts.slice(1).map((s, i) => s.at - (c.starts[i].exitAt ?? NaN));
}

function history(c: Ctx): string {
  const starts = c.starts.map((s, i) => `start ${i + 1} at ${fmt(s.at - c.starts[0].at)}${s.exitAt === undefined ? "" : `, exit ${s.code} at ${fmt(s.exitAt - c.starts[0].at)}`}`);
  return `${starts.join("; ") || "no start"}${c.notes.length ? `. Before this: ${c.notes.join(" ")}` : ""}`;
}

// ---- The worker resource ----

/** Starts one worker, as the supervisor asks, and records it. */
async function startOne(world: object): Promise<SupervisedRun> {
  const c = ctx(world);
  const s = single(world);
  const rec: Start = { at: now(world), logFrom: s.log.lines.length, polls: await polls(world) };
  c.starts.push(rec);
  c.cellsAtStart.push(cells(world));
  const exited = (code: number, error?: unknown) => {
    if (rec.exitAt !== undefined) return;
    rec.exitAt = now(world);
    rec.code = code;
    rec.error = error;
    rec.cellsAtExit = cells(world);
  };
  const mod = await load<{ startWorker(d: object): Promise<Running & SupervisedRun> }>("src/worker/main.ts");
  if (!mod) {
    c.missing = "src/worker/main.ts doesn't exist";
    exited(1, new Error(c.missing));
    throw new Error(c.missing);
  }
  // PBI 17's state steps check that a scheduler ran. Here it's the worker's.
  p17(world).ticked = true;
  let run: Running & SupervisedRun;
  try {
    run = await mod.startWorker({ pool: s.pool, ...(await fakes(world)), ...w156(world).deps });
  } catch (e) {
    exited(1, e);
    throw e;
  }
  rec.run = run;
  run.done.then(() => exited(0), (e: unknown) => exited(1, e));
  // PBI 157's steps read the worker that runs now: its exit, and its sessions by the pool's name.
  w156(world).worker = run;
  watch(run, s);
  return run;
}

/** Starts the worker resource: the supervisor, which starts the worker. */
async function startResource(world: object): Promise<void> {
  const c = ctx(world);
  const mod = await load<{ superviseWorker(d: object): Supervisor }>("src/worker/restart.ts");
  if (!mod) {
    c.missing = "src/worker/restart.ts doesn't exist";
    return;
  }
  await rehome(world);
  const s = single(world);
  c.supervisor = mod.superviseWorker({ start: () => startOne(world), clock: clock(world), log: s.log.sink });
  const sup = c.supervisor;
  // Halting it closes the worker's proxy, which cuts every connection, so no worker it started can work on (PBI 419).
  startedWorker(world, { name: "the worker resource", stop: () => sup.stop(), halt: () => s.proxy.close() });
  await until("the worker resource starts the worker", () => c.starts.length > 0, 30_000);
}

const current = (c: Ctx) => c.starts.at(-1);

/**
 * The nth exit, or with no `nth` the exit of the worker started last. A worker winds down on its own clock once it has
 * heard its lock connection close, so the fake clocks move on while the step waits, up to two lock checks, and real time
 * up to EXIT_WITHIN_MS.
 */
async function lastExit(world: object, nth?: number): Promise<{ start: Start; index: number }> {
  const c = ctx(world);
  if (c.missing) assert.fail(c.missing);
  const index = nth === undefined ? c.starts.length - 1 : nth - 1;
  const exited = () => nth === undefined
    ? c.starts[index]?.exitAt !== undefined
    : c.starts.filter((s) => s.exitAt !== undefined).length >= nth;
  await passWithin(world, EXIT_WITHIN_MS, exited, LOCK_CHECK_MS * 2);
  if (nth === undefined) {
    const start = c.starts[index];
    assert.ok(start?.exitAt !== undefined, `the worker never exited: ${history(c)}`);
    return { start, index };
  }
  const found = c.starts.map((s, i) => ({ start: s, index: i })).filter((x) => x.start.exitAt !== undefined)[nth - 1];
  assert.ok(found, `the worker exited fewer than ${nth} times: ${history(c)}`);
  return found;
}

/** That the worker was started again within `s` seconds of the exit of start `index`, moving the fake clock on. */
async function startedAgainWithin(world: object, s: number, exit: { start: Start; index: number }): Promise<void> {
  const c = ctx(world);
  const exitAt = exit.start.exitAt!;
  const left = Math.max(s * 1_000 - (now(world) - exitAt), 0);
  await passWithin(world, GUARD_MS, () => c.starts.length > exit.index + 1, left);
  const next = c.starts[exit.index + 1];
  assert.ok(next, `the worker wasn't started again within ${s} seconds of its exit with code ${exit.start.code}: ${history(c)}`);
  assert.ok(next.at - exitAt <= s * 1_000 + SLACK_MS, `the worker was started again ${fmt(next.at - exitAt)} after its exit, not within ${s} seconds: ${history(c)}`);
}

/** Ends the worker's lock session as an administrator would, and waits until Postgres has let it go. */
async function endLock(world: object): Promise<void> {
  const s = single(world);
  watch(w156(world).worker, s);
  const pids = await lockSessions(s.app);
  if (!pids.length) {
    ctx(world).notes.push("The worker held no advisory lock when its lock connection was to be ended.");
    return;
  }
  await terminate(pids);
  await until("Postgres no longer lists the worker's lock session", async () =>
    !(await need().pool.query("select 1 from pg_stat_activity where pid = any($1::int[])", [pids])).rowCount, 10_000);
}

/** Takes the database down at the worker's proxy: no new connection, and every open one cut. */
function down(world: object): void {
  const p = single(world).proxy;
  p.refuse();
  p.cut();
}

async function workerLockHolders(): Promise<number[]> {
  return (await need().pool.query<{ pid: number }>(
    `select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
       and classid = 0 and objid = $1 and objsubid = 1 and granted`, [WORKER_LOCK_KEY])).rows.map((r) => r.pid);
}

/** The durations a log line names, in milliseconds: "12 seconds", "1.5 minutes", "500 ms", "2m30s" read as its parts. */
function durations(line: string): number[] {
  const unit: Record<string, number> = { ms: 1, millisecond: 1, milliseconds: 1, s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000 };
  return [...line.matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)\b/gi)]
    .map((m) => Number(m[1]) * unit[m[2].toLowerCase()]);
}

/** Whether a line of the worker's log says how long it waits, to within a second or a tenth, as `ms`. */
function namesWait(line: string, ms: number): boolean {
  if (!/wait/i.test(line)) return false;
  const tolerance = Math.max(1_000, ms / 10);
  return durations(line).some((d) => Math.abs(d - ms) <= tolerance);
}

const NOT_AGAIN = /(won't|will not|isn't|is not|not)\b.*\b(start|restart)/i;

function logLines(world: object, from = 0): string[] {
  return single(world).log.lines.slice(from);
}

// ---- Hooks ----

Before({ tags: "@pbi-377 and not @local" }, function () {
  ctx(this);
});

After({ tags: "@pbi-377 and not @local", ...long }, async function () {
  const c = ctx(this);
  // Before PBI 157's hook, which runs after this one, stops the worker it knows and closes its pool.
  await bounded(c.supervisor?.stop());
  for (const s of c.starts) await bounded(s.run?.stop(), 2_000);
  if (c.second) {
    await bounded(c.second.running?.stop());
    await c.second.proxy.close();
    await bounded(c.second.pool.end());
  }
});

// ---- Given ----

Given("the worker resource is running under `aspire run` and holds the worker lock", long, async function () {
  const c = ctx(this);
  await startResource(this);
  if (c.missing) return;
  const first = c.starts[0];
  await until("the worker started", () => first.run !== undefined || first.exitAt !== undefined, 30_000);
  assert.ok(first.run, `the worker failed to start: ${String(first.error)}`);
  await passWithin(this, 60_000, () => lockHeld(this), 60_000);
  assert.ok(await lockHeld(this), "the worker resource's worker never took the worker lock");
  await passWithin(this, 60_000, () => (first.run!.runs.get("scheduler tick") ?? 0) >= 1, 60_000);
});

Given("the worker resource is running under `aspire run` and has polled the board once", long, async function () {
  const c = ctx(this);
  await startResource(this);
  if (c.missing) return;
  const first = c.starts[0];
  await until("the worker started", () => first.run !== undefined || first.exitAt !== undefined, 30_000);
  assert.ok(first.run, `the worker failed to start: ${String(first.error)}`);
  await passWithin(this, 60_000, async () => (await polls(this)) >= 1, 60_000);
  assert.ok((await polls(this)) >= 1, "the worker resource's worker never polled the board");
});

Given("a second worker is running beside it as a standby", long, async function () {
  const c = ctx(this);
  const own = await ownPool("second");
  const log = logger("second worker");
  const second: Second = { ...own, log, launched: [] };
  c.second = second;
  const mod = await load<{ startWorker(d: object): Promise<Running> }>("src/worker/main.ts");
  assert.ok(mod, "src/worker/main.ts doesn't exist");
  const s = p17(this);
  second.running = await mod.startWorker({
    ...(await fakes(this)),
    ...w156(this).deps,
    pool: own.pool,
    launcher: {
      async start(env: Record<string, string>) {
        s.started.push(env);
        second.launched.push(env.ITEM_ID);
        return `second-cell-${second.launched.length}`;
      },
      async stop(cell: string) {
        s.stopped.push(cell);
      },
    },
    log: log.sink,
    clock: workerClock(this),
    // The scenario has the standby take the lock before the worker it lost it from is started again. The standby
    // retries often, so it does even when that start comes only a moment after the exit.
    lockRetryMs: STANDBY_RETRY_MS,
  });
  handOver(this, "the second worker", () => second.running, own);
  await until("the second worker stands by", () => log.lines.some((l) => /stand(s|ing)? by/i.test(l)), 30_000);
});

Given("the database refuses every connection", function () {
  single(this).proxy.refuse();
});

Given("the database went down and the worker has been started again {int} times", long, async function (n: number) {
  const c = ctx(this);
  down(this);
  // As long as a worker that backs off up to 5 minutes takes for n starts, and more.
  // The nth start has failed too, so the worker is waiting again when the database comes back.
  const ok = await passWithin(this, GUARD_MS, () => restarts(c) >= n && current(c)?.exitAt !== undefined, (n + 2) * 5 * 60_000);
  if (!ok) c.notes.push(`The database went down, and the worker was started again ${restarts(c)} times, not ${n}.`);
});

Given("the database came back and the worker has held the worker lock for {int} minutes since", long, async function (m: number) {
  const c = ctx(this);
  single(this).proxy.accept();
  const took = await passWithin(this, GUARD_MS, async () => (await lockHeld(this)) && current(c)?.exitAt === undefined, 10 * 60_000);
  if (!took) c.notes.push("The database came back, and no worker took the worker lock within 10 minutes.");
  await pass(this, m * 60_000);
  if (!(await lockHeld(this))) c.notes.push(`The worker didn't hold the worker lock ${m} minutes after the database came back.`);
});

Given("the database went down and the worker is waiting to be started again", long, async function () {
  const c = ctx(this);
  down(this);
  const exited = await within(EXIT_WITHIN_MS, () => current(c)?.exitAt !== undefined);
  if (!exited) c.notes.push("The database went down, and the worker didn't exit.");
});

// ---- When ----

When("the database stops answering for longer than the worker's lock check allows", long, async function () {
  const p = single(this).proxy;
  p.stall();
  // A fake clock fires its timers one after another, so a tick stuck on the stalled database would hold back the lock
  // check behind it, and the fake clock stands still here. The stall lasts longer, in real time, than the lock check's
  // query may take, and then the connections it held end, as a timeout ends them. Connections opened from here on stay
  // held until the database answers again.
  await sleep(LOCK_CHECK_MS * 2 + 1_000);
  p.cut();
});

When("the database answers again", function () {
  single(this).proxy.answer();
});

When("the second worker stops", long, async function () {
  const c = ctx(this);
  assert.ok(c.second?.running, "no second worker was started");
  await c.second.running.stop();
  c.second.stoppedAt = now(this);
});

When("the started worker has run with the worker lock for {int} minutes", long, async function (m: number) {
  await pass(this, m * 60_000);
});

When("the worker's lock connection is ended by Postgres again", long, async function () {
  await endLock(this);
});

When("the database goes down and stays down", function () {
  const c = ctx(this);
  c.periodFrom = now(this);
  down(this);
});

When("the worker resource starts under `aspire run`", long, async function () {
  const c = ctx(this);
  c.periodFrom = now(this);
  await startResource(this);
});

When("the database comes back", function () {
  const c = ctx(this);
  single(this).proxy.accept();
  c.backAt = now(this);
  c.startsAtBack = c.starts.length;
});

When("the started worker's lock connection is ended by Postgres within {int} minute of its start", long, async function (m: number) {
  const c = ctx(this);
  const start = current(c);
  if (!start) return;
  const left = m * 60_000 - (now(this) - start.at);
  // The started worker needs the lock before its lock connection can be ended.
  await passWithin(this, GUARD_MS, () => lockHeld(this), Math.max(left - 5_000, 0));
  if (now(this) - start.at >= m * 60_000) c.notes.push(`The started worker didn't take the worker lock within ${m} minute of its start.`);
  await endLock(this);
});

When("the worker stops cleanly and exits with code {int}", long, async function (code: number) {
  assert.equal(code, 0, "a worker that stops cleanly exits with code 0");
  const start = current(ctx(this));
  assert.ok(start?.run, "the worker never started");
  // The worker's own clean stop: its `done` resolves, which is its process's exit with code 0.
  await start.run.stop();
});

When("`aspire run` ends", long, async function () {
  const c = ctx(this);
  c.endedAt = now(this);
  c.startsAtEnd = c.starts.length;
  await bounded(c.supervisor?.stop(), 30_000);
});

// ---- Then ----

Then("within {int} seconds of that exit, the worker is started again", long, async function (s: number) {
  await startedAgainWithin(this, s, await lastExit(this));
});

Then("within {int} seconds of the worker's exit, the worker is started again", long, async function (s: number) {
  await startedAgainWithin(this, s, await lastExit(this));
});

Then("within {int} seconds of that second exit, the worker is started again", long, async function (s: number) {
  await startedAgainWithin(this, s, await lastExit(this, 2));
});

Then("the started worker takes the worker lock", long, async function () {
  const c = ctx(this);
  assert.ok(c.starts.length > 1, `the worker was never started again: ${history(c)}`);
  const ok = await passWithin(this, GUARD_MS, async () => current(c)!.exitAt === undefined && (await lockHeld(this)), 60_000);
  assert.ok(ok, `the started worker didn't take the worker lock within a minute: ${history(c)}`);
});

Then("within one scheduler tick a cell starts for item {string}", long, async function (name: string) {
  await rehome(this);
  const id = p17(this).items[name];
  assert.ok(id, `item ${name} was never queued`);
  // PBI 156's worker ticks every 100 ms. A tick may be under way as the item is queued, so two ticks and some slack.
  const ok = await passWithin(this, 30_000, async () => {
    await rehome(this);
    return p17(this).started.some((env) => env.ITEM_ID === id);
  }, 1_000);
  await learnItems(this);
  assert.ok(ok, `no cell started for item ${name} within one scheduler tick`);
});

Then("the started worker polls the board", long, async function () {
  const c = ctx(this);
  const start = current(c);
  assert.ok(start && c.starts.length > 1, `the worker was never started again: ${history(c)}`);
  const ok = await passWithin(this, GUARD_MS, async () => (await polls(this)) > start.polls, 30_000);
  assert.ok(ok, "the started worker didn't poll the board within 30 seconds");
});

Then("the second worker takes the worker lock", long, async function () {
  const c = ctx(this);
  assert.ok(c.second, "no second worker was started");
  const app = c.second.app;
  const ok = await passWithin(this, GUARD_MS, async () => (await lockSessions(app)).length > 0, 60_000);
  assert.ok(ok, "the second worker didn't take the worker lock within a minute");
});

Then("the started worker's log records that another worker holds the lock and it is standing by", long, async function () {
  const c = ctx(this);
  const start = current(c);
  assert.ok(start && c.starts.length > 1, `the worker was never started again: ${history(c)}`);
  const ok = await within(5_000, () => logLines(this, start.logFrom).some((l) => /another worker holds the (worker )?lock/i.test(l) && /stand(s|ing)? by/i.test(l)));
  assert.ok(ok, `the started worker's log says nothing of standing by: ${JSON.stringify(logLines(this, start.logFrom))}`);
});

Then("within {int} seconds of the second worker stopping, the started worker takes the worker lock", long, async function (s: number) {
  const c = ctx(this);
  assert.ok(c.second?.stoppedAt !== undefined, "the second worker never stopped");
  assert.ok(c.starts.length > 1, `the worker was never started again: ${history(c)}`);
  const left = Math.max(s * 1_000 - (now(this) - c.second.stoppedAt), 0);
  const ok = await passWithin(this, GUARD_MS, async () => current(c)!.exitAt === undefined && (await lockHeld(this)), left);
  assert.ok(ok, `the started worker didn't take the worker lock within ${s} seconds of the second worker stopping`);
});

Then("the started worker launches a cell for item {string}", long, async function (name: string) {
  const c = ctx(this);
  assert.ok(c.starts.length > 1, `the worker was never started again: ${history(c)}`);
  const ok = await passWithin(this, GUARD_MS, async () => {
    await rehome(this);
    const id = p17(this).items[name];
    return id !== undefined && w156(this).launched.includes(id);
  }, 30_000);
  await learnItems(this);
  assert.ok(ok, `the started worker didn't launch a cell for item ${name} within 30 seconds`);
});

Then("no worker launched a cell between the exit and the next start", long, async function () {
  const c = ctx(this);
  const { start, index } = await lastExit(this, 1);
  const until = c.cellsAtStart[index + 1] ?? cells(this);
  assert.equal(until - start.cellsAtExit!, 0, `${until - start.cellsAtExit!} cell(s) started between the worker's exit and its next start`);
});

Then("the worker's log records that it exited with a non-zero code and is being started again", long, async function () {
  const c = ctx(this);
  const { start, index } = await lastExit(this, 1);
  const next = c.starts[index + 1];
  assert.ok(next, `the worker was never started again: ${history(c)}`);
  const lines = logLines(this, start.logFrom).slice(0, next.logFrom - start.logFrom);
  const ok = lines.some((l) => /non-?zero|code [1-9]\d*/i.test(l) && /(start(ed|ing)?( it)? again|restart)/i.test(l));
  assert.ok(ok, `the worker's log doesn't say it exited with a non-zero code and is being started again: ${JSON.stringify(lines)}`);
});

Then("the worker's log records how long it waited before starting again", long, async function () {
  const c = ctx(this);
  const w = waits(c);
  assert.ok(w.length > 0, `the worker was never started again: ${history(c)}`);
  const lines = logLines(this, c.starts[0].logFrom);
  assert.ok(lines.some((l) => namesWait(l, w[0])), `the worker's log doesn't say it waited ${fmt(w[0])}: ${JSON.stringify(lines)}`);
});

Then("the worker was started again more than once", function () {
  const c = ctx(this);
  assert.ok(restarts(c) > 1, `the worker was started again ${restarts(c)} time(s): ${history(c)}`);
});

Then("each wait before a new start was at least as long as the wait before it", function () {
  const c = ctx(this);
  const w = waits(c);
  // With fewer than two waits there's nothing to compare, and the worker wasn't backing off but never started again.
  assert.ok(w.length >= 2, `the worker was started again ${w.length} time(s), so there are no two waits to compare: ${history(c)}`);
  for (let i = 1; i < w.length; i++) {
    assert.ok(w[i] + SLACK_MS >= w[i - 1], `wait ${i + 1}, ${fmt(w[i])}, was shorter than wait ${i}, ${fmt(w[i - 1])}: ${history(c)}`);
  }
});

Then("the last wait before a new start was longer than the first", function () {
  const c = ctx(this);
  const w = waits(c);
  assert.ok(w.length >= 2, `the worker was started again ${w.length} time(s): ${history(c)}`);
  assert.ok(w.at(-1)! > w[0], `the last wait, ${fmt(w.at(-1)!)}, wasn't longer than the first, ${fmt(w[0])}`);
});

Then("no wait before a new start was longer than {int} minutes", function (m: number) {
  const c = ctx(this);
  const w = waits(c);
  assert.ok(w.length > 0, `the worker was never started again: ${history(c)}`);
  const longest = Math.max(...w);
  assert.ok(longest <= m * 60_000 + SLACK_MS, `a wait before a new start was ${fmt(longest)}`);
});

Then("the worker was started fewer than {int} times in those {int} minutes", function (n: number, m: number) {
  const c = ctx(this);
  const from = c.periodFrom ?? c.starts[0]?.at ?? 0;
  const inPeriod = c.starts.filter((s) => s.at >= from && s.at <= from + m * 60_000);
  assert.ok(inPeriod.length < n, `the worker was started ${inPeriod.length} times in ${m} minutes: ${history(c)}`);
  // A worker that was never started again in those minutes didn't back off: it stayed exited, which is the defect.
  assert.ok(restarts(c) > 0, `the worker was never started again in ${m} minutes: ${history(c)}`);
});

Then("no two starts of the worker were less than {int} second apart", function (s: number) {
  const c = ctx(this);
  assert.ok(restarts(c) > 0, `the worker was never started again: ${history(c)}`);
  for (let i = 1; i < c.starts.length; i++) {
    const gap = c.starts[i].at - c.starts[i - 1].at;
    assert.ok(gap >= s * 1_000, `starts ${i} and ${i + 1} were ${fmt(gap)} apart: ${history(c)}`);
  }
});

Then("the worker exits with a non-zero code", long, async function () {
  const { start } = await lastExit(this, 1);
  assert.notEqual(start.code, 0, "the worker exited with code 0");
});

Then("the worker is started again no later than {int} minutes after the database came back", long, async function (m: number) {
  const c = ctx(this);
  assert.ok(c.backAt !== undefined, "the database never came back");
  const left = Math.max(m * 60_000 - (now(this) - c.backAt), 0);
  const ok = await passWithin(this, GUARD_MS, () => c.starts.length > c.startsAtBack!, left);
  assert.ok(ok, `the worker wasn't started again within ${m} minutes of the database coming back: ${history(c)}`);
});

Then("the wait before the next start is longer than the wait before the last one", long, async function () {
  const c = ctx(this);
  const before = c.starts.length;
  await within(EXIT_WITHIN_MS, () => current(c)?.exitAt !== undefined);
  await passWithin(this, GUARD_MS, () => c.starts.length > before, 6 * 60_000);
  const w = waits(c);
  assert.ok(w.length >= 2, `the worker was started again ${w.length} time(s): ${history(c)}`);
  assert.ok(w.at(-1)! > w.at(-2)!, `the wait before the next start, ${fmt(w.at(-1)!)}, wasn't longer than the one before, ${fmt(w.at(-2)!)}`);
});

Then("the worker's log records the longer wait", function () {
  const c = ctx(this);
  const w = waits(c);
  assert.ok(w.length >= 2, `the worker was started again ${w.length} time(s): ${history(c)}`);
  const lines = logLines(this, c.starts.at(-2)!.logFrom);
  assert.ok(lines.some((l) => namesWait(l, w.at(-1)!)), `the worker's log doesn't say it waited ${fmt(w.at(-1)!)}: ${JSON.stringify(lines)}`);
});

Then("the worker was not started again", function () {
  const c = ctx(this);
  assert.equal(c.starts.length, 1, `the worker was started again: ${history(c)}`);
});

Then("the worker's log records that it exited cleanly and won't be started again", long, async function () {
  const c = ctx(this);
  const { start } = await lastExit(this);
  assert.equal(start.code, 0, `the worker's last exit had code ${start.code}`);
  const ok = await within(5_000, () => logLines(this, start.logFrom).some((l) => /cleanly|code 0/i.test(l) && NOT_AGAIN.test(l)));
  assert.ok(ok, `the worker's log doesn't say it exited cleanly and won't be started again: ${JSON.stringify(logLines(this, start.logFrom))}`);
});

Then("the worker exits with code {int}", long, async function (code: number) {
  const c = ctx(this);
  const start = current(c);
  assert.ok(start, "the worker never started");
  await within(EXIT_WITHIN_MS, () => start.exitAt !== undefined);
  assert.ok(start.exitAt !== undefined, "the worker kept running after `aspire run` ended");
  assert.equal(start.code, code, `the worker exited with code ${start.code}: ${String(start.error)}`);
});

Then("no worker is started after `aspire run` ended", long, async function () {
  const c = ctx(this);
  assert.ok(c.startsAtEnd !== undefined, "`aspire run` never ended");
  // Longer than the longest wait before a new start.
  await pass(this, 6 * 60_000);
  assert.equal(c.starts.length, c.startsAtEnd, `a worker was started after \`aspire run\` ended: ${history(c)}`);
});

Then("no worker process is left running", long, async function () {
  const c = ctx(this);
  const ok = await within(EXIT_WITHIN_MS, () => c.starts.every((s) => s.exitAt !== undefined));
  assert.ok(ok, `a worker the resource started is still running: ${history(c)}`);
  if (c.second) assert.ok(c.second.stoppedAt !== undefined, "the second worker is still running");
});

Then("the worker's log records that `aspire run` ended and the worker won't be started again", long, async function () {
  const c = ctx(this);
  const from = c.starts.at(-1)?.logFrom ?? 0;
  const ok = await within(5_000, () => logLines(this, from).some((l) => /aspire run|shut(ting)? down|stopp(ed|ing)/i.test(l) && NOT_AGAIN.test(l)));
  assert.ok(ok, `the worker's log doesn't say \`aspire run\` ended and the worker won't be started again: ${JSON.stringify(logLines(this, from))}`);
});

// ---- @local: the owner runs these on their machine, and the PR records the run ----

const APPHOST = "--apphost . --non-interactive --nologo";
const local = { timeout: 600_000 };

type Local = {
  started: boolean;
  ticked?: boolean;
  dbUri?: string;
  pid?: number;
  /** The real time the worker's lock connection was ended at. */
  lostAt?: number;
  /** Each state `aspire describe` showed for the worker after that, with its exit code. */
  seen: { at: number; state: string; exitCode: unknown }[];
  stoppedAt?: number;
};

function lc(world: object): Local {
  const w = world as { pbi377local?: Local };
  w.pbi377local ??= { started: false, seen: [] };
  return w.pbi377local;
}

/** Whether the scenario is one of the @local ones, whose lock-ending step PBI 157's steps hand to this file. */
export function isPbi377Local(world: object): boolean {
  return (world as { pbi377local?: Local }).pbi377local !== undefined;
}

function sh(command: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(command, { shell: true, encoding: "utf8", env: { ...process.env, FACTORY_FLOAT_PORTS: "1" } });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** The worker resource from `aspire describe`. Its stdout shows environment values such as FACTORY_DB_URI, so it's never printed. */
function describeWorker(): Record<string, unknown> | undefined {
  const r = sh(`aspire describe worker --format Json ${APPHOST}`);
  try {
    return (JSON.parse(r.stdout.slice(r.stdout.indexOf("{"))) as { resources: Record<string, unknown>[] }).resources[0];
  } catch {
    return undefined;
  }
}

function findKey(value: unknown, pattern: RegExp): unknown {
  if (!value || typeof value !== "object") return undefined;
  for (const [k, v] of Object.entries(value)) {
    if (pattern.test(k)) return v;
    const nested = findKey(v, pattern);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

const workerState = () => {
  const d = describeWorker();
  return { state: String(findKey(d, /^state$/i) ?? "unknown"), exitCode: findKey(d, /^exit_?code$/i), pid: Number(findKey(d, /^(executable\.)?pid$/i)) };
};

/** The command lines of the processes on this machine that run the worker. */
function workerProcesses(): string[] {
  const out = process.platform === "win32"
    ? sh(`powershell -NoProfile -Command "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"`).stdout
    : sh("ps -eo args").stdout;
  return out.split(/\r?\n/).filter((l) => /src[\\/]worker[\\/](main|restart)\.ts/.test(l));
}

After({ tags: "@pbi-377 and @local" }, function () {
  const l = lc(this);
  if (l.started && l.stoppedAt === undefined) sh(`aspire stop ${APPHOST}`);
});

Given("the owner has started the factory with `aspire run`", local, async function () {
  const l = lc(this);
  l.started = true;
  sh(`aspire start --isolated ${APPHOST}`);
  l.ticked = await within(300_000, async () => {
    await sleep(2_000);
    return /first scheduler tick/.test(sh(`aspire logs worker --search "first scheduler tick" ${APPHOST}`).stdout);
  });
  const uri = findKey(describeWorker(), /^FACTORY_DB_URI$/);
  if (typeof uri === "string") l.dbUri = uri;
});

Given("the dashboard shows the worker as running", local, function () {
  const l = lc(this);
  assert.ok(l.ticked, "the worker resource's console never showed its first scheduler tick");
  const s = workerState();
  assert.match(s.state, /running/i, `the dashboard shows the worker as ${s.state}`);
});

/** PBI 157's "the worker's lock connection is ended by Postgres" for the @local scenarios: ends the real worker's lock session. */
export async function endLockLocal(world: object): Promise<void> {
  const l = lc(world);
  if (!l.dbUri) return;
  l.pid = workerState().pid;
  const client = new pg.Client({ connectionString: l.dbUri });
  await client.connect();
  try {
    await client.query(
      `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and classid = 0 and objid = $1 and objsubid = 1 and granted
         and database = (select oid from pg_database where datname = current_database())`, [WORKER_LOCK_KEY]);
  } finally {
    await client.end();
  }
  l.lostAt = Date.now();
}

/** Watches the worker's state in `aspire describe` until `ok` holds of what was seen, or `ms` real milliseconds pass. */
async function watchState(l: Local, ms: number, ok: () => boolean): Promise<boolean> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() >= end) return false;
    const s = workerState();
    l.seen.push({ at: Date.now(), state: s.state, exitCode: s.exitCode });
    await sleep(1_000);
  }
  return true;
}

const exitedNonZero = (l: Local) => l.seen.some((s) => !/running|starting/i.test(s.state) && s.exitCode !== undefined && Number(s.exitCode) !== 0);
const runningAgain = (l: Local) => {
  const i = l.seen.findIndex((s) => !/running/i.test(s.state));
  return i >= 0 && l.seen.slice(i).some((s) => /running/i.test(s.state));
};

Then("the dashboard shows the worker's exit with a non-zero code", local, async function () {
  const l = lc(this);
  assert.ok(l.lostAt, "the worker's lock connection was never ended");
  const ok = await watchState(l, 60_000, () => exitedNonZero(l));
  assert.ok(ok, `the dashboard never showed the worker's exit with a non-zero code: ${JSON.stringify(l.seen.map((s) => [s.state, s.exitCode]))}`);
});

Then("within {int} seconds the dashboard shows the worker as running again", local, async function (s: number) {
  const l = lc(this);
  assert.ok(l.lostAt, "the worker's lock connection was never ended");
  // The worker exits within 15 seconds of losing its lock connection, and is started again within `s` of that.
  const ok = await watchState(l, Math.max(l.lostAt + (s + 15) * 1_000 - Date.now(), 0), () => runningAgain(l));
  assert.ok(ok, `the dashboard didn't show the worker as running again within ${s} seconds: ${JSON.stringify(l.seen.map((x) => [x.state, x.exitCode]))}`);
});

Then("the worker's log records that it took the worker lock", local, async function () {
  const l = lc(this);
  assert.ok(l.lostAt, "the worker's lock connection was never ended");
  const took = await within(60_000, async () => {
    await sleep(2_000);
    return (sh(`aspire logs worker ${APPHOST}`).stdout.match(/took the worker lock/gi) ?? []).length >= 2;
  });
  assert.ok(took, "the worker's log doesn't show it took the worker lock again after it was started again");
});

When("the owner stops `aspire run`", local, function () {
  const l = lc(this);
  l.pid ??= workerState().pid;
  sh(`aspire stop ${APPHOST}`);
  l.stoppedAt = Date.now();
});

Then("no worker process is left running on the machine", local, async function () {
  const l = lc(this);
  assert.ok(l.stoppedAt, "`aspire run` was never stopped");
  const gone = await within(30_000, async () => {
    await sleep(1_000);
    return workerProcesses().length === 0;
  });
  assert.ok(gone, `worker processes still run: ${JSON.stringify(workerProcesses())}`);
});

// The @db scenarios read the test database's pg_locks. The @local one reads the factory's, which may have gone with
// `aspire run`: a database that can't be reached holds no session, so it holds no lock.
Then("the worker lock is free", long, async function () {
  const l = (this as { pbi377local?: Local }).pbi377local;
  if (l) {
    if (!l.dbUri) assert.fail("Aspire gave the worker resource no FACTORY_DB_URI");
    const client = new pg.Client({ connectionString: l.dbUri, connectionTimeoutMillis: 10_000 });
    try {
      await client.connect();
    } catch {
      return;
    }
    try {
      const held = await client.query(
        `select 1 from pg_locks where locktype = 'advisory' and classid = 0 and objid = $1 and objsubid = 1 and granted
           and database = (select oid from pg_database where datname = current_database())`, [WORKER_LOCK_KEY]);
      assert.equal(held.rowCount, 0, "a session still holds the worker lock");
    } finally {
      await client.end();
    }
    return;
  }
  const free = await within(10_000, async () => (await workerLockHolders()).length === 0);
  assert.ok(free, `sessions ${JSON.stringify(await workerLockHolders())} still hold the worker lock`);
});

Then("no worker starts in the {int} minutes after `aspire run` ended", { timeout: 900_000 }, async function (m: number) {
  const l = lc(this);
  assert.ok(l.stoppedAt, "`aspire run` was never stopped");
  const seen: string[] = [];
  const end = l.stoppedAt + m * 60_000;
  while (Date.now() < end) {
    seen.push(...workerProcesses());
    await sleep(5_000);
  }
  assert.deepEqual(seen, [], "a worker process started after `aspire run` ended");
});
