// Step definitions for features/pbi-680-self-review-after-hand-back-names-where-suite-passed.feature.
//
// Every scenario runs PBI 389's harness: PBI 18's engine in a real temporary git repo cloned from a bare origin, with a
// fake `npm` on PATH that logs each run, the repo's `bdd.run`, `commands.test` and `commands.lint` as the Background
// gives them, and the Definition of Done's lines as the scenario gives them. PBI 389's steps own the words they share
// with that feature, such as "Green's gate passed at ..." without "in an earlier claim", and every "the self-reviewer's
// brief ..." Then they already had. In a @pbi-680 scenario they read the PBI 389 context this file's Before sets up.
//
// The commits the feature names, such as "c0ffee1" and "beef002", are labels for real commits, as in PBI 389.
//
// "The factory claims the run and its cell runs self-review" is the claim that follows the hand-back. The claim before
// it is set up first:
//
// - "Green's gate passed at <c> ... in an earlier claim" is a real first claim. The cell runs from Green, whose scripted
//   agent makes the commit <c>, and whose gate passes there. A drain is set once Green passes, so the claim hands the run
//   back at the stage boundary, and the item goes back to Queued with its run resuming from self-review, as PBI 301's
//   restart and PBI 423's endState and resumesFrom read it. "Handed back after self-review's first round, with no new
//   commit" and "during self-review" are that same claim, whose self-review attempt the run records: the next claim's
//   context counts one self-review attempt. "A self-review fix was committed as <f> after that gate run" is a commit <f>
//   that lands on the item's branch on origin after the first claim, as self-review's fix pass pushes it.
// - "Green's gate failed at <c> with N scenarios passed and M failed in an earlier claim" is a real first claim too. The
//   cell runs from Green, whose scripted agent makes the commit <c>, and the gate's report there holds N passing
//   scenarios and M failing ones, with `bdd.run` exiting 1. A drain is set once Green starts, so after that failed
//   attempt, with a retry left, the claim hands the run back at the attempt boundary (PBI 393). That boundary pushes
//   nothing, so the step pushes <c> to the item's branch on origin, where the next claim finds it.
// - "No gate run passed at <c> in any claim" leaves no gate run for the cell API to hand on: the commit <c> is made on
//   the item's branch, and pushed, with no first claim.
//
// The next claim is a fresh clone of the item's branch, from self-review, as PBI 423's next claim is. Its context is what
// the cell API hands it from the earlier claim's calls: the highest attempt per stage, and (PBI 680) as `gateRuns` each
// gate run the cell API keeps from those `/stage` reports, by its own rule (keptGateRun), oldest first. The
// next claim ends at the stage boundary after self-review, under a drain too, so no PR opens.
//
// CI is the cell API's `GET /ci-checks`: the checks the scenario reports on a commit, by label, or null for a commit CI
// hasn't reported on. "No CI check has passed on <c>" leaves no passed check on <c>.
//
// "The self-reviewer's brief" is the prompt of the factory-self-reviewer call in the claim that ran self-review last.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { CiCheck } from "../../src/adapters/types.ts";
import { gateNote } from "../../src/cell/engine.ts";
import { keptGateRun } from "../../src/control/cell-api.ts";
import { endState, resumesFrom, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { pbi850 } from "../support/pbi-850-handover.ts";
import { commitAs, fullSuite, mine as ctx389, prepare, sentences, sha, start as start389, theBrief } from "./pbi-389.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 180_000 };

type Mine = {
  /** The earlier claim's gate at the commit labelled `label`, or that no gate passed there. */
  earlier: { kind: "passed" | "failed" | "none"; label: string } | null;
  handBack: "before" | "after-first-round" | "during" | null;
  /** The label of a self-review fix that landed on the branch after the earlier claim's gate run. */
  fixLabel: string | null;
  branchAt: string | null;
  /** The checks CI reported, by the label of the commit they're on. */
  ci: Map<string, CiCheck[]>;
  /** The stage whose pass sets a drain, so the claim ends at the boundary after it, or whose start sets one, so the
   *  claim ends at the boundary after its first failed attempt. */
  drainAfter: { stageId: string; once: "passed" | "started" } | null;
};

function mine(world: object): Mine {
  const w = world as { pbi680?: Mine };
  assert.ok(w.pbi680, "this isn't a PBI 680 scenario");
  return w.pbi680;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

Before({ tags: "@pbi-680" }, function () {
  start389(this);
  (this as { pbi680?: Mine }).pbi680 = { earlier: null, handBack: null, fixLabel: null, branchAt: null, ci: new Map(), drainAfter: null };
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function report(world: object, name: string, label: string, url: string, conclusion: CiCheck["conclusion"]) {
  const m = mine(world);
  const on = (m.ci.get(label) ?? []).filter((x) => x.name !== name);
  on.push({ name, conclusion, url, completedAt: new Date(Date.now() - 5 * 60_000).toISOString() });
  m.ci.set(label, on);
}

// ---- the functions PBI 229's and PBI 389's shared steps hand over to ----

export const pbi680 = {
  active: (world: object) => (world as { pbi680?: Mine }).pbi680 !== undefined,
  reported(world: object, name: string, label: string, url: string, conclusion: CiCheck["conclusion"]) {
    report(world, name, label, url, conclusion);
  },
  unreported(world: object, name: string, label: string) {
    const m = mine(world);
    const on = (m.ci.get(label) ?? []).filter((x) => x.name !== name);
    if (on.length) m.ci.set(label, on);
    else m.ci.delete(label);
  },
};

// ---- Given: the earlier claim ----

Given(/^Green's gate passed at "([^"]+)" with (\d+) scenarios passed and none failed in an earlier claim$/, function (label: string, n: string) {
  const m389 = ctx389(this);
  m389.greenLabel = label;
  m389.passed = Number(n);
  mine(this).earlier = { kind: "passed", label };
});

Given(/^Green's gate failed at "([^"]+)" with (\d+) scenarios passed and (\d+) failed in an earlier claim$/, function (label: string, passed: string, failed: string) {
  const m389 = ctx389(this);
  m389.greenLabel = label;
  m389.passed = Number(passed);
  m389.failed = Number(failed);
  assert.ok(m389.failed > 0, "a gate that failed fails at least one scenario");
  mine(this).earlier = { kind: "failed", label };
});

Given("no gate run passed at {string} in any claim", function (label: string) {
  mine(this).earlier = { kind: "none", label };
});

Given("that claim handed the run back before self-review", function () {
  mine(this).handBack = "before";
});

Given("that claim handed the run back after self-review's first round, with no new commit", function () {
  mine(this).handBack = "after-first-round";
});

Given("that claim handed the run back during self-review", function () {
  mine(this).handBack = "during";
});

Given("a self-review fix was committed as {string} after that gate run", function (label: string) {
  mine(this).fixLabel = label;
});

Given("the run's branch is at {string}", function (label: string) {
  if (pbi850.active(this)) return pbi850.branchAt(this, label);
  mine(this).branchAt = label;
});

// ---- Given: CI ----

Given(/^CI reports the check "([^"]+)" (is pending|cancelled) on "([^"]+)" at "([^"]+)"$/, function (name: string, state: string, label: string, url: string) {
  report(this, name, label, url, state === "is pending" ? "pending" : "cancelled");
});

