// Step definitions for features/pbi-962-feature-change-push-checked-first-and-failure-ends-claim.feature.
//
// Four harnesses, by the scenario:
//
// - "A run for item 482 whose PR is in review": #1074's harness, on PBI 130's run, PBI 128's fake repo host and scripted
//   PR reviewer and PR addresser, with the fake prose lint and push log #1074's steps set up. #1074's own steps, the
//   Definition of Done lines, the commands' answers by label, the addresser's later commits and the Thens about its
//   runs, briefs and pushes, run as they do there. On top of them:
//   - The item's feature file "features/pbi-482-orders.feature" is locked at a lock commit just below the PR's head,
//     holding #152's text of it, with the step "Then the order is refused".
//   - "The run resumes from address with one finding": a trusted person's thread sent the item back to address, as PBI
//     130's step does. "From pr-review": the claim starts at pr-review, its PR addressed once, and the PR reviewer
//     raises one finding on its first review.
//   - "The PR addresser commits <c>, changing A to B in <path>": its first call fixes the finding with the commit <c>,
//     which also holds the edit to the locked file. "Its report for <c> asks to change <path> because <reason>": the
//     answer of the call that made <c> holds the line `FEATURE CHANGE: <path>: <reason>`, before its last line, the
//     address stage's completion result.
//   - "The request" is the cell's feature_change_requested transition. "The item's branch on GitHub holds <c>" when <c>
//     is in the history of the branch on the origin.
// - @db: PBI 634's harness, the cell over its real HTTP client and git against the control plane's own cell API on
//   PBI 4's shared test database, with #364's scripting of the stage's agent on #152's locked feature file. "A cell
//   claims item 482 and runs, N times in a row": each claim after the first takes the Queued item as the scheduler's
//   claim does, InProgress and leased to cell-482 for 10 minutes, and runs a fresh checkout of the run's branch.
//   "Every git push the cell runs is rejected because the run's branch moved on": before each claim's cell runs,
//   someone else's commit lands on the branch on the origin. "The item's history" is its event rows: a claim ends with
//   a transition from InProgress. "The Failed reason" is the question the retries_exhausted move carries.
// - @ac-6: #1320's harness, the cell over PBI 259's fake cell API on the scenario's clock, with #364's scripting on
//   #152's locked file. "The cell API turns down S's stopped report" answers the cell's `/stage` report of an S attempt
//   with status stopped as the step says, and that report never reaches the fake cell API. "The question" is the last
//   transition the fake cell API took that asks one. "The block" is a transition with the event blocked. "Before the
//   lease would have run out": the block came within 5 minutes, on the scenario's clock, of the lease's last renewal.
// - Otherwise (@ac-7 at green): #152's run at green, with #364's scripting. Line 2's command runs a prose lint the
//   branch holds, which passes.
//
// Given and When only set up and act. Every assertion is in a Then.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { withTx } from "../../src/store/db.ts";
import { transitionItem } from "../../src/store/items.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { pbi1074 } from "./pbi-1074.steps.ts";
import { ctx as pr128, newPass, raise } from "./pbi-128.steps.ts";
import { featureText, lockText } from "./pbi-152.steps.ts";
import { pbi364 } from "./pbi-364.steps.ts";
import { pbi634 } from "./pbi-634.steps.ts";
import { answerIn1320, begin1320, cellDone1320 } from "./pbi-1320.steps.ts";

const ORDERS = "features/pbi-482-orders.feature";
const BRANCH = "factory/pbi-482-r1";
const ADDRESSER = "factory-pr-addresser";
const EVENT = "feature_change_requested";
const CELL = "cell-482";
const PERSON = "owner";
const MIN = 60_000;
const LEASE_MS = 5 * MIN;
const FILLER = "The change is described. `run: true`";
const PASSING_LINT = "process.exit(0);\n";
const long = { timeout: 120_000 };
const claims = { timeout: 300_000 };
const re = (s: string) => new RegExp(`^${s}$`);

type Mode = "address" | "db" | "rate" | "green";
type AddresserRun = { n: number; start: number; end: number };
type Logged = { call: string; body: Record<string, any>; t: number; status: number };

