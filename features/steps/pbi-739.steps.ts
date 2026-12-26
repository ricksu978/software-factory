// Step definitions for features/pbi-739-silent-attempt-fails-on-stall.feature.
//
// "Launched through the production <stage> launch path" means the attempt is started the way the factory starts it:
// the real cell engine (runCell, through PBI 18's runTheCell in a real temporary git repo) runs the stage, reports the
// attempt started to the real cell API on PBI 4's test database, and calls its agent. The agent here never answers:
// it stays silent until the scenario makes it write a message, which reaches the engine through the agent's
// onMessage, as a real agent's output does. Whatever the engine sends on from there goes to the real cell API.
//
// The scenario's clock drives everything: the cell API, the scheduler and the stall check read it. A When that moves
// the clock plays each thing the scenario's cells do on the way, in time order: a lease renewal through the cell
// API, a message from the agent, a cell process exiting. Then it runs the stall check, src/scheduler/stall.ts, with
// the stall timeout the scenario names, and a launcher's word that names the cells whose process has exited.
import { After, Before, defineParameterType, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSop, stageAfter } from "../../src/config/sop.ts";
import { cellApi, runToken } from "../../src/control/cell-api.ts";
import { checkStalls, STALL_TIMEOUT_MS } from "../../src/scheduler/stall.ts";
import { LeaseLost } from "../../src/cell/api-client.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p17, freshDb, newItem, tick } from "./pbi-17.steps.ts";
import { runTheCell, setUp, type Ctx as Pbi18 } from "./pbi-18.steps.ts";
import { CELL_SECRET } from "./pbi-89.steps.ts";
import { serveCells } from "./pbi-140.steps.ts";
import { tryWaitFor } from "../../src/testing/wait.ts";
import { isPbi1320, setStallTimeout } from "./pbi-1320.steps.ts";

const REPO = "ricksu978/software-factory";
const SOP_TEXT = readFileSync(join(process.cwd(), "sop/default.yml"), "utf8");
/** The stages a cell runs, in the SOP's order. Sign-off is a person's decision, so it launches no attempt. */
const STAGES: string[] = loadSop(SOP_TEXT).stages.map((s) => s.id).filter((id) => id !== "sign-off");
const START = new Date("2026-12-18T10:00:00Z");
const MINUTE = 60_000;
const LEASE_MS = 5 * MINUTE;
const STALL = /\bstall(ed|s)?\b/i;

// A stage's id, as the SOP names it: lowercase words joined by dashes. Unlike {word}, it never matches "green's".
defineParameterType({ name: "stage", regexp: /[a-z]+(?:-[a-z]+)*/ });

type Answer = { status: number; body: Record<string, any> };

/** One cell the scenario launched, running one item's attempt. */
export type Cell = {
  item: string;
  exec: string;
  run: { runId: string; generation: number };
  stage: string;
  attempt: number;
  launchedAt: Date;
  /** The world PBI 18's steps keep this cell's engine in, one per cell, so two cells can run side by side. */
  sub: { pbi18?: Pbi18 };
  /** Every call the engine made to the cell API, by route, at the scenario's time. */
  calls: { route: string; at: Date }[];
  /** The engine's calls to the cell API still in flight, so a step can wait for what it sent to land. */
  inflight: Set<Promise<unknown>>;
  /** Each prompt the engine called its agent with, in order (#1292 reads the brief of a stage's first attempt). */
  prompts: string[];
  /** The onMessage of the agent call the engine is waiting on, once it has called its agent. */
  say?: (line: string) => void;
  engine?: Promise<void>;
  renewsEveryMinute: boolean;
  outputs: Date[];
  progressEveryMinutes?: number;
  exitsAt?: Date;
  exited: boolean;
  lastOutput?: Date;
};

type Ctx = {
  clock: Date;
  stallMs: number;
  greenRetries?: number;
  /** The cell each item runs in, by item name, before its attempt is launched. */
  cellNames: Map<string, string>;
  /** Each item's launched cell, by item name. The scheduler's tick replaces it with the next claim's. */
  cells: Map<string, Cell>;
  /** The item "the attempt" means: the last one set running. */
  current?: string;
  server?: Server;
  /** Each item's lease expiry as the stall check that last ran found it, by item name. */
  expiryBefore: Map<string, Date | null>;
  renewal?: Answer;
  closed: boolean;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi739?: Ctx };
  w.pbi739 ??= { clock: START, stallMs: STALL_TIMEOUT_MS, cellNames: new Map(), cells: new Map(), expiryBefore: new Map(), closed: false };
  return w.pbi739;
}

