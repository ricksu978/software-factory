// Step definitions for features/pbi-858-just-pushed-commit-not-on-branch-waits-on-ci.feature.
//
// Every scenario runs the engine through PBI 18's harness, on PBI 550's harness for Green's gate (its fake npm, clock,
// CI by label and scripted Green agent, whose first commit in the first claim is labelled as Green's implementation),
// with #1150's tries at `GET /checks` over it (#1150's enterGreen, ready and readyNext). On top of them:
//
// - The cell API's 400. A step that says the cell API answers 400, saying the branch doesn't hold a commit, plans that
//   answer on #1150's tries at asking for checks on the commit: a 400 whose body is the cell API's own words for it,
//   `<sha> isn't on factory/pbi-482-r1` (src/control/cell-api.ts), through the cell's own rejectedReport, so the engine
//   sees the Rejected the real client throws. "When the cell asks" and "to the first claim's request" hold in the claim
//   that runs next after the step, "whenever ..., in every claim" in all of them, and "when open-pr asks" in the claim
//   that runs next, for the PR's first head. "Would answer ... if the cell asked" is the same plan.
// - The PR's first head. "open-pr pushes the PR's first head <label>" is PBI 423's step. Here the label names the first
//   commit the cell asks for checks on while open-pr runs that isn't one of Green's commits, as PBI 292's "head" does.
// - A claim. The first is the one "the cell runs" or "the cell has run" runs, or the one an earlier claim's step runs
//   itself. "The next claim's cell" runs as PBI 550's next claim from green does, on PBI 423's runNextClaim, and a third
//   claim from the second the same way. "<n> minutes after Green began waiting on <commit>" moves the clock to n minutes
//   after the first read of CI on the commit, and "at <time> UTC" to that time, before the claim runs.
// - A push. "Green's gate pushed <commit> to the item's branch, and the push succeeded" when, in the claim the commit was
//   made, while a Green attempt ran, the cell asked for checks on it and origin's item branch was at it. "Open-pr pushed
//   <commit> ... in this claim" the same, at open-pr, for a commit origin's branch didn't hold when the claim began.
//   "Green's gate's push of <commit> is rejected" gives origin a pre-receive hook that declines every push while a
//   Green attempt runs, as GitHub's rules decline one.
// - "The green attempt" is #1150's: the attempt of the stage in which the cell first asked for checks on the scenario's
//   commit, in the latest claim. Its message is that attempt's ended report's.
// - "The item's retries show <n> of Green's retries spent" when n green attempts in the run were reported failed, and no
//   green report handed a later claim more tries spent than that.
// - Green's agent: its own prompted calls, as PBI 550 counts them, each logged with the claim and where in the claim's
//   calls it came. "The first green attempt ran no agent" when none came between that attempt's start and its end.
//   "That attempt's findings say CI failed on <commit>" when its ended report's message or failure reason, or the brief
//   of the next green attempt in the claim, says so as PBI 292 words it.
// - Run detail: the SPA's RunDetail page rendered from the item as the API would answer it, with each attempt the cell
//   reported, its status and its message, as the cell API stores them (the message kept to its first 500 characters).
// - §10's "Network blips to GitHub" is the design spec's item of §10 that starts with that name, read as text. "The 400
//   passage" is the part of it from the first sentence that names the 400 and a commit the cell pushed in its own claim.
//
// Given and When only set up and record. Every assertion is in a Then.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saysFailedOn } from "./pbi-292.steps.ts";
import { ctx as ci292 } from "./pbi-292.steps.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { nextClaim, runNextClaim } from "./pbi-423.steps.ts";
import { allCalls, assertStopped, claimCalls, enterGreen, mine as mine1150, plan, ready, readyNext, shaNow } from "./pbi-1150.steps.ts";
import { m389, mine as mine550, prepare as prepare550, setCi } from "./pbi-550.steps.ts";
import { renderPage } from "../support/split-services.ts";

const BRANCH = "factory/pbi-482-r1";
const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
const LONG = { timeout: 180_000 };
const MIN = 60_000;
const CUT = 500;