type Mine = {
  mode: Mode;
  // ---- address ----
  finding?: string;
  edits: Map<number, { from: string; to: string; path: string }>;
  asks: Map<string, { path: string; reason: string }>;
  calls: number;
  runs: AddresserRun[];
  wrapped: boolean;
  // ---- db ----
  pushRejected: boolean;
  states: string[];
  noClaim?: string;
  // ---- rate ----
  logged: Logged[];
  // ---- green ----
  lines: Map<number, string>;
  // ---- what the shared steps hand over to ----
  pushes?: () => string[];
  question?: () => string;
  setLine?: (n: number, line: string) => void;
  runAtGreen?: () => Promise<void>;
};

function mine(world: object): Mine {
  const m = (world as { pbi962?: Mine }).pbi962;
  assert.ok(m, "this isn't a #962 scenario");
  return m;
}

function cell(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);

function onBranch(c: CellCtx, sha: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, `refs/heads/${BRANCH}`], { cwd: c.origin, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

Before({ tags: "@pbi-962" }, function ({ pickle }) {
  const tags = pickle.tags.map((t) => t.name);
  const texts = pickle.steps.map((s) => s.text);
  const mode: Mode = texts.includes("a run for item 482 whose PR is in review") ? "address"
    : tags.includes("@db") ? "db" : tags.includes("@ac-6") ? "rate" : "green";
  const m: Mine = { mode, edits: new Map(), asks: new Map(), calls: 0, runs: [], wrapped: false, pushRejected: false, states: [], logged: [], lines: new Map() };
  (this as { pbi962?: Mine }).pbi962 = m;
  if (mode === "address") {
    pbi1074.begin(this);
    pbi1074.mine(this).beforeHead = (dir) => lockBelowHead(this, dir);
    m.pushes = () => pbi1074.pushes(this).map((p) => p.sha);
  }
  if (mode === "db") m.runAtGreen = () => dbRunAtGreen(this);
  if (mode === "rate") {
    begin1320(this);
    m.question = () => rateQuestion(this);
  }
  if (mode === "green") m.setLine = (n, line) => setGreenLine(this, n, line);
});

// ---- address: #1074's harness with a locked feature file ----

/** Locks item 482's feature file in a commit of its own, just below the PR's head. */
function lockBelowHead(world: object, dir: string) {
  const c = cell(world);
  mkdirSync(join(dir, "features"), { recursive: true });
  writeFileSync(join(dir, ORDERS), featureText(ORDERS));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "specify(@pbi-482): scenarios");
  c.lockSha = git(dir, "rev-parse", "HEAD");
  c.lockedFiles = [ORDERS];
}

/** The PR addresser's calls: the first one's edit to the locked file, and the request in the answer of a call whose commit asks. */
function wrapAddresser(world: object) {
  const m = mine(world);
  if (m.wrapped) return;
  m.wrapped = true;
  const c = cell(world);
  const prev = c.agent;
  c.agent = async (a, base) => {
    if (a.agent !== ADDRESSER || a.resume) return prev ? prev(a, base) : base(a);
    const n = m.calls++;
    const run: AddresserRun = { n: n + 1, start: c.calls.length, end: -1 };
    m.runs.push(run);
    const edit = m.edits.get(n);
    if (edit) {
      const file = join(a.cwd, edit.path);
      const text = pbi364.propose(readFileSync(file, "utf8"), edit.path, edit.from, edit.to);
      writeFileSync(file, text);
      pbi364.proposed(world).set(edit.path, text);
    }
    const r = prev ? await prev(a, base) : await base(a);
    run.end = c.calls.length;
    const label = pbi1074.mine(world).labels[n];
    const ask = label ? m.asks.get(label) : undefined;
    if (ask) {
      const lines = String(r.text ?? "").split("\n");
      const last = lines.pop() ?? "";
      r.text = [...lines, "", `FEATURE CHANGE: ${ask.path}: ${ask.reason}`, last].join("\n");
    }
    return r;
  };
}