const minutesFrom = (at: Date, n: number) => new Date(at.getTime() + n * MINUTE);

/** Moves the scenario's clock, which the cell API and the scheduler read through PBI 17's context. */
export function setClock(world: object, at: Date) {
  const c = ctx(world);
  assert.ok(at.getTime() >= c.clock.getTime(), `the clock can't go back from ${c.clock.toISOString()} to ${at.toISOString()}`);
  c.clock = at;
  p17(world).now = at;
}

Before({ tags: "@pbi-739", ...long }, async function () {
  const c = ctx(this);
  p17(this).now = c.clock;
  await freshDb(this, 2);
});

After({ tags: "@pbi-739", ...long }, async function () {
  await closeCells(this);
});

/** Closes the scenario's cell API and removes each launched engine's checkout. #1292's @db scenario does the same. */
export async function closeCells(world: object): Promise<void> {
  const c = ctx(world);
  c.closed = true;
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
  // Each engine is left waiting on an agent that never answers. Its checkout goes, as PBI 18's own After does for its world.
  for (const cell of c.cells.values()) if (cell.sub.pbi18) rmSync(cell.sub.pbi18.root, { recursive: true, force: true });
}

// ---- the control plane's cell API, on the scenario's clock ----

async function cellServer(world: object): Promise<Server> {
  const c = ctx(world);
  if (!c.server) {
    const s = p17(world);
    const sop = loadSop(SOP_TEXT);
    c.server = await serveCells(cellApi({
      pool: need().pool, secret: CELL_SECRET, repoHost: s.repoHost as never, backlogFor: () => s.backlog!.adapter as never,
      stageAfter: (_version, stageId) => stageAfter(sop, stageId), uploadUrl: async (path) => `http://blob.test/${path}`,
      gateway: { upstream: "http://model.test", ownerToken: () => "unused" }, webToolsOf: () => [],
      now: () => ctx(world).clock,
    }));
  }
  return c.server;
}

