// Step definitions for features/pbi-783-concurrent-ci-reads-counted-not-timed.feature.
//
// @ac-1 and @ac-5 run #728's control plane, fake board, local factory and Floor, with #728's items and CI
// (features/steps/pbi-728.steps.ts), and PBI 89's fake repo host wrapped in place by #728's steps:
// - "The repo host holds every read of CI open until it is released" sets #728's `gate`. From then on each read of CI,
//   `checksOnSha` or `ciChecksOnSha`, waits in the gate until a step releases it, with no delay and no timer. The gate
//   counts the most reads of each kind it held at once since it last released any.
// - "Starts opening the Floor" opens it as PBI 215's "opens the Floor" does, without waiting for the answer. "The
//   Floor's data arrives" waits for that answer and hands it to PBI 430's rows.
// - A step that counts the reads in flight waits until the work settles: the gate holds a read, or the Floor has
//   answered, or #728's "starts working out" has its answer, the API's pool has no query running or waiting, and nothing new reached the host for SETTLE_TURNS turns
//   of the event loop. The turns are setImmediate's, which wait on no timer. Then it compares the count to the
//   scenario's. Its failure says "the repo host held at most <k> read(s) of CI at once, not <n>".
//
// @ac-2, @ac-3 and @ac-4 run #728's feature, `features/pbi-728-floor-reads-ci-at-once.feature`, in a nested run:
// cucumber-js started through the shared helper (src/bdd/nested-run.ts, #681), with the suite's support code and only
// the step files #728's scenarios need, writing its messages to a report.
// - "The Floor reads CI for one item at a time" sets PBI783_SERIAL in the nested run, so #728's fake repo host takes
//   the reads of CI one at a time, each after the one before was answered. "Every item at the same time" doesn't.
// - "#728's scenario of the Floor loading with ten items waiting on CI" is the one scenario of that feature whose name
//   says the Floor loads with ten items waiting on CI.
// - A step "counts the reads of CI in flight" when its text says the repo host holds a number of reads of CI at once.
// - With the timers recorded, features/support/pbi-783-timers.ts records each timer or sleep a step definition sets
//   while a step runs. With the reads recorded, #728's fake repo host records each read of CI it answers.
// - "Checked how long something took" and "bounds how long something takes" are steps that say something happens in
//   under, or in less than, a time. The step definitions "compare a difference of two clock readings to a limit" when a
//   line compares `Date.now()` or `performance.now()` less an earlier reading to a number, inline or through a name the
//   difference was kept in. These are read here, apart from the guard, so the guard is not checked against itself.
//
// @ac-6, @ac-7 and @ac-8 run the guard, `elapsedGuard` from src/bdd/elapsed-guard.ts, over a scratch repo written to a
// temp directory, or over this repo. Its allowlist is the JSON file ALLOWLIST_FILE names, from a file's path to the
// number of elapsed-time checks it may hold and the reason, here always "a practice entry". "It names <file> at line <n>" is a finding for that file and line. "It says
// the file holds 3 ... where its allowlist lets it hold 2" is a finding for the file whose message says both numbers,
// 3 before 2. "It suggests fake timers or a count of the work in flight" is every finding saying both.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ALLOWLIST_FILE, elapsedGuard, readAllowlist, type AllowEntry, type GuardResult } from "../../src/bdd/elapsed-guard.ts";
import { nestedRun as startNestedRun } from "../../src/bdd/nested-run.ts";
import { ctx as p175, get } from "./pbi-175.steps.ts";
import { rowFor } from "./pbi-430.steps.ts";
import { floorApi } from "./pbi-515-db.steps.ts";
import { ctx as p728, group, host, list, ownSha, range, releaseAll, setChecks, thoseCommits, type Gate } from "./pbi-728.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const repo = process.cwd();
const SHOP = "acme/shop";
const FEATURE_728 = "features/pbi-728-floor-reads-ci-at-once.feature";
const STEPS_728 = "features/steps/pbi-728.steps.ts";
const TEN_ITEMS = /Floor.*\bten items waiting on CI\b/i;
const COUNTS_READS = /^the repo host holds (\d+) reads? of CI at once\b/;
const WAITING_ON_CI = /waiting on CI/i;
const SETTLE_TURNS = 200;
const NESTED_LIMIT_MS = 15 * 60_000;
// Room for the wait for a nested-run slot as well.
const nested = { timeout: NESTED_LIMIT_MS + 30 * 60_000 };
const re = (s: string) => new RegExp(`^${s}$`);

