import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  budgetFrom, enforcesBudget, memoryLimitBytes, nestedSlotsFor, grewTooMuch, growthVerdict, othersGrowth, MEMORY_BUDGET_BYTES, MEMORY_BUDGET_ENV, memoryRecord, NESTED_GROWTH_THRESHOLD_MIB, NESTED_HEAP_CAP_MIB,
  NESTED_RUN_SAMPLE, NESTED_RUN_SCENARIOS, overBudget, peakScenarios, processTree, pssOf, rssOf, runMemoryDir, RUN_MEMORY, sample, size, underBudget, type Sample,
  type ScenarioLine,
} from "./memory.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const features = join(import.meta.dirname, "..", "..", "features");

test("the budget is one constant below a cell's 4 GiB, and a nested run's heap cap is below that", () => {
  assert.ok(MEMORY_BUDGET_BYTES < 4 * GIB);
  assert.ok(NESTED_HEAP_CAP_MIB * MIB < MEMORY_BUDGET_BYTES);
});

test("the growth threshold is below what a nested run left in the test process would grow it by, 512 MiB", () => {
  assert.ok(NESTED_GROWTH_THRESHOLD_MIB > 0 && NESTED_GROWTH_THRESHOLD_MIB < 512);
});

/** Whether a scenario of the suite is named `n`. An outline's rows are named from its template, each <name> filled in from its examples. */
function isScenarioOfSuite(n: string): boolean {
  const names = readdirSync(features).filter((f) => f.endsWith(".feature"))
    .flatMap((f) => [...readFileSync(join(features, f), "utf8").matchAll(/^\s*Scenario(?: Outline)?:\s*(.+?)\s*$/gm)].map((m) => m[1]!));
  const template = (t: string) => new RegExp(`^${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/<[^>]+>/g, ".+")}$`);
  return names.some((t) => t === n || (t.includes("<") && template(t).test(n)));
}

test("each scenario the harness lists as starting a nested run is a scenario of the suite", () => {
  for (const n of NESTED_RUN_SCENARIOS) assert.ok(isScenarioOfSuite(n), `no scenario is named "${n}"`);
  assert.equal(new Set(NESTED_RUN_SCENARIOS).size, NESTED_RUN_SCENARIOS.length);
});

test("each name on the sample list is a scenario of the suite that starts a nested run, four at most (#1285)", () => {
  const unknown = NESTED_RUN_SAMPLE.filter((n) => !isScenarioOfSuite(n));
  assert.deepEqual(unknown, [], `no scenario is named ${unknown.map((n) => `"${n}"`).join(", ")}`);
  const notNested = NESTED_RUN_SAMPLE.filter((n) => !NESTED_RUN_SCENARIOS.includes(n));
  assert.deepEqual(notNested, [], `not on NESTED_RUN_SCENARIOS: ${notNested.map((n) => `"${n}"`).join(", ")}`);
  assert.ok(NESTED_RUN_SAMPLE.length >= 1 && NESTED_RUN_SAMPLE.length <= 4, `the sample list names ${NESTED_RUN_SAMPLE.length} scenarios`);
  assert.equal(new Set(NESTED_RUN_SAMPLE).size, NESTED_RUN_SAMPLE.length);
});

test("sizes are written in MiB, whole ones without a decimal", () => {
  assert.equal(size(64 * MIB), "64 MiB");
  assert.equal(size(2 * GIB), "2048 MiB");
  assert.equal(size(100.25 * MIB), "100.3 MiB");
});

test("the budget is the constant unless BDD_MEMORY_BUDGET_MIB sets one, in MiB", () => {
  assert.deepEqual(budgetFrom({}), { bytes: MEMORY_BUDGET_BYTES });
  assert.deepEqual(budgetFrom({ [MEMORY_BUDGET_ENV]: "" }), { bytes: MEMORY_BUDGET_BYTES });
  assert.deepEqual(budgetFrom({ [MEMORY_BUDGET_ENV]: "64" }), { bytes: 64 * MIB });
  for (const bad of ["0", "-1", "lots", "2g"]) {
    const r = budgetFrom({ [MEMORY_BUDGET_ENV]: bad });
    assert.ok("error" in r, bad);
    assert.match(r.error, /BDD_MEMORY_BUDGET_MIB/);
  }
});

test("only the run's own test process, whose parent the setting names, writes to the run's directory", () => {
  assert.equal(runMemoryDir({ [RUN_MEMORY]: "42:/tmp/x" }, 42), "/tmp/x");
  assert.equal(runMemoryDir({ [RUN_MEMORY]: "42:/tmp/x" }, 43), undefined);
  assert.equal(runMemoryDir({}, 42), undefined);
});

