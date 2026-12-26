// Step definitions for features/pbi-1210-elapsed-time-checks-check-what-code-did.feature.
//
// @ac-1 reads each file of the scenario's table as #783's guard reads it (src/bdd/elapsed-guard.ts): a feature file's
// steps through featureChecks, a step definition's or a unit test's code through clockChecks. "It finds no comparison"
// is every file holding no check. "The guard's allowlist names none of them" reads the allowlist with readAllowlist.
//
// @ac-2 and @ac-3 run other items' scenarios in a nested run, through the shared helper (src/bdd/nested-run.ts, #681),
// or a unit-test file in `node --test`, each with a stand-in that breaks one part of the factory:
// - A stand-in is a file of the repo and edits to its source, each a text and what replaces it. The run starts with
//   NODE_OPTIONS importing features/fixtures/pbi-1210/stand-in-hook.ts and PBI1210_STAND_IN holding the stand-in, so
//   every Node process of the run loads that file with the edits made and the rest of the code as it is.
// - STAND_INS names each stand-in the feature describes by its text, gathered from features/fixtures/pbi-1210/groups. The
//   Given that describes a stand-in fails, naming it, when STAND_INS holds none by its text.
// - "The #<item> scenarios that check <behaviour>" are the scenarios of the item's feature file, not tagged @local,
//   with a step that CHECKS says checks that behaviour, read from the feature file as it is when the step runs. A
//   scenario "failed, on the step that checks <behaviour>" when its first step that didn't pass failed, and is such a
//   step, and no hook of its failed.
// - "A test that checks <behaviour>" is a test whose name TESTS says checks it. The tests' results are read from the
//   TAP report `node --test` prints.
// - @ac-2's stand-ins hold an outcome back through globalThis.__pbi1210Hold, which the hook defines: it lets the outcome
//   happen 20 real seconds on and logs each hold's start and end to the file PBI1210_HELD_LOG names, a temp file each
//   run gets. "The stand-in held it back for 20 real seconds" in a scenario is a hold of 20 seconds or more that began
//   and ended while that scenario ran.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clockChecks, featureChecks, readAllowlist } from "../../src/bdd/elapsed-guard.ts";
import { nestedRun } from "../../src/bdd/nested-run.ts";
import { group as bdd } from "../fixtures/pbi-1210/groups/bdd.ts";
import { group as cell } from "../fixtures/pbi-1210/groups/cell.ts";
import { group as clock } from "../fixtures/pbi-1210/groups/clock.ts";
import { group as github } from "../fixtures/pbi-1210/groups/github.ts";
import { group as live } from "../fixtures/pbi-1210/groups/live.ts";
import type { StandIn } from "../fixtures/pbi-1210/groups/types.ts";

const repo = process.cwd();
const HOOK = join(repo, "features/fixtures/pbi-1210/stand-in-hook.ts");
const NESTED_LIMIT_MS = 20 * 60_000;
/** Room for the wait for a nested-run slot as well. */
const nested = { timeout: NESTED_LIMIT_MS + 30 * 60_000 };
const UNIT_LIMIT_MS = 10 * 60_000;
/** How long an @ac-2 stand-in holds its outcome back, in real time. */
const HELD_MS = 20_000;

/** A hold an @ac-2 stand-in made, from when it began to when it let the outcome go, in epoch milliseconds. */
type Hold = { from: number; to: number; pid: number };
const unit = { timeout: UNIT_LIMIT_MS + 60_000 };

// ---- the stand-ins ----

const groups = [cell, live, github, clock, bdd];
/** The stand-ins the feature describes, by their text, as built so far: each group's in features/fixtures/pbi-1210/groups. */
const STAND_INS: Record<string, StandIn> = Object.assign({}, ...groups.map((g) => g.standIns));

