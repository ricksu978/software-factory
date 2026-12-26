// Step definitions for features/pbi-784-first-green-try-on-running-ci-recorded.feature.
//
// The cell scenarios run PBI 550's harness (pbi-550.steps.ts), whose hooks run for @pbi-784 too: PBI 18's engine from
// the Background's run, the fake npm, the fake clock and CI on the commits Green makes, by label. PBI 515's and PBI
// 550's Thens read the same run. The @db scenarios run PBI 515's scheduler harness (pbi-515-db.steps.ts), whose hooks
// also run for @pbi-784 @db: PBI 89's control plane, a fake board, a fake repo host and the real scheduler on the
// scenario's clock. On top of them:
//
// - "PR review sent the run back to Green with the finding F" is a claim at green whose context hands Green F, as the
//   cell API hands a claim the findings of a pass back to green: `retry: { stageId: "green", tried, findings: [F] }`.
// - "Green has spent no tries in this run": that carry names 0 tries, and no green attempt has run, so the claim's
//   Green attempt is its first try.
// - "Green's fix is at commit L": the commit Green's first attempt makes is labelled L, as PBI 550's steps label them.
// - The fake cell API of the cell scenarios reads a `/stage` report's `retryCarry` as the real one does, with the
//   control plane's retryCarryOf, and answers a carry it turns down as the cell's HTTP client gets a 400: an error.
// - "The cell runs against the real cell API": the same claim, with the control plane running, the item in it
//   InProgress at green in this cell. Every green `/stage` report, and every call the cell's HTTP client makes but
//   the lease renewal and the reads of CI and uploads, which stay the harness's, goes through the cell's own HTTP client
//   (src/cell/api-client.ts) to the real cell API as the item's run. Reports of the stages before green stay the
//   harness's, as the item's run in the control plane begins at green's turn.
// - "The cell API turns down the cell's <stopped|failed> green report with 400": the real cell API's answer to that
//   report is replaced, on the way back to the cell's HTTP client, by a 400 naming why, and the report changes nothing.
// - "The cell ends its claim at T while CI on L is still running" runs a claim at green on the Background's run, Green's
//   commit labelled L with the check "ci" still running on it, on the fake clock from T, as item "A"'s cell. "Green's
//   attempt fails at T" is the same claim with the check "ci" failed on Green's commit.
// - "The cell didn't crash": the engine came back with an outcome instead of throwing.
// - "A cell claims item X": CI on the commit X's Green waits on finishes passed, the scheduler ticks once, and the cell
//   it starts asks the cell API for its context as X's run at X's lease generation.
import { BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { httpCellApi } from "../../src/cell/api-client.ts";
import { retryCarryOf, runToken } from "../../src/control/cell-api.ts";
import { call } from "./pbi-140.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { runTheCell } from "./pbi-18.steps.ts";
import { ctx as p265, itemOf, newItem } from "./pbi-265.steps.ts";
import { lease, run, stages } from "./pbi-320.steps.ts";
import { BEFORE, ciRunning, ctx as p515, host, now, repo } from "./pbi-515-db.steps.ts";
import { m389, mine as p550, prepare, setCi } from "./pbi-550.steps.ts";
import { CELL_SECRET, ctx as p89, startControlPlane } from "./pbi-89.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;
const MIN = 60_000;
const CARRY = "retryCarry must be { tried, findings }";

type Mine = {
  /** What the factory's read of a retry carry gave back, or the error it threw. */
  read: { ok: true; value: { tried: number; findings: string[] } } | { ok: false; error: unknown } | null;
  /** The real cell API's answers to the green reports the cell sent it, in order. */
  answers: { status: number; body: Record<string, any>; report: Record<string, any> }[];
  /** The green report the cell API turns down with 400. */
  turnDown: "stopped" | "failed" | null;
  /** The item the scenario's cell works on, by the feature's name for it, and its run. */
  item: string | null;
  runId: string | null;
  /** The context the cell the scheduler started got. */
  claimed: { status: number; body: Record<string, any> } | null;
};

function mine(world: object): Mine {
  const w = world as { pbi784?: Mine };
  w.pbi784 ??= { read: null, answers: [], turnDown: null, item: null, runId: null, claimed: null };
  return w.pbi784;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

/** PBI 16's "the cell API answers" reads this feature's answers too. */
function answered(world: object, status: number): void {
  const w = world as { pbi16?: { seen: unknown[]; items: Map<string, string>; statuses: number[]; at: Date; server?: unknown } };
  w.pbi16 ??= { seen: [], items: new Map(), statuses: [], at: new Date() };
  w.pbi16.server ??= p89(world).server;
  w.pbi16.statuses.push(status);
}

/** Reads `{ tried: -1, findings: [] }` as the feature writes it: JSON with bare keys. */
function carryText(text: string): unknown {
  return JSON.parse(text.replace(/\\"/g, '"').replace(/([{,]\s*)([a-zA-Z]+)\s*:/g, '$1"$2":'));
}

// ---- the retry carry ----

When(re(`the factory reads the retry carry "(.*)"`), function (text: string) {
  const v = carryText(text);
  try {
    mine(this).read = { ok: true, value: retryCarryOf(v) };
  } catch (error) {
    mine(this).read = { ok: false, error };
  }
});

Then("it reads {int} tries and the finding {string}", function (tried: number, finding: string) {
  const r = mine(this).read;
  assert.ok(r, "the factory read no retry carry");
  assert.ok(r.ok, `the factory turned the carry down: ${r.ok ? "" : String((r.error as Error)?.message ?? r.error)}`);
  assert.deepEqual(r.value, { tried, findings: [finding] });
});

Then("it is refused with {string}", function (message: string) {
  const r = mine(this).read;
  assert.ok(r, "the factory read no retry carry");
  assert.ok(!r.ok, `the factory read the carry as ${r.ok ? JSON.stringify(r.value) : ""}`);
  assert.equal((r.error as Error).message, message);
});

// ---- the cell's claim: Givens ----

Given("PR review sent the run back to Green with the finding {string}", function (finding: string) {
  const c = cell(this);
  c.nextStage = "green";
  c.context = { ...c.context, retry: { stageId: "green", tried: 0, findings: [finding] } };
});

Given("Green has spent no tries in this run", function () {
  const c = cell(this);
  const retry = c.context?.retry as { stageId: string; tried: number; findings: string[] } | undefined;
  assert.ok(retry, "no step sent the run back to Green");
  c.context = { ...c.context, retry: { ...retry, tried: 0 }, stageAttempts: {} };
  assert.equal(p550(this).greenCalls, 0, "Green has already run in this scenario");
});

Given("Green's fix is at commit {string}", function (label: string) {
  m389(this).greenLabel = label;
});

// The fake cell API reads a report's carry as the real one does (see the header).
function checkCarries(world: object): void {
  const c = cell(world);
  const stage = c.apiExtra?.stage as ((b: Record<string, any>) => Promise<void>) | undefined;
  assert.ok(stage, "PBI 550's harness isn't on the run");
  c.apiExtra = {
    ...c.apiExtra,
    async stage(b: Record<string, any>) {
      await stage(b);
      if (b.retryCarry !== undefined && (b.status === "failed" || (b.status === "stopped" && b.ciPending))) {
        try {
          retryCarryOf(b.retryCarry);
        } catch (e) {
          throw new Error(`POST /stage: 400 ${JSON.stringify({ error: e instanceof Error ? e.message : String(e) })}`);
        }
      }
    },
  };
}

// PBI 18's "the cell runs" runs the claim. PBI 550's BeforeStep, registered first, readies its harness, and this one
// then puts the carry check on its fake cell API.
BeforeStep({ tags: "@pbi-784 and not @db" }, function ({ pickleStep }) {
  if (pickleStep.text === "the cell runs" && (this as { pbi18?: unknown }).pbi18) checkCarries(this);
});

// ---- the cell's claim against the real cell API ----

/** The item the cell works on, InProgress at `stage` in this cell, and leased. */
export async function inCell(world: object, name: string, stage: string, until?: Date): Promise<string> {
  if (!p89(world).origin) await startControlPlane(world);
  await repo(world);
  const id = p265(world).items.get(name)?.id ?? await newItem(world, name, "InProgress");
  const m = mine(world);
  m.item = name;
  let runId = p515(world).runs.get(name);
  if (!runId) {
    runId = await run(id, stage);
    p515(world).runs.set(name, runId);
    await stages(runId, BEFORE[stage] ?? [], stage);
    await lease(id);
    await pool().query("update run set execution_name = $2 where id = $1", [runId, `cell-${name}`]);
  }
  if (until) await pool().query("update item set lease_expires = $2 where id = $1", [id, until]);
  m.runId = runId;
  return runId;
}

/** Puts the cell's own HTTP client, against the real cell API as `name`'s run, under the harness's fake cell API. */
async function againstRealApi(world: object, name: string): Promise<void> {
  const m = mine(world);
  const c = cell(world);
  const runId = p515(world).runs.get(name);
  assert.ok(runId, `item "${name}" has no run`);
  const id = itemOf(world, name).id;
  const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [id])).rows[0].g;
  const origin = p89(world).origin;
  assert.ok(origin, "the control plane isn't running");
  const fetcher: typeof fetch = async (input, init) => {
    if (!String(input).endsWith("/stage")) return fetch(input, init);
    const report = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
    if (m.turnDown !== null && report.stageId === "green" && report.status === m.turnDown) {
      // A report the cell API turns down changes nothing, so it never reaches the control plane.
      const answer = { error: `the cell API turned down the ${m.turnDown} green report` };
      m.answers.push({ status: 400, body: answer, report });
      return new Response(JSON.stringify(answer), { status: 400, headers: { "content-type": "application/json" } });
    }
    const res = await fetch(input, init);
    const text = await res.text();
    let body: Record<string, any> = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = { text }; }
    m.answers.push({ status: res.status, body, report });
    return new Response(text, { status: res.status, headers: res.headers });
  };
  const http = httpCellApi({ controlUrl: origin, runId, runToken: runToken(CELL_SECRET, runId, generation), generation },
    { fetch: fetcher, sleep: async () => {} }) as unknown as Record<string, any>;
  const fake = c.apiExtra?.stage as ((b: Record<string, any>) => Promise<void>) | undefined;
  assert.ok(fake, "PBI 550's harness isn't on the run");
  const record = (route: string, body: Record<string, any> = {}) => c.calls.push({ route, body, at: c.now ? c.now().getTime() : Date.now() });
  const kept = new Set(["lease", "checks", "ciChecks", "pendingChecks", "upload", "context", "githubToken", "rerunFailedChecks"]);
  const forwarded: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(http)) {
    if (kept.has(k) || typeof f !== "function") continue;
    forwarded[k] = async (...a: any[]) => {
      if (k === "transition" || k === "release" || k === "pr" || k === "policyResults") record(`/${k === "policyResults" ? "policy-results" : k}`, a[0] ?? {});
      return f(...a);
    };
  }
  c.apiExtra = {
    ...c.apiExtra,
    ...forwarded,
    async stage(b: Record<string, any>) {
      await fake(b);
      if (b.stageId !== "green") return;
      await http.stage(b);
    },
  };
}

