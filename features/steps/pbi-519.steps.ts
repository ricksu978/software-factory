// Step definitions for features/pbi-519-cell-memory-and-process-cap.feature.
//
// The untagged @ac-1 scenarios run the worker's real Docker launcher, dockerLauncher, against a stand-in for the
// `docker` command that records each call and answers `docker run` with a container ID. Each cell's caps are read from
// the arguments it was started with: `--memory` (or `-m`), `--memory-swap` and `--pids-limit`. A cell with no
// `--memory-swap` gets Docker's default, swap as large again as its memory, so it counts as using swap past its cap.
//
// The @ac-3 @db scenarios set up each item, InProgress, on PBI 4's shared test database, start its cell through that
// same launcher and record the container ID as its run's execution name, as the scheduler does. Then they hand the
// worker's cell watch, cellCapWatch (src/worker/cell-caps.ts), what Docker reports about each cell, in the shape
// `docker events --format '{{json .}}'` prints it, and read what the watch logged:
//   - a cell at its memory cap: `oom`, then `die` with exit code 137;
//   - a cell at its process cap: `pids-max`, its pids cgroup refusing a fork, which Docker has no event for;
//   - a cell that finishes on its own: `die` with exit code 0;
//   - an operator's stop override: the launcher's `docker stop`, then `kill` 15, `die` 143 and `stop`;
//   - the kill switch: the launcher's `docker stop` of a cell that ignores SIGTERM, so `kill` 15, `kill` 9, `die` 137
//     and `stop`. Its exit code is the one an OOM kill leaves, so only the `oom` event tells the two apart.
//
// The @regression scenario is PBI 239's: its Givens set up the leased item and its run, PBI 9's "leases expire at"
// runs the real expireLeases, and PBI 239's Then reads the attempt. Only the Given naming the memory cap is here.
//
// The @local scenarios need Docker, `aspire run` (PBI 6's step) and the image factory-cell:local. Each cell is started
// by the real dockerLauncher, with every argument it chooses, caps included, except that it is kept after it exits so
// its state can be read, and it runs a script of the scenario's in place of the cell's own command. A script that takes
// memory or starts processes waits until the scenario has read the cell's caps, and stops at twice each cap, so a run
// before this item's change, with no cap, never takes the VM down: it takes nothing at all.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { STAGE_IDS } from "../../src/config/sop.ts";
import { dockerLauncher, EGRESS, type Launcher, type Run } from "../../src/scheduler/launcher.ts";
import { PINNED_KEYCLOAK } from "../../src/store/keycloak-owner.ts";
import { cellCapWatch, dockerCellEvents, type CellCapWatch, type CellEvent } from "../../src/worker/cell-caps.ts";
import { ctx as p8, long, need, testDb } from "./pbi-8.steps.ts";

const IMAGE = "factory-cell:local";
// No cell here reaches the cell API: a stand-in answers `docker run`, and a @local cell runs a script of the
// scenario's. So the address has no port, which PBI 390's fixed port check would count as a connect.
const CONTROL_URL = "http://host.docker.internal";
const REPO_URL = "https://github.com/ricksu978/software-factory.git";
/** A full BDD run in a cell takes a while. */
const SUITE = { timeout: 3 * 60 * 60_000 };
const execFileAsync = promisify(execFile);

type Caps = { memory: number | null; swap: number | null; pids: number | null };
type Cell = { item: string; itemId: string; id: string };
type Sample = { memory: number; pids: number };

type Ctx = {
  local: boolean;
  /** Every `docker` call the stand-in answered, in order. */
  calls: string[][];
  launcher?: Launcher;
  /** Each cell's `docker run` arguments, in the order the cells started. */
  starts: string[][];
  /** The arguments of a fresh cell, started beside a resumed one to compare their caps. */
  fresh?: string[];
  sourceId?: string;
  cells: Map<string, Cell>;
  watch?: CellCapWatch;
  logs: string[];
  /** @local: every container a scenario started, removed once it ends. */
  containers: string[];
  abort?: AbortController;
  watching?: Promise<void>;
  /** @local: the cell a scenario's Thens are about, and what was sampled of it while it ran. */
  subject?: string;
  samples: Sample[];
  first?: string;
  refused?: { status: number | null; out: string };
  /** @local: the exit code of the BDD run, read from the cell. */
  bddExit?: number | null;
  reportBytes?: number;
};

