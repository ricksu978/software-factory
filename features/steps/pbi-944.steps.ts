// Step definitions for features/pbi-944-fake-clock-moves-cost-per-timer.feature.
//
// The @db scenarios run PBI 396's workers, on PBI 396's and PBI 157's steps and hooks: the single worker and the second
// worker are PBI 396's, on fake clocks of their own, and the first worker is PBI 157's, on one of the scenario's clocks.
// The ac-3 scenario that runs PBI 377's worker resource gets PBI 157's set-up from PBI 377's hooks.
//
// "A step moves the scenario's fake clocks N on" hands every fake clock of the scenario to features/support/
// worker-clocks.ts, the ones PBI 396's steps made as well as its own, and moves them all on together with its pass(),
// which every worker lock step moves its clocks through. It reads from
// worker-clocks.ts the real pauses the move made and the timers of the scenario's clocks that fired in it, so "the timers
// that fell due" are counted as they fire, on the clocks themselves. Once the clocks have moved, it lets each of PBI
// 396's workers settle, so a lock check whose query is on its way is counted.
//
// The ac-4 scenarios read PBI 377's step definitions from features/steps/pbi-377.steps.ts as source, run PBI 377's
// scenario at line 144 in cucumber-js as `npm run bdd` does through PBI 396's runSuite, and run `npm run bdd:repeat`
// through PBI 376's step.
//
// The ac-3 takeover scenario's last check is PBI 435's, which reads the second worker from PBI 435's record, so the step
// that moves the second worker's clock until it launches a cell hands it PBI 396's second worker.
// Each wait for something real goes through the shared wait helper, src/testing/wait.ts, which gives up only after at
// least 60 real seconds (#1211). A wait bounded in the workers' own fake time keeps that bound.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeClock, type FakeClock } from "../../src/clock.ts";
import { waitFor } from "../../src/testing/wait.ts";
import { addClock, clocksOf, clockStats, moved, pass, passWithin } from "../support/worker-clocks.ts";
import { long } from "./pbi-8.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { learnItems, rehome } from "./pbi-156.steps.ts";
import { lockSessions, startFirst } from "./pbi-157.steps.ts";
import { ctx as p376 } from "./pbi-376.steps.ts";
import { ctx as p435 } from "./pbi-435.steps.ts";
import {
  count, ctx as p396, DEFAULT_START, type Intervals, runSuite, second, settle, single, start, started, suiteOf, type Job, type W,
} from "./pbi-396.steps.ts";

const STEPS_377 = "features/steps/pbi-377.steps.ts";
/** `long`, the suite's shared step timeout (features/steps/pbi-8.steps.ts). */
const LONG_MS = long.timeout;
const JOBS: Job[] = ["scheduler tick", "outbox loop", "board poll", "lock check"];
/** A run of PBI 377's scenario in cucumber-js loads the whole suite, and its 10-minute step may take minutes. */
const NESTED = { timeout: 30 * 60_000 };

/** One move of the scenario's fake clocks: the real pauses it made and the timers it fired (#1210: not its real time). */
type Move = { pauses: number; fired: number };

type Ctx = {
  moves: Move[];
  /** Each of PBI 396's workers' job counts as the last move began. */
  before?: Map<W, Record<Job, number>>;
  /** Each clock's time as the scenario first moved its clocks. */
  startedAt?: Map<FakeClock, number>;
  /** How far the scenario's clocks had moved on as the first move began. */
  movedAtStart?: number;
  /** How far the second worker's clock moved on in the "at most" step. */
  movedUntil?: number;
  /** The step definition the ac-4 "is read" step found. */
  read?: Definition;
};

function ctx(world: object): Ctx {
  const w = world as { pbi944?: Ctx };
  w.pbi944 ??= { moves: [] };
  return w.pbi944;
}

/** "10 minutes", "9 minutes 59 seconds 999 milliseconds", "1 millisecond", in milliseconds. */
function duration(text: string): number {
  const unit: Record<string, number> = { minute: 60_000, second: 1_000, millisecond: 1 };
  let ms = 0;
  let any = false;
  for (const m of text.matchAll(/(\d+) (minute|second|millisecond)s?/g)) {
    ms += Number(m[1]) * unit[m[2]];
    any = true;
  }
  assert.ok(any, `"${text}" names no time`);
  return ms;
}

/** Hands every fake clock PBI 396's steps made to worker-clocks.ts, so a move moves them with the scenario's own. */
function gather(world: object): void {
  const c = p396(world);
  for (const clock of [c.clock, ...c.workers.map((w) => w.clock)]) if (clock) addClock(world, clock);
}