Given(re(`the run resumes from "(address|pr-review)" with one finding for the PR addresser to fix`), function (stage: string) {
  const m = mine(this);
  const run = cell(this);
  const c = pr128(this);
  if (stage === "address") {
    const body = "Why not use the tax table?";
    const threadId = `PT-${c.personThreads.length + 1}`;
    const key = `acme/app#${run.prNumber}`;
    const list = c.host.reviewComments.get(key) ?? [];
    list.push({ threadId, path: "src/totals.ts", line: 12, author: PERSON, body, submittedAt: new Date(Date.now() - 3_600_000).toISOString() });
    c.host.reviewComments.set(key, list);
    c.personThreads.push({ threadId, body });
    c.last = null;
    const trustedComments = [...((run.context?.trustedComments as unknown[]) ?? []), { threadId, path: "src/totals.ts", line: 12, author: PERSON, body }];
    run.context = { ...run.context, trustedComments };
    m.finding = body;
  } else {
    run.nextStage = stage;
    run.context = { ...run.context, stageAttempts: { ...((run.context?.stageAttempts as Record<string, number>) ?? {}), address: 1 } };
    const body = "Rename this variable.";
    raise(c, 1, { path: "src/totals.ts", line: 12, body });
    m.finding = body;
  }
});

Given("the PR addresser commits {string}, changing {string} to {string} in {string}", function (name: string, from: string, to: string, path: string) {
  const m = mine(this);
  assert.ok(m.finding, "no finding was set up for the PR addresser to fix");
  newPass(pr128(this)).actions.set(m.finding, { kind: "fix" });
  pbi1074.placeholder(this, name, 0);
  pbi1074.mine(this).labels[0] = name;
  m.edits.set(0, { from, to, path });
  wrapAddresser(this);
});

Given("the PR addresser's report for {string} asks to change {string} because {string}", function (name: string, path: string, reason: string) {
  mine(this).asks.set(name, { path, reason });
  wrapAddresser(this);
});

Given("the PR addresser's report for {string} asks to change no feature file", function (name: string) {
  mine(this).asks.delete(name);
  wrapAddresser(this);
});

function ranClean(world: object): CellCtx {
  const c = cell(world);
  assert.ok(pbi1074.ranAlone(world), "the claim's cell never ran");
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  return c;
}

const transitions = (c: CellCtx) => c.calls.map((x, i) => ({ ...x, i })).filter((x) => x.route === "/transition");

function request(c: CellCtx): Record<string, any> {
  const t = transitions(c).find((x) => x.body.event === EVENT);
  assert.ok(t, `the cell sent no feature change request; its transitions: ${transitions(c).map((x) => x.body.event).join(", ") || "none"}`);
  return t.body;
}

function requestFile(c: CellCtx, path: string): { before: string; after: string } {
  const files = (request(c).featureChange ?? []) as { path: string; before: string; after: string }[];
  const f = files.find((x) => x.path === path);
  assert.ok(f, `the request doesn't name ${path}; it names ${files.map((x) => x.path).join(", ") || "nothing"}`);
  return f;
}

function secondRun(world: object): AddresserRun {
  const runs = mine(world).runs;
  const r = runs[1];
  assert.ok(r && r.end >= 0, `the PR addresser ran ${runs.length} times, so it had no second run that ended`);
  return r;
}

Then("item {int} moved to FeatureChangeRequest only after the PR addresser's second run ended", function (_item: number) {
  const c = ranClean(this);
  const t = transitions(c).find((x) => x.body.event === EVENT);
  assert.ok(t, `the cell sent no feature change request; its transitions: ${transitions(c).map((x) => x.body.event).join(", ") || "none"}`);
  const second = secondRun(this);
  assert.ok(t.i >= second.end, "the item moved to FeatureChangeRequest before the PR addresser's second run ended");
});

Then("no address attempt ended before the PR addresser's second run", function () {
  const c = ranClean(this);
  const second = secondRun(this);
  const ended = c.calls.slice(0, second.start).filter((x) => x.route === "/stage" && x.body.stageId === "address" && x.body.status !== "started");
  assert.deepEqual(ended.map((x) => `attempt ${x.body.attempt} ${x.body.status}`), [], "an address attempt ended before the PR addresser's second run");
});

