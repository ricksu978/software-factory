// Step definitions for features/pbi-581-standby-ticks-fast-and-names-its-ticks.feature.
//
// The @ac-1 and @ac-3 scenarios run PBI 435's workers and steps in this process, with PBI 157's, PBI 376's and PBI
// 435's hooks, which run for them too. The second worker's scheduler ticks are the ones PBI 435's steps record: the
// worker reads its `now` once as each tick begins, and only while it holds the worker lock, so every recorded tick is
// one it ran after taking the lock. "It took the worker lock" is its log's one line saying it "took the worker lock",
// at the time its clock read as that line was logged. What a tick claimed is each item the second worker launched a
// cell for from that tick's start until the next tick's.
//
// "The second worker's scheduler is kept from claiming item H": once the step that queues H has run, H is held, so no
// scheduler claims it. The first worker has lost the lock by then, so only the second worker ticks. The second worker
// takes the lock and ticks as usual. In a run of bdd:repeat, "in every run" passes the item's name to each run in
// PBI581_KEEP_FROM_CLAIMING, and the same hook holds it there for PBI 435's scenarios. PBI 798's @ac-3 scenarios set it
// on PBI 157's own workers, through the same Given and hook.
//
// "The check that the second worker has launched a cell for item H is made" runs PBI 435's Then "the second worker has
// launched a cell for item H" and keeps the error it fails with. The message is read without the lines of the second
// worker's log it quotes, so only what the check itself says counts. The message is expected to say:
// - that the second worker "took the worker lock", or that it "never took the worker lock";
// - one line for each scheduler tick it ran after it took the lock, holding the word "tick", the time on its clock as
//   the tick began as an ISO 8601 string, with or without its milliseconds, and "claimed nothing" or "claimed item <name>",
//   the item's name or id;
// - when it ran no tick after taking the lock, that it "ran no scheduler tick".
//
// "CI's conditions": each run of bdd:repeat gets PBI435_LATE_NOTICE_S=1.2, so the first worker hears of its lost lock
// 1.2 seconds late, as PBI 435's hook reads it, and BDD_WORKERS left empty, so the worker count is the default CI runs
// with. PBI581_CI marks the runs, and in each one an After hook checks the scheduler tick the second worker was actually
// started with is at most 1 second, and that it ticked at most 1 second apart on its clock, so the runs count only with
// the tick this item sets, not by a lucky pass on the old tick.
//
// The @ac-4 scenarios read PBI 435's Then's failure through PBI 376's "each run failed because" step. Under a fault, a
// hook here says in each run what deadline that Then waited for and when it gave up, as PBI 376's does for PBI 157's.
import { After, AfterStep, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p157 } from "./pbi-157.steps.ts";
import { ctx as p376, sayDeadline } from "./pbi-376.steps.ts";
import { ctx as p435, DEADLINE_S, launchedCheck, second, TOOK, type Tick } from "./pbi-435.steps.ts";
import { moved } from "../support/worker-clocks.ts";
import { claims } from "../../src/bdd/standby-ticks.ts";

const KEEP_ENV = "PBI581_KEEP_FROM_CLAIMING";
const CI_ENV = "PBI581_CI";
/** The longest the second worker may go between ticks, on its clock. */
const MAX_GAP_MS = 1_000;

export type Check = { error?: Error; ticks: Tick[]; launched: string[]; tookAt?: Date };
type Ctx = { check?: Check };

export function ctx(world: object): Ctx {
  const w = world as { pbi581?: Ctx };
  w.pbi581 ??= {};
  return w.pbi581;
}

const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z/;

/** When the second worker took the worker lock, on its clock, from its log's one line saying so. */
function tookAt(world: object): Date | undefined {
  const w = second(world);
  const i = w.log.lines.findIndex(TOOK);
  return i < 0 ? undefined : w.log.at[i];
}

/** The gaps on the second worker's clock that run longer than MAX_GAP_MS, from taking the lock through its ticks to `end`. */
function longGaps(world: object, end?: Date): string[] {
  const took = tookAt(world);
  assert.ok(took, `the second worker never took the worker lock:\n${second(world).log.lines.join("\n")}`);
  const ticks = p435(world).ticks;
  const times = [took, ...ticks.map((t) => t.at), ...(end ? [end] : [])];
  const names = ["taking the lock", ...ticks.map((_, i) => `tick ${i + 1}`), ...(end ? ["the clock's last time"] : [])];
  const out: string[] = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i].getTime() - times[i - 1].getTime();
    if (gap > MAX_GAP_MS) out.push(`${gap} ms from ${names[i - 1]} at ${times[i - 1].toISOString()} to ${names[i]} at ${times[i].toISOString()}`);
  }
  return out;
}

const ticksSeen = (world: object) =>
  p435(world).ticks.map((t, i) => `tick ${i + 1} at ${t.at.toISOString()}`).join(", ") || "no tick";

