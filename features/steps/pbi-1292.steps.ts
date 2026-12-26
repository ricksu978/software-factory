// Step definitions for features/pbi-1292-green-after-stall-told-ci-failure.feature.
//
// The cell scenarios run the engine through PBI 18's harness, with PBI 128's fake repo host and scripted PR reviewer,
// PBI 292's fake CI by commit and by check, and PBI 315's two claims of one run. Steps PBI 315, 318 and 550 own ("the
// first claim's cell runs", "the next claim's cell runs from green", "in the next claim Green's fix for the CI failure
// makes no commit") hand this feature's scenarios to this file. On top of them:
//
// - Green's attempt "to fix the CI failure" is a Green attempt whose brief says CI failed on a commit, as PBI 292's
//   Thens read it: a line that says "CI failed" and holds a commit's first 7 characters. The judge's calls aside.
// - "In the first claim Green's attempt to fix the CI failure produces no output": the first claim's first such attempt
//   never answers. The stall check fails it and releases the item's lease, so the cell's next call to the cell API is
//   fenced off, which the agent's call ends with: the cell stops, sending nothing more, as a fenced cell does.
// - "The stall check fails Green's attempt to fix the CI failure" does what src/scheduler/stall.ts does to that attempt
//   in the control plane: it records it failed with the stall's message (stallMessage, at the 10-minute timeout), with a
//   carry of the tries the claim spent and, as its findings, that message and then the findings the attempt's `started`
//   report said its brief held (stallFindings), and the item goes back to Queued.
// - "In the next claim Green's fix for the CI failure makes no commit": every attempt of the next claim to fix the CI
//   failure leaves the checkout as it found it.
// - An earlier claim that "recorded CI failing on the commit <c>" is one this scenario doesn't run: its CI failure is in
//   the run's record, as the cell API hands it on. "The next claim starts on the commit <c>" makes the commits such
//   claims recorded on the item's branch on origin, one per commit in the order the steps named them, the last at <c>,
//   and the PR is open on that branch. CI on each fails with the checks the step named, should it be read.
// - "The next claim's cell runs from green" runs the engine again at green, in a fresh clone of the item's branch,
//   against the same repo host and CI. Its context carries what the cell API's `/context` would: the PR's number, the
//   run's highest attempt per stage, `failedCiHeads` (each `ciFailure` a report of the run carried, by the commit it
//   names, oldest first, the earlier claims' recorded ones first), and, after the stall, `retry`, green's carry from the
//   stalled attempt. The first claim's calls, with the stalled attempt's failed report, are the run's `earlierCalls`.
//
// What the Thens read:
// - The next claim's Green's first brief is the prompt of its first Green agent call. It "says Green's last attempt
//   stalled" when, without the text of Green's prompt file, it says "stall", "stalls" or "stalled" as a word.
// - The question is the last transition's question body, as PBI 292 reads it. It "reads" a text when it is that text,
//   with each commit label in the text standing for that commit's first 7 characters. It "says the check <k> named the
//   test <t>" when one of its lines names the check as a word and holds the test, and "says CI named no failing test
//   for the check <k>" when one of its lines names the check and says "no failing test".
// - "The question doesn't name the check" is PBI 234's, which reads the same question.
// - An attempt's message is the message of a /stage report that ends it, in any claim of the run, the stalled attempt's
//   failed report included.
//
// The @db scenario runs the real code from end to end, with PBI 739's steps: the real cell engine on the real cell API
// on PBI 4's test database, on the scenario's clock. Item 482's run is at green, with every earlier stage passed, PR 7
// open on the repo acme/widgets, and an open-pr attempt that failed with the CI failure the step names, on the commit
// the engine's checkout starts on. "Briefed with that CI failure, launched through the production green launch path":
// the engine runs a claim at green on the factory's answer that sends a CI failure back to Green (PBI 317), so Green's
// attempt is reported started with that `ciFailure`, and the cell API's `ciChecks` names those checks on the commit.
// "Item 482 is claimed again through the cell API": the scheduler ticks 5 seconds later, and the engine of the cell it
// starts runs at green from the context the real cell API's GET /context gives. Its agent never answers, so its first
// Green brief is the prompt of its first agent call.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CiFailure } from "../../src/cell/ci-failure.ts";
import { LeaseLost } from "../../src/cell/api-client.ts";
import { CI_BACK_TO_GREEN } from "../../src/core/questions.ts";
import { stallFindings, stallMessage, STALL_TIMEOUT_MS } from "../../src/scheduler/stall.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p17, freshDb, tick } from "./pbi-17.steps.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { addRule, ctx as ci292, install as installCi, namesWord, saysFailedOn, settled, shaOf, tddPrompt } from "./pbi-292.steps.ts";
import { own as claims315, runFirstClaim } from "./pbi-315.steps.ts";
import {
  attempt as attempt739, call as call739, cellFor, clockReaches, closeCells, ctx as ctx739, failed as failed739, launchEngine,
  openRun, running, setClock, stageAttempts, stallReason, type Cell,
} from "./pbi-739.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const LONG = { timeout: 180_000 };
const STALL = /\bstall(ed|s)?\b/i;
const FIXING = /CI failed on [0-9a-f]{7}/i;

