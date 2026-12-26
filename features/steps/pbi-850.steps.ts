// Step definitions for features/pbi-850-resumed-green-passes-on-earlier-gate-and-resume-brief-names-factory-stop.feature.
//
// Every scenario runs on PBI 550's harness (pbi-550.steps.ts), which this file's Before starts: PBI 18's engine in a
// real temporary git repo cloned from a bare origin, a fake `npm` first on PATH that logs each run with the commit it
// ran at, the repo's gate commands and Definition of Done lines as the Background gives them, fake CI by labelled commit,
// a fake clock, and PBI 550's scripted Green agent, which makes a commit each time it runs and reports 10 input and 5
// output tokens. PBI 550's steps own the words they share with that feature, such as "in the next claim Green's agent
// ran <n> times", "in the next claim Green checked the Definition of Done at <c>", "CI has since reported the check ..."
// and "Green's gate line for ...". PBI 389's own the repo's gate commands and "Definition of Done line <n> passes".
//
// The commits the feature names, such as "c0ffee1" and "beef002", are labels for real commits, as in PBI 389.
//
// The earlier claim is what the cell API hands the next claim, built from what the Givens say happened in it:
//
// - Each commit a Given names is made on the item's branch, in order: the commit an attempt's gate passed at, then a
//   commit its agent made after that, or the commit its work in progress was pushed as. An attempt stopped with no
//   commit of its own whose work in progress was pushed leaves a `work in progress, stopped` commit. When the stopped
//   attempt's work wasn't pushed, none of the earlier claim's commits reach origin, and "the run's branch is at <c>"
//   names a commit made there instead.
// - Each earlier Green attempt reported itself to the cell API on `/stage`: started, then ended. The stopped attempt
//   ended `stopped`; an earlier one ended `failed`. "The attempt reported that gate run to the cell API" is that ending
//   report carrying `gateRun` (PBI 680's shape: the commit, the gate's commands, 3 scenarios passed and 0 failed). The
//   next claim's `gateRuns` are what the cell API keeps from those reports, by its own rule (keptGateRun), oldest first,
//   each naming the attempt that reported it, as the cell API's claim does.
// - The next claim's `stageAttempts` count Red's one attempt and each earlier Green attempt. Its `resume`, when the
//   stopped attempt's work in progress was pushed, names green and that attempt, with `stop` (#850): what stopped it,
//   as the control plane recorded it, a cause of `drain`, `restart`, `pause`, `operator` or `lease-lost`, and the
//   operator's reason for a drain or a pause when the scenario gives one. After a lost lease the cell API hands it on
//   whether or not the work was pushed, since it can't tell (cell-api.test.ts covers that through `/context`).
// - "<cmd> exits 1 at <c>, printing <text>": the fake npm prints <text> and exits 1 when it runs <cmd> at <c>.
//
// "The next claim's cell runs from green" is a fresh clone of the item's branch, from green, with that context. The
// cell API's lease answers that a restart is being prepared once a green attempt passed, so the claim ends at the
// stage boundary after Green and opens no PR. "In the next claim" reads that claim's calls.
//
// - Green's agent is its own prompted calls, as PBI 550 counts them: not the judge's, nor the Definition of Done
//   check's. Green's brief is the prompt of the claim's last such call. Green did something "before its agent ran" when
//   its call to the cell API came before Green's agent's first call in the claim, which must have run.
// - "The green attempt in the next claim" is the green attempt that claim started, as its ending report says it ended.
//   It "records no agent call" when that report has no cost and the attempt uploaded no transcript.
// - A brief "says the factory stopped the earlier attempt" when a sentence of it says the factory stopped it, as "the
//   factory stopped" or "stopped by the factory". It "gives the stop's reason" when that sentence, or the one after it,
//   names the cause (a drain, a restart, a pause, an operator's stop, the cell's lease being lost) and the operator's
//   reason when the scenario gives one. It "tells the agent to carry on without waiting for a go-ahead" when a sentence
//   says to carry on, go on or continue, and not to wait for a go-ahead, a confirmation or permission.
// - A brief "presents the stop as a request from its reader" when it says "[Request interrupted by user]", "you asked",
//   "as you requested", "your request", "at your request", "you stopped" or "you interrupted".
// - A brief "names Definition of Done line <n> as failing at <c>" when one of its paragraphs names line <n>, by its
//   number or its text, says it failed, and names <c>'s short commit.
//
// Run detail runs the real cell API on a free port, over PBI 4's shared test database, as PBI 961's steps do: every
// `/stage` report of the earlier claim and of the next claim goes through it, as the run's cells would send them, and
// the SPA's own Run detail is rendered from the orchestrator API's answer for the item. "Green attempt <n>'s message on
// Run detail" is the Notes cell of the Stages table's row for green attempt <n>.
import { After, Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fakeBacklog, fakeRepoHost } from "../../src/adapters/fake.ts";
import { apiApp } from "../../src/api/main.ts";
import type { GateRun, ResumeStop } from "../../src/cell/engine.ts";
import { cellApi, keptGateRun, runToken } from "../../src/control/cell-api.ts";
import { handOverTo } from "../support/pbi-850-handover.ts";
import { callApi, renderPage, TEST_AUDIENCE, TEST_ISSUER, testBearer } from "../support/split-services.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { namesWord } from "./pbi-292.steps.ts";
import { nextClaim } from "./pbi-423.steps.ts";
import { enter550, m389, mine as m550, prepare } from "./pbi-550.steps.ts";
import { need, testDb } from "./pbi-8.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 180_000 };
const SECRET = "pbi-850-cell-secret";
const REPO_URL = "https://github.com/acme/widgets";