function ctx(world: object): Ctx {
  const w = world as { pbi519?: Ctx };
  w.pbi519 ??= { local: false, calls: [], starts: [], cells: new Map(), logs: [], containers: [], samples: [] };
  return w.pbi519;
}

// ---- caps, read from `docker run` arguments ----

/** "2g" is 2 GiB, "512m" 512 MiB, "1048576" that many bytes, as Docker reads them. "-1" is no limit. */
function bytes(text: string): number | null {
  const m = /^(-?\d+(?:\.\d+)?)\s*([bkmg]?)b?$/i.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 0) return -1;
  const unit = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase() as "" | "b" | "k" | "m" | "g"];
  return Math.round(n * unit);
}

/** The value of the first of `names` in `args`, given as `--name value` or `--name=value`. */
function option(args: string[], names: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n && i + 1 < args.length) return args[i + 1];
      if (args[i].startsWith(`${n}=`)) return args[i].slice(n.length + 1);
    }
  }
  return null;
}

/** The `docker run` options before the image, so a script's own arguments are never read as caps. */
function runOptions(args: string[], image = IMAGE): string[] {
  const at = args.lastIndexOf(image);
  return at < 0 ? args : args.slice(0, at);
}

function capsOf(args: string[]): Caps {
  const opts = runOptions(args);
  const mem = option(opts, ["--memory", "-m"]);
  const swap = option(opts, ["--memory-swap"]);
  const pids = option(opts, ["--pids-limit"]);
  return { memory: mem === null ? null : bytes(mem), swap: swap === null ? null : bytes(swap), pids: pids === null ? null : Number(pids) };
}

function assertMemoryCap(c: Caps, what: string) {
  assert.ok(c.memory !== null && c.memory > 0, `${what} was started with no memory cap (no --memory)`);
}

function assertProcessCap(c: Caps, what: string) {
  assert.ok(c.pids !== null && Number.isInteger(c.pids) && c.pids > 0, `${what} was started with no process cap (no --pids-limit)`);
}

function startsOf(c: Ctx, n: number): string[][] {
  assert.equal(c.starts.length, n, `the worker started ${c.starts.length} cells, not ${n}`);
  return c.starts;
}

// ---- the stand-in for `docker` and the cells it starts ----

const containerId = () => randomBytes(32).toString("hex");

function fakeDocker(c: Ctx): Run {
  return async (file, args) => {
    assert.equal(file, "docker");
    c.calls.push([...args]);
    if (args[0] === "run") {
      c.starts.push([...args]);
      return { stdout: `${containerId()}\n` };
    }
    return { stdout: "" };
  };
}

function cellEnv(itemId: string, resumeFrom: string = STAGE_IDS[0]): Record<string, string> {
  return { RUN_ID: randomUUID(), ITEM_ID: itemId, GENERATION: "1", RUN_TOKEN: randomBytes(16).toString("hex"), CONTROL_URL, RESUME_FROM: resumeFrom };
}

function launcherOf(c: Ctx): Launcher {
  assert.ok(c.launcher, "the worker wasn't set to start cells in Docker");
  return c.launcher;
}

function logged(c: Ctx): Pick<Console, "log" | "warn" | "error"> {
  const line = (...args: unknown[]) => void c.logs.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  return { log: line, warn: line, error: line };
}

function watchOf(world: object): CellCapWatch {
  const c = ctx(world);
  c.watch ??= cellCapWatch({ pool: need().pool, log: logged(c) });
  return c.watch;
}

function event(id: string, action: string, attributes: Record<string, string> = {}): CellEvent {
  return { Type: "container", Action: action, Actor: { ID: id, Attributes: { image: IMAGE, ...attributes } } };
}

function cellOf(c: Ctx, item: string): Cell {
  const cell = c.cells.get(item);
  assert.ok(cell, `item "${item}" has no cell running`);
  return cell;
}

async function see(world: object, item: string, events: CellEvent[]) {
  const w = watchOf(world);
  const id = cellOf(ctx(world), item).id;
  for (const e of events) await w.see({ ...e, Actor: { ...e.Actor, ID: id } });
}

