// Step definitions for features/pbi-1150-failing-ci-read-counts-as-ci-still-running.feature.
//
// Every scenario runs the engine through PBI 18's harness. Most run it as PBI 515's cell scenarios do, with PBI 128's
// fake repo host, PR reviewer and PR addresser, PBI 130's person's thread, PBI 292's CI by commit, PBI 233's re-runs,
// PBI 423's next claim and PBI 515's fake clock and running checks, all put on the run just before each claim runs.
// The scenarios at Green's CI gate, the ones that name Green's commit, run on PBI 550's harness instead, whose fake npm,
// clock and CI by label serve Green's gate, and whose next claim runs from green. On top of either:
//
// - The cell's tries at asking for checks. The cell's real client, httpCellApi, tries `GET /checks` again on a 5xx with
//   withRetries (PBI 259), and gives up with NetworkError after its last try. Here the run's CI answer is wrapped in that
//   same withRetries, on the harness's clock: each try at a commit a scenario plans answers for gets the planned answer,
//   503 as the client's Transient, with the cell API's body in its message, or a 4xx through the client's own
//   rejectedReport, so a 409 is LeaseLost and a 400 a Rejected naming the cell API's reason. A try with nothing planned
//   reads CI as the harness has it. Every try is logged with the claim, the stage the cell had last reported started,
//   the clock, and which call of the cell's it belonged to. A failing try still counts as a read of CI on the commit:
//   PBI 515's "began waiting on it" and PBI 550's "Green's gate pushed" read it so.
// - #701's read before open-pr's session. Open-pr reads CI on the branch head before its first session, while the
//   scenarios here are about the read after its push. Until an open-pr session has started in the run, in any claim, a read at
//   open-pr reads CI as the harness has it and isn't logged as a try, so plans and counts start at the read after the
//   session, and a check "still running" on the PR's first head starts running once the session has run (PBI 515's).
// - "The cell's tries" are the tries of one call. A plan for "the cell's tries" or "the first claim's tries" holds in the
//   first claim, "the next claim's tries" in the second, "in every claim" in all of them, and "from <time> on" whenever
//   the clock has reached that time. "The first (two) time(s)" counts the tries at the commit in the claim.
// - POST /pr failing: the cell API's `pr` is wrapped the same way, and every try answers 503. PBI 259's Thens about the
//   attempt's message read PBI 259's log of that call, which holds the tries of the cell's latest call to it, since each
//   failed attempt's message counts its own call's tries. The scenario whose 409 PBI 259's step plans keeps its log of
//   `GET /checks` on the commit there too.
// - "The <stage> attempt" is the attempt of that stage in which the cell first asked for checks on the scenario's
//   commit, in the latest claim, or with no such commit, the first attempt of the stage that ended. It "is recorded as
//   stopped" when it was reported stopped, and "ends failed" and "counts against the stage's retries" when it was
//   reported failed. Its message, at a stage that read CI, is the message of the attempt that was reported stopped with
//   `ciPending` on the commit, as the feature has it. POST /pr's attempt's message is that of its failed report.
// - The claims of a run are kept in order. "The first (second) claim ended through ci_pending on <commit>" when that
//   claim's last ending report, a transition or an attempt that ended, is an attempt reported stopped with `ciPending`
//   naming the commit. "No attempt in the run counts against a stage's retries" when no attempt in any claim was
//   reported failed or handed the next claim a retry.
// - The pending-CI question is the last claim's last transition, `blocked`, whose question says CI on the commit stayed
//   pending, as src/cell/ci-cap.ts words it, and names the commit.
// - A third claim runs as PBI 423's next claim, from the second one.
//
// Given and When only set up and record. Every assertion is in a Then.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { rejectedReport } from "../../src/cell/api-client.ts";
import { RETRY_WAITS_MS, Transient, withRetries } from "../../src/cell/retry.ts";
import { next, type ItemEvent } from "../../src/core/states.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128, raise } from "./pbi-128.steps.ts";
import { ctx as ci292, checksAt, namesWord } from "./pbi-292.steps.ts";
import { ctx as ctx259, isPbi259 } from "./pbi-259.steps.ts";
import { nextClaim, runNextClaim } from "./pbi-423.steps.ts";
import { beginNextClaim, minutesAfter, mine as mine515, openPrSessionStarted, pbi515, prepare as prepare515, setRunning } from "./pbi-515.steps.ts";
import { enter550 as begin550, m389, mine as mine550, prepare as prepare550, setCi } from "./pbi-550.steps.ts";
import { pbi389 } from "./pbi-389.steps.ts";
import { assertRecordedAs, isPbi1320 } from "./pbi-1320.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 180_000 };
const MIN = 60_000;
const TRIES = RETRY_WAITS_MS.length + 1;
const DEFAULT_BODY = { error: "GitHub didn't answer" };
/** A question that says CI stayed pending, as the pending-CI question does (src/cell/ci-cap.ts). */
const PENDING_CI = /\bCI\b[^.]*\b(stayed|still|was) pending\b|pending for \d+ minutes/i;