test("this process's tree holds it, and its resident memory reads above zero", () => {
  assert.ok(processTree(process.pid).includes(process.pid));
  assert.ok(rssOf(process.pid) > 0);
  // Its proportional count can't be more than its whole resident memory, read at about the same time.
  assert.ok(pssOf(process.pid) > 0 && pssOf(process.pid) <= rssOf(process.pid) * 1.1);
  const s = sample(process.pid);
  assert.ok(s.totalBytes >= s.testBytes && s.testBytes > 0);
});

const samples = (...points: [number, number][]): Sample[] => points.map(([at, mib]) => ({ at, totalBytes: mib * MIB, testBytes: 100 * MIB }));

test("the scenario holding memory through a plateau is the one at the peak, not one that ran briefly at its start", () => {
  const s = samples([0, 100], [100, 356], [200, 360], [300, 357], [400, 356], [500, 358], [600, 357], [700, 100]);
  const at = peakScenarios(s, [
    { name: "holds", startedAt: 0, finishedAt: 650 },
    { name: "light one", startedAt: 0, finishedAt: 210 },
    { name: "light two", startedAt: 0, finishedAt: 210 },
  ]);
  assert.deepEqual(at, ["holds"]);
});

test("two scenarios holding memory together are both at the peak", () => {
  const s = samples([0, 100], [100, 600], [200, 610], [300, 605], [400, 100]);
  assert.deepEqual(peakScenarios(s, [{ name: "one", startedAt: 0, finishedAt: 350 }, { name: "two", startedAt: 50, finishedAt: 340 }]).sort(), ["one", "two"]);
});

test("a run with no scenario running at any sample names none at its peak", () => {
  assert.deepEqual(peakScenarios(samples([0, 100]), []), []);
});

const finish = (name: string, startedAt: number, finishedAt: number, extra: Partial<Extract<ScenarioLine, { event: "finish" }>> = {}): ScenarioLine => ({
  event: "finish", id: name, oomKills: [],
  scenario: { name, startedAt, finishedAt, rssBeforeBytes: 200 * MIB, rssAfterBytes: 210 * MIB, nestedRuns: [] },
  ...extra,
});

test("the record counts the test process and its child processes together, with its peak, budget and scenarios", () => {
  const r = memoryRecord({
    budgetBytes: 64 * MIB, testPid: 7,
    samples: [{ at: 10, totalBytes: 300 * MIB, testBytes: 250 * MIB }, { at: 20, totalBytes: 500 * MIB, testBytes: 260 * MIB }],
    lines: [{ event: "start", id: "a", name: "a", startedAt: 5 }, finish("a", 5, 30)],
  });
  assert.deepEqual(r.counted, ["test process", "child processes"]);
  assert.equal(r.peakBytes, 500 * MIB);
  assert.equal(r.testProcessPeakBytes, 260 * MIB);
  assert.equal(r.testProcessStartBytes, 200 * MIB);
  assert.deepEqual(r.peakScenarios, ["a"]);
  assert.equal(r.scenarios.length, 1);
  assert.deepEqual(r.oomKills, []);
});

test("a test process killed outright is recorded as an out-of-memory kill, with the scenario running", () => {
  const r = memoryRecord({
    budgetBytes: GIB, testPid: 7, testKilled: true,
    samples: [{ at: 10, totalBytes: 300 * MIB, testBytes: 250 * MIB }],
    lines: [{ event: "start", id: "a", name: "a", startedAt: 5 }],
  });
  assert.deepEqual(r.oomKills, [{ pid: 7, scenario: "a" }]);
});

test("a run whose peak reached its budget says so, naming the budget, the peak and the scenarios at the peak", () => {
  const r = memoryRecord({
    budgetBytes: 64 * MIB, testPid: 7,
    samples: [{ at: 10, totalBytes: 300 * MIB, testBytes: 250 * MIB }],
    lines: [{ event: "start", id: "a", name: "Holds 256", startedAt: 5 }, finish("Holds 256", 5, 30)],
  });
  const said = overBudget(r);
  assert.ok(said);
  assert.match(said, /went over its memory budget of 64 MiB/);
  assert.match(said, /peak[^\n]*300 MiB/);
  assert.match(said, /"Holds 256"/);
});

test("GitHub Actions reports the budget without enforcing it, unless the run is given one of its own", () => {
  assert.equal(enforcesBudget({}), true);
  assert.equal(enforcesBudget({ CI: "true" }), true);
  assert.equal(enforcesBudget({ GITHUB_ACTIONS: "true" }), false);
  assert.equal(enforcesBudget({ GITHUB_ACTIONS: "true", [MEMORY_BUDGET_ENV]: " " }), false);
  assert.equal(enforcesBudget({ GITHUB_ACTIONS: "true", [MEMORY_BUDGET_ENV]: "64" }), true);
});

