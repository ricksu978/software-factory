import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cellSelection, classify, finishedFindings, greenGate, notDryRun, redGate, traceability, unfinishedRun, type Results } from "./messages.ts";

// A real cucumber-js 13.3.0 run, trimmed to the four message kinds classify reads.
const fixture = readFileSync(new URL("./fixtures/verdicts.ndjson", import.meta.url), "utf8");

function byName(results: Results) {
  return Object.fromEntries([...results.values()].map((r) => [r.name, r.verdict]));
}

test("each scenario in a real run gets the verdict of its first step that didn't pass", () => {
  assert.deepEqual(byName(classify(fixture)), {
    "Then fails": "red",
    "And after a Then fails": "red",
    "Every step passes": "green",
    "Undefined step": "crash",
    "When fails": "crash",
    "Given is pending": "crash",
    "Ambiguous step": "crash",
    "A hook fails before the Then": "crash",
  });
});

test("a red verdict names the failed Then and its message", () => {
  const red = [...classify(fixture).values()].find((r) => r.name === "Then fails");
  assert.equal(red?.reason, '"a step fails" failed: Error: expected 3, got 4');
});

test("an empty report gives no results", () => {
  assert.equal(classify("").size, 0);
});

test("a report cut short turns the scenario it cut into a crash, never a red", () => {
  const lines = fixture.trim().split("\n");
  // The run's first FAILED result is the Then of "Then fails". Leave it half-written, as a killed runner would.
  const i = lines.findIndex((l) => l.includes('"status":"FAILED"'));
  const cut = classify(lines.map((l, n) => (n === i ? l.slice(0, 40) : l)).join("\n"));
  assert.equal(byName(cut)["Then fails"], "crash");
  assert.equal(byName(cut)["And after a Then fails"], "red");
});

function results(rows: [name: string, tags: string[], verdict: "red" | "green" | "crash"][]): Results {
  return new Map(rows.map(([name, tags, verdict], i) => [`p${i}`, { name, tags, verdict, reason: "" }]));
}

test("traceability lists a criterion only another item's scenario covers", () => {
  const r = results([
    ["a", ["@pbi-482", "@ac-1"], "red"],
    ["b", ["@pbi-482", "@ac-3"], "red"],
    ["c", ["@pbi-481", "@ac-2"], "green"],
  ]);
  assert.deepEqual(traceability(r, 3, "@pbi-482"), ["@ac-2"]);
});

// PBI 367: Specify's check on what bdd.run selects. `listed` is bdd.parse's report, `selected` the dry run of bdd.run's.
test("cellSelection fails an item whose every new-behaviour scenario bdd.run leaves out, in Red's words", () => {
  const listed = results([
    ["Every existing test passes", ["@pbi-482", "@ac-1", "@regression"], "green"],
    ["The export opens in Excel", ["@pbi-482", "@ac-1", "@local"], "green"],
    ["The export prints cleanly", ["@pbi-482", "@ac-2", "@local"], "green"],
  ]);
  const selected = results([["Every existing test passes", ["@pbi-482", "@ac-1", "@regression"], "green"]]);
  const findings = cellSelection(listed, selected, 2, "@pbi-482");
  assert.ok(findings.includes("no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 2"), JSON.stringify(findings));
  assert.equal(redGate(new Map(), "@pbi-482", [], 2).findings[0], "no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 2");
});

test("cellSelection counts every scenario of the item, as Red does, when bdd.run selects none of them", () => {
  const listed = results([
    ["Every existing test passes", ["@pbi-482", "@ac-1", "@regression", "@local"], "green"],
    ["The export opens in Excel", ["@pbi-482", "@ac-1", "@local"], "green"],
    ["The export prints cleanly", ["@pbi-482", "@ac-2", "@local"], "green"],
  ]);
  const findings = cellSelection(listed, new Map(), 2, "@pbi-482");
  assert.equal(findings[0], redGate(new Map(), "@pbi-482", [], 3).findings[0]);
  assert.equal(findings[0], "no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 3");
});

test("cellSelection names a criterion whose only scenarios bdd.run leaves out, and no other", () => {
  const listed = results([
    ["Totals add up", ["@pbi-482", "@ac-1"], "green"],
    ["Totals add up in Excel", ["@pbi-482", "@ac-1", "@local"], "green"],
    ["Refunds show negative", ["@pbi-482", "@ac-2"], "green"],
    ["The export opens in Excel", ["@pbi-482", "@ac-3", "@local"], "green"],
    ["The export prints cleanly", ["@pbi-482", "@ac-3", "@local"], "green"],
    ["Another item's", ["@pbi-481", "@ac-4", "@local"], "green"],
  ]);
  const selected = results([
    ["Totals add up", ["@pbi-482", "@ac-1"], "green"],
    ["Refunds show negative", ["@pbi-482", "@ac-2"], "green"],
  ]);
  assert.deepEqual(cellSelection(listed, selected, 4, "@pbi-482"), [
    "no scenario carrying @ac-3 runs in the cell: bdd.run's tag filter leaves out all 2",
  ]);
});