/** Sets up item `item`, InProgress, and starts its cell, its container ID recorded as its run's execution name. */
async function runningItem(world: object, item: string) {
  const c = ctx(world);
  const db = await testDb();
  assert.ok(db, "src/store/test-db.ts doesn't exist");
  if (!c.sourceId) {
    c.sourceId = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id")).rows[0].id;
  }
  const itemId = (await db.pool.query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, lease_generation, lease_owner, lease_expires)
     values ($1, $2, $3, 'InProgress', 1, 'pending', now() + interval '5 minutes') returning id`,
    [c.sourceId, item, `PBI ${item}`],
  )).rows[0].id;
  // A @local scenario with no launcher of its own starts the item's cell as "the worker starts cells in Docker" does.
  if (c.local) c.launcher ??= localLauncher(c, LEAK);
  const id = await launcherOf(c).start(cellEnv(itemId));
  await db.pool.query("update item set lease_owner = $2 where id = $1", [itemId, id]);
  await db.pool.query("insert into run (item_id, next_stage, execution_name) values ($1, 'green', $2)", [itemId, id]);
  c.cells.set(item, { item, itemId, id });
}

// ---- log lines ----

const CAP = /\b(memory|process|pids?)\s+(cap|limit)\b/i;
const MEMORY_CAP = /\bmemory\s+(cap|limit)\b|\bOOM\b/i;
const PROCESS_CAP = /\b(process|pids?)\s+(cap|limit)\b/i;

/** Whether `line` names the item: its number as a whole number, "#519" or "519", or its ID. */
function names(line: string, cell: Cell): boolean {
  return new RegExp(`(^|[^\\w-])#?${cell.item}(?![\\w-])`).test(line) || line.includes(cell.itemId);
}

function linesNaming(c: Ctx, item: string, kind: RegExp): string[] {
  const cell = cellOf(c, item);
  return c.logs.filter((l) => names(l, cell) && kind.test(l));
}

// ---- @local: real Docker ----

function sh(args: string[], timeout = 60_000): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/**
 * The real launcher, whose cells run `script` instead of the cell's own command and are kept once they exit. Every
 * option the launcher passes before the image is kept as it is, its caps included.
 */
function localLauncher(c: Ctx, script: string): Launcher {
  const run: Run = async (file, args) => {
    if (args[0] !== "run") return execFileAsync(file, args);
    const opts = runOptions(args).filter((a) => a !== "--rm");
    const r = await execFileAsync(file, [...opts, "--entrypoint", "sh", IMAGE, "-c", script]);
    c.containers.push(r.stdout.trim());
    c.starts.push([...args]);
    return r;
  };
  return dockerLauncher({ image: IMAGE, run });
}

type HostConfig = { Memory: number; MemorySwap: number; PidsLimit: number | null };

function hostConfig(id: string): HostConfig {
  const r = sh(["inspect", "--format", "{{json .HostConfig}}", id]);
  assert.equal(r.status, 0, `couldn't inspect cell ${id}: ${r.out}`);
  return JSON.parse(r.out) as HostConfig;
}

function state(id: string): { Running: boolean; OOMKilled: boolean; ExitCode: number } {
  const r = sh(["inspect", "--format", "{{json .State}}", id]);
  assert.equal(r.status, 0, `couldn't inspect cell ${id}: ${r.out}`);
  return JSON.parse(r.out);
}

function sample(id: string): Sample | null {
  const r = sh(["stats", "--no-stream", "--format", "{{json .}}", id]);
  if (r.status !== 0) return null;
  try {
    const s = JSON.parse(r.out.trim().split("\n").at(-1) ?? "") as { MemUsage: string; PIDs: string };
    const used = bytes(s.MemUsage.split("/")[0].trim().replace(/i?B$/i, ""));
    return used === null ? null : { memory: used, pids: Number(s.PIDs) };
  } catch {
    return null;
  }
}

