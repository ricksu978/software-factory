// Step definitions for features/pbi-564-bug-item-not-stopped-by-base-check.feature.
//
// The scenarios run the cell engine through PBI 18's harness, with PBI 215's base commit and fake `npm`, PBI 292's
// fake CI by commit, and PBI 128's fake repo host and scripted PR reviewer. What the control plane knows about main
// reaches the cell in its context: a run for the bug item of a break that still stands has `fixesBreak: true` there
// (CellContext.fixesBreak). Every other run, including the bug item of a break since cleared and an item that only
// carries the "bug" label, has none. The break, its merge commit and an item's labels live only in these steps, since
// the cell is told nothing else about them.
//
// On top of that:
// - "Green's fix makes a new commit every time": each Green attempt writes its own content, so every fix is a commit of
//   its own and CI is asked about each.
// - "CI reports the check ... failed on every head the cell pushes": the PR's first head and each of Green's fixes fail
//   the check, each at a URL of its own.
// - The run's last message is the question its last transition carries, as the move to Failed carries what the stage
//   failed on (PBI 382). It "says Green failed after its attempts" when it holds "Green failed after" and "attempts".
// - Green's first attempt "failed on the line" when the /stage report that ended it is `failed`, and the Definition of
//   Done verdicts the cell stored for that attempt through /policy-results hold the line, failed.
import { BeforeStep, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { prepare } from "./pbi-215.steps.ts";
import { addRule, ctx as ci292, install as install292, keyOf } from "./pbi-292.steps.ts";

type Role = Parameters<typeof addRule>[1];

type Break = "none" | "stands" | "cleared";
type Ctx = { break: Break; merge: string | null; bugItem: number | null; labels: Map<number, string[]> };

function ctx(world: object): Ctx {
  const w = world as { pbi564?: Ctx };
  w.pbi564 ??= { break: "none", merge: null, bugItem: null, labels: new Map() };
  return w.pbi564;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

/** Whether the scenario is one of this feature's, so PBI 430's label step puts the label here instead of in a database. */
export const isPbi564 = (world: object): boolean => (world as { pbi564?: Ctx }).pbi564 !== undefined;

/**
 * PBI 430's `item <n> carries the "bug" label`, in a PBI 564 scenario. The cell's context carries no labels, so the step
 * checks what the label must not bring with it: the item isn't the break's bug item, and the run set up for it doesn't
 * tell the cell it fixes a break.
 */
export function bugLabel(world: object, n: number): void {
  const c = ctx(world);
  assert.notEqual(n, c.bugItem, `item ${n} is the break's bug item, not an item that only carries the "bug" label`);
  const run = cell(world);
  assert.ok(!run.context?.fixesBreak, `the run for item ${n} tells the cell it fixes the break: ${JSON.stringify(run.context)}`);
  c.labels.set(n, [...new Set([...(c.labels.get(n) ?? []), "bug"])]);
}

BeforeStep({ tags: "@pbi-564" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the cell runs") return;
  // PBI 128's "CI passes on every commit unless a scenario says otherwise", said in the Background before the run. A
  // run that resumes at address keeps PBI 18's repo host, whose PR and comments its steps set up, as PBI 215's do.
  const w = this as { pbi128Later?: boolean; pbi128?: unknown; pbi18?: CellCtx };
  if (w.pbi128Later && !w.pbi128 && w.pbi18 && w.pbi18.nextStage !== "address") pr128(this);
  install292(this);
});

// ---- the break on main ----

Given("commit {string} broke {string} and the break still stands", function (merge: string, base: string) {
  assert.equal(base, "main");
  const c = ctx(this);
  c.break = "stands";
  c.merge = merge;
});

Given("commit {string} broke {string} and the break has since been cleared", function (merge: string, base: string) {
  assert.equal(base, "main");
  const c = ctx(this);
  c.break = "cleared";
  c.merge = merge;
});

Given("no break stands on {string}", function (base: string) {
  assert.equal(base, "main");
  ctx(this).break = "none";
});

Given("the break's bug item is item {int}", function (n: number) {
  const c = ctx(this);
  assert.notEqual(c.break, "none", "no break was set up");
  c.bugItem = n;
});

/** A run for the break's bug item: the control plane says it fixes the break only while the break stands. */
function bugItemRun(world: object, n: number, nextStage: string, base: string): void {
  const c = ctx(world);
  assert.notEqual(c.break, "none", "no break was set up");
  c.bugItem = n;
  c.labels.set(n, ["bug"]);
  prepare(world, nextStage, base);
  const run = cell(world);
  run.context = { ...run.context, fixesBreak: c.break === "stands" };
}

Given("a run for the break's bug item {int} on base {string} whose scenarios were signed off", function (n: number, base: string) {
  bugItemRun(this, n, "red", base);
});

Given("the break's bug item {int} is in review on base {string} and its run resumes at address", function (n: number, base: string) {
  bugItemRun(this, n, "address", base);
});

// ---- Green and CI ----

Given("Green's fix makes a new commit every time", function () {
  const run = cell(this);
  const prev = run.agent;
  let n = 0;
  run.agent = async (a, base) => {
    const r = prev ? await prev(a, base) : await base(a);
    const judge = a.mode === "judge" || String(a.prompt).startsWith("# Definition of Done");
    if (run.stage === "green" && !judge) writeFileSync(join(a.cwd, "app.txt"), `fix ${++n}\n`);
    return r;
  };
});

Given("CI reports the check {string} failed on every head the cell pushes, failing the test {string}", function (check: string, test: string) {
  assert.ok(check.trim(), "the check has no name");
  assert.ok(test.trim(), "the failing test has no name");
  const heads: Role[] = [{ kind: "head" }, ...Array.from({ length: 20 }, (_, i): Role => ({ kind: "fix", n: i + 1 }))];
  const rules = ci292(this).rules;
  for (const role of heads) {
    // A rule an earlier step set on one of these heads would report alongside this one, so the head wouldn't fail as said.
    assert.ok(!rules.has(keyOf(role)), `an earlier step already says what CI reports on ${keyOf(role)}: ${JSON.stringify(rules.get(keyOf(role)))}`);
  }
  heads.forEach((role, i) => {
    addRule(this, role, { name: check, conclusion: "failure", url: `https://github.com/acme/widgets/actions/runs/${7200 + i}`, failingTests: [test] });
  });
  for (const role of heads) {
    const got = rules.get(keyOf(role)) ?? [];
    assert.equal(got.length, 1, `CI reports ${got.length} checks on ${keyOf(role)}`);
    assert.deepEqual([got[0].name, got[0].conclusion, got[0].failingTests], [check, "failure", [test]], `CI reports something else on ${keyOf(role)}`);
  }
});

// ---- the Thens ----

function settled(run: CellCtx): void {
  assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
}

Then("the run's last message says Green failed after its attempts", function () {
  const run = cell(this);
  settled(run);
  const t = run.calls.filter((x) => x.route === "/transition").at(-1);
  assert.ok(t, "the cell sent no transition");
  const said = String(t.body.question?.body ?? t.body.message ?? "");
  assert.match(said, /Green failed after .*attempts/i, `the run's last message doesn't say Green failed after its attempts: ${said}`);
});

Then("Green's first attempt failed on the line {string}", function (line: string) {
  const run = cell(this);
  settled(run);
  const ended = run.calls.find((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.attempt === 1 && x.body.status !== "started");
  assert.ok(ended, "Green's first attempt never ended");
  assert.equal(ended.body.status, "failed", `Green's first attempt ended ${ended.body.status}`);
  const verdicts = run.calls
    .filter((x) => x.route === "/policy-results" && x.body.file === "dod" && x.body.stageId === "green" && x.body.attempt === 1)
    .flatMap((x) => (x.body.verdicts ?? []) as { criterion: string; status: string }[]);
  assert.ok(verdicts.some((v) => v.criterion === line && v.status === "failed"),
    `Green's first attempt didn't fail on the line "${line}": ${JSON.stringify(verdicts)}`);
});