type Attempt = { n: number; gateAt: string | null; commits: string[] };
type Stop = { attempt: number; pushed: boolean } & ResumeStop;
type Call = CellCtx["calls"][number];

type Mine = {
  attempts: Map<number, Attempt>;
  stop: Stop | null;
  queuedAgain: boolean;
  noCiCheck: boolean;
  branchAt: string | null;
  /** The commit "the run's branch is at <c>, which doesn't hold <d>" says the branch doesn't hold. */
  notHolding: string | null;
  noHeadPass: boolean;
  failing: { cmd: string; label: string; output: string; code: number }[];
  /** The earlier claim's `/stage` reports, as its cell sent them. */
  earlier: Call[];
  /** For each of Green's own agent calls in the next claim, how many calls to the cell API came before it. */
  agentAt: number[];
  ran: boolean;
  servers: Server[];
  closers: (() => Promise<void>)[];
  page: { status: number; html: string } | null;
};

function mine(world: object): Mine {
  const w = world as { pbi850?: Mine };
  assert.ok(w.pbi850, "this isn't a #850 scenario");
  return w.pbi850;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

Before({ tags: "@pbi-850" }, function () {
  enter550(this);
  (this as { pbi850?: Mine }).pbi850 = {
    attempts: new Map(), stop: null, queuedAgain: false, noCiCheck: false, branchAt: null, notHolding: null, noHeadPass: false,
    failing: [], earlier: [], agentAt: [], ran: false, servers: [], closers: [], page: null,
  };
});

After({ tags: "@pbi-850" }, async function () {
  const m = (this as { pbi850?: Mine }).pbi850;
  if (!m) return;
  for (const c of m.closers) await c();
  for (const s of m.servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
/** How the fake npm's log names a command: npm's arguments lose their quotes on the way in. */
const key = (cmd: string) => cmd.replace(/\\"/g, '"').trim().replace(/["']/g, "").replace(/\s+/g, " ");

function shaOf(world: object, label: string): string {
  const s = m389(world).labels.get(label);
  assert.ok(s, `no commit was made as "${label}"; the commits made were ${JSON.stringify([...m389(world).labels.keys()])}`);
  return s;
}

function attempt(world: object, n: number): Attempt {
  const m = mine(world);
  let a = m.attempts.get(n);
  if (!a) {
    a = { n, gateAt: null, commits: [] };
    m.attempts.set(n, a);
  }
  return a;
}

function stopped(world: object, n: number, cause: ResumeStop["cause"], pushed: boolean, reason?: string) {
  attempt(world, n);
  mine(world).stop = { attempt: n, pushed, cause, ...(reason === undefined ? {} : { reason }) };
}

// ---- the functions shared steps hand over to ----

handOverTo({
  branchAt(world: object, label: string) {
    mine(world).branchAt = label;
  },
  noCiCheck(world: object) {
    mine(world).noCiCheck = true;
  },
  nextClaim: (world: object) => runNext(world),
  openRunDetail: (world: object) => openRunDetail(world),
});

// ---- Given: the earlier claim ----

Given("Green attempt {int}'s gate passed at {string} and the attempt reported that gate run to the cell API", function (n: number, label: string) {
  const a = attempt(this, n);
  a.gateAt = label;
  a.commits.push(label);
});

Given("Green attempt {int}'s agent then committed {string}", function (n: number, label: string) {
  attempt(this, n).commits.push(label);
});

Given("a drain then stopped Green attempt {int} before it finished, and its work in progress was pushed", function (n: number) {
  stopped(this, n, "drain", true);
});

Given("a Prepare restart then stopped Green attempt {int} before it finished, and its work in progress was pushed", function (n: number) {
  stopped(this, n, "restart", true);
});

Given("a drain then stopped Green attempt {int} before it finished", function (n: number) {
  stopped(this, n, "drain", false);
});

Given("a drain stopped Green attempt {int} before it finished, and its work in progress was pushed as {string}", function (n: number, label: string) {
  attempt(this, n).commits.push(label);
  stopped(this, n, "drain", true);
});

Given("an operator's stop ended Green attempt {int} before it finished, and its work in progress was pushed as {string}", function (n: number, label: string) {
  attempt(this, n).commits.push(label);
  stopped(this, n, "operator", true);
});

Given("the item was queued again", function () {
  const m = mine(this);
  assert.equal(m.stop?.cause, "operator", "no step said an operator's stop ended the item's run");
  m.queuedAgain = true;
});

Given(/^(an operator draining the factory with the reason "[^"]*"|an operator preparing a restart|an operator pausing the factory with the reason "[^"]*"|an operator stopping the item's run, which was then queued again|the cell losing its lease after it pushed its work in progress) stopped Green attempt (\d+) before it finished$/,
  function (cause: string, n: string) {
    const at = Number(n);
    const pushed = mine(this).stop?.pushed ?? false;
    const reason = /"([^"]*)"/.exec(cause)?.[1];
    if (cause.startsWith("an operator draining")) stopped(this, at, "drain", pushed, reason);
    else if (cause.startsWith("an operator preparing")) stopped(this, at, "restart", pushed);
    else if (cause.startsWith("an operator pausing")) stopped(this, at, "pause", pushed, reason);
    else if (cause.startsWith("an operator stopping")) {
      stopped(this, at, "operator", pushed);
      mine(this).queuedAgain = true;
    } else stopped(this, at, "lease-lost", pushed);
  });

Given("Green attempt {int}'s work in progress was pushed", function (n: number) {
  const m = mine(this);
  assert.equal(m.stop?.attempt, n, `no step said Green attempt ${n} was stopped`);
  m.stop.pushed = true;
});

Given("the run's branch is at {string}, which doesn't hold {string}", function (label: string, other: string) {
  const m = mine(this);
  m.branchAt = label;
  m.notHolding = other;
});

Given("no gate run or CI check passed at the head of the run's branch", function () {
  mine(this).noHeadPass = true;
});

Given("{string} exits {int} at {string}, printing {string}", function (cmd: string, code: number, label: string, output: string) {
  mine(this).failing.push({ cmd: key(cmd), label, output, code });
});

// ---- the earlier claim, as the cell API hands it on, and the next claim ----

function commitAs(world: object, cwd: string, label: string, content: string) {
  writeFileSync(join(cwd, "app.txt"), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `work for ${label}`);
  m389(world).labels.set(label, git(cwd, "rev-parse", "HEAD"));
}

/** The commits the earlier claim made on the item's branch, and its `/stage` reports, as its cell sent them. */
function earlierClaim(world: object): Call[] {
  const m = mine(world);
  const p = m389(world);
  const c = cell(world);
  assert.ok(m.stop, "no step said what stopped the earlier Green attempt");
  const start = git(c.dir, "rev-parse", "HEAD");
  const reports: Call[] = [];
  const ordered = [...m.attempts.values()].sort((a, b) => a.n - b.n);
  for (const a of ordered) {
    reports.push({ route: "/stage", body: { stageId: "green", attempt: a.n, status: "started", model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0 }, at: m550(world).t });
    for (const label of a.commits) commitAs(world, c.dir, label, `${label}\n`);
    const isStop = a.n === m.stop.attempt;
    if (isStop && m.stop.pushed && a.commits.length === 0) {
      writeFileSync(join(c.dir, "app.txt"), `work in progress of green attempt ${a.n}\n`);
      git(c.dir, "add", "-A");
      git(c.dir, "commit", "-q", "-m", "work in progress, stopped");
    }
    const gateRun: GateRun | undefined = a.gateAt ? { sha: shaOf(world, a.gateAt), commands: [p.bddRun, p.test, p.lint], passed: 3, failed: 0 } : undefined;
    reports.push({ route: "/stage", at: m550(world).t, body: {
      stageId: "green", attempt: a.n, status: isStop ? "stopped" : "failed", model: "claude-opus-5-5", effort: "medium", tokensIn: 10, tokensOut: 5, costUsd: 0.5,
      message: isStop ? "the factory stopped the attempt" : "a Definition of Done line failed",
      ...(gateRun ? { gateRun } : {}),
    } });
  }
  // A stop whose work in progress wasn't pushed leaves origin's branch where it was.
  if (!m.stop.pushed) git(c.dir, "reset", "-q", "--hard", start);
  if (m.branchAt && !p.labels.has(m.branchAt)) commitAs(world, c.dir, m.branchAt, `${m.branchAt}\n`);
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  return reports;
}

async function runNext(world: object): Promise<void> {
  const m = mine(world);
  const p = m389(world);
  const c = cell(world);
  prepare(world);
  const earlier = earlierClaim(world);
  m.earlier = earlier;

  // The next claim: a fresh clone of the item's branch, from green.
  const dir = join(c.root, "work-next");
  git(c.root, "clone", "-q", "-b", BRANCH, c.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  const head = git(dir, "rev-parse", "HEAD");
  if (m.branchAt) assert.equal(head, shaOf(world, m.branchAt), `the run's branch isn't at ${m.branchAt}`);
  if (m.notHolding) {
    const other = shaOf(world, m.notHolding);
    let holds = true;
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", other, head], { cwd: dir, stdio: "ignore" });
    } catch {
      holds = false;
    }
    assert.ok(!holds, `the run's branch holds ${m.notHolding}`);
  }
  const headLabel = [...p.labels].find(([, s]) => s === head)?.[0] ?? null;
  if (m.noHeadPass) {
    const at = [...m.attempts.values()].filter((a) => a.gateAt && shaOf(world, a.gateAt) === head);
    assert.deepEqual(at.map((a) => a.n), [], "an earlier attempt's gate passed at the head of the run's branch");
  }
  if (headLabel) p.checkedAt = headLabel;

  // The commands a step said fail at a commit.
  writeFileSync(`${p.logFile}.fails.json`, JSON.stringify(m.failing.map((f) => ({ cmd: f.cmd, head: shaOf(world, f.label), output: f.output, code: f.code }))));

  // The lease says a restart is being prepared once a green attempt passed, so the claim ends at the boundary after it.
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {}, at: m550(world).t });
      const passed = c.calls.some((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "passed");
      return { stop: false, ...(passed ? { restarting: true } : {}) };
    },
    async release() { c.calls.push({ route: "/release", body: {}, at: m550(world).t }); },
  };
  // Green's own agent calls, with how many calls to the cell API came before each.
  const scripted = c.agent!;
  c.agent = async (a, base) => {
    if (c.stage === "green" && !a.agent && a.mode !== "judge" && !String(a.prompt).startsWith("# Definition of Done")) m.agentAt.push(c.calls.length);
    return scripted(a, base);
  };

  const stageAttempts: Record<string, number> = { red: 1, green: Math.max(...m.attempts.keys()) };
  // Each names the attempt whose report kept it, as the cell API's claim does.
  const gateRuns = earlier.filter((x) => x.body.status !== "started").flatMap((x) => {
    const g = keptGateRun(String(x.body.status), x.body.gateRun);
    return g ? [{ ...g, attempt: Number(x.body.attempt) }] : [];
  });
  const stop = m.stop!;
  const resume = stop.pushed || stop.cause === "lease-lost" ? { stageId: "green", attempt: stop.attempt, stop: { cause: stop.cause, ...(stop.reason === undefined ? {} : { reason: stop.reason }) } } : null;
  Object.assign(c, {
    dir, nextStage: "green", decision: null, calls: [], agentCalls: [], stage: "", prBodies: [], result: null, error: null,
    earlierCalls: earlier, startHead: head, leaseAnswers: [],
  });
  c.context = { ...c.context, stageAttempts, gateRuns, resume };
  const m5 = m550(world);
  m5.claim = 2;
  m5.greenCalls = 0;
  writeFileSync(m5.stageFile, JSON.stringify({ stage: "", claim: 2 }));
  // PBI 423's nextClaim, which PBI 550's Thens read, finds the next claim here.
  (world as { pbi315?: unknown }).pbi315 = {
    noCommit: { first: new Set(), next: new Set() }, nextFixes: 0, claim: 2, first: { calls: earlier, error: null, startedOn: null },
    next: null, startedOn: null, answer: null, personPush: null, baseMoves: false,
  };
  await runTheCell(world);
  m.ran = true;
  (world as { pbi315: { next: unknown } }).pbi315.next = { calls: c.calls, error: c.error, startedOn: null };
}