/** What a stand-in's run is given: the hook and the stand-in, on top of `env`. */
function standInEnv(s: StandIn, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of Object.keys(out)) if (/^(CUCUMBER_|PBI\d+_|BDD_WORKERS$)/.test(k)) delete out[k];
  out.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${HOOK}`].filter(Boolean).join(" ");
  const absolute = (x: StandIn): StandIn => ({ file: join(repo, x.file), edits: x.edits, ...(x.more ? { more: x.more.map(absolute) } : {}) });
  out.PBI1210_STAND_IN = JSON.stringify(absolute(s));
  return out;
}

// ---- which scenarios and tests check a behaviour ----

/** The feature file of each item whose scenarios a nested run runs. */
const FEATURES: Record<string, string> = {
  "280": "features/pbi-280-live-floor-events-heartbeat-outbox.feature",
  "290": "features/pbi-290-bff-webhooks-and-events.feature",
  "334": "features/pbi-334-github-body-stall-is-github-failing.feature",
  "396": "features/pbi-396-worker-fake-clock.feature",
  "503": "features/pbi-503-cell-exits-when-claim-ends.feature",
  "634": "features/pbi-634-push-failure-ends-claim.feature",
  "944": "features/pbi-944-fake-clock-moves-cost-per-timer.feature",
  "993": "features/pbi-993-liveness-checks-wait-for-a-killed-process.feature",
  "1073": "features/pbi-1073-merge-check-names-ambiguous-steps.feature",
};

/** The steps, by item and behaviour, that check that behaviour: as the feature files have them, and as #1210 rewords them. */
const CHECKS: Record<string, RegExp> = Object.assign({}, ...groups.map((g) => g.checks));

/** The tests, by file and behaviour, that check that behaviour, by their names. */
const TESTS: Record<string, RegExp> = Object.assign({}, ...groups.map((g) => g.tests));

const STEP = /^\s*(?:Given|When|Then|And|But|\*)\s+(.*?)\s*$/;
const SCENARIO = /^\s*(?:Scenario|Scenario Outline|Scenario Template|Example):/;

/** The `file:line` of each scenario of `feature` with a step `check` matches, leaving out those tagged @local. */
function scenariosChecking(feature: string, check: RegExp): string[] {
  const lines = readFileSync(join(repo, feature), "utf8").split("\n");
  const out: string[] = [];
  let tags: string[] = [];
  let current: { line: number; local: boolean } | null = null;
  lines.forEach((l, i) => {
    if (/^\s*@/.test(l)) {
      tags.push(...l.trim().split(/\s+/));
      return;
    }
    if (SCENARIO.test(l)) {
      current = { line: i + 1, local: tags.includes("@local") };
      tags = [];
      return;
    }
    if (/^\s*(?:Rule|Background|Feature):/.test(l)) {
      current = null;
      tags = [];
      return;
    }
    if (/^\s*(?:Examples|Scenarios):/.test(l)) {
      tags = [];
      return;
    }
    const m = STEP.exec(l);
    const c = current as { line: number; local: boolean } | null;
    if (m && c && !c.local && check.test(m[1]!)) {
      const at = `${feature}:${c.line}`;
      if (!out.includes(at)) out.push(at);
    }
  });
  return out;
}

// ---- the nested run's report ----

type Step = { text: string; status: string; message?: string };
/** A scenario's result, with when its attempt started and finished, in epoch milliseconds. */
type Scenario = { name: string; steps: Step[]; hooksFailed: string[]; passed: boolean; startedAt: number; finishedAt: number };

/** A Cucumber Messages timestamp in epoch milliseconds. */
const ms = (t: { seconds: number; nanos: number } | undefined) => (t ? t.seconds * 1000 + Math.floor(t.nanos / 1e6) : NaN);

/** Each scenario the report names, with each of its steps' statuses, a retried attempt in place of the one before. */
function scenariosOf(report: string): Scenario[] {
  const pickles = new Map<string, { name: string; steps: Map<string, string> }>();
  const cases = new Map<string, { pickleId: string; steps: [string, string | null][] }>();
  const started = new Map<string, string>();
  const times = new Map<string, { startedAt: number; finishedAt: number }>();
  const results = new Map<string, Map<string, { status: string; message?: string }>>();
  for (const line of report.split("\n")) {
    if (!line.trim()) continue;
    let m: Record<string, any>;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.pickle) pickles.set(m.pickle.id, { name: m.pickle.name, steps: new Map(m.pickle.steps.map((s: { id: string; text: string }) => [s.id, s.text])) });
    if (m.testCase) cases.set(m.testCase.id, { pickleId: m.testCase.pickleId, steps: m.testCase.testSteps.map((s: { id: string; pickleStepId?: string }) => [s.id, s.pickleStepId ?? null]) });
    if (m.testCaseStarted) {
      started.set(m.testCaseStarted.id, m.testCaseStarted.testCaseId);
      times.set(m.testCaseStarted.id, { startedAt: ms(m.testCaseStarted.timestamp), finishedAt: NaN });
      results.set(m.testCaseStarted.id, new Map());
    }
    if (m.testCaseFinished) {
      const t = times.get(m.testCaseFinished.testCaseStartedId);
      if (t) t.finishedAt = ms(m.testCaseFinished.timestamp);
    }
    if (m.testStepFinished) {
      const r = m.testStepFinished;
      results.get(r.testCaseStartedId)?.set(r.testStepId, { status: r.testStepResult.status, message: r.testStepResult.message });
    }
  }
  const byCase = new Map<string, Scenario>();
  for (const [startedId, caseId] of started) {
    const tc = cases.get(caseId);
    const pickle = tc && pickles.get(tc.pickleId);
    if (!tc || !pickle) continue;
    const res = results.get(startedId)!;
    const steps: Step[] = [];
    const hooksFailed: string[] = [];
    for (const [stepId, pickleStepId] of tc.steps) {
      const r = res.get(stepId);
      if (pickleStepId === null) {
        if (r && r.status !== "PASSED" && r.status !== "SKIPPED") hooksFailed.push(r.message ?? r.status);
        continue;
      }
      steps.push({ text: pickle.steps.get(pickleStepId) ?? "", status: r?.status ?? "UNKNOWN", message: r?.message });
    }
    byCase.set(caseId, { name: pickle.name, steps, hooksFailed, passed: hooksFailed.length === 0 && steps.every((s) => s.status === "PASSED"), ...times.get(startedId)! });
  }
  return [...byCase.values()];
}

// ---- the scenario's state ----

type Ctx = {
  /** @ac-1: each file read, with the lines of the checks the guard found in it. */
  read?: { file: string; checks: number[] }[];
  /** The stand-in the scenario describes, and the stand-in built for it, if any. */
  standIn?: { text: string; built: StandIn };
  /** The nested run: the scenarios it was asked to run and the step that checks their behaviour. */
  nested?: { selected: string[]; check?: RegExp; behaviour: string; scenarios: Scenario[]; out: string; why?: string; holds: Hold[] };
  /** The unit-test run: each test's name and whether it passed. */
  unit?: { file: string; behaviour: string; tests: { name: string; ok: boolean }[]; out: string; why?: string };
};

function ctx(world: object): Ctx {
  const w = world as { pbi1210?: Ctx };
  w.pbi1210 ??= {};
  return w.pbi1210;
}

const re = (s: string) => new RegExp(`^${s}$`);

// ---- @ac-1 ----

When("the guard reads each of these files:", function (table: { hashes(): { file: string }[] }) {
  ctx(this).read = table.hashes().map(({ file }) => {
    const path = join(repo, file);
    assert.ok(existsSync(path), `there's no ${file}`);
    const text = readFileSync(path, "utf8");
    return { file, checks: file.endsWith(".feature") ? featureChecks(text) : clockChecks(text) };
  });
});