function counts(w: W): Record<Job, number> {
  return Object.fromEntries(JOBS.map((j) => [j, count(w, j)])) as Record<Job, number>;
}

/** Moves every fake clock of the scenario `ms` on, as one step, and records what the move took, cost and fired. */
async function moveAll(world: object, ms: number): Promise<void> {
  const c = ctx(world);
  gather(world);
  c.startedAt ??= new Map(clocksOf(world).map((k) => [k, k.now().getTime()]));
  c.movedAtStart ??= moved(world);
  const workers = p396(world).workers.filter((w) => w.running);
  c.before = new Map(workers.map((w) => [w, counts(w)]));
  const stats = clockStats(world);
  const pauses = stats.pauses;
  const fired = stats.fired;
  await rehome(world);
  await pass(world, ms);
  for (const w of workers) if (!w.exit) await settle(w);
  await rehome(world);
  await learnItems(world);
  c.moves.push({ pauses: stats.pauses - pauses, fired: stats.fired - fired });
}

function lastMove(world: object): Move {
  const m = ctx(world).moves.at(-1);
  assert.ok(m, "no step moved the scenario's fake clocks");
  return m;
}

/** Starts PBI 396's single worker on a fake clock with `intervals`, and waits until it has ticked holding the worker lock. */
async function holding(world: object, intervals: Intervals = {}): Promise<W> {
  const clock = fakeClock(new Date(DEFAULT_START));
  const w = await start(world, { name: "the worker", clock, intervals });
  addClock(world, clock);
  started(world, w);
  // The first tick runs as the worker starts, not on a timer, so this waits on the real clock with the fake one still.
  await waitFor("the worker ticks holding the worker lock", async () => count(w, "scheduler tick") >= 1 && (await lockSessions(w.app)).length > 0);
  await settle(w);
  return w;
}

// ---- Given ----

Given("a worker on a fake clock, with its default intervals, holds the worker lock", long, async function () {
  await holding(this);
});

Given(/^a worker on a fake clock holds the worker lock, with its scheduler tick, outbox loop, board poll and lock check each every (\d+) minutes$/, long, async function (m: string) {
  const ms = Number(m) * 60_000;
  await holding(this, { tickMs: ms, outboxMs: ms, pollMs: ms, lockCheckMs: ms });
});

Given("the first worker is running on a fake clock and holds the worker lock", long, async function () {
  const w = await startFirst(this);
  assert.ok(w.running, `the first worker failed to start: ${String(w.startError)}`);
  assert.ok(w.clock, "the first worker runs on no fake clock");
  assert.ok((await lockSessions(w.app)).length > 0, "the first worker doesn't hold the worker lock");
});

// ---- When ----

When(/^a step moves the scenario's fake clocks (.+) on$/, long, async function (text: string) {
  await moveAll(this, duration(text));
});

When(/^the second worker's fake clock moves at most (\d+) seconds on until the second worker launches a cell for item "(.*)"$/, long, async function (s: string, name: string) {
  gather(this);
  const w = second(this);
  started(this, w);
  // PBI 435's "the second worker has launched a cell for item" reads the second worker from its own record.
  p435(this).second ??= w;
  const from = moved(this);
  await passWithin(this, async () => {
    await rehome(this);
    return w.launched.includes(p17(this).items[name]);
  }, { fakeMs: Number(s) * 1_000 }, `the second worker launches a cell for item ${name}`);
  ctx(this).movedUntil = moved(this) - from;
  await learnItems(this);
});

// ---- Then: what a move took and cost ----

Then("the move made fewer real pauses than the 2,400 that 10 minutes of 250-millisecond chunks make", function () {
  const m = lastMove(this);
  assert.ok(m.pauses < 2_400, `the move made ${m.pauses} real pauses`);
});

// The 8 timers are the worker's four jobs, each due twice in 10 minutes. Other timers of the scenario's clocks can fire
// in the same chunk as a job's, so the step holds the move to its pauses, not to a count of the timers that fired.
Then(/^the move made no more than (\d+) real pauses?(?:, one for each of the \d+ timers that fell due and one more)?$/, function (n: string) {
  const m = lastMove(this);
  assert.ok(m.pauses <= Number(n), `the move made ${m.pauses} real pauses, and ${m.fired} timers fell due in it`);
});

Then("the move made no more real pauses than the timers that fell due in it, plus one", function () {
  const m = lastMove(this);
  assert.ok(m.fired > 0, "no timer fell due in the move, so it moved no worker");
  assert.ok(m.pauses <= m.fired + 1, `the move made ${m.pauses} real pauses, and ${m.fired} timers fell due in it`);
});

