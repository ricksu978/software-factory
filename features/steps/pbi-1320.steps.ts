// Step definitions for features/pbi-1320-rate-limited-push-waits-for-reset.feature.
//
// The contract these steps read:
// - The stage scenarios (@ac-1 to @ac-7) run PBI 18's cell engine through PBI 259's harness: the cell's real HTTP
//   client, httpCellApi, over PBI 259's fake cell API, and its real git, shellGit, over PBI 259's command runner, which
//   runs real git against the bare origin, "the git remote". "A run for item 482 at green" is PBI 259's own; "at red"
//   and "at address" are set up here the same way. Every time a scenario names is that time UTC on PBI 259's day,
//   2026-11-14, and "the time is 14:24" sets the scenario's clock there.
// - The clock is the scenario's, and only the test moves it. Every wait the cell makes, the engine's, the client's
//   retries and git's, is a sleep on it that ends only when the test moves the clock past its end. "The clock moves on
//   to T" ends each sleep due by T in the order they fall due, and lets the cell go on after each one until the cell is
//   waiting on a sleep again, with no call to the cell API and no git command in flight, or has finished; then the
//   clock stands at T. "The cell runs, with the clock moving on as the cell waits" does the same with no T, until the
//   cell has finished, or 12 hours have passed on the clock. "The cell has made all its tries of the push and the clock
//   moves on to T" starts the cell and moves the clock on to T. "The clock moves on to T, with the cell going on" moves
//   the clock on to T, and then on as the cell waits, as "the cell runs" does.
// - The git credential helper asks the cell API for a GitHub token for each push (src/cell/git.ts). The cell's git here
//   talks to a local origin, which asks for no credentials, so the command runner asks for the token itself before it
//   runs a push, through the cell's own client, as the helper's process does with its own tries. When the cell API
//   still refuses the token for GitHub's rate limit on the helper's last try, the push fails as git fails when its
//   helper gives none, with the helper's `factory-rate-limited` line on its stderr (src/cell/retry.ts), and nothing is
//   pushed. The claim's checkout and fetch of the base ask for no token here: they come before any refusal.
// - The cell API's refusal for the rate limit is #826's: 503, with RateLimited's message and `resetAt`, as #1167's steps
//   plan it. Each token rule holds for its window, "every request" for all time; at a given time the last rule given
//   that holds there wins, and with none the cell API answers normally. Every token request is logged with the clock's
//   time. "The push's tries" are the helper's tries of its token request, the cell's tries of a call (one more than
//   src/cell/retry.ts's RETRY_WAITS_MS), the first that many it made; "its last refused try" is the last of them refused.
// - The control plane's side of the lease: a renewal is any POST /lease the cell API answers, and one "after the push's
//   last refused try" comes later on the clock than that try, so a check of the lease made as the try was refused isn't
//   one. A lease lasts 5 minutes from its last renewal, so it "was past its expiry time" when two renewals in a row, or
//   the last one and the window's end, are more than 5 minutes apart. "While the cell waited" is from the push's last refused try to the cell's next
//   token request, or the end of the stage's attempt, or now. "Item 482's history says nothing about a lease running
//   out" checks the same from the cell's first renewal to the end of the attempt whose push was refused. Once the owner
//   stops the item, every renewal answers `stop`. Once the cell no longer holds the lease, from the time a scenario
//   names or once the stall check failed its attempt and released it, the cell API answers every call of the cell 409,
//   as it does a stale lease generation.
// - The stall check is PBI 739's rule over the fake control plane: an attempt still started whose last progress is the
//   stall timeout or more before now is failed, with src/scheduler/stall.ts's message, and its lease released. An
//   attempt's progress is the time of each `started` report of it, its first and each one after, as PBI 739's progress
//   reports are, and of each transcript upload while it's started, as the cell API reads them.
// - "Green's agent commits its work as commit "c0ffee1"" names the commit green's own agent call (mode `cell`, not a
//   reviewer) makes, its first, whatever SHA git gives it: Green's scripted agent commits app.txt, as PBI 18's does, and
//   Red's and the addresser's commit a file of their own. "The run's branch holds commit X" means X is in the history of
//   the run's branch on the origin, and "the push that put commit X on the run's branch" is the first push after which
//   it is. "S's agent was run once in all" counts the stage's own agent calls.
// - "The S attempt" is the last attempt of stage S: it "is recorded as" the status of its last report other than
//   `started`, or failed when the stall check failed it, and "has not ended" while it has neither. "The item is still
//   InProgress" while no report ended the claim, as PBI 18's endState reads them, and no attempt stalled.
// - The @ac-8 scenarios are #1167's, run as #1167's steps run them. "The pr-review attempt ended before T" reads the
//   time PBI 259's fake cell API logged the attempt's last report other than `started`.
//
// Given and When only set up and act. Every assertion is in a Then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { httpCellApi } from "../../src/cell/api-client.ts";
import type { GitExec } from "../../src/cell/git.ts";
import { RETRY_WAITS_MS, RateLimitedCall, rateLimitedLine } from "../../src/cell/retry.ts";
import { stallMessage } from "../../src/scheduler/stall.ts";
import { tryWaitFor, waitFor } from "../../src/testing/wait.ts";
import { commitWork, endState, runTheCell, setUp, type Ctx as Pbi18 } from "./pbi-18.steps.ts";
import { ctx as p259, fakeCellApi, fakeGitExec } from "./pbi-259.steps.ts";
import { timeOfDay } from "./pbi-826.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const CELL_DAY = "2026-11-14";
const MIN = 60_000;
const LEASE_MS = 5 * MIN;
/** How far the clock may move in one scenario before the steps stop moving it. */
const HORIZON_MS = 12 * 60 * MIN;
/** The longest a step waits, in real time, for the cell to settle. */
const SETTLE_GIVE_UP_MS = 120_000;
const LONG = { timeout: 300_000 };
const re = (s: string) => new RegExp(`^${s}$`);
const at = (hhmm: string) => Date.parse(`${CELL_DAY}T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}Z`);
const show = (t: number) => new Date(t).toISOString().slice(11, 19);