Then("it finds no comparison of real elapsed time with an upper limit in any of them", function () {
  const read = ctx(this).read;
  assert.ok(read, "the guard read no file");
  const found = read.filter((r) => r.checks.length > 0);
  assert.equal(found.length, 0, `the guard finds comparisons of real elapsed time with an upper limit in:\n${found.map((r) => `  ${r.file} at line${r.checks.length > 1 ? "s" : ""} ${r.checks.join(", ")}`).join("\n")}`);
});

Then("the guard's allowlist names none of them", function () {
  const read = ctx(this).read;
  assert.ok(read, "the guard read no file");
  const allowlist = readAllowlist(repo) ?? new Map();
  const named = read.filter((r) => allowlist.has(r.file)).map((r) => r.file);
  assert.deepEqual(named, [], `the guard's allowlist names ${named.join(", ")}`);
});

// ---- the stand-ins ----

/** Notes the stand-in the scenario describes, with the one built for it, and fails when none is built by that text. */
function describeStandIn(world: object, text: string): void {
  const built = STAND_INS[text];
  assert.ok(built, `no stand-in is built in which ${text}`);
  ctx(world).standIn = { text, built };
}

Given(re(`a stand-in in which (.+)`), function (broken: string) {
  describeStandIn(this, broken);
});

