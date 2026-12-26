// Step definitions for features/pbi-950-cell-hands-back-claim-when-context-fails.feature.
//
// These scenarios share PBI 549's harness: PBI 17's test database and scheduler tick, the real cell API on the
// scheduler's clock, and PBI 549's claims and lease run-outs, which its steps file exports. PBI 549's Before and After
// hooks run for @pbi-950 too.
//
// A cell's start is the cell's own code: src/cell/context-claim.ts's contextOrHandBack, on the real HTTP client
// (httpCellApi), against the real cell API. Only two things are fakes the test controls:
// - the fetch under the client, which answers the scenario's 5xx to GET /context, and hands every other request to
//   the real cell API untouched, logging each request and its answer, and
// - the client's sleep between tries, which returns at once, so the tries run out without waiting real minutes.
//
// The contract these steps set up, which the code reads:
// - The cell hands its claim back through a request to the cell API, made after its last try at GET /context, which
//   the cell API answers with a 2xx. The item then leaves InProgress at once, its open run still at the stage it was
//   claimed at, and no cell death is counted on it.
// - The cell's message, kept with the item, shows in Run detail's answer (the API's itemDetail) as a text that names
//   the request for the cell's context (`GET /context`, or "context request" / "request for ... context"), the cell
//   API's status, its error, and GitHub's reset time when the 503 named one.
// - A claim that ends any other way while the cell is starting, such as a cell that ends without reporting, still
//   leaves the lease to run out, and a lease that runs out after a claim was handed back counts nothing.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { itemDetail } from "../../src/api/items.ts";
import { httpCellApi, type HttpCellApi } from "../../src/cell/api-client.ts";
import { contextOrHandBack } from "../../src/cell/context-claim.ts";
import { RETRY_WAITS_MS } from "../../src/cell/retry.ts";
import { runToken } from "../../src/control/cell-api.ts";
import { withTx } from "../../src/store/db.ts";
import { expireLeases } from "../../src/store/items.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p17, tick } from "./pbi-17.steps.ts";
import { CELL_SECRET } from "./pbi-89.steps.ts";
import {
  cellServer, claim, clock, ctx as p549, itemAt, itemId, leaseRunsOut, named, setClock, startAttempt, type Cell,
} from "./pbi-549.steps.ts";

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);

/** How the fake answers GET /context: a 5xx and its JSON body. */
type Answer = { status: number; body: Record<string, unknown> };
/** A request the cell made, as the fake fetch saw it, with the status it got back. */
type Request = { method: string; path: string; status: number };

type Ctx = {
  /** The answer to GET /context, by cell name. */
  answers: Map<string, Answer>;
  /** The answer to any cell's GET /context, for the scenarios that name no cell. Null once the cell API answers normally. */
  anyCell: Answer | null;
  /** Each run's requests, by claim. */
  requests: Map<string, Request[]>;
  /** Each run's tries at GET /context, by claim. */
  contextTries: Map<string, number>;
  /** When each cell's lease ran to, as it stood once its cell was claimed, by claim. */
  leases: Map<string, Date>;
  /** What each cell's start ended with, by claim: the error it threw, or "context" when it got its context. */
  ended: Map<string, unknown>;
  /** Run detail's answer the owner read. */
  detail?: unknown;
  /** The message in it that names the request for the cell's context. */
  message?: string;
};

/** A claim's key: its run and the lease generation its token carries, since every claim of an item reuses its run. */
const key = (cell: Cell) => `${cell.runId}#${cell.generation}`;

function ctx(world: object): Ctx {
  const w = world as { pbi950?: Ctx };
  w.pbi950 ??= { answers: new Map(), anyCell: null, requests: new Map(), contextTries: new Map(), leases: new Map(), ended: new Map() };
  return w.pbi950;
}

