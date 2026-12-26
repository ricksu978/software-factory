// Step definitions for features/pbi-1317-main-green-after-971ba9c.feature.
//
// They run #661's practice runs (features/steps/pbi-661.steps.ts) on three practice scenarios, in this order, in a run
// with two workers. cucumber-js hands a free worker the next scenario in that order, one at a time:
// - the second practice scenario, "pbi1317-holder", which takes 256 MiB into its worker's own memory and holds it until
//   the harness has recorded the first practice scenario's finish;
// - a helper, "pbi1317-filler", which runs in the other worker and ends only once the holder holds its 256 MiB, so the
//   first practice scenario starts in that worker after the 256 MiB is there;
// - the first practice scenario, "pbi1317-keeps-512": #661's nested run and 512 MiB kept in the test process, after it
//   has heard the holder's worker's new size on the harness's channel, so the harness's After hook has too.
// A support file of the practice run's own, which loads before features/support/memory.ts, drops a worker's size reports
// while that worker holds them back. With "unheard", every worker holds them from the start, and the holder lets its
// worker's go once the first practice scenario has started: the harness first hears that worker after the start. With
// "stale", the holder's worker reports as usual until the helper has heard its size, then holds its reports while it
// takes the 256 MiB, and lets them go once the first practice scenario has started.
//
// A third case holds nothing back: the other worker takes 450 MiB just after a nested-run scenario that keeps nothing has
// started, before that worker's next periodic size report. The harness asks every thread for its size as a scenario
// starts, so that 450 MiB counts as the other worker's growth and the scenario passes. Each wait in it ends on an event:
// the nested run lasts until the other worker has told its size with the 450 MiB in it, and that worker holds the
// 450 MiB until the harness has recorded the first scenario's finish.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import * as harness from "../../src/bdd/memory.ts";
import { MEMORY_BUDGET_ENV } from "../../src/bdd/memory.ts";
import {
  assertReports, cleanUpPracticeRuns, ctx, outcomeOf, practiceOf, practiceRun, sizes, type Practice,
} from "./pbi-661.steps.ts";

const MIB = 1024 ** 2;
/** As #661's practice runs: a run's own time, the wait for a nested-run slot, and a minute more. */
const practiceStep = { timeout: 10 * 60_000 + 30 * 60_000 + 60_000 };

type Mode = "unheard" | "stale";

After({ tags: "@pbi-1317", timeout: 120_000 }, function () {
  cleanUpPracticeRuns(this);
});

/** Puts the holder and the helper before the first practice scenario, which #661's Given has set up. */
function besideTheFirst(world: object, mode: Mode): void {
  const c = ctx(world);
  const first = c.practices.find((p) => p.kind === "nested-keeps-512" || p.kind === "pbi1317-keeps-512");
  assert.ok(first, "no practice scenario that starts a nested run and keeps 512 MiB was set up");
  first.kind = "pbi1317-keeps-512";
  const holder: Practice = { kind: "pbi1317-holder", name: "Takes 256 MiB into its worker's own memory before the first practice scenario starts" };
  const filler: Practice = { kind: "pbi1317-filler", name: "Waits until the second practice scenario holds its 256 MiB" };
  c.practices = [holder, filler, ...c.practices.filter((p) => p !== first), first];
  c.target = first.name;
  c.env.PBI1317_MODE = mode;
}

function mode(world: object, m: Mode): void {
  const c = ctx(world);
  assert.ok(c.env.PBI1317_MODE, "no second practice scenario was set up beside the first");
  c.env.PBI1317_MODE = m;
}

function firstMessage(world: object): string {
  return outcomeOf(world, practiceOf(world, "pbi1317-keeps-512").name).messages.join("\n");
}

// ---- Givens ----

Given("a second practice scenario running in the other worker at the same time, whose worker took {int} MiB into its own memory before the first scenario started", function (n: number) {
  assert.equal(n, 256, "the second practice scenario's worker takes 256 MiB");
  besideTheFirst(this, "unheard");
});

Given("the harness first hears that worker's size only after the first scenario started", function () {
  mode(this, "unheard");
});

Given("a second practice scenario running in the other worker at the same time, whose worker told its size and then took {int} MiB more into its own memory before the first scenario started", function (n: number) {
  assert.equal(n, 256, "the second practice scenario's worker takes 256 MiB more");
  besideTheFirst(this, "stale");
});

Given("the harness hears that worker's new size only after the first scenario started", function () {
  mode(this, "stale");
});

// The case where nothing is held back: the other worker takes 450 MiB just after the nested-run scenario starts. The
// practice scenarios run in this order: the one that takes the 450 MiB, which waits in one worker; one that waits in the
// other worker until the taker has started; then the nested-run scenario, in that worker once it's free.
Given("a practice scenario that keeps nothing in the test process, and whose nested run ends only once the other worker holds its 450 MiB and has told its size again", function () {
  const c = ctx(this);
  c.practices.push({ kind: "pbi1317-keeps-nothing", name: "Runs a nested run until the other worker has told its 450 MiB, and keeps nothing in the test process" });
  // Held to the threshold as a cell holds it, on GitHub Actions too, as #661's 512 MiB scenario is.
  c.env[MEMORY_BUDGET_ENV] ??= String(harness.MEMORY_BUDGET_BYTES / MIB);
});

Given("a second practice scenario running in the other worker at the same time, which takes {int} MiB into its worker's own memory just after the first scenario starts and holds it until the first scenario is done", function (n: number) {
  assert.equal(n, 450, "the second practice scenario's worker takes 450 MiB");
  const c = ctx(this);
  const first = c.practices.find((p) => p.kind === "pbi1317-keeps-nothing");
  assert.ok(first, "no practice scenario that starts a nested run and keeps nothing was set up");
  const taker: Practice = { kind: "pbi1317-takes-450", name: "Takes 450 MiB into its worker's own memory just after the first practice scenario starts" };
  const waiter: Practice = { kind: "pbi1317-waits", name: "Waits until the second practice scenario has started" };
  c.practices = [taker, waiter, ...c.practices.filter((p) => p !== first), first];
  c.target = first.name;
});

// ---- Whens ----

When("a practice run with two workers runs those two scenarios", practiceStep, async function () {
  ctx(this).env.BDD_WORKERS = "2";
  await practiceRun(this);
});

// ---- Thens ----

Then("the first practice scenario reports failed", function () {
  assertReports(this, practiceOf(this, "pbi1317-keeps-512").name, "FAILED");
});

Then("its message names the test process's resident memory increase it measured, at least {int} MiB", function (n: number) {
  const message = firstMessage(this);
  // The message also names the resident memory before and after, and the growth before the other threads' share came off.
  const [increase] = sizes(/resident memory by \d+(?:\.\d+)? MiB/.exec(message)?.[0] ?? "");
  assert.ok(increase !== undefined && increase >= n * MIB, `the first practice scenario's message names no increase of at least ${n} MiB:\n${message}`);
});

Then("its message names the first practice scenario", function () {
  const name = practiceOf(this, "pbi1317-keeps-512").name;
  const message = firstMessage(this);
  assert.ok(message.includes(name), `the first practice scenario's message doesn't name "${name}":\n${message}`);
});

Then("the second practice scenario reports passed", function () {
  const c = ctx(this);
  const second = c.practices.find((p) => p.kind === "pbi1317-holder" || p.kind === "pbi1317-takes-450");
  assert.ok(second, "no second practice scenario was set up");
  assertReports(this, second.name, "PASSED");
});

Then("the first practice scenario reports passed", function () {
  assertReports(this, practiceOf(this, "pbi1317-keeps-nothing").name, "PASSED");
});
