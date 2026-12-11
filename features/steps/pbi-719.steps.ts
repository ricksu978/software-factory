// Step definitions for features/pbi-719-dead-cell-exit-code-and-output-on-attempt.feature. The scenarios share PBI 4's
// test database, as PBI 239's do, and reuse its steps that read an item's attempts and Run detail.
//
// A fake cell launcher stands in for Docker. Each cell a step makes it run is a real child process, named after the
// cell, that prints the lines the step gives, to stdout or to stderr, and exits with the step's code, or stays running.
// The launcher answers `exited` from that process: its exit code and everything it printed, oldest first, or null while
// it still runs. Trimming the output to its last 100 lines is the factory's job, so the launcher hands it all over.
//
// "The sweep" is the scheduler's tick, with that launcher, at a moment after every cell's lease ran out. The WIP limit
// is 0, so the tick starts no cell and an item the sweep sends back to Queued stays there. A cell's report goes through
// the real cell API, and an attempt is closed only by the factory, never by writing the row here.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fakeBacklog, fakeRepoHost } from "../../src/adapters/fake.ts";
import { keepProcess } from "../../src/bdd/scenario-processes.ts";
import { cellApi, runToken } from "../../src/control/cell-api.ts";
import type { CellExit, Launcher } from "../../src/scheduler/launcher.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { LEASE_RAN_OUT as LEASE_MESSAGE, transitionItem } from "../../src/store/items.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { ctx as p17, newItem } from "./pbi-17.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { pageText, serveCells, stageRows } from "./pbi-140.steps.ts";

const REPO = "ricksu978/software-factory";

/** A message that says the cell's lease ran out, as PBI 239's steps read it. */
const LEASE_RAN_OUT = /\blease\b.*\b(ran out|run out|expired)\b/i;
/** Where a message gives a cell's exit code, and the code it gives. */
const EXIT_CODE = /\bexit(?:ed)?(?: with)?(?: status| code)\b\s*:?\s*(-?\d+)/i;

type Cell = { child: ChildProcess; output: string; code: number | null; done: Promise<void> };

type Ctx = {
  clock: Date;
  /** The fake launcher's cells, by execution name. */
  cells: Map<string, Cell>;
  cellServer?: Server;
};

function ctx(world: object): Ctx {
  const w = world as { pbi719?: Ctx };
  w.pbi719 ??= { clock: new Date(), cells: new Map() };
  return w.pbi719;
}

const minutesFrom = (at: Date, n: number) => new Date(at.getTime() + n * 60_000);

Before({ tags: "@pbi-719" }, function () {
  const c = ctx(this);
  p17(this).now = c.clock;
  (this as { pbi140?: unknown }).pbi140 = { clock: c.clock, logs: [], restore: [], renewals: [], origins: new Map(), steps: [] };
});

Before({ tags: "@pbi-719 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  // WIP 0: the sweep starts no cell, so an item it sends back to Queued stays there.
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 0, review_capacity = 3, usage_paused_until = null");
  await d.pool.query("insert into repo (host_adapter, url) values ('github', $1)", [`https://github.com/${REPO}`]);
  const s = p17(this);
  const host = fakeRepoHost();
  host.heads.set(REPO, "c0ffee0");
  s.backlog = fakeBacklog() as never;
  s.repoHost = host as never;
});

