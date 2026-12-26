// Step definitions for features/pbi-1209-no-test-depends-on-machine-load.feature.
//
// The guard scenarios run #783's guard, `elapsedGuard` from src/bdd/elapsed-guard.ts, over a scratch repo written to a
// temp directory, with #783's steps (pbi-783.steps.ts): its scratch repo, "the scratch repo's allowlist is empty",
// "the guard test runs over the scratch repo", "the guard test fails" and "passes", and "it names <file> at line <n>"
// and "it names <file>". On top of them:
// - A unit test "has, on line <n>, the code <c>": the scratch repo's file holds <c> on line <n>, and filler lines
//   that say nothing around it, line 1 an import of node:test. A step definition file's are #783's.
// - The allowlist is the JSON file ALLOWLIST_FILE names, from a file's path to `{ checks, reason }`: the number of
//   breaks of the rule it may hold, and the reason, here always "a practice entry". Each step that lets a file hold some
//   adds that file to what the allowlist already holds.
// - A file "holds <n> short waits, each giving up after 10 seconds": lines 10 on are `const deadline<i> = Date.now() +
//   10_000;`. It "holds <n> comparisons of a clock difference with an upper limit": lines 10 on assert
//   `Date.now() - started` below a limit. It "also holds 1 fixed sleep followed by an assertion": lines 50 and 51 are
//   `await sleep(500);` and `assert.equal(world.calls, 1);`.
// - "It doesn't name <file> at line <n>": no finding names that file at that line.
// - "It says to give up after 60 seconds or more, or to wait on a fake clock, in place of the short wait": the guard has
//   a finding, and each finding with a line says "60 seconds" and "fake clock".
// - "It says the file holds 3 breaks of the rule where its allowlist lets it hold 2": a finding mentions the allowlist
//   and says 3 before 2.
//
// The brief scenarios run PBI 18's engine harness. Each, but the Green after a CI failure, runs on #1091's cell
// (pbi-1091.steps.ts), which this file's Before puts the scenario on with Red and Green among the stages it runs, so
// PBI 173's "the cell runs the <stage> stage", PBI 358's and PBI 500's steps, and #1091's PR review steps reach it.
// The Green after a CI failure runs on PBI 550's harness (pbi-550.steps.ts), as #958's same scenario does: a run for
// item 482 whose scenarios were signed off, with the repo's commands #958's Background gives, and PBI 128's fake repo
// host passing CI on any commit no step names.
// - Specify's brief is #1091's: each call the engine makes at the specify stage with no named agent, not the readiness
//   judge's. Red's is each call at the red stage with no named agent and not a judge's. Green's is each such call at
//   the green stage, not the Definition of Done check's; after a CI failure, the next claim's, as PBI 550 reads it.
//   The self-reviewer's and PR reviewer's briefs are #1091's.
// - A brief "says" something when one block of it, a bullet or a paragraph between blank lines, outside fenced blocks,
//   says it, as #1091 reads a brief.
// - "No test's result may depend on how busy the machine is": one block names a test, the machine and how busy it is
//   ("busy"), and says "no", "not" or "never" or the like.
// - "To use a fake clock, or a count of the work in flight, in place of a time check": one block says "fake clock",
//   "in flight", and "time".
// - "A test whose result depends on how busy the machine is is a finding": one block says "finding", names a test, the
//   machine and how busy it is.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ALLOWLIST_FILE, type GuardResult } from "../../src/bdd/elapsed-guard.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { enterCell, prReviewerBriefs, saysIn, selfReviewerBriefs, specifyBriefs } from "./pbi-1091.steps.ts";
import { nextClaim } from "./pbi-423.steps.ts";
import { enter550, m389, mine as p550 } from "./pbi-550.steps.ts";
import { guard, scratch, show, stepsCode, writeLines } from "./pbi-783.steps.ts";

const re = (s: string) => new RegExp(`^${s}$`);
type Table = { hashes(): Record<string, string>[] };