type Answer = { status: number; body?: unknown };
type Scope = { claim?: number; from?: number };
type Plan = { label: string; scope: Scope; tries: (Answer | null)[]; every: Answer | null };
type Try = { claim: number; call: string; callId: number; sha: string; stage: string; at: number; index: number; status: number | null; text: string };
type Call = CellCtx["calls"][number];
type Mine = {
  plans: Plan[];
  /** The plan "answers ... the third time" adds to. */
  planned: Plan | null;
  tries: Try[];
  callIds: number;
  claim: number;
  /** The calls of each claim before the latest, oldest first. */
  claims: Call[][];
  /** The commit the scenario's stage pushed, which "the <stage> attempt" asked for checks on. */
  subject: string | null;
  /** Whether the run is on PBI 550's harness, for Green's gate. */
  green: boolean;
  prFails: boolean;
  /** #701: whether an open-pr session has started in an earlier claim of the run, since each claim logs its own agent calls. */
  openPrSession: boolean;
};

function mine(world: object): Mine {
  const w = world as { pbi1150?: Mine };
  w.pbi1150 ??= { plans: [], planned: null, tries: [], callIds: 0, claim: 1, claims: [], subject: null, green: false, prFails: false, openPrSession: false };
  return w.pbi1150;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const utc = (s: string) => Date.parse(`${s.replace(" ", "T")}:00Z`);


// ---- commits by label, on whichever harness the run is on ----

/** The real commit a label names now, or null while the cell hasn't asked CI about it. */
function shaNow(world: object, label: string): string | null {
  if (mine(world).green) return m389(world).labels.get(label) ?? pbi515.shaNow(world, label);
  return pbi515.shaNow(world, label);
}

function shaOf(world: object, label: string): string {
  const sha = shaNow(world, label);
  assert.ok(sha, `CI was never asked about the commit labelled "${label}"`);
  return sha;
}

/** On PBI 550's harness, Green's labelled commits are named to PBI 292's CI too, whose Thens (PBI 233's, 515's) read it. */
function shareLabels(world: object) {
  if (!mine(world).green) return;
  const roles = ci292(world).roles;
  for (const [label, sha] of m389(world).labels) if (!roles.has(label)) roles.set(label, { kind: "sha", sha });
}

// ---- the cell's tries ----

function inScope(s: Scope, claim: number, now: number): boolean {
  if (s.claim !== undefined && s.claim !== claim) return false;
  if (s.from !== undefined && now < s.from) return false;
  return true;
}

/** The planned answer for the try at `sha` that is the `n`th in this claim, or null when none is planned. */
function plannedAnswer(world: object, sha: string, n: number, now: number): Answer | null {
  const m = mine(world);
  for (const p of m.plans) {
    if (shaNow(world, p.label) !== sha || !inScope(p.scope, m.claim, now)) continue;
    return n < p.tries.length ? p.tries[n] ?? p.every : p.every;
  }
  return null;
}

/** A failing try still reads CI on the commit, as PBI 515's and PBI 550's own logs of reads have it. */
function logRead(world: object, run: CellCtx, sha: string, at: number) {
  if (mine(world).green) {
    const m = mine550(world);
    m.reads.push({ claim: m.claim, sha, stage: run.stage, at, status: "error", origin: git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH), index: run.calls.length - 1 });
  } else {
    const m = mine515(world);
    m.answers.push({ claim: m.claim, sha, status: "error", at });
  }
}

/** PBI 259's log of a call, for its Thens about the attempt's message and about the 409. */
function log259(world: object, t: Try) {
  if (!isPbi259(world)) return;
  const c = ctx259(world);
  c.tries.push({ call: t.call, at: t.at, seq: c.seq++, url: t.call === "GET /checks" ? `/checks?sha=${t.sha}` : "/pr", body: "", status: t.status, stage: t.stage });
}