type Calls = CellCtx["calls"];
type Check = { name: string; conclusion: "success" | "failure"; url: string; failingTests: string[] };
/** A CI failure an earlier claim recorded, by the label of the commit it failed on, which may not be made yet. */
type Recorded = { label: string; checks: Check[] };
type Ctx = {
  /** The first claim's first Green attempt to fix the CI failure never answers. */
  hangs: boolean;
  hung: boolean;
  /** The stalled attempt, as the stall check recorded it. */
  stalled: { attempt: number; message: string; tried: number; briefed: string[] } | null;
  /** Every next-claim attempt to fix the CI failure makes no commit. */
  fixNoCommit: boolean;
  /** The CI failures earlier claims this scenario doesn't run recorded, oldest first. */
  recorded: Recorded[];
  /** The commit the next claim starts on, once the recorded commits are made. */
  startsOn: string | null;
  ran: boolean;
};

type Db = { recorded: CiFailure | null; next: Cell | null };

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

function mine(world: object): Ctx {
  const w = world as { pbi1292?: Ctx };
  w.pbi1292 ??= { hangs: false, hung: false, stalled: null, fixNoCommit: false, recorded: [], startsOn: null, ran: false };
  return w.pbi1292;
}

function db(world: object): Db {
  const w = world as { pbi1292db?: Db };
  w.pbi1292db ??= { recorded: null, next: null };
  return w.pbi1292db;
}

const isDb = (world: object) => !!(world as { pbi1292db?: Db }).pbi1292db;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const isJudge = (a: { mode?: string; prompt?: unknown }) => a.mode === "judge" || String(a.prompt).startsWith("# Definition of Done");

/** Puts this feature's Green on the run, once, under PBI 315's and PBI 292's. */
function installGreen(world: object) {
  const o = mine(world);
  const run = cell(world);
  const w = world as { pbi128Later?: boolean; pbi128?: unknown };
  if (w.pbi128Later && !w.pbi128) pr128(world);
  ci292(world);
  installCi(world);
  if ((run as { pbi1292Agent?: boolean }).pbi1292Agent) return;
  (run as { pbi1292Agent?: boolean }).pbi1292Agent = true;
  const prev = run.agent;
  run.agent = async (a, base) => {
    const fixing = run.stage === "green" && !isJudge(a) && FIXING.test(String(a.prompt));
    if (fixing && o.hangs && !o.hung && !o.ran) {
      o.hung = true;
      throw new LeaseLost("the stall check failed the attempt and released the item's lease");
    }
    const before = git(a.cwd, "rev-parse", "HEAD");
    const r = prev ? await prev(a, base) : await base(a);
    if (fixing && o.ran && o.fixNoCommit) {
      git(a.cwd, "reset", "-q", "--hard", before);
      git(a.cwd, "clean", "-fdq");
    }
    return r;
  };
}

