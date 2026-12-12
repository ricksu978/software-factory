// Step definitions for features/pbi-548-cell-cpu-and-memory-limits.feature.
//
// The untagged @ac-1 scenarios run the factory's real Docker launcher, dockerLauncher, against a stand-in for the
// `docker` command that records each call and answers `docker run` with a container ID, or, once told to, refuses any
// `docker run` that asks for 2 CPUs with Docker's own reason. Each cell's limits are read from the arguments it was
// started with: `--cpus` (or `--cpu-quota` over `--cpu-period`) and `--memory` (or `-m`). 6 GB is 6144 MB, so 6 GiB in
// bytes, as Docker reads "6g".
//
// "The same settings it gets today" are the settings PBI 519 left: detached, removed on exit, on the cells' network,
// labelled as a cell, a 6 GiB memory cap with no swap past it, a process cap of 4096, the cell's own variables, the
// gateway's model variables and the egress variables, then the image and no command. The CPU limit is the one setting
// this item adds, so it's the only one set aside before comparing.
//
// The @local scenarios need the owner's Docker with `aspire run` up, so the egress proxy lets a cell clone this repo
// and install its packages, and the image factory-cell:local. Each cell is started by the real dockerLauncher with
// every argument it chooses, limits included, except that it is kept after it exits so `docker inspect` can read it,
// and it runs a script of the scenario's in place of the cell's own command. "The command exits 0" is PBI 5's step,
// which reads the result this file's When records in PBI 5's context.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { STAGE_IDS } from "../../src/config/sop.ts";
import { cellModelEnv } from "../../src/control/model-gateway.ts";
import { CELL_LABEL, CELL_NETWORK, dockerLauncher, EGRESS, type Launcher, type Run } from "../../src/scheduler/launcher.ts";
import { DEFAULT_WORKERS, SETTING } from "../../src/bdd/run.ts";
import { ctx as p5 } from "./pbi-5.steps.ts";
import { long } from "./pbi-8.steps.ts";

const IMAGE = "factory-cell:local";
// No cell here reaches the cell API, so the address has no port, which PBI 390's fixed port check would count as a connect.
const CONTROL_URL = "http://host.docker.internal";
const REPO_URL = "https://github.com/ricksu978/software-factory.git";
const CPUS = 2;
const MEMORY = 6144 * 1024 ** 2;
/** A full BDD run in a cell takes a while; three of them take three times as long. */
const SUITE = { timeout: 3 * 60 * 60_000 };
const SUITES = { timeout: 3 * SUITE.timeout };
const execFileAsync = promisify(execFile);

type Limits = { cpus: number | null; memory: number | null };
type Run548 = { id: string; exit: number | null; workers: number; set: number; passed: number; failed: number; skipped: number; ms: number; out: string };

type Ctx = {
  local: boolean;
  /** Every `docker run` the stand-in was asked for, accepted or refused, in order. */
  asked: string[][];
  /** The `docker run` arguments of each cell that started, in order. */
  started: string[][];
  /** The env each cell was started with, in the order they were asked for. */
  envs: Record<string, string>[];
  /** Docker's reason for refusing a 2 CPU limit, once a Given sets it. */
  refuse?: string;
  /** What starting a cell threw. */
  error?: unknown;
  launcher?: Launcher;
  /** @local: every container a scenario started, removed once it ends, and each item's cell. */
  containers: string[];
  cells: Map<string, string>;
  /** @local: the most memory the program in each item's cell held, in bytes. */
  held: Map<string, number>;
  /** @local: the cell a suite run's Thens are about, and each run's result. */
  subject?: string;
  runs: Run548[];
};

export function ctx(world: object): Ctx {
  const w = world as { pbi548?: Ctx };
  w.pbi548 ??= { local: false, asked: [], started: [], envs: [], containers: [], cells: new Map(), held: new Map(), runs: [] };
  return w.pbi548;
}

// ---- limits, read from `docker run` arguments ----

/** "4g" is 4 GiB, "4096m" 4096 MiB, "1048576" that many bytes, as Docker reads them. */
function bytes(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([bkmg]?)b?$/i.exec(text.trim());
  if (!m) return null;
  const unit = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase() as "" | "b" | "k" | "m" | "g"];
  return Math.round(Number(m[1]) * unit);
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

