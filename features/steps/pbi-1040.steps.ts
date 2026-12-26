// Step definitions for the cell scenarios of features/pbi-1040-person-cancelled-ci-ends-claim.feature. The scheduler's
// @db scenarios are in pbi-1040-db.steps.ts.
//
// Every scenario runs the engine through PBI 18's harness as PBI 515's cell scenarios do: PBI 128's fake repo host, PR
// reviewer and PR addresser, PBI 130's person's thread, PBI 292's CI by commit and by check, PBI 233's re-runs, PBI
// 423's cancelled runs (read through the real GitHub repo host, ci-reading.ts) and next claim, and PBI 515's fake clock
// and running checks, all put on the run just before each claim runs. On top of them:
//
// - A person's cancelled run. "A person cancelled the check <c> on <commit>" gives the check the conclusion `cancelled`
//   on that commit, through PBI 292's rules, so `/checks` answers `cancelled` and `/ci-checks` names the check as
//   cancelled. When it was cancelled is the check's `completedAt` in `/ci-checks`, as GitHub's check run gives it:
//   "<n> minutes before <stage> reads CI on it" is n minutes before the clock at the factory's first read of CI on the
//   commit, and "<n> minutes (hours) ago" n minutes (hours) before the clock when the step runs. The branch still points
//   at the commit: no person's push is planned ("nothing was pushed to the item's branch after <commit>").
// - "CI on <commit> is re-run and passes" between claims: the cancelled check passes on the commit, at a new URL.
// - "An earlier claim of <stage> pushed <commit>, and its cell died before it read CI on it": that claim runs, and at its
//   first read of CI on the commit the cell API fences it (LeaseLost), so it makes no further call, as a dead cell
//   makes none. The lease runs out and the item goes back to Queued at that stage: PBI 423's next claim runs from it
//   with no `ciWait`, since no attempt ended.
// - "<stage> began waiting on CI for <commit> 70 minutes ago and ended its claim while CI on it was still running" runs
//   PBI 515's first claim with the check "ci" running on the commit, and moves the clock to 70 minutes after that
//   claim's first read of CI on it.
//
// What the Thens read:
// - The item "moves to Queued", "the item's run resumes from" and the retries are PBI 18's, 423's and 515's: a claim
//   that ends on a person's cancelled run reports its attempt `stopped` with `ciPending`, as one that ends on pending CI
//   does, so the cell API sends the item back to Queued at that stage through `ci_pending`.
// - The cell "didn't wait inside its claim for CI on <commit>" when the claim read CI on the commit, and the fake clock
//   didn't move from its first read of CI on the commit to its last read of it, nor to the claim's last report. A wait
//   between reads sleeps, which moves the fake clock.
// - The cancelled-run question is the claim's last transition, `blocked`, whose question says CI on the commit was
//   cancelled and names the commit, and doesn't say CI stayed pending.
// - "After the first claim" reads where the first claim left the item, as it stood when the next claim began.
//
// Given and When only set up and record. Every assertion is in a Then.
import { BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CiCheck } from "../../src/adapters/types.ts";
import { LeaseLost } from "../../src/cell/api-client.ts";
import { endState, resumesFrom, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { addRule, checksAt, ctx as ci292, keyOf, settled, shaOf } from "./pbi-292.steps.ts";
import { cellDied, nextClaim, runNextClaim } from "./pbi-423.steps.ts";
import { beginNextClaim, minutesAfter, mine as mine515, pbi515, prepare as prepare515, RUNNING_URL, setRunning } from "./pbi-515.steps.ts";

const LONG = { timeout: 180_000 };
const MIN = 60_000;
const HOUR = 60 * MIN;
const CANCELLED_URL = "https://github.com/acme/widgets/actions/runs/7201";
/** A question that says CI stayed pending, as the pending-CI question does (src/cell/ci-cap.ts). */
const PENDING_CI = /\bCI\b[^.]*\b(stayed|still|was) pending\b|pending for \d+ minutes/i;
const CANCELLED = /\bcancell?ed\b/i;

type Call = CellCtx["calls"][number];
type Cancel = {
  label: string;
  check: string;
  /** Minutes before the factory's first read of CI on the commit, when the cancel is timed by that read. */
  beforeRead: number | null;
  /** When the run was cancelled, on the fake clock, once known. */
  at: number | null;
};
type FirstEnd = { calls: Call[]; state: string; resumes: string };
type Mine = {
  cancels: Cancel[];
  /** The commit at whose first read of CI the first claim's cell dies. */
  diesAt: string | null;
  /** Where the first claim left the item, as it stood when the next claim began. */
  firstEnd: FirstEnd | null;
  /** The reads of CI on a commit a person cancelled a run on, over the scenario. */
  cancelledReads: number;
};

function mine(world: object): Mine {
  const w = world as { pbi1040?: Mine };
  w.pbi1040 ??= { cancels: [], diesAt: null, firstEnd: null, cancelledReads: 0 };
  return w.pbi1040;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);

// ---- the cancelled run, laid over the harness's CI ----

/** Times each cancel that waits on the factory's first read of CI on `sha`, by the clock now. */
function timeCancels(world: object, sha: string) {
  const t = mine515(world).t;
  for (const c of mine(world).cancels) {
    if (c.at === null && c.beforeRead !== null && pbi515.shaNow(world, c.label) === sha) c.at = t - c.beforeRead * MIN;
  }
}

/** The check list with each cancelled check a person cancelled on `sha` stamped with when it was cancelled. */
function stampCancels(world: object, sha: string, list: CiCheck[]): CiCheck[] {
  const mineNow = mine(world).cancels.filter((c) => c.at !== null && pbi515.shaNow(world, c.label) === sha);
  if (!mineNow.length) return list;
  return list.map((x) => {
    const c = mineNow.find((m) => m.check === x.name);
    return c && x.conclusion === "cancelled" ? { ...x, completedAt: new Date(c.at!).toISOString() } : x;
  });
}

const WRAPPED = Symbol("pbi1040");
/** A safety stop, as PBI 515's for running checks: an hour of reads a minute apart, and more, fits under it. */
const MAX_CANCELLED_READS = 300;

/**
 * PBI 233's and PBI 292's CI stop the cell after 40 reads in a run, which a cell waiting out the hour on a cancelled run
 * passes. A read of a commit a person cancelled a run on counts here instead, under this file's own safety stop.
 */
function refund(world: object, sha: string) {
  const m = mine(world);
  if (!m.cancels.some((c) => pbi515.shaNow(world, c.label) === sha)) return;
  m.cancelledReads++;
  if (m.cancelledReads > MAX_CANCELLED_READS) throw new Error(`CI on ${short(sha)} was read ${m.cancelledReads} times while its run stood cancelled: the cell never stopped waiting`);
  for (const k of ["pbi233", "pbi292"] as const) {
    const c = (world as Record<string, { reads: number } | undefined>)[k];
    if (c && c.reads > 0) c.reads--;
  }
}

/** Puts the cancels' times and the cell's death on the run, over the CI PBI 515's prepare left there. */
function wrap(world: object) {
  const m = mine(world);
  const run = cell(world);
  type Checks = ((sha: string) => Promise<unknown>) & { [WRAPPED]?: boolean };
  const inner = run.checks as unknown as Checks;
  if (inner && !inner[WRAPPED]) {
    const outer: Checks = async (sha: string) => {
      checksAt(world, sha); // gives the commit its PBI 292 role the first time CI is asked about it
      if (m.diesAt !== null && mine515(world).claim === 1 && pbi515.shaNow(world, m.diesAt) === sha) {
        throw new LeaseLost(`the cell died before it read CI on ${short(sha)}`);
      }
      timeCancels(world, sha);
      const answer = await inner(sha);
      refund(world, sha);
      return answer;
    };
    outer[WRAPPED] = true;
    run.checks = outer as unknown as CellCtx["checks"];
  }
  type Named = ((sha: string, ...rest: unknown[]) => Promise<CiCheck[]>) & { [WRAPPED]?: boolean };
  const prevCi = run.apiExtra?.ciChecks as Named | undefined;
  if (prevCi && !prevCi[WRAPPED]) {
    const ciChecks: Named = async (sha: string, ...rest: unknown[]) => {
      checksAt(world, sha);
      timeCancels(world, sha);
      return stampCancels(world, sha, await prevCi(sha, ...rest));
    };
    ciChecks[WRAPPED] = true;
    run.apiExtra = { ...run.apiExtra, ciChecks };
  }
}

function ready(world: object) {
  prepare515(world);
  wrap(world);
}

/** Keeps where the first claim left the item, then readies the next claim on the same CI and clock. */
function readyNext(world: object) {
  const run = cell(world);
  const m = mine(world);
  if (m.firstEnd === null) {
    let state: string;
    let resumes: string;
    try { state = endState(run); } catch (e) { state = `none (${e instanceof Error ? e.message : String(e)})`; }
    try { resumes = resumesFrom(world); } catch (e) { resumes = `none (${e instanceof Error ? e.message : String(e)})`; }
    m.firstEnd = { calls: run.calls, state, resumes };
  }
  beginNextClaim(world);
  wrap(world);
}

BeforeStep({ tags: "@pbi-1040" }, function ({ pickleStep }) {
  if (!(this as { pbi18?: unknown }).pbi18) return;
  const text = pickleStep.text;
  if (text === "the cell runs") return ready(this);
  if (text.startsWith("the next claim's cell runs from")) return readyNext(this);
});

// ---- Givens: the commits ----

function headIs(world: object, label: string) {
  const roles = ci292(world).roles;
  const known = roles.get(label);
  assert.ok(!known || known.kind === "head", `"${label}" already labels another commit: ${JSON.stringify(known)}`);
  roles.set(label, { kind: "head" });
}

/** As PBI 292's "address pushes the commit": origin's main moves on, so the claim's base merge gives address a commit to push. */
function addressPushes(world: object, label: string) {
  const run = cell(world);
  ci292(world).roles.set(label, { kind: "address" });
  const tmp = mkdtempSync(join(run.root, "main-"));
  git(run.root, "clone", "-q", "-b", "main", run.origin, tmp);
  git(tmp, "config", "user.email", "seed@example.com");
  git(tmp, "config", "user.name", "seed");
  writeFileSync(join(tmp, "base.txt"), "moved on\n");
  git(tmp, "add", "-A");
  git(tmp, "commit", "-q", "-m", "main moves on");
  git(tmp, "push", "-q", "origin", "main");
}

/** Runs an earlier claim whose cell dies at its first read of CI on the commit `label` names. */
async function diedClaim(world: object, label: string) {
  mine(world).diesAt = label;
  pr128(world);
  ready(world);
  await runTheCell(world);
  cellDied(world);
}

Given("an earlier claim of open-pr pushed the PR's first head {string}, and its cell died before it read CI on it", LONG, async function (label: string) {
  headIs(this, label);
  await diedClaim(this, label);
});

Given("an earlier claim of address pushed the commit {string}, and its cell died before it read CI on it", LONG, async function (label: string) {
  addressPushes(this, label);
  await diedClaim(this, label);
});

Given("open-pr began waiting on CI for the PR's first head {string} {int} minutes ago and ended its claim while CI on it was still running", LONG,
  async function (label: string, minutes: number) {
    headIs(this, label);
    setRunning(this, label, [["ci", RUNNING_URL]]);
    pr128(this);
    ready(this);
    await runTheCell(this);
    minutesAfter(this, label, minutes);
  });

// ---- Givens: the cancelled run ----

function cancel(world: object, check: string, label: string, url: string, beforeRead: number | null, at: number | null) {
  const role = ci292(world).roles.get(label);
  assert.ok(role, `no commit is labelled "${label}"`);
  addRule(world, role, { name: check, conclusion: "cancelled", url, failingTests: [] });
  mine(world).cancels.push({ label, check, beforeRead, at });
}

Given(/^a person cancelled the check "([^"]+)" on "([^"]+)" (\d+) minutes before (?:open-pr|address|pr-review) reads CI on it$/, function (check: string, label: string, n: string) {
  cancel(this, check, label, CANCELLED_URL, Number(n), null);
});

Given(/^a person cancelled the check "([^"]+)" on "([^"]+)" (\d+) (minutes?|hours?) ago$/, function (check: string, label: string, n: string, unit: string) {
  const ms = Number(n) * (unit.startsWith("hour") ? HOUR : MIN);
  cancel(this, check, label, CANCELLED_URL, null, mine515(this).t - ms);
});

Given("these checks report on {string} when open-pr reads CI on it, the cancelled one cancelled by a person {int} minutes before:", function (label: string, minutes: number, table: DataTable) {
  const role = ci292(this).roles.get(label);
  assert.ok(role, `no commit is labelled "${label}"`);
  for (const r of table.hashes()) {
    if (r.status === "cancelled") cancel(this, r.check, label, r.url, minutes, null);
    else if (r.status === "passed") addRule(this, role, { name: r.check, conclusion: "success", url: r.url, failingTests: [] });
    else assert.fail(`not a check status here: ${r.status}`);
  }
});

Given(/^nothing was pushed to the item's branch after "([^"]+)"$/, function (label: string) {
  // No person's push is planned: PBI 423's "while the factory waits on CI" would set one.
  assert.ok(ci292(this).roles.has(label), `no commit is labelled "${label}"`);
  const planned = (this as { pbi423?: { push: { waitOn: string } | null } }).pbi423?.push;
  assert.ok(!planned || planned.waitOn !== label, `a person's push after "${label}" is planned`);
});