export async function call(world: object, run: { runId: string; generation: number }, method: "GET" | "POST", route: string, body?: unknown): Promise<Answer> {
  const port = ((await cellServer(world)).address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/internal/cells/${run.runId}/${route}`, {
    method,
    headers: { authorization: `Bearer ${runToken(CELL_SECRET, run.runId, run.generation)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { text };
  }
  return { status: res.status, body: parsed };
}

// ---- items running in a cell ----

function itemId(world: object, name: string): string {
  const id = p17(world).items[name];
  assert.ok(id, `no item "${name}" was created`);
  return id;
}

export async function openRun(world: object, name: string): Promise<{ id: string; next_stage: string; execution_name: string; generation: number }> {
  const r = await need().pool.query<{ id: string; next_stage: string; execution_name: string; generation: number }>(
    `select r.id, r.next_stage, r.execution_name, i.lease_generation as generation from run r join item i on i.id = r.item_id
     where r.item_id = $1 and r.ended_at is null order by r.run_number desc limit 1`, [itemId(world, name)]);
  assert.ok(r.rowCount, `item ${name} has no open run`);
  return r.rows[0];
}

/** Item `name`, InProgress in cell `cell` with its lease ending at `until`, its run at `stage` with every earlier stage passed. */
export async function running(world: object, name: string, cell: string, stage: string, until?: Date) {
  const c = ctx(world);
  assert.ok(STAGES.includes(stage), `the SOP has no stage ${stage} that a cell runs`);
  const pool = need().pool;
  const id = await newItem(p17(world), name, "InProgress", { owner: cell, expires: until ?? minutesFrom(c.clock, LEASE_MS / MINUTE) });
  const run = (await pool.query<{ id: string }>(
    `insert into run (item_id, next_stage, execution_name, branch, repo_id, config_sha, sop_version, started_at)
     values ($1, $2, $3, $4, (select id from repo where url = $5), 'c0ffee0', '0.1.0', $6) returning id`,
    [id, stage, cell, `factory/pbi-${name}-r1`, `https://github.com/${REPO}`, minutesFrom(c.clock, -120)])).rows[0].id;
  for (const [i, earlier] of STAGES.slice(0, STAGES.indexOf(stage)).entries()) {
    await pool.query("insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at) values ($1, $2, 1, 'passed', $3, $4)",
      [run, earlier, minutesFrom(c.clock, -100 + i * 10), minutesFrom(c.clock, -100 + i * 10 + 8)]);
  }
  c.cellNames.set(name, cell);
  c.current = name;
  // PBI 16's "item {string} is in state {string}" reads its own context's items and wants a cell API up.
  const w = world as { pbi16?: { items: Map<string, string>; server?: Server } };
  w.pbi16 ??= { seen: [], items: new Map(), statuses: [], at: new Date() } as never;
  w.pbi16!.items.set(name, id);
  w.pbi16!.server = await cellServer(world);
}

export const cellFor = (name: string) => `cell-${name.toLowerCase()}`;

Given("the stall timeout is {int} minutes", function (n: number) {
  // #1320: the stall check over the fake control plane its cell runs against.
  if (isPbi1320(this)) return setStallTimeout(this, n);
  const c = ctx(this);
  assert.ok(n > 0, `a stall timeout of ${n} minutes`);
  // The timeout holds for every attempt the scenario launches, so it's set before the first.
  assert.equal(c.cells.size, 0, "the stall timeout is set after an attempt was launched");
  c.stallMs = n * MINUTE;
});

Given("item {string} is running in a cell", long, async function (name: string) {
  await running(this, name, cellFor(name), "green");
});

Given("item {string} is running in another cell", long, async function (name: string) {
  await running(this, name, cellFor(name), "green");
});

Given("item {string} is running in cell {string}", long, async function (name: string, cell: string) {
  await running(this, name, cell, "green");
});

Given("item {string} is running in a cell, with green allowing {int} retries", long, async function (name: string, n: number) {
  ctx(this).greenRetries = n;
  await running(this, name, cellFor(name), "green");
});

Given("item {string} is running in a cell, leased until {string}", long, async function (name: string, until: string) {
  await running(this, name, cellFor(name), "green", new Date(until));
});

Given("item {string} is running in a cell, at stage {string}", long, async function (name: string, stage: string) {
  await running(this, name, cellFor(name), stage);
});

/** "item A's green attempts 1 and 2 failed", "item A's green attempts 1, 2 and 3 failed". */
Given(/^item "([^"]+)"'s (\S+) attempts ((?:\d+, )*\d+ and \d+) failed$/, long, async function (name: string, stage: string, list: string) {
  const c = ctx(this);
  const run = await openRun(this, name);
  const ns = list.split(/, | and /).map(Number);
  for (const n of ns) {
    await need().pool.query(
      "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message, model, effort) values ($1, $2, $3, 'failed', $4, $5, $6, 'claude-opus-5-5', 'medium')",
      [run.id, stage, n, minutesFrom(c.clock, -60 + n * 10), minutesFrom(c.clock, -60 + n * 10 + 8), `${stage} attempt ${n}: a scenario still failed`]);
  }
  assert.deepEqual(ns, ns.map((_, i) => i + 1), `item ${name}'s failed ${stage} attempts run from 1 without a gap`);
  assert.equal((await stageAttempts(run.id))[stage], ns.length, `item ${name}'s run records ${ns.length} ${stage} attempts`);
});

// ---- launching an attempt through the stage's production launch path ----

/** Every attempt the run has made at each stage, as the cell API's context hands a cell `stageAttempts`. */
export async function stageAttempts(runId: string): Promise<Record<string, number>> {
  const r = await need().pool.query<{ stage_id: string; n: number }>("select stage_id, max(attempt)::int as n from stage_run where run_id = $1 group by stage_id", [runId]);
  return Object.fromEntries(r.rows.map((x) => [x.stage_id, x.n]));
}

/**
 * What #1292 adds to a launch: fields for the cell's context on top of its attempts, such as the CI failures and the
 * carry the cell API hands a claim, the cell API's `ciChecks`, and a step that runs once the engine's checkout exists.
 */
export type LaunchExtra = {
  context?: Record<string, unknown>;
  ciChecks?: (sha: string) => Promise<unknown>;
  prepare?: (e: Pbi18) => void | Promise<void>;
};

/**
 * Starts the real cell engine for item `name`'s claim `run`, at `stage`, with an agent that never answers. Resolves once
 * the engine has reported `stage`'s attempt `attempt` started to the cell API and called its agent, or ended without.
 */