/** The `docker run` options before the image, so a script's own arguments are never read as limits. */
function runOptions(args: string[]): string[] {
  const at = args.lastIndexOf(IMAGE);
  return at < 0 ? args : args.slice(0, at);
}

function limitsOf(args: string[]): Limits {
  const opts = runOptions(args);
  const cpus = option(opts, ["--cpus"]);
  const quota = option(opts, ["--cpu-quota"]);
  const period = option(opts, ["--cpu-period"]);
  const mem = option(opts, ["--memory", "-m"]);
  return {
    cpus: cpus !== null ? Number(cpus) : quota !== null && period !== null ? Number(quota) / Number(period) : null,
    memory: mem === null ? null : bytes(mem),
  };
}

function assertCpus(l: Limits, what: string) {
  assert.ok(l.cpus !== null, `${what} was started with no CPU limit (no --cpus)`);
  assert.equal(l.cpus, CPUS, `${what} was started with a limit of ${l.cpus} CPUs, not ${CPUS}`);
}

function assertMemory(l: Limits, what: string) {
  assert.ok(l.memory !== null, `${what} was started with no memory limit (no --memory)`);
  assert.equal(l.memory, MEMORY, `${what} was started with a memory limit of ${l.memory} bytes, not 6144 MB (${MEMORY} bytes)`);
}

function startsOf(c: Ctx, n: number): string[][] {
  assert.equal(c.started.length, n, `the factory started ${c.started.length} cells, not ${n}`);
  return c.started;
}

// ---- the stand-in for `docker` ----

const containerId = () => randomBytes(32).toString("hex");

/** A failure shaped as `execFile`'s: the command in its message, then Docker's stderr, which is also on `stderr`. */
function refused(args: string[], reason: string): Error & { stderr: string; code: number } {
  const stderr = `docker: Error response from daemon: ${reason}.\nSee 'docker run --help'.\n`;
  return Object.assign(new Error(`Command failed: docker ${args.join(" ")}\n${stderr}`), { stderr, code: 125 });
}

function fakeDocker(c: Ctx): Run {
  return async (file, args) => {
    assert.equal(file, "docker");
    if (args[0] !== "run") return { stdout: "" };
    c.asked.push([...args]);
    if (c.refuse !== undefined && limitsOf(args).cpus === CPUS) throw refused(args, c.refuse);
    c.started.push([...args]);
    return { stdout: `${containerId()}\n` };
  };
}

function cellEnv(c: Ctx, item: string): Record<string, string> {
  const env = { RUN_ID: randomUUID(), ITEM_ID: item, GENERATION: "1", RUN_TOKEN: randomBytes(16).toString("hex"), CONTROL_URL, RESUME_FROM: STAGE_IDS[0] };
  c.envs.push(env);
  return env;
}

function launcherOf(c: Ctx): Launcher {
  c.launcher ??= c.local ? localLauncher(c, "sleep 3600") : dockerLauncher({ image: IMAGE, run: fakeDocker(c) });
  return c.launcher;
}

async function startCells(world: object, items: string[]) {
  const c = ctx(world);
  const l = launcherOf(c);
  for (const item of items) {
    try {
      const id = await l.start(cellEnv(c, item));
      c.cells.set(item, id);
    } catch (e) {
      c.error = e;
      return;
    }
  }
}

// ---- the settings a cell got before this item ----

/** The egress variables every local cell gets (src/scheduler/launcher.ts). */
const EGRESS_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "ENABLE_CLAUDEAI_MCP_SERVERS"];

/** The options of `args` before the image as [flag, value] pairs, a flag with no value paired with "". */
function pairs(args: string[]): [string, string][] {
  const valued = new Set(["--network", "--label", "--memory", "-m", "--memory-swap", "--pids-limit", "-e", "--env", "--cpus", "--cpu-quota", "--cpu-period"]);
  const opts = runOptions(args).slice(1); // past "run"
  const out: [string, string][] = [];
  for (let i = 0; i < opts.length; i++) {
    const eq = opts[i].indexOf("=");
    if (opts[i].startsWith("--") && eq > 0) out.push([opts[i].slice(0, eq), opts[i].slice(eq + 1)]);
    else if (valued.has(opts[i])) out.push([opts[i], opts[++i] ?? ""]);
    else out.push([opts[i], ""]);
  }
  return out.map(([f, v]) => {
    const flag = f === "-m" ? "--memory" : f === "--env" ? "-e" : f;
    return [flag, flag === "--memory" || flag === "--memory-swap" ? String(bytes(v)) : v];
  });
}

