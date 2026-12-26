// Step definitions for features/pbi-549-cell-dies-three-times-goes-to-failed.feature.
//
// The item scenarios share PBI 4's test database and PBI 17's scheduler harness: PBI 17's Background step sets the
// database up, its "the scheduler ticks" claims, its "item {string} is {string}" reads the state, and PBI 157's "no
// cell starts for item" reads what the tick started. PBI 239's "green allows {int} retries" sets green's retries.
//
// Every claim is the real scheduler's tick, and every cell's report goes through the real cell API, on the scheduler's
// clock (PBI 17's `now`). A cell "dies" by reporting nothing more: the scenario moves the clock past the cell's lease
// and the factory finds the lease has run out through the real expireLeases. A restart being prepared and a drain are
// the factory's own overrides, set while the cell wraps up and cleared once its claim has ended, so the next tick claims
// the item again. Nothing writes an item's state or an attempt here except the factory's own code, apart from the
// passed stages before the one an item starts at and the reviewer's changes, which the poller's move makes.
//
// The Floor scenarios run PBI 89's control plane, set up as PBI 337's are, with PBI 265's numbered items and PBI 430's
// way of reading Floor's lists. Their item is claimed by the real claimNext and its lease found run out by the real
// expireLeases, three times, each claim with a started attempt at the stage.
//
// The contract these steps set up, which the code reads:
// - An item that goes to Failed this way does so through a transition to Failed whose payload names the stage, as a
//   value of its own, such as `stageId: "green"`.
// - Floor's "Failed" row for it says its cell "died three times" (or "died 3 times") and names the stage.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSop, stageAfter } from "../../src/config/sop.ts";
import { cellApi, runToken } from "../../src/control/cell-api.ts";
import { withTx } from "../../src/store/db.ts";
import { claimNext, expireLeases, LEASE_EXPIRY_MS, transitionItem } from "../../src/store/items.ts";
import { setOverride } from "../../src/store/overrides.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { ctx as p17, newItem, tick } from "./pbi-17.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { serveCells } from "./pbi-140.steps.ts";
import { fetchPage, inState, newItem as numberedItem, openRun } from "./pbi-265.steps.ts";
import { section } from "./pbi-279.steps.ts";
import { ctx as p430, floorOf, rowFor, titled, type Row } from "./pbi-430.steps.ts";

const REPO = "ricksu978/software-factory";
const SOP_TEXT = readFileSync(join(process.cwd(), "sop/default.yml"), "utf8");
const SOP = loadSop(SOP_TEXT);
/** The stages a run passes through, in order. Sign-off is the owner's, not a cell's, so no attempt is recorded for it. */
const STAGES: string[] = SOP.stages.map((s): string => s.id).filter((id) => id !== "sign-off");
/** Stages a run reaches only once its PR is open. */
const PR_STAGES = new Set(["pr-review", "address"]);
const PR = 57;

/** A message that says the cell's lease ran out, as PBI 239 words it. */
const LEASE_RAN_OUT = /\blease\b.*\b(ran out|run out|expired)\b/i;
/** What Floor's "Failed" row says of an item whose cell died three times in a row at one stage. */
const DIED_THREE = /\bdied (three|3) times\b/i;
const FAILED = "Failed";

const re = (s: string) => new RegExp(`^${s}$`);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The stage named as a word of its own, so "red" isn't read in "Failed" or "self-review" in "review". */
const naming = (stage: string) => new RegExp(`(^|[^\\w-])${escape(stage)}([^\\w-]|$)`, "i");

/** A cell the scheduler started: its run and the generation its token carries, and the attempt it last started. */
export type Cell = { item: string; runId: string; generation: number; stage?: string; attempt?: number };

type Ctx = {
  /** Cells the feature names, by name. */
  cells: Map<string, Cell>;
  /** Each item's latest cell. */
  current: Map<string, Cell>;
  /** The item whose cell was claimed last. */
  last?: string;
  cellServer?: Server;
  /** The stage each Floor item's cell died at. */
  floorStage: Map<string, string>;
  floor: boolean;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi549?: Ctx };
  w.pbi549 ??= { cells: new Map(), current: new Map(), floorStage: new Map(), floor: false };
  return w.pbi549;
}