Given("a stand-in for the worker that ends an item's claim 20 real seconds after the cell reports a failed attempt", function () {
  describeStandIn(this, "the worker ends an item's claim 20 real seconds after the cell reports a failed attempt");
});

Given("a stand-in for the BFF that closes the API's stream 20 real seconds after the browser closes its own", function () {
  describeStandIn(this, "the BFF closes the API's stream 20 real seconds after the browser closes its own");
});

Given("a stand-in for the BFF that answers the SPA's request for a new event stream 20 real seconds after it is made", function () {
  describeStandIn(this, "the BFF answers the SPA's request for a new event stream 20 real seconds after it is made");
});

// ---- the nested runs ----

/** Runs the scenarios of #`item` with a step that checks `behaviour` in a nested run, with the scenario's stand-in. */
async function runChecking(world: object, item: string, behaviour: string): Promise<void> {
  const c = ctx(world);
  const s = c.standIn;
  assert.ok(s, "the scenario describes no stand-in");
  const check = CHECKS[`${item}|${behaviour}`];
  const feature = FEATURES[item];
  const none = (why: string) => {
    c.nested = { selected: [], check, behaviour, scenarios: [], out: "", why, holds: [] };
  };
  if (!check || !feature) return none(`no step of #${item}'s is known to check ${behaviour}, so nothing ran`);
  const selected = scenariosChecking(feature, check);
  if (selected.length === 0) return none(`no scenario of ${feature} has a step that checks ${behaviour}`);
  const dir = mkdtempSync(join(tmpdir(), "pbi-1210-"));
  try {
    const log = join(dir, "held.ndjson");
    const env = standInEnv(s.built, process.env);
    env.PBI1210_HELD_LOG = log;
    const run = await nestedRun({ cwd: repo, paths: selected, args: ["--tags", "not @local"], env, timeoutMs: NESTED_LIMIT_MS });
    const holds = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Hold) : [];
    c.nested = { selected, check, behaviour, scenarios: scenariosOf(run.report), out: run.out, why: run.stopped ? "the nested run was stopped at its time limit" : undefined, holds };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

When(re(`a nested run runs the #(\\d+) scenarios that check (.+)`), nested, async function (item: string, behaviour: string) {
  await runChecking(this, item, behaviour);
});

When("a nested run runs every #634 scenario that waits for the item's claim to end after the failed report", nested, async function () {
  await runChecking(this, "634", "that the item's claim ends after the failed report");
});

When("a nested run runs every #290 scenario that waits for the API's stream to the BFF to close", nested, async function () {
  await runChecking(this, "290", "that the API's stream to the BFF closes");
});

When("a nested run runs every #280 scenario that waits for the SPA to open the event stream again", nested, async function () {
  await runChecking(this, "280", "that the SPA opens the event stream again");
});

const tail = (s: string) => s.split("\n").slice(-40).join("\n");

function ran(world: object): NonNullable<Ctx["nested"]> {
  const n = ctx(world).nested;
  assert.ok(n, "no nested run ran");
  return n;
}

Then("the nested run ran at least one such scenario", function () {
  const n = ran(this);
  assert.ok(n.scenarios.length > 0, `the nested run ran no such scenario${n.why ? `: ${n.why}` : ""}${n.out ? `\n${tail(n.out)}` : ""}`);
  if (n.check) {
    const without = n.scenarios.filter((s) => !s.steps.some((st) => n.check!.test(st.text)));
    assert.deepEqual(without.map((s) => s.name), [], `the nested run ran scenarios with no step that checks ${n.behaviour}`);
  }
});

const shownSteps = (s: Scenario) => s.steps.map((st) => `    ${st.status} ${st.text}${st.message ? `\n      ${st.message.split("\n")[0]}` : ""}`).join("\n");

Then("each of them passed", function () {
  const n = ran(this);
  assert.ok(n.scenarios.length > 0, `the nested run ran no scenario${n.why ? `: ${n.why}` : ""}`);
  const failed = n.scenarios.filter((s) => !s.passed);
  assert.equal(failed.length, 0, `these scenarios failed:\n${failed.map((s) => `  ${s.name}\n${s.hooksFailed.map((h) => `    hook: ${h.split("\n")[0]}\n`).join("")}${shownSteps(s)}`).join("\n")}`);
});

Then(re(`each of them failed, on the step that checks (.+)`), function (behaviour: string) {
  const n = ran(this);
  assert.equal(behaviour, n.behaviour);
  assert.ok(n.scenarios.length > 0, `the nested run ran no scenario${n.why ? `: ${n.why}` : ""}`);
  assert.ok(n.check, `no step is known to check ${behaviour}`);
  const wrong = n.scenarios.filter((s) => {
    const first = s.steps.find((st) => st.status !== "PASSED");
    return s.hooksFailed.length > 0 || !first || first.status !== "FAILED" || !n.check!.test(first.text);
  });
  assert.equal(wrong.length, 0, `these scenarios didn't fail on the step that checks ${behaviour}:\n${wrong.map((s) => `  ${s.name}\n${s.hooksFailed.map((h) => `    hook: ${h.split("\n")[0]}\n`).join("")}${shownSteps(s)}`).join("\n")}`);
});

// The stand-in logs each hold it made (features/fixtures/pbi-1210/stand-in-hook.ts). A scenario was held back when a
// hold of at least HELD_MS began and ended while the scenario ran, so it passed only after waiting the hold out.
Then(re(`in each of them the stand-in held (?:the claim's end|the stream's close|the new stream) back for 20 real seconds`), function () {
  const n = ran(this);
  assert.ok(n.scenarios.length > 0, `the nested run ran no scenario${n.why ? `: ${n.why}` : ""}`);
  const unheld = n.scenarios.filter((s) => !n.holds.some((h) => h.from >= s.startedAt && h.to <= s.finishedAt && h.to - h.from >= HELD_MS));
  assert.deepEqual(unheld.map((s) => s.name), [],
    `the stand-in held nothing back for ${HELD_MS / 1000} real seconds in these scenarios; its holds: ${JSON.stringify(n.holds)}`);
});

// ---- the unit-test runs ----

/** Each test `node --test` reported in its TAP output, by name, and whether it passed. */
function tapTests(out: string): { name: string; ok: boolean }[] {
  const tests: { name: string; ok: boolean }[] = [];
  for (const l of out.split("\n")) {
    const m = /^\s*(not ok|ok) \d+ - (.*?)(?:\s+#\s*(?:SKIP|TODO)\b.*)?$/.exec(l);
    if (m) tests.push({ name: m[2]!, ok: m[1] === "ok" });
  }
  return tests;
}

function runTests(file: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", file], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: string[] = [];
    for (const s of [child.stdout, child.stderr]) s.on("data", (b: Buffer) => out.push(b.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), UNIT_LIMIT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out.join(""));
    });
  });
}