// ---- what counts as a check of elapsed time, read apart from the guard ----

/** A step that says something happens within a time. */
const BOUNDS_TIME = /\bin (?:under|less than|at most|no more than) [0-9][0-9._]* ?(?:ms|milliseconds?|s|secs?|seconds?|minutes?)\b/i;
/** A step that says how long the repo host takes to answer. */
const HOST_TAKES = /\brepo host takes [0-9][0-9._]* ?(?:ms|milliseconds?|s|seconds?) to answer\b/i;

/** The lines of a step definition file that compare a difference of two clock readings to a limit, by line number. */
function clockComparisons(source: string): number[] {
  const lines = source.split("\n");
  const readings = new Set<string>();
  for (const l of lines) {
    const m = /([A-Za-z_$][\w$]*)\s*=\s*(?:performance|Date)\.now\(\)\s*;/.exec(l);
    if (m) readings.add(m[1]);
  }
  const diff = (l: string) => {
    const m = /(?:performance|Date)\.now\(\)\s*-\s*(?:[\w$]+\.)*([A-Za-z_$][\w$]*)/.exec(l);
    return m ? readings.has(m[1]) || /^(?:from|start|started|t0|begin|before)$/.test(m[1]) : false;
  };
  const kept = new Set<string>();
  for (const l of lines) {
    const m = /([A-Za-z_$][\w$]*)\s*=\s*(?:performance|Date)\.now\(\)\s*-/.exec(l);
    if (m && diff(l)) kept.add(m[1]);
  }
  const compares = (l: string) => /[^=!<>]\s*(?:<=?|>=?)\s*[^=>]/.test(l.replace(/=>/g, "  "));
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (!compares(l)) return;
    if (diff(l) || [...kept].some((k) => new RegExp(`\\b${k}\\b\\s*(?:<=?|>=?)|(?:<=?|>=?)\\s*\\b${k}\\b`).test(l))) out.push(i + 1);
  });
  return out;
}

// ---- the gate on the repo host ----

type Ctx = {
  floor?: Promise<void>;
  floorDone: boolean;
  floorError?: unknown;
  nested?: Nested;
  scratch?: string;
  guard?: GuardResult;
  allowlist?: Map<string, AllowEntry> | null;
  read?: string;
  readFile?: string;
  cleanup: string[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi783?: Ctx };
  w.pbi783 ??= { floorDone: false, cleanup: [] };
  return w.pbi783;
}

After(function () {
  const c = (this as { pbi783?: Ctx }).pbi783;
  if (!c) return;
  // A Floor still waiting on a held read is let go, so the scenario's After can close the API.
  const g = p728(this).gate;
  if (g) for (const h of g.held.splice(0)) h.release();
  for (const p of c.cleanup) rmSync(p, { recursive: true, force: true });
});

function gate(world: object): Gate {
  const g = p728(world).gate;
  assert.ok(g, "the repo host doesn't hold the reads of CI open");
  return g;
}

const READ_NAMES: Record<string, string> = { checksOnSha: "of CI", ciChecksOnSha: "of the checks" };
const heldOf = (g: Gate, method: string) => g.held.filter((h) => h.method === method);

/** Waits, on setImmediate's turns and no timer, until the Floor's work settles: see the header. */
async function settle(world: object, method?: string): Promise<void> {
  const g = gate(world);
  const c = ctx(world);
  const p = need().pool;
  const m = p728(world);
  let stable = 0;
  let last = -1;
  while (stable < SETTLE_TURNS) {
    await new Promise<void>((r) => setImmediate(r));
    const asked = m.calls.length;
    const busy = p.totalCount - p.idleCount > 0 || p.waitingCount > 0;
    const ready = c.floorDone || m.work?.done || (method ? heldOf(g, method).length > 0 : g.held.length > 0);
    stable = !busy && ready && asked === last ? stable + 1 : 0;
    last = asked;
  }
}

Given(re(`the repo host holds every read of CI open until it is released`), function () {
  host(this);
  const m = p728(this);
  m.gate ??= { held: [], peak: new Map(), released: new Map(), fails: new Set() };
});

Given(re(`the repo host fails the read of CI on item (\\d+)'s commit when it is released`), function (n: string) {
  const x = p728(this).items.get(String(n));
  assert.ok(x, `no item ${n} waits on CI`);
  gate(this).fails.add(`checksOnSha ${x.repo}@${x.sha}`);
});