const pool = () => need().pool;

/** The scheduler's clock, which the cell API reads too. */
export function clock(world: object): Date {
  const s = p17(world);
  s.now ??= new Date();
  return s.now;
}

export function setClock(world: object, at: Date): void {
  p17(world).now = at;
}

const CONTROL_PLANE = "the control plane is running with a fake board";

// #950's scenarios claim, renew and expire leases through these same helpers, so they share the setup.
Before({ tags: "@pbi-549 or @pbi-950", ...long }, async function ({ pickle }) {
  setClock(this, new Date());
  // PBI 239's "green allows {int} retries" keeps the setting in PBI 140's context.
  const w = this as { pbi140?: unknown };
  w.pbi140 ??= { clock: clock(this), logs: [], restore: [], renewals: [], origins: new Map(), steps: [] };
  const floor = pickle.steps.some((s) => s.text === CONTROL_PLANE);
  ctx(this).floor = floor;
  if (!floor) return;
  // As PBI 337's scenarios set Floor up.
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  const x = this as Record<string, unknown>;
  p430(this).start = Date.now();
  p89(this).runTick = async (once) => {
    await once();
  };
  x.itemIs = (name: string, state: string) => inState(this, name, state);
  x.extByName = true;
  x.finishKeepsSlotFree = true;
  x.floorTree = () => floorOf(this).root;
  x.controlEnv = { ...process.env };
  p17(this).ticked = true;
  x.openFloor = async () => {
    const c = p89(this);
    p430(this).spa = undefined;
    c.html = await fetchPage(this, "/", c.login!, "UTC");
    c.status = 200;
  };
});