const WRAPPED = Symbol("pbi1150");

/** Puts the cell's retried client calls on the run, over whatever CI the harness put there. Safe to call again. */
function wrap(world: object) {
  const m = mine(world);
  const run = cell(world);
  const sleep = (ms: number) => (run.sleep ?? (async () => {}))(ms);
  const now = () => (run.now ?? (() => new Date()))().getTime();
  const inner = run.checks as unknown as ((sha: string) => Promise<unknown>) & { [WRAPPED]?: boolean };
  if (inner && !inner[WRAPPED]) {
    type Checks = ((sha: string) => Promise<unknown>) & { [WRAPPED]?: boolean };
    const outer: Checks = async (sha: string) => {
      const callId = ++m.callIds;
      if (!m.green) checksAt(world, sha); // gives the commit its PBI 292 role the first time CI is asked about it
      shareLabels(world);
      // #701: open-pr's read before its first session isn't one of the tries the scenarios plan or count.
      if (!m.green && run.stage === "open-pr" && !m.openPrSession && !openPrSessionStarted(world)) return inner(sha);
      return withRetries("GET /checks", async () => {
        shareLabels(world);
        const n = m.tries.filter((t) => t.claim === m.claim && t.sha === sha).length;
        const at = now();
        const answer = plannedAnswer(world, sha, n, at);
        const t: Try = { claim: m.claim, call: "GET /checks", callId, sha, stage: run.stage, at, index: run.calls.length - 1, status: answer?.status ?? 200, text: "" };
        m.tries.push(t);
        if (!answer) {
          log259(world, t);
          return inner(sha);
        }
        logRead(world, run, sha, at);
        log259(world, t);
        t.text = JSON.stringify(answer.body ?? DEFAULT_BODY);
        if (answer.status >= 500) throw new Transient(`GET /checks?sha=${encodeURIComponent(sha)}: ${answer.status} ${t.text}`);
        throw rejectedReport("GET /checks", answer.status, t.text);
      }, { transient: (e) => e instanceof Transient, sleep });
    };
    outer[WRAPPED] = true;
    run.checks = outer as unknown as CellCtx["checks"];
  }
  if (m.prFails && !(run.apiExtra?.pr as { [WRAPPED]?: boolean } | undefined)?.[WRAPPED]) {
    const pr = (async () => {
      const callId = ++m.callIds;
      // PBI 259's log holds the tries of the cell's latest call to POST /pr, which the failed attempt's message counts.
      if (isPbi259(world)) {
        const c = ctx259(world);
        c.tries = c.tries.filter((x) => x.call !== "POST /pr");
      }
      return withRetries("POST /pr", async () => {
        const t: Try = { claim: m.claim, call: "POST /pr", callId, sha: "", stage: run.stage, at: now(), index: run.calls.length - 1, status: 503, text: JSON.stringify(DEFAULT_BODY) };
        m.tries.push(t);
        log259(world, t);
        throw new Transient(`POST /pr: 503 ${t.text}`);
      }, { transient: (e) => e instanceof Transient, sleep });
    }) as (() => Promise<never>) & { [WRAPPED]?: boolean };
    pr[WRAPPED] = true;
    run.apiExtra = { ...run.apiExtra, pr };
  }
}

/** Readies the run for its first claim on its harness, then puts the cell's tries over it. */
function ready(world: object) {
  if (mine(world).green) prepare550(world);
  else prepare515(world);
  wrap(world);
}

/** Readies the next claim: the claim that ran is kept, and the cell's tries go over the harness's CI again. */
function readyNext(world: object) {
  const m = mine(world);
  const run = cell(world);
  if (m.claims.at(-1) !== run.calls) m.claims.push(run.calls);
  m.openPrSession ||= openPrSessionStarted(world);
  m.claim++;
  if (!m.green) beginNextClaim(world);
  wrap(world);
}

// ---- hooks ----

const GREEN_STEP = /^Green's implementation is at commit "|^green pushed the commit "/;

Before({ tags: "@pbi-1150" }, function ({ pickle }) {
  const m = mine(this);
  if (pickle.steps.some((s) => GREEN_STEP.test(s.text))) {
    m.green = true;
    begin550(this);
    // The repo's gate commands, as PBI 550's Background names them, all reach the harness's fake npm.
    const p = m389(this);
    p.bddRun = 'npm run bdd -- --tags "not @local"';
    p.test = "npm test";
    p.lint = "npm run lint";
  }
});