const STAGE = "(green|red|self-review|address)";
const RESET = /\breset/i;
const ISO_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d/;
/** A text that names the request for the cell's context. */
const NAMES_CONTEXT = /GET \/context|context request|request for (?:the cell's |its |the )?context/i;

/** The answer the scenario's words describe, at the scheduler's clock for a reset time they don't give. */
function answer(world: object, words: string, reset?: string, error?: string): Answer {
  const m = /^(5\d\d)( naming GitHub's rate-limit reset time)?$/.exec(words);
  assert.ok(m, `no answer "${words}"`);
  const status = Number(m[1]);
  if (m[2]) {
    const resetAt = reset ?? new Date(clock(world).getTime() + 3_600_000).toISOString();
    return { status, body: { error: "GitHub's rate limit was reached", resetAt } };
  }
  return { status, body: { error: error ?? `the cell API failed with ${status}` } };
}

/** The answer a cell's GET /context gets from the fake, or null for the real cell API's. */
function contextAnswer(world: object, cell: Cell): Answer | null {
  const c = ctx(world);
  for (const [name, a] of c.answers) {
    const n = p549(world).cells.get(name);
    if (n && key(n) === key(cell)) return a;
  }
  return c.anyCell;
}

/** The cell's HTTP client for `cell`, over the fake fetch and the sleep that returns at once. */
async function clientFor(world: object, cell: Cell): Promise<HttpCellApi> {
  const port = ((await cellServer(world)).address() as AddressInfo).port;
  const c = ctx(world);
  const requests: Request[] = c.requests.get(key(cell)) ?? [];
  c.requests.set(key(cell), requests);
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(`/internal/cells/${encodeURIComponent(cell.runId)}`, "");
    if (method === "GET" && path === "/context") {
      c.contextTries.set(key(cell), (c.contextTries.get(key(cell)) ?? 0) + 1);
      const a = contextAnswer(world, cell);
      if (a) {
        requests.push({ method, path, status: a.status });
        return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
      }
    }
    const res = await fetch(input, init);
    requests.push({ method, path, status: res.status });
    return res;
  };
  return httpCellApi(
    { controlUrl: `http://127.0.0.1:${port}`, runId: cell.runId, runToken: runToken(CELL_SECRET, cell.runId, cell.generation), generation: cell.generation },
    { fetch: fake, sleep: async () => {}, log: () => {} },
  );
}

/** Records how far the cell's lease ran once it was claimed. */
async function noteLease(world: object, cell: Cell): Promise<void> {
  const r = await pool().query<{ lease_expires: Date | null }>("select lease_expires from item where id = $1", [itemId(world, cell.item)]);
  const expires = r.rows[0]?.lease_expires;
  assert.ok(expires, `item ${cell.item} holds no lease once claimed`);
  ctx(world).leases.set(key(cell), expires);
}

async function claimed(world: object, name: string, stage: string, cellName?: string): Promise<Cell> {
  const cell = await claim(world, name, cellName);
  const r = await pool().query<{ next_stage: string }>("select next_stage from run where id = $1", [cell.runId]);
  assert.equal(r.rows[0]?.next_stage, stage, `item ${name} was claimed at ${r.rows[0]?.next_stage}, not ${stage}`);
  await noteLease(world, cell);
  return cell;
}

/** The cell starts: it asks for its context, through the cell's own code. Its tries run out on the fake's 5xx. */
async function starts(world: object, cell: Cell): Promise<void> {
  const c = ctx(world);
  const api = await clientFor(world, cell);
  let ended: unknown = "context";
  try {
    await contextOrHandBack(api);
  } catch (e) {
    ended = e;
  }
  c.ended.set(key(cell), ended);
  assert.notEqual(ended, "context", `cell for item ${cell.item} got its context, though the cell API was to fail every request for it`);
  const tries = c.contextTries.get(key(cell)) ?? 0;
  assert.equal(tries, RETRY_WAITS_MS.length + 1, `cell for item ${cell.item} asked for its context ${tries} times, not as many times as for any call`);
}

/** Whether a cell holds item `name` now. */
async function held(world: object, name: string): Promise<boolean> {
  const r = await pool().query<{ state: string }>("select state from item where id = $1", [itemId(world, name)]);
  return r.rows[0]?.state === "InProgress";
}

// ---- claims and the cell API's answers ----

Given(re(`item "([^"]+)" is claimed at ${STAGE} and its cell "([^"]+)" is starting`), long, async function (name: string, stage: string, cellName: string) {
  await itemAt(this, name, stage);
  await claimed(this, name, stage, cellName);
});

Given(re(`item "([^"]+)" is claimed at ${STAGE} and its cell "([^"]+)" is starting, and its cell has never died before`), long,
  async function (name: string, stage: string, cellName: string) {
    await itemAt(this, name, stage);
    await claimed(this, name, stage, cellName);
  });

Given(re(`item "([^"]+)" was claimed again at ${STAGE} and its cell "([^"]+)" is starting`), long, async function (name: string, stage: string, cellName: string) {
  await claimed(this, name, stage, cellName);
});

Given(re(`item "([^"]+)" is Queued at ${STAGE}, and its cell has never died before`), long, async function (name: string, stage: string) {
  await itemAt(this, name, stage);
});

Given(re(`the cell API answers (5\\d\\d(?: naming GitHub's rate-limit reset time)?) to every request for cell "([^"]+)"'s context`), long,
  function (words: string, cellName: string) {
    ctx(this).answers.set(cellName, answer(this, words));
  });

Given(re(`the cell API answers (503 naming GitHub's rate-limit reset time) "([^"]+)" to every request for cell "([^"]+)"'s context`), long,
  function (words: string, reset: string, cellName: string) {
    ctx(this).answers.set(cellName, answer(this, words, reset));
  });

Given(re(`the cell API answers (5\\d\\d) with the error "([^"]+)" to every request for cell "([^"]+)"'s context`), long,
  function (words: string, error: string, cellName: string) {
    ctx(this).answers.set(cellName, answer(this, words, undefined, error));
  });

Given(re(`the cell API answers (5\\d\\d(?: naming GitHub's rate-limit reset time)?) to every request for a cell's context`), long, function (words: string) {
  ctx(this).anyCell = answer(this, words);
});

When("the cell API answers requests for a cell's context normally again", long, function () {
  const c = ctx(this);
  assert.ok(c.anyCell || c.answers.size > 0, "the cell API wasn't failing any request for a cell's context, so it can't answer normally again");
  c.anyCell = null;
  c.answers.clear();
  assert.equal(c.anyCell ?? c.answers.size, 0, "the cell API still fails some request for a cell's context");
});

// ---- the cell's start ----

When(re(`cell "([^"]+)"'s tries at its context (?:run|ran) out`), long, async function (cellName: string) {
  await starts(this, named(this, cellName));
});

/**
 * Claim after claim at `stage`, each cell's tries at its context running out. A claim the cell didn't hand back ends as
 * a cell that ends without reporting does: its lease runs out. A tick that starts no cell ends the loop, for the Thens.
 */
async function claimsRunOut(world: object, name: string, stage: string, n: number): Promise<void> {
  const s = p17(world);
  for (let i = 1; i <= n; i++) {
    setClock(world, new Date(clock(world).getTime() + 1_000));
    await tick(s);
    const env = s.started.find((e) => e.ITEM_ID === itemId(world, name));
    if (!env) return;
    const cell: Cell = { item: name, runId: env.RUN_ID, generation: Number(env.GENERATION) };
    p549(world).current.set(name, cell);
    p549(world).last = name;
    const r = await pool().query<{ next_stage: string }>("select next_stage from run where id = $1", [cell.runId]);
    assert.equal(r.rows[0]?.next_stage, stage, `item ${name} was claimed at ${r.rows[0]?.next_stage}, not ${stage}`);
    await noteLease(world, cell);
    await starts(world, cell);
    if (await held(world, name)) await leaseRunsOut(world, name);
  }
}

When(re(`item "([^"]+)" is claimed at ${STAGE} and its cell's tries at its context run out, (\\d+) times in a row`), long,
  async function (name: string, stage: string, n: string) {
    await claimsRunOut(this, name, stage, Number(n));
  });

Given(re(`item "([^"]+)" was claimed at ${STAGE} and its cell's tries at its context ran out, (\\d+) times in a row`), long,
  async function (name: string, stage: string, n: string) {
    await claimsRunOut(this, name, stage, Number(n));
  });

When(re(`the clock passes the end of cell "([^"]+)"'s lease and the factory checks for leases that ran out`), long, async function (cellName: string) {
  const cell = named(this, cellName);
  const lease = ctx(this).leases.get(key(cell));
  assert.ok(lease, `cell ${cellName} held no lease`);
  const at = new Date(Math.max(lease.getTime(), clock(this).getTime()) + 1_000);
  setClock(this, at);
  await withTx(pool(), (c) => expireLeases(c, at));
});

// A regression: a cell that got its context through the client as it is today, then reported nothing more.
Given("item {string} was claimed again at green and its cell read its context, then died before it started a green attempt", long, async function (name: string) {
  const cell = await claim(this, name);
  const port = ((await cellServer(this)).address() as AddressInfo).port;
  const api = httpCellApi({ controlUrl: `http://127.0.0.1:${port}`, runId: cell.runId, runToken: runToken(CELL_SECRET, cell.runId, cell.generation), generation: cell.generation });
  const context = await api.context();
  assert.equal(context.nextStage, "green", `the cell's context names the stage ${context.nextStage}`);
});

// ---- what the factory did with the claim ----

Then(re(`cell "([^"]+)" handed its claim back to the factory`), long, async function (cellName: string) {
  const cell = named(this, cellName);
  const requests = ctx(this).requests.get(key(cell)) ?? [];
  const lastTry = requests.map((r) => r.method === "GET" && r.path === "/context").lastIndexOf(true);
  const after = requests.slice(lastTry + 1);
  assert.ok(after.some((r) => r.method === "POST" && r.status >= 200 && r.status < 300),
    `cell ${cellName} sent the cell API nothing it accepted after its last try at its context: ${JSON.stringify(after)}`);
  assert.equal(await held(this, cell.item), false, `item ${cell.item} is still held by its cell, so cell ${cellName}'s claim didn't end`);
  const r = await pool().query<{ n: number }>(
    "select count(*)::int as n from event where item_id = $1 and kind = 'transition' and payload->>'from' = 'InProgress' and actor_id = $2",
    [itemId(this, cell.item), cell.runId]);
  assert.ok(r.rows[0].n > 0, `item ${cell.item} never left InProgress on a move cell ${cellName} made`);
});

Then(re(`item "([^"]+)"'s run waits to be claimed at (red|self-review|address)`), long, async function (name: string, stage: string) {
  const r = await pool().query<{ state: string; next_stage: string | null }>(
    `select i.state, r.next_stage from item i left join lateral (select next_stage from run where item_id = i.id and ended_at is null
       order by started_at desc limit 1) r on true where i.id = $1`, [itemId(this, name)]);
  assert.equal(r.rows[0].state, "Queued", `item ${name} is ${r.rows[0].state}`);
  assert.equal(r.rows[0].next_stage, stage, `item ${name}'s run resumes at ${r.rows[0].next_stage}`);
});

Then("no green attempt was recorded for item {string}", long, async function (name: string) {
  const r = await pool().query<{ n: number }>(
    "select count(*)::int as n from stage_run s join run r on r.id = s.run_id where r.item_id = $1 and s.stage_id = 'green'", [itemId(this, name)]);
  assert.equal(r.rows[0].n, 0, `item ${name} has ${r.rows[0].n} green attempts recorded`);
});

Then(re(`item "([^"]+)"'s cell has died (\\d+) times? in a row at ${STAGE}`), long, async function (name: string, n: string, stage: string) {
  // The count is settled once no cell holds the item: a claim still held could yet end in a death.
  assert.equal(await held(this, name), false, `item ${name} is still held by its cell, so its claim hasn't ended and its deaths aren't settled`);
  const r = await pool().query<{ cell_deaths: number | null; cell_death_stage: string | null }>(
    "select cell_deaths, cell_death_stage from run where item_id = $1 and ended_at is null order by started_at desc limit 1", [itemId(this, name)]);
  const run = r.rows[0];
  assert.ok(run, `item ${name} has no open run`);
  const deaths = run.cell_death_stage === stage ? (run.cell_deaths ?? 0) : 0;
  assert.equal(deaths, Number(n), `item ${name}'s cell has died ${deaths} times in a row at ${stage} (the count stands at ${run.cell_deaths} at ${run.cell_death_stage})`);
});

Then("item {string}'s move to Failed is recorded as the event {string}", long, async function (name: string, event: string) {
  const r = await pool().query<{ payload: Record<string, unknown> }>(
    "select payload from event where item_id = $1 and kind = 'transition' and payload->>'to' = 'Failed' order by at desc, id desc limit 1", [itemId(this, name)]);
  const move = r.rows[0];
  assert.ok(move, `item ${name} never moved to Failed`);
  assert.equal(move.payload.event, event, `item ${name}'s move to Failed is recorded as ${JSON.stringify(move.payload)}`);
});

Then("that cell starts a green attempt", long, async function () {
  const name = p549(this).last;
  assert.ok(name, "no cell was started");
  const id = itemId(this, name);
  const env = p17(this).started.find((e) => e.ITEM_ID === id);
  assert.ok(env, `no cell started for item ${name}`);
  const cell: Cell = { item: name, runId: env.RUN_ID, generation: Number(env.GENERATION) };
  const context = await contextOrHandBack(await clientFor(this, cell));
  assert.equal(context.nextStage, "green", `the cell's context names the stage ${context.nextStage}`);
  // What the cell engine does first with a context at green: it reports its attempt started.
  await startAttempt(this, cell, "green");
  const r = await pool().query<{ status: string }>("select status from stage_run where run_id = $1 and stage_id = 'green' and attempt = $2", [cell.runId, cell.attempt]);
  assert.equal(r.rows[0]?.status, "started", `the cell's green attempt isn't recorded as started`);
});

// ---- Run detail ----

/** Every string in `v`, however deep. */
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === "object") return Object.values(v).flatMap(strings);
  return [];
}