Then("the worker still holds the worker lock", long, async function () {
  const w = single(this);
  started(this, w);
  assert.equal(w.exit, undefined, `the worker exited: ${String(w.exit?.error)}`);
  assert.ok((await lockSessions(w.app)).length > 0, "the worker doesn't hold the worker lock");
});

Then(/^the worker has run its (scheduler tick|outbox loop|board poll|lock check) (\d+) more times?$/, function (job: Job, n: string) {
  const w = single(this);
  started(this, w);
  const before = ctx(this).before?.get(w);
  assert.ok(before, "no step moved the worker's fake clock");
  const more = count(w, job) - before[job];
  assert.equal(more, Number(n), `the worker ran its ${job} ${more} more time(s)`);
});

Then("each timer fired at its own time on the fake clock, in the order the timers fell due", function () {
  const s = clockStats(this);
  assert.ok(s.fired > 0, "no timer fired");
  assert.deepEqual(s.misfired.slice(0, 20), [], `${s.misfired.length} timer(s) fired out of order or at a time not their own`);
});

function movedEach(world: object, ms: number): void {
  const c = ctx(world);
  assert.ok(c.startedAt, "no step moved the scenario's fake clocks");
  for (const [k, at] of c.startedAt) {
    const by = k.now().getTime() - at;
    assert.equal(by, ms, `a fake clock of the scenario moved ${by} ms on, not ${ms}`);
  }
}

Then("the scenario's fake clocks have moved {int} minutes on in all", function (m: number) {
  const c = ctx(this);
  movedEach(this, m * 60_000);
  assert.equal(moved(this) - (c.movedAtStart ?? 0), m * 60_000, "the scenario's moves add up to another time");
});

Then("both workers' fake clocks have moved {int} minutes on", function (m: number) {
  const first = clocksOf(this).find((k) => k !== second(this).clock && ctx(this).startedAt?.has(k));
  assert.ok(first, "the first worker runs on no fake clock of the scenario's");
  const c = ctx(this);
  for (const [name, k] of [["first", first], ["second", second(this).clock]] as const) {
    assert.ok(k && c.startedAt?.has(k), `the ${name} worker's fake clock was never moved`);
    const by = k.now().getTime() - c.startedAt!.get(k)!;
    assert.equal(by, m * 60_000, `the ${name} worker's fake clock moved ${by} ms on`);
  }
});

Then("the second worker's fake clock moved less than {int} seconds on, short of its next lock retry at {int} seconds", function (s: number, _retry: number) {
  const by = ctx(this).movedUntil;
  assert.ok(by !== undefined, "the second worker's fake clock never moved until it launched a cell");
  assert.ok(by < s * 1_000, `the second worker's fake clock moved ${by} ms on`);
});

// ---- @ac-4: PBI 377's 10-minute step ----

type Definition = { keyword: string; pattern: string; options: string; timeoutMs: number | undefined };

/** A sum or product of whole numbers, as `10 * 60_000`, or undefined when it's anything else. */
function number(text: string): number | undefined {
  const t = text.replaceAll("_", "").trim();
  if (!/^[\d\s*+]+$/.test(t)) return undefined;
  return t.split("+").reduce((sum, term) => sum + term.split("*").reduce((p, f) => p * Number(f.trim()), 1), 0);
}

/** The timeout `options` sets, as the source names it: `long`, a constant of the file, or an object with a timeout. */
function timeoutOf(options: string, source: string): number | undefined {
  const o = options.trim();
  if (o === "long" || o === "{ ...long }") return LONG_MS;
  const literal = /timeout:\s*([^,}]+)/.exec(o);
  if (literal) return literal[1].trim() === "long.timeout" ? LONG_MS : number(literal[1]);
  if (/^[A-Z_]+$/.test(o)) {
    const constant = new RegExp(`const ${o} = \\{[^}]*timeout:\\s*([^,}]+)`).exec(source);
    return constant ? number(constant[1]) : undefined;
  }
  return undefined;
}

/** Every step PBI 377's step file defines, with the options it gives cucumber-js. */
function definitions(): { source: string; defs: Definition[] } {
  const source = readFileSync(STEPS_377, "utf8");
  const defs: Definition[] = [];
  const re = /^(Given|When|Then)\(("(?:[^"\\]|\\.)*"|\/(?:[^/\\]|\\.)+\/), (?:(\{[^}]*\}|[A-Za-z_][\w.]*), )?(?:async )?function/gm;
  for (const m of source.matchAll(re)) {
    defs.push({ keyword: m[1], pattern: m[2], options: m[3] ?? "", timeoutMs: m[3] ? timeoutOf(m[3], source) : undefined });
  }
  return { source, defs };
}