/** Runs the claim, as item `name`'s cell, against the real cell API. */
async function runClaim(world: object, name: string): Promise<void> {
  prepare(world);
  await againstRealApi(world, name);
  await runTheCell(world);
}

When("the cell runs against the real cell API", long, async function () {
  await inCell(this, "482", "green");
  await runClaim(this, "482");
});

// ---- the cell API's answers ----

function greenStop(world: object): { status: number; body: Record<string, any>; report: Record<string, any> } | undefined {
  return mine(world).answers.filter((a) => a.report.stageId === "green" && a.report.status === "stopped").at(-1);
}

Then("the cell API accepted the green attempt's stopped report", function () {
  const a = greenStop(this);
  assert.ok(a, `the cell sent the cell API no stopped green report: it sent ${JSON.stringify(mine(this).answers.map((x) => `${x.report.stageId} ${x.report.status}`))}`);
  assert.equal(a.status, 200, `the cell API answered the stopped green report ${a.status}: ${JSON.stringify(a.body)}`);
});

Then("the green attempt's stopped report carries {int} tries and the finding {string}", function (tried: number, finding: string) {
  const c = cell(this);
  const stops = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "stopped" && x.body.ciPending);
  assert.ok(stops.length > 0, "the cell reported no green attempt stopped on running CI");
  const carry = stops.at(-1)!.body.retryCarry;
  assert.ok(carry, "the green attempt's stopped report carries no retry");
  assert.equal(carry.tried, tried, `the stopped report carries ${carry.tried} tries`);
  assert.ok((carry.findings as string[]).some((f) => f.includes(finding)), `the stopped report's findings don't name "${finding}": ${JSON.stringify(carry.findings)}`);
});