// ---- which harness a scenario runs on ----

const GREEN_AFTER_CI = "the next claim's cell runs from green";
const RUNS_A_CELL = /\bcell\b.*\bruns?\b|\bclaims item\b/;

Before({ tags: "@pbi-1209" }, function ({ pickle }) {
  const steps = pickle.steps.map((s) => s.text);
  if (steps.includes(GREEN_AFTER_CI)) {
    enter550(this);
    setUp(this, "red", true);
    const p = m389(this);
    p.bddRun = 'npm run bdd -- --tags "not @local"';
    p.test = "npm test";
    p.lint = "npm run lint";
    pr128(this);
    return;
  }
  if (steps.some((s) => RUNS_A_CELL.test(s))) enterCell(this, ["specify", "red", "green", "self-review"]);
});

// ---- the scratch repo ----

const unitFiller = (n: number) => (n === 1 ? `import { test } from "node:test";` : `// practice line ${n}`);

/** Writes `lines`, by number, into the scratch repo's unit test or step definition file at `path`. */
function code(world: object, path: string, lines: Map<number, string>): void {
  if (path.startsWith("features/steps/")) stepsCode(world, path, lines);
  else writeLines(world, path, lines, unitFiller);
}

const rows = (table: Table) => new Map(table.hashes().map((r) => [Number(r.line), r.code!]));

Given(re(`(?:a scratch repo whose|the scratch repo's) unit test "([^"]+)" has, on line (\\d+), the code "(.+)"`), function (path: string, n: string, c: string) {
  code(this, path, new Map([[Number(n), c]]));
});

Given(re(`(?:a scratch repo whose|the scratch repo's) (?:unit test|step definition file) "([^"]+)" has:`), function (path: string, table: Table) {
  code(this, path, rows(table));
});