type Call = CellCtx["calls"][number];
type AgentLog = { claim: number; stage: string; index: number };
type Mine = {
  /** The claims that have run, so a plan "when the cell asks" holds in the next. */
  ran: number;
  /** PBI 423's label for the PR's first head, which the first open-pr ask at a commit not Green's names. */
  openPrHead: string | null;
  /** Whether open-pr's scripted agent has made the PR's first head. */
  openPrCommitted: boolean;
  /** Origin's item branch when each claim began, by claim. */
  originAt: Map<number, string>;
  agents: AgentLog[];
  page: string | null;
  spec: string | null;
};

export const isPbi858 = (world: object): boolean => (world as { pbi858?: Mine }).pbi858 !== undefined;

function mine(world: object): Mine {
  const w = world as { pbi858?: Mine };
  assert.ok(w.pbi858, "this isn't a #858 scenario");
  return w.pbi858;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const utc = (s: string) => Date.parse(`${s.replace(" ", "T")}:00Z`);
const originHead = (run: CellCtx) => git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH);

function shaOf(world: object, label: string): string {
  const sha = shaNow(world, label);
  assert.ok(sha, `the cell never asked for checks on, nor made, the commit labelled "${label}"`);
  return sha;
}

function describe(calls: Call[]): string {
  const ends = calls.filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started"));
  return ends.map((x) => x.route === "/transition" ? `transition ${x.body.event}` : `${x.body.stageId} ${x.body.attempt} ${x.body.status}: ${String(x.body.message ?? "").slice(0, 200)}`).join("; ") || "nothing ended";
}

// ---- hooks ----

Before({ tags: "@pbi-858" }, function () {
  (this as { pbi858?: Mine }).pbi858 = { ran: 0, openPrHead: null, openPrCommitted: false, originAt: new Map(), agents: [], page: null, spec: null };
  enterGreen(this);
  // The PR's first head is the first commit asked about at open-pr that isn't one of Green's.
  mine1150(this).onAsk = (sha, stage) => {
    const m = mine(this);
    if (!m.openPrHead || stage !== "open-pr" || shaNow(this, m.openPrHead)) return;
    if ([...m389(this).labels.values()].includes(sha)) return;
    ci292(this).roles.set(m.openPrHead, { kind: "sha", sha });
  };
});

const AGENT_LOGGED = Symbol("pbi858");

/** Logs Green's own agent calls with where in the claim they came, over PBI 550's scripted agent. */
function logAgents(world: object) {
  const run = cell(world);
  const prev = run.agent as (CellCtx["agent"] & { [AGENT_LOGGED]?: boolean }) | undefined;
  if (!prev || prev[AGENT_LOGGED]) return;
  const logged = (async (a: { prompt: string; mode: string; agent?: string }, base: (a: any) => Promise<any>) => {
    const own = !a.agent && a.mode !== "judge" && !String(a.prompt).startsWith("# Definition of Done");
    if (run.stage === "green" && own) mine(world).agents.push({ claim: mine550(world).claim, stage: run.stage, index: run.calls.length });
    const r = await prev(a, base);
    // Open PR's first head is a commit of its own, which its scripted agent makes on its first call of the run.
    const m = mine(world);
    const cwd = (a as { cwd?: string }).cwd;
    if (run.stage === "open-pr" && own && m.openPrHead && !m.openPrCommitted && cwd) {
      m.openPrCommitted = true;
      writeFileSync(join(cwd, "open-pr.txt"), "the PR's first head\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-q", "-m", `work for ${m.openPrHead}`);
    }
    return r;
  }) as NonNullable<CellCtx["agent"]> & { [AGENT_LOGGED]?: boolean };
  logged[AGENT_LOGGED] = true;
  run.agent = logged;
}

/** Readies the first claim. */
function first(world: object) {
  ready(world);
  logAgents(world);
  const m = mine(world);
  m.originAt.set(1, originHead(cell(world)));
}