async function greenRecords(world: object) {
  const runId = mine(world).runId;
  assert.ok(runId, "no run was reported on");
  return (await pool().query<{ attempt: number; status: string; retry_carry: { tried: number; findings: string[] } | null }>(
    "select attempt, status, retry_carry from stage_run where run_id = $1 and stage_id = 'green' order by attempt", [runId],
  )).rows;
}

Then("the green attempt's record carries {int} tries and the finding {string}", long, async function (tried: number, finding: string) {
  const rows = await greenRecords(this);
  const stopped = rows.filter((r) => r.status === "stopped").at(-1);
  assert.ok(stopped, `the green attempt has no stopped record: green's records are ${JSON.stringify(rows)}`);
  assert.ok(stopped.retry_carry, `the green attempt's stopped record carries no retry`);
  assert.equal(stopped.retry_carry.tried, tried, `the record carries ${stopped.retry_carry.tried} tries`);
  assert.ok(stopped.retry_carry.findings.some((f) => f.includes(finding)), `the record's findings don't name "${finding}": ${JSON.stringify(stopped.retry_carry.findings)}`);
});

Then("the green attempt has no stopped record", long, async function () {
  const rows = await greenRecords(this);
  assert.deepEqual(rows.filter((r) => r.status === "stopped"), [], "the green attempt has a stopped record");
});