export async function launchEngine(world: object, name: string, exec: string, run: { runId: string; generation: number }, stage: string,
  attempts: Record<string, number>, attempt: number, extra: LaunchExtra = {}): Promise<Cell> {
  const c = ctx(world);
  const sub: Cell["sub"] = {};
  const signedOff = !["understand", "specify"].includes(stage);
  const e = setUp(sub, stage, signedOff);
  const cell: Cell = { item: name, exec, run, stage, attempt, launchedAt: c.clock, sub, calls: [], inflight: new Set(), renewsEveryMinute: false, outputs: [], exited: false, prompts: [] };
  c.cells.set(name, cell);
  const record = (route: string) => cell.calls.push({ route, at: ctx(world).clock });
  const forward = async (route: string, body: unknown) => {
    record(`/${route}`);
    if (c.closed) return { status: 200, body: {} };
    const sent = call(world, run, "POST", route, body);
    cell.inflight.add(sent);
    const a = await sent.finally(() => cell.inflight.delete(sent));
    if (a.status === 409) throw new LeaseLost(`the cell API fenced this cell off at /${route}`);
    if (a.status !== 200) throw new Error(`the cell API answered /${route} with ${JSON.stringify(a)}`);
    return a;
  };
  // The engine's own lease checks are answered here, carry on, so the only renewals the cell API sees are the ones
  // the scenario names. Its stage reports and uploads go to the cell API.
  e.api = {
    async lease() { record("/lease"); return { stop: false }; },
    async stage(b: Record<string, any>) { await forward("stage", b); },
    async upload(b: Record<string, any>) { await forward("upload-url", { kind: b.kind, stageId: b.stageId, attempt: b.attempt }); },
    async transition(b: Record<string, any>) { record("/transition"); void b; },
    async policyResults() { record("/policy-results"); },
    async pr() { record("/pr"); },
    async checks() { record("/checks"); return { status: "success", failedChecks: [] }; },
    async release() { record("/release"); },
    // PBI 838: each PR review round reads its PR's title and body before it briefs the reviewer.
    async prText() { return { title: "Item 482", body: "Refs #482" }; },
    ...(extra.ciChecks ? { ciChecks: extra.ciChecks } : {}),
  };
  e.context = { stageAttempts: attempts, effort: "medium", ...(stage === "pr-review" || stage === "address" ? { prNumber: 7 } : {}), ...extra.context };
  if (stage === "pr-review" || stage === "address") e.prNumber = 7;
  if (typeof extra.context?.prNumber === "number") e.prNumber = extra.context.prNumber;
  // Address has a trusted reviewer's comment to address, so its addresser runs.
  if (stage === "address") e.trusted = [{ author: "owner", body: "Please rename this." }];
  const retries = c.greenRetries;
  if (retries !== undefined) e.editSop = (sop: { stages: { id: string; retries?: unknown }[] }) => {
    for (const s of sop.stages) if (s.id === "green") s.retries = retries;
  };
  // A repo host with all the PR review needs, so the engine runs every stage it would for the factory's own repo host.
  e.repoHost = {
    async openOrUpdatePr() { return { number: 7, url: "https://github.com/acme/app/pull/7" }; },
    async requestReviewers() { return []; },
    async openReviewComments() { return [{ threadId: "t0", path: "app.txt", line: 1, author: "owner", body: "Please rename this." }]; },
    async prState() { return { open: true, merged: false, mergeSha: null, mergeable: true, lastChangesRequestedAt: null }; },
    async prReviews() { return []; },
    async diffLines() { return []; },
    async postReview() { return { id: 1 }; },
    async resolveThread() {},
    async replyToThread() {},
    async commentOnPr() {},
  };
  // The agent: silent, and never done. The scenario speaks through its onMessage.
  e.agent = (a: { prompt?: string; onMessage?: (line: string) => void }) => {
    cell.prompts.push(String(a.prompt ?? ""));
    cell.say = (line) => a.onMessage?.(line);
    return new Promise(() => {});
  };
  await extra.prepare?.(e);
  cell.engine = runTheCell(sub);
  let ended = false;
  void cell.engine.then(() => { ended = true; });
  let status: string | undefined;
  const started = await tryWaitFor(`the cell engine starts ${stage} attempt ${attempt} and calls its agent`, async () => {
    const r = await need().pool.query<{ status: string }>("select status from stage_run where run_id = $1 and stage_id = $2 and attempt = $3",
      [run.runId, stage, attempt]);
    status = r.rows[0]?.status;
    return (status === "started" && !!cell.say) || ended;
  });
  if (started && status === "started" && cell.say) return cell;
  assert.fail(`the cell engine didn't start ${stage} attempt ${attempt} and call its agent: the attempt is ${status ?? "not recorded"}, `
    + `the engine ${ended ? `ended with ${String(e.error ?? e.result)}` : "is still busy"}, after ${cell.calls.map((x) => x.route).join(", ") || "no call"}`);
}