/** The steps PBI 315, 318 and 550 own hand this feature's scenarios here. */
export const pbi1292 = {
  active(world: object): boolean {
    return !!(world as { pbi1292?: Ctx }).pbi1292;
  },
  fixMakesNoCommit(world: object): void {
    mine(world).fixNoCommit = true;
  },
  async firstClaim(world: object): Promise<void> {
    installGreen(world);
    await runFirstClaim(world);
  },
  async nextClaim(world: object): Promise<void> {
    await runNextClaim(world);
  },
};

// ---- Givens: the first claim ----

const FIRST_HEAD = `in the first claim CI reports the check "([^"]+)" failed on the PR's first head "([^"]+)" at "([^"]+)", `;

Given(new RegExp(`^${FIRST_HEAD}(?:failing the tests (".+" and ".+")|naming no failing test)$`),
  function (check: string, label: string, url: string, tests: string | undefined) {
    mine(this);
    claims315(this);
    ci292(this).roles.set(label, { kind: "head" });
    addRule(this, { kind: "head" }, { name: check, conclusion: "failure", url, failingTests: tests ? quoted(tests) : [] });
  });

Given("in the first claim these checks report on the PR's first head {string}:", function (label: string, table: DataTable) {
  mine(this);
  claims315(this);
  ci292(this).roles.set(label, { kind: "head" });
  for (const r of rows(table)) addRule(this, { kind: "head" }, r);
});

Given("in the first claim Green's attempt to fix the CI failure produces no output", function () {
  mine(this).hangs = true;
  claims315(this);
});