Then(re(`the item is "([^"]+)" at green`), long, async function (state: string) {
  const name = mine(this).item;
  assert.ok(name, "no item was set up");
  const r = (await pool().query<{ state: string; next_stage: string | null }>(
    `select i.state, (select r.next_stage from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) as next_stage
     from item i where i.id = $1`, [itemOf(this, name).id],
  )).rows[0];
  assert.deepEqual(r, { state, next_stage: "green" }, `the item is ${r.state} at ${r.next_stage}`);
});

Then("the cell didn't crash", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell crashed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
});

Then(re(`the cell API answers 400 with "(.*)"`), function (message: string) {
  const a = mine(this).answers.at(-1);
  assert.ok(a, "the cell sent the cell API nothing");
  assert.equal(a.status, 400, `the cell API answered ${a.status}: ${JSON.stringify(a.body)}`);
  assert.equal(a.body.error, message);
});

// ---- the cell API, called as a cell ----

Given(re(`item "([^"]+)" is InProgress at green in a cell`), long, async function (name: string) {
  await inCell(this, name, "green");
});

Given(re(`item "([^"]+)" is InProgress at green in a cell, leased until "([^"]+)"`), long, async function (name: string, until: string) {
  await inCell(this, name, "green", new Date(until));
});

Given(re(`item "([^"]+)" is InProgress at green in a cell, leased until "([^"]+)", holding the only WIP slot`), long, async function (name: string, until: string) {
  await inCell(this, name, "green", new Date(until));
  const w = (await pool().query<{ current_wip: number; running: number }>(
    "select current_wip, (select count(*)::int from item where state = 'InProgress') as running from wip_policy limit 1",
  )).rows[0];
  assert.equal(w.running, w.current_wip, `item "${name}" doesn't hold the only WIP slot: ${w.running} running under a WIP of ${w.current_wip}`);
});

/** Item `name`'s cell reports its green attempt `attempt` stopped while CI on `sha` runs, with that carry. */
async function reportStopped(world: object, name: string, attempt: number, sha: string, carry: unknown) {
  ciRunning(world, sha);
  const it = itemOf(world, name);
  const runId = p515(world).runs.get(name);
  assert.ok(runId, `item "${name}" has no run`);
  const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [it.id])).rows[0].g;
  const since = new Date(now(world).getTime() - 2 * MIN).toISOString();
  const report = {
    stageId: "green", attempt, status: "stopped", model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0,
    message: `CI on ${sha} is still running, so the claim ends until it finishes.`, ciPending: { sha, since }, retryCarry: carry,
  };
  const r = await call(world, { runId, generation }, "POST", "stage", report);
  mine(world).answers.push({ status: r.status, body: r.body, report });
  mine(world).runId = runId;
  answered(world, r.status);
  return r;
}

const CARRYING = `the cell reports? its green attempt (\\d+) stopped while CI on "([^"]+)" runs, carrying (-?[0-9.]+) tries and`;

When(re(`${CARRYING} the finding "([^"]+)"`), long, async function (attempt: string, sha: string, tried: string, finding: string) {
  await reportStopped(this, mine(this).item ?? "A", Number(attempt), sha, { tried: Number(tried), findings: [finding] });
});