// ---- Whens between claims ----

When("CI on {string} is re-run and passes", function (label: string) {
  const role = ci292(this).roles.get(label);
  assert.ok(role, `no commit is labelled "${label}"`);
  const list = ci292(this).rules.get(keyOf(role)) ?? [];
  for (const [i, x] of list.entries()) {
    if (x.conclusion === "cancelled") list[i] = { name: x.name, conclusion: "success", url: `${x.url}/rerun`, failingTests: [] };
  }
  mine(this).cancels = mine(this).cancels.filter((c) => c.label !== label);
});

When("no one re-runs CI on {string} or pushes to the item's branch", function (label: string) {
  assert.ok(ci292(this).roles.has(label), `no commit is labelled "${label}"`);
});

When("the next claim's cell runs from open-pr {int} minutes after the run was cancelled", LONG, async function (minutes: number) {
  const cancels = mine(this).cancels.filter((c) => c.at !== null);
  const m = mine515(this);
  // A run the first claim never read has no time yet: the next claim then runs at the clock as it stands.
  if (cancels.length) m.t = Math.max(m.t, Math.max(...cancels.map((c) => c.at!)) + minutes * MIN);
  await runNextClaim(this, "open-pr");
});

// ---- Thens ----

function lastTransition(calls: Call[]): Call | undefined {
  return calls.filter((x) => x.route === "/transition").at(-1);
}