function allowMore(world: object, path: string, checks: number): void {
  const file = join(scratch(world), ALLOWLIST_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const had = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : {};
  had[path] = { checks, reason: "a practice entry" };
  writeFileSync(file, `${JSON.stringify(had, null, 2)}\n`);
}

Given(re(`(?:a scratch repo whose|the scratch repo's) allowlist lets "([^"]+)" hold (\\d+) breaks? of the rule`), function (path: string, n: string) {
  allowMore(this, path, Number(n));
});

Given(re(`the scratch repo's (?:step definitions|unit test) "([^"]+)" holds? (\\d+) short waits, each giving up after 10 seconds`), function (path: string, n: string) {
  const lines = new Map<number, string>();
  for (let i = 0; i < Number(n); i++) lines.set(10 + i, `const deadline${i} = Date.now() + 10_000;`);
  code(this, path, lines);
});

Given(re(`the scratch repo's (?:step definitions|unit test) "([^"]+)" holds? (\\d+) comparisons of a clock difference with an upper limit`), function (path: string, n: string) {
  const lines = new Map<number, string>();
  for (let i = 0; i < Number(n); i++) lines.set(10 + i, `assert.ok(Date.now() - started < ${2_000 + i});`);
  code(this, path, lines);
});

Given(re(`the scratch repo's step definitions "([^"]+)" also hold 1 fixed sleep followed by an assertion`), function (path: string) {
  code(this, path, new Map([[50, "await sleep(500);"], [51, "assert.equal(world.calls, 1);"]]));
});

// ---- what the guard says ----

Then(re(`it doesn't name "([^"]+)" at line (\\d+)`), function (path: string, n: string) {
  const g: GuardResult = guard(this);
  assert.ok(!g.findings.some((f) => f.file === path && f.line === Number(n)), `the guard names ${path} at line ${n}:\n${show(g)}`);
});

Then("it says to give up after 60 seconds or more, or to wait on a fake clock, in place of the short wait", function () {
  const g = guard(this);
  assert.ok(g.findings.length > 0, `the guard has no findings:\n${show(g)}`);
  const bad = g.findings.filter((f) => f.line !== undefined && (!/\b60 seconds\b/i.test(f.message) || !/\bfake clock\b/i.test(f.message)));
  assert.deepEqual(bad.map((f) => `${f.file}:${f.line}: ${f.message}`), [], "findings that don't say to give up after 60 seconds or more, or to wait on a fake clock");
});

Then(re(`it says the file holds (\\d+) breaks of the rule where its allowlist lets it hold (\\d+)`), function (got: string, may: string) {
  const g = guard(this);
  const says = new RegExp(`\\b${got}\\b[^]*\\b${may}\\b`);
  assert.ok(g.findings.some((f) => says.test(f.message) && /allowlist/i.test(f.message)),
    `no finding says the file holds ${got} breaks of the rule where its allowlist lets it hold ${may}:\n${show(g)}`);
});

// ---- the briefs ----

function cell(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const failed = (c: CellCtx) => (c.error ? `: ${c.error instanceof Error ? c.error.stack : String(c.error)}` : "");

function redBriefs(world: object): string[] {
  const c = cell(world);
  const briefs = c.agentCalls.filter((a) => a.stage === "red" && !a.agent && a.mode !== "judge").map((a) => a.prompt);
  assert.ok(briefs.length > 0, `Red's agent never ran${failed(c)}`);
  return briefs;
}

function greenBriefs(world: object): string[] {
  const w = world as { pbi550?: unknown };
  if (w.pbi550 && p550(world).claim > 1) nextClaim(world);
  const c = cell(world);
  const briefs = c.agentCalls.filter((a) => a.stage === "green" && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done")).map((a) => a.prompt);
  assert.ok(briefs.length > 0, `Green's agent never ran${failed(c)}`);
  return briefs;
}

const BRIEFS: Record<string, (w: object) => string[]> = { Specify: specifyBriefs, Red: redBriefs, Green: greenBriefs };

const NEG = /\b(no|not|never|may not|must not|mustn't|cannot|can't|don't|doesn't)\b/i;
const TEST = /\btests?\b/i;
const MACHINE = /\bmachine\b/i;
const BUSY = /\bbusy\b/i;

Then(/^(Specify|Red|Green)'s brief says no test's result may depend on how busy the machine is$/, function (who: string) {
  for (const b of BRIEFS[who]!(this)) saysIn(b, `${who}'s brief`, "no test's result may depend on how busy the machine is", TEST, MACHINE, BUSY, NEG);
});

Then(/^(Specify|Red|Green)'s brief says to use a fake clock, or a count of the work in flight, in place of a time check$/, function (who: string) {
  for (const b of BRIEFS[who]!(this)) {
    saysIn(b, `${who}'s brief`, "to use a fake clock, or a count of the work in flight, in place of a time check", /\bfake clock\b/i, /\bin flight\b/i, /\btime\b/i);
  }
});

const FINDING = /\bfinding\b/i;

function machineLoadFinding(briefs: string[], who: string): void {
  for (const b of briefs) saysIn(b, who, "a test whose result depends on how busy the machine is is a finding", FINDING, TEST, MACHINE, BUSY);
}

Then("the self-reviewer's brief says a test whose result depends on how busy the machine is is a finding", function () {
  machineLoadFinding(selfReviewerBriefs(this), "the self-reviewer's brief");
});

Then("the self-reviewer's brief in each round says a test whose result depends on how busy the machine is is a finding", function () {
  const briefs = selfReviewerBriefs(this);
  assert.ok(briefs.length >= 2, `the self-reviewer ran ${briefs.length} round(s), not two`);
  machineLoadFinding(briefs, "the self-reviewer's brief");
});

Then("the PR reviewer's brief says a test whose result depends on how busy the machine is is a finding", function () {
  machineLoadFinding(prReviewerBriefs(this), "the PR reviewer's brief");
});