After({ tags: "@pbi-719", ...long }, async function () {
  const c = ctx(this);
  for (const cell of c.cells.values()) if (cell.code === null) cell.child.kill("SIGKILL");
  const control = p89(this);
  await control.close?.();
  for (const s of [control.server, c.cellServer]) {
    if (!s) continue;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

// ---- the fake cell launcher ----

/** What a fake cell does: print each line to stdout or stderr, in order, then exit with `code`, or keep running. */
type Script = { lines: { text: string; error?: boolean }[]; code: number | "running" };

/** Runs cell `name` as a child process that follows `script`. Resolves once it has exited, or printed all it will. */
async function runCell(world: object, name: string, script: Script): Promise<Cell> {
  const program = `
    const s = JSON.parse(process.argv[1]);
    (async () => {
      for (const l of s.lines) await new Promise((r) => (l.error ? process.stderr : process.stdout).write(l.text + "\\n", r));
      if (s.code === "running") { process.stdout.write("\\u0000ready\\n"); setInterval(() => {}, 60_000); }
      else process.exit(s.code);
    })();`;
  const child = spawn(process.execPath, ["-e", program, JSON.stringify(script)], { stdio: ["ignore", "pipe", "pipe"] });
  keepProcess(child);
  const cell: Cell = { child, output: "", code: null, done: Promise.resolve() };
  let ready: () => void = () => {};
  const printed = new Promise<void>((r) => (ready = r));
  const take = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (text.includes("\u0000ready\n")) ready();
    cell.output += text.replace("\u0000ready\n", "");
  };
  child.stdout!.on("data", take);
  child.stderr!.on("data", take);
  cell.done = new Promise<void>((resolve) => child.on("close", (code) => {
    cell.code = code ?? 1;
    resolve();
  }));
  ctx(world).cells.set(name, cell);
  await (script.code === "running" ? Promise.race([printed, cell.done]) : cell.done);
  if (script.code === "running") assert.equal(cell.code, null, `cell ${name} exited, though it should still be running`);
  else assert.equal(cell.code, script.code, `cell ${name} exited with ${cell.code}, not ${script.code}`);
  return cell;
}

/** The fake launcher: it starts nothing, and says how each of the scenario's cells ended, or null while it runs. */
function launcher(world: object): Launcher {
  const c = ctx(world);
  return {
    async start() {
      throw new Error("the sweep started a cell, though the WIP limit is 0");
    },
    async stop() {},
    async exited(name: string): Promise<CellExit | null> {
      const cell = c.cells.get(name);
      if (!cell || cell.code === null) return null;
      return { code: cell.code, output: cell.output };
    },
  };
}

/** The sweep: the scheduler's tick, with the fake launcher, `minutes` after the scenario's clock. */
async function sweep(world: object, minutes = 5): Promise<void> {
  const s = p17(world);
  assert.ok(s.backlog && s.repoHost, "the scenario has no fake backlog or repo host");
  const backlog = s.backlog.adapter;
  await tick({
    pool: need().pool, launcher: launcher(world), now: minutesFrom(ctx(world).clock, minutes), killFlag: false,
    repoHost: s.repoHost as never, backlogFor: () => backlog as never, secret: CELL_SECRET, controlUrl: "http://control.test:7401",
    sopVersion: "0.1.0",
  });
}

// ---- the cell API ----

/** The control plane's cell API on the shared database, reading the scenario's clock. */
async function cellServer(world: object): Promise<Server> {
  const c = ctx(world);
  if (!c.cellServer) {
    const s = p17(world);
    c.cellServer = await serveCells(cellApi({
      pool: need().pool, secret: CELL_SECRET, repoHost: s.repoHost as never, backlogFor: () => s.backlog!.adapter as never,
      stageAfter: () => null, uploadUrl: async (path) => `http://blob.test/${path}`,
      gateway: { upstream: "http://model.test", ownerToken: () => "unused" }, webToolsOf: () => [],
      now: () => c.clock,
    }));
  }
  return c.cellServer;
}

async function cellRun(cell: string): Promise<{ runId: string; generation: number; itemId: string }> {
  const r = await need().pool.query<{ run_id: string; generation: number; item_id: string }>(
    "select r.id as run_id, i.lease_generation as generation, i.id as item_id from run r join item i on i.id = r.item_id where r.execution_name = $1", [cell]);
  assert.ok(r.rowCount, `no run has the cell ${cell}`);
  return { runId: r.rows[0].run_id, generation: r.rows[0].generation, itemId: r.rows[0].item_id };
}

async function reportStage(world: object, cell: string, body: Record<string, unknown>): Promise<void> {
  const run = await cellRun(cell);
  const port = ((await cellServer(world)).address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/internal/cells/${run.runId}/stage`, {
    method: "POST",
    headers: { authorization: `Bearer ${runToken(CELL_SECRET, run.runId, run.generation)}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0, ...body }),
  });
  assert.equal(res.status, 200, `the cell API answered ${res.status}: ${await res.text()}`);
}