type Stage = "red" | "green" | "address";
type TokenRule = { from?: number; before?: number; reset?: string };
type TokenTry = { at: number; seq: number; refused: boolean; stage: string };
type LeaseTry = { at: number; seq: number; answer: "ok" | "stop" | "lost" };
type StageReport = { at: number; seq: number; body: Record<string, any> };
type Sleeper = { wake: number; order: number; resolve: () => void; reject: (e: Error) => void };
type Stall = { stageId: string; attempt: number; at: number; message: string };

type Mine = {
  stallMs: number;
  seq: number;
  tokenRules: TokenRule[];
  tokens: TokenTry[];
  leases: LeaseTry[];
  reports: StageReport[];
  /** Each attempt's last progress, by `stage-attempt`. */
  progress: Map<string, number>;
  stalls: Stall[];
  /** When the cell stops holding the lease: a time a scenario names, or the stall check's. */
  leaseLostFrom?: number;
  stoppedAt?: number;
  stoppedSeq?: number;
  /** What the cell was doing when the owner stopped the item. */
  atStop?: { done: boolean; attemptEnded: boolean };
  commits: Map<string, { stage: Stage; sha?: string }>;
  landed: Map<string, number>;
  agentRuns: Map<string, number>;
  sleepers: Sleeper[];
  sleeps: number;
  inflight: number;
  rigged: boolean;
  running?: Promise<void>;
  done: boolean;
  over: boolean;
  /** #962: sees each call that reaches the fake cell API, and answers it in its place when it returns a response. */
  answer?: (call: string, body: Record<string, any>, t: number) => Response | null;
};

export function isPbi1320(world: object): boolean {
  return (world as { pbi1320?: Mine }).pbi1320 !== undefined;
}

function mine(world: object): Mine {
  const m = (world as { pbi1320?: Mine }).pbi1320;
  assert.ok(m, "this isn't a #1320 scenario");
  return m;
}

function cell(world: object): Pbi18 {
  const r = (world as { pbi18?: Pbi18 }).pbi18;
  assert.ok(r, "no run was set up");
  return r;
}

Before({ tags: "@pbi-1320" }, function () {
  begin1320(this);
});

/** #962: this harness, for a scenario not tagged @pbi-1320. */
export function begin1320(world: object): void {
  (world as { pbi1320?: Mine }).pbi1320 = {
    stallMs: 10 * MIN, seq: 0, tokenRules: [], tokens: [], leases: [], reports: [], progress: new Map(), stalls: [],
    commits: new Map(), landed: new Map(), agentRuns: new Map(), sleepers: [], sleeps: 0, inflight: 0, rigged: false,
    done: false, over: false,
  };
}

/** #962: answers calls to the fake cell API in its place, as `answer` says. */
export function answerIn1320(world: object, answer: NonNullable<Mine["answer"]>): void {
  mine(world).answer = answer;
}

/** #962: whether the cell has finished. */
export function cellDone1320(world: object): boolean {
  return mine(world).done;
}

// A cell still waiting when the scenario ends gets no further: each of its sleeps, calls and git commands fails at once.
After({ tags: "@pbi-1320 or @pbi-962" }, async function () {
  const m = (this as { pbi1320?: Mine }).pbi1320;
  if (!m) return;
  m.over = true;
  for (const s of m.sleepers.splice(0)) s.reject(new Error("the scenario is over"));
  // A wait through the shared helper, which a cell that won't end can't fail: the scenario's result is already in.
  if (m.running) await tryWaitFor("the cell has ended", () => m.done, { limitMs: SETTLE_GIVE_UP_MS });
});

// ---- the clock ----

timeOfDay.push({
  owns: (world) => isPbi1320(world),
  set: (world, hhmm) => { p259(world).t = at(hhmm); },
});

/** The stall timeout, from PBI 739's "the stall timeout is N minutes" in this feature. */
export function setStallTimeout(world: object, minutes: number): void {
  mine(world).stallMs = minutes * MIN;
}

