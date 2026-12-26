// Step definitions for features/pbi-701-open-pr-ci-pending-pre-check-every-attempt.feature.
//
// Every scenario runs one claim of the engine through PBI 18's harness, from open-pr, with its recording cell API, its
// scripted agent and its fake repo host, which has no PR review methods, so open-pr hands the PR over itself.
//
// The contract these steps set up, which the code reads:
// - "The run is at open-pr with the item's branch at commit <label>": Green's work is committed on the item's branch
//   and pushed, and that commit is <label>. Red, Green and Self-review each ran once in earlier claims, and the run's
//   next stage is open-pr. Main doesn't move, so the claim's merge of main makes no commit. The Definition of Done is
//   PBI 229's line 1, as the Background gives it.
// - Fake CI, by check, on <label> alone. A check a step names is queued, in progress (both "pending" to the cell API),
//   passed or failed there. CI on any other commit, one a stage pushed in the claim, is still running. The cell API's
//   `/checks` answers pending while any check is queued or in progress, failure when one failed, success otherwise.
//   `/ci-checks` answers each check. A fake clock, from 2026-12-06 09:00 UTC, which only the engine's `sleep` moves on.
// - "Open-pr's attempts 1 to <n> failed in earlier claims of the run": the run records n open-pr attempts, each failed
//   on a summary that didn't start with "## Problem", and the last claim ended at its attempt boundary, handing this
//   claim a retry with one try spent (PBI 393). "This claim's open-pr attempt is open-pr's attempt <n>" says the run
//   records n - 1 open-pr attempts before this claim.
// - "An earlier claim started open-pr's attempt <n> and its lease expired": the run records n open-pr attempts, the
//   last one started and never ended. "Claimed again and resumes at open-pr" also hands the claim the attempt to
//   resume (PBI 140's `resume`).
// - An "open-pr agent session" is a call to the agent, in `cell` mode, while open-pr's attempt is open: the shadow
//   risk classifier's and the Definition of Done judge's calls are in `judge` mode and don't count.
// - "The CI status tool" is the `ciStatus` function the cell hands the open-pr session's agent call (AgentArgs). The
//   scripted session calls it with the commit's sha. An answer says CI is pending when its `status` is "pending" and
//   its `sha` is the commit's. A read of CI is one call to the cell API's `/checks` or `/ci-checks` for that commit.
//   The clock is read just before and just after each call.
// - "CI is re-run ... once the open-pr session has started": CI on <label> changes as the step says when the claim's
//   first open-pr session starts. "When attempt 1 ends": when the cell reports open-pr's attempt 1 ended.
// - "The cell released its claim with the reason "CI pending"": the call that ended the claim, the last `/release`,
//   `stopped` stage report or transition the cell sent, is a `/release` or a `stopped` stage report, and its `reason`
//   is "CI pending". Nothing after it moved the item on.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CiCheck } from "../../src/adapters/types.ts";
import type { CiStatusAnswer } from "../../src/agent/run.ts";
import { endState, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const T0 = Date.parse("2026-12-06T09:00:00Z");
const BRANCH = "factory/pbi-482-r1";
const re = (s: string) => new RegExp(`^${s}$`);
const RUN_URL = "https://github.com/acme/app/actions/runs/7001";

type State = "queued" | "in progress" | "passed" | "failed";
type Asked = { sha: string; before: number; after: number; reads: number; answer: CiStatusAnswer | null; missing: boolean };

type Mine = {
  t: number;
  label: string;
  sha: string;
  /** CI on the labelled commit, by check. */
  checks: Map<string, State>;
  /** Changes to CI, applied when the first open-pr session starts, or when open-pr's attempt 1 ends. */
  onSession: [string, State][];
  onAttempt1End: [string, State][];
  /** CI reads on the labelled commit so far, through `/checks` or `/ci-checks`. */
  reads: number;
  /** The open-pr sessions the claim started, in order. */
  sessions: number;
  /** How many times each open-pr session asks the CI status tool, and what it asked and was told. */
  asks: number;
  asked: Asked[];
  /** Open-pr sessions' replies: the first session's alone, or every session's. */
  firstReply: string | null;
  everyReply: string | null;
  ran: boolean;
};

function mine(world: object): Mine {
  const w = world as { pbi701?: Mine };
  assert.ok(w.pbi701, "the run isn't at open-pr yet");
  return w.pbi701;
}

/** Whether the world is one of this feature's runs, for shared steps that hand over to it. */
export const pbi701 = {
  active: (world: object) => !!(world as { pbi701?: Mine }).pbi701,
  /** PBI 899's "CI on <label> has finished with the check <check> failed", on this feature's fake CI. */
  ciFinishedFailed(world: object, label: string, check: string) {
    const m = mine(world);
    assert.equal(label, m.label, `CI here is on "${m.label}" alone`);
    for (const [name, s] of m.checks) if (s === "queued" || s === "in progress") m.checks.set(name, "passed");
    m.checks.set(check, "failed");
  },
};

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const pending = (s: State) => s === "queued" || s === "in progress";

function statusOf(m: Mine, sha: string): string {
  if (sha !== m.sha) return "pending";
  const all = [...m.checks.values()];
  if (all.length === 0) return "pending";
  if (all.some(pending)) return "pending";
  if (all.includes("failed")) return "failure";
  return "success";
}

function checksOf(m: Mine, sha: string): CiCheck[] {
  if (sha !== m.sha) return [{ name: "ci", conclusion: "pending", url: RUN_URL }];
  return [...m.checks].map(([name, s]) => ({
    name, url: `${RUN_URL}/${name}`,
    conclusion: pending(s) ? "pending" : s === "failed" ? "failure" : "success",
    ...(pending(s) ? {} : { completedAt: new Date(m.t).toISOString() }),
  }));
}

function failedOf(m: Mine, sha: string) {
  return checksOf(m, sha).filter((c) => c.conclusion === "failure").map((c) => ({ name: c.name, url: c.url, log: `${c.name} failed` }));
}

// ---- the run ----

Given(re(`the run is at open-pr with the item's branch at commit "([^"]+)"`), function (label: string) {
  const c = cell(this);
  writeFileSync(join(c.dir, "green.txt"), "Green's work\n");
  git(c.dir, "add", "-A");
  git(c.dir, "commit", "-q", "-m", "green: implementation");
  git(c.dir, "push", "-q", "origin", BRANCH);
  const sha = git(c.dir, "rev-parse", "HEAD");
  c.startHead = sha;
  c.nextStage = "open-pr";
  const m: Mine = {
    t: T0, label, sha, checks: new Map(), onSession: [], onAttempt1End: [], reads: 0, sessions: 0, asks: 0, asked: [],
    firstReply: null, everyReply: null, ran: false,
  };
  (this as { pbi701?: Mine }).pbi701 = m;
  c.context = { ...c.context, stageAttempts: { red: 1, green: 1, "self-review": 1 } };
  c.now = () => new Date(m.t);
  c.sleep = async (ms: number) => { m.t += ms; };
  const world = this;
  c.prelude = async () => {
    // PBI 229's step holds the Background's Definition of Done line 1.
    const line = (world as { pbi229?: { lineText: string | null } }).pbi229?.lineText;
    if (line) c.dod = `- [ ] ${line}\n`;
  };
  const record = (route: string, body: Record<string, any>) => c.calls.push({ route, body, at: m.t });
  c.checks = async (sha: string) => {
    if (sha === m.sha) m.reads++;
    const status = statusOf(m, sha);
    return (status === "failure" ? { status, failedChecks: failedOf(m, sha) } : status) as string;
  };
  c.apiExtra = {
    async ciChecks(sha: string) {
      record("/ci-checks", { sha });
      if (sha === m.sha) m.reads++;
      return checksOf(m, sha);
    },
    async stage(b: Record<string, any>) {
      record("/stage", b);
      if (b.status === "started") c.stage = b.stageId;
      if (b.stageId === "open-pr" && b.attempt === 1 && b.status !== "started") {
        for (const [name, s] of m.onAttempt1End.splice(0)) m.checks.set(name, s);
      }
    },
    async release(arg?: unknown) {
      const reason = typeof arg === "string" ? arg : (arg as { reason?: string } | undefined)?.reason;
      record("/release", reason === undefined ? {} : { reason });
    },
  };
  c.agent = async (a: any, base: (a: any) => Promise<any>) => {
    if (c.stage !== "open-pr" || a.mode === "judge") return base(a);
    m.sessions++;
    if (m.sessions === 1) for (const [name, s] of m.onSession.splice(0)) m.checks.set(name, s);
    if (m.sessions === 1) {
      for (let i = 0; i < m.asks; i++) {
        const before = m.t;
        const readsBefore = m.reads;
        const tool = a.ciStatus as ((sha: string) => Promise<CiStatusAnswer>) | undefined;
        const answer = typeof tool === "function" ? await tool(m.sha) : null;
        m.asked.push({ sha: m.sha, before, after: m.t, reads: m.reads - readsBefore, answer, missing: typeof tool !== "function" });
      }
    }
    const reply = m.everyReply ?? (m.sessions === 1 ? m.firstReply : null);
    if (reply === null) return base(a);
    c.agentCalls.push({ stage: c.stage, prompt: a.prompt, agent: a.agent, mode: a.mode, webTools: a.webTools });
    return { ok: true, text: reply, costUsd: 0.5, tokensIn: 10, tokensOut: 5, model: a.model, limit: null, usage: null, transcript: "{}\n" };
  };
});

// ---- the run's earlier claims ----

function earlierAttempts(c: CellCtx, n: number, ended: boolean) {
  const earlier = c.earlierCalls ?? [];
  for (let attempt = 1; attempt <= n; attempt++) {
    earlier.push({ route: "/stage", body: { stageId: "open-pr", attempt, status: "started" } });
    if (ended || attempt < n) {
      earlier.push({ route: "/stage", body: { stageId: "open-pr", attempt, status: "failed", message: `the reply didn't start with "## Problem"` } });
    }
  }
  c.earlierCalls = earlier;
  c.context = { ...c.context, stageAttempts: { ...(c.context?.stageAttempts as Record<string, number>), "open-pr": n } };
}

Given(re(`open-pr's attempts 1 to (\\d+) failed in earlier claims of the run(?:, as in #550's run)?`), function (n: string) {
  const c = cell(this);
  mine(this);
  earlierAttempts(c, Number(n), true);
  c.context = { ...c.context, retry: { stageId: "open-pr", tried: 1, findings: [`the reply didn't start with "## Problem"`] } };
});

Given(re(`this claim's open-pr attempt is open-pr's attempt (\\d+)`), function (n: string) {
  const c = cell(this);
  mine(this);
  const recorded = (c.context?.stageAttempts as Record<string, number> | undefined)?.["open-pr"] ?? 0;
  assert.equal(recorded, Number(n) - 1, `the run records ${recorded} open-pr attempts, so this claim's would be attempt ${recorded + 1}`);
});

Given(re(`an earlier claim of the item started open-pr's attempt (\\d+) and its lease expired`), function (n: string) {
  const c = cell(this);
  mine(this);
  earlierAttempts(c, Number(n), false);
});

Given("the item has been claimed again at open-pr", function () {
  assert.equal(cell(this).nextStage, "open-pr");
});

Given("the item has been claimed again and resumes at open-pr", function () {
  const c = cell(this);
  assert.equal(c.nextStage, "open-pr");
  const attempts = (c.context?.stageAttempts as Record<string, number> | undefined)?.["open-pr"] ?? 0;
  c.context = { ...c.context, resume: { stageId: "open-pr", attempt: attempts } };
});

// ---- CI ----

const STATE = "(queued|in progress|passed)";
const stateOf = (s: string): State => (s === "passed" ? "passed" : s as State);

function onLabel(world: object, label: string): Mine {
  const m = mine(world);
  assert.equal(label, m.label, `CI here is on "${m.label}" alone`);
  return m;
}

Given(re(`the check "([^"]+)" (?:is|has) ${STATE} on "([^"]+)"(?: when the claim begins)?`), function (check: string, state: string, label: string) {
  onLabel(this, label).checks.set(check, stateOf(state));
});

Given(re(`the check "([^"]+)" is re-run and (queued|in progress) on "([^"]+)" once the open-pr session has started`), function (check: string, state: string, label: string) {
  onLabel(this, label).onSession.push([check, stateOf(state)]);
});

Given(re(`the check "([^"]+)" is re-run and (queued|in progress) on "([^"]+)" when attempt 1 ends`), function (check: string, state: string, label: string) {
  onLabel(this, label).onAttempt1End.push([check, stateOf(state)]);
});

Given(re(`CI on "([^"]+)" hasn't failed in an earlier claim of the run`), function (label: string) {
  onLabel(this, label);
  const c = cell(this);
  c.context = { ...c.context, failedCiHeads: [] };
});

// ---- the open-pr session ----

Given(`open-pr's attempt 1 replies with a summary that doesn't start with "## Problem"`, function () {
  mine(this).firstReply = "Here is the summary you asked for.\n\nItem 482 asked for it.";
});

Given(`the open-pr session replies with text that doesn't start with "## Problem"`, function () {
  mine(this).everyReply = "I checked CI and it is still running, so I'll stop here.";
});

Given(re(`the open-pr session asks the CI status tool for CI on "([^"]+)" and is told it is pending`), function (label: string) {
  onLabel(this, label).asks = 1;
});

async function run(world: object) {
  mine(world).ran = true;
  await runTheCell(world);
}

When(re(`the open-pr session asks the CI status tool for CI on "([^"]+)"(?: (\\d+) times)?`), { timeout: 60_000 }, async function (label: string, times?: string) {
  onLabel(this, label).asks = times ? Number(times) : 1;
  await run(this);
});

When("the open-pr session ends", { timeout: 60_000 }, async function () {
  await run(this);
});

// ---- Thens ----

function settled(world: object): { c: CellCtx; m: Mine } {
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  return { c, m: mine(world) };
}

Then("no open-pr agent session started", function () {
  const { m } = settled(this);
  assert.equal(m.sessions, 0, `${m.sessions} open-pr agent session(s) started`);
});

Then("an open-pr agent session started", function () {
  const { m } = settled(this);
  assert.ok(m.sessions > 0, "no open-pr agent session started");
});

Then("exactly one open-pr agent session started", function () {
  const { m } = settled(this);
  assert.equal(m.sessions, 1, `${m.sessions} open-pr agent sessions started`);
});

Then(re(`the cell released its claim with the reason "([^"]+)"`), function (reason: string) {
  const { c } = settled(this);
  const ends = c.calls.filter((x) => x.route === "/release" || x.route === "/transition" || (x.route === "/stage" && x.body.status === "stopped"));
  const last = ends.at(-1);
  assert.ok(last, "the cell neither released its claim nor ended it");
  assert.notEqual(last.route, "/transition", `the claim ended on the transition "${last.body.event}", not a release`);
  assert.equal(last.body.reason, reason, `the claim ended through ${last.route} ${JSON.stringify(last.body)}, whose reason isn't "${reason}"`);
  assert.equal(endState(c), "Queued");
});

Then("no PR was opened for the item", function () {
  const { c } = settled(this);
  assert.deepEqual(c.prBodies, [], "a PR was opened");
  assert.ok(!c.calls.some((x) => x.route === "/pr"), "the cell recorded a PR");
});

Then("a PR was opened for the item", function () {
  const { c } = settled(this);
  assert.ok(c.prBodies.length > 0, "no PR was opened");
  assert.ok(c.calls.some((x) => x.route === "/pr"), "the cell recorded no PR");
});

function answered(world: object): Asked[] {
  const { m } = settled(world);
  assert.ok(m.sessions > 0, "no open-pr agent session started, so none asked the CI status tool");
  assert.ok(m.asked.length > 0, "the open-pr session never asked the CI status tool");
  const missing = m.asked.filter((a) => a.missing);
  assert.equal(missing.length, 0, "the open-pr session had no CI status tool to ask");
  return m.asked;
}

function saysPending(a: Asked, label: string) {
  assert.ok(a.answer, "the CI status tool gave no answer");
  assert.equal(a.answer.status, "pending", `the CI status tool answered ${JSON.stringify(a.answer)} about CI on "${label}"`);
  assert.equal(a.answer.sha, a.sha, `the CI status tool answered about ${a.answer.sha}, not "${label}"`);
}

Then(re(`the tool answers that CI on "([^"]+)" is pending`), function (label: string) {
  onLabel(this, label);
  const asked = answered(this);
  assert.equal(asked.length, 1);
  saysPending(asked[0]!, label);
});

Then(re(`each answer says CI on "([^"]+)" is pending`), function (label: string) {
  onLabel(this, label);
  for (const a of answered(this)) saysPending(a, label);
});

Then("the fake clock didn't move while the tool answered", function () {
  for (const a of answered(this)) {
    assert.equal(a.after, a.before, `the clock moved ${(a.after - a.before) / 1000}s while the CI status tool answered`);
  }
});

Then(re(`the tool read CI on "([^"]+)" exactly (once|\\d+ times)`), function (label: string, times: string) {
  onLabel(this, label);
  const asked = answered(this);
  const want = times === "once" ? 1 : Number(times.split(" ")[0]);
  const total = asked.reduce((n, a) => n + a.reads, 0);
  assert.equal(total, want, `the CI status tool read CI on "${label}" ${total} times`);
  for (const a of asked) assert.equal(a.reads, 1, `one answer of the CI status tool read CI ${a.reads} times`);
});