Given(re(`1 item waits on CI, on its own commit`), long, async function () {
  await group(this, ["701"], ownSha);
});

Given(re(`the check "([^"]+)" is still running on that commit`), function (check: string) {
  for (const x of thoseCommits(this)) setChecks(this, x.repo, x.sha, [{ name: check, conclusion: "pending" }]);
});

// #759's scenarios share this step, listing the check as passed beside the checks already on the commit, such as `ci`
// still running after `lint` passed.
Given(re(`the check "([^"]+)" passed on "([^"]+)"`), function (check: string, sha: string) {
  const h = host(this);
  const others = (h.ciChecks.get(`${SHOP}@${sha}`) ?? []).filter((x) => x.name !== check).map((x) => ({ name: x.name, conclusion: x.conclusion }));
  setChecks(this, SHOP, sha, [...others, { name: check, conclusion: "success" }]);
  // Read from the fake's own list: #783's gate holds each ciChecksOnSha read until a later step releases it.
  const listed = (h.ciChecks.get(`${SHOP}@${sha}`) ?? []).find((x) => x.name === check);
  assert.equal(listed?.conclusion, "success", `the repo host doesn't list "${check}" as passed on "${sha}"`);
});

When(re(`"([^"]+)" starts opening the Floor`), long, async function (login: string) {
  host(this);
  await floorApi(this);
  const c = ctx(this);
  c.floor = get(this, "/", login).then(
    () => {
      c.floorDone = true;
    },
    (e: unknown) => {
      c.floorDone = true;
      c.floorError = e;
    },
  );
});

When(re(`the repo host releases every read it holds`), long, async function () {
  await settle(this);
  releaseAll(gate(this));
});

When(re(`the repo host releases every read it holds, until it holds none`), long, async function () {
  const g = gate(this);
  for (;;) {
    await settle(this);
    if (g.held.length === 0) break;
    releaseAll(g);
  }
});

When(re(`the repo host releases the reads it holds in the reverse of the order they were asked`), long, async function () {
  const g = gate(this);
  await settle(this, "checksOnSha");
  const all = g.held.splice(0);
  g.peak.clear();
  for (const h of all.reverse()) {
    g.released.set(h.method, (g.released.get(h.method) ?? 0) + 1);
    h.release();
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
  }
  for (;;) {
    await settle(this);
    if (g.held.length === 0) break;
    releaseAll(g);
  }
});

function holds(world: object, method: string, n: number, any: string): void {
  const g = gate(world);
  const k = g.peak.get(method) ?? 0;
  const what = READ_NAMES[method];
  assert.equal(g.released.get(method) ?? 0, 0, `the repo host has released reads ${what} already`);
  assert.equal(k, n, `the repo host held at most ${k} read${k === 1 ? "" : "s"} ${what} at once, not ${n}${any}`);
}

Then(re(`the repo host holds (\\d+) reads? of CI at once, before it has released any`), long, async function (n: string) {
  await settle(this, "checksOnSha");
  holds(this, "checksOnSha", Number(n), "");
});

Then(re(`the repo host holds (\\d+) reads? of the checks at once, before it has released any of them`), long, async function (n: string) {
  await settle(this, "ciChecksOnSha");
  holds(this, "ciChecksOnSha", Number(n), "");
});

Then(re(`the repo host holds (\\d+) reads? of CI on "([^"]+)"`), function (n: string, sha: string) {
  const got = heldOf(gate(this), "checksOnSha").filter((h) => h.repo === SHOP && h.sha === sha).length;
  assert.equal(got, Number(n), `the repo host holds ${got} reads of CI on "${sha}"`);
});

Then(re(`the Floor's data arrives`), long, async function () {
  const c = ctx(this);
  assert.ok(c.floor, "nobody started opening the Floor");
  await settle(this);
  const g = gate(this);
  assert.ok(c.floorDone, `the Floor's data hasn't arrived: the repo host still holds ${g.held.length} reads`);
  await c.floor;
  if (c.floorError) throw c.floorError;
  const f = p175(this);
  const p = p89(this);
  p.status = f.status;
  p.html = f.page;
  assert.equal(f.status, 200, `the Floor answered ${f.status}`);
});

Then(re(`the repo host was asked nothing about CI`), function () {
  const asked = p728(this).calls.filter((x) => READ_NAMES[x.method]);
  assert.deepEqual(asked.map((x) => `${x.method}(${x.repo}, ${x.sha})`), [], "the repo host was asked about CI");
});

