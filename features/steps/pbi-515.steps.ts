// Step definitions for the cell scenarios of features/pbi-515-claim-after-ci-finishes.feature. The @db scenarios, the
// scheduler's and Floor's, are in pbi-515-db.steps.ts.
//
// Every scenario here runs the engine through PBI 18's harness (its runs, "the cell runs", runTheCell and endState),
// with PBI 128's fake repo host, PR reviewer and PR addresser, PBI 130's person's thread, PBI 292's CI by commit and by
// check, PBI 233's re-runs and PBI 423's cancelled runs and next claim, all put on the run just before it runs. On top
// of them:
//
// - A fake clock, from 2026-12-06 09:00 UTC. The engine's `now` reads it and its `sleep` moves it on, so an hour of
//   polling CI passes at once, and every cell API call is stamped with it.
// - Running checks. "The check <c> is still running on <commit>" keeps the check pending on that commit, at a URL of
//   its own, until a step says CI on the commit finished: it passed, a check failed, or a later rule for the check
//   (such as PBI 423's cancelled run) says how it ended. While any check on a commit runs, `/checks` answers pending
//   (failure when another check on it failed), `/ci-checks` names the running checks as pending, and `pendingChecks`
//   names them. A safety stop fails the cell after 300 reads of a commit whose CI still runs.
// - Ending a claim on running CI. A stage that ends its claim because CI on the commit it pushed is still running
//   reports its attempt `stopped` with `ciPending: { sha, since }`: the commit, and when the stage began waiting on it.
//   The fake control plane ends the claim there, as PBI 423's `supersededBy` does: the item goes back to Queued at the
//   same stage (PBI 18's endState and resumesFrom). The cell "ended its claim while CI on <commit> was still running"
//   when the claim's last ending report is that stopped attempt, for that commit, no transition follows it, and the
//   factory's last read of CI on the commit in that claim answered pending.
// - The next claim, as PBI 423's: a fresh clone of the item's branch, with the context the cell API would hand it. A
//   claim that ended on running CI hands the next one `ciWait: { stageId, sha, since }` from its stopped report. Steps
//   that say a stage "ended its claim while CI on it was still running" run that first claim themselves, with the check
//   "ci" running on the commit; a step after them says how CI on it went on.
// - "<n> minutes after <stage> began waiting on it" is n minutes after the factory's first read of CI on the commit.
//
// What the Thens read:
// - A stage's agent in a claim is its own prompted calls: not the judge's, nor the Definition of Done check's. The PR
//   reviewer and the PR addresser are PBI 128's records, counted from the next claim's start; "before Green" is before
//   the claim's first Green attempt started.
// - A stage "pushed no commit" in the next claim when origin's item branch is where it was when the claim began. It
//   "opened no new PR" when the claim reported no `/pr` and the repo host holds no PR it didn't hold before.
// - The cell "waited on CI for <commit> no more than <n> minute" when, from its first read of CI on the commit in that
//   claim to the claim's last report, the clock moved no more than n minutes.
// - The item's event log "holds a ci_superseded transition for <commit>" when an attempt in the run was reported
//   stopped with `supersededBy` and its message names the commit, from which the cell API makes that transition. It
//   "holds a ci_pending transition" for it when an attempt was reported stopped with `ciPending` naming it (#974).
// - The item's latest claim "started on" the commit its clone of the item's branch was at.
import { BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CiCheck } from "../../src/adapters/types.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128, raise, review, type Ctx as ReviewCtx } from "./pbi-128.steps.ts";
import { checksNow, install as install233 } from "./pbi-233.steps.ts";
import { addRule, checksAt, ctx as ci292, install as install292, keyOf, settled, shaOf } from "./pbi-292.steps.ts";
import { install as install423, nextClaim, pushWhileWaiting, runNextClaim } from "./pbi-423.steps.ts";
import { pbi550 } from "./pbi-550.steps.ts";
import { pbi806 } from "./pbi-806.steps.ts";
import { pbi807 } from "./pbi-807.steps.ts";
import { pbi941 } from "./pbi-941.steps.ts";
import { pbi928 } from "./pbi-928.steps.ts";
import { pbi947 } from "./pbi-947.steps.ts";
import { pbi974 } from "./pbi-974.steps.ts";
import { pbi1074 } from "./pbi-1074.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 180_000 };
const MIN = 60_000;
const T0 = Date.parse("2026-12-06T09:00:00Z");
export const RUNNING_URL = "https://github.com/acme/widgets/actions/runs/7000";
const MAX_RUNNING_READS = 300;