function sleepOn(world: object) {
  const m = mine(world);
  const c = p259(world);
  return (ms: number) => new Promise<void>((resolve, reject) => {
    if (m.over) return reject(new Error("the scenario is over"));
    m.sleepers.push({ wake: c.t + Math.max(0, ms), order: m.sleeps++, resolve, reject });
  });
}

const turn = () => new Promise<void>((r) => setImmediate(r));

/** Waits until the cell has finished, or waits on the clock with nothing in flight, across two looks. */
async function settle(m: Mine): Promise<void> {
  const quiet = () => m.done || (m.sleepers.length > 0 && m.inflight === 0);
  const looksQuiet = async () => {
    for (let i = 0; i < 5; i++) await turn();
    return quiet();
  };
  await waitFor("the cell has finished, or waits on the clock with nothing in flight", async () => (await looksQuiet()) && (await looksQuiet()),
    { limitMs: SETTLE_GIVE_UP_MS });
}

/** Moves the clock on to `until`, or with none as long as the cell waits, ending each sleep as it falls due. */
async function moveOn(world: object, until: number | null, opts: { stallEveryMinute?: boolean } = {}): Promise<void> {
  const m = mine(world);
  const c = p259(world);
  const end = until ?? c.t + HORIZON_MS;
  for (;;) {
    await settle(m);
    if (m.done || m.sleepers.length === 0) break;
    const next = Math.min(...m.sleepers.map((s) => s.wake));
    if (next > end) break;
    if (opts.stallEveryMinute) {
      for (let t = (Math.floor(c.t / MIN) + 1) * MIN; t <= next; t += MIN) {
        c.t = t;
        stallCheck(world);
      }
    }
    c.t = Math.max(c.t, next);
    const due = m.sleepers.filter((s) => s.wake <= c.t).sort((a, b) => a.wake - b.wake || a.order - b.order);
    m.sleepers = m.sleepers.filter((s) => s.wake > c.t);
    for (const s of due) s.resolve();
  }
  if (until !== null && c.t < until) {
    if (opts.stallEveryMinute) {
      for (let t = (Math.floor(c.t / MIN) + 1) * MIN; t <= until; t += MIN) {
        c.t = t;
        stallCheck(world);
      }
    }
    c.t = until;
  }
}

// ---- the fake control plane and cell API ----

function rateLimit503(reset: string): Response {
  const iso = new Date(at(reset)).toISOString();
  return json(503, { error: `GitHub's rate limit was reached for installation acme; it resets at ${iso}`, resetAt: iso });
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function tokenRuleAt(m: Mine, t: number): TokenRule | null {
  const holds = m.tokenRules.filter((r) => (r.from === undefined || t >= r.from) && (r.before === undefined || t < r.before));
  return holds.at(-1) ?? null;
}

function stopsHolding(m: Mine, t: number): void {
  if (m.leaseLostFrom === undefined || t < m.leaseLostFrom) m.leaseLostFrom = t;
}

function cellFetch(world: object, base: typeof fetch): typeof fetch {
  const m = mine(world);
  const c = p259(world);
  const r = cell(world);
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (m.over) throw new TypeError("fetch failed", { cause: new Error("the scenario is over") });
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const raw = typeof init?.body === "string" ? init.body : "";
    const call = `${method} /${url.pathname.split("/").at(-1)}`;
    m.inflight++;
    try {
      const lost = !url.pathname.startsWith("/blob/") && m.leaseLostFrom !== undefined && c.t >= m.leaseLostFrom;
      if (call === "POST /github-token") {
        const rule = lost ? null : tokenRuleAt(m, c.t);
        m.tokens.push({ at: c.t, seq: m.seq++, refused: !!rule?.reset, stage: r.stage });
        if (rule?.reset) return rateLimit503(rule.reset);
      }
      if (call === "POST /lease") {
        const answer = lost ? "lost" : m.stoppedAt !== undefined ? "stop" : "ok";
        m.leases.push({ at: c.t, seq: m.seq++, answer });
        if (answer === "ok" || answer === "stop") {
          r.calls.push({ route: "/lease", body: {}, at: c.t });
          return json(200, { ok: true, stop: answer === "stop" });
        }
      }
      if (lost) return json(409, { error: "this run's lease generation has moved on" });
      const own = m.answer?.(call, raw ? JSON.parse(raw) : {}, c.t);
      if (own) return own;
      const res = await base(input, init);
      if (res.status < 400 && call === "POST /stage") {
        const body = raw ? JSON.parse(raw) : {};
        m.reports.push({ at: c.t, seq: m.seq++, body });
        if (body.status === "started") m.progress.set(`${body.stageId}-${body.attempt}`, c.t);
      }
      if (res.status < 400 && call === "POST /upload-url") {
        const body = raw ? JSON.parse(raw) : {};
        const key = `${body.stageId}-${body.attempt}`;
        if (body.kind === "transcript" && m.progress.has(key) && !endOf(m, String(body.stageId), Number(body.attempt))) m.progress.set(key, c.t);
      }
      return res;
    } finally {
      m.inflight--;
    }
  }) as typeof fetch;
}