BeforeStep({ tags: "@pbi-858" }, function ({ pickleStep }) {
  if (!(this as { pbi18?: unknown }).pbi18) return;
  if (pickleStep.text === "the cell runs") first(this);
  // PBI 550's own next claim from green: the claim before it is kept, and the tries go over it again.
  if (pickleStep.text === "the next claim's cell runs from green") beginNext(this);
});

/** Readies the claim after the latest: #1150's tries, and what this file logs. */
function beginNext(world: object) {
  const m = mine(world);
  m.ran = Math.max(m.ran, mine550(world).claim);
  readyNext(world);
  logAgents(world);
  m.originAt.set(mine550(world).claim + 1, originHead(cell(world)));
}

/** Runs the claim after the latest from green, as PBI 550's next claim does, at `at` on the clock when given. */
export async function claimFromGreen(world: object, at?: number) {
  const m5 = mine550(world);
  const n = m5.claim + 1;
  beginNext(world);
  if (at !== undefined) m5.t = Math.max(m5.t, at);
  m5.claim = n;
  m5.greenCalls = 0;
  prepare550(world);
  const run = cell(world);
  const before = mine1150(world).claims.flat();
  // PBI 423's next claim clones the item's branch afresh, where the claim before's clone is.
  const dir = join(run.root, "work-next");
  if (existsSync(dir)) renameSync(dir, join(run.root, `work-claim-${n - 1}`));
  await runNextClaim(world, "green");
  // PBI 423 keeps the claim just before as the earlier calls. The run's earlier calls are every claim's before this.
  if (n > 2) run.earlierCalls = before;
}

/** The time `minutes` after the cell first asked for checks on `label`. */
function minutesAfter(world: object, label: string, minutes: number): number {
  const m5 = mine550(world);
  const sha = shaNow(world, label);
  const firstRead = sha ? m5.reads.find((r) => r.sha === sha) : undefined;
  return (firstRead?.at ?? m5.t) + minutes * MIN;
}

// ---- Given: the cell API's 400 ----

/** The cell API's 400 for a commit the run's branch doesn't hold, in its own words, naming the commit once it's known. */
function notOnBranch(world: object, label: string) {
  return { status: 400, body: { toJSON: () => ({ error: `${shaNow(world, label) ?? label} isn't on ${BRANCH}` }) } };
}

function planFor(world: object, label: string, branch: string, every: boolean) {
  assert.equal(branch, BRANCH, `the run's branch is ${BRANCH}, not ${branch}`);
  const next = mine(world).ran + 1;
  plan(world, label, every ? {} : { claim: next }, { tries: [], every: notOnBranch(world, label) });
}