After({ tags: "@pbi-549 or @pbi-950", ...long }, async function () {
  const c = ctx(this);
  const servers = [c.cellServer];
  if (c.floor) {
    const control = p89(this);
    await control.close?.();
    servers.push(control.server);
  }
  for (const s of servers) {
    if (!s) continue;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

// ---- the factory's side: the scheduler, the cell API and lease expiry ----

/** The control plane's cell API on the shared database, on the scheduler's clock. */
export async function cellServer(world: object): Promise<Server> {
  const c = ctx(world);
  if (!c.cellServer) {
    const s = p17(world);
    c.cellServer = await serveCells(cellApi({
      pool: pool(), secret: CELL_SECRET, repoHost: s.repoHost as never, backlogFor: () => s.backlog!.adapter as never,
      stageAfter: (_version, stageId) => stageAfter(SOP, stageId), uploadUrl: async (path) => `http://blob.test/${path}`,
      gateway: { upstream: "http://model.test", ownerToken: () => "unused" }, webToolsOf: () => [],
      now: () => clock(world),
    }));
  }
  return c.cellServer;
}

/** A cell's call to the cell API, which must succeed. */
async function call(world: object, cell: Cell, route: string, body: Record<string, unknown>): Promise<void> {
  const port = ((await cellServer(world)).address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/internal/cells/${cell.runId}/${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${runToken(CELL_SECRET, cell.runId, cell.generation)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `the cell API answered POST /${route} ${JSON.stringify(body)} with ${res.status}: ${text}`);
}

async function report(world: object, cell: Cell, stage: string, attempt: number, status: string, message?: string): Promise<void> {
  await call(world, cell, "stage", {
    stageId: stage, attempt, status, model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0,
    ...(message === undefined ? {} : { message }),
  });
}

/** The cell starts the stage's next attempt. */
export async function startAttempt(world: object, cell: Cell, stage: string): Promise<void> {
  const r = await pool().query<{ n: number }>("select coalesce(max(attempt), 0)::int + 1 as n from stage_run where run_id = $1 and stage_id = $2", [cell.runId, stage]);
  cell.stage = stage;
  cell.attempt = r.rows[0].n;
  await report(world, cell, stage, cell.attempt, "started");
}

/** The cell's open attempt ends as `status`. */
async function endAttempt(world: object, cell: Cell, status: "passed" | "failed" | "stopped", message?: string): Promise<void> {
  assert.ok(cell.stage && cell.attempt, "the cell started no attempt");
  await report(world, cell, cell.stage, cell.attempt, status, message);
}

async function passStage(world: object, cell: Cell, stage: string): Promise<void> {
  await startAttempt(world, cell, stage);
  await endAttempt(world, cell, "passed");
}

export function itemId(world: object, name: string): string {
  const id = p17(world).items[name];
  assert.ok(id, `no item "${name}" was set up`);
  return id;
}

/** Item `name`, Queued with an open run at `stage`, every stage before it passed. */
export async function itemAt(world: object, name: string, stage: string): Promise<void> {
  assert.ok(STAGES.includes(stage), `"${stage}" isn't a stage of the SOP`);
  const id = await newItem(p17(world), name, "Queued");
  const pr = PR_STAGES.has(stage);
  const run = (await pool().query<{ id: string }>(
    `insert into run (item_id, next_stage, branch, repo_id, config_sha, sop_version, pr_number, pr_url)
     values ($1, $2, $3, (select id from repo where url = $4), 'c0ffee0', '0.1.0', $5, $6) returning id`,
    [id, stage, `factory/pbi-${name}-r1`, `https://github.com/${REPO}`, pr ? PR : null, pr ? `https://github.com/${REPO}/pull/${PR}` : null])).rows[0].id;
  const start = new Date(clock(world).getTime() - 3 * 3_600_000);
  for (const [i, earlier] of STAGES.slice(0, STAGES.indexOf(stage)).entries()) {
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at) values ($1, $2, 1, 'passed', $3, $4)",
      [run, earlier, new Date(start.getTime() + i * 300_000), new Date(start.getTime() + i * 300_000 + 240_000)]);
  }
}

/** Sets the item up at `stage` unless an earlier step did. */
export async function ensureItem(world: object, name: string, stage: string): Promise<void> {
  if (!p17(world).items[name]) await itemAt(world, name, stage);
}

/** The scheduler ticks a second on and starts a cell for the item. */
export async function claim(world: object, name: string, cellName?: string): Promise<Cell> {
  const id = itemId(world, name);
  setClock(world, new Date(clock(world).getTime() + 1_000));
  const s = p17(world);
  await tick(s);
  const env = s.started.find((e) => e.ITEM_ID === id);
  assert.ok(env, `the scheduler started no cell for item ${name}`);
  const cell: Cell = { item: name, runId: env.RUN_ID, generation: Number(env.GENERATION) };
  const c = ctx(world);
  c.current.set(name, cell);
  c.last = name;
  if (cellName) c.cells.set(cellName, cell);
  return cell;
}

export function current(world: object, name: string): Cell {
  const cell = ctx(world).current.get(name);
  assert.ok(cell, `no cell was started for item ${name}`);
  return cell;
}

export function named(world: object, cellName: string): Cell {
  const cell = ctx(world).cells.get(cellName);
  assert.ok(cell, `no cell "${cellName}" was started`);
  return cell;
}

/** The cell has died: the clock moves past its lease, and the factory finds the lease has run out. */
export async function leaseRunsOut(world: object, name: string): Promise<void> {
  const r = await pool().query<{ lease_expires: Date | null }>("select lease_expires from item where id = $1", [itemId(world, name)]);
  const expires = r.rows[0]?.lease_expires;
  assert.ok(expires, `item ${name} holds no lease`);
  const at = new Date(Math.max(expires.getTime(), clock(world).getTime()) + 1_000);
  setClock(world, at);
  await withTx(pool(), (c) => expireLeases(c, at));
}

/** The scheduler claims the item again, its cell starts an attempt at `stage`, dies, and the lease runs out. */
export async function diesAt(world: object, name: string, stage: string, cellName?: string): Promise<void> {
  const cell = await claim(world, name, cellName);
  await startAttempt(world, cell, stage);
  await leaseRunsOut(world, name);
}

// ---- the item's deaths ----

Given(re(`item "([^"]+)"'s cell died at ([a-z-]+) and its lease ran out, (\\d+) times? in a row`), long, async function (name: string, stage: string, n: string) {
  await ensureItem(this, name, stage);
  for (let i = 0; i < Number(n); i++) await diesAt(this, name, stage);
});

Given(re(`item "([^"]+)"'s cell died at ([a-z-]+) and its lease ran out, (\\d+) times?`), long, async function (name: string, stage: string, n: string) {
  await ensureItem(this, name, stage);
  for (let i = 0; i < Number(n); i++) await diesAt(this, name, stage);
});

Given("item {string} is running in cell {string} at green, and its cell has never died before", long, async function (name: string, cellName: string) {
  await itemAt(this, name, "green");
  const cell = await claim(this, name, cellName);
  await startAttempt(this, cell, "green");
});

Given(re(`item "([^"]+)" was claimed again and is running in cell "([^"]+)" at ([a-z-]+)`), long, async function (name: string, cellName: string, stage: string) {
  const cell = await claim(this, name, cellName);
  await startAttempt(this, cell, stage);
});

Given("item {string} was claimed again at green and its cell died before it started a green attempt", long, async function (name: string) {
  await claim(this, name);
});

Given("item {string} was claimed again at green", long, async function (name: string) {
  await claim(this, name);
});

Given("item {string} was claimed again, red passed, and its cell died at green and its lease ran out", long, async function (name: string) {
  const cell = await claim(this, name);
  await passStage(this, cell, "red");
  await startAttempt(this, cell, "green");
  await leaseRunsOut(this, name);
});

Given("item {string} was claimed again and its green attempt passed", long, async function (name: string) {
  const cell = await claim(this, name);
  await passStage(this, cell, "green");
});

Given("item {string} was claimed again and its address attempt passed, so its PR is in review", long, async function (name: string) {
  const cell = await claim(this, name);
  await passStage(this, cell, "address");
  // The address cell hands the item back to review, as the cell engine does once address passes.
  await call(this, cell, "transition", { event: "pr_opened", prNumber: PR });
});

Given("the PR's reviewer asked for changes, so item {string} waits to be claimed at address", long, async function (name: string) {
  const id = itemId(this, name);
  // The poller's move on a review asking for changes.
  await withTx(pool(), async (c) => {
    await transitionItem(c, id, "changes_requested", { actor: "system", actorId: "poller" });
    await c.query("update run set next_stage = 'address' where item_id = $1 and ended_at is null", [id]);
  });
});

When(re(`cell "([^"]+)" dies at ([a-z-]+) and the factory finds its lease has run out`), long, async function (cellName: string, _stage: string) {
  await leaseRunsOut(this, named(this, cellName).item);
});

When("the factory finds that cell's lease has run out", long, async function () {
  const last = ctx(this).last;
  assert.ok(last, "no cell was started");
  await leaseRunsOut(this, last);
});

When(re(`item "([^"]+)"'s cell dies at ([a-z-]+) and its lease runs out`), long, async function (name: string, stage: string) {
  await startAttempt(this, current(this, name), stage);
  await leaseRunsOut(this, name);
});

When(re(`item "([^"]+)" is claimed again at ([a-z-]+), and its cell dies at ([a-z-]+) and its lease runs out`), long, async function (name: string, _at: string, stage: string) {
  await diesAt(this, name, stage);
});

When("cell {string}'s green attempt fails its checks, with retries left", long, async function (cellName: string) {
  await endAttempt(this, named(this, cellName), "failed", "2 scenarios still fail");
});

When("cell {string} dies at green during its next green attempt and the factory finds its lease has run out", long, async function (cellName: string) {
  const cell = named(this, cellName);
  await startAttempt(this, cell, "green");
  await leaseRunsOut(this, cell.item);
});

// ---- claims a restart or a drain ended ----

async function operatorId(world: object): Promise<string> {
  const id = p17(world).operator;
  assert.ok(id, "no operator was set up");
  return id;
}

/** Runs `wrapUp` while the factory override `kind` stands, and clears it once the cell's claim has ended. */
async function under(world: object, kind: "restart" | "drain", wrapUp: () => Promise<void>): Promise<void> {
  await setOverride(pool(), { scope: "factory", targetId: null, kind, reason: `scenario: ${kind}`, createdBy: await operatorId(world), expiresAt: null });
  try {
    await wrapUp();
  } finally {
    await pool().query("update override set cleared_at = now() where scope = 'factory' and kind = $1 and cleared_at is null", [kind]);
  }
}

const ENDINGS: Record<string, { at: string; end: (world: object, name: string) => Promise<void> }> = {
  "a restart was being prepared and its cell stopped its green attempt": {
    at: "green",
    end: async (world, name) => {
      const cell = await claim(world, name);
      await startAttempt(world, cell, "green");
      await under(world, "restart", () => endAttempt(world, cell, "stopped"));
    },
  },
  "a restart was being prepared and its cell ended at the boundary after red": {
    at: "red",
    end: async (world, name) => {
      const cell = await claim(world, name);
      await passStage(world, cell, "red");
      await under(world, "restart", () => call(world, cell, "release", {}));
    },
  },
  "the factory was draining and its cell ended at the boundary after red": {
    at: "red",
    end: async (world, name) => {
      const cell = await claim(world, name);
      await passStage(world, cell, "red");
      await under(world, "drain", () => call(world, cell, "release", {}));
    },
  },
  "the factory was draining and its cell's green attempt failed": {
    at: "green",
    end: async (world, name) => {
      const cell = await claim(world, name);
      await startAttempt(world, cell, "green");
      await under(world, "drain", async () => {
        await endAttempt(world, cell, "failed", "2 scenarios still fail");
        await call(world, cell, "release", {});
      });
    },
  },
};

Given(re(`item "([^"]+)"'s claim at green ended because (.+?)(?:, (\\d+) times in a row)?`), long, async function (name: string, ending: string, n?: string) {
  const e = ENDINGS[ending];
  assert.ok(e, `no way for a claim to end "${ending}"`);
  await ensureItem(this, name, e.at);
  for (let i = 0; i < Number(n ?? 1); i++) await e.end(this, name);
});

// ---- what the factory did with the item ----

export async function itemRun(world: object, name: string): Promise<{ state: string; next_stage: string | null }> {
  const r = await pool().query<{ state: string; next_stage: string | null }>(
    `select i.state, r.next_stage from item i left join lateral (select next_stage from run where item_id = i.id and ended_at is null
       order by started_at desc limit 1) r on true where i.id = $1`, [itemId(world, name)]);
  return r.rows[0];
}

Then("item {string}'s run waits to be claimed at green", long, async function (name: string) {
  const r = await itemRun(this, name);
  assert.equal(r.state, "Queued", `item ${name} is ${r.state}`);
  assert.equal(r.next_stage, "green", `item ${name}'s run resumes at ${r.next_stage}`);
});

Then("item {string}'s run is no longer waiting to be claimed at green", long, async function (name: string) {
  const r = await itemRun(this, name);
  assert.ok(!(r.state === "Queued" && r.next_stage === "green"), `item ${name} is Queued, its run waiting to be claimed at green`);
});

Then("cell {string}'s green attempt is recorded as stopped, with a message saying the cell's lease ran out", long, async function (cellName: string) {
  const cell = named(this, cellName);
  assert.equal(cell.stage, "green", `cell ${cellName} started no green attempt`);
  const r = await pool().query<{ status: string; message: string | null }>(
    "select status, message from stage_run where run_id = $1 and stage_id = 'green' and attempt = $2", [cell.runId, cell.attempt]);
  const a = r.rows[0];
  assert.ok(a, `cell ${cellName}'s green attempt ${cell.attempt} isn't recorded`);
  assert.equal(a.status, "stopped", `cell ${cellName}'s green attempt is recorded as ${a.status}`);
  assert.match(a.message ?? "", LEASE_RAN_OUT, `cell ${cellName}'s green attempt's message doesn't say the cell's lease ran out: "${a.message}"`);
});

Then("a cell starts for item {string} at green", long, async function (name: string) {
  const id = itemId(this, name);
  const env = p17(this).started.find((e) => e.ITEM_ID === id);
  assert.ok(env, `no cell started for item ${name}`);
  const r = await pool().query<{ next_stage: string }>("select next_stage from run where id = $1", [env.RUN_ID]);
  assert.equal(r.rows[0]?.next_stage, "green", `the cell for item ${name} starts at ${r.rows[0]?.next_stage}`);
});

Then("item {string}'s move to Failed names the stage {string}", long, async function (name: string, stage: string) {
  const r = await pool().query<{ payload: Record<string, unknown> }>(
    "select payload from event where item_id = $1 and kind = 'transition' and payload->>'to' = 'Failed' order by at desc, id desc limit 1", [itemId(this, name)]);
  const move = r.rows[0];
  assert.ok(move, `item ${name} never moved to Failed`);
  const values = Object.entries(move.payload).filter(([k]) => k !== "from" && k !== "to" && k !== "event").map(([, v]) => v);
  assert.ok(values.includes(stage), `item ${name}'s move to Failed doesn't name the stage "${stage}": ${JSON.stringify(move.payload)}`);
});

// ---- Floor ----

Given(re(`item ([0-9]+) "([^"]+)" went to Failed because its cell died at ([a-z-]+) and its lease ran out, 3 times in a row`), long,
  async function (n: string, title: string, stage: string) {
    const id = await numberedItem(this, n, "Queued");
    await openRun(id, stage);
    await titled(this, n, title);
    ctx(this).floorStage.set(n, stage);
    const run = (await pool().query<{ id: string }>("select id from run where item_id = $1", [id])).rows[0].id;
    const start = p430(this).start - 3 * 3_600_000;
    for (let i = 0; i < 3; i++) {
      const at = new Date(start + i * 1_800_000);
      await withTx(pool(), async (c) => {
        const claimed = await claimNext(c, `cell-${i + 1}`, at);
        assert.equal(claimed?.itemId, id, `item ${n} wasn't claimed`);
        await c.query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, $2, $3, 'started', $4)", [run, stage, i + 1, at]);
      });
      await withTx(pool(), (c) => expireLeases(c, new Date(at.getTime() + LEASE_EXPIRY_MS + 1_000)));
    }
  });

function failedRow(world: object, n: string): Row {
  section(floorOf(world).root, FAILED);
  return rowFor(world, FAILED, n);
}

function saysDiedAt(world: object, n: string, stage: string): void {
  const r = failedRow(world, n);
  assert.match(r.text, DIED_THREE, `item ${n}'s row in "${FAILED}" doesn't say its cell died three times: ${r.text}`);
  assert.match(r.text, naming(stage), `item ${n}'s row in "${FAILED}" doesn't name the stage "${stage}": ${r.text}`);
}

Then(re(`item ([0-9]+)'s row in "Failed" names the stage "([^"]+)"`), function (n: string, stage: string) {
  const r = failedRow(this, n);
  assert.match(r.text, naming(stage), `item ${n}'s row in "${FAILED}" doesn't name the stage "${stage}": ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in "Failed" says its cell died three times at that stage`), function (n: string) {
  const stage = ctx(this).floorStage.get(n);
  assert.ok(stage, `item ${n}'s cell never died`);
  saysDiedAt(this, n, stage);
});

Then(re(`item ([0-9]+)'s row in "Failed" says its cell died three times at the stage "([^"]+)"`), function (n: string, stage: string) {
  saysDiedAt(this, n, stage);
});

Then(re(`item ([0-9]+)'s row in "Failed" doesn't say its cell died three times`), function (n: string) {
  const r = failedRow(this, n);
  assert.doesNotMatch(r.text, DIED_THREE, `item ${n}'s row in "${FAILED}" says its cell died three times: ${r.text}`);
});