function says(world: object, name: string, yes: boolean): void {
  const r = rowFor(world, "Production Line", name);
  if (yes) assert.match(r.text, WAITING_ON_CI, `item ${name}'s row in "Production Line" doesn't say it is waiting on CI: ${r.text}`);
  else assert.doesNotMatch(r.text, WAITING_ON_CI, `item ${name}'s row in "Production Line" says it is waiting on CI: ${r.text}`);
}

Then(re(`that item's row in "Production Line" says it is waiting on CI`), function () {
  const those = p728(this).those;
  assert.equal(those.length, 1, `${those.length} items were set up`);
  says(this, those[0], true);
});

Then(re(`each of items (\\d+) to (\\d+)'s rows in "Production Line" says it is waiting on CI`), function (a: string, b: string) {
  for (const n of range(Number(a), Number(b))) says(this, n, true);
});

Then(re(`each of items ([0-9, and]+)'s rows in "Production Line" says it is waiting on CI`), function (names: string) {
  for (const n of list(names)) says(this, n, true);
});

Then(re(`none of items ([0-9, and]+)'s rows in "Production Line" says it is waiting on CI`), function (names: string) {
  for (const n of list(names)) says(this, n, false);
});

Then(re(`each of the (\\d+) other items' rows in "Production Line" says it is waiting on CI`), function (n: string) {
  const g = gate(this);
  const failing = [...p728(this).items].filter(([, x]) => g.fails.has(`checksOnSha ${x.repo}@${x.sha}`)).map(([name]) => name);
  const rest = [...p728(this).items.keys()].filter((x) => !failing.includes(x));
  assert.equal(rest.length, Number(n), `${rest.length} other items were set up`);
  for (const name of rest) says(this, name, true);
});

// ---- nested runs of #728's feature ----

type Step = { text: string; status: string; message?: string };
type Scenario = { name: string; steps: Step[]; hooksFailed: string[]; verdict: "PASSED" | "FAILED" };
type Timer = { scenario: string; step: string; kind: string; ms: number; caller: string };
type Read = { method: string; repo: string | null; sha: string | null; released: boolean; timer: boolean; delayMs: number };
type Nested = { serial: boolean; status: number | null; out: string; scenarios: Scenario[]; timers: Timer[] | null; reads: Read[] | null };

/** Each scenario the report names, with each of its steps' statuses, from cucumber's messages. */
function scenariosOf(report: string): Scenario[] {
  const pickles = new Map<string, { name: string; steps: Map<string, string> }>();
  const cases = new Map<string, { pickleId: string; steps: Map<string, string | null> }>();
  const started = new Map<string, string>();
  const results = new Map<string, Map<string, { status: string; message?: string }>>();
  for (const line of report.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line) as Record<string, any>;
    if (m.pickle) pickles.set(m.pickle.id, { name: m.pickle.name, steps: new Map(m.pickle.steps.map((s: { id: string; text: string }) => [s.id, s.text])) });
    if (m.testCase) cases.set(m.testCase.id, { pickleId: m.testCase.pickleId, steps: new Map(m.testCase.testSteps.map((s: { id: string; pickleStepId?: string }) => [s.id, s.pickleStepId ?? null])) });
    if (m.testCaseStarted) {
      started.set(m.testCaseStarted.id, m.testCaseStarted.testCaseId);
      results.set(m.testCaseStarted.id, new Map());
    }
    if (m.testStepFinished) {
      const r = m.testStepFinished;
      results.get(r.testCaseStartedId)?.set(r.testStepId, { status: r.testStepResult.status, message: r.testStepResult.message });
    }
  }
  const out: Scenario[] = [];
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
    const passed = hooksFailed.length === 0 && steps.every((s) => s.status === "PASSED");
    // A retried attempt replaces the one before.
    const i = out.findIndex((s) => s.name === pickle.name);
    const s: Scenario = { name: pickle.name, steps, hooksFailed, verdict: passed ? "PASSED" : "FAILED" };
    if (i >= 0) out[i] = s;
    else out.push(s);
  }
  return out;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_|BDD_WORKERS$)/.test(k)) delete env[k];
  return env;
}