type Running = {
  label: string;
  /** Each check still running, by name, with its URL. */
  checks: Map<string, string>;
  /** How many rules the commit's role held when the checks were set running: a later rule naming one ends it. */
  rulesAt: number;
  done: boolean;
  /** #701: the checks start running only once the claim's first open-pr session has started. */
  afterOpenPrSession?: boolean;
};
type Answer = { claim: number; sha: string; status: string; at: number };
type Saved = Pick<CellCtx, "checks" | "apiExtra" | "now" | "sleep">;
type Mine = {
  t: number;
  running: Map<string, Running>;
  answers: Answer[];
  runningReads: Map<string, number>;
  /** 1 while the first claim runs, 2 while the next one does. */
  claim: number;
  installedOn: CellCtx | null;
  saved: Saved | null;
  /** Where things stood when the next claim began. */
  before: { reviewer: number; addresser: number; origin: string; prs: number } | null;
  /**
   * PBI 853: how CI on a labelled commit has gone on by the next claim's later reads of it. Each is applied just before
   * the next claim's second read of CI on the commit, its first read having answered as the checks stood before.
   */
  onceMore: { label: string; apply: () => void }[];
};

export function mine(world: object): Mine {
  const w = world as { pbi515?: Mine };
  w.pbi515 ??= { t: T0, running: new Map(), answers: [], runningReads: new Map(), claim: 1, installedOn: null, saved: null, before: null, onceMore: [] };
  return w.pbi515;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const originHead = (run: CellCtx) => git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH);

// ---- running checks ----

/** The real commit a label names now, or null while CI hasn't been asked about it. */
function shaNow(world: object, label: string): string | null {
  const c = ci292(world);
  const role = c.roles.get(label);
  if (!role) return null;
  return role.kind === "sha" ? role.sha : c.shas.get(keyOf(role)) ?? null;
}

/** The checks still running on the commit `r` names: none once CI on it finished or a later rule says how each ended. */
function stillRunning(world: object, r: Running): Map<string, string> {
  if (r.done) return new Map();
  if (r.afterOpenPrSession && !openPrSessionStarted(world)) return new Map();
  const role = ci292(world).roles.get(r.label);
  const later = role ? (ci292(world).rules.get(keyOf(role)) ?? []).slice(r.rulesAt) : [];
  return new Map([...r.checks].filter(([name]) => !later.some((x) => x.name === name)));
}

/** #701: whether an open-pr agent session, the stage's own prompted call, has started in any claim of the run. */
export function openPrSessionStarted(world: object): boolean {
  return cell(world).agentCalls.some((a) => a.stage === "open-pr" && a.mode === "cell" && !a.prompt.startsWith("# Definition of Done"));
}

function runningOn(world: object, sha: string): Map<string, string> {
  for (const r of mine(world).running.values()) {
    if (shaNow(world, r.label) !== sha) continue;
    const checks = stillRunning(world, r);
    if (checks.size) return checks;
  }
  return new Map();
}

function overlay(world: object, sha: string, list: CiCheck[]): CiCheck[] {
  const running = runningOn(world, sha);
  if (!running.size) return list;
  return [...list.filter((x) => !running.has(x.name)),
    ...[...running].map(([name, url]): CiCheck => ({ name, conclusion: "pending", url, failingTests: [] }))];
}

export function setRunning(world: object, label: string, checks: [string, string][]) {
  const c = ci292(world);
  const role = c.roles.get(label);
  assert.ok(role, `no commit is labelled "${label}"`);
  mine(world).running.set(label, { label, checks: new Map(checks), rulesAt: (c.rules.get(keyOf(role)) ?? []).length, done: false });
}

function statusOf(answer: unknown): string {
  return typeof answer === "string" ? answer : String((answer as { status?: unknown })?.status);
}

