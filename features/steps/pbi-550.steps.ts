// Step definitions for the cell scenarios of features/pbi-550-green-gate-on-ci.feature. The @db scenarios, the
// scheduler's, are in pbi-550-db.steps.ts. PBI 784's, PBI 958's, #1053's and #1175's scenarios run on
// this harness too (pbi-784.steps.ts, pbi-806.steps.ts, pbi-958.steps.ts, pbi-1053.steps.ts, pbi-1175.steps.ts), and
// so do #850's (pbi-850.steps.ts).
//
// Every scenario runs the engine through PBI 18's harness from Red (its "a run for item 482 whose scenarios were signed
// off", "the cell runs" and runTheCell), with PBI 128's fake repo host and PR reviewer, which "CI passes on every commit
// unless a scenario says otherwise" puts on the run. PBI 389's steps own the repo's gate commands, Green's commit
// labels, the Definition of Done's lines and "the cell ran <c> once at <commit>": a @pbi-550 scenario holds a PBI 389
// context, which this file fills in, so those steps read the same run. On top of them:
//
// - A fake `npm`, first on PATH, as PBI 389's: the repo's `bdd.run`, `commands.test` and `commands.lint` all reach it.
//   It logs each run with the commit it ran at, the stage the cell had last reported started and the claim, and exits
//   0. A bdd run writes the report the scripted agent left for it: at Red each of the item's scenarios fails on its
//   Then, at Green each passes, and a Green attempt whose gate run a step says fails adds that failing scenario. A run
//   with `--dry-run` writes the same report with every step skipped, as cucumber-js does. A command the file
//   `<log>.fails.json` names at the commit it runs at (#850's steps write it) prints that entry's output and exits
//   with its code instead.
// - "The cell didn't run <c>" in a claim: no run of <c> was logged in that claim outside Red. Red runs `bdd.run` to
//   show its scenarios failing, which isn't Green's gate.
// - The scripted Green agent makes a commit each attempt. The first in the first claim is labelled as Green's
//   implementation, the first in the next claim as "Green's fix", and any other `green-<n>`.
// - A fake clock, from 2026-12-06 09:00 UTC. The engine's `now` reads it and its `sleep` moves it on.
// - Fake CI on the labelled commits. "The check <c> is still running on <commit>" keeps <c> pending there until a
//   step says CI reported it passed or failed. A failed check's run has a job log: cucumber-js's summary, listing each
//   scenario the step names as failing under `Failed scenarios:`, and one it names as passing only among the run's
//   scenarios. The cell API's `/checks` answers pending, success, or failure with the failed check's name, URL and
//   log; its `ciChecks` names each check with its conclusion and URL, and a failed one's failing tests as the control
//   plane reads them from the job log, with core's failingTests; its `pendingChecks` names the checks still running.
//   CI on a commit no step names is PBI 128's, which passes.
// - "Green's gate pushed <commit> to the item's branch": while a Green attempt ran, the factory read CI on <commit>,
//   and origin's item branch was at <commit> when it did.
// - Green ending its claim while CI on its commit runs is PBI 515's contract at Green: its attempt is reported
//   `stopped` with `ciPending: { sha, since }`, and the cell API ends the claim there, the item going back to Queued at
//   green. "The green attempt" of an @ac-2 scenario is the one in which Green's gate read CI on Green's commit. It
//   "doesn't count against the stage's retries" when it didn't end failed and handed the next claim no retry.
// - The next claim, as PBI 423's runNextClaim: only once the first claim sent the item back to Queued with its run
//   resuming from green, a fresh clone of the item's branch, with `ciWait` from the stopped report. Steps that say
//   "Green pushed <commit> and ended its claim while CI on it was still running" run that first claim themselves,
//   with the check "ci" running on the commit; a step after them says how CI on it went on.
// - "<n> minutes after Green pushed it" is n minutes after the factory's first read of CI on the commit.
// - Green's agent in a claim is its own prompted calls: not the judge's, nor the Definition of Done check's. Green's
//   brief is the prompt of the claim's last such call, or of the one a step counts.
// - Green "checked the Definition of Done at <commit>" in a claim when a green attempt stored Definition of Done
//   results for that commit through /policy-results.
// - "Green's gate line for <line>" is the verdict a passed green attempt reports for each of its gate's lines, on its
//   /stage report: `gate: [{ line, command, status, reason }]`, with `line` one of "bdd.run", "commands.test" and
//   "commands.lint". The line passes when its status is "passed", and its reason names the check, as a word, and the
//   check run's URL.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { CiCheck } from "../../src/adapters/types.ts";
import { next, type ItemEvent } from "../../src/core/states.ts";
import { failingTests } from "../../src/core/failing-tests.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { runTheCell } from "./pbi-18.steps.ts";
import { namesWord } from "./pbi-292.steps.ts";
import { nextClaim, runNextClaim } from "./pbi-423.steps.ts";
import { pbi754 } from "./pbi-754.steps.ts";
import { pbi1065 } from "./pbi-1065.steps.ts";
import { pbi807 } from "./pbi-807.steps.ts";
import { pbi941 } from "./pbi-941.steps.ts";
import { pbi1102 } from "./pbi-1102.steps.ts";
import { pbi850 } from "../support/pbi-850-handover.ts";
import { pbi1292 } from "./pbi-1292.steps.ts";
import { assertNotCharged, assertNotFailed, isPbi1320 } from "./pbi-1320.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 180_000 };
const MIN = 60_000;
const T0 = Date.parse("2026-12-06T09:00:00Z");
const RUNNING_URL = "https://github.com/acme/widgets/actions/runs/7000";
const MAX_RUNNING_READS = 300;
const SCENARIOS = ["Criterion 1 holds", "Criterion 2 holds", "Criterion 3 holds"];

