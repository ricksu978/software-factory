// Step definitions for features/pbi-1181-red-gets-its-answered-question.feature.
//
// Every scenario runs the engine through PBI 18's harness (setUp and runTheCell), with its fake repo host and its
// scripted agent. "Item 482 is at Red with its scenarios signed off" is PBI 18's run at red, with no PR. On top of it:
//
// - A fake clock, which the engine's `now` reads and its `sleep` moves on.
// - The fake control plane. The calls of every claim of the run are kept, oldest first, and each claim's context is
//   built from them, as the cell API builds it from the run's event log: the stage the run resumes at, moved past each
//   stage reported passed; the highest attempt per stage; the tries and findings Red's failed attempt left when its
//   claim ended before a retry (`retry`); the newest answer as the claim's decision; and #1102's `answered`, which
//   src/core/answered-question.ts, the code the cell API runs, picks from the run's questions and its ended attempts.
// - Red's question. These scenarios are about the claims after the answer, so "Red stopped item 482 with the question
//   <q>" writes the question straight into the event log, as the cell would have reported it: a red attempt started and
//   ended failed, and the item `blocked` with the question. How Red asks one is covered by #820's own tests.
// - A scripted Red agent on PBI 18's. An attempt that fails leaves one of the item's scenarios passing, which Red's gate
//   turns down. "A restart was being prepared", and a claim that "ends before Green", make the lease say `restarting`
//   once Red's agent has run, so the engine ends the claim at its next attempt or stage boundary.
//
// What the Thens read: "Red's attempt <n> after the answer" is the n-th attempt Red's agent ran in the claims the
// scenario ran, and "Green's agent after Red passed" every call of Green's agent in them. A brief holds a question or
// an answer when its text holds it.
//
// Given and When only set up and record: a claim that went wrong is kept, and every Then fails on it first.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSop, stageAfter } from "../../src/config/sop.ts";
import { answerForBrief, answeredBrief, type RunAttempt, type RunQuestion } from "../../src/core/answered-question.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 300_000 };
const SOP = loadSop(readFileSync(join(process.cwd(), "sop/default.yml"), "utf8"));
/** The heading of the brief's section for an answered question. */
const HEADING = answeredBrief({ question: "q", answer: "a", at: "2026-12-20T10:00:00Z" }).split("\n")[0];

type Call = CellCtx["calls"][number];
type AgentRec = { claim: number; stage: "red" | "green"; attempt: number; prompt: string };
type Mine = {
  t: number;
  /** The stage the run resumes at. */
  stage: string;
  /** Each claim's calls, oldest first, those of Red's questions included. */
  claims: Call[][];
  questions: RunQuestion[];
  agents: AgentRec[];
  problems: string[];
};
type World = { pbi1181?: Mine; pbi18?: CellCtx };

function mine(world: object): Mine {
  const m = (world as World).pbi1181;
  assert.ok(m, "this isn't a #1181 scenario");
  return m;
}