/** The report or stall that ended attempt `attempt` of `stage`, if one did. */
function endOf(m: Mine, stage: string, attempt: number): { status: string; message: string; at: number } | null {
  const report = m.reports.find((x) => x.body.stageId === stage && x.body.attempt === attempt && x.body.status !== "started");
  if (report) return { status: String(report.body.status), message: String(report.body.message ?? ""), at: report.at };
  const stall = m.stalls.find((s) => s.stageId === stage && s.attempt === attempt);
  return stall ? { status: "failed", message: stall.message, at: stall.at } : null;
}

/** PBI 739's stall check, run now. */
function stallCheck(world: object): void {
  const m = mine(world);
  const c = p259(world);
  for (const [key, progressAt] of m.progress) {
    const i = key.lastIndexOf("-");
    const stageId = key.slice(0, i);
    const attempt = Number(key.slice(i + 1));
    if (endOf(m, stageId, attempt)) continue;
    if (c.t - progressAt < m.stallMs) continue;
    m.stalls.push({ stageId, attempt, at: c.t, message: stallMessage("stalled", m.stallMs, new Date(progressAt)) });
    stopsHolding(m, c.t);
  }
}

// ---- the cell's git, its credential helper asking for a token for each push ----

function helperGaveNoToken(args: string[], e: unknown): Error {
  const helper = e instanceof RateLimitedCall ? `${rateLimitedLine(e)}\n` : `the credential helper failed: ${e instanceof Error ? e.message : String(e)}\n`;
  const stderr = `${helper}fatal: could not read Username for 'https://github.com': terminal prompts disabled`;
  const cmd = `git ${args.join(" ")}`;
  return Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { code: 128, killed: false, signal: null, cmd, stdout: "", stderr });
}

function cellGit(world: object, token: () => Promise<string>, base: GitExec): GitExec {
  const m = mine(world);
  const c = p259(world);
  const r = cell(world);
  return async (args, opts) => {
    if (m.over) throw new Error("the scenario is over");
    if (args[0] === "push") {
      try {
        await token();
      } catch (e) {
        throw helperGaveNoToken(args, e);
      }
    }
    m.inflight++;
    try {
      const out = await base(args, opts);
      if (args[0] === "push") {
        for (const [label, x] of m.commits) {
          if (!x.sha || m.landed.has(label)) continue;
          if (onBranch(r, x.sha)) m.landed.set(label, c.t);
        }
      }
      return out;
    } finally {
      m.inflight--;
    }
  };
}

function onBranch(r: Pbi18, sha: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, `refs/heads/${BRANCH}`], { cwd: r.origin, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The cell's client, git and engine on the scenario's clock, over the fake cell API and the command runner. */
function rig(world: object): void {
  const m = mine(world);
  if (m.rigged) return;
  m.rigged = true;
  const r = cell(world);
  const c = p259(world);
  const time = { now: () => new Date(c.t), sleep: sleepOn(world) };
  const api = httpCellApi({ controlUrl: "http://cell-api.test", runId: "run-482", runToken: "run-token", generation: 1 },
    { fetch: cellFetch(world, fakeCellApi(c, r)), ...time });
  r.api = api;
  r.gitDeps = { exec: cellGit(world, () => api.githubToken(), fakeGitExec(c)), ...time };
  r.now = time.now;
  r.sleep = time.sleep;
  // As src/cell/main.ts does, the cell asks for its context. The token for its checkout came before any refusal.
  r.prelude = async () => {
    await api.context();
  };
}

async function start(world: object): Promise<void> {
  rig(world);
  const m = mine(world);
  assert.equal(m.running, undefined, "the cell is already running");
  m.running = runTheCell(world).finally(() => { m.done = true; });
}

// ---- Given: the run ----

function runAt(world: object, stage: Stage): void {
  const r = setUp(world, stage, true);
  const c = p259(world);
  c.pbi18 = r;
  if (stage === "address") {
    r.prNumber = 7;
    r.trusted.push({ author: "owner", body: "Please rename the helper." });
  }
  // The base moves on, so the merge at the start of the claim has something to fetch and merge, as PBI 259's has.
  const seed = join(r.root, "seed");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: seed, encoding: "utf8" }).trim();
  git("checkout", "-q", "main");
  writeFileSync(join(seed, "base.txt"), "a later commit on the base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "the base moves on");
  git("push", "-q", "origin", "main");
  c.baseHead = git("rev-parse", "HEAD");
}

Given("a run for item {int} at red", function (_item: number) {
  runAt(this, "red");
});

Given("a run for item {int} at address", function (_item: number) {
  runAt(this, "address");
});