// ---- @local: the owner's Docker ----

function sh(args: string[], timeout = 60_000): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout, maxBuffer: 1024 ** 3 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/**
 * The real launcher, whose cells run `script` instead of the cell's own command and are kept once they exit. Every
 * option the launcher passes before the image is kept as it is, its limits included.
 */
function localLauncher(c: Ctx, script: string): Launcher {
  const run: Run = async (file, args) => {
    if (args[0] !== "run") return execFileAsync(file, args);
    c.asked.push([...args]);
    const opts = runOptions(args).filter((a) => a !== "--rm");
    const r = await execFileAsync(file, [...opts, "--entrypoint", "sh", IMAGE, "-c", script]);
    c.containers.push(r.stdout.trim());
    c.started.push([...args]);
    return r;
  };
  return dockerLauncher({ image: IMAGE, run });
}

type HostConfig = { Memory: number; NanoCpus: number; CpuQuota: number; CpuPeriod: number };

function inspect<T>(id: string, path: string): T {
  const r = sh(["inspect", "--format", `{{json ${path}}}`, id]);
  assert.equal(r.status, 0, `couldn't inspect cell ${id}: ${r.out}`);
  return JSON.parse(r.out) as T;
}

function inspectedCpus(id: string): number | null {
  const h = inspect<HostConfig>(id, ".HostConfig");
  if (h.NanoCpus > 0) return h.NanoCpus / 1e9;
  if (h.CpuQuota > 0 && h.CpuPeriod > 0) return h.CpuQuota / h.CpuPeriod;
  return null;
}

function assertInspectedCpus(id: string, what: string) {
  const cpus = inspectedCpus(id);
  assert.ok(cpus !== null, `docker inspect shows no CPU limit on ${what}`);
  assert.equal(cpus, CPUS, `docker inspect shows a limit of ${cpus} CPUs on ${what}, not ${CPUS}`);
}

function assertInspectedMemory(id: string, what: string) {
  const memory = inspect<HostConfig>(id, ".HostConfig").Memory;
  assert.ok(memory > 0, `docker inspect shows no memory limit on ${what}`);
  assert.equal(memory, MEMORY, `docker inspect shows a memory limit of ${memory} bytes on ${what}, not 6144 MB`);
}

function running(id: string): boolean {
  return inspect<{ Running: boolean }>(id, ".State").Running;
}

function readIn(id: string, file: string): string | null {
  const r = sh(["exec", id, "cat", file]);
  return r.status === 0 ? r.out : null;
}

async function until(what: string, ms: number, ok: () => boolean) {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, `${what} didn't happen within ${Math.round(ms / 1000)}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function cellOf(c: Ctx, item: string): string {
  const id = c.cells.get(item);
  assert.ok(id, `no cell was started for item "${item}"`);
  return id;
}

/** A program that waits for /tmp/go and then tries to hold the bytes it names, 16 MiB at a time, writing what it holds to /tmp/held. */
const HOLD = `while [ ! -s /tmp/go ]; do sleep 0.2; done; exec node -e '
const fs = require("fs"); const want = Number(fs.readFileSync("/tmp/go", "utf8")); const held = []; let n = 0;
setInterval(() => { if (n < want) { held.push(Buffer.alloc(16 << 20, 1)); n += 16 << 20; fs.writeFileSync("/tmp/held", String(n)); } }, 20);'`;

/** Clones `main` and installs its packages, waits for /tmp/go, runs the suite, and keeps the cell up after. */
const SUITE_SCRIPT = `set -u; cd /tmp && git clone --depth 1 --branch main ${REPO_URL} repo && cd repo && npm ci && touch /tmp/ready || exit 1;
while [ ! -f /tmp/go ]; do sleep 1; done;
start=$(date +%s); npm run bdd -- --tags "not @local" > /tmp/bdd.log 2>&1; echo $? > /tmp/exit; echo $(( $(date +%s) - start )) > /tmp/seconds;
sleep 3600`;

/** Counts the run's workers and its scenarios by their final attempt's outcome, from its Cucumber Messages report. */
function tally(ndjson: string): { workers: number; passed: number; failed: number; skipped: number } {
  const workers = new Set<string>();
  const caseOf = new Map<string, string>(); // testCaseStarted id -> testCase id
  const worst = new Map<string, string>(); // testCaseStarted id -> worst step status
  const final = new Map<string, string>(); // testCase id -> its last attempt's status
  const rank = ["PASSED", "SKIPPED", "PENDING", "UNDEFINED", "AMBIGUOUS", "FAILED"];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line) as Record<string, Record<string, unknown>>;
    if (m.testCaseStarted) {
      const s = m.testCaseStarted as { id: string; testCaseId: string; workerId?: string };
      caseOf.set(s.id, s.testCaseId);
      if (s.workerId) workers.add(s.workerId);
    } else if (m.testStepFinished) {
      const f = m.testStepFinished as { testCaseStartedId: string; testStepResult: { status: string } };
      const prev = worst.get(f.testCaseStartedId) ?? "PASSED";
      if (rank.indexOf(f.testStepResult.status) > rank.indexOf(prev)) worst.set(f.testCaseStartedId, f.testStepResult.status);
    } else if (m.testCaseFinished) {
      const f = m.testCaseFinished as { testCaseStartedId: string };
      const tc = caseOf.get(f.testCaseStartedId);
      if (tc) final.set(tc, worst.get(f.testCaseStartedId) ?? "PASSED");
    }
  }
  const all = [...final.values()];
  return {
    workers: workers.size,
    passed: all.filter((s) => s === "PASSED").length,
    skipped: all.filter((s) => s === "SKIPPED").length,
    failed: all.filter((s) => s !== "PASSED" && s !== "SKIPPED").length,
  };
}