When(re(`the unit tests in "([^"]+)" run against it`), unit, async function (file: string) {
  const c = ctx(this);
  const s = c.standIn;
  assert.ok(s, "the scenario describes no stand-in");
  assert.ok(existsSync(join(repo, file)), `there's no ${file}`);
  const out = await runTests(file, standInEnv(s.built, process.env));
  c.unit = { file, behaviour: "", tests: tapTests(out), out };
});

Then("at least one of them fails", function () {
  const u = ctx(this).unit;
  assert.ok(u, "no unit test ran");
  assert.ok(u.tests.some((t) => !t.ok), `no test in ${u.file} failed${u.why ? `: ${u.why}` : ""}${u.out ? `\n${tail(u.out)}` : ""}`);
});

Then(re(`a test that fails is one that checks (.+)`), function (behaviour: string) {
  const u = ctx(this).unit;
  assert.ok(u, "no unit test ran");
  const checks = TESTS[`${u.file}|${behaviour}`];
  assert.ok(checks, `no test in ${u.file} is known to check ${behaviour}`);
  const failed = u.tests.filter((t) => !t.ok).map((t) => t.name);
  assert.ok(failed.some((n) => checks.test(n)), `no test that checks ${behaviour} failed; the tests that failed: ${JSON.stringify(failed)}`);
});