Given(re(`(red|green|address)'s agent commits its work as commit "([^"]+)" and finishes`), function (stage: Stage, label: string) {
  const m = mine(this);
  const r = cell(this);
  m.commits.set(label, { stage });
  const before = r.wrapAgent;
  r.wrapAgent = (base) => {
    const inner = before ? before(base) : base;
    return async (a: any) => {
      const own = r.stage === stage && a.mode === "cell" && !/review/.test(String(a.agent ?? ""));
      const result = await inner(a);
      if (!own) return result;
      m.agentRuns.set(stage, (m.agentRuns.get(stage) ?? 0) + 1);
      if (stage !== "green") {
        writeFileSync(join(a.cwd, `${stage}-work.txt`), `${stage}'s work, call ${m.agentRuns.get(stage)}\n`);
        commitWork(a.cwd, `${stage}: its work`);
      }
      const x = m.commits.get(label)!;
      x.sha ??= execFileSync("git", ["rev-parse", "HEAD"], { cwd: a.cwd, encoding: "utf8" }).trim();
      return result;
    };
  };
});

// ---- Given: the cell API's answers to a token request, and the lease ----

const REFUSAL = "with 503, saying GitHub's rate limit was reached and that it resets at (\\d\\d:\\d\\d)";

Given(re(`the cell API refuses every request for a GitHub token ${REFUSAL}`), function (reset: string) {
  mine(this).tokenRules.push({ reset });
});

Given(re(`the cell API refuses every request for a GitHub token before (\\d\\d:\\d\\d) ${REFUSAL}`), function (before: string, reset: string) {
  mine(this).tokenRules.push({ before: at(before), reset });
});

Given(re(`from (\\d\\d:\\d\\d) the cell API refuses every request for a GitHub token ${REFUSAL}`), function (from: string, reset: string) {
  mine(this).tokenRules.push({ from: at(from), reset });
});

Given(re(`from (\\d\\d:\\d\\d) the cell API answers requests for a GitHub token normally`), function (from: string) {
  mine(this).tokenRules.push({ from: at(from) });
});

Given(re(`from (\\d\\d:\\d\\d) the control plane refuses the cell's lease renewals because the cell no longer holds item \\d+'s lease`), function (from: string) {
  stopsHolding(mine(this), at(from));
});

Given(re(`at (\\d\\d:\\d\\d) item \\d+'s lease is taken from the cell and given to another cell`), function (from: string) {
  stopsHolding(mine(this), at(from));
});

/** PBI 140's "green allows N retries", in this feature: the run's SOP gives green N retries. */
export function setGreenRetries(world: object, n: number): void {
  const r = cell(world);
  const before = r.editSop;
  r.editSop = (sop: { stages: { id: string; retries?: number }[] }) => {
    before?.(sop);
    const stage = sop.stages.find((s) => s.id === "green");
    if (stage) stage.retries = n;
  };
}

// ---- When ----

When("the cell runs, with the clock moving on as the cell waits", LONG, async function () {
  await start(this);
  await moveOn(this, null);
});

When("the cell runs, with the clock moving on as the cell waits and the stall check running every minute", LONG, async function () {
  await start(this);
  await moveOn(this, null, { stallEveryMinute: true });
});

When(re(`the cell runs, with the clock moving on to (\\d\\d:\\d\\d) as the cell waits`), LONG, async function (until: string) {
  await start(this);
  await moveOn(this, at(until));
});

When(re(`the cell has made all its tries of the push and the clock moves on to (\\d\\d:\\d\\d)`), LONG, async function (until: string) {
  await start(this);
  await moveOn(this, at(until));
});

When(re(`the clock moves on to (\\d\\d:\\d\\d)`), LONG, async function (until: string) {
  await moveOn(this, at(until));
});

When(re(`the clock moves on to (\\d\\d:\\d\\d), with the cell going on`), LONG, async function (until: string) {
  await moveOn(this, at(until));
  await moveOn(this, null);
});

When("the stall check runs", function () {
  stallCheck(this);
});

When("the owner stops item {int}", async function (_item: number) {
  const m = mine(this);
  await settle(m);
  m.stoppedAt = p259(this).t;
  m.stoppedSeq = m.seq;
  const last = lastStarted(m, waitingStage(m));
  m.atStop = { done: m.done, attemptEnded: last === null || endOf(m, last.stageId, last.attempt) !== null };
});

// ---- Then: the git remote ----

function commitOf(world: object, label: string): string {
  const x = mine(world).commits.get(label);
  assert.ok(x, `no commit "${label}" was planned`);
  assert.ok(x.sha, `the agent never made commit "${label}"`);
  return x.sha;
}

Then(re(`the run's branch on the git remote holds commit "([^"]+)"`), function (label: string) {
  const r = cell(this);
  assert.ok(onBranch(r, commitOf(this, label)), `the run's branch on the git remote doesn't hold commit "${label}"${how(this)}`);
});

Then(re(`the run's branch on the git remote doesn't hold commit "([^"]+)"`), function (label: string) {
  const x = mine(this).commits.get(label);
  assert.ok(x, `no commit "${label}" was planned`);
  if (!x.sha) return;
  assert.ok(!onBranch(cell(this), x.sha), `the run's branch on the git remote holds commit "${label}"`);
});