async function launch(world: object, name: string, stage: string, n: number, at: string) {
  setClock(world, new Date(at));
  const run = await openRun(world, name);
  assert.equal(run.next_stage, stage, `item ${name}'s run is at ${run.next_stage}, not ${stage}`);
  const attempts = await stageAttempts(run.id);
  assert.equal((attempts[stage] ?? 0) + 1, n, `item ${name}'s next ${stage} attempt is ${(attempts[stage] ?? 0) + 1}, not ${n}`);
  await launchEngine(world, name, run.execution_name, { runId: run.id, generation: run.generation }, stage, attempts, n);
}

function current(world: object): string {
  const name = ctx(world).current;
  assert.ok(name, "no item is running in a cell");
  return name;
}

Given("{stage} attempt {int} was launched through the production {stage} launch path at {string}", long,
  async function (stage: string, n: number, path: string, at: string) {
    assert.equal(path, stage, `a ${stage} attempt launched through the ${path} launch path`);
    await launch(this, current(this), stage, n, at);
  });

Given("green attempt {int} was launched through the production green launch path at {string}, as on #582", long, async function (n: number, at: string) {
  await launch(this, current(this), "green", n, at);
});

Given("item {string}'s green attempt {int} was launched through the production green launch path at {string}", long, async function (name: string, n: number, at: string) {
  await launch(this, name, "green", n, at);
});

// ---- what the cell does ----

function launched(world: object, name = current(world)): Cell {
  const cell = ctx(world).cells.get(name);
  assert.ok(cell, `no attempt was launched for item ${name}`);
  return cell;
}

function silent(cell: Cell) {
  assert.ok(cell.say, `item ${cell.item}'s engine never called its agent`);
  assert.deepEqual(cell.outputs, [], `item ${cell.item}'s cell has output scripted`);
}

Given("the attempt's cell produces no output and no progress report", function () {
  silent(launched(this));
});

Given("the attempt's cell produces no output and no progress report, and its process stays alive", function () {
  const cell = launched(this);
  silent(cell);
  assert.equal(cell.exitsAt, undefined);
});

Given("item {string}'s cell produces no output and no progress report", function (name: string) {
  silent(launched(this, name));
});

Given("the attempt's cell renews the item's lease every minute", function () {
  launched(this).renewsEveryMinute = true;
});

Given("the attempt's cell produced output at {string} and nothing after it", function (at: string) {
  launched(this).outputs.push(new Date(at));
});

Given("the attempt's cell produced output at {string}", function (at: string) {
  launched(this).outputs.push(new Date(at));
});

Given("the attempt's cell reported progress at {string} and nothing after it", function (at: string) {
  launched(this).outputs.push(new Date(at));
});

Given("item {string}'s cell reports progress every {int} minutes", function (name: string, n: number) {
  launched(this, name).progressEveryMinutes = n;
});

Given("the attempt's cell process exited at {string} without reporting a result", function (at: string) {
  launched(this).exitsAt = new Date(at);
});

// ---- the clock moves, and the stall check runs ----

type Happening = { at: Date; cell: Cell; kind: "renew" | "output" | "exit" };