function describeEnd(calls: Call[]): string {
  const t = lastTransition(calls);
  const s = calls.filter((x) => x.route === "/stage" && x.body.status !== "started").at(-1);
  return [
    t ? `its last transition was ${t.body.event}${t.body.question ? ` asking "${String(t.body.question.body).slice(0, 300)}"` : ""}` : "it sent no transition",
    s ? `its last attempt, ${s.body.stageId} ${s.body.attempt}, ended ${s.body.status}${s.body.message ? `: ${String(s.body.message).slice(0, 300)}` : ""}` : "no attempt ended",
  ].join(", and ");
}

function assertNoWait(world: object, claim: number, calls: Call[], label: string) {
  const sha = shaOf(world, label);
  const reads = mine515(world).answers.filter((a) => a.claim === claim && a.sha === sha);
  assert.ok(reads.length > 0, `the factory never read CI on ${short(sha)} in that claim`);
  const first = reads[0].at;
  const lastRead = reads.at(-1)!.at;
  assert.equal(lastRead - first, 0, `the cell waited inside its claim for CI on ${short(sha)}: it read CI on it ${reads.length} times over ${(lastRead - first) / MIN} minutes; the claim ${describeEnd(calls)}`);
  const last = calls.filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started")).at(-1);
  if (last?.at !== undefined) {
    assert.ok(last.at - first <= 0, `the cell waited inside its claim for CI on ${short(sha)}: ${(last.at - first) / MIN} minutes passed from its first read of CI on it to the claim's last report; the claim ${describeEnd(calls)}`);
  }
}