Then("the item's branch on GitHub holds {string}", function (name: string) {
  const c = ranClean(this);
  const sha = pbi1074.shaOf(this, name);
  assert.ok(onBranch(c, sha), `the item's branch on GitHub doesn't hold ${name} (${short(sha)}): it took ${pbi1074.describePushes(this)}`);
});

Then("the item's branch on GitHub still has {string} as its head", function (name: string) {
  const c = ranClean(this);
  const sha = pbi1074.shaOf(this, name);
  const head = git(c.root, "--git-dir", c.origin, "rev-parse", `refs/heads/${BRANCH}`);
  assert.equal(head, sha, `the item's branch on GitHub has ${short(head)} as its head, not ${name} (${short(sha)}): it took ${pbi1074.describePushes(this)}`);
});

Then("the request's proposed version of {string} holds {string}", function (path: string, text: string) {
  const f = requestFile(ranClean(this), path);
  assert.ok(f.after.includes(text), `the request's proposed version of ${path} doesn't hold "${text}":\n${f.after}`);
});

Then("the request's version of {string} at the lock commit holds {string}", function (path: string, text: string) {
  const c = ranClean(this);
  const f = requestFile(c, path);
  assert.equal(f.before, lockText(c, path), `the request's version of ${path} isn't its text at the lock commit`);
  assert.ok(f.before.includes(text), `the request's version of ${path} at the lock commit doesn't hold "${text}":\n${f.before}`);
});

Then("the PR addresser ran no fourth time in address's first attempt", function () {
  ranClean(this);
  const got = pbi1074.mine(this).addresser.filter((a) => a.stage === "address" && a.attempt === 1).length;
  assert.ok(got <= 3, `the PR addresser ran ${got} times in address's first attempt`);
});

// ---- the item and its request, on any harness ----

Then("item {int} never moved to FeatureChangeRequest", long, async function (_item: number) {
  const m = mine(this);
  if (m.mode === "db") {
    const events = await pbi634.history(this);
    const moved = events.filter((e) => e.kind === "transition" && (e.payload?.to === "FeatureChangeRequest" || e.payload?.event === EVENT));
    assert.deepEqual(moved.map((e) => e.payload), [], "item 482 moved to FeatureChangeRequest");
    return;
  }
  const c = m.mode === "address" ? ranClean(this) : cell(this);
  const moved = transitions(c).filter((x) => x.body.event === EVENT);
  assert.deepEqual(moved.map((x) => x.body.event), [], "item 482 moved to FeatureChangeRequest");
});

Then("item {int} has no feature change request", long, async function (_item: number) {
  const m = mine(this);
  if (m.mode === "db") {
    const events = await pbi634.history(this);
    const asked = events.filter((e) => e.payload?.featureChange !== undefined);
    assert.deepEqual(asked.map((e) => e.payload), [], "item 482 holds a feature change request");
    return;
  }
  const c = m.mode === "address" ? ranClean(this) : cell(this);
  const asked = transitions(c).filter((x) => x.body.featureChange !== undefined);
  assert.deepEqual(asked.map((x) => x.body), [], "item 482 holds a feature change request");
});

// ---- @db: PBI 634's harness ----

async function dbRunAtGreen(world: object): Promise<void> {
  setUp(world, "green", true);
  await pbi634.claimedItem(world, "green", 10);
  await pbi634.connect(world, 1);
}

async function greenAttempts(world: object): Promise<number> {
  const r = await pbi634.pool().query<{ n: number | null }>("select max(attempt) as n from stage_run where run_id = $1 and stage_id = 'green'", [pbi634.ctx(world).runId]);
  return Number(r.rows[0]?.n ?? 0);
}

Given("a run for item {int} at green, whose last {int} claims each ended through attempt_failed on a failed feature-change push at green", long, async function (_item: number, n: number) {
  setUp(this, "green", true);
  await pbi634.claimedItem(this, "green", 10);
  const c = pbi634.ctx(this);
  const p = pbi634.pool();
  for (let i = 1; i <= n; i++) {
    const at = c.t - (n - i + 1) * 20 * MIN;
    const message = "The push was rejected: the run's branch on GitHub moved on, so the factory pushed nothing. The stage asks to change features/pbi-482-orders.feature.";
    await p.query("insert into stage_run (run_id, stage_id, attempt, status, model, effort, started_at, ended_at, message) values ($1, 'green', $2, 'failed', 'claude-opus-5-5', 'medium', $3, $4, $5)",
      [c.runId, i, new Date(at), new Date(at + 5 * MIN), message]);
    await p.query("insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'agent', $2, $3, 'transition', $4)",
      [new Date(at + 5 * MIN), c.runId, c.itemId, { from: "InProgress", to: "Queued", event: "attempt_failed", stageId: "green", attempt: i, status: "failed", message }]);
  }
  // Each claim that ended moved the lease generation on.
  await p.query("update item set lease_generation = $2 where id = $1", [c.itemId, n + 1]);
});