Given("the next claim's cell has run from green", LONG, async function () {
  await runNext(this);
});

// ---- Then: the next claim's green attempt ----

function claimCalls(world: object): Call[] {
  return nextClaim(world).calls;
}

const ownGreen = (c: CellCtx) => c.agentCalls.filter((a) => a.stage === "green" && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done"));

/** The ending report of the green attempt the next claim started. */
function greenEnded(world: object): Record<string, any> {
  const calls = claimCalls(world);
  const started = calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
  assert.ok(started.length > 0, "the next claim started no green attempt");
  const n = started[0]!.body.attempt;
  const ended = calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started");
  assert.ok(ended.length > 0, `green attempt ${n} in the next claim never ended`);
  return ended.at(-1)!.body;
}

Then("the green attempt in the next claim passes", function () {
  const b = greenEnded(this);
  assert.equal(b.status, "passed", `the green attempt ${b.attempt} in the next claim ended ${b.status}: ${b.message ?? ""}`);
});

Then("the green attempt in the next claim records {int} input tokens and {int} output tokens", function (tin: number, tout: number) {
  const b = greenEnded(this);
  assert.deepEqual({ tokensIn: b.tokensIn, tokensOut: b.tokensOut }, { tokensIn: tin, tokensOut: tout },
    `the green attempt ${b.attempt} in the next claim recorded ${b.tokensIn} input and ${b.tokensOut} output tokens`);
});

Then("the green attempt in the next claim records no agent call", function () {
  const b = greenEnded(this);
  const c = cell(this);
  assert.deepEqual(ownGreen(c).map((a) => a.prompt.slice(0, 80)), [], `Green's agent ran in the green attempt ${b.attempt} of the next claim`);
  assert.equal(Number(b.costUsd ?? 0), 0, `the green attempt ${b.attempt} in the next claim recorded a cost of $${b.costUsd}`);
  const transcripts = claimCalls(this).filter((x) => x.route === "/upload-url" && x.body.kind === "transcript" && x.body.stageId === "green" && x.body.attempt === b.attempt);
  assert.deepEqual(transcripts.map((x) => x.body), [], `the green attempt ${b.attempt} in the next claim uploaded a transcript`);
});

/** How many calls to the cell API came before Green's agent's first call in the next claim, which must have run. */
function firstAgentAt(world: object): number {
  claimCalls(world);
  const m = mine(world);
  assert.ok(m.agentAt.length > 0, "Green's agent didn't run in the next claim");
  return m.agentAt[0]!;
}

Then("in the next claim Green didn't check the Definition of Done at {string} before its agent ran", function (label: string) {
  const at = firstAgentAt(this);
  const sha = shaOf(this, label);
  const before = claimCalls(this).slice(0, at).filter((x) => x.route === "/policy-results" && x.body.file === "dod" && x.body.stageId === "green" && x.body.checkedSha === sha);
  assert.deepEqual(before.map((x) => x.body), [], `in the next claim Green checked the Definition of Done at ${label} before its agent ran`);
});

Then("in the next claim Green didn't pass before its agent ran", function () {
  const at = firstAgentAt(this);
  const before = claimCalls(this).slice(0, at).filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "passed");
  assert.deepEqual(before.map((x) => x.body), [], "in the next claim a green attempt passed before Green's agent ran");
});