function rows(table: DataTable): Check[] {
  return table.hashes().map((r) => {
    assert.ok(["passed", "failed"].includes(r.status), `not a check status: ${r.status}`);
    const tests = (r["failing tests"] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    return { name: r.check, conclusion: r.status === "failed" ? "failure" : "success", url: r.url, failingTests: tests };
  });
}

// ---- Givens: earlier claims this scenario doesn't run ----

const RECORDED = `recorded CI failing on the commit "([^"]+)" with the check "([^"]+)" at "([^"]+)", (?:failing the test "([^"]+)"|naming no failing test)`;

function record(world: object, label: string, checks: Check[]) {
  const o = mine(world);
  assert.ok(!o.recorded.some((r) => r.label === label), `a CI failure on "${label}" was recorded already`);
  o.recorded.push({ label, checks });
}

Given(new RegExp(`^an earlier claim of the run ${RECORDED}$`), function (label: string, check: string, url: string, test: string | undefined) {
  record(this, label, [{ name: check, conclusion: "failure", url, failingTests: test ? [test] : [] }]);
});

Given(new RegExp(`^the run's (first|second) claim ${RECORDED}$`), function (which: string, label: string, check: string, url: string, test: string | undefined) {
  assert.equal(mine(this).recorded.length, which === "first" ? 0 : 1, `the run's ${which} claim's CI failure is named out of order`);
  record(this, label, [{ name: check, conclusion: "failure", url, failingTests: test ? [test] : [] }]);
});

Given("an earlier claim of the run recorded these checks on the commit {string}:", function (label: string, table: DataTable) {
  record(this, label, rows(table));
});

Given("the next claim starts on the commit {string}", function (label: string) {
  const o = mine(this);
  const run = cell(this);
  const upTo = o.recorded.findIndex((r) => r.label === label);
  assert.ok(upTo >= 0, `no earlier claim recorded CI failing on "${label}"`);
  // The commits the earlier claims pushed, on the item's branch on origin, the last the one the next claim starts on.
  const tmp = mkdtempSync(join(run.root, "earlier-"));
  git(run.root, "clone", "-q", "-b", BRANCH, run.origin, tmp);
  git(tmp, "config", "user.email", "cell@example.com");
  git(tmp, "config", "user.name", "cell");
  const c = ci292(this);
  for (const [i, r] of o.recorded.slice(0, upTo + 1).entries()) {
    writeFileSync(join(tmp, "green.txt"), `earlier claim ${i + 1}\n`);
    git(tmp, "add", "-A");
    git(tmp, "commit", "-q", "-m", `green(@pbi-482): earlier claim ${i + 1}`);
    const sha = git(tmp, "rev-parse", "HEAD");
    c.roles.set(r.label, { kind: "sha", sha });
    for (const check of r.checks) addRule(this, { kind: "sha", sha }, check);
  }
  git(tmp, "push", "-q", "origin", BRANCH);
  o.startsOn = shaOf(this, label);
});

// ---- Whens ----

When("the stall check fails Green's attempt to fix the CI failure", function () {
  const o = mine(this);
  const first = claims315(this).first;
  assert.ok(first, "the first claim's cell never ran");
  assert.ok(o.hung, "no Green attempt to fix the CI failure was left without output in the first claim");
  const greens = first.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green");
  const started = greens.filter((x) => x.body.status === "started").at(-1);
  assert.ok(started, "the first claim started no Green attempt");
  const attempt = Number(started.body.attempt);
  assert.ok(!greens.some((x) => x.body.status !== "started" && Number(x.body.attempt) === attempt), `Green's attempt ${attempt} ended`);
  // As src/scheduler/stall.ts: green's tries in the claim, this attempt's included, carried with the stall's message.
  const tried = greens.filter((x) => x.body.status === "started").length;
  const message = stallMessage("stalled", STALL_TIMEOUT_MS, new Date("2026-12-18T10:00:00Z"));
  o.stalled = { attempt, message, tried, briefed: (started.body.briefedFindings as string[] | undefined) ?? [] };
  first.calls.push({ route: "/stage", body: { stageId: "green", attempt, status: "failed", message, failureReason: message } });
});

async function runNextClaim(world: object): Promise<void> {
  const o = mine(world);
  const c315 = claims315(world);
  const run = cell(world);
  installGreen(world);
  const first: Calls = c315.first?.calls ?? [];
  assert.ok(c315.first || o.startsOn, "neither the first claim's cell ran nor an earlier claim's commit was made");
  // The run's highest attempt per stage: the first claim's, or what earlier claims that recorded CI failures reached.
  const attempts: Record<string, number> = {};
  for (const x of first) {
    if (x.route === "/stage" && x.body.status === "started") attempts[x.body.stageId] = Math.max(attempts[x.body.stageId] ?? 0, Number(x.body.attempt ?? 0));
  }
  if (!c315.first) Object.assign(attempts, { red: 1, green: 2 * o.recorded.length, "self-review": o.recorded.length, "open-pr": o.recorded.length });
  // As `/context` marks them (#1292): an earlier claim's recorded failure is one its Green was sent to fix, and the
  // first claim's is Green's when a green report names it. No owner answered a question since any of them.
  const failedCiHeads: (CiFailure & { green?: boolean })[] = [];
  for (const r of o.recorded) {
    if (!ci292(world).roles.has(r.label) || ci292(world).roles.get(r.label)!.kind !== "sha") continue;
    failedCiHeads.push({ sha: shaOf(world, r.label), checks: r.checks.filter((k) => k.conclusion === "failure").map((k) => ({ name: k.name, url: k.url, failingTests: [...k.failingTests] })), green: true });
  }
  for (const x of first) {
    const f = x.route === "/stage" ? (x.body.ciFailure as CiFailure | undefined) : undefined;
    if (!f) continue;
    let g = failedCiHeads.find((h) => h.sha === f.sha);
    if (!g) failedCiHeads.push(g = { ...f });
    if (x.body.stageId === "green") g.green = true;
  }
  const pr = first.filter((x) => x.route === "/pr").at(-1);
  const prNumber = pr ? Number(pr.body.prNumber) : pr128(world).host.prs.find((p) => p.branch === BRANCH)?.number ?? run.prNumber;
  const retry = o.stalled ? { stageId: "green", tried: o.stalled.tried, findings: stallFindings(o.stalled.message, o.stalled.briefed) } : null;
  const dir = join(run.root, "work-next");
  git(run.root, "clone", "-q", "-b", BRANCH, run.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  Object.assign(run, {
    // `/context` gives every claim after sign-off the run's newest decision, here the sign-off's approve.
    dir, nextStage: "green", decision: { kind: "approve", text: "" }, prNumber,
    calls: [], agentCalls: [], stage: "", prBodies: [], result: null, error: null, earlierCalls: first,
    startHead: git(dir, "rev-parse", "HEAD"),
  });
  run.context = { ...run.context, stageAttempts: attempts, failedCiHeads, retry };
  o.ran = true;
  c315.claim = 2;
  c315.startedOn = null;
  await runTheCell(world);
  c315.next = { calls: run.calls, error: run.error, startedOn: c315.startedOn };
}

// ---- Thens: the next claim's first Green brief ----

function firstBrief(world: object): string {
  if (isDb(world)) {
    const next = db(world).next;
    assert.ok(next, "item 482 was never claimed again");
    const b = next.prompts[0];
    assert.ok(b !== undefined, "the next claim's cell never called Green's agent");
    assert.equal(next.stage, "green", `the next claim's cell ran ${next.stage}, not green`);
    return b;
  }
  const run = cell(world);
  assert.ok(mine(world).ran, "the next claim's cell never ran");
  settled(run);
  const b = run.agentCalls.filter((a) => a.stage === "green" && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done"))[0];
  assert.ok(b, "Green never ran in the next claim");
  return b.prompt;
}

function commitOf(world: object, label: string): string {
  if (isDb(world)) {
    const f = db(world).recorded;
    assert.ok(f, "no CI failure was recorded");
    return f.sha;
  }
  return shaOf(world, label);
}

const FIRST = "in the next claim Green's first brief";

Then(`${FIRST} says Green's last attempt stalled`, function () {
  const b = firstBrief(this).replace(tddPrompt(), "");
  assert.match(b, STALL, `Green's first brief doesn't say Green's last attempt stalled:\n${b}`);
});

Then(`${FIRST} says CI failed on {string}`, function (label: string) {
  const b = firstBrief(this);
  const sha = commitOf(this, label);
  assert.ok(saysFailedOn(b, sha), `Green's first brief doesn't say CI failed on ${short(sha)}:\n${b}`);
});

Then(`${FIRST} names the check {string} and {string}`, function (check: string, url: string) {
  const b = firstBrief(this);
  assert.ok(namesWord(b.replace(tddPrompt(), ""), check), `Green's first brief doesn't name the check "${check}":\n${b}`);
  assert.ok(b.includes(url), `Green's first brief doesn't name the URL ${url}:\n${b}`);
});

Then(new RegExp(`^${FIRST} names the tests (".+")$`), function (names: string) {
  const b = firstBrief(this);
  for (const n of quoted(names)) assert.ok(b.includes(n), `Green's first brief doesn't name the test "${n}":\n${b}`);
});

Then(`${FIRST} doesn't name the check {string}`, function (check: string) {
  const b = firstBrief(this).replace(tddPrompt(), "");
  assert.ok(!namesWord(b, check), `Green's first brief names the check "${check}":\n${b}`);
});

Then(`${FIRST} says CI named no failing test for the check {string}`, function (check: string) {
  const b = firstBrief(this);
  assert.ok(b.split("\n").some((l) => namesWord(l, check) && /no failing test/i.test(l)), `Green's first brief doesn't say CI named no failing test for "${check}":\n${b}`);
});

// ---- Thens: attempts and the question ----

Then("no attempt in the run has a message holding {string}", function (text: string) {
  const run = cell(this);
  const all = [...(run.earlierCalls ?? []), ...run.calls].filter((x) => x.route === "/stage" && x.body.status !== "started");
  const holding = all.filter((x) => String(x.body.message ?? "").includes(text) || String(x.body.failureReason ?? "").includes(text))
    .map((x) => ({ stageId: x.body.stageId, attempt: x.body.attempt, message: x.body.message, failureReason: x.body.failureReason }));
  assert.deepEqual(holding, [], `attempts in the run have a message holding "${text}"`);
  settled(run);
});

function theQuestion(world: object): string {
  const run = cell(world);
  settled(run);
  const t = run.calls.filter((x) => x.route === "/transition").at(-1);
  assert.ok(t, "the cell sent no transition");
  assert.ok(t.body.question, `the last transition, ${t.body.event}, asks no question`);
  return String(t.body.question.body ?? "");
}

Then("the question reads:", function (text: string) {
  const q = theQuestion(this);
  let want = text;
  for (const label of ci292(this).roles.keys()) {
    const sha = (() => { try { return shaOf(this, label); } catch { return null; } })();
    if (sha) want = want.replaceAll(label, short(sha));
  }
  assert.equal(q, want);
});

Then("the question says the check {string} named the test {string}", function (check: string, test: string) {
  const q = theQuestion(this);
  assert.ok(q.split("\n").some((l) => namesWord(l, check) && l.includes(test)), `the question doesn't say the check "${check}" named the test "${test}":\n${q}`);
});

Then("the question says CI named no failing test for the check {string}", function (check: string) {
  const q = theQuestion(this);
  assert.ok(q.split("\n").some((l) => namesWord(l, check) && /no failing test/i.test(l)), `the question doesn't say CI named no failing test for "${check}":\n${q}`);
});

// ---- PBI 292's single claim, for the @regression scenarios ----

BeforeStep({ tags: "@pbi-1292" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the cell runs") return;
  const w = this as { pbi128Later?: boolean; pbi128?: unknown; pbi18?: unknown };
  if (w.pbi128Later && !w.pbi128 && w.pbi18) pr128(this);
  installCi(this);
});

// ---- @db: the real stall check, the real cell API ----

const ITEM = "482";
const REPO_URL = "https://github.com/acme/widgets";

Before({ tags: "@pbi-1292 and @db", ...long }, async function () {
  db(this);
  p17(this).now = ctx739(this).clock;
  await freshDb(this, 2);
});

After({ tags: "@pbi-1292 and @db", ...long }, async function () {
  await closeCells(this);
});

Given(/^item 482's run recorded CI failing on the PR's head "([^"]+)" with the check "([^"]+)" at "([^"]+)", failing the tests (".+")$/, long,
  async function (_label: string, check: string, url: string, tests: string) {
    const d = db(this);
    await running(this, ITEM, cellFor(ITEM), "green");
    const pool = need().pool;
    const run = await openRun(this, ITEM);
    // The run's repo is the one the check's URL is on, and its PR is open there.
    const repo = (await pool.query<{ id: string }>("insert into repo (host_adapter, url) values ('github', $1) returning id", [REPO_URL])).rows[0].id;
    await pool.query("update run set repo_id = $2, pr_number = 7 where id = $1", [run.id, repo]);
    // The commit is the one the engine's checkout starts on, set once the launch makes the checkout.
    d.recorded = { sha: "pending", checks: [{ name: check, url, failingTests: quoted(tests) }] };
    const at = new Date(ctx739(this).clock.getTime() - 20 * 60_000);
    await pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message, model, effort, ci_failure)
       values ($1, 'open-pr', 1, 'failed', $2, $3, $4, 'claude-opus-5-5', 'medium', $5::jsonb)`,
      [run.id, at, new Date(at.getTime() + 5 * 60_000), `CI failed on the PR's head: the check "${check}" failed, ${url}.`, JSON.stringify(d.recorded)]);
  });