function cell(world: object): CellCtx {
  const c = (world as World).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const iso = (t: number) => new Date(t).toISOString();
const ofStage = (calls: Call[], stage: string, status: string) =>
  calls.filter((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status === status);

// ---- the fake control plane ----

function contextNow(m: Mine): Record<string, unknown> {
  const reports = m.claims.flat().filter((x) => x.route === "/stage").map((x) => x.body);
  const stageAttempts: Record<string, number> = {};
  for (const b of reports) stageAttempts[b.stageId] = Math.max(stageAttempts[b.stageId] ?? 0, Number(b.attempt));
  const ended = reports.filter((b) => b.status !== "started");
  const attempts: RunAttempt[] = ended.map((b) => ({ stageId: b.stageId, attempt: Number(b.attempt), status: b.status, answeredAt: b.answeredAt ?? null }));
  const answered = answerForBrief(m.questions, attempts);
  const last = ended.filter((b) => b.stageId === m.stage).at(-1);
  return {
    stageAttempts,
    ...(last?.status === "failed" && last.retryCarry ? { retry: { stageId: m.stage, ...last.retryCarry } } : {}),
    ...(answered ? { answered } : {}),
  };
}

/** Runs the item's next claim. Red's first `failures` attempts fail, and with `restart` the claim ends after Red's agent. */
async function runClaim(world: object, { failures = 0, restart = false } = {}): Promise<number> {
  const m = mine(world);
  const run = cell(world);
  const n = m.claims.length + 1;
  const dir = join(run.root, `work-${n}`);
  git(run.root, "clone", "-q", "-b", BRANCH, run.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  const answer = m.questions.filter((q) => q.answer !== null).at(-1)?.answer;
  let restarting = false;
  let reds = 0;
  Object.assign(run, {
    dir, nextStage: m.stage, decision: answer ? { kind: "answer", text: answer } : null, context: contextNow(m),
    calls: [], agentCalls: [], stage: "", result: null, error: null, startHead: git(dir, "rev-parse", "HEAD"),
    now: () => new Date(m.t),
    sleep: async (ms: number) => { m.t += ms; },
    apiExtra: {
      async lease() { run.calls.push({ route: "/lease", body: {}, at: m.t }); return { stop: false, restarting }; },
      async release() { run.calls.push({ route: "/release", body: {}, at: m.t }); },
    },
    agent: async (a: { prompt: string; agent?: string; mode: string }, base: (a: unknown) => Promise<unknown>) => {
      const stage = run.stage;
      const own = !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done");
      if (own && (stage === "red" || stage === "green")) {
        m.agents.push({ claim: n, stage, attempt: Number(ofStage(run.calls, stage, "started").at(-1)?.body.attempt), prompt: a.prompt });
      }
      if (own && stage === "red") {
        reds++;
        run.greenAtRed = reds <= failures;
        restarting = restart;
      }
      return base(a);
    },
  });
  await runTheCell(world);
  m.claims.push(run.calls);
  if (run.error) m.problems.push(`claim ${n}, from ${m.stage}, failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
  for (const x of run.calls) {
    if (x.route === "/stage" && x.body.status === "passed") m.stage = stageAfter(SOP, String(x.body.stageId)) ?? m.stage;
    if (x.route === "/transition" && x.body.event === "blocked") m.problems.push(`claim ${n} asked a question: ${x.body.question?.body}`);
  }
  m.t += 60_000;
  return n;
}

/** Keeps a problem when the claim's Red attempts didn't end with these statuses, in this order. */
function expectRed(world: object, claim: number, want: string[]) {
  const m = mine(world);
  const got = m.claims[claim - 1].filter((x) => x.route === "/stage" && x.body.stageId === "red" && x.body.status !== "started").map((x) => String(x.body.status));
  if (got.join() !== want.join()) m.problems.push(`Red's attempts in claim ${claim} ended ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}

function expectGreen(world: object, claim: number, ran: boolean) {
  const m = mine(world);
  if (m.agents.some((a) => a.claim === claim && a.stage === "green") !== ran) m.problems.push(`Green's agent ${ran ? "didn't run" : "ran"} in claim ${claim}`);
}

// ---- Givens ----

Given("item {int} is at Red with its scenarios signed off", function (_item: number) {
  setUp(this, "red", true);
  (this as World).pbi1181 = { t: Date.parse("2026-12-20T09:00:00Z"), stage: "red", claims: [], questions: [], agents: [], problems: [] };
});

function redAsks(world: object, body: string) {
  const m = mine(world);
  const attempt = ofStage(m.claims.flat(), "red", "started").length + 1;
  const base = { stageId: "red", attempt, model: "claude-opus-5-5", effort: "medium", tokensIn: 10, tokensOut: 5, costUsd: 0.5 };
  m.claims.push([
    { route: "/stage", body: { ...base, status: "started" }, at: m.t },
    { route: "/stage", body: { ...base, status: "failed", message: body, failureReason: body }, at: m.t },
    { route: "/transition", body: { event: "blocked", question: { kind: "needs_input", body } }, at: m.t },
  ]);
  m.questions.push({ kind: "needs_input", body, askedAt: iso(m.t), answer: null, answeredAt: null });
  m.t += 60_000;
}

Given("Red stopped item {int} with the question {string}", function (_item: number, q: string) {
  redAsks(this, q);
});

Given("Red then stopped item {int} again with the question {string}", function (_item: number, q: string) {
  redAsks(this, q);
});

Given("the owner answered Red's question with {string}", function (answer: string) {
  const m = mine(this);
  const q = m.questions.at(-1);
  assert.ok(q && q.answer === null, `the owner answered "${answer}", but no question of Red's waits on an answer`);
  q.answer = answer;
  q.answeredAt = iso(m.t);
  m.t += 60_000;
});

Given("no question was asked on item {int}", function (_item: number) {
  assert.deepEqual(mine(this).questions, []);
});

Given("Red's agent ran in the next claim and failed, and that claim ended before a retry because a restart was being prepared", LONG, async function () {
  const n = await runClaim(this, { failures: 1, restart: true });
  expectRed(this, n, ["failed"]);
  assert.deepEqual(mine(this).problems, []);
});

// ---- Whens ----

async function redPassesFirst(world: object) {
  expectRed(world, await runClaim(world), ["passed"]);
}

async function redPassesSecond(world: object) {
  const n = await runClaim(world, { failures: 1 });
  expectRed(world, n, ["failed", "passed"]);
  return n;
}

When("Red's agent runs in the next claim and passes on its first attempt", LONG, async function () {
  await redPassesFirst(this);
});

When("Red's agent runs for item {int} and passes on its first attempt", LONG, async function (_item: number) {
  await redPassesFirst(this);
});

When("Red's agent runs in the next claim, fails on its first attempt and passes on its second", LONG, async function () {
  await redPassesSecond(this);
});

When("Red's agent runs for item {int}, fails on its first attempt and passes on its second", LONG, async function (_item: number) {
  await redPassesSecond(this);
});

When("Red's agent runs again in the claim after that", LONG, async function () {
  await redPassesFirst(this);
});

When("Red's agent passes on its first attempt in the next claim, and Green's agent runs in the same claim", LONG, async function () {
  const n = await runClaim(this);
  expectRed(this, n, ["passed"]);
  expectGreen(this, n, true);
});

When("Red's agent fails once and then passes in the next claim, and Green's agent runs in the same claim", LONG, async function () {
  expectGreen(this, await redPassesSecond(this), true);
});

When("Red's agent passes in the next claim, that claim ends before Green, and Green's agent runs in the claim after that", LONG, async function () {
  const first = await runClaim(this, { restart: true });
  expectRed(this, first, ["passed"]);
  expectGreen(this, first, false);
  const second = await runClaim(this);
  expectRed(this, second, []);
  expectGreen(this, second, true);
});

// ---- Thens ----

/** The briefs of the stage's agent in the claims the scenario ran, oldest first. */
function briefs(world: object, stage: "red" | "green"): AgentRec[] {
  const m = mine(world);
  assert.deepEqual(m.problems, [], `the scenario's claims went wrong:\n${m.problems.join("\n")}`);
  const got = m.agents.filter((a) => a.stage === stage);
  assert.ok(got.length > 0, `the agent of ${stage} never ran`);
  return got;
}

function redBrief(world: object, n: number): AgentRec {
  const got = briefs(world, "red");
  assert.ok(got[n - 1], `Red's attempt ${n} after the answer never ran; ${got.length} did`);
  return got[n - 1];
}

function holds(prompt: string, kind: string, text: string, want: boolean, whose: string) {
  assert.equal(prompt.includes(text), want, `${whose} ${want ? "doesn't hold" : "holds"} the ${kind} "${text}". It was:\n${prompt}`);
}

Then(/^the brief of Red's attempt (\d+) after the answer (holds|doesn't hold) the (question|answer) "([^"]*)"$/, function (n: string, h: string, kind: string, text: string) {
  holds(redBrief(this, Number(n)).prompt, kind, text, h === "holds", `the brief of Red's attempt ${n} after the answer`);
});

Then("the brief of Red's attempt {int} after the answer says why attempt {int} failed", function (n: number, failed: number) {
  const { claim, attempt } = redBrief(this, failed);
  const report = ofStage(mine(this).claims[claim - 1], "red", "failed").find((x) => Number(x.body.attempt) === attempt);
  assert.ok(report, `Red's attempt ${failed} after the answer wasn't reported failed`);
  const why = `scenario passes before any behaviour exists: ${cell(this).scenarios[0].name}`;
  assert.ok(String(report.body.failureReason).includes(why), `Red's attempt ${failed} failed for another reason: ${report.body.failureReason}`);
  holds(redBrief(this, n).prompt, "reason", why, true, `the brief of Red's attempt ${n} after the answer`);
});

Then(/^the brief of Red's agent in the claim after that holds the (question|answer) "([^"]*)"$/, function (kind: string, text: string) {
  const last = briefs(this, "red").at(-1)!;
  assert.equal(last.claim, mine(this).claims.length, "Red's agent didn't run in the claim after that");
  holds(last.prompt, kind, text, true, "the brief of Red's agent in the claim after that");
});

Then(/^the brief of Green's agent after Red passed doesn't hold the (question|answer) "([^"]*)"$/, function (kind: string, text: string) {
  for (const b of briefs(this, "green")) holds(b.prompt, kind, text, false, `the brief of Green's attempt ${b.attempt}`);
});

Then("Red's agent was briefed {int} times", function (n: number) {
  assert.equal(briefs(this, "red").length, n);
});

Then("no brief of Red's agent has a section with an answered question", function () {
  for (const b of briefs(this, "red")) {
    const headings = b.prompt.split("\n").filter((l) => l === HEADING || /^#+ .*\banswer/i.test(l));
    assert.deepEqual(headings, [], `the brief of Red's attempt ${b.attempt} has a section with an answered question`);
  }
});