BeforeStep({ tags: "@pbi-1150" }, function ({ pickleStep }) {
  if (!(this as { pbi18?: unknown }).pbi18) return;
  const text = pickleStep.text;
  if (text === "the cell runs" || text === "the cell runs as far as open-pr") return ready(this);
  if (text.startsWith("the next claim's cell runs from") || text.startsWith("a third claim's cell runs from")) return readyNext(this);
});

// ---- Given: the commit each stage pushes ----

function headIs(world: object, label: string) {
  const roles = ci292(world).roles;
  const known = roles.get(label);
  assert.ok(!known || known.kind === "head", `"${label}" already labels another commit: ${JSON.stringify(known)}`);
  roles.set(label, { kind: "head" });
  mine(world).subject = label;
}

function addresserFixIs(world: object, label: string) {
  const c = ci292(world);
  assert.ok(!c.roles.has(label), `"${label}" already labels a commit`);
  const n = [...c.roles.values()].filter((r) => r.kind === "fix").length + 1;
  c.roles.set(label, { kind: "fix", n });
  mine(world).subject = label;
}

Given(/^(green|open-pr|pr-review) pushed the commit "([^"]+)"$/, function (stage: string, label: string) {
  if (stage === "green") {
    pbi389.setLine(this, 1, "Tests pass. `run: npm test` `ci: ci`");
    m389(this).greenLabel = label;
    mine(this).subject = label;
    return;
  }
  if (stage === "open-pr") return headIs(this, label);
  raise(pr128(this), 1, { path: "src/totals.ts", line: 12, body: "Rename this variable." });
  addresserFixIs(this, label);
});

Given("open-pr pushes the PR's first head {string} at {string} UTC", function (label: string, at: string) {
  headIs(this, label);
  const m = mine515(this);
  m.t = Math.max(m.t, utc(at));
});

// ---- Given: the cell API's answers ----

function plan(world: object, label: string, scope: Scope, p: Pick<Plan, "tries" | "every">): Plan {
  const m = mine(world);
  const full: Plan = { label, scope, ...p };
  m.plans.push(full);
  m.planned = full;
  // Green's commit gets its label when Green makes it. Any other commit an earlier step named.
  if (!m.green) assert.ok(ci292(world).roles.has(label), `no commit is labelled "${label}"`);
  m.subject ??= label;
  return full;
}

const bodyOf = (text: string | null | undefined) => (text == null ? undefined : { error: text });