/** #947's steps set checks running and read them on this file's CI. */
export const pbi515 = { setRunning, runningOn, shaNow, personPush, RUNNING_URL };

// ---- installing the clock and CI on the run ----

function installMine(world: object) {
  const m = mine(world);
  const run = cell(world);
  if (m.installedOn === run) return;
  m.installedOn = run;
  run.now = () => new Date(m.t);
  run.sleep = async (ms: number) => { m.t += ms; };
  const prevChecks = run.checks!;
  run.checks = (async (sha: string) => {
    checksAt(world, sha); // gives the commit its role the first time CI is asked about it
    readOnceMore(world, sha);
    const running = runningOn(world, sha);
    if (!running.size) {
      const answer = await prevChecks(sha);
      m.answers.push({ claim: m.claim, sha, status: statusOf(answer), at: m.t });
      return answer;
    }
    const reads = (m.runningReads.get(sha) ?? 0) + 1;
    m.runningReads.set(sha, reads);
    if (reads > MAX_RUNNING_READS) throw new Error(`CI on ${short(sha)} was read ${reads} times while it still ran: the cell never stopped waiting`);
    const list = overlay(world, sha, checksNow(world, sha, false));
    const failed = list.filter((x) => x.conclusion === "failure");
    const status = failed.length ? "failure" : "pending";
    m.answers.push({ claim: m.claim, sha, status, at: m.t });
    return { status, failedChecks: failed.map((x) => ({ name: x.name, url: x.url })) };
  }) as unknown as CellCtx["checks"];
  const prevCi = run.apiExtra?.ciChecks as ((sha: string, ...rest: unknown[]) => Promise<CiCheck[]>) | undefined;
  run.apiExtra = {
    ...run.apiExtra,
    ...(prevCi ? { async ciChecks(sha: string, ...rest: unknown[]) { return overlay(world, sha, await prevCi(sha, ...rest)); } } : {}),
    async pendingChecks(sha: string) {
      return overlay(world, sha, checksNow(world, sha, false)).filter((x) => x.conclusion === "pending").map((x) => x.name);
    },
  };
  m.saved = { checks: run.checks, apiExtra: run.apiExtra, now: run.now, sleep: run.sleep };
}

/**
 * PBI 853: before the next claim reads CI on a commit a second time, CI on it goes on as the scenario said it had by
 * then. The first read in the claim answers as the checks stood before.
 */
function readOnceMore(world: object, sha: string) {
  const m = mine(world);
  if (m.claim < 2 || !m.answers.some((a) => a.claim === m.claim && a.sha === sha)) return;
  const due = m.onceMore.filter((x) => shaNow(world, x.label) === sha);
  m.onceMore = m.onceMore.filter((x) => !due.includes(x));
  for (const x of due) x.apply();
}

/** PBI 853: says how CI on the commit `label` names has gone on by the next claim's second read of it. */
export function onceMore(world: object, label: string, apply: () => void) {
  assert.ok(ci292(world).roles.get(label), `no commit is labelled "${label}"`);
  mine(world).onceMore.push({ label, apply });
}

/**
 * Puts PBI 128's fakes (when a Background asked for them before the run was set up), PBI 292's, 233's and 423's CI,
 * and this file's clock and running checks on the run, once. A step between claims that installs another feature's
 * fakes again, as PBI 234's "CI passes after Green's fix" does, is undone, so every claim runs on the same CI and clock.
 */
export function prepare(world: object) {
  const w = world as { pbi128Later?: boolean; pbi128?: unknown; pbi18?: unknown };
  if (w.pbi128Later && !w.pbi128 && w.pbi18) pr128(world);
  ci292(world);
  install292(world);
  install233(world);
  install423(world);
  installMine(world);
  const run = cell(world);
  Object.assign(run, mine(world).saved);
}

// PBI 809's, #808's, #947's and #1074's next claims are this file's, so it prepares them too.
BeforeStep({ tags: "@pbi-515 or @pbi-808 or @pbi-809 or @pbi-947 or @pbi-1074" }, function ({ pickleStep }) {
  const w = this as { pbi18?: CellCtx; pbi128?: ReviewCtx };
  if (!w.pbi18) return;
  if (pickleStep.text === "the cell runs") return prepare(this);
  if (!pickleStep.text.startsWith("the next claim's cell runs from")) return;
  beginNextClaim(this);
});