Given("the run is claimed by a cell whose lease runs for another {int} minutes", long, async function (minutes: number) {
  const c = pbi634.ctx(this);
  const r = await pbi634.pool().query<{ g: number }>("update item set lease_owner = $2, lease_expires = $3 where id = $1 returning lease_generation as g",
    [c.itemId, CELL, new Date(c.t + minutes * MIN)]);
  const run = cell(this);
  run.context = { ...run.context, stageAttempts: { green: await greenAttempts(this) } };
  await pbi634.connect(this, Number(r.rows[0].g));
});

Given("on every claim the green agent changes {string} to {string} in {string}", function (from: string, to: string, path: string) {
  pbi364.changes(this, "green", from, to, path, "every");
});

Given("on every claim the green agent's report asks to change {string} because {string}", function (path: string, reason: string) {
  pbi364.asks(this, "green", path, reason, "every");
});

Given("every git push the cell runs is rejected because the run's branch moved on", function () {
  mine(this).pushRejected = true;
});

/** The scheduler's claim of the Queued item, for cell-482, and a fresh checkout of the run's branch for its cell. */
async function claimAgain(world: object, i: number): Promise<boolean> {
  const m = mine(world);
  const c = pbi634.ctx(world);
  const s = await pbi634.stateOf(world);
  if (s.state !== "Queued") {
    m.noClaim = `claim ${i} didn't run: the claim before it left item 482 ${s.state}`;
    return false;
  }
  const p = pbi634.pool();
  await withTx(p, (cl) => transitionItem(cl, c.itemId!, "claimed", { actor: "system", actorId: "scheduler" }));
  const g = await p.query<{ g: number }>("update item set lease_owner = $2, lease_expires = $3 where id = $1 returning lease_generation as g",
    [c.itemId, CELL, new Date(c.t + 10 * MIN)]);
  const run = cell(world);
  const dir = join(run.root, `work-claim-${i}`);
  git(run.root, "clone", "-q", "-b", BRANCH, run.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  Object.assign(run, {
    dir, nextStage: "green", calls: [], agentCalls: [], stage: "", prBodies: [], result: null, error: null,
    earlierCalls: [...(run.earlierCalls ?? []), ...run.calls], startHead: git(dir, "rev-parse", "HEAD"),
  });
  run.context = { ...run.context, stageAttempts: { green: await greenAttempts(world) } };
  await pbi634.connect(world, Number(g.rows[0].g));
  return true;
}

When("a cell claims item {int} and runs, {int} times in a row", claims, async function (_item: number, times: number) {
  const m = mine(this);
  for (let i = 1; i <= times; i++) {
    if (i > 1 && !(await claimAgain(this, i))) break;
    if (m.pushRejected) pbi634.branchMovesOn(this);
    await runTheCell(this);
    m.states.push((await pbi634.stateOf(this)).state);
  }
});

const ORDINAL: Record<string, number> = { first: 1, second: 2, third: 3 };

Then(re(`after the (first|second|third) claim item \\d+ is in state "(\\w+)"`), function (which: string, state: string) {
  const m = mine(this);
  const got = m.states[ORDINAL[which] - 1];
  assert.ok(got !== undefined, m.noClaim ?? `the ${which} claim never ran`);
  assert.equal(got, state, `after the ${which} claim item 482 is ${got}; the cell ended ${cell(this).result ?? `with ${String(cell(this).error)}`}`);
});

Then("item {int}'s history holds {int} attempt_failed entries for green and then {int} retries_exhausted entry for green", long, async function (_item: number, failed: number, exhausted: number) {
  const ends = pbi634.claimEnds(await pbi634.history(this));
  const want = [...Array(failed).fill("attempt_failed green"), ...Array(exhausted).fill("retries_exhausted green")];
  assert.deepEqual(ends.map((e) => `${e.payload.event} ${e.payload.stageId}`), want, `item 482's claims ended: ${pbi634.show(ends)}`);
});

Then(re(`item \\d+'s history says its claim ended through attempt_failed for ([\\w-]+)'s attempt(?: (\\d+))?`), long, async function (stage: string, n?: string | null) {
  const events = await pbi634.history(this);
  const last = pbi634.claimEnds(events).at(-1);
  assert.ok(last, `item 482's history holds no entry ending its claim: ${pbi634.show(events)}`);
  const a = await pbi634.attemptOf(this, stage, n ? Number(n) : undefined);
  assert.deepEqual({ event: last.payload.event, stageId: last.payload.stageId, attempt: last.payload.attempt },
    { event: "attempt_failed", stageId: stage, attempt: a.attempt }, `item 482's claim didn't end through attempt_failed for ${stage}'s attempt ${a.attempt}: ${pbi634.show([last])}`);
});

Then("item {int}'s run resumes from {string}", long, async function (_item: number, stage: string) {
  const r = await pbi634.pool().query<{ next_stage: string }>("select next_stage from run where id = $1", [pbi634.ctx(this).runId]);
  assert.equal(r.rows[0]?.next_stage, stage);
});

async function failedMove(world: object): Promise<Record<string, any>> {
  const events = await pbi634.history(world);
  const last = pbi634.claimEnds(events).at(-1);
  assert.ok(last, `item 482's history holds no entry ending its claim: ${pbi634.show(events)}`);
  assert.equal(last.payload.event, "retries_exhausted", `item 482's claim last ended through ${String(last.payload.event)}: ${pbi634.show([last])}`);
  return last.payload;
}

Then("item {int}'s history says it moved to Failed through retries_exhausted for green", long, async function (_item: number) {
  const p = await failedMove(this);
  assert.equal(p.to, "Failed");
  assert.equal(p.stageId, "green");
});

Then("item {int}'s Failed reason says green's push failed on {int} claims in a row", long, async function (_item: number, n: number) {
  const why = String((await failedMove(this)).question ?? "");
  assert.match(why, new RegExp(`\\bgreen\\b[^.]*\\bpush failed on ${n} claims in a row`), `item 482's Failed reason: ${why}`);
});

Then("item {int}'s Failed reason carries the message saying the push was rejected", long, async function (_item: number) {
  const why = String((await failedMove(this)).question ?? "");
  assert.match(why, pbi634.REJECTED, `item 482's Failed reason doesn't say the push was rejected: ${why}`);
});

// ---- @ac-6: #1320's harness ----

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

Given(re(`the cell API turns down (\\w+)'s stopped report with (\\d+) and the reason "(.*)"`), function (stage: string, status: string, reason: string) {
  const m = mine(this);
  answerIn1320(this, (call, body, t) => {
    const down = call === "POST /stage" && body.stageId === stage && body.status === "stopped";
    m.logged.push({ call, body, t, status: down ? Number(status) : 200 });
    return down ? json(Number(status), { error: reason }) : null;
  });
});

function rateQuestion(world: object): string {
  const t = cell(world).calls.filter((x) => x.route === "/transition" && x.body.question).at(-1);
  assert.ok(t, `the cell asked no question the cell API took: its transitions were ${JSON.stringify(transitions(cell(world)).map((x) => x.body.event))}`);
  return String(t.body.question.body ?? "");
}

Then(re(`the question names (\\w+)'s stopped report`), function (stage: string) {
  const q = rateQuestion(this);
  assert.match(q, new RegExp(`\\b${stage} attempt \\d+'s stopped report`), `the question doesn't name ${stage}'s stopped report: ${q}`);
});

Then(re(`(red|green|address)'s attempt is reported failed`), function (stage: string) {
  const c = cell(this);
  const failed = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status === "failed");
  assert.ok(failed.length > 0, `the cell API took no failed report of a ${stage} attempt: it took ${JSON.stringify(c.calls.filter((x) => x.route === "/stage").map((x) => `${x.body.stageId} ${x.body.attempt} ${x.body.status}`))}`);
});