/** Samples cell `id` every second until it stops, `until` holds, or `ms` pass. */
async function watchFor(c: Ctx, id: string, ms: number, until: () => boolean = () => false) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = sample(id);
    if (s) c.samples.push(s);
    if (!state(id).Running || until()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** A script that waits for /tmp/go and then takes memory, 16 MiB at a time, up to the bytes /tmp/go names. */
const LEAK = `while [ ! -s /tmp/go ]; do sleep 0.2; done; exec node -e '
const limit = Number(require("fs").readFileSync("/tmp/go", "utf8")); const held = []; let n = 0;
setInterval(() => { if (n < limit) { held.push(Buffer.alloc(16 << 20, 1)); n += 16 << 20; } }, 20);'`;

/** A script that waits for /tmp/go and then leaves processes behind, each starting more, up to the count /tmp/go names. */
const FORKS = `while [ ! -s /tmp/go ]; do sleep 0.2; done; max=$(cat /tmp/go); spawn() { sleep 3600 & sleep 3600 & }; i=0;
while [ "$i" -lt "$max" ]; do ( spawn; sleep 3600 ) & i=$((i + 3)); sleep 0.01; done; sleep 3600`;

/** Starts a cell for a new item running `script`, and returns its container ID. */
async function localCell(world: object, script: string): Promise<string> {
  return localLauncher(ctx(world), script).start(cellEnv(randomUUID()));
}

/** Tells a waiting script to go, at twice the cell's cap. With no cap it's told nothing, so it takes nothing. */
function go(id: string, cap: number | null) {
  if (!cap || cap <= 0) return false;
  const r = sh(["exec", id, "sh", "-c", `echo ${cap * 2} > /tmp/go`]);
  assert.equal(r.status, 0, `couldn't start the cell's script: ${r.out}`);
  return true;
}

async function waitStopped(id: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!state(id).Running) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return !state(id).Running;
}

Before({ tags: "@pbi-519 and @db", ...long }, async function () {
  await testDb();
});

Before({ tags: "@pbi-519 and @local" }, function () {
  ctx(this).local = true;
});

After({ tags: "@pbi-519" }, async function () {
  const c = ctx(this);
  c.abort?.abort();
  await c.watching?.catch(() => undefined);
  for (const id of c.containers) sh(["rm", "-f", id]);
});

// ---- @ac-1: the caps the launcher starts a cell with ----

Given("the worker starts cells in Docker", function () {
  const c = ctx(this);
  if (c.local) {
    // The real launcher, its cells running until the scenario tells them to take memory (see LEAK).
    c.launcher = localLauncher(c, LEAK);
    return;
  }
  c.launcher = dockerLauncher({ image: IMAGE, run: fakeDocker(c) });
});

When("the worker starts a cell for item {string}", long, async function (item: string) {
  await launcherOf(ctx(this)).start(cellEnv(item));
});

When("the worker starts a cell for item {string} and a cell for item {string}", long, async function (a: string, b: string) {
  const l = launcherOf(ctx(this));
  await l.start(cellEnv(a));
  await l.start(cellEnv(b));
});

When("the worker starts a cell for item {string} that resumes its run at stage {string}", long, async function (item: string, stage: string) {
  const c = ctx(this);
  const l = launcherOf(c);
  await l.start(cellEnv(item, stage));
  // A fresh cell for another item, started the same way, to compare with.
  const before = c.starts.length;
  await l.start(cellEnv(`${item}-fresh`));
  c.fresh = c.starts[before];
  c.starts.length = before;
});

Then("the cell is started with a memory cap", function () {
  assertMemoryCap(capsOf(startsOf(ctx(this), 1)[0]), "the cell");
});

Then("the cell is started with a process cap", function () {
  assertProcessCap(capsOf(startsOf(ctx(this), 1)[0]), "the cell");
});

Then("the cell is started with no swap beyond its memory cap", function () {
  const caps = capsOf(startsOf(ctx(this), 1)[0]);
  assertMemoryCap(caps, "the cell");
  assert.ok(caps.swap !== null, "the cell was started with no --memory-swap, so Docker lets it swap as much again as its memory cap");
  assert.equal(caps.swap, caps.memory, `the cell's --memory-swap (${caps.swap} bytes) isn't its memory cap (${caps.memory} bytes), so it can swap past it`);
});

Then("each of the two cells is started with its own memory cap and its own process cap", function () {
  startsOf(ctx(this), 2).forEach((args, i) => {
    const caps = capsOf(args);
    assertMemoryCap(caps, `cell ${i + 1}`);
    assertProcessCap(caps, `cell ${i + 1}`);
  });
});