// ---- items and their attempts ----

/** Item `name` running in `cell`, with a lease 4 minutes from the scenario's clock, at `stage`'s attempt `n`. */
async function running(world: object, name: string, cell: string, stage: string, n: number): Promise<string> {
  const c = ctx(world);
  const pool = need().pool;
  const id = await newItem(p17(world), name, "InProgress", { owner: cell, expires: minutesFrom(c.clock, 4) });
  const run = (await pool.query<{ id: string }>(
    `insert into run (item_id, next_stage, execution_name, branch, repo_id, config_sha, sop_version)
     values ($1, $2, $3, $4, (select id from repo where url = $5), 'c0ffee0', '0.1.0') returning id`,
    [id, stage, cell, `factory/pbi-${name}-r1`, `https://github.com/${REPO}`])).rows[0].id;
  await pool.query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, $2, $3, 'started', $4)",
    [run, stage, n, minutesFrom(c.clock, -10)]);
  // PBI 16's "item {string} is in state {string}" reads its own context's items and wants a cell API up.
  const w = world as { pbi16?: { items: Map<string, string>; server?: Server } };
  w.pbi16 ??= { seen: [], items: new Map(), statuses: [], at: new Date() } as never;
  w.pbi16!.items.set(name, id);
  w.pbi16!.server = await cellServer(world);
  return run;
}

async function itemRun(world: object, name: string): Promise<string> {
  const id = p17(world).items[name];
  assert.ok(id, `no item "${name}" was created`);
  const r = await need().pool.query<{ id: string }>("select id from run where item_id = $1 order by run_number desc limit 1", [id]);
  assert.ok(r.rowCount, `item ${name} has no run`);
  return r.rows[0].id;
}

type Attempt = { status: string; message: string | null };

async function attempt(world: object, name: string, stage: string, n: number): Promise<Attempt> {
  const r = await need().pool.query<Attempt>("select status, message from stage_run where run_id = $1 and stage_id = $2 and attempt = $3",
    [await itemRun(world, name), stage, n]);
  assert.equal(r.rowCount, 1, `item ${name}'s run has no ${stage} attempt ${n}`);
  return r.rows[0];
}

async function endedAttempt(world: object, name: string, stage: string, n: number, status: string, message: string): Promise<void> {
  const c = ctx(world);
  await need().pool.query(
    "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values ($1, $2, $3, $4, $5, $6, $7)",
    [await itemRun(world, name), stage, n, status, minutesFrom(c.clock, -40), minutesFrom(c.clock, -30), message]);
}

// ---- reading a message ----

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Where `text` stands on its own in `message`, so "line 1" isn't found in "line 15". -1 when it isn't there. */
const at = (message: string, text: string) => message.search(new RegExp(`(?<![\\w])${escape(text)}(?![\\w])`));

function messageOf(a: Attempt, what: string): string {
  assert.ok(a.message, `${what} has no message`);
  return a.message;
}

function givesExitCode(message: string, code: number, what: string) {
  const m = EXIT_CODE.exec(message);
  assert.ok(m, `${what}'s message gives no exit code: "${message}"`);
  assert.equal(Number(m[1]), code, `${what}'s message gives exit code ${m[1]}: "${message}"`);
}

function holds(message: string, text: string, what: string) {
  assert.ok(at(message, text) >= 0, `${what}'s message doesn't hold "${text}": "${message}"`);
}

function holdsNot(message: string, text: string, what: string) {
  assert.equal(at(message, text), -1, `${what}'s message holds "${text}": "${message}"`);
}

const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

// ---- Givens ----

Given("item {string} is running in cell {string}, at {word} attempt {int}", long, async function (name: string, cell: string, stage: string, n: number) {
  await running(this, name, cell, stage, n);
});