function blockIndex(c: CellCtx): number {
  const i = c.calls.findIndex((x) => x.route === "/transition" && x.body.event === "blocked");
  assert.ok(i >= 0, `the cell sent no block the cell API took; it ended ${c.result ?? `with ${String(c.error)}`}`);
  return i;
}

Then("the cell's run ended with the block, before item {int}'s lease would have run out", function (_item: number) {
  const c = cell(this);
  assert.ok(cellDone1320(this), "the cell hasn't finished");
  const i = blockIndex(c);
  const later = c.calls.slice(i + 1).filter((x) => x.route === "/stage" || x.route === "/transition");
  assert.deepEqual(later.map((x) => `${x.route} ${x.body.stageId ?? x.body.event ?? ""} ${x.body.status ?? ""}`), [], "the cell went on reporting after the block");
  const sent = mine(this).logged.filter((x) => x.call === "POST /transition" && x.body.event === "blocked").at(-1);
  assert.ok(sent, "the cell's block never reached the cell API");
  const renewed = c.calls.slice(0, i).filter((x) => x.route === "/lease" && typeof x.at === "number").at(-1);
  assert.ok(renewed, "the cell never renewed item 482's lease before the block");
  assert.ok(sent.t - Number(renewed.at) <= LEASE_MS, `the block came ${(sent.t - Number(renewed.at)) / MIN} minutes after the lease's last renewal, past its expiry`);
});