/** The worker count a cell sets in its env, or null when it sets none. */
function workersSet(id: string): number | null {
  const env = inspect<string[]>(id, ".Config.Env");
  const v = env.find((e) => e.startsWith(`${SETTING}=`))?.slice(SETTING.length + 1);
  return v === undefined || v === "" ? null : Number(v);
}

/** Starts a fresh cell, checks nothing is left in it from an earlier run, and returns its ID once its packages are installed. */
async function freshCell(world: object): Promise<string> {
  const c = ctx(world);
  const id = await localLauncher(c, SUITE_SCRIPT).start(cellEnv(c, `suite-${c.containers.length + 1}`));
  await until("the cell cloning this repo and installing its packages", 30 * 60_000, () => {
    assert.ok(running(id), `the cell stopped before the suite ran:\n${sh(["logs", "--tail", "40", id]).out}`);
    return readIn(id, "/tmp/ready") !== null;
  });
  const left = sh(["exec", id, "sh", "-c", "cd /tmp/repo && ls -d reports 2>/dev/null; git status --porcelain; ls /tmp/exit /tmp/bdd.log 2>/dev/null"]);
  assert.equal(left.out.trim(), "", `the cell has files left from an earlier run:\n${left.out}`);
  return id;
}

/** Runs the suite in cell `id` and records the run. */
async function runSuite(world: object, id: string): Promise<Run548> {
  const c = ctx(world);
  const t0 = Date.now();
  assert.equal(sh(["exec", id, "touch", "/tmp/go"]).status, 0, "couldn't start the suite in the cell");
  await until("the suite finishing", SUITE.timeout - 10 * 60_000, () => readIn(id, "/tmp/exit") !== null || !running(id));
  const exit = readIn(id, "/tmp/exit");
  const report = readIn(id, "/tmp/repo/reports/bdd.ndjson") ?? "";
  const seconds = Number(readIn(id, "/tmp/seconds") ?? NaN);
  const set = workersSet(id) ?? DEFAULT_WORKERS;
  const r: Run548 = {
    id,
    exit: exit === null ? null : Number(exit.trim()),
    set,
    ...tally(report),
    ms: Number.isFinite(seconds) ? seconds * 1000 : Date.now() - t0,
    out: readIn(id, "/tmp/bdd.log") ?? sh(["logs", "--tail", "60", id]).out,
  };
  c.runs.push(r);
  return r;
}

function oomKilled(id: string): boolean {
  const s = inspect<{ OOMKilled: boolean }>(id, ".State");
  const events = readIn(id, "/sys/fs/cgroup/memory.events") ?? "";
  return s.OOMKilled || Number(/^oom_kill (\d+)$/m.exec(events)?.[1] ?? 0) > 0;
}