/** The names of #728's scenarios, as its feature file has them today. */
function scenarioNames728(): string[] {
  return readFileSync(join(repo, FEATURE_728), "utf8").split("\n")
    .map((l) => /^\s*Scenario(?: Outline)?:\s*(.+?)\s*$/.exec(l)?.[1])
    .filter((n): n is string => !!n);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function runNested(world: object, names: string[] | null, record: { timers?: boolean; reads?: boolean } = {}): Promise<Nested> {
  const c = ctx(world);
  const serial = (world as { pbi783serial?: boolean }).pbi783serial;
  assert.ok(serial !== undefined, "the scenario didn't say how the Floor reads CI");
  const dir = mkdtempSync(join(tmpdir(), "pbi783-nested-"));
  c.cleanup.push(dir);
  const timersFile = join(dir, "timers.ndjson");
  const readsFile = join(dir, "reads.ndjson");
  const env = cleanEnv();
  if (serial) env.PBI783_SERIAL = "1";
  if (record.timers) {
    env.PBI783_TIMERS = timersFile;
    writeFileSync(timersFile, "");
  }
  if (record.reads) {
    env.PBI783_READS = readsFile;
    writeFileSync(readsFile, "");
  }
  const run = await startNestedRun({
    cwd: repo,
    paths: [FEATURE_728],
    args: names ? ["--name", `^(?:${names.map(escapeRe).join("|")})$`] : [],
    env,
    timeoutMs: NESTED_LIMIT_MS,
  });
  const out = { status: run.status, out: run.out };
  const report = run.report;
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const n: Nested = {
    serial,
    ...out,
    scenarios: scenariosOf(report),
    timers: record.timers ? (lines(timersFile) as Timer[]) : null,
    reads: record.reads ? (lines(readsFile) as Read[]) : null,
  };
  assert.ok(n.scenarios.length > 0, `the nested run ran no scenario:\n${out.out.slice(-4_000)}`);
  c.nested = n;
  const w = world as { thatScenarioPasses?: () => void; thatScenarioFails?: () => void; everyOneOfThemPasses?: () => void };
  w.thatScenarioPasses = () => {
    const s = only(world);
    assert.equal(s.verdict, "PASSED", `"${s.name}" failed: ${failure(s)}`);
  };
  w.thatScenarioFails = () => {
    const s = only(world);
    assert.equal(s.verdict, "FAILED", `"${s.name}" passed`);
  };
  w.everyOneOfThemPasses = () => {
    const bad = nestedRun(world).scenarios.filter((s) => s.verdict !== "PASSED").map((s) => `${s.name}: ${failure(s)}`);
    assert.deepEqual(bad, [], "scenarios that didn't pass");
  };
  return n;
}

function nestedRun(world: object): Nested {
  const n = ctx(world).nested;
  assert.ok(n, "no nested run ran");
  return n;
}

function only(world: object): Scenario {
  const all = nestedRun(world).scenarios;
  assert.equal(all.length, 1, `the nested run ran ${all.length} scenarios`);
  return all[0];
}

const failedStep = (s: Scenario) => s.steps.find((x) => x.status !== "PASSED");
const failure = (s: Scenario) => {
  const f = failedStep(s);
  return s.hooksFailed.length ? `a hook failed: ${s.hooksFailed.join("; ")}` : f ? `${f.status} at "${f.text}": ${f.message ?? ""}` : "no step failed";
};
const counts = (s: Scenario) => s.steps.filter((x) => COUNTS_READS.test(x.text));

Given(re(`the Floor reads CI for one item at a time, waiting for each answer before it asks about the next`), function () {
  (this as { pbi783serial?: boolean }).pbi783serial = true;
});

Given(re(`the Floor reads CI for every item waiting on it at the same time`), function () {
  (this as { pbi783serial?: boolean }).pbi783serial = false;
});

When(re(`#728's scenario of the Floor loading with ten items waiting on CI runs in a nested run`), nested, async function () {
  const names = scenarioNames728().filter((n) => TEN_ITEMS.test(n));
  assert.equal(names.length, 1, `#728's feature has ${names.length} scenarios of the Floor loading with ten items waiting on CI: ${names.join("; ")}`);
  await runNested(this, names);
});

When(re(`every #728 scenario that counts the reads of CI in flight runs in a nested run`), nested, async function () {
  await runNested(this, null);
  const n = nestedRun(this);
  n.scenarios = n.scenarios.filter((s) => counts(s).length > 0);
});

When(re(`every scenario in the #728 feature runs in a nested run`), nested, async function () {
  await runNested(this, null);
});

When(re(`every scenario in the #728 feature runs in a nested run, with each real sleep and timer its steps start recorded`), nested, async function () {
  await runNested(this, null, { timers: true });
});

When(re(`every scenario in the #728 feature runs in a nested run, with each read of CI the repo host answers recorded`), nested, async function () {
  await runNested(this, null, { reads: true });
});

Then(re(`it fails on a step that counts the reads of CI in flight`), function () {
  const s = only(this);
  const f = failedStep(s);
  assert.ok(f && f.status === "FAILED", `"${s.name}" ${failure(s)}`);
  assert.match(f.text, COUNTS_READS, `"${s.name}" fails on "${f.text}", which doesn't count the reads of CI in flight`);
});

Then(re(`its failure says the repo host held at most (\\d+) reads? of CI at once, not (\\d+)`), function (k: string, n: string) {
  const f = failedStep(only(this));
  // Cucumber gives a `(\d+)` capture as a number.
  const want = `the repo host held at most ${k} read${String(k) === "1" ? "" : "s"} of CI at once, not ${n}`;
  assert.ok(f?.message?.includes(want), `the failure doesn't say "${want}": ${f?.message ?? "no step failed"}`);
});

Then(re(`it has a step that counts the reads of CI in flight`), function () {
  const s = only(this);
  assert.ok(counts(s).length > 0, `"${s.name}" has no step that counts the reads of CI in flight: ${s.steps.map((x) => x.text).join("; ")}`);
});

Then(re(`there are at least (\\d+) such scenarios, the Floor loading with ten items waiting on CI among them`), function (n: string) {
  const all = nestedRun(this).scenarios;
  assert.ok(all.length >= Number(n), `${all.length} #728 scenarios count the reads of CI in flight: ${all.map((s) => s.name).join("; ")}`);
  assert.ok(all.some((s) => TEN_ITEMS.test(s.name)), "the Floor loading with ten items waiting on CI isn't among them");
});

Then(re(`every one of them fails on a step that counts the reads of CI in flight`), function () {
  const all = nestedRun(this).scenarios;
  assert.ok(all.length > 0, "no #728 scenario counts the reads of CI in flight");
  const bad = all.filter((s) => {
    const f = failedStep(s);
    return !(s.hooksFailed.length === 0 && f?.status === "FAILED" && COUNTS_READS.test(f.text));
  });
  assert.deepEqual(bad.map((s) => `${s.name}: ${failure(s)}`), [], "scenarios that don't fail on a step that counts the reads of CI in flight");
});

Then(re(`none of the steps they ran checked how long something took`), function () {
  const ran = nestedRun(this).scenarios.flatMap((s) => s.steps.filter((x) => x.status !== "SKIPPED" && BOUNDS_TIME.test(x.text)).map((x) => `${s.name}: ${x.text}`));
  assert.deepEqual(ran, [], "steps that checked how long something took");
});

Then(re(`no step of theirs waited on a real sleep or timer`), function () {
  const t = nestedRun(this).timers;
  assert.ok(t, "the nested run didn't record its timers");
  assert.deepEqual(t.map((x) => `${x.scenario}: "${x.step}" set a ${x.kind} of ${x.ms} ms in ${x.caller}`), [], "steps that waited on a real sleep or timer");
});

Then(re(`every read of CI the repo host answered was answered when the scenario released it`), function () {
  const r = nestedRun(this).reads;
  assert.ok(r, "the nested run didn't record the reads of CI");
  assert.ok(r.length > 0, "the repo host answered no read of CI");
  const early = r.filter((x) => !x.released);
  assert.deepEqual(early.map((x) => `${x.method}(${x.repo}, ${x.sha})`), [], "reads of CI answered without being released");
});

Then(re(`no read of CI waited on a delay before it was answered`), function () {
  const r = nestedRun(this).reads;
  assert.ok(r && r.length > 0, "the nested run recorded no read of CI");
  const delayed = r.filter((x) => x.timer || x.delayMs > 0);
  assert.deepEqual(delayed.map((x) => `${x.method}(${x.repo}, ${x.sha}) after ${x.delayMs} ms`), [], "reads of CI that waited on a delay");
});

// ---- reading #728's feature and step definitions ----

When(re(`the #728 feature is read`), function () {
  ctx(this).read = readFileSync(join(repo, FEATURE_728), "utf8");
  ctx(this).readFile = FEATURE_728;
});

When(re(`#728's step definitions are read`), function () {
  ctx(this).read = readFileSync(join(repo, STEPS_728), "utf8");
  ctx(this).readFile = STEPS_728;
});

const readLines = (world: object) => {
  const s = ctx(world).read;
  assert.ok(s !== undefined, "nothing was read");
  return s.split("\n").map((text, i) => ({ n: i + 1, text }));
};
const stepLine = /^\s*(?:Given|When|Then|And|But|\*)\s/;

Then(re(`none of its steps bounds how long something takes, such as "in under 1.5 seconds"`), function () {
  const bad = readLines(this).filter((l) => stepLine.test(l.text) && BOUNDS_TIME.test(l.text));
  assert.deepEqual(bad.map((l) => `${ctx(this).readFile}:${l.n}: ${l.text.trim()}`), [], "steps that bound how long something takes");
});

Then(re(`none of its steps says how long the repo host takes to answer`), function () {
  const bad = readLines(this).filter((l) => stepLine.test(l.text) && HOST_TAKES.test(l.text));
  assert.deepEqual(bad.map((l) => `${ctx(this).readFile}:${l.n}: ${l.text.trim()}`), [], "steps that say how long the repo host takes to answer");
});

Then(re(`none of them compares a difference of two clock readings to a limit`), function () {
  const s = ctx(this).read ?? "";
  const lines = s.split("\n");
  const bad = clockComparisons(s).map((n) => `${ctx(this).readFile}:${n}: ${lines[n - 1].trim()}`);
  assert.deepEqual(bad, [], "lines that compare a difference of two clock readings to a limit");
});

// ---- the guard, over a scratch repo ----

export function scratch(world: object): string {
  const c = ctx(world);
  if (!c.scratch) {
    c.scratch = mkdtempSync(join(tmpdir(), "pbi783-guard-"));
    c.cleanup.push(c.scratch);
  }
  return c.scratch;
}

/** Writes `lines`, by line number, into the scratch repo's file at `path`, keeping what other lines it holds. */
export function writeLines(world: object, path: string, lines: Map<number, string>, filler: (n: number) => string): void {
  const file = join(scratch(world), path);
  mkdirSync(dirname(file), { recursive: true });
  const had = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const max = Math.max(had.length, ...lines.keys());
  const out: string[] = [];
  for (let n = 1; n <= max; n++) out.push(lines.get(n) ?? had[n - 1] ?? filler(n));
  writeFileSync(file, `${out.join("\n")}\n`);
}

const featureFiller = (n: number) => (n === 1 ? "Feature: A practice feature" : n === 3 ? "  Scenario: A practice scenario" : n > 3 ? `    And practice step ${n} holds` : "");
const stepsFiller = (n: number) => (n === 1 ? `import { Given } from "@cucumber/cucumber";` : `// practice line ${n}`);

export function featureStep(world: object, path: string, line: number, step: string): void {
  assert.ok(line > 3, "a practice step comes after the scenario's line, line 3");
  writeLines(world, path, new Map([[line, `    ${step}`]]), featureFiller);
}

export function stepsCode(world: object, path: string, lines: Map<number, string>): void {
  writeLines(world, path, lines, stepsFiller);
}

function allowlist(world: object, entries: Record<string, number>): void {
  const file = join(scratch(world), ALLOWLIST_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const listed = Object.fromEntries(Object.entries(entries).map(([path, checks]) => [path, { checks, reason: "a practice entry" }]));
  writeFileSync(file, `${JSON.stringify(listed, null, 2)}\n`);
}

Given(re(`a scratch repo whose feature file "([^"]+)" has, on line (\\d+), the step "(.+)"`), function (path: string, n: string, step: string) {
  featureStep(this, path, Number(n), step);
});

Given(re(`the scratch repo's feature file "([^"]+)" has, on line (\\d+), the step "(.+)"`), function (path: string, n: string, step: string) {
  featureStep(this, path, Number(n), step);
});

Given(re(`a scratch repo whose step definitions "([^"]+)" have, on line (\\d+), the code "(.+)"`), function (path: string, n: string, code: string) {
  stepsCode(this, path, new Map([[Number(n), code]]));
});

Given(re(`the scratch repo's step definitions "([^"]+)" have, on line (\\d+), the code "(.+)"`), function (path: string, n: string, code: string) {
  stepsCode(this, path, new Map([[Number(n), code]]));
});

type Table = { hashes(): Record<string, string>[] };

Given(re(`(?:a scratch repo whose|the scratch repo's) step definitions "([^"]+)" have:`), function (path: string, table: Table) {
  stepsCode(this, path, new Map(table.hashes().map((r) => [Number(r.line), r.code])));
});

Given(re(`a scratch repo whose feature file "([^"]+)" has these steps:`), function (path: string, table: Table) {
  table.hashes().forEach((r, i) => featureStep(this, path, 4 + i, r.step));
});

Given(re(`the scratch repo's allowlist is empty`), function () {
  allowlist(this, {});
});

Given(re(`a scratch repo whose allowlist lets "([^"]+)" hold (\\d+) elapsed-time checks?`), function (path: string, n: string) {
  allowlist(this, { [path]: Number(n) });
});

Given(re(`the scratch repo's feature file "([^"]+)" holds (\\d+) steps? that bounds? elapsed time`), function (path: string, n: string) {
  for (let i = 0; i < Number(n); i++) featureStep(this, path, 4 + i, `Then practice step ${i + 1} finishes in under 1.5 seconds`);
});

Given(re(`the scratch repo's step definitions "([^"]+)" hold (\\d+) comparisons? of a clock difference to a limit`), function (path: string, n: string) {
  const lines = new Map<number, string>();
  for (let i = 0; i < Number(n); i++) lines.set(10 + i, `assert.ok(performance.now() - from < ${1500 + i});`);
  stepsCode(this, path, lines);
});

When(re(`the guard test runs over the scratch repo`), function () {
  ctx(this).guard = elapsedGuard(scratch(this));
});

When(re(`the guard test runs over this repo`), function () {
  ctx(this).guard = elapsedGuard(repo);
});

export function guard(world: object): GuardResult {
  const g = ctx(world).guard;
  assert.ok(g, "the guard test didn't run");
  return g;
}

export const show = (g: GuardResult) => g.findings.map((f) => `${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`).join("\n") || g.report;

Then(re(`the guard test fails`), function () {
  const g = guard(this);
  assert.equal(g.ok, false, "the guard test passes");
});

Then(re(`the guard test passes`), function () {
  const g = guard(this);
  assert.equal(g.ok, true, `the guard test fails:\n${show(g)}`);
  assert.deepEqual(g.findings, [], "the guard test passes with findings");
});

Then(re(`it names "([^"]+)" at line (\\d+)`), function (path: string, n: string) {
  const g = guard(this);
  assert.ok(g.findings.some((f) => f.file === path && f.line === Number(n)), `the guard doesn't name ${path} at line ${n}:\n${show(g)}`);
});

Then(re(`it names "([^"]+)"`), function (path: string) {
  const g = guard(this);
  assert.ok(g.findings.some((f) => f.file === path), `the guard doesn't name ${path}:\n${show(g)}`);
});

Then(re(`it doesn't name "([^"]+)"`), function (path: string) {
  const c = ctx(this);
  if (c.allowlist !== undefined) {
    assert.ok(c.allowlist, "the guard has no allowlist");
    assert.ok(!c.allowlist.has(path), `the guard's allowlist names ${path}`);
    return;
  }
  const g = guard(this);
  assert.ok(!g.findings.some((f) => f.file === path), `the guard names ${path}:\n${show(g)}`);
});

Then(re(`it suggests fake timers or a count of the work in flight in place of a time limit`), function () {
  const g = guard(this);
  assert.ok(g.findings.length > 0, `the guard has no findings:\n${show(g)}`);
  const bad = g.findings.filter((f) => !/fake timers/i.test(f.message) || !/in flight/i.test(f.message));
  assert.deepEqual(bad.map((f) => `${f.file}:${f.line}: ${f.message}`), [], "findings that don't suggest fake timers or a count of the work in flight");
});

Then(re(`it says the file holds (\\d+) elapsed-time checks where its allowlist lets it hold (\\d+)`), function (got: string, may: string) {
  const g = guard(this);
  const says = new RegExp(`\\b${got}\\b[^]*\\b${may}\\b`);
  assert.ok(g.findings.some((f) => says.test(f.message) && /allowlist/i.test(f.message)), `no finding says the file holds ${got} elapsed-time checks where its allowlist lets it hold ${may}:\n${show(g)}`);
});

When(re(`the guard test's allowlist for this repo is read`), function () {
  ctx(this).allowlist = readAllowlist(repo);
});