function landedAt(world: object, label: string): number {
  commitOf(world, label);
  const t = mine(world).landed.get(label);
  assert.ok(t !== undefined, `no push put commit "${label}" on the run's branch${how(world)}`);
  return t;
}

Then(re(`the push that put commit "([^"]+)" on the run's branch was made at (\\d\\d:\\d\\d) or later`), function (label: string, hhmm: string) {
  const t = landedAt(this, label);
  assert.ok(t >= at(hhmm), `the push that put commit "${label}" on the run's branch was made at ${show(t)}`);
});

Then(re(`the push that put commit "([^"]+)" on the run's branch was made before (\\d\\d:\\d\\d)`), function (label: string, hhmm: string) {
  const t = landedAt(this, label);
  assert.ok(t < at(hhmm), `the push that put commit "${label}" on the run's branch was made at ${show(t)}`);
});

// ---- Then: token requests ----

/** The push's tries: the credential helper's tries of its token request, the first that many the cell made. */
function pushTries(m: Mine): TokenTry[] {
  return m.tokens.slice(0, RETRY_WAITS_MS.length + 1);
}

function lastRefusedTry(m: Mine): TokenTry {
  const refused = pushTries(m).filter((t) => t.refused).at(-1);
  assert.ok(refused, `the cell API refused no token request of the push; requests: ${tokensSeen(m)}`);
  return refused;
}

const tokensSeen = (m: Mine) => m.tokens.map((t) => `${show(t.at)}${t.refused ? " refused" : ""}`).join(", ") || "none";

Then(re(`the cell API got no request for a GitHub token after the push's last refused try and before (\\d\\d:\\d\\d)`), function (hhmm: string) {
  const m = mine(this);
  const last = lastRefusedTry(m);
  const early = m.tokens.filter((t) => t.seq > last.seq && t.at < at(hhmm));
  assert.deepEqual(early.map((t) => show(t.at)), [], `the cell asked for a token before ${hhmm}; requests: ${tokensSeen(m)}`);
});

Then(re(`the cell API got a request for a GitHub token at (\\d\\d:\\d\\d) or later`), function (hhmm: string) {
  const m = mine(this);
  assert.ok(m.tokens.some((t) => t.at >= at(hhmm)), `the cell asked for no token at ${hhmm} or later; requests: ${tokensSeen(m)}${how(this)}`);
});

// "Before T" follows the push's tries: it's the push made again after them.
Then(re(`the cell API got a request for a GitHub token before (\\d\\d:\\d\\d)`), function (hhmm: string) {
  const m = mine(this);
  const last = lastRefusedTry(m);
  assert.ok(m.tokens.some((t) => t.seq > last.seq && t.at < at(hhmm)),
    `the cell asked for no token after the push's last refused try at ${show(last.at)} and before ${hhmm}; requests: ${tokensSeen(m)}${how(this)}`);
});

Then(re(`the cell API got no request for a GitHub token at (\\d\\d:\\d\\d) or later`), function (hhmm: string) {
  const m = mine(this);
  const late = m.tokens.filter((t) => t.at >= at(hhmm));
  assert.deepEqual(late.map((t) => show(t.at)), [], `the cell asked for a token at ${hhmm} or later`);
});

Then(re(`the cell API got no request for a GitHub token from the cell after (\\d\\d:\\d\\d)`), function (hhmm: string) {
  const m = mine(this);
  const late = m.tokens.filter((t) => t.at > at(hhmm));
  assert.deepEqual(late.map((t) => show(t.at)), [], `the cell asked for a token after ${hhmm}`);
});

Then("the cell API got no request for a GitHub token after the owner stopped the item", function () {
  const m = mine(this);
  assert.ok(m.stoppedSeq !== undefined, "the owner never stopped the item");
  const late = m.tokens.filter((t) => t.seq >= m.stoppedSeq!);
  assert.deepEqual(late.map((t) => show(t.at)), [], "the cell asked for a token after the owner stopped the item");
});

Then(re(`the cell API got requests for a GitHub token both before (\\d\\d:\\d\\d) and at \\1 or later`), function (hhmm: string) {
  const m = mine(this);
  assert.ok(m.tokens.some((t) => t.at < at(hhmm)), `the cell asked for no token before ${hhmm}; requests: ${tokensSeen(m)}`);
  assert.ok(m.tokens.some((t) => t.at >= at(hhmm)), `the cell asked for no token at ${hhmm} or later; requests: ${tokensSeen(m)}${how(this)}`);
});

// ---- Then: the lease ----

const renewals = (m: Mine) => m.leases.filter((l) => l.answer !== "lost");

Then(re(`the cell renewed item \\d+'s lease at least once between (\\d\\d:\\d\\d) and (\\d\\d:\\d\\d)`), function (from: string, to: string) {
  const m = mine(this);
  const within = renewals(m).filter((l) => l.at >= at(from) && l.at <= at(to));
  assert.ok(within.length > 0, `the cell renewed its lease at ${renewals(m).map((l) => show(l.at)).join(", ") || "no time"}${how(this)}`);
});