function lastRun(c: Ctx): Run548 {
  const r = c.runs.at(-1);
  assert.ok(r, "the suite never ran");
  return r;
}

Before({ tags: "@pbi-548 and @local" }, function () {
  ctx(this).local = true;
});

After({ tags: "@pbi-548" }, function () {
  for (const id of ctx(this).containers) sh(["rm", "-f", id]);
});

// ---- @ac-1: the limits the factory asks Docker for ----

When("the factory starts a cell for item {string}", long, async function (item: string) {
  await startCells(this, [item]);
});

When("the factory starts cells for items {string}, {string} and {string}", long, async function (a: string, b: string, cc: string) {
  await startCells(this, [a, b, cc]);
});

When("the factory starts cells for items {string} and {string}", long, async function (a: string, b: string) {
  await startCells(this, [a, b]);
});

Then("Docker is asked to start the cell with a limit of 2 CPUs", function () {
  assertCpus(limitsOf(startsOf(ctx(this), 1)[0]), "the cell");
});

Then("Docker is asked to start the cell with a limit of 6 GB of memory", function () {
  assertMemory(limitsOf(startsOf(ctx(this), 1)[0]), "the cell");
});

Then("Docker is asked to start the cell with a limit of 2 CPUs and 6 GB of memory", function () {
  const l = limitsOf(startsOf(ctx(this), 1)[0]);
  assertCpus(l, "the cell");
  assertMemory(l, "the cell");
});

Then("Docker is asked to start each of the {int} cells with a limit of 2 CPUs", function (n: number) {
  startsOf(ctx(this), n).forEach((args, i) => assertCpus(limitsOf(args), `cell ${i + 1}`));
});

Then("Docker is asked to start each of the {int} cells with a limit of 6 GB of memory", function (n: number) {
  startsOf(ctx(this), n).forEach((args, i) => assertMemory(limitsOf(args), `cell ${i + 1}`));
});

Then("the cell is still started on the cells' own network", function () {
  const opts = runOptions(startsOf(ctx(this), 1)[0]);
  assert.deepEqual(pairs(opts).filter(([f]) => f === "--network"), [["--network", CELL_NETWORK]], `the cell isn't started on ${CELL_NETWORK} alone`);
});

Then("the cell is still removed once it exits", function () {
  const opts = runOptions(startsOf(ctx(this), 1)[0]);
  assert.ok(opts.includes("--rm"), "the cell isn't started with --rm, so it's kept once it exits");
});

Then("the cell still gets the same settings it gets today, and no others", function () {
  const c = ctx(this);
  const args = startsOf(c, 1)[0];
  assert.equal(args[0], "run", "the cell isn't started with docker run");
  assert.equal(args.at(-1), IMAGE, "the cell's image isn't the last argument, so it's given a command of its own");
  const env = c.envs[0];
  const credential = `${env.RUN_ID}.${env.GENERATION}.${env.RUN_TOKEN}`;
  const model = cellModelEnv({ gatewayUrl: `${env.CONTROL_URL}/internal/model`, credential });
  const today: [string, string][] = [
    ["-d", ""], ["--rm", ""], ["--network", CELL_NETWORK], ["--label", `${CELL_LABEL}=1`],
    ["--memory", String(MEMORY)], ["--memory-swap", String(MEMORY)], ["--pids-limit", "4096"],
  ];
  const cpu = new Set(["--cpus", "--cpu-quota", "--cpu-period"]);
  const got = pairs(args).filter(([f]) => !cpu.has(f));
  const flags = got.filter(([f]) => f !== "-e");
  const sort = (xs: [string, string][]) => xs.map(([f, v]) => `${f} ${v}`.trim()).sort();
  assert.deepEqual(sort(flags), sort(today), "the cell's Docker settings, besides its CPU limit, aren't the ones it gets today");
  const vars = new Map(got.filter(([f]) => f === "-e").map(([, v]) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]));
  const want = [...Object.keys(env), ...Object.keys(model), ...EGRESS_VARS].sort();
  assert.deepEqual([...vars.keys()].sort(), [...new Set(want)].sort(), "the cell's variables aren't the ones it gets today");
  for (const [k, v] of Object.entries({ ...env, ...model })) assert.equal(vars.get(k), v, `the cell's ${k} isn't what it gets today`);
});