Then("the cell didn't wait inside its claim for CI on {string}", function (label: string) {
  const run = cell(this);
  settled(run);
  assertNoWait(this, mine515(this).claim, run.calls, label);
});

Then("the cell didn't wait inside its next claim for CI on {string}", function (label: string) {
  const next = nextClaim(this);
  assertNoWait(this, 2, next.calls, label);
});

function assertCancelledQuestion(world: object, calls: Call[], label: string) {
  const sha = shaOf(world, label);
  const t = lastTransition(calls);
  assert.ok(t, `the claim sent no transition: it ${describeEnd(calls)}`);
  assert.equal(t.body.event, "blocked", `the claim didn't move the item to NeedsInput: it ${describeEnd(calls)}`);
  const q = String(t.body.question?.body ?? "");
  assert.ok(CANCELLED.test(q) && (q.includes(sha) || q.includes(short(sha))), `the question isn't the cancelled-run question about ${short(sha)}: ${q}`);
  assert.doesNotMatch(q, PENDING_CI, `the question says CI stayed pending, not that it was cancelled: ${q}`);
}

Then("the item moves to NeedsInput, with the cancelled-run question about {string}", function (label: string) {
  const run = cell(this);
  settled(run);
  assert.equal(endState(run), "NeedsInput", `the claim ${describeEnd(run.calls)}`);
  assertCancelledQuestion(this, run.calls, label);
});