Then("both cells' memory caps are the same and both cells' process caps are the same", function () {
  const [a, b] = startsOf(ctx(this), 2).map(capsOf);
  assertMemoryCap(a, "the first cell");
  assertProcessCap(a, "the first cell");
  assert.equal(b.memory, a.memory, "the two cells' memory caps differ");
  assert.equal(b.pids, a.pids, "the two cells' process caps differ");
});

Then("the cell is started with the same memory cap and process cap as a fresh cell", function () {
  const c = ctx(this);
  const resumed = capsOf(startsOf(c, 1)[0]);
  assert.ok(c.fresh, "no fresh cell was started to compare with");
  const fresh = capsOf(c.fresh);
  assertMemoryCap(resumed, "the resumed cell");
  assertProcessCap(resumed, "the resumed cell");
  assert.deepEqual(resumed, fresh, "the resumed cell's caps aren't a fresh cell's");
});

// ---- @ac-2 @regression: the claim ends as any lost claim ends ----

Given("the item's run has {word} attempt {int} started at {string} and never reported, because its cell stopped at its memory cap", long,
  async function (stage: string, n: number, at: string) {
    // PBI 239's Given set up the item and its run. A cell stopped at its memory cap reports nothing, so its attempt
    // stays started, as any lost cell's does.
    const runId = (this as { pbi239?: { runId?: string } }).pbi239?.runId;
    assert.ok(runId, "no item was created");
    assert.ok(p8(this).itemId, "no item was created");
    await need().pool.query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, $2, $3, 'started', $4)", [runId, stage, n, new Date(at)]);
  });

// ---- @ac-3: the log names the item and the cap ----

Given("item {string} is InProgress, with a cell running", long, async function (item: string) {
  await runningItem(this, item);
  const c = ctx(this);
  if (c.local) {
    // The worker's watch, fed by the real Docker events.
    const w = watchOf(this);
    c.abort = new AbortController();
    const signal = c.abort.signal;
    c.watching = (async () => {
      for await (const e of dockerCellEvents(signal)) await w.see(e);
    })();
  }
});

Given("items {string} and {string} are InProgress, each with a cell running", long, async function (a: string, b: string) {
  await runningItem(this, a);
  await runningItem(this, b);
});

When("item {string}'s cell hits its memory cap and stops", long, async function (item: string) {
  await see(this, item, [event("", "oom"), event("", "die", { exitCode: "137" })]);
});

When("item {string}'s cell hits its process cap", long, async function (item: string) {
  await see(this, item, [event("", "pids-max")]);
});

When("item {string}'s cell finishes its stage and exits on its own", long, async function (item: string) {
  await see(this, item, [event("", "die", { exitCode: "0" })]);
});

When("item {string}'s cell is stopped by an operator's stop override", long, async function (item: string) {
  const c = ctx(this);
  await launcherOf(c).stop(cellOf(c, item).id);
  await see(this, item, [event("", "kill", { signal: "15" }), event("", "die", { exitCode: "143" }), event("", "stop")]);
});

When("item {string}'s cell is stopped by the kill switch", long, async function (item: string) {
  const c = ctx(this);
  await launcherOf(c).stop(cellOf(c, item).id);
  // A cell that doesn't stop on SIGTERM is killed when docker stop's grace runs out: exit 137, with no oom event.
  await see(this, item, [event("", "kill", { signal: "15" }), event("", "kill", { signal: "9" }), event("", "die", { exitCode: "137" }), event("", "stop")]);
});

Then("the worker or cell API log has a line that names item {string} and says its cell hit its memory cap", long, async function (item: string) {
  const c = ctx(this);
  if (c.local) await new Promise((r) => setTimeout(r, 5000));
  assert.ok(linesNaming(c, item, MEMORY_CAP).length > 0,
    `no log line names item "${item}" and says its cell hit its memory cap. The log:\n${c.logs.join("\n") || "(empty)"}`);
});

Then("the worker or cell API log has a line that names item {string} and says its cell hit its process cap", function (item: string) {
  const c = ctx(this);
  assert.ok(linesNaming(c, item, PROCESS_CAP).length > 0,
    `no log line names item "${item}" and says its cell hit its process cap. The log:\n${c.logs.join("\n") || "(empty)"}`);
});