// ---- Hooks ----

// A @pbi-581 @ac-4 scenario runs bdd:repeat itself, with its fault and no more environment, so PBI 376 doesn't run the
// other faults ahead for it.
Before({ tags: "@pbi-581 and @ac-4" }, function () {
  p376(this).env ??= {};
});

Before({ tags: "@pbi-435" }, function () {
  const keep = process.env[KEEP_ENV];
  if (keep) p435(this).keepFrom = keep;
});

// Holds the item the second worker's scheduler is kept from, once it's queued.
AfterStep({ tags: "@pbi-435 or (@pbi-581 and @ac-3) or (@pbi-798 and @ac-3)", ...long }, async function ({ pickleStep }) {
  const keep = p435(this).keepFrom;
  if (!keep || pickleStep.text !== `item "${keep}" is queued`) return;
  const id = p17(this).items[keep];
  assert.ok(id, `item ${keep} was never queued`);
  await need().pool.query("update item set held = true where id = $1", [id]);
});

// In a run of bdd:repeat under a fault, says what deadline PBI 435's Then waited for when it failed.
AfterStep({ tags: "@pbi-435" }, function ({ pickleStep, result }) {
  if (!(process.env.PBI376_FAULT || process.env[KEEP_ENV]) || result.status !== "FAILED") return;
  const m = /^the second worker has launched a cell for item "(.*)"$/.exec(pickleStep.text);
  if (!m) return;
  sayDeadline(m[1], DEADLINE_S, moved(this) - (p157(this).stoppedMoved ?? 0));
});

// In CI's conditions, each run checks the second worker ticked at most 1 second apart on its clock.
After({ tags: "@pbi-435" }, function () {
  if (!process.env[CI_ENV] || !p435(this).second) return;
  // A passing run may record a single tick, at the moment of the takeover, so the gaps alone can't tell the tick apart:
  // the tick the second worker was actually started with is checked too.
  const tickMs = p435(this).tickMs;
  assert.ok(tickMs !== undefined && tickMs <= MAX_GAP_MS, `PBI581: in CI's conditions the second worker was started with a scheduler tick of ${tickMs ?? "the default"} ms, not at most ${MAX_GAP_MS}`);
  const gaps = longGaps(this);
  assert.deepEqual(gaps, [], `PBI581: in CI's conditions the second worker went more than ${MAX_GAP_MS} ms without a tick: ${gaps.join("; ")}`);
});

// ---- Given ----

Given("the second worker's scheduler is kept from claiming item {string}", function (name: string) {
  p435(this).keepFrom = name;
});

Given("the second worker's scheduler is kept from claiming item {string} in every run", function (name: string) {
  p376(this).env = { ...p376(this).env, [KEEP_ENV]: name };
});

Given("the runs are made in CI's conditions", function () {
  p376(this).env = { ...p376(this).env, PBI435_LATE_NOTICE_S: "1.2", BDD_WORKERS: "", [CI_ENV]: "1" };
});

// ---- When ----

When("the check that the second worker has launched a cell for item {string} is made", long, async function (name: string) {
  const c = ctx(this);
  const w = second(this);
  const check: Check = { ticks: [...p435(this).ticks], launched: [...w.launched], tookAt: tookAt(this) };
  try {
    await launchedCheck(this, name);
  } catch (e) {
    check.error = e instanceof Error ? e : new Error(String(e));
  }
  c.check = check;
});

// ---- Then: the ticks ----

Then("the second worker took the worker lock", function () {
  assert.ok(tookAt(this), `the second worker's log has no line saying it took the worker lock:\n${second(this).log.lines.join("\n")}`);
});

Then("the second worker's first scheduler tick after it took the lock came at most 1 second after it took the lock, on its clock", function () {
  const took = tookAt(this)!;
  const first = p435(this).ticks[0];
  assert.ok(first, `the second worker ran no scheduler tick after it took the lock at ${took.toISOString()}`);
  const gap = first.at.getTime() - took.getTime();
  assert.ok(gap <= MAX_GAP_MS, `the second worker's first tick came ${gap} ms after it took the lock at ${took.toISOString()}: ${ticksSeen(this)}`);
});

Then("each of the second worker's scheduler ticks after it took the lock came at most 1 second after the one before, on its clock", function () {
  // A tick that should have come before the clock stopped and didn't is a tick that came too late, so the clock's last
  // time counts too.
  const clock = second(this).clock;
  assert.ok(clock, "the second worker runs on no fake clock");
  const gaps = longGaps(this, clock.now());
  assert.deepEqual(gaps, [], `the second worker went more than ${MAX_GAP_MS} ms without a tick: ${gaps.join("; ")}. Its ticks: ${ticksSeen(this)}`);
});

// ---- Then: the check's message ----