Given(/^the cell API answers 400, saying "([^"]+)" doesn't hold "([^"]+)", (when the cell asks for checks on it|to the first claim's request for checks on it|whenever the cell asks for checks on it, in every claim)$/,
  function (branch: string, label: string, when: string) {
    planFor(this, label, branch, when.startsWith("whenever"));
  });

Given("the cell API would answer 400, saying {string} doesn't hold {string}, if the cell asked for checks on it", function (branch: string, label: string) {
  planFor(this, label, branch, false);
});

Given("the cell API answers 400, saying {string} doesn't hold {string}, when open-pr asks for checks on it", function (branch: string, label: string) {
  mine(this).openPrHead = label;
  planFor(this, label, branch, false);
});

// ---- Given: Green and CI ----

Given("Green's retries are {int}", function (n: number) {
  cell(this).editSop = (sop: { stages: { id: string; retries?: number }[] }) => {
    const stage = sop.stages.find((s) => s.id === "green");
    if (stage) stage.retries = n;
  };
});

Given("Green's gate pushes {string} at {string} UTC", function (label: string, at: string) {
  m389(this).greenLabel = label;
  const m5 = mine550(this);
  m5.t = Math.max(m5.t, utc(at));
});

Given("Green's gate's push of {string} to {string} is rejected", function (label: string, branch: string) {
  assert.equal(branch, BRANCH, `the run's branch is ${BRANCH}, not ${branch}`);
  assert.equal(m389(this).greenLabel, label, `Green's implementation is ${String(m389(this).greenLabel)}, not ${label}`);
  const run = cell(this);
  // PBI 550's fake npm reads the stage the cell last reported started from this file, which the hook reads too.
  const where = join(run.root, "pbi550-stage.json");
  const hook = join(run.origin, "hooks", "pre-receive");
  writeFileSync(hook, [
    "#!/bin/sh",
    `if grep -q '"stage":"green"' ${JSON.stringify(where)} 2>/dev/null; then`,
    `  echo "error: GH013: Repository rule violations found for refs/heads/${BRANCH}." >&2`,
    "  exit 1",
    "fi",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(hook, 0o755);
});

Given("the repo host shows {string} on {string} by the next claim", function (label: string, branch: string) {
  // The plan for the first claim's request ends with it: the next claim's request reads CI as the harness has it.
  assert.equal(branch, BRANCH, `the run's branch is ${BRANCH}, not ${branch}`);
  const p = mine1150(this).plans.filter((x) => x.label === label);
  assert.ok(p.length > 0 && p.every((x) => x.scope.claim === 1), `the 400 for "${label}" isn't planned for the first claim alone`);
});

/** #858's "CI has passed on <commit>", for PBI 515's step: Green's commit's CI on PBI 550's harness. */
export function ciPassed(world: object, label: string): void {
  setCi(world, label, { check: "ci", status: "passed", url: "https://github.com/acme/widgets/actions/runs/7001" });
}

Given("CI has failed on {string} by the next claim, with the check {string} failing", function (label: string, check: string) {
  setCi(this, label, { check, status: "failed", url: "https://github.com/acme/widgets/actions/runs/7002", failing: ["Criterion 1 holds"] });
});

Given("an earlier claim's Green pushed {string} and ended through ci_pending while the check {string} was still running on it", LONG, async function (label: string, check: string) {
  const p = m389(this);
  assert.equal(p.greenLabel, label, `Green's implementation is ${String(p.greenLabel)}, not ${label}`);
  mine550(this).pushed = label;
  setCi(this, label, { check, status: "running" });
  first(this);
  await runTheCell(this);
  mine(this).ran = 1;
  // How CI on the commit goes on is for the steps after this one: the cell API's answer about it.
  setCi(this, label, { check, status: "passed", url: "https://github.com/acme/widgets/actions/runs/7001" });
});

Given("the cell has run", LONG, async function () {
  first(this);
  await runTheCell(this);
  mine(this).ran = 1;
});

// ---- When ----

// "The cell runs from green" is #638's step, which hands a scenario of this feature to claimFromGreen.

When(/^(?:the next|a third) claim's cell runs from green, (\d+) minutes after Green began waiting on "([^"]+)"$/, LONG, async function (minutes: string, label: string) {
  await claimFromGreen(this, minutesAfter(this, label, Number(minutes)));
});

When(/^(?:the next|a third) claim's cell runs from green at "([^"]+)" UTC$/, LONG, async function (at: string) {
  await claimFromGreen(this, utc(at));
});

When("the owner opens Run detail for item {int}'s run", async function (_item: number) {
  const run = cell(this);
  const reports = allCalls(this).filter((x) => x.route === "/stage");
  // Each attempt is one row, as the cell API keeps it: its started report, then its closing one.
  const rows = new Map<string, Record<string, any>>();
  for (const r of reports) {
    const key = `${r.body.stageId}#${r.body.attempt}#${rows.size}`;
    const open = [...rows.entries()].reverse().find(([k, v]) => k.startsWith(`${r.body.stageId}#${r.body.attempt}#`) && v.status === "started");
    if (r.body.status === "started" || !open) rows.set(key, { stage_id: r.body.stageId, attempt: r.body.attempt, status: r.body.status, started_at: "2026-12-06T09:00:00Z", ended_at: null, message: null });
    const row = r.body.status === "started" ? rows.get(key)! : open ? open[1] : rows.get(key)!;
    if (r.body.status !== "started") {
      row.status = r.body.status;
      row.ended_at = "2026-12-06T09:01:00Z";
      row.message = r.body.message === undefined ? null : String(r.body.message).slice(0, CUT);
    }
  }
  const stages = [...rows.values()].map((s) => ({ model: "claude-opus", effort: "medium", tokens_in: 0, tokens_out: 0, cost_usd: 0, transcript_ref: null, ...s }));
  const data = {
    item: { id: "item-482", external_id: "482", repo: "acme/widgets", title: "Item 482", state: run.result === "stopped" ? "Queued" : "InProgress" },
    run: { sop_version: "0.1.0", config_sha: "c0ffee", scenarios_sha: null, features_lock_sha: null, risk_tier: null, tier_reasons: null, next_stage: "green", open: true },
    policies: [], stages, readiness: [], question: null, criteria: null, scope: null, pending: [], features: [], verdicts: [],
    linkBlobs: false, controls: null,
  };
  mine(this).page = await renderPage("item", data, { zone: "UTC", now: new Date("2026-12-06T10:00:00Z") });
});

When("the owner reads the {string} entry of the spec's §10", function (title: string) {
  const html = readFileSync(SPEC, "utf8");
  const section = html.split(/(?=<h2\b)/).find((p) => {
    const m = /^<h2\b[^>]*>\s*<span class="n">(\d+)<\/span>/.exec(p);
    return m !== null && Number(m[1]) === 10;
  }) ?? "";
  const items = [...section.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => textOf(m[1]!));
  mine(this).spec = items.find((t) => t.startsWith(title)) ?? null;
});

// ---- Thens: the push ----

/** The reads of CI on `sha` in `claim` while `stage` ran, with origin's item branch then. */
function readsOf(world: object, sha: string, stage: string, claim?: number) {
  return mine550(world).reads.filter((r) => r.sha === sha && r.stage === stage && (claim === undefined || r.claim === claim));
}

Then("Green's gate pushed {string} to the item's branch, and the push succeeded", function (label: string) {
  const sha = shaOf(this, label);
  const reads = readsOf(this, sha, "green", 1);
  assert.ok(reads.length > 0, `the cell never asked for checks on ${label} (${short(sha)}) while Green ran: it asked on ${mine550(this).reads.map((r) => `${short(r.sha)} in ${r.stage}`).join(", ") || "nothing"}`);
  assert.ok(reads.some((r) => r.origin === sha), `origin's item branch wasn't at ${label} (${short(sha)}) when the cell asked for checks on it: it was at ${reads.map((r) => short(r.origin)).join(", ")}`);
});

Then("open-pr pushed {string} to the item's branch in this claim, and the push succeeded", function (label: string) {
  const m = mine(this);
  const sha = shaOf(this, label);
  const claim = mine550(this).claim;
  const reads = readsOf(this, sha, "open-pr", claim);
  assert.ok(reads.length > 0, `the cell never asked for checks on ${label} (${short(sha)}) while open-pr ran`);
  assert.ok(reads.some((r) => r.origin === sha), `origin's item branch wasn't at ${label} (${short(sha)}) when open-pr asked for checks on it`);
  const before = m.originAt.get(claim);
  assert.ok(before, "origin's item branch wasn't read when the claim began");
  const run = cell(this);
  let held = true;
  try { execFileSync("git", ["--git-dir", run.origin, "merge-base", "--is-ancestor", sha, before], { cwd: run.root }); } catch { held = false; }
  assert.ok(!held, `origin's item branch already held ${label} (${short(sha)}) when the claim began, so open-pr didn't push it in this claim`);
});

Then("the cell pushed no commit in this claim", function () {
  const m = mine(this);
  const run = cell(this);
  const claim = mine550(this).claim;
  const before = m.originAt.get(claim);
  assert.ok(before, "origin's item branch wasn't read when the claim began");
  assert.equal(short(originHead(run)), short(before), `origin's item branch moved from ${short(before)} in this claim`);
});

// ---- Thens: the attempts ----

/** The ended report of the attempt in which the cell first asked for checks on the scenario's commit, latest claim. */
function greenAttempt(world: object): Record<string, any> {
  const m1 = mine1150(world);
  const run = cell(world);
  const sha = m1.subject ? shaNow(world, m1.subject) : null;
  const label = m389(world).greenLabel;
  const target = sha ?? (label ? shaNow(world, label) : null);
  assert.ok(target, "no step named Green's commit, or Green never made it");
  const ask = m1.tries.find((t) => t.claim === m1.claim && t.stage === "green" && t.sha === target);
  if (!ask) {
    // No attempt asked for checks on it, as when Green's push of it failed: the attempt is the claim's latest green one.
    const ended = run.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started").at(-1);
    assert.ok(ended, `no green attempt asked for checks on ${short(target)} or ended in this claim: ${describe(run.calls)}`);
    return ended.body;
  }
  const started = run.calls.slice(0, ask.index + 1).filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started").at(-1);
  assert.ok(started, "no green attempt had started when the cell asked");
  const ended = run.calls.slice(ask.index + 1).find((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started" && x.body.attempt === started.body.attempt);
  assert.ok(ended, `the green attempt ${started.body.attempt} that asked never ended`);
  return ended.body;
}

/** #858's "the green attempt ends failed", for PBI 259's step. */
export function greenEndsFailed(world: object): void {
  const b = greenAttempt(world);
  assert.equal(b.status, "failed", `the green attempt ${b.attempt} ended ${b.status}: ${b.message ?? ""}`);
}

/** #858's "the green attempt counts against the stage's retries", for #1167's step. */
export function greenCharged(world: object): void {
  const b = greenAttempt(world);
  assert.ok(b.status === "failed" || b.retryCarry !== undefined, `the green attempt ${b.attempt} ended ${b.status}, and handed the next claim no retry: ${b.message ?? ""}`);
}

Then("the next claim's green attempt is recorded as stopped", function () {
  nextClaim(this);
  assertStopped(this, "green");
});

Then("no attempt in the run ends as failed", function () {
  const failed = allCalls(this).filter((x) => x.route === "/stage" && x.body.status === "failed");
  assert.deepEqual(failed.map((x) => `${x.body.stageId} ${x.body.attempt}: ${String(x.body.message ?? "").slice(0, 300)}`), [], "attempts in the run ended failed");
});

Then("open-pr didn't run", function () {
  const started = allCalls(this).filter((x) => x.route === "/stage" && x.body.stageId === "open-pr" && x.body.status === "started");
  assert.equal(started.length, 0, `open-pr ran ${started.length} attempt(s): ${describe(allCalls(this))}`);
});

Then("the item's retries show {int} of Green's retries spent", function (n: number) {
  const reports = allCalls(this).filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started");
  const failed = reports.filter((x) => x.body.status === "failed").length;
  const carried = Math.max(0, ...reports.map((x) => Number(x.body.retryCarry?.tried ?? 0)));
  assert.equal(Math.max(failed, carried), n, `Green's retries spent: ${describe(allCalls(this))}`);
});

Then("the item's event log holds just the earlier claim's {string} transition for {string}", function (event: string, label: string) {
  assert.equal(event, "ci_pending", `the cell API makes no "${event}" transition this step reads`);
  const sha = shaOf(this, label);
  const stops = (calls: Call[]) => calls.filter((x) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending?.sha === sha);
  const earlier = stops(claimCalls(this, 1));
  const now = stops(cell(this).calls);
  assert.equal(earlier.length, 1, `the earlier claim ended through ci_pending on ${label} ${earlier.length} times`);
  assert.deepEqual(now.map((x) => x.body.ciPending), [], `this claim ended through ci_pending on ${label} (${short(sha)}) too`);
});

// ---- Thens: the next claim ----

Then("in the next claim the cell asked for checks on {string}", function (label: string) {
  nextClaim(this);
  const sha = shaOf(this, label);
  const reads = mine550(this).reads.filter((r) => r.claim === 2 && r.sha === sha);
  assert.ok(reads.length > 0, `in the next claim the cell never asked for checks on ${label} (${short(sha)}): it asked on ${mine550(this).reads.filter((r) => r.claim === 2).map((r) => short(r.sha)).join(", ") || "nothing"}`);
});

Then("in the next claim Green pushed no commit", function () {
  nextClaim(this);
  const made = [...m389(this).labels.keys()].filter((k) => k.startsWith("green-2-") || k === mine550(this).fixLabel);
  assert.deepEqual(made, [], "in the next claim Green made commits");
  const label = m389(this).greenLabel;
  assert.ok(label, "no step named Green's commit");
  const sha = shaOf(this, label);
  const moved = mine550(this).reads.filter((r) => r.claim === 2 && r.stage === "green" && r.origin !== sha);
  assert.deepEqual(moved.map((r) => short(r.origin)), [], `origin's item branch moved on from ${label} while Green ran in the next claim`);
});

/** The first green attempt of the next claim: its started and ended reports' places in the claim's calls. */
function firstGreenOfNext(world: object): { from: number; to: number; body: Record<string, any> } {
  const calls = nextClaim(world).calls;
  const from = calls.findIndex((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
  assert.ok(from >= 0, `no green attempt started in the next claim: ${describe(calls)}`);
  const attempt = calls[from]!.body.attempt;
  const to = calls.findIndex((x, i) => i > from && x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started" && x.body.attempt === attempt);
  assert.ok(to >= 0, `the next claim's first green attempt ${attempt} never ended`);
  return { from, to, body: calls[to]!.body };
}

Then("in the next claim the first green attempt ran no agent", function () {
  const a = firstGreenOfNext(this);
  const ran = mine(this).agents.filter((x) => x.claim === 2 && x.index > a.from && x.index <= a.to);
  assert.equal(ran.length, 0, `the next claim's first green attempt ${a.body.attempt} ran Green's agent ${ran.length} time(s)`);
});

Then("that attempt's findings say CI failed on {string}", function (label: string) {
  const a = firstGreenOfNext(this);
  const sha = shaOf(this, label);
  const run = cell(this);
  const next = mine(this).agents.filter((x) => x.claim === 2 && x.index > a.to);
  const own = run.agentCalls.filter((x) => x.stage === "green" && !x.agent && x.mode !== "judge" && !x.prompt.startsWith("# Definition of Done"));
  const texts = [String(a.body.message ?? ""), String(a.body.failureReason ?? ""), ...(next.length && own.length ? [own[0]!.prompt] : [])];
  assert.ok(texts.some((t) => saysFailedOn(t, sha)), `the next claim's first green attempt ${a.body.attempt} ended ${a.body.status}, and its findings don't say CI failed on ${label} (${short(sha)}): ${texts.map((t) => t.slice(0, 300)).join(" | ")}`);
});

// ---- Thens: Run detail ----

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', mdash: "-", ndash: "-", sect: "§", hellip: "..." };

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ").trim()
    .replace(/ ([.,;:!?])/g, "$1");
}

/** The Stages table's row of the green attempt that asked for checks on Green's commit: its cells, as text. */
function greenRow(world: object): string[] {
  const page = mine(world).page;
  assert.ok(page, "Run detail wasn't opened");
  const b = greenAttempt(world);
  const rows = [...page.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => textOf(c[1]!)));
  const row = rows.find((r) => r[0] === "green" && r[1] === String(b.attempt));
  assert.ok(row, `Run detail shows no row for green attempt ${b.attempt}`);
  return row;
}

const notes = (world: object) => greenRow(world).at(-1) ?? "";

Then("the green attempt shows as stopped", function () {
  const row = greenRow(this);
  assert.equal(row[2], "stopped", `Run detail shows the green attempt as ${row[2]}`);
});

Then("the green attempt's message names the commit {string}", function (label: string) {
  const n = notes(this);
  const sha = shaOf(this, label);
  assert.ok(n.includes(short(sha)), `the green attempt's message doesn't name ${label} (${short(sha)}): ${n}`);
});

Then("the green attempt's message names the branch {string}", function (branch: string) {
  const n = notes(this);
  assert.ok(n.includes(branch), `the green attempt's message doesn't name the branch ${branch}: ${n}`);
});

Then("the green attempt's message says GitHub didn't yet show the commit on the branch", function () {
  const n = notes(this);
  const said = n.split(/(?<=[.!?])\s+/).some((s) => /GitHub/.test(s) && /(didn't|did not|doesn't|does not|hadn't|had not)\s+(yet\s+)?show/i.test(s) && /\byet\b/i.test(s) && (/branch/i.test(s) || s.includes(BRANCH)));
  assert.ok(said, `the green attempt's message doesn't say GitHub didn't yet show the commit on the branch: ${n}`);
});

Then("the green attempt's message doesn't say the attempt failed", function () {
  const n = notes(this);
  assert.ok(n.length > 0, "the green attempt has no message");
  assert.doesNotMatch(n, /\b(this |the )?attempt (has )?failed\b|\bfailed the attempt\b/i, `the green attempt's message says the attempt failed: ${n}`);
  assert.equal(greenRow(this)[2], "stopped", "the green attempt isn't shown stopped");
});

// ---- Thens: the spec ----

function entry(world: object): string {
  const t = mine(world).spec;
  assert.ok(t, `spec §10 has no "Network blips to GitHub" entry`);
  return t;
}

const sentencesOf = (t: string) => t.split(/(?<=[.!?])\s+(?=[A-Z(])/);
const OWN_CLAIM = /\bown claim\b/i;
const ABOUT_400 = /\b400\b/;

/** The entry's sentences from the first that names the 400 and a commit the cell pushed in its own claim. */
function passage400(world: object): string[] {
  const s = sentencesOf(entry(world));
  const at = s.findIndex((x) => ABOUT_400.test(x) && OWN_CLAIM.test(x) && /push/i.test(x));
  assert.ok(at >= 0, `no sentence of the entry names the 400 for a commit the cell pushed in its own claim: ${entry(world)}`);
  return s.slice(at, at + 6);
}

Then("the entry says that when the 400 names a commit the cell pushed in its own claim with a push that succeeded, the cell does not fail the attempt", function () {
  const p = passage400(this);
  const s = p.find((x) => ABOUT_400.test(x) && OWN_CLAIM.test(x) && /(push(ed)? (that )?succeeded|succeeded|successful(ly)? push)/i.test(x) && /(does not|doesn't|did not|didn't|never|rather than|instead of|not) fail/i.test(x));
  assert.ok(s, `no sentence says a 400 for a commit the cell pushed in its own claim, with a push that succeeded, doesn't fail the attempt: ${p.join(" ")}`);
});

Then("the entry says the cell ends its claim as for CI still running on that commit, through `ci_pending`, charging no retry", function () {
  const t = passage400(this).join(" ");
  assert.match(t, /CI (is )?still running/i, `the 400 passage doesn't say it's handled as CI still running: ${t}`);
  assert.match(t, /ci_pending/, `the 400 passage doesn't name ci_pending: ${t}`);
  assert.match(t, /(no retr|charg(es|ing) no|counts against no|spends no)/i, `the 400 passage doesn't say it charges no retry: ${t}`);
});

Then("the entry says the 60 minutes before the pending-CI question run from when the stage began waiting on the commit", function () {
  const t = passage400(this).join(" ");
  const s = sentencesOf(t).find((x) => /(ci_pending_minutes|60 minutes)/.test(x) && /began waiting/i.test(x));
  assert.ok(s, `the 400 passage doesn't say the minutes before the pending-CI question count from when the stage began waiting on the commit: ${t}`);
  assert.match(t, /pending-CI question/i, `the 400 passage doesn't name the pending-CI question: ${t}`);
});

Then("the entry says a 400 for any other commit still fails the attempt", function () {
  const s = sentencesOf(entry(this)).find((x) => ABOUT_400.test(x) && /\b(any )?other commit\b/i.test(x) && /fail/i.test(x));
  assert.ok(s, `no sentence says a 400 for any other commit still fails the attempt: ${entry(this)}`);
});