// ---- Then: Green's brief ----

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
const FACTORY_STOPPED = /\b(the factory stopped|stopped by the factory)\b/i;
const READER_REQUEST = ["[Request interrupted by user]", "you asked", "as you requested", "your request", "at your request", "you stopped", "you interrupted"];

function brief(world: object): string {
  claimCalls(world);
  const own = ownGreen(cell(world));
  assert.ok(own.length > 0, "Green's agent didn't run in the next claim");
  return own.at(-1)!.prompt;
}

Then("Green's brief says the factory stopped the earlier attempt", function () {
  const b = brief(this);
  assert.ok(sentences(b).some((s) => FACTORY_STOPPED.test(s) && /\b(earlier|previous|last) attempt\b/i.test(s)),
    `Green's brief doesn't say the factory stopped the earlier attempt:\n${b}`);
});

/** The cause's words, and the operator's reason, that the outline's reason names. */
function reasonWords(reason: string): { cause: RegExp[]; quoted: string | null } {
  const quoted = /"([^"]*)"/.exec(reason)?.[1] ?? null;
  if (reason.startsWith("a drain")) return { cause: [/\bdrain/i], quoted };
  if (reason.startsWith("a restart")) return { cause: [/\brestart/i], quoted };
  if (reason.startsWith("a pause")) return { cause: [/\bpaus/i], quoted };
  if (reason.startsWith("an operator's stop")) return { cause: [/\boperator\b/i, /\bstop/i], quoted };
  if (reason.startsWith("the cell's lease")) return { cause: [/\blease\b/i, /\blost\b/i], quoted };
  throw new Error(`no reason of this harness is "${reason}"`);
}