Given("item 482's green attempt 1, briefed with that CI failure, was launched through the production green launch path at {string}", long, async function (at: string) {
  const d = db(this);
  assert.ok(d.recorded, "no CI failure was recorded on item 482's run");
  setClock(this, new Date(at));
  const run = await openRun(this, ITEM);
  assert.equal(run.next_stage, "green", `item 482's run is at ${run.next_stage}, not green`);
  const attempts = await stageAttempts(run.id);
  assert.equal(attempts.green ?? 0, 0, "item 482's run has a green attempt already");
  const recorded = d.recorded;
  await launchEngine(this, ITEM, run.execution_name, { runId: run.id, generation: run.generation }, "green", attempts, 1, {
    context: { prNumber: 7, decision: { kind: "answer", text: CI_BACK_TO_GREEN }, failedCiHeads: [] },
    ciChecks: async (sha: string) => sha === recorded.sha ? recorded.checks.map((k) => ({ ...k, conclusion: "failure", failingTests: [...k.failingTests] })) : [],
    prepare: async (e) => {
      recorded.sha = e.startHead;
      e.decision = { kind: "answer", text: CI_BACK_TO_GREEN };
      await need().pool.query("update stage_run set ci_failure = $2::jsonb where run_id = $1 and stage_id = 'open-pr'", [run.id, JSON.stringify(recorded)]);
    },
  });
  const r = await need().pool.query<{ ci_failure: CiFailure | null }>("select ci_failure from stage_run where run_id = $1 and stage_id = 'green' and attempt = 1", [run.id]);
  assert.equal(r.rows[0]?.ci_failure?.sha, recorded.sha, `item 482's green attempt 1 wasn't reported started fixing the CI failure: ${JSON.stringify(r.rows[0])}`);
});