/** Readies the next claim: this file's fakes on the run, and where things stood as it began. PBI 853's runs it too. */
export function beginNextClaim(world: object) {
  const w = world as { pbi18?: CellCtx; pbi128?: ReviewCtx };
  if (!w.pbi18) return;
  prepare(world);
  const m = mine(world);
  m.claim = 2;
  m.before = {
    reviewer: w.pbi128?.reviewerCalls.length ?? 0, addresser: w.pbi128?.addresserCalls.length ?? 0,
    origin: originHead(w.pbi18), prs: w.pbi128?.host.prs.length ?? 0,
  };
}

// ---- the first claim, ended while CI still ran ----

/**
 * Runs the first claim, with the check "ci" running on the commit `label` names, whatever its cell ends on. Open-pr's
 * push starts CI once its session has run: before it, #701's read finds CI on the commit finished, so the session starts.
 */
async function firstClaim(world: object, label: string, openPr = false) {
  setRunning(world, label, [["ci", RUNNING_URL]]);
  if (openPr) for (const r of mine(world).running.values()) r.afterOpenPrSession = true;
  pr128(world);
  prepare(world);
  await runTheCell(world);
}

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
  // The PR addresser answers the person's thread with a reply, so address has nothing but the base merge to push, unless
  // a step already said how it answers that thread, as #808's "fixes the person's thread with the commit" does.
  const c = pr128(world);
  assert.ok(c.personThreads.length > 0, "no person's thread was set up");
  if (!c.addresses.some((a) => a.actions.has(c.personThreads[0].body))) ci292(world).replyToPerson = true;
}

function addresserFixIs(world: object, label: string) {
  const c = ci292(world);
  assert.ok(!c.roles.has(label), `"${label}" already labels a commit`);
  // The PR addresser's fix is the first new commit CI is asked about after the PR's first head.
  const n = [...c.roles.values()].filter((r) => r.kind === "fix").length + 1;
  c.roles.set(label, { kind: "fix", n });
}

Given(/^open-pr (?:pushed|began waiting on CI for) the PR's first head "([^"]+)" and ended its claim while CI on it was still running$/, LONG,
  async function (label: string) {
    headIs(this, label);
    await firstClaim(this, label, true);
  });

Given(/^address (?:pushed|began waiting on CI for) the commit "([^"]+)" and ended its claim while CI on it was still running$/, LONG,
  async function (label: string) {
    addressPushes(this, label);
    await firstClaim(this, label);
  });

Given("the PR addresser's fix {string} was pushed and pr-review ended its claim while CI on it was still running", LONG, async function (label: string) {
  addresserFixIs(this, label);
  await firstClaim(this, label);
});

// ---- CI on the commit ----

