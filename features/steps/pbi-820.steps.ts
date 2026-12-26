// Step definitions for features/pbi-820-red-passes-only-on-its-own-red-verdicts.feature.
//
// Every scenario runs PBI 18's engine harness from the Background's run (pbi-18.steps.ts): the real cell engine in a
// temporary git repo cloned from a bare origin, a recording cell API standing in for the control plane, the scripted
// agent and a fake repo host. On top of it:
//
// - The fake clock: the engine's `now` and `sleep` read and move a number this file holds.
// - The fake shell, the engine's `shell` dependency. A command that runs `npm run bdd` runs item 482's suite as
//   cucumber-js would and writes a Cucumber Messages report to the repo's report path, which the Background sets:
//   bdd.parse (`npm run bdd -- --dry-run`) and Red's dry run of bdd.run list each scenario Red expects with every step
//   SKIPPED, and the real run writes what the scenario's Given says, a report with a red verdict for some scenarios, or
//   none at all. A run that writes no report leaves the file at the report path as it was. Any other command exits 0.
// - The scripted agent: Red's agent ends each attempt with the message the scenario gives; every other stage's call
//   answers as PBI 18's agent does.
// - The cell stops once Green starts, so a Red that passed goes no further.
//
// Red's verdict is read from what the engine sent: Red passed when a Red attempt was reported passed, and its findings
// are the lines of the needs_input question it blocks with. It also goes into PBI 14's gate, which PBI 14's
// "Red passes" step reads. A Red attempt's red evidence is the `redEvidence` its closing `/stage` report carries.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RedEvidence } from "../../src/cell/api-client.ts";
import { endState, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const STOP = "pbi-820: the scenario stops the cell once Green starts";
const PARSE = "npm run bdd -- --dry-run";
const RUN = `npm run bdd -- --tags "not @local"`;
const TAG = "@pbi-482";
const T0 = Date.parse("2026-12-24T09:00:00Z");
const long = { timeout: 60_000 };

/** What the real run of bdd.run does at Red: write a report, in the plain shape or #503's, or write none. */
type RealRun = { writes: false } | { writes: true; red: { name: string; tags: string[] }[]; shape: "plain" | "503" };
type Gate = { ok: boolean; findings: string[] };

type Mine = {
  report: string;
  /** The scenarios Red expects: the ones bdd.parse lists and bdd.run's dry run selects. */
  expected: string[];
  real: RealRun;
  /** The message Red's agent ends each attempt with. */
  lastMessage: string;
  t: number;
};

function mine(world: object): Mine {
  const w = world as { pbi820?: Mine };
  assert.ok(w.pbi820, "this isn't a #820 scenario");
  return w.pbi820;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

Before({ tags: "@pbi-820" }, function () {
  (this as { pbi820?: Mine }).pbi820 = { report: "reports/bdd.ndjson", expected: [], real: { writes: false }, lastMessage: "done", t: T0 };
});

/** The names a step gives as `"A"`, `"A" and "B"` or `"A", "B" and "C"`. */
const names = (text: string) => [...text.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);

// ---- the fake shell's reports ----

type Planned = { name: string; tags: string[]; verdict: "red" | "skipped" };

/** A Cucumber Messages report in the shape PBI 961's fake shell writes: a Context, an Action and an Outcome step each. */
function plainReport(scenarios: Planned[]): string {
  const lines: object[] = [{ testRunStarted: { timestamp: { seconds: 0, nanos: 0 } } }];
  scenarios.forEach((s, i) => {
    const steps = [
      { id: `s${i}a`, type: "Context", text: "the thing is set up", astNodeIds: [] },
      { id: `s${i}b`, type: "Action", text: "the thing runs", astNodeIds: [] },
      { id: `s${i}c`, type: "Outcome", text: "it works", astNodeIds: [] },
    ];
    lines.push(
      { pickle: { id: `p${i}`, uri: "features/pbi-482.feature", name: s.name, language: "en", astNodeIds: [], tags: s.tags.map((name) => ({ name, astNodeId: "" })), steps } },
      { testCase: { id: `c${i}`, pickleId: `p${i}`, testSteps: steps.map((x) => ({ id: `t${x.id}`, pickleStepId: x.id })) } },
    );
  });
  let failed = false;
  scenarios.forEach((s, i) => {
    lines.push({ testCaseStarted: { id: `r${i}`, testCaseId: `c${i}`, attempt: 0 } });
    for (const step of ["a", "b", "c"] as const) {
      const result = s.verdict === "skipped" ? { status: "SKIPPED" }
        : step === "c" ? { status: "FAILED", message: "AssertionError: it didn't work" } : { status: "PASSED" };
      lines.push({ testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `ts${i}${step}`, testStepResult: result } });
    }
    lines.push({ testCaseFinished: { testCaseStartedId: `r${i}`, willBeRetried: false } });
    if (s.verdict === "red") failed = true;
  });
  lines.push({ testRunFinished: { success: !failed } });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

/**
 * The report shape of #503's red attempt 1, as cucumber-js 13 writes it with `--format message`: meta, the source and
 * its Gherkin document, step definitions and a Before hook, then per scenario a test case whose first step is the hook,
 * each step started and finished with its duration, and the run's end. Every scenario fails on an assertion in its Then.
 */
function report503(scenarios: Planned[]): string {
  const uri = "features/pbi-482.feature";
  const ts = (n: number) => ({ seconds: 1766566800 + n, nanos: 0 });
  const lines: object[] = [
    { meta: { protocolVersion: "27.0.0", implementation: { name: "cucumber-js", version: "13.3.0" }, runtime: { name: "node.js", version: "26.13.0" },
      os: { name: "linux", version: "6.18.33" }, cpu: { name: "x64" } } },
    { source: { uri, data: "@pbi-482\nFeature: Item 482\n", mediaType: "text/x.cucumber.gherkin+plain" } },
    { gherkinDocument: { uri, feature: { tags: [{ name: TAG, id: "g0", location: { line: 1 } }], name: "Item 482", keyword: "Feature", language: "en", children: [] }, comments: [] } },
  ];
  scenarios.forEach((s, i) => {
    lines.push({ pickle: { id: `p${i}`, uri, name: s.name, language: "en", astNodeIds: [`a${i}`], tags: s.tags.map((name) => ({ name, astNodeId: "g0" })),
      steps: [
        { id: `s${i}a`, type: "Context", text: "a run for the item", astNodeIds: [`a${i}a`] },
        { id: `s${i}b`, type: "Action", text: "the totals are worked out", astNodeIds: [`a${i}b`] },
        { id: `s${i}c`, type: "Outcome", text: "the totals add up", astNodeIds: [`a${i}c`] },
      ] } });
  });
  lines.push(
    { stepDefinition: { id: "d1", pattern: { source: "a run for the item", type: "CUCUMBER_EXPRESSION" }, sourceReference: { uri: "features/steps/pbi-482.steps.ts", location: { line: 10 } } } },
    { stepDefinition: { id: "d2", pattern: { source: "the totals are worked out", type: "CUCUMBER_EXPRESSION" }, sourceReference: { uri: "features/steps/pbi-482.steps.ts", location: { line: 14 } } } },
    { stepDefinition: { id: "d3", pattern: { source: "the totals add up", type: "CUCUMBER_EXPRESSION" }, sourceReference: { uri: "features/steps/pbi-482.steps.ts", location: { line: 18 } } } },
    { hook: { id: "h1", type: "BEFORE_TEST_CASE", sourceReference: { uri: "features/support/hooks.ts", location: { line: 5 } } } },
    { testRunStarted: { timestamp: ts(0), id: "run1" } },
  );
  scenarios.forEach((s, i) => {
    lines.push({ testCase: { id: `c${i}`, pickleId: `p${i}`, testRunStartedId: "run1", testSteps: [
      { id: `t${i}h`, hookId: "h1" },
      { id: `t${i}a`, pickleStepId: `s${i}a`, stepDefinitionIds: ["d1"], stepMatchArgumentsLists: [{ stepMatchArguments: [] }] },
      { id: `t${i}b`, pickleStepId: `s${i}b`, stepDefinitionIds: ["d2"], stepMatchArgumentsLists: [{ stepMatchArguments: [] }] },
      { id: `t${i}c`, pickleStepId: `s${i}c`, stepDefinitionIds: ["d3"], stepMatchArgumentsLists: [{ stepMatchArguments: [] }] },
    ] } });
  });
  let n = 1;
  scenarios.forEach((s, i) => {
    lines.push({ testCaseStarted: { id: `r${i}`, testCaseId: `c${i}`, attempt: 0, timestamp: ts(n++) } });
    for (const step of ["h", "a", "b", "c"] as const) {
      lines.push({ testStepStarted: { testCaseStartedId: `r${i}`, testStepId: `t${i}${step}`, timestamp: ts(n) } });
      const result = s.verdict === "skipped" ? { status: "SKIPPED", duration: { seconds: 0, nanos: 0 } }
        : step === "c" ? { status: "FAILED", duration: { seconds: 0, nanos: 1_200_000 }, message: "AssertionError [ERR_ASSERTION]: the totals don't add up\n    at World.<anonymous>",
          exception: { type: "AssertionError", message: "the totals don't add up" } }
        : { status: "PASSED", duration: { seconds: 0, nanos: 300_000 } };
      lines.push({ testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}${step}`, testStepResult: result, timestamp: ts(n++) } });
    }
    lines.push({ testCaseFinished: { testCaseStartedId: `r${i}`, willBeRetried: false, timestamp: ts(n++) } });
  });
  lines.push({ testRunFinished: { success: false, timestamp: ts(n), testRunStartedId: "run1" } });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

function shell(world: object) {
  return async (command: string, cwd: string) => {
    const m = mine(world);
    if (!/^npm run bdd\b/.test(command.trim())) return { code: 0, out: "", all: "" };
    const path = join(cwd, m.report);
    const write = (text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    const listed = m.expected.map((name): Planned => ({ name, tags: [TAG], verdict: "skipped" }));
    if (command.includes("--dry-run")) {
      write(plainReport(listed));
      const out = `${listed.length} scenarios (${listed.length} skipped)\n`;
      return { code: 0, out, all: out };
    }
    // The real run.
    if (!m.real.writes) {
      const out = "the run ended\n";
      return { code: 1, out, all: out };
    }
    const red = m.real.red.map((s): Planned => ({ ...s, verdict: "red" }));
    write(m.real.shape === "503" ? report503(red) : plainReport(red));
    const out = `${red.length} scenarios (${red.length} failed)\n`;
    return { code: red.length ? 1 : 0, out, all: out };
  };
}

// ---- running Red ----

async function runRed(world: object): Promise<void> {
  const m = mine(world);
  const c = cell(world);
  c.nextStage = "red";
  c.now = () => new Date(m.t);
  c.sleep = async (ms: number) => { m.t += ms; };
  c.deps = { ...c.deps, shell: shell(world) };
  c.editConfig = (config) => {
    config.bdd = { parse: PARSE, run: RUN, report: m.report };
  };
  c.agent = async (a, base) => {
    const r = await base(a);
    return c.stage === "red" && a.mode !== "judge" && !a.agent ? { ...r, text: m.lastMessage } : r;
  };
  c.apiExtra = {
    ...c.apiExtra,
    async stage(b: Record<string, any>) {
      c.calls.push({ route: "/stage", body: b, at: m.t });
      if (b.status === "started") c.stage = b.stageId;
      if (b.stageId === "green" && b.status === "started") throw new Error(STOP);
    },
  };
  await runTheCell(world);
  if (c.error instanceof Error && c.error.message === STOP) c.error = null;
  const w = world as { pbi14?: { gate?: Gate | null } };
  w.pbi14 ??= {};
  w.pbi14.gate = verdict(c);
}

/** The closing reports of every Red attempt, in order. */
function redReports(world: object): Record<string, any>[] {
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const reds = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "red" && x.body.status !== "started").map((x) => x.body);
  assert.ok(reds.length > 0, "Red never ended");
  return reds;
}

function verdict(c: CellCtx): Gate {
  if (c.error !== null) return { ok: false, findings: [] };
  const reds = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "red" && x.body.status !== "started");
  if (reds.some((x) => x.body.status === "passed")) return { ok: true, findings: [] };
  return { ok: false, findings: findings(c) };
}

/** The findings Red blocked the item with: the `- ` lines of its needs_input question. */
function findings(c: CellCtx): string[] {
  const blocked = c.calls.filter((x) => x.route === "/transition" && x.body.event === "blocked").at(-1);
  const body = String(blocked?.body.question?.body ?? "");
  return body.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
}

function redFindings(world: object): string[] {
  redReports(world);
  return findings(cell(world));
}

function question(world: object): string {
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  const blocked = c.calls.filter((x) => x.route === "/transition" && x.body.event === "blocked").at(-1);
  assert.ok(blocked, "the item was never blocked with a question");
  return String(blocked.body.question?.body ?? "");
}

/** The red evidence the given Red attempt's closing report keeps. */
function evidence(report: Record<string, any>): RedEvidence {
  const e = report.redEvidence as RedEvidence | undefined;
  assert.ok(e, `red attempt ${report.attempt}'s report keeps no red evidence`);
  return e;
}

function verdictIn(e: RedEvidence, name: string): string {
  const s = e.scenarios.find((x) => x.name === name);
  assert.ok(s, `the red evidence gives no verdict for "${name}": ${JSON.stringify(e.scenarios)}`);
  return s.verdict;
}

const namesNotRun = (fs: string[], name: string) => fs.filter((f) => f.includes(name) && /\bnot run\b/.test(f));

// ---- Background ----

Given(/^the repo's "bdd\.report" is "(.*)"$/, function (path: string) {
  mine(this).report = path;
});

Given(/^Red expects item 482's scenarios ((?:"[^"]*"(?:, | and )?)+)$/, function (list: string) {
  mine(this).expected = names(list);
});

// ---- Given: the report ----

Given(/^at Red, bdd\.run writes a report during the attempt that holds a red verdict for ((?:"[^"]*"(?:, | and )?)+)$/, function (list: string) {
  mine(this).real = { writes: true, red: names(list).map((name) => ({ name, tags: [TAG] })), shape: "plain" };
});

Given("that report holds no verdict for {string}", function (name: string) {
  const m = mine(this);
  assert.ok(m.real.writes, "no report is written");
  assert.ok(!m.real.red.some((s) => s.name === name), `the report holds a verdict for "${name}"`);
});

Given("at Red, bdd.run writes a report during the attempt that holds a red verdict only for {string}, a scenario of another item", function (name: string) {
  mine(this).real = { writes: true, red: [{ name, tags: ["@pbi-470"] }], shape: "plain" };
});

Given("at Red, bdd.run writes no Cucumber Messages report during the attempt", function () {
  mine(this).real = { writes: false };
});

Given(/^a report at "(.*)" from before the attempt holds a red verdict for ((?:"[^"]*"(?:, | and )?)+)$/, function (path: string, list: string) {
  const c = cell(this);
  const file = join(c.dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, plainReport(names(list).map((name) => ({ name, tags: [TAG], verdict: "red" }))));
});

// The fake shell's dry run writes its report to the repo's report path, so this states what it does and checks the path.
Given("Red's dry run of bdd.run writes its report to {string}", function (path: string) {
  assert.equal(mine(this).report, path);
});

Given("the real run of bdd.run that follows writes no report", function () {
  mine(this).real = { writes: false };
});

Given(/^at Red, bdd\.run writes a report during the attempt in the shape of #503's red attempt 1, holding a red verdict for ((?:"[^"]*"(?:, | and )?)+)$/, function (list: string) {
  mine(this).real = { writes: true, red: names(list).map((name) => ({ name, tags: [TAG] })), shape: "503" };
});

// ---- Given: how the agent ends ----

Given("Red's agent ends each attempt with {string}, which asks nothing", function (message: string) {
  assert.ok(!message.includes("?"), "the message asks something");
  mine(this).lastMessage = message;
});

Given("Red's agent ends each attempt with {string}", function (message: string) {
  mine(this).lastMessage = message;
});

Given("Red's agent ends the attempt the way #503's red attempt 1 ended:", function (message: string) {
  mine(this).lastMessage = message;
});

// ---- When ----

When("Red's gate runs", long, async function () {
  await runRed(this);
});

When("Red's gate runs on them", long, async function () {
  await runRed(this);
});

// ---- Then: the verdict ----

Then("the Red attempt does not pass", function () {
  const last = redReports(this).at(-1)!;
  assert.notEqual(last.status, "passed", `red attempt ${last.attempt} passed`);
});

Then("Red does not pass", function () {
  const passed = redReports(this).filter((r) => r.status === "passed");
  assert.deepEqual(passed.map((r) => r.attempt), [], "a Red attempt passed");
});

Then("Red is not recorded as passed", function () {
  const passed = redReports(this).filter((r) => r.status === "passed");
  assert.deepEqual(passed.map((r) => r.attempt), [], "a Red attempt was recorded as passed");
});

Then(/^Red's finding names ((?:"[^"]*"(?:, | and )?)+) as not run$/, function (list: string) {
  const fs = redFindings(this);
  for (const name of names(list)) assert.ok(namesNotRun(fs, name).length > 0, `no finding names "${name}" as not run: ${JSON.stringify(fs)}`);
});

Then("Red's finding names neither {string} nor {string} as not run", function (a: string, b: string) {
  const fs = redFindings(this);
  for (const name of [a, b]) assert.deepEqual(namesNotRun(fs, name), [], `a finding names "${name}" as not run`);
});

Then("no expected scenario is reported as red", function () {
  const m = mine(this);
  for (const r of redReports(this)) {
    const e = r.redEvidence as RedEvidence | undefined;
    const red = (e?.scenarios ?? []).filter((s) => m.expected.includes(s.name) && s.verdict === "red").map((s) => s.name);
    assert.deepEqual(red, [], `red attempt ${r.attempt} reports these as red`);
  }
});

Then("Red's findings don't say any scenario crashed", function () {
  const crashed = redFindings(this).filter((f) => /crash/i.test(f));
  assert.deepEqual(crashed, [], "a finding says a scenario crashed");
});

// ---- Then: the red evidence ----

Then(/^the attempt's red evidence gives the verdict of ((?:"[^"]*"(?:, | and of | and )?)+) as (red|not run)$/, function (list: string, want: string) {
  const e = evidence(redReports(this).at(-1)!);
  for (const name of names(list)) assert.equal(verdictIn(e, name), want, `the verdict of "${name}"`);
});

/** The red evidence the passed Red attempt kept. */
function kept(world: object): RedEvidence {
  const passed = redReports(world).filter((r) => r.status === "passed").at(-1);
  assert.ok(passed, "no Red attempt passed");
  return evidence(passed);
}

Then("Red's kept red evidence names the report {string}", function (path: string) {
  assert.equal(kept(this).report, path);
});

Then(/^Red's kept red evidence gives the verdict of ((?:"[^"]*"(?:, | and )?)+) as (red|not run)$/, function (list: string, want: string) {
  const e = kept(this);
  for (const name of names(list)) assert.equal(verdictIn(e, name), want, `the verdict of "${name}"`);
});

// ---- Then: where the item goes ----

Then("the item moves to Needs input", function () {
  assert.equal(endState(cell(this)), "NeedsInput");
});

Then("the item does not move to Needs input", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  const blocked = c.calls.filter((x) => x.route === "/transition" && x.body.event === "blocked");
  assert.deepEqual(blocked.map((x) => x.body.question?.body), [], "the item was blocked");
});

Then("the item's question holds {string}", function (text: string) {
  const body = question(this);
  assert.ok(body.includes(text), `the question doesn't hold "${text}": ${body}`);
});

Then("the run doesn't go on to Green", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  const green = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
  assert.equal(green.length, 0, "Green started");
});