Given(/^the cell API answers (\d+)(?: "([^"]*)")? to every one of the (cell's|first claim's|next claim's) tries at asking for checks on "([^"]+)"(?:, the last time with "([^"]*)"|(, in every claim)| from "([^"]+)" UTC on)?$/,
  function (status: string, said: string | undefined, whose: string, label: string, last: string | undefined, every: string | undefined, from: string | undefined) {
    const scope: Scope = from ? { from: utc(from) } : every ? {} : { claim: whose === "next claim's" ? 2 : 1 };
    plan(this, label, scope, { tries: [], every: { status: Number(status), body: bodyOf(last ?? said) } });
  });

Given("the cell API answers 400, saying the run's branch doesn't hold {string}, when the cell asks for checks on it", function (label: string) {
  plan(this, label, { claim: 1 }, { tries: [], every: { status: 400, body: { error: `the commit isn't on ${BRANCH}` } } });
});

Given("the cell API answers {int} the first two times the cell asks for checks on {string}", function (status: number, label: string) {
  plan(this, label, { claim: 1 }, { tries: [{ status }, { status }], every: null });
});

Given("answers 400, saying the run's branch doesn't hold {string}, the third time", function (label: string) {
  const p = mine(this).planned;
  assert.ok(p && p.label === label, `no answer was planned for "${label}" before this one`);
  p.tries[2] = { status: 400, body: { error: `the commit isn't on ${BRANCH}` } };
});

Given("the cell API answers {int} the first time the cell asks for checks on {string}", function (status: number, label: string) {
  // PBI 259's "answers 409 the second time, because the run's lease generation moved on" adds to PBI 259's plan for the
  // call, so the plan's tries are that plan's own.
  const c = ctx259(this);
  const tries: (Answer | null)[] = [{ status }];
  c.plans.set("GET /checks", { tries });
  c.planned = "GET /checks";
  plan(this, label, { claim: 1 }, { tries, every: null });
});

Given("the cell API answers 503 to every one of the cell's tries at the call {string}", function (call: string) {
  assert.equal(call, "POST /pr", `this step fails only POST /pr, not ${call}`);
  const c = ctx259(this);
  c.plans.set(call, { tries: [], every: { status: 503 } });
  c.failing = call;
  mine(this).prFails = true;
});

// ---- Given: CI on the commit ----

Given("CI has passed on {string} by the next claim", function (label: string) {
  if (mine(this).green) return setCi(this, label, { check: "ci", status: "passed", url: "https://github.com/acme/widgets/actions/runs/7001" });
  // PBI 292's CI passes on a commit no step says otherwise about, so only a check left running on it has to finish.
  assert.ok(ci292(this).roles.has(label), `no commit is labelled "${label}"`);
  const r = mine515(this).running.get(label);
  if (r) r.done = true;
});

Given(/^the check "([^"]+)" is still running on "([^"]+)" when the (?:next|first) claim reads CI on it$/, function (check: string, label: string) {
  setRunning(this, label, [[check, "https://github.com/acme/widgets/actions/runs/7000"]]);
  // #701: on the PR's first head, the read meant is the one after open-pr's push, so the check runs once its session has.
  if (ci292(this).roles.get(label)?.kind === "head") mine515(this).running.get(label)!.afterOpenPrSession = true;
});

// ---- When ----

When("the cell runs as far as open-pr", { timeout: 60_000 }, async function () {
  await runTheCell(this);
});

When(/^the next claim's cell runs from (address|open-pr|pr-review), (\d+) minutes after (?:address|open-pr|pr-review) began waiting on "([^"]+)"$/, LONG,
  async function (stage: string, minutes: string, label: string) {
    if (shaNow(this, label)) minutesAfter(this, label, Number(minutes));
    await runNextClaim(this, stage);
  });

When(/^the next claim's cell runs from (address|open-pr|pr-review) at "([^"]+)" UTC$/, LONG, async function (stage: string, at: string) {
  const m = mine515(this);
  m.t = Math.max(m.t, utc(at));
  await runNextClaim(this, stage);
});

When(/^a third claim's cell runs from (address|open-pr|pr-review) at "([^"]+)" UTC$/, LONG, async function (stage: string, at: string) {
  // No second claim ran, so no third can.
  if ((this as { pbi423?: { noNextClaim: string | null } }).pbi423?.noNextClaim) return;
  const run = cell(this);
  const m = mine515(this);
  m.t = Math.max(m.t, utc(at));
  // PBI 423's next claim clones the item's branch afresh, where the second claim's clone is.
  const dir = join(run.root, "work-next");
  if (existsSync(dir)) renameSync(dir, join(run.root, `work-claim-${mine(this).claim - 1}`));
  await runNextClaim(this, stage);
});

// ---- Thens: the claims ----

function allCalls(world: object): Call[] {
  const m = mine(world);
  const run = cell(world);
  return [...m.claims.flat(), ...(m.claims.at(-1) === run.calls ? [] : run.calls)];
}

function claimCalls(world: object, n: number): Call[] {
  const m = mine(world);
  const run = cell(world);
  const all = m.claims.at(-1) === run.calls ? m.claims : [...m.claims, run.calls];
  assert.ok(all.length >= n, `only ${all.length} claim(s) ran`);
  return all[n - 1]!;
}

function describe(calls: Call[], error?: unknown): string {
  const t = calls.filter((x) => x.route === "/transition").at(-1);
  const s = calls.filter((x) => x.route === "/stage" && x.body.status !== "started").at(-1);
  return [
    t ? `its last transition was ${t.body.event}` : "it sent no transition",
    s ? `its last attempt, ${s.body.stageId} ${s.body.attempt}, ended ${s.body.status}: ${String(s.body.message ?? "").slice(0, 300)}` : "no attempt ended",
  ].join(", and ") + (error ? `; the cell then failed: ${error instanceof Error ? error.message : String(error)}` : "");
}