test("a run under its budget says nothing of going over it", () => {
  const r = memoryRecord({ budgetBytes: 2 * GIB, testPid: 7, samples: [{ at: 10, totalBytes: 300 * MIB, testBytes: 250 * MIB }], lines: [] });
  assert.equal(overBudget(r), undefined);
  assert.doesNotMatch(underBudget(r), /\b(over|exceed|reach)/i);
  assert.match(underBudget(r), /2048 MiB/);
});

test("a nested-run scenario that grows the test process by more than the threshold fails, naming the threshold, the increase and the scenario", () => {
  assert.equal(grewTooMuch("s", 100 * MIB, 100 * MIB + NESTED_GROWTH_THRESHOLD_MIB * MIB), undefined);
  const why = grewTooMuch("Keeps 512", 100 * MIB, 612 * MIB);
  assert.ok(why);
  assert.match(why, new RegExp(`\\b${NESTED_GROWTH_THRESHOLD_MIB} MiB\\b`));
  assert.match(why, /\b512 MiB\b/);
  assert.match(why, /"Keeps 512"/);
});

test("a nested-run scenario's growth past the threshold fails it where the budget is enforced, and is only reported on GitHub Actions", () => {
  const why = grewTooMuch("Keeps 512", 100 * MIB, 612 * MIB);
  assert.ok(why);
  assert.deepEqual(growthVerdict({}, why), { failure: why });
  assert.deepEqual(growthVerdict({ GITHUB_ACTIONS: "true", [MEMORY_BUDGET_ENV]: "3584" }, undefined), {});
  assert.deepEqual(growthVerdict({ GITHUB_ACTIONS: "true", [MEMORY_BUDGET_ENV]: "3584" }, why), { failure: why });
  const ci = growthVerdict({ GITHUB_ACTIONS: "true" }, why);
  assert.equal(ci.failure, undefined);
  assert.ok(ci.report?.includes(why));
  assert.deepEqual(growthVerdict({ GITHUB_ACTIONS: "true" }, undefined), {});
});

test("the other worker threads' growth over the scenario is left out of its increase, and named", () => {
  // The test process grew by 900 MiB while the scenario ran, 700 MiB of it the other worker threads' own isolates.
  assert.equal(grewTooMuch("Long", 1000 * MIB, 1900 * MIB, NESTED_GROWTH_THRESHOLD_MIB, 700 * MIB), undefined);
  const why = grewTooMuch("Long", 1000 * MIB, 1900 * MIB, NESTED_GROWTH_THRESHOLD_MIB, 300 * MIB);
  assert.ok(why);
  assert.match(why, /\b600 MiB\b/);
  assert.match(why, /\b900 MiB\b/);
  assert.match(why, /other worker threads/);
});

test("the other worker threads' growth counts each thread's growth, not its shrinking, and nothing of a thread with no report from after the start", () => {
  const from = new Map([[1, 100 * MIB], [2, 500 * MIB]]);
  const to = new Map([[1, 300 * MIB], [2, 200 * MIB], [3, 50 * MIB]]);
  assert.equal(othersGrowth(from, to), 200 * MIB);
  assert.equal(othersGrowth(new Map(), new Map()), 0);
});

test("a machine limited to 4 GiB or to a factory cell's 6 GiB runs one nested suite run at a time, and one with more runs 2", () => {
  assert.equal(nestedSlotsFor(4 * GIB), 1);
  assert.equal(nestedSlotsFor(6 * GIB), 1);
  assert.equal(nestedSlotsFor(6 * GIB + 1), 2);
  assert.equal(nestedSlotsFor(16 * GIB), 2);
});

test("the memory limit is the cgroup's when it sets one, and the machine's when it says max or can't be read", () => {
  const files = (m: Record<string, string>) => (p: string) => {
    if (p in m) return m[p];
    throw new Error("ENOENT");
  };
  assert.equal(memoryLimitBytes(files({ "/sys/fs/cgroup/memory.max": "4294967296\n" })), Math.min(4 * GIB, memoryLimitBytes(files({}))));
  assert.equal(memoryLimitBytes(files({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "1073741824" })), Math.min(GIB, memoryLimitBytes(files({}))));
  assert.equal(memoryLimitBytes(files({ "/sys/fs/cgroup/memory.max": "max\n" })), memoryLimitBytes(files({})));
});