type Ci = { check: string; status: "running" | "passed" | "failed"; url: string; failing: string[]; passing: string[] };
type Read = { claim: number; sha: string; stage: string; at: number; status: string; origin: string; index: number };
type Logged = { cmd: string; head: string; stage: string; claim: number };

/** The slice of PBI 389's context its steps read. A @pbi-550 scenario holds one, so they read this file's run. */
type Ctx389 = {
  lines: Map<number, string>; bddRun: string; test: string; lint: string; fails: Record<string, number>; passed: number;
  labels: Map<string, string>; greenLabel: string | null; fixLabel: string | null; holdFirstRound: boolean;
  checkedAt: string | null; ran: boolean; greenCalls: number; installed: boolean; logFile: string; planFile: string; fixture: string;
};

type Mine = {
  t: number;
  claim: number;
  /** CI on each labelled commit, by label. */
  ci: Map<string, Ci>;
  /** The label of the commit CI was last named for, so "that run" steps know which. */
  lastCi: string | null;
  /** The commit "Green pushed ... and ended its claim" names. */
  pushed: string | null;
  /** The label Green's first commit in the next claim gets. */
  fixLabel: string | null;
  /** A scenario Green's first gate run fails. */
  firstGateFails: string | null;
  /** Green's own calls in this claim. */
  greenCalls: number;
  reads: Read[];
  runningReads: Map<string, number>;
  installedOn: CellCtx | null;
  stageFile: string;
};

export function mine(world: object): Mine {
  const w = world as { pbi550?: Mine };
  assert.ok(w.pbi550, "this isn't a PBI 550 scenario");
  return w.pbi550;
}

export function m389(world: object): Ctx389 {
  const w = world as { pbi389?: Ctx389 };
  assert.ok(w.pbi389, "this scenario has no PBI 389 context");
  return w.pbi389;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

Before({ tags: "@pbi-550 or @pbi-784 or @pbi-806 or @pbi-958 or @pbi-1053 or @pbi-1175" }, function () {
  enter550(this);
});

/** Puts a scenario on this harness, as the Before does for the tags it names. #1209's Green after CI and #1150's Green scenarios run on it. */
export function enter550(world: object): void {
  (world as { pbi389?: Ctx389 }).pbi389 = {
    lines: new Map(), bddRun: "true", test: "true", lint: "true", fails: {}, passed: 3, labels: new Map(),
    greenLabel: null, fixLabel: null, holdFirstRound: false, checkedAt: null, ran: false, greenCalls: 0, installed: false,
    logFile: "", planFile: "", fixture: "",
  };
  (world as { pbi550?: Mine }).pbi550 = {
    t: T0, claim: 1, ci: new Map(), lastCi: null, pushed: null, fixLabel: null, firstGateFails: null, greenCalls: 0,
    reads: [], runningReads: new Map(), installedOn: null, stageFile: "",
  };
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const originHead = (run: CellCtx) => git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH);
/** How the fake npm's log names a command, as PBI 389's does: npm's arguments lose their quotes on the way in. */
const key = (cmd: string) => cmd.replace(/\\"/g, '"').trim().replace(/["']/g, "").replace(/\s+/g, " ");

// ---- the reports the fake npm writes ----

type Scen = { name: string; tags: string[]; passes: boolean };