Then("no log line says item {string}'s cell hit its memory cap", function (item: string) {
  const lines = linesNaming(ctx(this), item, MEMORY_CAP);
  assert.deepEqual(lines, [], `a log line says item "${item}"'s cell hit its memory cap`);
});

Then("no log line says item {string}'s cell hit a cap", function (item: string) {
  const lines = linesNaming(ctx(this), item, CAP);
  assert.deepEqual(lines, [], `a log line says item "${item}"'s cell hit a cap`);
});

// ---- @local: real cells under their caps ----

When("a cell starts whose run keeps taking memory and never gives it back", long, async function () {
  const c = ctx(this);
  const id = await localCell(this, LEAK);
  c.subject = id;
  if (go(id, hostConfig(id).Memory)) await watchFor(c, id, 120_000);
});

Then("the cell has a memory cap, and its memory never goes past it", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const cap = hostConfig(c.subject).Memory;
  assert.ok(cap > 0, "the cell has no memory cap");
  assert.ok(c.samples.length > 0, "the cell's memory was never sampled");
  const over = c.samples.filter((s) => s.memory > cap);
  assert.deepEqual(over, [], `the cell's memory went past its cap of ${cap} bytes`);
});

Then("the cell uses no swap beyond its memory cap", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const h = hostConfig(c.subject);
  assert.ok(h.Memory > 0, "the cell has no memory cap");
  assert.equal(h.MemorySwap, h.Memory, `the cell's memory and swap limit (${h.MemorySwap}) isn't its memory cap (${h.Memory}), so it can swap past it`);
});

When("a cell starts whose run leaves behind processes that keep starting new processes", long, async function () {
  const c = ctx(this);
  const id = await localCell(this, FORKS);
  c.subject = id;
  const cap = hostConfig(id).PidsLimit;
  if (!go(id, cap)) return;
  await watchFor(c, id, 60_000, () => (c.samples.at(-1)?.pids ?? 0) >= (cap ?? Infinity));
  await watchFor(c, id, 10_000);
  c.refused = sh(["exec", id, "true"]);
});

Then("the cell has a process cap, and the number of processes in it never goes past it", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const cap = hostConfig(c.subject).PidsLimit;
  assert.ok(cap && cap > 0, "the cell has no process cap");
  assert.ok(c.samples.length > 0, "the cell's processes were never counted");
  const over = c.samples.filter((s) => s.pids > cap);
  assert.deepEqual(over, [], `the cell ran more than its cap of ${cap} processes`);
});

Then("the cell's next attempt to start a process is refused", function () {
  const r = ctx(this).refused;
  assert.ok(r, "the cell never reached its process cap, so nothing was tried");
  assert.notEqual(r.status, 0, `a new process started in the cell at its cap: ${r.out}`);
});

Given("a cell is running that stays well under its caps", long, async function () {
  const c = ctx(this);
  c.first = await localCell(this, "sleep 3600");
  assert.ok(state(c.first).Running, "the first cell isn't running");
});

When("a second cell starts whose run takes more memory than its memory cap", long, async function () {
  const c = ctx(this);
  const id = await localCell(this, LEAK);
  c.subject = id;
  if (go(id, hostConfig(id).Memory)) await waitStopped(id, 180_000);
});

When("item {string}'s cell takes more memory than its memory cap", long, async function (item: string) {
  const c = ctx(this);
  const id = cellOf(c, item).id;
  c.subject = id;
  if (go(id, hostConfig(id).Memory)) await waitStopped(id, 180_000);
});

function stopped(c: Ctx) {
  assert.ok(c.subject, "no cell was started");
  const s = state(c.subject);
  assert.equal(s.Running, false, "the cell is still running");
  assert.equal(s.OOMKilled, true, "the cell didn't stop at its memory cap");
}

Then("the second cell stops", function () {
  stopped(ctx(this));
});

Then("the cell stops", function () {
  stopped(ctx(this));
});

Then("the first cell is still running", function () {
  const c = ctx(this);
  assert.ok(c.first, "no first cell was started");
  assert.equal(state(c.first).Running, true, "the first cell stopped");
});