function endedThroughCiPending(world: object, calls: Call[], label: string, which: string) {
  const sha = shaOf(world, label);
  const ends = calls.filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started"));
  const last = ends.at(-1);
  assert.ok(last && last.route === "/stage" && last.body.status === "stopped" && last.body.ciPending,
    `the ${which} claim didn't end through ci_pending: ${describe(calls)}`);
  assert.equal(last.body.ciPending.sha, sha, `the ${which} claim ended through ci_pending on ${String(last.body.ciPending.sha)}, not ${label} (${short(sha)})`);
}

Then(/^the (first|second) claim ended through ci_pending on "([^"]+)"$/, function (which: string, label: string) {
  endedThroughCiPending(this, claimCalls(this, which === "first" ? 1 : 2), label, which);
});

Then("no attempt in the run counts against a stage's retries", function () {
  const charged = allCalls(this).filter((x) => x.route === "/stage" && (x.body.status === "failed" || x.body.retryCarry !== undefined));
  assert.deepEqual(charged.map((x) => `${x.body.stageId} ${x.body.attempt} ${x.body.status}: ${String(x.body.message ?? "").slice(0, 300)}`), [],
    "attempts in the run count against their stage's retries");
});

Then("the cell made every one of its tries at asking for checks on {string} before it ended its claim", function (label: string) {
  const run = cell(this);
  const m = mine(this);
  const sha = shaOf(this, label);
  const asks = m.tries.filter((t) => t.claim === m.claim && t.sha === sha);
  assert.ok(asks.length > 0, `the cell never asked for checks on ${label} (${short(sha)})`);
  const first = asks.filter((t) => t.callId === asks[0]!.callId);
  assert.equal(first.length, TRIES, `the cell tried ${first.length} times at asking for checks on ${label}, not every one of its ${TRIES} tries`);
  const stop = run.calls.findIndex((x) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending?.sha === sha);
  assert.ok(stop >= 0, `the cell didn't end its claim through ci_pending on ${label}: ${describe(run.calls, run.error)}`);
  assert.ok(stop > first.at(-1)!.index, "the cell ended its claim before its last try at asking for checks");
});

Then(/^the cell asked for checks on "([^"]+)" exactly (once|twice|\d+ times)$/, function (label: string, count: string) {
  const m = mine(this);
  const sha = shaOf(this, label);
  const n = count === "once" ? 1 : count === "twice" ? 2 : Number(count.split(" ")[0]);
  const asks = m.tries.filter((t) => t.claim === m.claim && t.sha === sha);
  assert.ok(asks.length > 0, `the cell never asked for checks on ${label}`);
  const first = asks.filter((t) => t.callId === asks[0]!.callId);
  assert.equal(first.length, n, `the cell asked for checks on ${label} ${first.length} times: ${first.map((t) => t.status).join(", ")}`);
});

// ---- Thens: the stage's attempt ----