/** What the scenario's cells do after `from`, up to and including `to`, in time order. */
function happenings(world: object, from: Date, to: Date): Happening[] {
  const out: Happening[] = [];
  const within = (t: Date) => t.getTime() > from.getTime() && t.getTime() <= to.getTime();
  for (const cell of ctx(world).cells.values()) {
    const alive = (t: Date) => !cell.exitsAt || t.getTime() < cell.exitsAt.getTime();
    // A cell that reports progress is alive, and a live cell renews its lease every minute, as the engine does.
    for (let m = 1; cell.renewsEveryMinute || cell.progressEveryMinutes; m++) {
      const t = minutesFrom(cell.launchedAt, m);
      if (t.getTime() > to.getTime()) break;
      if (within(t) && alive(t)) out.push({ at: t, cell, kind: "renew" });
    }
    for (let m = cell.progressEveryMinutes ?? 0; m > 0; m += cell.progressEveryMinutes!) {
      const t = minutesFrom(cell.launchedAt, m);
      if (t.getTime() > to.getTime()) break;
      if (within(t) && alive(t)) out.push({ at: t, cell, kind: "output" });
    }
    for (const t of cell.outputs) if (within(t) && alive(t)) out.push({ at: t, cell, kind: "output" });
    if (cell.exitsAt && within(cell.exitsAt)) out.push({ at: cell.exitsAt, cell, kind: "exit" });
  }
  // At one moment a cell's output comes before its renewal, and anything before its exit.
  const order = { output: 0, renew: 1, exit: 2 };
  return out.sort((a, b) => a.at.getTime() - b.at.getTime() || order[a.kind] - order[b.kind]);
}

/**
 * The agent writes a message. Whatever the engine sends on for it, such as its progress report, it starts in the turn
 * it reads the message, or a few turns later. So this lets the event loop turn a few times, with no timed wait, until
 * a call comes or the turns run out. A message may well send nothing, as the engine sends a report only so often.
 */
async function output(cell: Cell, at: Date) {
  assert.ok(cell.say, `item ${cell.item}'s engine never called its agent`);
  const before = cell.calls.length;
  cell.say(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `working, at ${at.toISOString()}` }] } }));
  cell.lastOutput = at;
  for (let turn = 0; turn < 20 && cell.calls.length === before; turn++) await new Promise<void>((r) => setImmediate(r));
  // It lands at the time the agent wrote it, before the clock moves on or the stall check runs.
  await Promise.allSettled([...cell.inflight]);
}

async function renewal(world: object, cell: Cell): Promise<Answer> {
  return call(world, cell.run, "POST", "lease", { generation: cell.run.generation });
}

export async function clockReaches(world: object, at: string) {
  const c = ctx(world);
  const to = new Date(at);
  for (const h of happenings(world, c.clock, to)) {
    setClock(world, h.at);
    if (h.kind === "renew") await renewal(world, h.cell);
    else if (h.kind === "output") await output(h.cell, h.at);
    else h.cell.exited = true;
  }
  setClock(world, to);
}

export async function stallCheck(world: object) {
  const c = ctx(world);
  for (const name of c.cells.keys()) {
    const r = await need().pool.query<{ lease_expires: Date | null }>("select lease_expires from item where id = $1", [itemId(world, name)]);
    c.expiryBefore.set(name, r.rows[0].lease_expires);
  }
  const exited = new Set([...c.cells.values()].filter((x) => x.exited).map((x) => x.exec));
  await checkStalls({ pool: need().pool, now: c.clock, stallTimeoutMs: c.stallMs, exited: async (exec) => exited.has(exec) });
}

When("the clock reaches {string} and the stall check runs", long, async function (at: string) {
  await clockReaches(this, at);
  await stallCheck(this);
});

When("cell {string} renews item {string}'s lease at {string}", long, async function (cell: string, name: string, at: string) {
  await clockReaches(this, at);
  const launchedCell = launched(this, name);
  assert.equal(launchedCell.exec, cell, `item ${name} runs in ${launchedCell.exec}, not ${cell}`);
  const r = await renewal(this, launchedCell);
  ctx(this).renewal = r;
  // PBI 9's "the renewal returns {string}" reads its own context: "ok", or "lost" for a cell the cell API fenced off.
  (this as { pbi9?: { renewal?: string } }).pbi9 = { renewal: r.status === 200 ? "ok" : r.status === 409 ? "lost" : `HTTP ${r.status}: ${JSON.stringify(r.body)}` };
});

/** The scheduler ticks. Each cell it starts runs the real engine from the context the cell API gives it. */
When("the scheduler ticks at {string}", long, async function (at: string) {
  await clockReaches(this, at);
  const s = p17(this);
  await tick(s);
  assert.ok(s.ticked, "the scheduler never ticked");
  for (const env of s.started) {
    const name = Object.entries(s.items).find(([, id]) => id === env.ITEM_ID)?.[0];
    if (!name) continue;
    const run = { runId: env.RUN_ID, generation: Number(env.GENERATION) };
    const context = await call(this, run, "GET", "context");
    assert.equal(context.status, 200, `the new cell's context: ${JSON.stringify(context)}`);
    const stage = context.body.nextStage as string;
    const attempts = (context.body.stageAttempts ?? {}) as Record<string, number>;
    const before = ctx(this).cells.get(name);
    try {
      await launchEngine(this, name, before?.exec ?? cellFor(name), run, stage, attempts, (attempts[stage] ?? 0) + 1);
    } catch {
      // The Thens say what the new cell started, or that none did.
    }
  }
});