When("the owner reads the answer item {string}'s Run detail is built from", long, async function (name: string) {
  const detail = await itemDetail(pool(), itemId(this, name), true, clock(this), undefined, { owner: true, productOwner: true });
  assert.ok(detail, `Run detail has no answer for item ${name}`);
  ctx(this).detail = JSON.parse(JSON.stringify(detail));
});

Then("that answer shows a message for item {string} that names the request for the cell's context", function (name: string) {
  const c = ctx(this);
  assert.ok(c.detail, `nobody read item ${name}'s Run detail`);
  const found = strings(c.detail).find((s) => NAMES_CONTEXT.test(s));
  assert.ok(found, `item ${name}'s Run detail shows no message naming the request for the cell's context`);
  c.message = found;
});

function message(world: object): string {
  const m = ctx(world).message;
  assert.ok(m, "no message naming the request for the cell's context was found");
  return m;
}

Then(re(`that message names the cell API's answer (5\\d\\d)`), function (status: string) {
  assert.match(message(this), new RegExp(`\\b${status}\\b`), `the message doesn't name the cell API's answer ${status}: "${message(this)}"`);
});

Then("that message names the reset time {string}", function (reset: string) {
  const m = message(this);
  const iso = new Date(reset).toISOString();
  assert.ok(m.includes(reset) || m.includes(iso), `the message doesn't name the reset time ${reset}: "${m}"`);
});

Then("that message names the error {string}", function (error: string) {
  assert.ok(message(this).includes(error), `the message doesn't name the error "${error}": "${message(this)}"`);
});

Then("that message names no rate-limit reset time", function () {
  const m = message(this);
  assert.doesNotMatch(m, RESET, `the message names a reset: "${m}"`);
  assert.doesNotMatch(m, ISO_TIME, `the message names a time: "${m}"`);
});