Given("no CI check has passed on {string}", function (label: string) {
  const m = mine(this);
  const on = (m.ci.get(label) ?? []).filter((x) => x.conclusion !== "success");
  if (on.length) m.ci.set(label, on);
  else m.ci.delete(label);
});

// ---- When ----

/** The fake cell API's lease, which sets a drain once a `/stage` report of `drainAfter` was sent, and its CI by commit. */
export function wire(world: object): void {
  const m = mine(world);
  const m389 = ctx389(world);
  const c = cell(world);
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {} });
      const d = m.drainAfter;
      const drain = d !== null && c.calls.some((x) => x.route === "/stage" && x.body.stageId === d.stageId && x.body.status === d.once);
      return { stop: false, ...(drain ? { restarting: true } : {}) };
    },
    async release() { c.calls.push({ route: "/release", body: {} }); },
    async ciChecks(at: string) {
      c.calls.push({ route: "/ci-checks", body: { sha: at } });
      for (const [label, checks] of m.ci) if (m389.labels.get(label) === at) return checks;
      return null;
    },
  };
}

function attemptsOf(calls: CellCtx["calls"]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of calls) {
    if (x.route === "/stage" && x.body.status === "started") out[x.body.stageId] = Math.max(out[x.body.stageId] ?? 0, Number(x.body.attempt ?? 0));
  }
  return out;
}

When("the factory claims the run and its cell runs self-review", LONG, async function () {
  await claimAgain(this, true);
});

/**
 * The earlier claim, then the next claim from self-review. With `drainAfterSelfReview`, the next claim ends at the
 * boundary after self-review, so no PR opens; without it (PBI 827), it goes on through open-pr to the PR review.
 */