Then(re(`the cell renewed item \\d+'s lease at least once after the push's last refused try and before (\\d\\d:\\d\\d)`), function (to: string) {
  const m = mine(this);
  const last = lastRefusedTry(m);
  const within = renewals(m).filter((l) => l.at > last.at && l.at < at(to));
  assert.ok(within.length > 0,
    `the cell renewed its lease at ${renewals(m).map((l) => show(l.at)).join(", ") || "no time"}, and the push's last refused try was at ${show(last.at)}${how(this)}`);
});

/** The times in [from, to] when the lease, renewed at the cell's renewals, had run out. */
function expiries(m: Mine, from: number, to: number): string[] {
  const times = renewals(m).map((l) => l.at);
  let prev = times.filter((t) => t <= from).at(-1);
  if (prev === undefined) return [`${show(from)}, before any renewal`];
  const out: string[] = [];
  for (const t of times.filter((x) => x > from && x <= to)) {
    if (t - prev > LEASE_MS) out.push(`${show(prev + LEASE_MS)} to ${show(t)}`);
    prev = t;
  }
  if (to - prev > LEASE_MS) out.push(`${show(prev + LEASE_MS)} to ${show(to)}`);
  return out;
}

/** The stage whose push the cell API refused a token for. */
function waitingStage(m: Mine): string {
  return m.tokens.find((t) => t.refused)?.stage ?? [...m.commits.values()][0]?.stage ?? "green";
}

/** When the attempt of `stage` that was open at the push's refusal ended, or now. */
function attemptEndOrNow(world: object, stage: string): number {
  const m = mine(world);
  const last = lastStarted(m, stage);
  const end = last ? endOf(m, last.stageId, last.attempt) : null;
  return end?.at ?? p259(world).t;
}

Then(re(`item \\d+'s lease was never past its expiry time while the cell waited`), function () {
  const m = mine(this);
  const last = lastRefusedTry(m);
  const next = m.tokens.find((t) => t.seq > last.seq);
  const end = next?.at ?? attemptEndOrNow(this, last.stage);
  assert.deepEqual(expiries(m, last.at, end), [], "item 482's lease ran out while the cell waited");
});

/** PBI 634's "item N's history says nothing about a lease running out", in this feature. */
export function assertNoLeaseRanOut(world: object): void {
  const m = mine(world);
  const first = renewals(m)[0];
  assert.ok(first, "the cell never renewed its lease");
  const out = expiries(m, first.at, attemptEndOrNow(world, waitingStage(m)));
  assert.deepEqual(out, [], "item 482's lease ran out, so its history would say so");
}

// ---- Then: the attempt ----

function lastStarted(m: Mine, stage: string): { stageId: string; attempt: number } | null {
  const s = m.reports.filter((x) => x.body.stageId === stage && x.body.status === "started").at(-1);
  return s ? { stageId: stage, attempt: Number(s.body.attempt) } : null;
}

/** Every attempt of `stage` that ended, with how, in the order they ended. */
function endedAttempts(m: Mine, stage: string): { attempt: number; status: string; message: string; at: number; body?: Record<string, any> }[] {
  type Ended = { attempt: number; status: string; message: string; at: number; body?: Record<string, any> };
  const out: Ended[] = m.reports.filter((x) => x.body.stageId === stage && x.body.status !== "started")
    .map((x) => ({ attempt: Number(x.body.attempt), status: String(x.body.status), message: String(x.body.message ?? ""), at: x.at, body: x.body }));
  for (const s of m.stalls.filter((x) => x.stageId === stage)) out.push({ attempt: s.attempt, status: "failed", message: s.message, at: s.at });
  return out.sort((a, b) => a.at - b.at);
}

function lastEnded(world: object, stage: string) {
  const m = mine(world);
  const all = endedAttempts(m, stage);
  assert.ok(all.length > 0, `no ${stage} attempt ended${how(world)}`);
  return all.at(-1)!;
}

/** What the cell did, for a failure's message. */
function how(world: object): string {
  const m = mine(world);
  const r = cell(world);
  const state = m.done ? `the cell ended ${r.result ?? `with ${String(r.error)}`}` : "the cell was still running";
  const ends = m.reports.filter((x) => x.body.status !== "started").map((x) => `${x.body.stageId}-${x.body.attempt} ${x.body.status} at ${show(x.at)}`);
  return `; ${state} at ${show(p259(world).t)}${ends.length ? `; attempts ended: ${ends.join(", ")}` : ""}`;
}

const describe = (a: { attempt: number; status: string; message: string; at: number }) => `attempt ${a.attempt} ended ${a.status} at ${show(a.at)}: ${a.message}`;

// "The green attempt is recorded as passed" is PBI 1075's, which reads every green attempt of the claim.
Then("the red attempt is recorded as passed", function () {
  assertRecordedAs(this, "red", "passed");
});