Then(/^Green's brief gives the stop's reason as (.+)$/, function (reason: string) {
  const b = brief(this);
  const { cause, quoted } = reasonWords(reason);
  const all = sentences(b);
  const gives = all.some((s, i) => {
    if (!FACTORY_STOPPED.test(s)) return false;
    const near = [s, all[i + 1] ?? ""].join(" ");
    return cause.every((r) => r.test(near)) && (quoted === null || near.includes(quoted));
  });
  assert.ok(gives, `Green's brief doesn't give the factory's stop's reason as ${reason}:\n${b}`);
});

Then("Green's brief tells the agent to carry on without waiting for a go-ahead", function () {
  const b = brief(this);
  const tells = sentences(b).some((s) => /\b(carry on|go on|continue)\b/i.test(s)
    && /\b(without waiting|don't wait|do not wait|no need to wait|needn't wait)\b/i.test(s)
    && /\b(go-ahead|go ahead|confirmation|permission)\b/i.test(s));
  assert.ok(tells, `Green's brief doesn't tell the agent to carry on without waiting for a go-ahead:\n${b}`);
});

Then("Green's brief doesn't present the stop as a request from its reader", function () {
  const b = brief(this);
  const said = READER_REQUEST.filter((w) => b.toLowerCase().includes(w.toLowerCase()));
  assert.deepEqual(said, [], `Green's brief presents the stop as a request from its reader:\n${b}`);
});