Then("the cell sent the block {int} time(s)", function (n: number) {
  const sent = mine(this).logged.filter((x) => x.call === "POST /transition" && x.body.event === "blocked");
  assert.equal(sent.length, n, `the cell sent the block ${sent.length} times`);
});

Then("the cell renewed item {int}'s lease no more after the block", function (_item: number) {
  const c = cell(this);
  const i = blockIndex(c);
  const renewals = c.calls.slice(i + 1).filter((x) => x.route === "/lease");
  assert.equal(renewals.length, 0, `the cell renewed item 482's lease ${renewals.length} times after the block`);
});

Then("the run's branch on the git remote doesn't hold the green agent's commit", function () {
  const c = cell(this);
  assert.ok(c.lockSha, "the run has no lock commit");
  const proposed = pbi364.proposed(this).get(ORDERS);
  assert.ok(proposed, "the green agent proposed no version of the feature file");
  // The green agent's commit holds its version of the locked file, which the factory then restored.
  const shas = git(c.dir, "rev-list", `${c.lockSha}..HEAD`).split("\n").filter(Boolean);
  const own = shas.filter((sha) => {
    try {
      return execFileSync("git", ["show", `${sha}:${ORDERS}`], { cwd: c.dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) === proposed;
    } catch {
      return false;
    }
  });
  assert.ok(own.length > 0, "no commit in the cell's checkout holds the green agent's work");
  for (const sha of own) assert.ok(!onBranch(c, sha), `the run's branch on the git remote holds the green agent's commit ${short(sha)}`);
});

// ---- @ac-7 at green: #152's run ----

function setGreenLine(world: object, n: number, line: string) {
  const m = mine(world);
  const c = cell(world);
  m.lines.set(n, line);
  const max = Math.max(...m.lines.keys());
  c.dod = Array.from({ length: max }, (_, i) => `- [ ] ${m.lines.get(i + 1) ?? FILLER}`).join("\n") + "\n";
}

Given("line {int}'s command passes on every commit", function (n: number) {
  const m = mine(this);
  const c = cell(this);
  const line = m.lines.get(n);
  assert.ok(line?.includes("node scripts/prose-lint.mjs"), `line ${n} doesn't run the prose lint`);
  // The prose lint the line runs, on the run's branch, passing at every commit.
  mkdirSync(join(c.dir, "scripts"), { recursive: true });
  writeFileSync(join(c.dir, "scripts", "prose-lint.mjs"), PASSING_LINT);
  git(c.dir, "add", "-A");
  git(c.dir, "commit", "-q", "-m", "the prose lint");
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
});