Then("in the next claim the item moves to NeedsInput, with the cancelled-run question about {string}", function (label: string) {
  const next = nextClaim(this);
  assert.equal(endState(cell(this)), "NeedsInput", `the next claim ${describeEnd(next.calls)}`);
  assertCancelledQuestion(this, next.calls, label);
});

Then("the item's question doesn't say CI on {string} stayed pending", function (label: string) {
  const run = cell(this);
  settled(run);
  const sha = shaOf(this, label);
  const t = lastTransition(run.calls);
  assert.ok(t?.body.question, `the claim asked no question: it ${describeEnd(run.calls)}`);
  const q = String(t.body.question.body ?? "");
  assert.ok(!(PENDING_CI.test(q) && (q.includes(sha) || q.includes(short(sha)))), `the question says CI on ${short(sha)} stayed pending: ${q}`);
});

function firstEnd(world: object): FirstEnd {
  const f = mine(world).firstEnd;
  assert.ok(f, "the next claim never began");
  return f;
}

Then("the item's run resumed from {string} after the first claim", function (stage: string) {
  const f = firstEnd(this);
  assert.equal(f.state, "Queued", `the first claim left the item ${f.state}: it ${describeEnd(f.calls)}`);
  assert.equal(f.resumes, stage, `after the first claim the item's run resumed from ${f.resumes}`);
});

Then("the owner was asked no question in the first claim", function () {
  const f = firstEnd(this);
  const asked = f.calls.filter((x) => x.route === "/transition" && x.body.question);
  assert.deepEqual(asked.map((x) => String(x.body.question.body)), [], "the owner was asked a question in the first claim");
});

Then("the next claim's first stage after open-pr was pr-review", function () {
  const calls = nextClaim(this).calls;
  const stages = calls.filter((x) => x.route === "/stage" && x.body.status === "started").map((x) => String(x.body.stageId)).filter((s, i, all) => s !== all[i - 1]);
  const at = stages.indexOf("open-pr");
  assert.ok(at >= 0, `the next claim never ran open-pr: its stages were ${stages.join(", ") || "none"}`);
  assert.equal(stages[at + 1], "pr-review", `the next claim's stages were ${stages.join(", ")}`);
});