/** Whether `text` matches a definition's pattern: a cucumber expression in quotes, or a regular expression. */
function matches(d: Definition, text: string): boolean {
  if (d.pattern.startsWith("/")) return new RegExp(d.pattern.slice(1, -1)).test(text);
  const expr = JSON.parse(d.pattern) as string;
  const re = expr.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{int\}/g, "-?\\d+").replace(/\{string\}/g, "\"[^\"]*\"");
  return new RegExp(`^${re}$`).test(text);
}

function definitionOf(text: string): Definition {
  const found = definitions().defs.filter((d) => matches(d, text));
  assert.equal(found.length, 1, `${STEPS_377} defines ${found.length} steps that match "${text}"`);
  return found[0];
}

When("the step {string} is read", function (text: string) {
  ctx(this).read = definitionOf(text);
});

Then("its timeout is `long`, the shared {int} seconds", function (s: number) {
  const d = ctx(this).read;
  assert.ok(d, "no step was read");
  assert.equal(LONG_MS, s * 1_000, `\`long\` is ${LONG_MS / 1_000} seconds`);
  assert.equal(d.options.trim(), "long", `the step's options are ${d.options || "none"}, with a timeout of ${d.timeoutMs === undefined ? "cucumber-js's default" : `${d.timeoutMs / 1_000} seconds`}`);
});

Then("no step of PBI 377 has a timeout longer than {int} seconds", function (s: number) {
  const { defs } = definitions();
  assert.ok(defs.length > 0, `${STEPS_377} defines no step`);
  const unread = defs.filter((d) => d.options && d.timeoutMs === undefined).map((d) => `${d.pattern}: ${d.options}`);
  assert.deepEqual(unread, [], "steps whose timeout couldn't be read");
  const over = defs.filter((d) => (d.timeoutMs ?? 0) > s * 1_000).map((d) => `${d.pattern}: ${d.timeoutMs! / 1_000} s`);
  assert.deepEqual(over, [], `steps of PBI 377 with a timeout over ${s} seconds`);
});

When("the owner runs the scenario at `{word}`", NESTED, async function (at: string) {
  await runSuite(this, [at], ["--parallel", "0"], false);
});

Then("its step {string} passed under its `long` timeout, the shared {int} seconds", function (text: string, s: number) {
  const suite = suiteOf(this);
  assert.equal(suite.cases.length, 1, `${suite.cases.length} scenarios ran, not one`);
  const step = suite.cases[0].stepTimes.find((t) => t.text === text);
  assert.ok(step, `the scenario has no step "${text}"`);
  assert.equal(step.status, "PASSED", `the step ended ${step.status}`);
  // cucumber-js fails a step that runs past its timeout, so a step that passed under `long` took no longer than it.
  assert.equal(LONG_MS, s * 1_000, `\`long\` is ${LONG_MS / 1_000} seconds`);
  const d = definitionOf(text);
  assert.equal(d.options.trim(), "long", `the step ran under ${d.options || "cucumber-js's default timeout"}`);
});

// ---- @ac-4 @local: bdd:repeat ----

function repeatResult(world: object) {
  const r = p376(world).result;
  assert.ok(r, "bdd:repeat was never run");
  return r;
}

Then("the command exits with code {int}", function (code: number) {
  const r = repeatResult(this);
  assert.equal(r.code, code, `the command exited with code ${r.code}, signal ${r.signal}:\n${r.out.slice(-4_000)}`);
});

/** Whether the scenario ran `npm run bdd:repeat`, so "each of the N runs passed" reads its runs, not PBI 649's. */
export const ranRepeat = (world: object) => p376(world).result !== undefined;

/**
 * "each of the N runs passed" for a scenario that ran `npm run bdd:repeat`. PBI 649's step of the same text, which reads
 * its regression test's runs, hands over to this one when its scenario ran none and this one ran bdd:repeat.
 */
export function repeatRunsPassed(world: object, n: number): void {
  const r = repeatResult(world);
  const m = [...r.out.matchAll(/\b(\d+) of (\d+) runs passed\b/gi)].at(-1);
  assert.ok(m, `bdd:repeat reports no count of runs passed:\n${r.out.slice(-4_000)}`);
  assert.deepEqual([Number(m[1]), Number(m[2])], [n, n], `bdd:repeat reports ${m[0]}`);
}

Then("its step {string} ran under `long` in every run", function (text: string) {
  const r = repeatResult(this);
  assert.equal(r.code, 0, "not every run passed");
  const d = definitionOf(text);
  assert.equal(d.options.trim(), "long", `the step ran under ${d.options || "cucumber-js's default timeout"}`);
});