// ---- the attempt as the factory recorded it ----

type Attempt = { status: string; ended_at: Date | null; message: string | null };

async function attemptOf(world: object, name: string, stage: string, n: number): Promise<Attempt | null> {
  const r = await need().pool.query<Attempt>(
    `select s.status, s.ended_at, s.message from stage_run s join run r on r.id = s.run_id
     where r.item_id = $1 and s.stage_id = $2 and s.attempt = $3 order by r.run_number desc limit 1`, [itemId(world, name), stage, n]);
  return r.rows[0] ?? null;
}

export async function attempt(world: object, name: string, stage: string, n: number): Promise<Attempt> {
  const a = await attemptOf(world, name, stage, n);
  assert.ok(a, `item ${name} has no ${stage} attempt ${n}`);
  return a;
}

export function failed(a: Attempt, what: string) {
  assert.equal(a.status, "failed", `${what} is recorded as ${a.status}, with the message ${JSON.stringify(a.message)}`);
}

export function stallReason(a: Attempt, what: string) {
  assert.ok(a.message, `${what} has no message`);
  assert.match(a.message, STALL, `${what}'s message gives no stall as the reason: "${a.message}"`);
}

function endedAt(a: Attempt, at: Date, what: string) {
  assert.ok(a.ended_at, `${what} has no end time`);
  assert.equal(a.ended_at.toISOString(), at.toISOString(), `${what}'s end time`);
}

function beforeExpiry(world: object, name: string, a: Attempt, what: string) {
  const expiry = ctx(world).expiryBefore.get(name);
  assert.ok(expiry, `item ${name} had no lease expiry when the stall check ran`);
  assert.ok(a.ended_at, `${what} has no end time`);
  assert.ok(a.ended_at.getTime() < expiry.getTime(), `${what} ended at ${a.ended_at.toISOString()}, not before the lease expiry ${expiry.toISOString()}`);
}

Then("item {string}'s {stage} attempt {int} is recorded as failed", long, async function (name: string, stage: string, n: number) {
  failed(await attempt(this, name, stage, n), `item ${name}'s ${stage} attempt ${n}`);
});

Then("item {string}'s {stage} attempt {int} is recorded as failed with a stall reason", long, async function (name: string, stage: string, n: number) {
  const a = await attempt(this, name, stage, n);
  const what = `item ${name}'s ${stage} attempt ${n}`;
  failed(a, what);
  stallReason(a, what);
});

Then("item {string}'s {stage} attempt {int} is recorded as failed, not stopped", long, async function (name: string, stage: string, n: number) {
  failed(await attempt(this, name, stage, n), `item ${name}'s ${stage} attempt ${n}`);
});

Then("item {string}'s {stage} attempt {int} is still recorded as started", long, async function (name: string, stage: string, n: number) {
  const a = await attempt(this, name, stage, n);
  assert.equal(a.status, "started", `item ${name}'s ${stage} attempt ${n} is recorded as ${a.status}, with the message ${JSON.stringify(a.message)}`);
  assert.equal(a.ended_at, null);
});

Then("{stage} attempt {int}'s message gives a stall as the reason, naming the {int}-minute stall timeout", long, async function (stage: string, n: number, minutes: number) {
  const a = await attempt(this, current(this), stage, n);
  const what = `${stage} attempt ${n}`;
  stallReason(a, what);
  assert.match(a.message!, new RegExp(`\\b${minutes}[- ]minutes?\\b`, "i"), `${what}'s message doesn't name the ${minutes}-minute stall timeout: "${a.message}"`);
});

Then("{stage} attempt {int} ended at {string}, before the item's lease expiry time", long, async function (stage: string, n: number, at: string) {
  const name = current(this);
  const a = await attempt(this, name, stage, n);
  const what = `${stage} attempt ${n}`;
  endedAt(a, new Date(at), what);
  beforeExpiry(this, name, a, what);
});

Then("{stage} attempt {int} ended at {string}", long, async function (stage: string, n: number, at: string) {
  endedAt(await attempt(this, current(this), stage, n), new Date(at), `${stage} attempt ${n}`);
});

