// Step definitions for features/pbi-798-standby-takeover-passes-in-a-cell-and-on-ci.feature.
//
// @ac-3, in this process. The workers are PBI 157's, started by its steps, whose hooks run for @pbi-798 @ac-3 too.
// "The check that within 30 seconds the second worker launches a cell for item H is made" runs PBI 157's takeover Then,
// takesOver, and keeps the error it fails with, in PBI 581's context too, for its "that check fails". As in PBI 581,
// the message is read without the lines of the second worker's log it quotes, so only what the check itself says counts.
//
// The faults, both set by this file's hooks:
// - "The worker lock stays held in Postgres by another session after the first worker's lock connection ends": as the
//   step that ends that connection begins, a session of the test's own queues on the worker lock, so Postgres grants it
//   the lock as the first worker's session ends, and it keeps it until the scenario ends (PBI 376's "never" fault).
// - "The standby makes no retry of the worker lock": the second worker's first ask for the worker lock reaches Postgres,
//   and every later one is answered "not taken" here, so Postgres is never asked again.
// The same hook counts the second worker's asks that reached Postgres after its first: its retries. When the check gives
// up, the When reads from pg_locks which sessions hold the worker lock. Each Then checks those facts as well as the
// message, so a message that says what didn't happen still fails.
//
// The check's message is expected to say, when the second worker launched no cell for the item by the limit:
// - "the worker lock was still held in Postgres" when a session other than the standby's held it as the check gave up,
//   and "the worker lock was free in Postgres" when no session held it;
// - "the standby made no retry of the worker lock" when it never asked Postgres for the lock again once standing by,
//   and "the standby retried the worker lock" when it did, adding "and took it" when its session then held the lock.
//
// The @ac-3 repeat scenario runs PBI 157's takeover scenario through bdd:repeat with PBI 376's "never" fault in
// PBI376_FAULT, the same held lock, in every run. Each failed run's reason is that run's output in the script's report,
// from "run <i> of <n> failed" to "(end of run <i>'s output)".
//
// @ac-2 runs bdd:repeat through PBI 376's When, as a scenario CI selects, beside the rest of the suite.
//
// @ac-4 reads `git diff --no-renames --name-status` from the merge base of HEAD and origin/main (or main) to HEAD, so a
// renamed file shows under its old path and its new one.
//
// @ac-1 @local needs the owner's Docker. The cell image is built from this checkout's cell/Dockerfile as
// factory-cell:pbi-798, and each cell is started by the factory's real dockerLauncher, with every option it chooses,
// limits included, except that it is kept once it exits so `docker inspect` can read it, it runs on Docker's default
// network rather than the cells' own, so it needs no `aspire run`, and it runs a script of the scenario's in place of
// the cell's own program. That script copies this checkout, as it stands on disk, but for node_modules and reports, from
// a read-only mount into /tmp/repo, installs its packages, and stays up. Each When then runs its command in /tmp/repo
// with `docker exec`, which runs under the same limits. The run's report is the Cucumber Messages report the run writes,
// reports/bdd.ndjson in the cell.
import { After, AfterStep, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { WORKER_LOCK_KEY } from "../../src/worker/main.ts";
import { STAGE_IDS } from "../../src/config/sop.ts";
import { dockerLauncher, type Run } from "../../src/scheduler/launcher.ts";
import { DEFAULT_WORKERS, SETTING } from "../../src/bdd/run.ts";
import { long, need } from "./pbi-8.steps.ts";
import { ctx as p5 } from "./pbi-5.steps.ts";
import { ctx as p157, lockSessions, takesOver } from "./pbi-157.steps.ts";
import { ctx as p376, failedRuns } from "./pbi-376.steps.ts";
import { ctx as p548 } from "./pbi-548.steps.ts";
import { ctx as p581 } from "./pbi-581.steps.ts";

const repo = process.cwd();
const LOSS_STEP = "the first worker's lock connection is ended by Postgres";

type Check = {
  error?: Error;
  /** The pids that held the worker lock as the check gave up, and which of them were the standby's. */
  holders: number[];
  standby: number[];
  /** The standby's asks for the worker lock that reached Postgres after its first. */
  retries: number;
};

type Ctx = {
  holdLock?: boolean;
  noRetry?: boolean;
  /** The standby's asks for the worker lock that reached Postgres, its first included. */
  asks: number;
  holder?: pg.PoolClient;
  check?: Check;
  /** The branch's changes against main, as `git diff --name-status` lines. */
  diff?: string[];
  /** @local: the cell, every container started, and the last command run in the cell. */
  cell?: string;
  containers: string[];
  ran?: { code: number | null; out: string; report: string };
  /** The two scenarios `npm run bdd` was run on. */
  pair?: [string, string];
};

function ctx(world: object): Ctx {
  const w = world as { pbi798?: Ctx };
  w.pbi798 ??= { asks: 0, containers: [] };
  return w.pbi798;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- @ac-3: the faults and the standby's asks ----

type Patched = { query: pg.Client["query"] };
let patched: Patched | undefined;

const secondApp = (world: object) => p157(world).workers.find((w) => w.name === "second")?.app;

Before({ tags: "@pbi-798 and @ac-3" }, function () {
  const world = this;
  const proto = pg.Client.prototype as unknown as Patched;
  patched = { query: proto.query };
  const original = patched.query as (...a: unknown[]) => unknown;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name;
    if (app && app === secondApp(world) && text.includes("pg_try_advisory_lock")) {
      const c = ctx(world);
      if (c.asks >= 1 && c.noRetry) {
        const answer = { rows: [{ locked: false }], rowCount: 1 };
        const cb = args.find((a) => typeof a === "function") as ((e: Error | null, r: unknown) => void) | undefined;
        if (cb) return void setImmediate(() => cb(null, answer));
        return Promise.resolve(answer);
      }
      c.asks++;
    }
    return original.apply(this, args);
  } as pg.Client["query"];
});

BeforeStep({ tags: "@pbi-798 and @ac-3", ...long }, async function ({ pickleStep }) {
  const c = ctx(this);
  if (!c.holdLock || pickleStep.text !== LOSS_STEP) return;
  const client = await need().pool.connect();
  c.holder = client;
  const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
  client.query("select pg_advisory_lock($1)", [WORKER_LOCK_KEY]).catch(() => {});
  const end = Date.now() + 10_000;
  while (!(await need().pool.query("select 1 from pg_locks where locktype = 'advisory' and not granted and pid = $1", [pid])).rowCount) {
    assert.ok(Date.now() < end, "the test's session never queued on the worker lock");
    await sleep(25);
  }
});

After({ tags: "@pbi-798 and @ac-3" }, function () {
  if (patched) (pg.Client.prototype as unknown as Patched).query = patched.query;
  patched = undefined;
  // Destroyed, not returned to the pool, so its session ends and gives the lock back.
  ctx(this).holder?.release(true);
});

/** The sessions that hold the worker lock now, a bigint advisory key in pg_locks as src/worker/main.ts reads it. */
async function lockHolders(): Promise<number[]> {
  return (await need().pool.query<{ pid: number }>(
    `select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
       and classid = 0 and objid = $1 and objsubid = 1 and granted`, [WORKER_LOCK_KEY])).rows.map((r) => r.pid);
}

Given("the worker lock stays held in Postgres by another session after the first worker's lock connection ends", function () {
  ctx(this).holdLock = true;
});

Given("the standby makes no retry of the worker lock", function () {
  ctx(this).noRetry = true;
});

When("the check that within {int} seconds the second worker launches a cell for item {string} is made", long, async function (s: number, name: string) {
  const c = ctx(this);
  let error: Error | undefined;
  try {
    await takesOver(this, s, name);
  } catch (e) {
    error = e instanceof Error ? e : new Error(String(e));
  }
  const second = secondApp(this);
  c.check = {
    error,
    holders: await lockHolders(),
    standby: second ? await lockSessions(second) : [],
    retries: Math.max(c.asks - 1, 0),
  };
  // PBI 581's "that check fails" reads the check from its own context.
  p581(this).check = { error, ticks: [], launched: [] };
});

function check(world: object): Check & { error: Error } {
  const k = ctx(world).check;
  assert.ok(k, "the check was never made");
  assert.ok(k.error, "the check passed");
  return k as Check & { error: Error };
}

/** The check's message, less the lines of the second worker's log it quotes. */
function message(world: object): string {
  const w = p157(world).workers.find((x) => x.name === "second");
  const logged = new Set((w?.log.lines ?? []).flatMap((l) => l.split("\n")));
  return check(world).error.message.split("\n").filter((l) => !logged.has(l)).join("\n");
}

const othersHold = (k: Check) => k.holders.filter((pid) => !k.standby.includes(pid));

const STILL_HELD = /\bworker lock was still held in Postgres\b/i;
const FREE = /\bworker lock was free in Postgres\b/i;
const NO_RETRY = /\bstandby made no retry of the worker lock\b/i;
const RETRIED = /\bstandby retried the worker lock\b/i;

Then("its message says the worker lock was still held in Postgres when the check gave up", function () {
  const k = check(this);
  assert.ok(othersHold(k).length, `no session but the standby's held the worker lock as the check gave up (holders ${JSON.stringify(k.holders)})`);
  const m = message(this);
  assert.match(m, STILL_HELD, `the check's message doesn't say the worker lock was still held in Postgres:\n${m}`);
  assert.doesNotMatch(m, FREE, `the check's message says the worker lock was free in Postgres:\n${m}`);
});

Then("its message says the worker lock was free in Postgres when the check gave up", function () {
  const k = check(this);
  assert.deepEqual(k.holders, [], `sessions ${JSON.stringify(k.holders)} held the worker lock as the check gave up`);
  const m = message(this);
  assert.match(m, FREE, `the check's message doesn't say the worker lock was free in Postgres:\n${m}`);
});

Then("its message doesn't say the worker lock was still held in Postgres", function () {
  const m = message(this);
  assert.doesNotMatch(m, STILL_HELD, `the check's message says the worker lock was still held in Postgres:\n${m}`);
});

Then("its message says the standby made no retry of the worker lock", function () {
  const k = check(this);
  assert.equal(k.retries, 0, `the standby asked Postgres for the worker lock ${k.retries} more time(s)`);
  const m = message(this);
  assert.match(m, NO_RETRY, `the check's message doesn't say the standby made no retry of the worker lock:\n${m}`);
  assert.doesNotMatch(m, RETRIED, `the check's message says the standby retried the worker lock:\n${m}`);
});

Then("its message says the standby retried the worker lock", function () {
  const k = check(this);
  assert.ok(k.retries > 0, "the standby never asked Postgres for the worker lock again");
  const m = message(this);
  assert.match(m, RETRIED, `the check's message doesn't say the standby retried the worker lock:\n${m}`);
});

Then("its message doesn't say the standby made no retry", function () {
  const m = message(this);
  assert.doesNotMatch(m, /\bmade no retry\b/i, `the check's message says the standby made no retry:\n${m}`);
});

Then("its message says the standby retried the worker lock and took it", function () {
  const k = check(this);
  assert.ok(k.retries > 0, "the standby never asked Postgres for the worker lock again");
  assert.ok(k.standby.length, "the standby's session didn't hold the worker lock as the check gave up");
  const m = message(this);
  assert.match(m, /\bstandby retried the worker lock and took it\b/i, `the check's message doesn't say the standby retried the worker lock and took it:\n${m}`);
});

// ---- @ac-3: a repeated run under a held lock ----

Given("the worker lock stays held in Postgres by another session after the first worker's lock connection ends, in every run", function () {
  p376(this).env = { ...p376(this).env, PBI376_FAULT: "never" };
});

/** Each failed run's own output in the script's report, by its number. */
function failedOutputs(out: string): Map<number, string> {
  const runs = new Map<number, string>();
  for (const m of out.matchAll(/\brun (\d+) of \d+ failed\b[^\n]*\n([\s\S]*?)\(end of run \1's output\)/gi)) runs.set(Number(m[1]), m[2]);
  return runs;
}

Then("each failed run's reason says the worker lock was still held in Postgres", function () {
  const r = p376(this).result;
  assert.ok(r, "the script never ran");
  const failed = failedRuns(r.out);
  assert.ok(failed.length, `the script names no run as failed:\n${r.out}`);
  const outputs = failedOutputs(r.out);
  for (const i of failed) {
    const o = outputs.get(i);
    assert.ok(o !== undefined, `the script's report holds no output for run ${i}:\n${r.out}`);
    assert.match(o, STILL_HELD, `run ${i}'s reason doesn't say the worker lock was still held in Postgres:\n${o}`);
  }
});

// ---- @ac-2 ----

Then("the script names no run as failed", function () {
  const r = p376(this).result;
  assert.ok(r, "the script never ran");
  assert.deepEqual(failedRuns(r.out), [], `the script names runs as failed:\n${r.out}`);
});

// ---- @ac-4: the item's diff ----

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

Given("this item's branch", function () {
  assert.ok(git(["rev-parse", "HEAD"]).trim(), "the checkout has no commit");
});

When("its diff against its merge base with main is read, every commit included", function () {
  const main = ["origin/main", "main"].find((ref) => spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: repo }).status === 0);
  assert.ok(main, "the checkout has neither origin/main nor main");
  const base = git(["merge-base", main, "HEAD"]).trim();
  // Only this item's own commits, those whose message names it, so the check still reads #798's diff once it has
  // merged: on main and on every later item's branch no commit names it, and their src/ changes aren't its own.
  const own = git(["log", "--no-merges", "--format=%H", "-E", "--grep=(#|@pbi-)798([^0-9]|$)", `${base}..HEAD`]).split("\n").filter(Boolean);
  ctx(this).diff = own.flatMap((sha) => git(["diff-tree", "--no-commit-id", "--name-status", "--no-renames", "-r", sha]).split("\n").filter(Boolean));
});

Then("it adds, edits, deletes or renames no file under `src\\/`", function () {
  const diff = ctx(this).diff;
  assert.ok(diff, "the diff was never read");
  const touched = diff.filter((line) => line.split("\t").slice(1).some((path) => path.startsWith("src/")));
  assert.deepEqual(touched, [], "the branch changes files under src/");
});

// ---- @ac-1 @local: a factory cell from this checkout's image ----

const IMAGE = "factory-cell:pbi-798";
const CPUS = 2;
const MEMORY = 6 * 1024 ** 3;
const BUILD = { timeout: 60 * 60_000 };
const SUITE = { timeout: 3 * 60 * 60_000 };
let built = false;
const execFileAsync = promisify(execFile);

function docker(args: string[], timeout = 120_000): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout, maxBuffer: 1024 ** 3 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const tail = (s: string, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

/** Copies the mounted checkout to /tmp/repo, installs its packages, marks it ready, and stays up. */
const PREPARE = `set -u; mkdir -p /tmp/repo && cd /checkout && tar --exclude=./node_modules --exclude=./reports -cf - . | tar -C /tmp/repo -xf - \
&& cd /tmp/repo && npm ci > /tmp/install.log 2>&1 && touch /tmp/ready || exit 1; exec sleep infinity`;

function cellOf(world: object): string {
  const id = ctx(world).cell;
  assert.ok(id, "no cell was started");
  return id;
}

function inspect<T>(id: string, path: string): T {
  const r = docker(["inspect", "--format", `{{json ${path}}}`, id]);
  assert.equal(r.status, 0, `couldn't inspect cell ${id}: ${r.out}`);
  return JSON.parse(r.out) as T;
}

function readIn(id: string, file: string): string | null {
  const r = docker(["exec", id, "cat", file]);
  return r.status === 0 ? r.out : null;
}

async function startCell(world: object): Promise<string> {
  const c = ctx(world);
  if (!built) {
    const b = docker(["build", "-f", "cell/Dockerfile", "-t", IMAGE, "."], BUILD.timeout);
    assert.equal(b.status, 0, `the cell image didn't build:\n${tail(b.out)}`);
    built = true;
  }
  const run: Run = async (file, args) => {
    if (args[0] !== "run") return execFileAsync(file, args);
    const at = args.lastIndexOf(IMAGE);
    const opts: string[] = [];
    const given = args.slice(0, at);
    for (let i = 0; i < given.length; i++) {
      if (given[i] === "--rm") continue;
      if (given[i] === "--network") { i++; continue; }
      if (given[i].startsWith("--network=")) continue;
      // The egress proxy's variables point at the cells' network, which this cell isn't on.
      if (given[i] === "-e" && /^(HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|NODE_USE_ENV_PROXY)=/.test(given[i + 1] ?? "")) { i++; continue; }
      opts.push(given[i]);
    }
    const r = await execFileAsync(file, [...opts, "-v", `${repo}:/checkout:ro`, "--entrypoint", "sh", IMAGE, "-c", PREPARE]);
    c.containers.push(r.stdout.trim());
    return r;
  };
  const env = { RUN_ID: randomUUID(), ITEM_ID: `pbi-798-${c.containers.length + 1}`, GENERATION: "1", RUN_TOKEN: randomBytes(16).toString("hex"), CONTROL_URL: "http://host.docker.internal", RESUME_FROM: STAGE_IDS[0] };
  const id = await dockerLauncher({ image: IMAGE, run }).start(env);
  const end = Date.now() + 30 * 60_000;
  while (readIn(id, "/tmp/ready") === null) {
    assert.ok(inspect<{ Running: boolean }>(id, ".State").Running, `the cell stopped before it was ready:\n${docker(["logs", "--tail", "40", id]).out}${readIn(id, "/tmp/install.log") ?? ""}`);
    assert.ok(Date.now() < end, "the cell wasn't ready within 30 minutes");
    await sleep(1_000);
  }
  c.cell = id;
  p548(world).subject = id;
  return id;
}

/** Runs `command` in the cell's copy of this checkout and records its exit code, its output and the run's report. */
async function inCell(world: object, command: string): Promise<void> {
  const id = cellOf(world);
  const r = spawnSync("docker", ["exec", "-w", "/tmp/repo", id, "sh", "-c", `${command} 2>&1`], { encoding: "utf8", timeout: SUITE.timeout - 10 * 60_000, maxBuffer: 1024 ** 3 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const report = readIn(id, "/tmp/repo/reports/bdd.ndjson") ?? "";
  ctx(world).ran = { code: r.status, out, report };
  p5(world).result = { status: r.status, out };
  p376(world).result = { code: r.status, signal: (r.signal as NodeJS.Signals | null) ?? null, out };
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const exact = (name: string) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;

/** Each scenario's final status in a Cucumber Messages report, by name, and the workers that ran them. */
function outcomes(ndjson: string): { byName: Map<string, string>; workers: Set<string> } {
  const pickles = new Map<string, string>();
  const cases = new Map<string, string>();
  const started = new Map<string, string>();
  const worst = new Map<string, string>();
  const byName = new Map<string, string>();
  const workers = new Set<string>();
  const rank = ["PASSED", "SKIPPED", "PENDING", "UNDEFINED", "AMBIGUOUS", "FAILED"];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line) as Record<string, Record<string, unknown>>;
    if (m.pickle) pickles.set(m.pickle.id as string, m.pickle.name as string);
    else if (m.testCase) cases.set(m.testCase.id as string, m.testCase.pickleId as string);
    else if (m.testCaseStarted) {
      started.set(m.testCaseStarted.id as string, m.testCaseStarted.testCaseId as string);
      if (m.testCaseStarted.workerId) workers.add(m.testCaseStarted.workerId as string);
    } else if (m.testStepFinished) {
      const id = m.testStepFinished.testCaseStartedId as string;
      const status = (m.testStepFinished.testStepResult as { status: string }).status;
      if (rank.indexOf(status) > rank.indexOf(worst.get(id) ?? "PASSED")) worst.set(id, status);
    } else if (m.testCaseFinished) {
      const id = m.testCaseFinished.testCaseStartedId as string;
      const name = pickles.get(cases.get(started.get(id) ?? "") ?? "");
      if (name !== undefined) byName.set(name, worst.get(id) ?? "PASSED");
    }
  }
  return { byName, workers };
}

function ran(world: object): NonNullable<Ctx["ran"]> {
  const r = ctx(world).ran;
  assert.ok(r, "nothing ran in the cell");
  return r;
}

function assertPassed(world: object, name: string): void {
  const r = ran(world);
  const status = outcomes(r.report).byName.get(name);
  assert.ok(status !== undefined, `the run reports no scenario "${name}":\n${tail(r.out)}`);
  assert.equal(status, "PASSED", `the run reports "${name}" as ${status}:\n${tail(r.out)}`);
}

After({ tags: "@pbi-798 and @local" }, function () {
  for (const id of ctx(this).containers) docker(["rm", "-f", id]);
});

Given("a factory cell started from the cell image built from this checkout's `cell\\/Dockerfile`", SUITE, async function () {
  await startCell(this);
});

Given("a fresh factory cell started from the cell image built from this checkout's `cell\\/Dockerfile`, with no reports, databases or files left from earlier runs", SUITE, async function () {
  const id = await startCell(this);
  const left = docker(["exec", id, "sh", "-c", "ls -d /tmp/repo/reports 2>/dev/null; ls -d /tmp/bdd-* /tmp/pbi* /tmp/*pg* 2>/dev/null; true"]);
  assert.equal(left.out.trim(), "", `the cell has files left from an earlier run:\n${left.out}`);
});

Given("`docker inspect` on the cell shows a limit of 2 CPUs and 6 GiB of memory", function () {
  const h = inspect<{ Memory: number; NanoCpus: number; CpuQuota: number; CpuPeriod: number }>(cellOf(this), ".HostConfig");
  const cpus = h.NanoCpus > 0 ? h.NanoCpus / 1e9 : h.CpuQuota > 0 && h.CpuPeriod > 0 ? h.CpuQuota / h.CpuPeriod : null;
  assert.equal(cpus, CPUS, `docker inspect shows a limit of ${cpus} CPUs on the cell, not ${CPUS}`);
  assert.equal(h.Memory, MEMORY, `docker inspect shows a memory limit of ${h.Memory} bytes on the cell, not 6 GiB`);
});

When("the cell runs `npm run bdd` on the scenarios {string} and {string}", SUITE, async function (a: string, b: string) {
  await inCell(this, `npm run bdd -- --name ${shellQuote(exact(a))} --name ${shellQuote(exact(b))}`);
  ctx(this).pair = [a, b];
});

When("the cell runs bdd:repeat {int} times on {string}", SUITE, async function (times: number, name: string) {
  await inCell(this, `npm run --silent bdd:repeat -- --times ${times} --name ${shellQuote(name)}`);
});

When("the cell runs `npm run bdd -- --tags {string}` on this checkout", SUITE, async function (tags: string) {
  await inCell(this, `npm run bdd -- --tags ${shellQuote(tags)}`);
});

Then("the run reports both scenarios as passed", function () {
  const pair = ctx(this).pair;
  assert.ok(pair, "no pair of scenarios was run");
  for (const name of pair) assertPassed(this, name);
});

Then("the run reports {string} as passed", function (name: string) {
  assertPassed(this, name);
});

Then("the run ran in the worker count the cell image sets", function () {
  const env = inspect<string[]>(cellOf(this), ".Config.Env");
  const v = env.find((e) => e.startsWith(`${SETTING}=`))?.slice(SETTING.length + 1);
  const set = v === undefined || v === "" ? DEFAULT_WORKERS : Number(v);
  const workers = outcomes(ran(this).report).workers.size;
  assert.equal(workers, set, `the run ran in ${workers} workers, not the ${set} the cell image sets`);
});