Given("item {string}'s red attempt {int} failed with the message {string}", long, async function (name: string, n: number, message: string) {
  await endedAttempt(this, name, "red", n, "failed", message);
});

Given("item {string}'s green attempt {int} passed with the message {string}", long, async function (name: string, n: number, message: string) {
  await endedAttempt(this, name, "green", n, "passed", message);
});

Given("cell {string} prints {string} and exits with code {int} without reporting {word}'s attempt {int}", long,
  async function (cell: string, text: string, code: number, _stage: string, _n: number) {
    await runCell(this, cell, { lines: [{ text }], code });
  });

Given("cell {string} prints nothing and exits with code {int} without reporting {word}'s attempt {int}", long, async function (cell: string, code: number, _stage: string, _n: number) {
  await runCell(this, cell, { lines: [], code });
});

Given("cell {string} prints {string} and then prints the error {string}, and exits with code {int} without reporting {word}'s attempt {int}", long,
  async function (cell: string, first: string, error: string, code: number, _stage: string, _n: number) {
    await runCell(this, cell, { lines: [{ text: first }, { text: error, error: true }], code });
  });

Given("cell {string} prints {int} numbered lines, {string} to {string}, and exits with code {int} without reporting {word}'s attempt {int}", long,
  async function (cell: string, count: number, first: string, last: string, code: number, _stage: string, _n: number) {
    const lines = numbered(1, count);
    assert.equal(lines[0], first);
    assert.equal(lines.at(-1), last);
    await runCell(this, cell, { lines: lines.map((text) => ({ text })), code });
  });

Given("cell {string} has printed {string} and is still running", long, async function (cell: string, text: string) {
  await runCell(this, cell, { lines: [{ text }], code: "running" });
});

Given("item {string}'s cell printed {string}, exited with code {int} at green attempt {int}, and its lease ran out", long,
  async function (name: string, text: string, code: number, n: number) {
    const cell = `cell-${name.toLowerCase()}`;
    await running(this, name, cell, "green", n);
    await runCell(this, cell, { lines: [{ text }], code });
    await sweep(this);
  });

// ---- Whens ----

When("cell {string}'s lease runs out and the sweep runs", long, async function (_cell: string) {
  // Every lease ends 4 minutes after the scenario's clock, so the sweep 5 minutes after it finds them run out.
  await sweep(this);
});

When("both cells' leases run out and the sweep runs", long, async function () {
  await sweep(this);
});

/** The cell reports the attempt passed, ends its claim through `event` as its stage does, prints `text` and exits 0. */
async function reportsAndExits(world: object, cell: string, stage: string, n: number, message: string, text: string, code: number, event: "pr_opened" | "scenarios_written") {
  await reportStage(world, cell, { stageId: stage, attempt: n, status: "passed", message });
  const run = await cellRun(cell);
  await withTx(need().pool, (c) => transitionItem(c, run.itemId, event, { actor: "agent", actorId: run.runId }));
  await runCell(world, cell, { lines: [{ text }], code });
}

When("cell {string} reports review's attempt {int} as passed with the message {string}, prints {string} and exits with code {int}", long,
  async function (cell: string, n: number, message: string, text: string, code: number) {
    await reportsAndExits(this, cell, "review", n, message, text, code, "pr_opened");
  });

When("cell {string} reports specify's attempt {int} as passed with the message {string}, prints {string} and exits with code {int}", long,
  async function (cell: string, n: number, message: string, text: string, code: number) {
    await reportsAndExits(this, cell, "specify", n, message, text, code, "scenarios_written");
  });

When("the sweep runs", long, async function () {
  // After the cell's lease would have run out, so a sweep that touched a finished cell's attempts would show it.
  await sweep(this);
});

// ---- Thens ----

Then("item {string}'s {word} attempt {int}'s message gives exit code {int}", long, async function (name: string, stage: string, n: number, code: number) {
  const what = `item ${name}'s ${stage} attempt ${n}`;
  givesExitCode(messageOf(await attempt(this, name, stage, n), what), code, what);
});