function report(scenarios: Scen[]): string {
  return scenarios.flatMap((s, i) => [
    { pickle: { id: `p${i}`, name: s.name, tags: s.tags.map((name) => ({ name })),
      steps: [{ id: `s${i}a`, type: "Action", text: "the thing runs" }, { id: `s${i}b`, type: "Outcome", text: "it works" }] } },
    { testCase: { id: `c${i}`, pickleId: `p${i}`, testSteps: [{ id: `t${i}a`, pickleStepId: `s${i}a` }, { id: `t${i}b`, pickleStepId: `s${i}b` }] } },
    { testCaseStarted: { id: `r${i}`, testCaseId: `c${i}` } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}a`, testStepResult: { status: "PASSED" } } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}b`, testStepResult: s.passes ? { status: "PASSED" } : { status: "FAILED", message: "AssertionError" } } },
  ].map((m) => JSON.stringify(m))).join("\n") + "\n";
}

const items = (passes: boolean): Scen[] => SCENARIOS.map((name, i) => ({ name, tags: ["@pbi-482", `@ac-${i + 1}`], passes }));

// The fake npm, in CommonJS so node runs it from a directory with no package.json. The paths are written in, since a
// command the cell runs sees only PATH, HOME and CI.
function fakeNpm(logFile: string, fixture: string, stageFile: string): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const cmd = ["npm", ...args.filter((a) => a !== "--dry-run")].join(" ").replace(/["']/g, "").replace(/\\s+/g, " ").trim() + (dry ? " --dry-run" : "");
let head = "";
try { head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
const where = fs.existsSync(${JSON.stringify(stageFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(stageFile)}, "utf8")) : { stage: "", claim: 1 };
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd, head, stage: where.stage, claim: where.claim }) + "\\n");
if (args[0] === "run" && args[1] === "bdd") {
  fs.mkdirSync("reports", { recursive: true });
  const text = fs.existsSync(${JSON.stringify(fixture)}) ? fs.readFileSync(${JSON.stringify(fixture)}, "utf8") : "";
  fs.writeFileSync("reports/bdd.ndjson", dry ? text.replace(/"status":"[A-Z]+"/g, '"status":"SKIPPED"') : text);
}
const failsFile = ${JSON.stringify(logFile)} + ".fails.json";
const fails = fs.existsSync(failsFile) ? JSON.parse(fs.readFileSync(failsFile, "utf8")) : [];
const fail = fails.find((f) => f.cmd === cmd && f.head === head);
if (fail) {
  console.log(fail.output);
  process.exit(fail.code);
}
console.log(cmd + " passed");
process.exit(0);
`;
}

function logged(world: object): Logged[] {
  const f = m389(world).logFile;
  return f && existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Logged) : [];
}

function writeWhere(world: object, stage: string) {
  const m = mine(world);
  if (m.stageFile) writeFileSync(m.stageFile, JSON.stringify({ stage, claim: m.claim }));
}

// ---- CI ----

function labelOf(world: object, sha: string): string | null {
  for (const [label, s] of m389(world).labels) if (s === sha) return label;
  return null;
}

function shaOf(world: object, label: string): string {
  const s = m389(world).labels.get(label);
  assert.ok(s, `no commit was made as "${label}"; the commits made were ${JSON.stringify([...m389(world).labels.keys()])}`);
  return s;
}

/** A failed check run's job log, as GitHub Actions keeps cucumber-js's output. */
function jobLog(ci: Ci): string {
  const all = [...ci.passing.map((n) => ({ n, ok: true })), ...ci.failing.map((n) => ({ n, ok: false }))];
  const lines = ["##[group]Run npm run bdd", ...all.flatMap(({ n, ok }, i) => [`Scenario: ${n} # features/widgets.feature:${10 * (i + 1)}`, `  ${ok ? "✔" : "✖"} Then it holds`]), "##[endgroup]"];
  if (ci.failing.length) lines.push("Failed scenarios:", ...ci.failing.map((n, i) => `  ${i + 1}) ${n} # features/widgets.feature:${10 * (ci.passing.length + i + 1)}`));
  lines.push("", `${all.length} scenarios (${ci.failing.length} failed, ${ci.passing.length} passed)`, "##[error]Process completed with exit code 1.");
  return lines.join("\n") + "\n";
}

function ciOn(world: object, sha: string): Ci | null {
  const label = labelOf(world, sha);
  return label ? mine(world).ci.get(label) ?? null : null;
}