export async function claimAgain(world: object, drainAfterSelfReview: boolean): Promise<void> {
  const m = mine(world);
  const m389 = ctx389(world);
  const c = cell(world);
  assert.ok(m.earlier, "the scenario said nothing of a gate run before this claim");
  prepare(world);
  wire(world);

  let earlierCalls: CellCtx["calls"] = [];
  let attempts: Record<string, number> = { red: 1, green: 1 };
  if (m.earlier.kind === "passed") {
    // The earlier claim: Green from its start, handed back under a drain at the boundary after Green passes.
    m.drainAfter = { stageId: "green", once: "passed" };
    await runTheCell(world);
    assert.equal(c.error, null, `the earlier claim failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
    const state = endState(c);
    const at = resumesFrom(world);
    assert.ok(state === "Queued" && at === "self-review", `the earlier claim left the item ${state}, its run resuming from ${at}`);
    earlierCalls = c.calls;
    attempts = attemptsOf(c.calls);
    if (m.handBack === "after-first-round" || m.handBack === "during") attempts["self-review"] = Math.max(attempts["self-review"] ?? 0, 1);
  } else if (m.earlier.kind === "failed") {
    // The earlier claim: Green from its start, whose gate fails at <c>, handed back under a drain at the attempt boundary.
    m.drainAfter = { stageId: "green", once: "started" };
    await runTheCell(world);
    assert.equal(c.error, null, `the earlier claim failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
    const state = endState(c);
    assert.equal(state, "Queued", `the earlier claim left the item ${state}, not handed back`);
    const green = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started");
    assert.deepEqual(green.map((x) => x.body.status), ["failed"], `Green's attempts in the earlier claim ended ${JSON.stringify(green.map((x) => x.body.status))}`);
    const head = git(c.dir, "rev-parse", "HEAD");
    assert.equal(head, sha(m389, m.earlier.label), `the earlier claim's gate didn't run at ${m.earlier.label}`);
    git(c.dir, "push", "-q", "origin", BRANCH);
    earlierCalls = c.calls;
    attempts = { ...attempts, ...attemptsOf(c.calls) };
  } else {
    commitAs(m389, c.dir, m.earlier.label, `${m.earlier.label}\n`);
    git(c.dir, "push", "-q", "origin", BRANCH);
  }
  if (m.fixLabel) {
    commitAs(m389, c.dir, m.fixLabel, "fixed\n");
    git(c.dir, "push", "-q", "origin", BRANCH);
  }

  // The next claim: a fresh clone of the item's branch, from self-review.
  const dir = join(c.root, "work-next");
  git(c.root, "clone", "-q", "-b", BRANCH, c.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  const head = git(dir, "rev-parse", "HEAD");
  if (m.branchAt) assert.equal(head, sha(m389, m.branchAt), `the run's branch isn't at ${m.branchAt}`);
  // The gate runs the cell API keeps from the earlier claim's /stage reports, by its own rule, oldest first.
  const gateRuns = earlierCalls.filter((x) => x.route === "/stage").map((x) => keptGateRun(String(x.body.status), x.body.gateRun)).filter((g) => g !== null);
  Object.assign(c, {
    dir, nextStage: "self-review", decision: null, calls: [], agentCalls: [], stage: "", prBodies: [], result: null, error: null,
    earlierCalls, startHead: head, leaseAnswers: [],
  });
  c.context = { ...c.context, stageAttempts: attempts, gateRuns };
  m.drainAfter = drainAfterSelfReview ? { stageId: "self-review", once: "passed" } : null;
  await runTheCell(world);
}

// ---- Then: the self-reviewer's brief ----

Then("the self-reviewer's brief says the full suite passed in the CI check {string} at {string}", function (name: string, label: string) {
  const short = sha(ctx389(this), label).slice(0, 7);
  const b = theBrief(this);
  const check = new RegExp(`(^|[^\\w-])${name.replace(/[-.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`);
  assert.ok(sentences(b).some((s) => fullSuite.test(s) && /\bpassed\b/i.test(s) && /\bCI\b/.test(s) && /\bcheck\b/i.test(s) && check.test(s) && s.includes(short)),
    `the brief doesn't say the full suite passed in the CI check "${name}" at ${label} (${short}):\n${b}`);
});

Then("the self-reviewer's brief names {string}", function (text: string) {
  const b = theBrief(this);
  assert.ok(b.includes(text), `the brief doesn't name ${text}:\n${b}`);
});

Then("the self-reviewer's brief doesn't name {string}", function (text: string) {
  const b = theBrief(this);
  assert.ok(!b.includes(text), `the brief names ${text}:\n${b}`);
});

Then("the self-reviewer's brief says the Definition of Done check will run the full suite", function () {
  const b = theBrief(this);
  assert.ok(sentences(b).some((s) => fullSuite.test(s) && /\bDefinition of Done check\b/i.test(s) && /\b(will run|runs)\b/i.test(s)),
    `the brief doesn't say the Definition of Done check will run the full suite:\n${b}`);
});

Then("the self-reviewer's brief's note on Green's gate is the note #389 wrote for the gate run at {string}", function (label: string) {
  const m389 = ctx389(this);
  const note = gateNote({ sha: sha(m389, label), commands: [m389.bddRun, m389.test, m389.lint], passed: m389.passed, failed: 0 }, "@pbi-482");
  assert.ok(note, "#389's note is empty for a gate run");
  const b = theBrief(this);
  assert.ok(b.includes(note), `the brief's note on Green's gate isn't #389's:\n--- expected ---\n${note}\n--- brief ---\n${b}`);
});