Then("item {string}'s {word} attempt {int}'s message holds {string}", long, async function (name: string, stage: string, n: number, text: string) {
  const what = `item ${name}'s ${stage} attempt ${n}`;
  holds(messageOf(await attempt(this, name, stage, n), what), text, what);
});

Then("item {string}'s {word} attempt {int}'s message doesn't hold {string}", long, async function (name: string, stage: string, n: number, text: string) {
  const what = `item ${name}'s ${stage} attempt ${n}`;
  holdsNot(messageOf(await attempt(this, name, stage, n), what), text, what);
});

Then("item {string}'s {word} attempt {int}'s message gives exit code {int} and holds {string}", long,
  async function (name: string, stage: string, n: number, code: number, text: string) {
    const what = `item ${name}'s ${stage} attempt ${n}`;
    const message = messageOf(await attempt(this, name, stage, n), what);
    givesExitCode(message, code, what);
    holds(message, text, what);
  });

Then("item {string}'s {word} attempt {int}'s message holds {string} to {string}, in order", long,
  async function (name: string, stage: string, n: number, first: string, last: string) {
    const what = `item ${name}'s ${stage} attempt ${n}`;
    const message = messageOf(await attempt(this, name, stage, n), what);
    const from = Number(/\d+$/.exec(first)![0]);
    const to = Number(/\d+$/.exec(last)![0]);
    let prev = -1;
    for (const line of numbered(from, to)) {
      const i = at(message, line);
      assert.ok(i >= 0, `${what}'s message doesn't hold "${line}": "${message}"`);
      assert.ok(i > prev, `${what}'s message holds "${line}" out of order`);
      prev = i;
    }
  });

Then("item {string}'s {word} attempt {int}'s message holds none of {string} to {string}", long,
  async function (name: string, stage: string, n: number, first: string, last: string) {
    const what = `item ${name}'s ${stage} attempt ${n}`;
    const message = messageOf(await attempt(this, name, stage, n), what);
    for (const line of numbered(Number(/\d+$/.exec(first)![0]), Number(/\d+$/.exec(last)![0]))) holdsNot(message, line, what);
  });

Then("item {string}'s {word} attempt {int}'s message says only that the cell's lease ran out", long, async function (name: string, stage: string, n: number) {
  const what = `item ${name}'s ${stage} attempt ${n}`;
  const message = messageOf(await attempt(this, name, stage, n), what);
  assert.match(message, LEASE_RAN_OUT, `${what}'s message doesn't say the cell's lease ran out: "${message}"`);
  assert.equal(message, LEASE_MESSAGE, `${what}'s message says more than that the cell's lease ran out`);
});

Then("item {string}'s {word} attempt {int}'s message gives no exit code", long, async function (name: string, stage: string, n: number) {
  const a = await attempt(this, name, stage, n);
  assert.doesNotMatch(a.message ?? "", EXIT_CODE, `item ${name}'s ${stage} attempt ${n}'s message gives an exit code: "${a.message}"`);
});

Then("item {string}'s {word} attempt {int} is still recorded as {word}, with the message {string}", long,
  async function (name: string, stage: string, n: number, status: string, message: string) {
    const a = await attempt(this, name, stage, n);
    assert.equal(a.status, status, `item ${name}'s ${stage} attempt ${n} is recorded as ${a.status}`);
    assert.equal(a.message, message, `item ${name}'s ${stage} attempt ${n}'s message`);
  });

// ---- Run detail ----

function notes(world: object, stage: string, n: number): string {
  const control = p89(world);
  assert.equal(control.status, 200, "Run detail didn't open");
  const row = stageRows(control.html!).find((r) => r.stage === stage && r.attempt === n);
  assert.ok(row, `Run detail has no ${stage} attempt ${n}`);
  return pageText(row.notes);
}

Then("green's attempt {int}'s message shows exit code {int}", function (n: number, code: number) {
  givesExitCode(notes(this, "green", n), code, `green's attempt ${n} on Run detail`);
});

Then("green's attempt {int}'s message shows {string}", function (n: number, text: string) {
  holds(notes(this, "green", n), text, `green's attempt ${n} on Run detail`);
});