When(re(`${CARRYING} no findings`), long, async function (attempt: string, sha: string, tried: string) {
  await reportStopped(this, mine(this).item ?? "A", Number(attempt), sha, { tried: Number(tried), findings: [] });
});

Given(re(`the cell reported its green attempt (\\d+) stopped while CI on "([^"]+)" runs, carrying (\\d+) tries and the finding "([^"]+)"`), long,
  async function (attempt: string, sha: string, tried: string, finding: string) {
    // How the cell API answered isn't judged here: the scenario's Thens read what the next claim gets.
    await reportStopped(this, mine(this).item ?? "A", Number(attempt), sha, { tried: Number(tried), findings: [finding] });
  });

When(re(`a cell claims item "([^"]+)"`), long, async function (name: string) {
  const m = mine(this);
  // CI on the commit the item waits on finishes, so the scheduler may claim it.
  const sha = m.answers.map((a) => a.report.ciPending?.sha).filter(Boolean).at(-1) as string | undefined;
  if (sha) {
    const h = host(this);
    const key = `octo/repo@${sha}`;
    h.pendingChecks.set(key, []);
    h.ciChecks.set(key, [{ name: "ci", conclusion: "success", url: "https://github.com/acme/widgets/actions/runs/7201", completedAt: new Date().toISOString() }]);
    h.checks.set(key, "success");
  }
  await p89(this).runTick!(async () => undefined);
  const it = itemOf(this, name);
  const runId = p515(this).runs.get(name);
  assert.ok(runId, `item "${name}" has no run`);
  const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [it.id])).rows[0].g;
  const r = await call(this, { runId, generation }, "GET", "context");
  m.claimed = { status: r.status, body: r.body };
});

Then("the claim resumes the run at green", function () {
  const m = mine(this);
  const id = itemOf(this, m.item ?? "A").id;
  assert.ok(p515(this).started.includes(id), "the scheduler started no cell for the item");
  assert.ok(m.claimed, "no cell claimed the item");
  assert.equal(m.claimed.status, 200, `the cell API answered the claim's context ${m.claimed.status}: ${JSON.stringify(m.claimed.body)}`);
  assert.equal(m.claimed.body.nextStage, "green", `the claim resumes the run at ${m.claimed.body.nextStage}`);
});

Then("the claim's Green carries {int} tries spent and the finding {string}", function (tried: number, finding: string) {
  const m = mine(this);
  assert.ok(m.claimed?.status === 200, "no cell claimed the item");
  const retry = m.claimed.body.retry as { stageId: string; tried: number; findings: string[] } | null | undefined;
  assert.ok(retry, "the claim's context carries no retry");
  assert.deepEqual(retry, { stageId: "green", tried, findings: [finding] });
});

// ---- a turned-down report ----

Given(re(`the cell API turns down the cell's (stopped|failed) green report with 400`), function (status: "stopped" | "failed") {
  mine(this).turnDown = status;
});

When(re(`the cell ends its claim at "([^"]+)" while CI on "([^"]+)" is still running`), long, async function (at: string, label: string) {
  m389(this).greenLabel = label;
  setCi(this, label, { check: "ci", status: "running" });
  p550(this).t = Date.parse(at);
  cell(this).nextStage = "green";
  await runClaim(this, mine(this).item ?? "A");
});

When(re(`Green's attempt fails at "([^"]+)"`), long, async function (at: string) {
  const label = "green-fails";
  m389(this).greenLabel = label;
  setCi(this, label, { check: "ci", status: "failed" });
  p550(this).t = Date.parse(at);
  cell(this).nextStage = "green";
  await runClaim(this, mine(this).item ?? "A");
});

When(re(`the scheduler ticks once at "([^"]+)"`), long, async function (at: string) {
  p515(this).clock = new Date(at);
  await p89(this).runTick!(async () => undefined);
});

// #950's feature sets its items up through PBI 17's harness, so an item PBI 265's context lacks is looked up there.
Then(re(`item "([^"]+)" is not "([^"]+)"`), long, async function (name: string, state: string) {
  const id = p265(this).items.get(name)?.id ?? p17(this).items[name] ?? itemOf(this, name).id;
  const r = (await pool().query<{ state: string }>("select state from item where id = $1", [id])).rows[0];
  assert.notEqual(r.state, state, `item "${name}" is still ${r.state}`);
});