Then("{stage} attempt {int} ended at {string}, within {int} minutes of its last output", long, async function (stage: string, n: number, at: string, minutes: number) {
  const name = current(this);
  const a = await attempt(this, name, stage, n);
  const what = `${stage} attempt ${n}`;
  endedAt(a, new Date(at), what);
  const last = launched(this, name).lastOutput;
  assert.ok(last, `${what}'s cell produced no output`);
  assert.ok(a.ended_at!.getTime() - last.getTime() <= minutes * MINUTE, `${what} ended more than ${minutes} minutes after its last output at ${last.toISOString()}`);
});

Then("green attempt {int} ended before the item's lease expiry time", long, async function (n: number) {
  const name = current(this);
  const a = await attempt(this, name, "green", n);
  beforeExpiry(this, name, a, `green attempt ${n}`);
});

Then("{stage} attempt {int}'s message says its cell exited without reporting a result", long, async function (stage: string, n: number) {
  const a = await attempt(this, current(this), stage, n);
  assert.ok(a.message, `${stage} attempt ${n} has no message`);
  assert.match(a.message, /\bexit(ed|s)?\b.*\bwithout\b.*\bresult\b/i, `${stage} attempt ${n}'s message doesn't say its cell exited without reporting a result: "${a.message}"`);
});

// ---- the item's lease ----

async function lease(world: object, name: string) {
  const r = await need().pool.query<{ state: string; lease_owner: string | null; lease_expires: Date | null }>(
    "select state, lease_owner, lease_expires from item where id = $1", [itemId(world, name)]);
  return r.rows[0];
}

Then("item {string} is no longer leased until {string}", long, async function (name: string, until: string) {
  const l = await lease(this, name);
  assert.notEqual(l.lease_expires?.toISOString(), new Date(until).toISOString(), `item ${name} is still leased until ${until}, by ${l.lease_owner}`);
});

Then("at {string} item {string} has no lease owner and no lease expiry", long, async function (at: string, name: string) {
  assert.equal(ctx(this).clock.toISOString(), new Date(at).toISOString(), "the clock moved on");
  const l = await lease(this, name);
  assert.equal(l.lease_owner, null, `item ${name} is leased by ${l.lease_owner}`);
  assert.equal(l.lease_expires, null, `item ${name} is leased until ${l.lease_expires?.toISOString()}`);
});

Then("item {string} has no lease owner and no lease expiry", long, async function (name: string) {
  const l = await lease(this, name);
  assert.equal(l.lease_owner, null, `item ${name} is leased by ${l.lease_owner}`);
  assert.equal(l.lease_expires, null, `item ${name} is leased until ${l.lease_expires?.toISOString()}`);
});

Then("item {string} has no lease owner", long, async function (name: string) {
  const l = await lease(this, name);
  assert.equal(l.lease_owner, null, `item ${name} is leased by ${l.lease_owner}, until ${l.lease_expires?.toISOString()}`);
});

Then("item {string} no longer holds a WIP slot", long, async function (name: string) {
  const l = await lease(this, name);
  assert.notEqual(l.state, "InProgress", `item ${name} is still InProgress, leased by ${l.lease_owner}`);
});

// ---- the next attempt ----

Then("green attempt {int} has started for item {string}", long, async function (n: number, name: string) {
  const a = await attemptOf(this, name, "green", n);
  assert.ok(a, `item ${name} has no green attempt ${n}`);
  assert.equal(a.status, "started", `item ${name}'s green attempt ${n} is recorded as ${a.status}`);
});

Then("no green attempt {int} has started for item {string}", long, async function (n: number, name: string) {
  const a = await attemptOf(this, name, "green", n);
  assert.equal(a, null, `item ${name} has a green attempt ${n}, recorded as ${a?.status}`);
});

Then("item {string} is handled as an item that used up green's attempts", long, async function (name: string) {
  const l = await lease(this, name);
  assert.equal(l.state, "Failed", `item ${name} is ${l.state}`);
  const r = await need().pool.query<{ event: string }>(
    "select payload->>'event' as event from event where item_id = $1 and kind = 'transition' order by at desc limit 1", [itemId(this, name)]);
  assert.equal(r.rows[0]?.event, "retries_exhausted", `item ${name}'s last transition was ${r.rows[0]?.event}`);
});