When("item 482 is claimed again through the cell API", long, async function () {
  const d = db(this);
  const c = ctx739(this);
  await clockReaches(this, new Date(c.clock.getTime() + 5_000).toISOString());
  const s = p17(this);
  await tick(s);
  assert.ok(s.ticked, "the scheduler never ticked");
  const env = s.started.find((x) => x.ITEM_ID === s.items[ITEM]);
  assert.ok(env, `the scheduler started no cell for item 482: ${JSON.stringify(s.started)}`);
  const run = { runId: env.RUN_ID, generation: Number(env.GENERATION) };
  const context = await call739(this, run, "GET", "context");
  assert.equal(context.status, 200, `the new cell's context: ${JSON.stringify(context)}`);
  const b = context.body;
  const stage = String(b.nextStage);
  const attempts = (b.stageAttempts ?? {}) as Record<string, number>;
  const keep = ["prNumber", "decision", "failedCiHeads", "retry", "resume", "answered", "ciWait", "gateRuns", "heldBodyFindings"];
  const extra = Object.fromEntries(keep.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
  const before = c.cells.get(ITEM);
  const recorded = d.recorded!;
  d.next = await launchEngine(this, ITEM, before?.exec ?? cellFor(ITEM), run, stage, attempts, (attempts[stage] ?? 0) + 1, {
    context: extra,
    ciChecks: async (sha: string) => sha === recorded.sha ? recorded.checks.map((k) => ({ ...k, conclusion: "failure", failingTests: [...k.failingTests] })) : [],
    prepare: (e) => { if (b.decision) e.decision = b.decision as CellCtx["decision"]; },
  });
});

Then("item 482's green attempt {int} is recorded as failed with a stall reason", long, async function (n: number) {
  const a = await attempt739(this, ITEM, "green", n);
  const what = `item 482's green attempt ${n}`;
  failed739(a, what);
  stallReason(a, what);
});