test("cellSelection passes a feature with a scenario the cell runs per criterion, and one with no filter", () => {
  const listed = results([
    ["Totals add up", ["@pbi-482", "@ac-1"], "green"],
    ["Refunds show negative", ["@pbi-482", "@ac-2"], "green"],
    ["The export opens in Excel", ["@pbi-482", "@ac-2", "@local"], "green"],
  ]);
  assert.deepEqual(cellSelection(listed, results([...listed.values()].slice(0, 2).map((r) => [r.name, r.tags, r.verdict])), 2, "@pbi-482"), []);
  assert.deepEqual(cellSelection(listed, listed, 2, "@pbi-482"), []);
});

test("cellSelection leaves a criterion no scenario carries to traceability", () => {
  const listed = results([["Totals add up", ["@pbi-482", "@ac-1"], "green"]]);
  assert.deepEqual(cellSelection(listed, listed, 2, "@pbi-482"), []);
});

test("red passes for a second item while the first item's scenarios are green", () => {
  const r = results([["a", ["@pbi-481"], "green"], ["b", ["@pbi-482"], "red"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["b"]), { ok: true, findings: [] });
});

test("red fails when only some rows of a Scenario Outline ran", () => {
  // Outline rows share a name. One row ran and is red, the other was filtered out of the cell.
  const r = results([["Totals add up", ["@pbi-482"], "red"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["Totals add up", "Totals add up"]).findings, ["not run in the cell: Totals add up"]);
});

test("red fails when the item has no scenarios at all", () => {
  assert.deepEqual(redGate(new Map(), "@pbi-482", []).findings, ["no scenario carries @pbi-482"]);
});

test("red fails when bdd.run's filter leaves out every scenario of the item", () => {
  // bdd.parse lists two scenarios, both @local, and bdd.run selects neither, so nothing proves the item red.
  assert.deepEqual(redGate(new Map(), "@pbi-482", [], 2).findings, ["no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 2"]);
});

test("red judges only the scenarios bdd.run selects, so a left-out one isn't missing", () => {
  const r = results([["Totals add up", ["@pbi-482"], "red"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["Totals add up"], 2), { ok: true, findings: [] });
});

test("red passes a green @regression scenario beside a red one", () => {
  const r = results([["still passes", ["@pbi-482", "@regression"], "green"], ["new", ["@pbi-482"], "red"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["still passes", "new"]), { ok: true, findings: [] });
});

test("red fails a @regression scenario that is red or crashed, so the tag can't carry new behaviour past Red", () => {
  const r = results([["sneaky", ["@pbi-482", "@regression"], "red"], ["broken", ["@pbi-482", "@regression"], "crash"], ["new", ["@pbi-482"], "red"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["sneaky", "broken", "new"]).findings, [
    "regression scenario doesn't pass before the build: sneaky: red",
    "regression scenario doesn't pass before the build: broken: crash",
  ]);
});

test("a crashed @regression scenario's finding carries the crash reason", () => {
  const r: Results = new Map([
    ["p0", { name: "broken", tags: ["@pbi-482", "@regression"], verdict: "crash", reason: 'UNDEFINED at "the hash is stable"' }],
    ["p1", { name: "new", tags: ["@pbi-482"], verdict: "red", reason: "" }],
  ]);
  assert.deepEqual(redGate(r, "@pbi-482", ["broken", "new"]).findings, ['regression scenario doesn\'t pass before the build: broken: crash: UNDEFINED at "the hash is stable"']);
});

test("an item whose new-behaviour scenarios were filtered out gets only the not-run finding", () => {
  // `not @db` kept "new" out of the cell, so only the @regression scenario ran.
  const r = results([["still passes", ["@pbi-482", "@regression"], "green"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["still passes", "new"]).findings, ["not run in the cell: new"]);
});

test("red fails an item whose every scenario is @regression", () => {
  const r = results([["still passes", ["@pbi-482", "@regression"], "green"]]);
  assert.deepEqual(redGate(r, "@pbi-482", ["still passes"]).findings, ["every scenario carrying @pbi-482 is @regression, so Red proves nothing"]);
});

test("red fails on a scenario of the item that crashed", () => {
  const r = results([["b", ["@pbi-482"], "crash"]]);
  assert.equal(redGate(r, "@pbi-482", ["b"]).ok, false);
});

test("green needs every scenario in the suite green, and a report with none fails", () => {
  assert.equal(greenGate(results([["a", ["@pbi-481"], "green"], ["b", ["@pbi-482"], "green"]])).ok, true);
  assert.deepEqual(greenGate(results([["a", ["@pbi-481"], "red"]])).findings, ["scenario is red: a: "]);
  assert.deepEqual(greenGate(new Map()).findings, ["the report holds no scenarios"]);
});

test("notDryRun accepts a report whose steps all finished SKIPPED, UNDEFINED or AMBIGUOUS, and names the steps that ran otherwise", () => {
  const msgs = (...statuses: string[]) => [
    { testCase: { id: "c0", pickleId: "p0", testSteps: statuses.map((_, i) => ({ id: `t${i}` })) } },
    { testCaseStarted: { id: "r0", testCaseId: "c0" } },
    ...statuses.map((status, i) => ({ testStepFinished: { testCaseStartedId: "r0", testStepId: `t${i}`, testStepResult: { status } } })),
  ].map((m) => JSON.stringify(m)).join("\n");
  assert.equal(notDryRun(msgs("SKIPPED", "UNDEFINED", "AMBIGUOUS")), null);
  assert.equal(notDryRun(""), null);
  assert.equal(notDryRun(msgs("PASSED", "PASSED", "FAILED")), "steps ran: 2 PASSED, 1 FAILED");
  assert.equal(notDryRun(JSON.stringify({ testCase: { id: "c0", pickleId: "p0", testSteps: [] } })), "1 test case never started");
});

test("unfinishedRun names the scenarios still running in a report with no end of run, and is null for a whole one (PBI 399)", () => {
  const pickles = ["done", "running", "retried", "never started"].map((name, i) => ({ pickle: { id: `p${i}`, name, tags: [], steps: [] } }));
  const cases = pickles.map((_, i) => ({ testCase: { id: `c${i}`, pickleId: `p${i}`, testSteps: [] } }));
  const cut = [
    { testRunStarted: {} }, ...pickles, ...cases,
    { testCaseStarted: { id: "r0", testCaseId: "c0", workerId: "w0" } },
    { testCaseStarted: { id: "r1", testCaseId: "c1", workerId: "w1" } },
    { testCaseFinished: { testCaseStartedId: "r0", willBeRetried: false } },
    // A retried scenario's earlier attempt finished, and its retry is the one still running.
    { testCaseStarted: { id: "r2", testCaseId: "c2" } },
    { testCaseFinished: { testCaseStartedId: "r2", willBeRetried: true } },
    { testCaseStarted: { id: "r3", testCaseId: "c2" } },
  ];
  const text = (ms: object[]) => ms.map((m) => JSON.stringify(m)).join("\n") + "\n";
  // The retried scenario's earlier attempt finished, but its latest is running, so only "done" counts as finished.
  assert.deepEqual(unfinishedRun(text(cut)), { running: ["running", "retried"], finished: ["p0"] });
  // A last line cut part way is skipped, as classify skips it.
  assert.deepEqual(unfinishedRun(`${text(cut)}{"testCaseFinished":{"testCa`), { running: ["running", "retried"], finished: ["p0"] });
  assert.equal(unfinishedRun(text([...cut, { testRunFinished: { success: false } }])), null);
  assert.deepEqual(unfinishedRun(text([{ testRunStarted: {} }, ...pickles])), { running: [], finished: [] });
  // A report that never started a run, such as an empty one, isn't one cut short: the gates read it as before.
  assert.equal(unfinishedRun(""), null);
  assert.equal(unfinishedRun(text([...pickles, ...cases])), null);
});

test("a run cut short keeps the verdicts of the scenarios it finished, and gives none to the one still running (PBI 399)", () => {
  const pickle = (id: string, name: string) => ({ pickle: { id, name, tags: [], steps: [{ id: `${id}s`, type: "Outcome", text: "the total is 3" }] } });
  const tc = (id: string, p: string) => ({ testCase: { id, pickleId: p, testSteps: [{ id: `${id}t`, pickleStepId: `${p}s` }] } });
  const report = [
    { testRunStarted: {} }, pickle("p0", "Refunds show negative"), pickle("p1", "Slow export"), pickle("p2", "Totals add up"),
    tc("c0", "p0"), tc("c1", "p1"), tc("c2", "p2"),
    { testCaseStarted: { id: "r2", testCaseId: "c2" } },
    { testStepFinished: { testCaseStartedId: "r2", testStepId: "c2t", testStepResult: { status: "PASSED" } } },
    { testCaseFinished: { testCaseStartedId: "r2" } },
    { testCaseStarted: { id: "r0", testCaseId: "c0" } },
    { testStepFinished: { testCaseStartedId: "r0", testStepId: "c0t", testStepResult: { status: "FAILED", message: "expected 3, got -3" } } },
    { testCaseFinished: { testCaseStartedId: "r0" } },
    { testCaseStarted: { id: "r1", testCaseId: "c1" } },
  ].map((m) => JSON.stringify(m)).join("\n");
  const cut = unfinishedRun(report)!;
  assert.deepEqual(cut.running, ["Slow export"]);
  assert.deepEqual(finishedFindings(classify(report), cut.finished), ['scenario is red: Refunds show negative: "the total is 3" failed: expected 3, got -3']);
  assert.deepEqual(finishedFindings(classify(report), []), []);
});