/** The check as the control plane names it, a failed one with the failing tests it reads from the job log. */
function asChecks(ci: Ci, now: number): CiCheck[] {
  const conclusion = ci.status === "running" ? "pending" : ci.status === "passed" ? "success" : "failure";
  return [{ name: ci.check, conclusion, url: ci.url, failingTests: ci.status === "failed" ? failingTests(jobLog(ci)) : [],
    ...(ci.status === "running" ? {} : { completedAt: new Date(now).toISOString() }) }];
}

/** Puts the fake npm, the clock, CI and the scripted Green agent on the run, once. */
function install(world: object) {
  const m = mine(world);
  const p = m389(world);
  const c = cell(world);
  if (m.installedOn === c) return;
  m.installedOn = c;
  const bin = join(c.root, "pbi550-bin");
  mkdirSync(bin, { recursive: true });
  p.logFile = join(c.root, "pbi550-runs.jsonl");
  p.planFile = join(c.root, "pbi550-plan.json");
  p.fixture = join(c.root, "pbi550-report.ndjson");
  m.stageFile = join(c.root, "pbi550-stage.json");
  writeFileSync(join(bin, "npm"), fakeNpm(p.logFile, p.fixture, m.stageFile));
  chmodSync(join(bin, "npm"), 0o755);
  // PBI 18's After puts PATH back.
  c.secrets = { ...(c.secrets ?? {}), PATH: process.env.PATH };
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  c.editConfig = (config) => {
    config.bdd.run = p.bddRun;
    config.commands.test = p.test;
    config.commands.lint = p.lint;
  };
  c.now = () => new Date(m.t);
  c.sleep = async (ms: number) => { m.t += ms; };

  // Each stage the cell reports started is written where the fake npm reads it, so its log knows the stage.
  c.apiExtra = {
    ...c.apiExtra,
    async stage(b: Record<string, any>) {
      c.calls.push({ route: "/stage", body: b, at: m.t });
      if (b.status === "started") {
        c.stage = b.stageId;
        writeWhere(world, String(b.stageId));
      }
    },
    async ciChecks(sha: string): Promise<CiCheck[]> {
      const ci = ciOn(world, sha);
      return ci ? asChecks(ci, m.t) : [{ name: "ci", conclusion: "success", url: `https://github.com/acme/widgets/actions/runs/${short(sha)}`, failingTests: [] }];
    },
    async pendingChecks(sha: string): Promise<string[]> {
      const ci = ciOn(world, sha);
      return ci?.status === "running" ? [ci.check] : [];
    },
  };

  // A run no step put PBI 128's CI on, as #806's Red scenarios, has CI pass on every commit.
  const prevChecks = c.checks ?? (async () => "success");
  c.checks = (async (sha: string) => {
    const ci = ciOn(world, sha);
    const read = (status: string) => m.reads.push({ claim: m.claim, sha, stage: c.stage, at: m.t, status, origin: originHead(c), index: c.calls.length - 1 });
    if (!ci) {
      const answer = await prevChecks(sha);
      read(typeof answer === "string" ? answer : String((answer as { status?: unknown }).status));
      return answer;
    }
    if (ci.status === "running") {
      const n = (m.runningReads.get(sha) ?? 0) + 1;
      m.runningReads.set(sha, n);
      if (n > MAX_RUNNING_READS) throw new Error(`CI on ${short(sha)} was read ${n} times while it still ran: the cell never stopped waiting`);
      read("pending");
      return "pending";
    }
    if (ci.status === "passed") {
      read("success");
      return "success";
    }
    read("failure");
    return { status: "failure", failedChecks: [{ name: ci.check, url: ci.url, log: jobLog(ci) }] };
  }) as unknown as CellCtx["checks"];

  const isOwn = (a: { prompt: string; mode: string; agent?: string }) => !a.agent && a.mode !== "judge" && !String(a.prompt).startsWith("# Definition of Done");
  c.agent = async (a, base) => {
    if (c.stage === "red" && isOwn(a)) writeFileSync(p.fixture, report(items(false)));
    if (c.stage !== "green" || !isOwn(a)) return base(a);
    // Green's implementation: a commit each attempt, labelled as the scenario names it, and the report its gate reads.
    m.greenCalls++;
    const label = m.greenCalls === 1 && m.claim === 1 && p.greenLabel ? p.greenLabel
      : m.greenCalls === 1 && m.claim > 1 && m.fixLabel ? m.fixLabel
        : `green-${m.claim}-${m.greenCalls}`;
    writeFileSync(join(a.cwd, "app.txt"), `green ${m.claim}.${m.greenCalls}\n`);
    git(a.cwd, "add", "-A");
    git(a.cwd, "commit", "-q", "-m", `work for ${label}`);
    p.labels.set(label, git(a.cwd, "rev-parse", "HEAD"));
    const failing = m.greenCalls === 1 && m.claim === 1 && m.firstGateFails
      ? [{ name: m.firstGateFails, tags: ["@pbi-482", "@ac-1"], passes: false }] : [];
    writeFileSync(p.fixture, report([...items(true), ...failing]));
    c.agentCalls.push({ stage: c.stage, prompt: a.prompt, agent: a.agent, mode: a.mode, webTools: a.webTools });
    return { ok: true, text: "done", costUsd: 0.5, tokensIn: 10, tokensOut: 5, model: a.model, limit: null, usage: null, transcript: "{}\n" };
  };
}