Then("Green's brief doesn't say {string}", function (text: string) {
  const b = brief(this);
  assert.ok(!b.toLowerCase().includes(text.toLowerCase()), `Green's brief says "${text}":\n${b}`);
});

Then("Green's brief names Definition of Done line {int} as failing at {string}", function (n: number, label: string) {
  const b = brief(this);
  const text = m389(this).lines.get(n);
  const at = short(shaOf(this, label));
  const names = b.split(/\n\s*\n/).some((para) => (new RegExp(`\\bline ${n}\\b`, "i").test(para) || (text !== undefined && para.includes(text.split(" `")[0]!)))
    && /\bfail/i.test(para) && para.includes(at));
  assert.ok(names, `Green's brief doesn't name Definition of Done line ${n} as failing at ${label} (${at}):\n${b}`);
});

Then("Green's brief includes {string}", function (text: string) {
  const b = brief(this);
  assert.ok(b.includes(text), `Green's brief doesn't include "${text}":\n${b}`);
});

// ---- Run detail ----

async function openRunDetail(world: object): Promise<void> {
  const m = mine(world);
  assert.ok(m.ran, "the next claim's cell never ran");
  const calls = claimCalls(world);
  await testDb();
  const pool = need().pool;
  await pool.query('truncate item, event, backlog_source, repo, "user", override cascade');
  const source = (await pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'pbi-850:' || gen_random_uuid()) returning id")).rows[0]!.id;
  const itemId = (await pool.query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, lease_generation, lease_owner, lease_expires)
     values ($1, '482', 'Item 482', 'InProgress', 1, 'cell-a', now() + interval '5 minutes') returning id`,
    [source],
  )).rows[0]!.id;
  const repoId = (await pool.query<{ id: string }>("insert into repo (host_adapter, url, trusted_bot) values ('github', $1, 'factory[bot]') returning id", [REPO_URL])).rows[0]!.id;
  const runId = (await pool.query<{ id: string }>(
    `insert into run (item_id, run_number, next_stage, branch, repo_id, config_sha, sop_version)
     values ($1, 1, 'green', $2, $3, 'c0ffee', '0.1.0') returning id`,
    [itemId, BRANCH, repoId],
  )).rows[0]!.id;

  // Green's attempts report themselves through the real cell API, as the run's cells do.
  const api = cellApi({
    pool, secret: SECRET, repoHost: fakeRepoHost(), backlogFor: () => fakeBacklog().adapter, stageAfter: () => null,
    uploadUrl: async (path: string) => path, gateway: { upstream: "http://127.0.0.1:1", ownerToken: () => "owner-secret" }, webToolsOf: () => [],
  });
  const s = createServer((req, res) => {
    api(req, res).then(
      (took) => { if (!took && !res.headersSent) res.writeHead(404).end(); },
      (e) => { if (!res.headersSent) res.writeHead(500).end(String(e)); },
    );
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  m.servers.push(s);
  const origin = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const reports = [...m.earlier, ...calls.filter((x) => x.route === "/stage" && x.body.stageId === "green")];
  for (const r of reports) {
    const answer = await fetch(`${origin}/internal/cells/${runId}/stage`, {
      method: "POST", headers: { authorization: `Bearer ${runToken(SECRET, runId, 1)}`, "content-type": "application/json" }, body: JSON.stringify(r.body),
    });
    assert.equal(answer.status, 200, `the cell API answered ${answer.status} to green attempt ${r.body.attempt}'s ${r.body.status} report: ${await answer.text()}`);
  }

  await pool.query(
    `insert into "user" (issuer, subject, github_login, role) values ($1, 'viewer', 'viewer', 'viewer') on conflict on constraint user_issuer_subject do nothing`,
    [TEST_ISSUER],
  );
  const app = apiApp({ pool, issuer: TEST_ISSUER, audience: TEST_AUDIENCE, webhookSecret: "pbi-850", readBlob: async () => null, env: {}, verify: testBearer });
  m.closers.push(app.close);
  const r = await callApi(app.app, pool, "viewer", "GET", `/v1/items/${itemId}`);
  m.page = { status: r.status, html: r.status === 200 ? await renderPage("item", r.json) : r.text };
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&nbsp;": " " };
const textOf = (h: string) => h.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, " ").replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e] ?? e).replace(/[ \t]+/g, " ").trim();