// #701: open-pr's read here is the one after its push, so the check starts running once its session has run.
Given(/^the check "([^"]+)" is still running on "([^"]+)" when (open-pr|address|pr-review) reads CI on it$/, function (check: string, label: string, stage: string) {
  setRunning(this, label, [[check, RUNNING_URL]]);
  if (stage === "open-pr") mine(this).running.get(label)!.afterOpenPrSession = true;
});

export function reportTable(world: object, label: string, table: DataTable): [string, string][] {
  const role = ci292(world).roles.get(label);
  assert.ok(role, `no commit is labelled "${label}"`);
  const running: [string, string][] = [];
  for (const r of table.hashes()) {
    const url = r.url ?? `${RUNNING_URL}/${r.check}`;
    if (r.status === "running") running.push([r.check, url]);
    else if (r.status === "passed") addRule(world, role, { name: r.check, conclusion: "success", url, failingTests: [] });
    else if (r.status === "failed") addRule(world, role, { name: r.check, conclusion: "failure", url, failingTests: [] });
    else assert.fail(`not a check status: ${r.status}`);
  }
  return running;
}

Given("these checks report on {string} when open-pr reads CI on it:", function (label: string, table: DataTable) {
  const running = reportTable(this, label, table);
  setRunning(this, label, running);
});

Given("the PR addresser's fix is the commit {string}", function (label: string) {
  addresserFixIs(this, label);
});

Given("CI has since passed on {string}", function (label: string) {
  if (pbi928.active(this)) return pbi928.ciPassed(this, label);
  const m = mine(this);
  const r = m.running.get(label);
  // #947's person's commit runs CI the claim never waited on: with no check said to be running on it, it passes.
  if (!r && pbi947.active(this)) return pbi947.passed(this, label);
  assert.ok(r, `no check was running on "${label}"`);
  const role = ci292(this).roles.get(label)!;
  for (const [name, url] of stillRunning(this, r)) addRule(this, role, { name, conclusion: "success", url, failingTests: [] });
  r.done = true;
});

Given("CI has since reported the check {string} failed on {string} at {string}, failing the test {string}", function (check: string, label: string, url: string, test: string) {
  if (pbi928.active(this)) return pbi928.ciFailed(this, check, label, url);
  const r = mine(this).running.get(label);
  if (!r && pbi947.active(this)) return pbi947.failed(this, check, label, url, test);
  assert.ok(r, `no check was running on "${label}"`);
  const role = ci292(this).roles.get(label)!;
  addRule(this, role, { name: check, conclusion: "failure", url, failingTests: [test] });
  r.done = true;
});

/** When the stage began waiting on the commit: the factory's first read of CI on it. */
function began(world: object, label: string): number {
  const sha = shaNow(world, label);
  const first = mine(world).answers.find((a) => a.sha === sha);
  return first ? first.at : mine(world).t;
}

export function minutesAfter(world: object, label: string, minutes: number) {
  const m = mine(world);
  m.t = Math.max(m.t, began(world, label) + minutes * MIN);
}

Given("these checks report on {string} {int} minutes after open-pr began waiting on it:", function (label: string, minutes: number, table: DataTable) {
  minutesAfter(this, label, minutes);
  setRunning(this, label, reportTable(this, label, table));
});

Given("the check {string} is still running on {string} {int} minutes after address began waiting on it", function (check: string, label: string, minutes: number) {
  minutesAfter(this, label, minutes);
  setRunning(this, label, [[check, RUNNING_URL]]);
});

// ---- the PR reviewer ----

Given("the PR reviewer found {string} on its first review", function (body: string) {
  raise(pr128(this), 1, { path: "src/totals.ts", line: 12, body });
});

Given("the PR reviewer finds nothing on its next review", function () {
  const c = pr128(this);
  // #974 says it before any claim ran, after a step scripted the first review: the next review is the one after those.
  // #1074 says it after a step scripted the first review too, and so does #1150.
  const after = pbi974.active(this) || pbi1074.active(this) || (this as { pbi1150?: unknown }).pbi1150 !== undefined;
  const n = after ? Math.max(c.reviewerCalls.length, ...c.reviews.keys()) + 1 : c.reviewerCalls.length + 1;
  review(c, n).clean = true;
});

// ---- a person's push ----

Given("before open-pr reads CI on {string}, a person pushes the commit {string} to the item's branch", function (waitOn: string, label: string) {
  pushWhileWaiting(this, waitOn, label);
});

When("a person pushes the commit {string} to the item's branch", function (label: string) {
  personPush(this, label);
});

/** A person's commit lands on origin's item branch, and `label` names it. #947's steps push it too. */
function personPush(world: object, label: string) {
  const run = cell(world);
  const tmp = mkdtempSync(join(run.root, "person-"));
  git(run.root, "clone", "-q", "-b", BRANCH, run.origin, tmp);
  git(tmp, "config", "user.email", "person@example.com");
  git(tmp, "config", "user.name", "person");
  writeFileSync(join(tmp, "person.txt"), "pushed while CI ran\n");
  git(tmp, "add", "-A");
  git(tmp, "commit", "-q", "-m", "a person's push");
  git(tmp, "push", "-q", "origin", BRANCH);
  ci292(world).roles.set(label, { kind: "sha", sha: git(tmp, "rev-parse", "HEAD") });
}

// ---- the next claim ----

When("the next claim's cell runs from pr-review", LONG, async function () {
  // #941's next claim comes after a person answered the pending-CI question.
  if (pbi941.active(this)) return pbi941.nextClaim(this, "pr-review");
  // #1074's claim runs alone when no earlier claim ran in the scenario.
  if (pbi1074.alone(this)) return pbi1074.run(this, "pr-review");
  await runNextClaim(this, "pr-review");
});

// ---- Thens: ending the claim ----

type Call = CellCtx["calls"][number];

function describeEnd(calls: Call[]): string {
  const t = calls.filter((x) => x.route === "/transition").at(-1);
  const s = calls.filter((x) => x.route === "/stage" && x.body.status !== "started").at(-1);
  const parts = [
    t ? `its last transition was ${t.body.event}${t.body.question ? ` asking "${String(t.body.question.body).slice(0, 200)}"` : ""}` : "it sent no transition",
    s ? `its last attempt, ${s.body.stageId} ${s.body.attempt}, ended ${s.body.status}` : "no attempt ended",
  ];
  return parts.join(", and ");
}

function assertEndedOnRunningCi(world: object, calls: Call[], claim: number, label: string) {
  const sha = shaOf(world, label);
  const stops = calls.map((x, i) => ({ x, i })).filter(({ x }) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending);
  assert.ok(stops.length > 0, `the claim didn't end on running CI on ${short(sha)}: ${describeEnd(calls)}`);
  const { x: stop, i } = stops.at(-1)!;
  assert.equal(stop.body.ciPending.sha, sha, `the claim ended on running CI on ${String(stop.body.ciPending.sha)}, not ${short(sha)}`);
  assert.ok(typeof stop.body.ciPending.since === "string" && !Number.isNaN(Date.parse(stop.body.ciPending.since)),
    `the stopped attempt doesn't say when the stage began waiting on CI: ${JSON.stringify(stop.body.ciPending)}`);
  const after = calls.slice(i + 1).filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started"));
  assert.deepEqual(after.map((x) => x.body), [], "the cell went on reporting after it ended its claim on running CI");
  const reads = mine(world).answers.filter((a) => a.claim === claim && a.sha === sha);
  assert.ok(reads.length > 0, `the factory never read CI on ${short(sha)} in that claim`);
  assert.equal(reads.at(-1)!.status, "pending", `CI on ${short(sha)} wasn't still running when the claim ended: it last read ${reads.at(-1)!.status}`);
}

Then("the cell ended its claim while CI on {string} was still running", function (label: string) {
  // #806: the stopped report the cell API turned down is followed by the failed report and the block.
  if (pbi806.active(this)) return pbi806.endedOnRunningCi(this, label);
  if (pbi807.active(this)) return pbi807.endedOnRunningCi(this, label);
  // PBI 550's Green ends its claim on running CI on a commit its own steps label.
  if (pbi550.active(this)) return pbi550.endedOnRunningCi(this, label);
  const run = cell(this);
  settled(run);
  assertEndedOnRunningCi(this, run.calls, mine(this).claim, label);
});

Then("the cell ended its first claim while CI on {string} was still running", function (label: string) {
  const run = cell(this);
  const first = (this as { pbi315?: { first?: { calls: Call[]; error: unknown } | null } }).pbi315?.first;
  const calls = mine(this).claim >= 2 && first ? first.calls : run.calls;
  const error = mine(this).claim >= 2 && first ? first.error : run.error;
  assert.equal(error, null, `the first claim's cell failed: ${error instanceof Error ? error.stack : String(error)}`);
  assertEndedOnRunningCi(this, calls, 1, label);
});

function endedReports(run: CellCtx, stage: string): Record<string, any>[] {
  settled(run);
  return [...(run.earlierCalls ?? []), ...run.calls].filter((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status !== "started").map((x) => x.body);
}

function assertUncharged(b: Record<string, any>, stage: string) {
  assert.notEqual(b.status, "failed", `the ${stage} attempt ${b.attempt} ended failed, which counts against the stage's retries: ${b.message ?? ""}`);
  assert.equal(b.retryCarry, undefined, `the ${stage} attempt ${b.attempt} handed the next claim a retry: ${JSON.stringify(b.retryCarry)}`);
}

Then("the pr-review attempt doesn't count against the stage's retries", function () {
  const ended = endedReports(cell(this), "pr-review");
  assert.ok(ended.length > 0, "no pr-review attempt ended");
  assertUncharged(ended.at(-1)!, "pr-review");
});

Then(/^no (open-pr|address) attempt counts against the stage's retries$/, function (stage: string) {
  const ended = endedReports(cell(this), stage);
  assert.ok(ended.length > 0, `no ${stage} attempt ended`);
  for (const b of ended) assertUncharged(b, stage);
});

Then("the item's event log holds a {string} transition for {string}", function (event: string, label: string) {
  if (event === "ci_pending") return ciPendingTransitions(this, label, 1);
  assert.equal(event, "ci_superseded", `the cell API makes no "${event}" transition from a cell's reports`);
  const run = cell(this);
  settled(run);
  const sha = shaOf(this, label);
  const all = [...(run.earlierCalls ?? []), ...run.calls];
  const superseded = all.filter((x) => x.route === "/stage" && x.body.status === "stopped" && typeof x.body.supersededBy === "string");
  assert.ok(superseded.some((x) => String(x.body.message ?? "").includes(short(sha))),
    `no attempt was stopped because a later push cancelled CI on ${short(sha)}: ${JSON.stringify(superseded.map((x) => x.body))}; the run ${describeEnd(all)}`);
});

/**
 * #974: the item's event log holds `n` ci_pending transitions for the commit when `n` attempts in the run were reported
 * stopped with `ciPending` naming it, from each of which the cell API makes that transition. `n` of 1 is at least one.
 */
export function ciPendingTransitions(world: object, label: string, n: number, exactly = false) {
  const run = cell(world);
  settled(run);
  const sha = shaOf(world, label);
  const all = [...(run.earlierCalls ?? []), ...run.calls];
  const waits = all.filter((x) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending);
  const got = waits.filter((x) => x.body.ciPending.sha === sha).length;
  const ok = exactly ? got === n : got >= n;
  assert.ok(ok, `the run ended ${got} claims on running CI on ${short(sha)}, not ${n}: ${JSON.stringify(waits.map((x) => x.body.ciPending))}; the run ${describeEnd(all)}`);
}

// ---- Thens: the next claim ----

function before(world: object) {
  const b = mine(world).before;
  assert.ok(b, "the next claim never began");
  return b;
}

function greenStartIndex(calls: Call[]): number {
  const i = calls.findIndex((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
  return i < 0 ? Infinity : i;
}

const ownCall = (a: CellCtx["agentCalls"][number]) => a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done");

function openPrAgentRuns(world: object, beforeGreen: boolean): number {
  nextClaim(world);
  const calls = cell(world).agentCalls;
  const green = calls.findIndex((a) => a.stage === "green");
  const upTo = beforeGreen && green >= 0 ? calls.slice(0, green) : calls;
  return upTo.filter((a) => a.stage === "open-pr" && ownCall(a)).length;
}

Then("in the next claim the open-pr agent ran {int} times", function (n: number) {
  assert.equal(openPrAgentRuns(this, false), n, "the open-pr agent's runs in the next claim");
});

Then("in the next claim the open-pr agent ran {int} times before Green", function (n: number) {
  assert.equal(openPrAgentRuns(this, true), n, "the open-pr agent's runs in the next claim before Green");
});

function since(world: object, which: "reviewerCalls" | "addresserCalls"): ReviewCtx["reviewerCalls"] {
  nextClaim(world);
  const c = (world as { pbi128?: ReviewCtx }).pbi128;
  if (!c) return [];
  const b = before(world);
  return c[which].slice(which === "reviewerCalls" ? b.reviewer : b.addresser);
}

Then("in the next claim the PR addresser ran {int} times", function (n: number) {
  assert.equal(since(this, "addresserCalls").length, n, "the PR addresser's runs in the next claim");
});

Then("in the next claim the PR addresser ran {int} times before Green", function (n: number) {
  const green = greenStartIndex(cell(this).calls);
  assert.equal(since(this, "addresserCalls").filter((r) => r.index < green).length, n, "the PR addresser's runs in the next claim before Green");
});

Then("in the next claim the PR reviewer ran {int} times before Green", function (n: number) {
  const green = greenStartIndex(cell(this).calls);
  assert.equal(since(this, "reviewerCalls").filter((r) => r.index < green).length, n, "the PR reviewer's runs in the next claim before Green");
});

Then("in the next claim the PR reviewer reviewed {string}", function (label: string) {
  if (pbi928.active(this)) return pbi928.reviewerReviewed(this, label);
  const sha = shaOf(this, label);
  const reviews = since(this, "reviewerCalls");
  assert.ok(reviews.length > 0, "the PR reviewer didn't run in the next claim");
  assert.ok(reviews.some((r) => r.head === sha || r.prompt.includes(sha)), `the PR reviewer didn't review ${short(sha)} in the next claim: it reviewed ${reviews.map((r) => short(r.head)).join(", ")}`);
});

Then("in the next claim the factory read CI on {string} before the PR reviewer ran", function (label: string) {
  const sha = shaOf(this, label);
  const reviews = since(this, "reviewerCalls");
  assert.ok(reviews.length > 0, "the PR reviewer didn't run in the next claim");
  const read = cell(this).calls.findIndex((x) => x.route === "/checks" && x.body.sha === sha);
  assert.ok(read >= 0, `in the next claim the factory never read CI on ${short(sha)}`);
  assert.ok(read < reviews[0].index, `in the next claim the PR reviewer ran before the factory read CI on ${short(sha)}`);
});

Then("in the next claim open-pr pushed no commit and opened no new PR", function () {
  nextClaim(this);
  const run = cell(this);
  const b = before(this);
  assert.equal(originHead(run), b.origin, "the item's branch moved in the next claim");
  assert.deepEqual(run.calls.filter((x) => x.route === "/pr").map((x) => x.body), [], "the next claim reported a PR opened");
  const prs = (this as { pbi128?: ReviewCtx }).pbi128?.host.prs.length ?? 0;
  assert.equal(prs, b.prs, "the repo host holds a new PR");
});

Then("in the next claim address pushed no commit", function () {
  nextClaim(this);
  assert.equal(originHead(cell(this)), before(this).origin, "the item's branch moved in the next claim");
});

Then("the next claim's first stages, in order, were:", function (table: DataTable) {
  const calls = nextClaim(this).calls;
  const stages = calls.filter((x) => x.route === "/stage" && x.body.status === "started").map((x) => String(x.body.stageId)).filter((s, i, all) => s !== all[i - 1]);
  const want = table.hashes().map((r) => r.stage);
  assert.deepEqual(stages.slice(0, want.length), want, `the next claim's stages were ${stages.join(", ")}`);
});

Then("in the next claim the cell waited on CI for {string} no more than {int} minute", function (label: string, n: number) {
  if (pbi550.active(this)) return pbi550.waitedNoMoreThan(this, label, n);
  const calls = nextClaim(this).calls;
  const sha = shaOf(this, label);
  const reads = mine(this).answers.filter((a) => a.claim === 2 && a.sha === sha);
  assert.ok(reads.length > 0, `in the next claim the factory never read CI on ${short(sha)}`);
  const last = calls.filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started")).at(-1);
  assert.ok(last?.at !== undefined, "the next claim made no report");
  const waited = last.at - reads[0].at;
  assert.ok(waited <= n * MIN, `in the next claim the cell waited on CI for ${short(sha)} ${waited / MIN} minutes`);
});

Then("Green ran {int} times after the next claim began", function (n: number) {
  const calls = nextClaim(this).calls;
  const got = calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started").length;
  assert.equal(got, n, `Green ran ${got} times in the next claim`);
});

Then("the item's latest claim started on the commit {string}", function (label: string) {
  nextClaim(this);
  const sha = shaOf(this, label);
  const at = cell(this).startHead;
  assert.equal(at, sha, `the item's latest claim started on ${short(at)}, not ${short(sha)}`);
});