function dodText(p: Ctx389): string {
  const max = Math.max(0, ...p.lines.keys());
  return Array.from({ length: max }, (_, i) => `- [ ] ${p.lines.get(i + 1) ?? "The change is described. `run: true`"}`).join("\n") + "\n";
}

/** Readies the run for its first claim: the fakes, the Definition of Done, and PBI 389's "the cell ran". */
export function prepare(world: object) {
  install(world);
  const p = m389(world);
  const c = cell(world);
  c.dod = dodText(p);
  p.ran = true;
  writeWhere(world, "");
}

BeforeStep({ tags: "(@pbi-550 or @pbi-784 or @pbi-806 or @pbi-958 or @pbi-1053 or @pbi-1175) and not @db" }, function ({ pickleStep }) {
  if (pickleStep.text === "the cell runs" && (this as { pbi18?: unknown }).pbi18) prepare(this);
});

// ---- Givens: CI ----

export function setCi(world: object, label: string, ci: Partial<Ci> & Pick<Ci, "check" | "status">) {
  const m = mine(world);
  const before = m.ci.get(label);
  m.ci.set(label, { url: before?.url ?? RUNNING_URL, failing: [], passing: [], ...ci });
  m.lastCi = label;
}

Given("the check {string} is still running on {string} when Green's gate reads CI on it", function (check: string, label: string) {
  setCi(this, label, { check, status: "running" });
});

Given("Green pushed {string} and ended its claim while CI on it was still running", LONG, async function (label: string) {
  if (pbi1102.active(this)) return pbi1102.greenPushedAndEnded(this, label);
  const m = mine(this);
  const p = m389(this);
  p.greenLabel ??= label;
  m.pushed = label;
  setCi(this, label, { check: "ci", status: "running" });
  prepare(this);
  await runTheCell(this);
});

Given("CI has since reported the check {string} passed on {string} at {string}", function (check: string, label: string, url: string) {
  if (pbi807.active(this)) return pbi807.ciReported(this, check, label, url, "passed");
  setCi(this, label, { check, status: "passed", url });
});

Given("CI has since reported the check {string} failed on {string} at {string}", function (check: string, label: string, url: string) {
  if (pbi807.active(this)) return pbi807.ciReported(this, check, label, url, "failed");
  setCi(this, label, { check, status: "failed", url });
});

Given("CI has since reported the check {string} failed on {string} at {string}, failing the scenario {string}", function (check: string, label: string, url: string, scenario: string) {
  setCi(this, label, { check, status: "failed", url, failing: [scenario] });
});

function thatRun(world: object): Ci {
  const m = mine(world);
  const ci = m.lastCi ? m.ci.get(m.lastCi) : undefined;
  assert.ok(ci && ci.status === "failed", "no step said CI reported a check failed");
  return ci;
}

Given("the job log of that run reports the scenarios {string} and {string} failing", function (a: string, b: string) {
  thatRun(this).failing = [a, b];
});

Given("the job log of that run reports the scenario {string} failing and the scenario {string} passing", function (a: string, b: string) {
  const ci = thatRun(this);
  ci.failing = [a];
  ci.passing = [b];
});

Given("the job log of that run names no failing scenario", function () {
  const ci = thatRun(this);
  ci.failing = [];
  ci.passing = [];
});

Given("the check {string} is still running on {string} {int} minutes after Green pushed it", function (check: string, label: string, minutes: number) {
  const m = mine(this);
  setCi(this, label, { check, status: "running" });
  const sha = m389(this).labels.get(label);
  const first = sha ? m.reads.find((r) => r.sha === sha) : undefined;
  m.t = Math.max(m.t, (first?.at ?? m.t) + minutes * MIN);
});