Given("Docker refuses to start any container with a limit of 2 CPUs, saying {string}", function (reason: string) {
  ctx(this).refuse = reason;
});

Then("starting the cell fails with Docker's reason {string}", function (reason: string) {
  const c = ctx(this);
  assert.ok(c.error !== undefined, `the cell started (${c.started.length} started), so nothing failed`);
  const e = c.error as { message?: string; stderr?: string };
  const text = `${e.message ?? ""}\n${e.stderr ?? ""}`.toLowerCase();
  assert.ok(text.includes(reason.toLowerCase()), `starting the cell failed without Docker's reason "${reason}": ${e.message ?? String(c.error)}`);
});

Then("no cell was started without a limit of 2 CPUs and 6 GB of memory", function () {
  const c = ctx(this);
  c.started.forEach((args, i) => {
    const l = limitsOf(args);
    assertCpus(l, `started cell ${i + 1}`);
    assertMemory(l, `started cell ${i + 1}`);
  });
});

// ---- @local: real cells in the owner's Docker ----

Given("the factory runs in the owner's Docker", function () {
  const info = sh(["info", "--format", "{{.ServerVersion}}"]);
  assert.equal(info.status, 0, `Docker isn't running: ${info.out}`);
  assert.equal(sh(["image", "inspect", IMAGE]).status, 0, `the image ${IMAGE} isn't built`);
  assert.equal(sh(["network", "inspect", CELL_NETWORK]).status, 0, `the network ${CELL_NETWORK} doesn't exist; is "aspire run" up?`);
  assert.equal(running(EGRESS), true, `the egress proxy ${EGRESS} isn't running; is "aspire run" up?`);
});

When("the cell is running", long, async function () {
  const c = ctx(this);
  assert.ok(c.error === undefined, `the cell didn't start: ${String(c.error)}`);
  const id = cellOf(c, [...c.cells.keys()][0]);
  await until("the cell running", 30_000, () => running(id));
});

When("both cells are running", long, async function () {
  const c = ctx(this);
  assert.ok(c.error === undefined, `a cell didn't start: ${String(c.error)}`);
  assert.equal(c.cells.size, 2, `${c.cells.size} cells started, not 2`);
  for (const id of c.cells.values()) await until("both cells running", 30_000, () => running(id));
});

Then("`docker inspect` on the cell shows a limit of 2 CPUs", function () {
  const c = ctx(this);
  assertInspectedCpus(c.subject ?? cellOf(c, [...c.cells.keys()][0]), "the cell");
});

Then("`docker inspect` on the cell shows a limit of 6 GB of memory", function () {
  const c = ctx(this);
  assertInspectedMemory(c.subject ?? cellOf(c, [...c.cells.keys()][0]), "the cell");
});

Then("`docker inspect` on each of the {int} cells shows a limit of 2 CPUs and 6 GB of memory", function (n: number) {
  const c = ctx(this);
  assert.equal(c.cells.size, n, `${c.cells.size} cells started, not ${n}`);
  for (const [item, id] of c.cells) {
    assertInspectedCpus(id, `item "${item}"'s cell`);
    assertInspectedMemory(id, `item "${item}"'s cell`);
  }
});

Given("the factory has started cells for items {string} and {string}, and both are running", long, async function (a: string, b: string) {
  const c = ctx(this);
  c.launcher = localLauncher(c, HOLD);
  await startCells(this, [a, b]);
  assert.ok(c.error === undefined, `a cell didn't start: ${String(c.error)}`);
  for (const id of c.cells.values()) await until("both cells running", 30_000, () => running(id));
});