/** The ended report of the attempt of `stage` that first asked for checks on the scenario's commit, in the latest claim. */
function attemptOf(world: object, stage: string): Record<string, any> {
  const run = cell(world);
  const m = mine(world);
  const sha = m.subject ? shaNow(world, m.subject) : null;
  const ask = m.tries.find((t) => t.claim === m.claim && t.stage === stage && (sha ? t.sha === sha : t.call === "POST /pr"))
    ?? (m.prFails ? m.tries.find((t) => t.claim === m.claim && t.stage === stage && t.call === "POST /pr") : undefined);
  if (!ask) {
    assert.ok(!sha, `no ${stage} attempt asked for checks on ${m.subject} (${short(sha ?? "")}): the cell asked at ${m.tries.map((t) => `${t.call} ${short(t.sha)} in ${t.stage}`).join(", ") || "nothing"}`);
    const ended = run.calls.find((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status !== "started");
    assert.ok(ended, `no ${stage} attempt ended: ${describe(run.calls, run.error)}`);
    return ended.body;
  }
  const started = run.calls.slice(0, ask.index + 1).filter((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status === "started").at(-1);
  assert.ok(started, `no ${stage} attempt had started when the cell asked`);
  const ended = run.calls.slice(ask.index + 1).find((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status !== "started" && x.body.attempt === started.body.attempt);
  assert.ok(ended, `the ${stage} attempt ${started.body.attempt} that asked never ended`);
  return ended.body;
}

/** Asserts the attempt of `stage` that read CI on the scenario's commit ended stopped. */
export function assertStopped(world: object, stage: string): void {
  const b = attemptOf(world, stage);
  assert.equal(b.status, "stopped", `the ${stage} attempt ${b.attempt} ended ${b.status}: ${b.message ?? ""}`);
}

/** True in a #1150 scenario, whose world holds this file's state. */
export const isPbi1150 = (world: object): boolean => (world as { pbi1150?: Mine }).pbi1150 !== undefined;

// PBI 1167 defines "the pr-review attempt is recorded as stopped", and calls assertStopped in a #1150 scenario.
Then(/^the (address|green|open-pr) attempt is recorded as stopped$/, function (stage: string) {
  if (isPbi1320(this)) return assertRecordedAs(this, stage, "stopped");
  assertStopped(this, stage);
});

Then("the address attempt doesn't end as failed", function () {
  const b = attemptOf(this, "address");
  assert.notEqual(b.status, "failed", `the address attempt ${b.attempt} ended failed: ${b.message ?? ""}`);
});

Then(/^the (address|open-pr) attempt ends failed$/, function (stage: string) {
  const b = attemptOf(this, stage);
  assert.equal(b.status, "failed", `the ${stage} attempt ${b.attempt} ended ${b.status}: ${b.message ?? ""}`);
});

Then(/^the (address|open-pr) attempt counts against the stage's retries$/, function (stage: string) {
  const b = attemptOf(this, stage);
  assert.equal(b.status, "failed", `the ${stage} attempt ${b.attempt} ended ${b.status}, which doesn't count against the stage's retries: ${b.message ?? ""}`);
});

/**
 * The message of the attempt of `stage` that ended the latest claim through ci_pending on the scenario's commit: the
 * stopped attempt whose message names the call, the commit and the last answer.
 */
function stoppedMessage(world: object, stage: string): string {
  const run = cell(world);
  const m = mine(world);
  assert.ok(m.subject, "no step named the commit the stage pushed");
  const sha = shaOf(world, m.subject);
  const stop = run.calls.find((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status === "stopped" && x.body.ciPending?.sha === sha);
  assert.ok(stop, `no ${stage} attempt was recorded as stopped through ci_pending on ${m.subject} (${short(sha)}): ${describe(run.calls, run.error)}`);
  return String(stop.body.message ?? "");
}

const messageOf = (world: object, stage: string) => String(attemptOf(world, stage).message ?? "");

function namesCall(m: string, call: string) {
  assert.ok(m.includes(call), `the message doesn't name the call ${call}: ${m}`);
}

function namesCommit(world: object, m: string, label: string) {
  const sha = shaOf(world, label);
  assert.ok(m.includes(short(sha)), `the message doesn't name the commit ${label} (${short(sha)}): ${m}`);
}

function givesAnswer(m: string, status: string, text?: string) {
  assert.ok(new RegExp(`\\b${status}\\b`).test(m), `the message doesn't give the answer ${status}: ${m}`);
  if (text !== undefined) assert.ok(m.includes(text), `the message doesn't give the answer "${text}": ${m}`);
}

Then("the address attempt's message names the call {string}", function (call: string) {
  namesCall(stoppedMessage(this, "address"), call);
});

Then("the address attempt's message names the commit {string}", function (label: string) {
  namesCommit(this, stoppedMessage(this, "address"), label);
});

Then(/^the address attempt's message gives the last answer, (\d+) "([^"]*)"$/, function (status: string, text: string) {
  givesAnswer(stoppedMessage(this, "address"), status, text);
});

Then(/^the (green|open-pr|pr-review) attempt's message names the call "([^"]+)", the commit "([^"]+)" and the last answer, (\d+)$/,
  function (stage: string, call: string, label: string, status: string) {
    const m = stoppedMessage(this, stage);
    namesCall(m, call);
    namesCommit(this, m, label);
    givesAnswer(m, status);
  });

Then("the attempt's message names the call {string}", function (call: string) {
  namesCall(messageOf(this, "open-pr"), call);
});

// ---- Thens: the event log ----

function ciPendingStops(world: object): Call[] {
  return allCalls(world).filter((x) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending);
}

Then("the item's event log holds no {string} transition for {string}", function (event: string, label: string) {
  assert.equal(event, "ci_pending", `the cell API makes no "${event}" transition this step reads`);
  const sha = shaNow(this, label);
  const stops = ciPendingStops(this).filter((x) => sha === null || x.body.ciPending.sha === sha);
  assert.deepEqual(stops.map((x) => x.body.ciPending), [], `the run ended claims through ci_pending on ${label}`);
});

Then("the item's event log holds no {string} transition", function (event: string) {
  assert.equal(event, "ci_pending", `the cell API makes no "${event}" transition this step reads`);
  assert.deepEqual(ciPendingStops(this).map((x) => x.body.ciPending), [], "the run ended claims through ci_pending");
});

// ---- Thens: the next claim ----

Then("in the next claim the green agent ran {int} times", function (n: number) {
  nextClaim(this);
  const own = cell(this).agentCalls.filter((a) => a.stage === "green" && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done"));
  assert.equal(own.length, n, "the green agent's runs in the next claim");
});

Then("line {int} of Green's gate passed at {string}, with the check {string} as its reason", function (line: number, label: string, check: string) {
  nextClaim(this);
  const sha = shaOf(this, label);
  const stored = allCalls(this).filter((x) => x.route === "/policy-results" && x.body.file === "dod" && x.body.stageId === "green" && x.body.checkedSha === sha);
  const verdicts = stored.flatMap((x) => (x.body.verdicts ?? []) as { index: number; status: string; reason: string }[]).filter((v) => v.index === line);
  assert.ok(verdicts.length > 0, `Green stored no verdict for line ${line} at ${label} (${short(sha)}): it stored Definition of Done results at ${allCalls(this).filter((x) => x.route === "/policy-results").map((x) => short(String(x.body.checkedSha))).join(", ") || "nothing"}`);
  const v = verdicts.at(-1)!;
  assert.equal(v.status, "passed", `line ${line} ${v.status} at ${label}: ${v.reason}`);
  assert.ok(namesWord(v.reason, check), `line ${line}'s reason doesn't name the check "${check}": ${v.reason}`);
});

Then("the PR reviewer never reviewed {string}", function (label: string) {
  const sha = shaNow(this, label);
  if (!sha) return;
  const c = pr128(this);
  const saw = c.reviewerCalls.filter((r) => r.head === sha || r.prompt.includes(sha));
  assert.deepEqual(saw.map((r) => short(r.head)), [], `the PR reviewer reviewed ${label} (${short(sha)})`);
});

// ---- Thens: the pending-CI question ----

function question(world: object): string {
  const run = cell(world);
  const t = run.calls.filter((x) => x.route === "/transition").at(-1);
  assert.ok(t, `the last claim sent no transition: ${describe(run.calls, run.error)}`);
  return String(t.body.question?.body ?? "");
}

Then("the item moves to NeedsInput, with the pending-CI question about {string}", function (label: string) {
  const run = cell(this);
  const t = run.calls.filter((x) => x.route === "/transition").at(-1);
  assert.ok(t, `the last claim sent no transition: ${describe(run.calls, run.error)}`);
  assert.equal(next("InProgress", t.body.event as ItemEvent), "NeedsInput", `the item moved on through ${t.body.event}, not to NeedsInput`);
  const q = String(t.body.question?.body ?? "");
  assert.match(q, PENDING_CI, `the question isn't the pending-CI question: ${q}`);
  const sha = shaOf(this, label);
  assert.ok(q.includes(short(sha)), `the question isn't about ${label} (${short(sha)}): ${q}`);
});

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

Then("the question says the last read of CI on {string} failed", function (label: string) {
  const q = question(this);
  const sha = shaOf(this, label);
  assert.ok(q.includes(short(sha)), `the question doesn't name ${label} (${short(sha)}): ${q}`);
  const said = sentences(q).some((s) => /\bCI\b/.test(s) && /\bread\b/i.test(s) && /\bfail(ed|s)?\b/i.test(s));
  assert.ok(said, `the question doesn't say the last read of CI failed: ${q}`);
});

Then(/^the question gives the last answer, (\d+)(?: "([^"]*)")?$/, function (status: string, text: string | undefined) {
  const q = question(this);
  assert.ok(new RegExp(`\\b${status}\\b`).test(q), `the question doesn't give the answer ${status}: ${q}`);
  // Cucumber passes null for the optional text when the step leaves it out.
  if (text != null) assert.ok(q.includes(text), `the question doesn't give the answer "${text}": ${q}`);
});

Then("the question doesn't say {string}", function (text: string) {
  const q = question(this);
  assert.ok(!q.includes(text), `the question says "${text}": ${q}`);
});