// ---- Givens: Green ----

Given("Green's fix is the commit {string}", function (label: string) {
  // #1065's runs are PBI 292's, whose CI gives Green's fix its label.
  if (pbi1065.active(this)) return pbi1065.greenFixIs(this, label);
  mine(this).fixLabel = label;
});

Given("Green's first gate run fails the scenario {string}", function (scenario: string) {
  mine(this).firstGateFails = scenario;
});

Given("Green's second gate run passes", function () {
  assert.ok(mine(this).firstGateFails, "no step said Green's first gate run fails");
});

// ---- When ----

When("the next claim's cell runs from green", LONG, async function () {
  // #850's earlier claim is the one the cell API hands on, so its next claim is its own.
  if (pbi850.active(this)) return pbi850.nextClaim(this);
  // #941: an item answered on a question that blamed the base is PBI 754's claim, and one answered on the pending-CI
  // question is #941's. #1102's run claims of its own.
  if (pbi1102.active(this)) return pbi1102.nextClaim(this, "green");
  // #1292's next claim follows a stall or earlier claims' CI failures, with the context the cell API hands it.
  if (pbi1292.active(this)) return pbi1292.nextClaim(this);
  if (pbi754.active(this)) return pbi754.claimAgain(this, "green");
  if (pbi941.active(this)) return pbi941.nextClaim(this, "green");
  const m = mine(this);
  const p = m389(this);
  install(this);
  m.claim = 2;
  m.greenCalls = 0;
  if (m.pushed) p.checkedAt = m.pushed;
  writeWhere(this, "");
  await runNextClaim(this, "green");
});

// ---- Thens: what the cell ran ----

function settled(c: CellCtx) {
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
}

function ranIn(world: object, claim: number, cmd: string): Logged[] {
  return logged(world).filter((r) => r.claim === claim && r.stage !== "red" && r.cmd === key(cmd));
}

Then("the cell didn't run {string}", function (cmd: string) {
  if (pbi807.active(this)) return pbi807.didntRun(this, cmd);
  const c = cell(this);
  settled(c);
  const ran = ranIn(this, 1, cmd);
  assert.deepEqual(ran.map((r) => `${r.cmd} at ${short(r.head)} in ${r.stage}`), [], `the cell ran "${cmd}"`);
});

Then("in the next claim the cell didn't run {string}", function (cmd: string) {
  nextClaim(this);
  const ran = ranIn(this, 2, cmd);
  assert.deepEqual(ran.map((r) => `${r.cmd} at ${short(r.head)} in ${r.stage}`), [], `in the next claim the cell ran "${cmd}"`);
});

Then("Green's gate pushed {string} to the item's branch", function (label: string) {
  const m = mine(this);
  if (m.claim > 1) nextClaim(this);
  settled(cell(this));
  const sha = shaOf(this, label);
  const reads = m.reads.filter((r) => r.sha === sha && r.stage === "green");
  assert.ok(reads.length > 0, `the factory never read CI on ${label} (${short(sha)}) while Green ran: it read CI on ${m.reads.map((r) => `${short(r.sha)} in ${r.stage}`).join(", ") || "nothing"}`);
  assert.ok(reads.some((r) => r.origin === sha), `origin's item branch wasn't at ${label} (${short(sha)}) when Green's gate read CI on it: it was at ${reads.map((r) => short(r.origin)).join(", ")}`);
});

// ---- Thens: the green attempt that ended on running CI ----

type Call = CellCtx["calls"][number];

/**
 * The ended report of the green attempt in which Green's gate read CI on Green's commit. In a #1175 scenario it is the
 * attempt that ended to wait for CI, so one that ended any other way isn't it.
 */