function check(world: object): Check & { error: Error } {
  const c = ctx(world).check;
  assert.ok(c, "the check was never made");
  assert.ok(c.error, "the check passed");
  return c as Check & { error: Error };
}

/** The check's message, less the lines of the second worker's log it quotes. */
function message(world: object): string {
  const logged = new Set(second(world).log.lines.flatMap((l) => l.split("\n")));
  return check(world).error.message.split("\n").filter((l) => !logged.has(l)).join("\n");
}

type Named = { line: string; at: Date };

/** The message's lines that name a tick: each holds "tick", a time and "claimed". */
function namedTicks(world: object): Named[] {
  return message(world).split("\n").flatMap((line) => {
    const m = ISO.exec(line);
    return m && /\btick\b/i.test(line) && /\bclaimed\b/i.test(line) ? [{ line, at: new Date(m[0]) }] : [];
  });
}

const iso = (ts: Date[]) => ts.map((t) => t.toISOString());

Then("that check fails", function () {
  check(this);
});

Then("its message says the second worker took the worker lock", function () {
  const m = message(this);
  assert.ok(check(this).tookAt, "the second worker never took the worker lock, so its message can't say it did");
  assert.match(m, /\btook the worker lock\b/i, `the check's message doesn't say the second worker took the worker lock:\n${m}`);
  assert.doesNotMatch(m, /never took the worker lock/i, `the check's message says the second worker never took the worker lock:\n${m}`);
});

Then("its message says the second worker never took the worker lock", function () {
  const m = message(this);
  assert.match(m, /never took the worker lock/i, `the check's message doesn't say the second worker never took the worker lock:\n${m}`);
});

Then("its message says the second worker ran no scheduler tick after taking the lock", function () {
  const m = message(this);
  assert.deepEqual(check(this).ticks, [], "the second worker ran a scheduler tick after taking the lock");
  assert.match(m, /ran no scheduler tick/i, `the check's message doesn't say the second worker ran no scheduler tick after taking the lock:\n${m}`);
  assert.deepEqual(namedTicks(this).map((n) => n.line), [], "the check's message names ticks");
});

Then("its message names each scheduler tick the second worker ran after it took the lock, and no other tick", function () {
  const ran = check(this).ticks;
  assert.ok(ran.length, "the second worker ran no scheduler tick after it took the lock");
  const named = namedTicks(this);
  assert.deepEqual(iso(named.map((n) => n.at)), iso(ran.map((t) => t.at)),
    `the check's message names ticks at ${JSON.stringify(iso(named.map((n) => n.at)))}, not the second worker's ticks after it took the lock:\n${message(this)}`);
});

Then("each tick it names shows the time on the second worker's clock when that tick ran", function () {
  const ran = new Set(iso(check(this).ticks.map((t) => t.at)));
  const named = namedTicks(this);
  assert.ok(named.length, `the check's message names no tick:\n${message(this)}`);
  for (const n of named) assert.ok(ran.has(n.at.toISOString()), `"${n.line}" shows no time a tick of the second worker ran at`);
});

Then("each tick it names says it claimed nothing", function () {
  const named = namedTicks(this);
  assert.ok(named.length, `the check's message names no tick:\n${message(this)}`);
  for (const n of named) assert.match(n.line, /claimed nothing/i);
});

/** The recorded tick that claimed item `name`, and the line of the message naming it. */
function claimer(world: object, name: string): { tick: Tick; line?: string } {
  const c = check(world);
  const id = p17(world).items[name];
  assert.ok(id, `item ${name} was never queued`);
  const i = claims(c.ticks, c.launched).findIndex((ids) => ids.includes(id));
  assert.ok(i >= 0, `no tick of the second worker claimed item ${name}`);
  const tick = c.ticks[i];
  return { tick, line: namedTicks(world).find((n) => n.at.getTime() === tick.at.getTime())?.line };
}

Then("the tick that claimed item {string} is named with item {string}", function (name: string, named: string) {
  const { tick, line } = claimer(this, name);
  assert.ok(line, `the check's message doesn't name the tick at ${tick.at.toISOString()} that claimed item ${name}:\n${message(this)}`);
  const id = p17(this).items[named];
  assert.ok(new RegExp(`claimed item "?${named}"?(?![\\w-])`).test(line) || (id !== undefined && line.includes(id)),
    `"${line}" doesn't name item ${named}`);
});

Then("each other tick it names says it claimed nothing", function () {
  const c = check(this);
  const named = namedTicks(this);
  assert.ok(named.length, `the check's message names no tick:\n${message(this)}`);
  const claimed = new Set(c.ticks.filter((_, i) => claims(c.ticks, c.launched)[i].length).map((t) => t.at.getTime()));
  for (const n of named.filter((x) => !claimed.has(x.at.getTime()))) assert.match(n.line, /claimed nothing/i);
});