Then("the factory's Postgres, Keycloak and egress proxy are still running and answering", long, async function () {
  const ps = sh(["ps", "--format", "{{.Names}} {{.Image}}"]);
  assert.equal(ps.status, 0, ps.out);
  const postgres = ps.out.split("\n").find((l) => /postgres/i.test(l.split(" ")[1] ?? ""))?.split(" ")[0];
  assert.ok(postgres, `no Postgres container is running:\n${ps.out}`);
  const ready = sh(["exec", postgres, "pg_isready"]);
  assert.equal(ready.status, 0, `Postgres isn't answering: ${ready.out}`);
  const keycloak = await fetch(`${PINNED_KEYCLOAK}/realms/master`).then((r) => r.status, () => null);
  assert.equal(keycloak, 200, "Keycloak isn't answering");
  assert.equal(state(EGRESS).Running, true, "the egress proxy isn't running");
  const proxy = sh(["exec", EGRESS, "node", "-e",
    "require('net').connect(3128,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"]);
  assert.equal(proxy.status, 0, `the egress proxy isn't answering: ${proxy.out}`);
});

// ---- @ac-4 @local: a full BDD run in a fresh cell ----

/** Clones the repo and installs its packages, then waits for /tmp/go to run the suite, and keeps the cell up after. */
const SUITE_SCRIPT = `set -u; cd /tmp && git clone --depth 1 ${REPO_URL} repo && cd repo && npm ci && touch /tmp/ready || exit 1;
while [ ! -f /tmp/go ]; do sleep 1; done;
npm run bdd -- --tags "not @local" > /tmp/bdd.log 2>&1; echo $? > /tmp/exit; sleep 3600`;

function readIn(id: string, file: string): string | null {
  const r = sh(["exec", id, "cat", file]);
  return r.status === 0 ? r.out : null;
}

Given("a fresh cell with a clean clone of this repo, its packages installed and nothing left from an earlier run", SUITE, async function () {
  const c = ctx(this);
  const id = await localCell(this, SUITE_SCRIPT);
  c.subject = id;
  const end = Date.now() + 30 * 60_000;
  while (readIn(id, "/tmp/ready") === null) {
    assert.ok(state(id).Running && Date.now() < end, "the cell couldn't clone the repo and install its packages");
    await new Promise((r) => setTimeout(r, 2000));
  }
});

When("the cell runs npm run bdd -- --tags {string}", SUITE, async function (_tags: string) {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const id = c.subject;
  sh(["exec", id, "touch", "/tmp/go"]);
  await watchFor(c, id, SUITE.timeout - 10 * 60_000, () => readIn(id, "/tmp/exit") !== null);
  const exit = readIn(id, "/tmp/exit");
  c.bddExit = exit === null ? null : Number(exit.trim());
  const size = sh(["exec", id, "stat", "-c", "%s", "/tmp/repo/reports/bdd.ndjson"]);
  c.reportBytes = size.status === 0 ? Number(size.out.trim()) : 0;
});

Then("the run finishes on its own and writes its report", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  assert.ok(c.bddExit !== null && c.bddExit !== undefined, "the BDD run never finished");
  assert.ok(![137, 143].includes(c.bddExit), `the BDD run was killed (exit ${c.bddExit})`);
  assert.ok((c.reportBytes ?? 0) > 0, "the BDD run wrote no report to reports/bdd.ndjson");
});

Then("the cell ran with its memory cap and its process cap set", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const h = hostConfig(c.subject);
  assert.ok(h.Memory > 0, "the cell ran with no memory cap");
  assert.ok(h.PidsLimit && h.PidsLimit > 0, "the cell ran with no process cap");
});

Then("the cell never hit its memory cap or its process cap during the run", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const memory = readIn(c.subject, "/sys/fs/cgroup/memory.events") ?? "";
  const pids = readIn(c.subject, "/sys/fs/cgroup/pids.events") ?? "";
  const count = (text: string, key: string) => Number(new RegExp(`^${key} (\\d+)$`, "m").exec(text)?.[1] ?? 0);
  assert.equal(count(memory, "oom_kill"), 0, `the cell hit its memory cap during the run:\n${memory}`);
  // memory.events "max" only counts reclaim at memory.max (page cache included), not a stop, so it's not checked.
  assert.equal(count(memory, "oom"), 0, `the cell ran out of memory under its cap during the run:\n${memory}`);
  assert.equal(count(pids, "max"), 0, `the cell hit its process cap during the run:\n${pids}`);
});