/** PBI 545's "the address attempt is recorded as passed", and others', in this feature. */
export function assertRecordedAs(world: object, stage: string, status: string): void {
  const a = lastEnded(world, stage);
  assert.equal(a.status, status, `the ${stage} ${describe(a)}`);
}

Then(re(`the (red|green|address) attempt is not recorded as stopped`), function (stage: string) {
  const stopped = endedAttempts(mine(this), stage).filter((a) => a.status === "stopped");
  assert.deepEqual(stopped.map(describe), [], `a ${stage} attempt was recorded as stopped`);
});

Then(re(`the green attempt is not recorded as (passed|failed)`), function (status: string) {
  const m = mine(this);
  const last = lastStarted(m, "green");
  assert.ok(last, "no green attempt started");
  const end = endOf(m, "green", last.attempt);
  assert.notEqual(end?.status, status, `the green attempt ${last.attempt} was recorded as ${status}: ${end?.message ?? ""}`);
});

Then("the green attempt was never recorded as failed", function () {
  const failed = endedAttempts(mine(this), "green").filter((a) => a.status === "failed");
  assert.deepEqual(failed.map(describe), [], "a green attempt was recorded as failed");
});

Then("the green attempt has not ended", function () {
  const m = mine(this);
  const last = lastStarted(m, "green");
  assert.ok(last, `no green attempt started${how(this)}`);
  const end = endOf(m, "green", last.attempt);
  assert.equal(end, null, `the green attempt ${last.attempt} ended ${end?.status} at ${end ? show(end.at) : ""}: ${end?.message ?? ""}`);
});

Then("the green attempt's message doesn't give a stall as the reason", function () {
  const m = mine(this);
  const said = [...endedAttempts(m, "green").map((a) => a.message), ...m.reports.filter((x) => x.body.stageId === "green").map((x) => String(x.body.message ?? ""))]
    .filter((msg) => /stall/i.test(msg));
  assert.deepEqual(said, [], "the green attempt's message gives a stall as the reason");
});

/** PBI 550's "the green attempt doesn't end as failed", and others', in this feature. */
export function assertNotFailed(world: object, stage: string): void {
  const failed = endedAttempts(mine(world), stage).filter((a) => a.status === "failed");
  assert.deepEqual(failed.map(describe), [], `a ${stage} attempt ended failed`);
}

/** PBI 550's "the green attempt doesn't count against the stage's retries", in this feature. */
export function assertNotCharged(world: object, stage: string): void {
  const a = lastEnded(world, stage);
  assert.notEqual(a.status, "failed", `the ${stage} ${describe(a)}, which counts against the stage's retries`);
  assert.equal(a.body?.retryCarry, undefined, `the ${stage} attempt ${a.attempt} handed the next claim a retry: ${JSON.stringify(a.body?.retryCarry)}`);
}

Then(re(`the (green|pr-review) attempt ended before (\\d\\d:\\d\\d)`), function (stage: string, hhmm: string) {
  // The time PBI 259's fake cell API logged the attempt's last report other than `started`.
  const ends = p259(this).tries.filter((t) => {
    if (t.call !== "POST /stage" || t.status === null || t.status >= 400) return false;
    const b = JSON.parse(t.body || "{}");
    return b.stageId === stage && b.status !== "started";
  });
  const last = ends.at(-1);
  assert.ok(last, `no ${stage} attempt ended`);
  assert.ok(last.at < at(hhmm), `the ${stage} attempt ended at ${show(last.at)}`);
});

Then(re(`(red|green|address)'s agent was run once in all`), function (stage: string) {
  const n = mine(this).agentRuns.get(stage) ?? 0;
  assert.equal(n, 1, `${stage}'s agent was run ${n} times`);
});

// ---- Then: the item and the wait ----

/** The item's state as the claim left it so far: InProgress while no report ended the claim and no attempt stalled. */
export function itemState(world: object): string {
  const m = mine(world);
  const r = cell(world);
  if (m.stalls.length) return `Failed or Queued, by the stall check (${m.stalls.map((s) => s.message).join("; ")})`;
  const ended = r.calls.some((x) => x.route === "/transition" || x.route === "/release" || (x.route === "/stage" && x.body.status === "stopped"));
  if (!m.done && !ended) return "InProgress";
  if (r.error) return `unknown: the cell failed with ${String(r.error)}`;
  try {
    return endState(r);
  } catch {
    return "InProgress";
  }
}

Then("the cell was still waiting for the reset, with its attempt not ended, when the owner stopped the item", function () {
  const m = mine(this);
  assert.ok(m.atStop, "the owner never stopped the item");
  assert.equal(m.atStop.done, false, `the cell had already ended when the owner stopped the item${how(this)}`);
  assert.equal(m.atStop.attemptEnded, false, `the attempt had already ended when the owner stopped the item${how(this)}`);
});

Then("the cell's wait has ended", function () {
  const m = mine(this);
  assert.ok(m.done, `the cell is still waiting${how(this)}`);
});