/** The Notes cell of the Stages table's row for green attempt `n`. */
function messageOf(world: object, n: number): string {
  const m = mine(world);
  assert.ok(m.page, "no page came back");
  assert.equal(m.page.status, 200, `the page answered ${m.page.status}: ${m.page.html.slice(0, 300)}`);
  const rows = [...m.page.html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => textOf(c[1]!)));
  const row = rows.find((cells) => cells.length >= 10 && cells[0] === "green" && cells[1] === String(n));
  assert.ok(row, `Run detail shows no green attempt ${n}: its rows are ${JSON.stringify(rows.map((r) => r.slice(0, 3)))}`);
  return row.at(-1)!;
}

Then("Run detail shows green attempt {int} with a message naming the commit {string}", function (n: number, label: string) {
  const msg = messageOf(this, n);
  const at = short(shaOf(this, label));
  assert.ok(msg.includes(at), `green attempt ${n}'s message on Run detail doesn't name ${label} (${at}): ${msg}`);
});

Then("green attempt {int}'s message on Run detail names Green attempt {int}'s gate run", function (n: number, earlier: number) {
  const msg = messageOf(this, n);
  const names = sentences(msg).some((s) => new RegExp(`\\battempt ${earlier}\\b`, "i").test(s) && /\bgate\b/i.test(s));
  assert.ok(names, `green attempt ${n}'s message on Run detail doesn't name Green attempt ${earlier}'s gate run: ${msg}`);
});

Then("green attempt {int}'s message on Run detail names the check {string}", function (n: number, check: string) {
  const msg = messageOf(this, n);
  assert.ok(sentences(msg).some((s) => namesWord(s, check) && /\bcheck\b/i.test(s)), `green attempt ${n}'s message on Run detail doesn't name the check "${check}": ${msg}`);
});

Then("green attempt {int}'s message on Run detail names {string}", function (n: number, text: string) {
  const msg = messageOf(this, n);
  assert.ok(msg.includes(text), `green attempt ${n}'s message on Run detail doesn't name ${text}: ${msg}`);
});

Then("green attempt {int}'s message on Run detail says Green's agent didn't run", function (n: number) {
  const msg = messageOf(this, n);
  const says = sentences(msg).some((s) => /\bagent\b/i.test(s) && /\b(didn't run|did not run|never ran|wasn't run|was not run|without running|without (an|any) agent call|no agent call)\b/i.test(s));
  assert.ok(says, `green attempt ${n}'s message on Run detail doesn't say Green's agent didn't run: ${msg}`);
});