export function greenAttemptOnCi(world: object): Record<string, any> {
  const m = mine(world);
  const c = cell(world);
  settled(c);
  const label = m389(world).greenLabel;
  assert.ok(label, "no step named Green's commit");
  const sha = shaOf(world, label);
  const read = m.reads.find((r) => r.claim === m.claim && r.sha === sha && r.stage === "green");
  assert.ok(read, `Green's gate never read CI on ${label} (${short(sha)}), so no green attempt ended on running CI: CI was read on ${m.reads.map((r) => `${short(r.sha)} in ${r.stage}`).join(", ") || "nothing"}`);
  const started = c.calls.slice(0, read.index + 1).filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started").at(-1);
  assert.ok(started, "no green attempt had started when Green's gate read CI");
  const ended = c.calls.slice(read.index + 1).find((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started" && x.body.attempt === started.body.attempt);
  assert.ok(ended, `the green attempt ${started.body.attempt} that read CI on ${short(sha)} never ended`);
  if ((world as { pbi1175?: unknown }).pbi1175) {
    assert.ok(ended.body.status === "stopped" && ended.body.ciPending?.sha === sha,
      `the green attempt ${started.body.attempt} that read CI on ${short(sha)} didn't end to wait for CI: it ended ${ended.body.status}${ended.body.ciPending ? ` waiting on ${String(ended.body.ciPending.sha)}` : ""}: ${ended.body.message ?? ""}`);
  }
  return ended.body;
}

Then("the green attempt doesn't count against the stage's retries", function () {
  // #1320: the green attempt whose push waited for GitHub's rate-limit reset.
  if (isPbi1320(this)) return assertNotCharged(this, "green");
  const b = greenAttemptOnCi(this);
  assert.notEqual(b.status, "failed", `the green attempt ${b.attempt} ended failed, which counts against the stage's retries: ${b.message ?? ""}`);
  assert.equal(b.retryCarry, undefined, `the green attempt ${b.attempt} handed the next claim a retry: ${JSON.stringify(b.retryCarry)}`);
});

Then("the green attempt doesn't end as failed", function () {
  if (isPbi1320(this)) return assertNotFailed(this, "green");
  const b = greenAttemptOnCi(this);
  assert.notEqual(b.status, "failed", `the green attempt ${b.attempt} ended failed: ${b.message ?? ""}`);
});

Then("the item never moved to Queued after Green began", function () {
  const c = cell(this);
  settled(c);
  const all: Call[] = [...(c.earlierCalls ?? []), ...c.calls];
  const begun = all.findIndex((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
  assert.ok(begun >= 0, "Green never began");
  const queued = all.slice(begun).filter((x) =>
    (x.route === "/stage" && x.body.status === "stopped" && (x.body.ciPending || typeof x.body.supersededBy === "string"))
    || (x.route === "/transition" && next("InProgress", x.body.event as ItemEvent) === "Queued"));
  assert.deepEqual(queued.map((x) => x.body), [], "the item moved to Queued after Green began");
});

// ---- Thens: Green's agent and its brief ----

const ownGreen = (c: CellCtx) => c.agentCalls.filter((a) => a.stage === "green" && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done"));

Then("Green's agent ran {int} times", function (n: number) {
  const c = cell(this);
  settled(c);
  assert.equal(ownGreen(c).length, n, "Green's agent's runs");
});

Then(/^in the next claim Green's agent ran (\d+) times?$/, function (n: string) {
  nextClaim(this);
  assert.equal(ownGreen(cell(this)).length, Number(n), "Green's agent's runs in the next claim");
});

function greenBrief(world: object, nth?: number): string {
  if (mine(world).claim > 1) nextClaim(world);
  const c = cell(world);
  settled(c);
  const own = ownGreen(c);
  assert.ok(own.length > 0, "Green's agent didn't run");
  if (nth === undefined) return own.at(-1)!.prompt;
  assert.ok(own.length >= nth, `Green's agent ran ${own.length} time(s)`);
  return own[nth - 1]!.prompt;
}

Then("Green's brief names the scenarios {string} and {string}", function (a: string, b: string) {
  const brief = greenBrief(this);
  for (const s of [a, b]) assert.ok(brief.includes(s), `Green's brief doesn't name the scenario "${s}":\n${brief}`);
});

Then("Green's brief names the scenario {string}", function (s: string) {
  const brief = greenBrief(this);
  assert.ok(brief.includes(s), `Green's brief doesn't name the scenario "${s}":\n${brief}`);
});

Then("Green's second brief names the scenario {string}", function (s: string) {
  const brief = greenBrief(this, 2);
  assert.ok(brief.includes(s), `Green's second brief doesn't name the scenario "${s}":\n${brief}`);
});

Then("Green's brief doesn't name the scenario {string}", function (s: string) {
  const brief = greenBrief(this);
  assert.ok(!brief.includes(s), `Green's brief names the scenario "${s}":\n${brief}`);
});

Then("Green's brief links {string}", function (url: string) {
  const brief = greenBrief(this);
  assert.ok(brief.includes(url), `Green's brief doesn't link ${url}:\n${brief}`);
});

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

Then("Green's brief says CI named no failing scenario for the check {string}", function (check: string) {
  const brief = greenBrief(this);
  const said = sentences(brief).some((s) => namesWord(s, check)
    && /\b(no|none|didn't|did not|doesn't|does not|named nothing)\b/i.test(s) && /\b(scenarios?|tests?)\b/i.test(s));
  assert.ok(said, `Green's brief doesn't say CI named no failing scenario for the check "${check}":\n${brief}`);
});

// ---- Thens: the Definition of Done and the gate's lines ----

function dodChecksAt(world: object, label: string) {
  nextClaim(world);
  const sha = shaOf(world, label);
  return cell(world).calls.filter((x) => x.route === "/policy-results" && x.body.file === "dod" && x.body.stageId === "green" && x.body.checkedSha === sha);
}

Then("in the next claim Green checked the Definition of Done at {string}", function (label: string) {
  const stored = dodChecksAt(this, label);
  assert.ok(stored.length > 0, `in the next claim Green stored no Definition of Done results for ${label}: it stored them for ${cell(this).calls.filter((x) => x.route === "/policy-results").map((x) => `${x.body.file} at ${short(String(x.body.checkedSha))}`).join(", ") || "nothing"}`);
});

Then("in the next claim Green didn't check the Definition of Done at {string}", function (label: string) {
  assert.deepEqual(dodChecksAt(this, label).map((x) => x.body), [], `in the next claim Green checked the Definition of Done at ${label}`);
});

Then("Green's gate line for {string} passes, with a reason naming the check {string} and {string}", function (line: string, check: string, url: string) {
  if (mine(this).claim > 1) nextClaim(this);
  const c = cell(this);
  settled(c);
  const passed = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "passed").at(-1);
  assert.ok(passed, "no green attempt passed");
  const gate = (passed.body.gate ?? []) as { line?: string; status?: string; reason?: string }[];
  const v = gate.find((g) => g.line === line);
  assert.ok(v, `the passed green attempt reported no gate line for "${line}": ${JSON.stringify(passed.body.gate ?? null)}`);
  assert.equal(v.status, "passed", `Green's gate line for "${line}" ${v.status}: ${v.reason}`);
  const reason = String(v.reason ?? "");
  assert.ok(namesWord(reason, check) && reason.includes(url), `the reason for "${line}" doesn't name the check "${check}" and ${url}: ${reason}`);
});

// ---- what PBI 515's shared Thens hand over to ----

export const pbi550 = {
  active: (world: object) => (world as { pbi550?: Mine }).pbi550 !== undefined,
  /** The claim's last ending report is a stopped attempt with ciPending for the commit, and CI on it last read pending. */
  endedOnRunningCi(world: object, label: string) {
    const m = mine(world);
    const c = cell(world);
    settled(c);
    const sha = shaOf(world, label);
    const stops = c.calls.map((x, i) => ({ x, i })).filter(({ x }) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending);
    assert.ok(stops.length > 0, `the claim didn't end on running CI on ${label} (${short(sha)})`);
    const { x: stop, i } = stops.at(-1)!;
    assert.equal(stop.body.ciPending.sha, sha, `the claim ended on running CI on ${String(stop.body.ciPending.sha)}, not ${short(sha)}`);
    assert.ok(typeof stop.body.ciPending.since === "string" && !Number.isNaN(Date.parse(stop.body.ciPending.since)),
      `the stopped attempt doesn't say when the stage began waiting on CI: ${JSON.stringify(stop.body.ciPending)}`);
    const after = c.calls.slice(i + 1).filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started"));
    assert.deepEqual(after.map((x) => x.body), [], "the cell went on reporting after it ended its claim on running CI");
    const reads = m.reads.filter((r) => r.claim === m.claim && r.sha === sha);
    assert.ok(reads.length > 0, `the factory never read CI on ${short(sha)} in that claim`);
    assert.equal(reads.at(-1)!.status, "pending", `CI on ${short(sha)} wasn't still running when the claim ended: it last read ${reads.at(-1)!.status}`);
  },
  /** From the next claim's first read of CI on the commit to its last report, the clock moved no more than n minutes. */
  waitedNoMoreThan(world: object, label: string, n: number) {
    const calls = nextClaim(world).calls;
    const sha = shaOf(world, label);
    const reads = mine(world).reads.filter((r) => r.claim === 2 && r.sha === sha);
    assert.ok(reads.length > 0, `in the next claim the factory never read CI on ${short(sha)}`);
    const last = calls.filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started")).at(-1);
    assert.ok(last?.at !== undefined, "the next claim made no report");
    const waited = last.at - reads[0]!.at;
    assert.ok(waited <= n * MIN, `in the next claim the cell waited on CI for ${short(sha)} ${waited / MIN} minutes`);
  },
};