When("a program in the cell for item {string} tries to hold {int} GB of memory", long, async function (item: string, gb: number) {
  const c = ctx(this);
  const id = cellOf(c, item);
  // Only a cell with a memory limit is told to go, so a run before the limit takes nothing from the VM.
  const limit = inspect<HostConfig>(id, ".HostConfig").Memory;
  assert.ok(limit > 0, "the cell has no memory limit, so its program wasn't told to go");
  assert.equal(sh(["exec", id, "sh", "-c", `echo ${gb * 1024 ** 3} > /tmp/go`]).status, 0, "couldn't start the program");
  let most = 0;
  const end = Date.now() + 120_000;
  while (Date.now() < end && running(id)) {
    const s = sh(["stats", "--no-stream", "--format", "{{.MemUsage}}", id]);
    const used = s.status === 0 ? bytes(s.out.split("/")[0].trim().replace(/i?B$/i, "")) : null;
    const held = Number(readIn(id, "/tmp/held") ?? 0);
    most = Math.max(most, used ?? 0, held);
    if (held >= gb * 1024 ** 3) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  c.held.set(item, most);
});

Then("the program in the cell for item {string} never holds more than {int} GB of memory", function (item: string, gb: number) {
  const most = ctx(this).held.get(item);
  assert.ok(most !== undefined, `the program in item "${item}"'s cell never ran`);
  assert.ok(most <= gb * 1024 ** 3, `the program in item "${item}"'s cell held ${most} bytes, more than ${gb} GB`);
});

Then("the cell for item {string} is still running", function (item: string) {
  assert.equal(running(cellOf(ctx(this), item)), true, `item "${item}"'s cell stopped`);
});

// ---- @ac-2 @local: the whole suite in a fresh cell ----

Given("a fresh cell, with no reports, databases or files left from earlier runs", SUITE, async function () {
  ctx(this).subject = await freshCell(this);
});

When("the cell runs `npm run bdd -- --tags {string}` on this repo's `main`", SUITE, async function (_tags: string) {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  const r = await runSuite(this, c.subject);
  p5(this).result = { status: r.exit, out: r.out };
});

When("a fresh cell runs `npm run bdd -- --tags {string}` on this repo's `main`, {int} times in a row", SUITES, async function (_tags: string, n: number) {
  for (let i = 0; i < n; i++) await runSuite(this, await freshCell(this));
});

Then("every scenario the run selects passed", function () {
  const r = lastRun(ctx(this));
  assert.ok(r.passed > 0, `no scenario passed:\n${r.out.slice(-4000)}`);
  assert.equal(r.failed, 0, `${r.failed} scenarios didn't pass:\n${r.out.slice(-4000)}`);
});

Then("`docker inspect` on the cell shows a limit of 2 CPUs and 6 GB of memory", function () {
  const c = ctx(this);
  const id = c.subject ?? cellOf(c, [...c.cells.keys()][0]);
  assertInspectedCpus(id, "the cell");
  assertInspectedMemory(id, "the cell");
});

Then("`docker inspect` on the cell shows it was never stopped for running out of memory", function () {
  const c = ctx(this);
  assert.ok(c.subject, "no cell was started");
  assert.equal(oomKilled(c.subject), false, "the cell was stopped for running out of memory");
});

Then("the suite ran in the number of workers the cell sets, or in 4 when the cell sets none", function () {
  const r = lastRun(ctx(this));
  assert.equal(r.workers, r.set, `the suite ran in ${r.workers} workers, not the ${r.set} the cell sets`);
});

Then("the owner is told how many workers ran, how many scenarios passed, failed and were skipped, and how long the run took", function () {
  const r = lastRun(ctx(this));
  assert.ok(r.workers > 0 && Number.isFinite(r.ms), "the run's workers or duration weren't read");
  const minutes = (r.ms / 60_000).toFixed(1);
  const summary = `PBI 548 suite run in cell ${r.id.slice(0, 12)}: ${r.workers} workers, ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped, ${minutes} min`;
  console.log(summary);
  (this as { attach?: (data: string, mediaType: string) => void }).attach?.(summary, "text/plain");
});

Then("each of the {int} runs exits 0", function (n: number) {
  const runs = ctx(this).runs;
  assert.equal(runs.length, n, `${runs.length} runs ran, not ${n}`);
  runs.forEach((r, i) => assert.equal(r.exit, 0, `run ${i + 1} exited ${r.exit}:\n${r.out.slice(-4000)}`));
});

Then("no cell was stopped for running out of memory in any of the {int} runs", function (n: number) {
  const runs = ctx(this).runs;
  assert.equal(runs.length, n, `${runs.length} runs ran, not ${n}`);
  runs.forEach((r, i) => assert.equal(oomKilled(r.id), false, `run ${i + 1}'s cell was stopped for running out of memory`));
});

Then("each of the {int} runs ran in the same number of workers", function (n: number) {
  const runs = ctx(this).runs;
  assert.equal(runs.length, n, `${runs.length} runs ran, not ${n}`);
  assert.deepEqual(runs.map((r) => r.workers), runs.map(() => runs[0].workers), "the runs ran in different numbers of workers");
});
