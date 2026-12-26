// Step definitions for features/pbi-695-nested-run-coordinator-hang.feature.
//
// A nested run is started the way PBI 396's steps start theirs: through its runSuite, which runs cucumber-js as
// `npm run bdd` does through src/bdd/nested-run.ts's nestedRun. "A scenario starts ..." is this file's stand-in for a
// scenario of the suite's own: it runs the nested runs one after another, as a step would, and its failure is the
// first error one of them throws. "The coordinator time limit is N seconds" sets NESTED_RUN_LIMITS.coordinatorMs, and
// an After hook puts it back.
//
// The practice suite is a feature file in a temp directory of the scenario's own, whose steps are
// features/fixtures/pbi-695-practice.ts's, which the nested run is given with --import. That file logs, from the
// coordinator, its pid, each worker thread it starts and each one that exits, and its own exit when it ends of itself,
// and from each worker, each scenario it starts and finishes. It holds the coordinator once its workers have all
// exited: for good, for a coordinator that "keeps running after its workers have exited", or for a set time. A
// practice suite whose scenarios block forever has its coordinator held for good too, as the coordinator of a nested
// run whose workers the kernel killed in a cell kept running. "Killed" workers exit their threads with code 137 once
// the test drops a file for them in a directory each one watches, as a process the kernel kills dies on the spot.
// PBI 158's nested run is given the same file, so the same log and the same kills hold for it.
//
// While a nested run lasts, this file watches its coordinator's pid every 50 ms, and keeps every process under it.
// The coordinator "was killed by the step" when it was gone without logging an exit of its own, before this file's
// guard killed it. The guard is what keeps a scenario from hanging when the step doesn't end the run: it kills the
// coordinator and every process under it once GUARD_MS has passed since the run's last worker exited, or once
// CAP_MS has passed since the run began. The times are each worker's exit as the coordinator logged it, and the
// moment this file saw the coordinator gone.
//
// The @local scenario runs `npm run bdd` in a container started from factory-cell:local under the cell's caps
// (src/scheduler/launcher.ts's CELL_CAPS), on a copy of this checkout, with the cell's command timeout from
// .factory/config.yml. NODE_OPTIONS preloads features/fixtures/pbi-695-cell-preload.ts into every node process there,
// and it logs each nested cucumber-js coordinator: its pid, its feature files and tags, and, when it ends of itself,
// whether its report holds a `testRunFinished`. The run's own report, reports/bdd.ndjson, says which scenario failed
// with which message.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseRepoConfig } from "../../src/config/repo-config.ts";
import { DEFAULT_COORDINATOR_MS, NESTED_RUN_LIMITS } from "../../src/bdd/nested-run.ts";
import { running } from "../../src/bdd/scenario-processes.ts";
import { descendants } from "../../src/bdd/watchdog.ts";
import { CELL_CAPS } from "../../src/scheduler/launcher.ts";
import { ctx as p390 } from "./pbi-390.steps.ts";
import { ctx as p396, featureFiles, runSuite, type Suite } from "./pbi-396.steps.ts";

const PRACTICE = resolve("features/fixtures/pbi-695-practice.ts");
/** How long after a nested run's last worker exited this file's guard kills a coordinator the step left running. */
const GUARD_MS = 45_000;
/** How long a nested run may last in all before the guard kills it, whatever its workers do. */
const CAP_MS = 10 * 60_000;
/** A nested run that loads the whole suite, waits for a nested-run slot and runs PBI 158's scenarios takes minutes. */
const RUN = { timeout: 20 * 60_000 };
const CELL = { timeout: 90 * 60_000 };

type Entry = {
  at: number;
  coordinator?: number;
  coordinatorExited?: number;
  workerStarted?: number;
  workerExited?: number;
  scenarioStarted?: string;
  scenarioFinished?: string;
  worker?: string;
  status?: string;
};

type Practice = { name: string; scenarios: { name: string; step: string }[]; after?: string };

type Observed = {
  name: string;
  files: string[];
  tags?: string;
  log: string;
  killDir: string;
  began: number;
  pid?: number;
  /** When this file first saw the coordinator gone. */
  gone?: number;
  /** When this file's guard killed the coordinator, which the step should have done. */
  guardKilled?: number;
  processes: Set<number>;
  suite?: Suite;
  error?: unknown;
  /** When runSuite returned or threw. */
  settled?: number;
  timer?: NodeJS.Timeout;
};

type Ctx = {
  dir?: string;
  practices: Map<string, Practice>;
  runs: Map<string, Observed>;
  body?: Promise<void>;
  failure?: { error: unknown };
  ended?: number;
  cell?: string;
  cellRun?: { status: number | null; ms: number; timeoutMs: number; out: string; log: string; report: string; ps: string };
};

function ctx(world: object): Ctx {
  const w = world as { pbi695?: Ctx };
  w.pbi695 ??= { practices: new Map(), runs: new Map() };
  return w.pbi695;
}

function dirOf(world: object): string {
  const c = ctx(world);
  c.dir ??= mkdtempSync(join(tmpdir(), "pbi695-"));
  return c.dir;
}

After({ timeout: 180_000 }, async function () {
  const c = (this as { pbi695?: Ctx }).pbi695;
  NESTED_RUN_LIMITS.coordinatorMs = DEFAULT_COORDINATOR_MS;
  if (!c) return;
  for (const r of c.runs.values()) {
    killAll(r);
    clearInterval(r.timer);
  }
  if (c.body) await Promise.race([c.body, new Promise((r) => setTimeout(r, 60_000))]);
  if (c.cell) spawnSync("docker", ["rm", "-f", c.cell], { encoding: "utf8", timeout: 60_000 });
  if (c.dir) rmSync(c.dir, { recursive: true, force: true });
});

// ---- the log a nested run's practice support code writes ----

function entries(r: Observed): Entry[] {
  if (!existsSync(r.log)) return [];
  return readFileSync(r.log, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as Entry];
    } catch {
      return [];
    }
  });
}

/** When the run's last worker exited, once every worker it started has. */
function lastWorkerExit(r: Observed): number | undefined {
  const e = entries(r);
  const started = e.filter((x) => x.workerStarted !== undefined).length;
  const exits = e.filter((x) => x.workerExited !== undefined);
  if (started === 0 || exits.length < started) return undefined;
  return Math.max(...exits.map((x) => x.at));
}

function killAll(r: Observed): void {
  for (const p of [...(r.pid ? [r.pid] : []), ...r.processes]) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // gone
    }
  }
}

/** Watches the coordinator while the run lasts, keeps the processes under it, and kills it all once the guard's time passes. */
function watchRun(r: Observed): void {
  r.timer = setInterval(() => {
    const now = Date.now();
    r.pid ??= entries(r).find((x) => x.coordinator !== undefined)?.coordinator;
    if (r.pid === undefined) {
      if (r.settled !== undefined) clearInterval(r.timer);
      return;
    }
    if (r.gone === undefined) {
      for (const p of descendants(r.pid)) r.processes.add(p);
      if (!running(r.pid)) r.gone = now;
    }
    if (r.gone === undefined && r.guardKilled === undefined) {
      const last = lastWorkerExit(r);
      if ((last !== undefined && now - last > GUARD_MS) || now - r.began > CAP_MS) {
        r.guardKilled = now;
        killAll(r);
      }
    }
    if (r.gone !== undefined && r.settled !== undefined) clearInterval(r.timer);
  }, 50);
}

/** Starts a nested run as PBI 396's step does, watched by this file, and gives back the promise of its end. */
function startRun(world: object, name: string, files: string[], extra: string[], env: NodeJS.ProcessEnv): { r: Observed; done: Promise<void> } {
  const dir = mkdtempSync(join(dirOf(world), "run-"));
  const tags = extra.includes("--tags") ? extra[extra.indexOf("--tags") + 1] : undefined;
  const r: Observed = { name, files, tags, log: join(dir, "log.ndjson"), killDir: join(dir, "kill"), began: Date.now(), processes: new Set() };
  mkdirSync(r.killDir);
  writeFileSync(r.log, "");
  ctx(world).runs.set(name, r);
  watchRun(r);
  const holder = {};
  const done = runSuite(holder, files, [...extra, "--import", PRACTICE], false, { ...env, PBI695_LOG: r.log, PBI695_KILL_DIR: r.killDir })
    .catch((error: unknown) => {
      r.error = error;
    })
    .finally(() => {
      r.settled = Date.now();
      r.suite = p396(holder).suite;
    });
  return { r, done };
}

/** Runs `runs` one after another, as one scenario's steps would, stopping at the first that fails, as a step would. */
function scenario(world: object, runs: (() => { r: Observed; done: Promise<void> })[]): void {
  const c = ctx(world);
  c.body = (async () => {
    for (const start of runs) {
      const { r, done } = start();
      await done;
      if (r.error !== undefined) {
        c.failure = { error: r.error };
        break;
      }
    }
    c.ended = Date.now();
  })();
}

async function waitFor(test: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (test()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return test();
}

/** Waits for the scenario's nested runs to end, and for every coordinator of theirs to be gone. */
async function ended(world: object): Promise<Ctx> {
  const c = ctx(world);
  assert.ok(c.body, "no scenario started a nested run");
  await c.body;
  await waitFor(() => [...c.runs.values()].every((r) => r.pid === undefined || r.gone !== undefined), 10_000);
  return c;
}

function run(c: Ctx, name = ""): Observed {
  const r = c.runs.get(name);
  assert.ok(r, `no nested run ${name ? `of "${name}" ` : ""}was started`);
  return r;
}

// ---- practice suites ----

function practiceFile(world: object, p: Practice): string[] {
  const dir = mkdtempSync(join(dirOf(world), `${p.name ? p.name.replace(/\W+/g, "-").toLowerCase() : "practice"}-`));
  const file = join(dir, "practice.feature");
  const body = p.scenarios.map((s) => `  Scenario: ${s.name}\n    Given ${s.step}\n`).join("\n");
  writeFileSync(file, `Feature: ${p.name || "A practice suite"}\n\n${body}`);
  return [file];
}

const PASSES = "the pbi-695 practice step passes";
const BLOCKS = "the pbi-695 practice step blocks forever, printing nothing";
const ORDINALS = ["one", "two", "three", "four", "five", "six"];
const numbered = (n: number, what: string) => Array.from({ length: n }, (_, i) => `${what} ${ORDINALS[i] ?? i + 1}`);

function practice(world: object, name = ""): Practice {
  const c = ctx(world);
  let p = c.practices.get(name);
  if (!p && name === "") {
    // PBI 390's step, or PBI 649's for one whose scenarios block forever, made the practice suite. This file runs a
    // suite of as many scenarios, each passing or blocking forever as theirs do. A suite whose scenarios block has its
    // coordinator keep running once its workers have exited, the case the coordinator time limit guards against.
    const given = p390(world).practice?.features.flatMap((f) => f.scenarios) ?? [];
    assert.ok(given.length > 0, "no practice suite was given");
    const blocks = given.every((x) => (x as { kind?: string }).kind === "block");
    p = { name, scenarios: given.map((x) => ({ name: x.name, step: blocks ? BLOCKS : PASSES })), ...(blocks ? { after: "never" } : {}) };
    c.practices.set(name, p);
  }
  assert.ok(p, `no practice suite "${name}" was given`);
  return p;
}

Given("a practice scenario {string} that runs for {int} seconds, prints nothing and passes", function (name: string, s: number) {
  ctx(this).practices.set("", { name: "", scenarios: [{ name, step: `the pbi-695 practice step runs for ${s} seconds, printing nothing` }] });
});

Given("the practice suite's coordinator keeps running after its workers have exited", function () {
  practice(this).after = "never";
});

Given("a practice suite {string} of {int} scenarios that each pass, whose coordinator ends {int} seconds after its workers have exited", function (name: string, n: number, s: number) {
  ctx(this).practices.set(name, { name, scenarios: numbered(n, `${name} passes`).map((x) => ({ name: x, step: PASSES })), after: String(s * 1_000) });
});

Given("a practice suite {string} of {int} scenarios that each pass, whose coordinator keeps running after its workers have exited", function (name: string, n: number) {
  ctx(this).practices.set(name, { name, scenarios: numbered(n, `${name} passes`).map((x) => ({ name: x, step: PASSES })), after: "never" });
});

Given("the coordinator time limit is {int} seconds", function (s: number) {
  NESTED_RUN_LIMITS.coordinatorMs = s * 1_000;
});

function startPractice(world: object, name: string, workers: number): () => { r: Observed; done: Promise<void> } {
  const p = practice(world, name);
  const files = practiceFile(world, p);
  return () => startRun(world, name, files, ["--parallel", String(workers)], p.after ? { PBI695_AFTER_WORKERS: p.after } : {});
}

When("a scenario starts the practice suite as a nested run with {int} worker(s)", function (n: number) {
  scenario(this, [startPractice(this, "", n)]);
});

When("a scenario starts {string} and then {string}, each as a nested run with {int} workers", function (a: string, b: string, n: number) {
  scenario(this, [startPractice(this, a, n), startPractice(this, b, n)]);
});

When("both workers of the nested run are killed while their scenarios run", RUN, async function () {
  const r = run(ctx(this));
  const started = () => new Set(entries(r).filter((x) => x.scenarioStarted !== undefined).map((x) => x.worker)).size >= 2;
  // A run that never starts both scenarios is left as it is; the Thens say what happened.
  if (!(await waitFor(() => started() || r.settled !== undefined, RUN.timeout - 60_000))) return;
  writeFileSync(join(r.killDir, "all"), "");
  await waitFor(() => lastWorkerExit(r) !== undefined || r.settled !== undefined, 30_000);
});

When("PBI 396's step runs every scenario of PBI {int} not tagged @local as a nested run", function (pbi: number) {
  // Workers killed in a cell left their coordinator running, so this run's coordinator keeps running once they've exited.
  scenario(this, [() => startRun(this, `PBI ${pbi}`, featureFiles(pbi), ["--tags", "not @local"], { PBI695_AFTER_WORKERS: "never" })]);
});

When("every worker of that nested run is killed once it has started a scenario, as the kernel kills one at the cell's memory cap", RUN, async function () {
  const [r] = [...ctx(this).runs.values()];
  assert.ok(r, "no nested run was started");
  const killed = new Set<string>();
  await waitFor(() => {
    for (const e of entries(r)) {
      if (e.scenarioStarted === undefined || !e.worker || killed.has(e.worker)) continue;
      killed.add(e.worker);
      writeFileSync(join(r.killDir, e.worker), "");
    }
    return lastWorkerExit(r) !== undefined || r.settled !== undefined;
  }, RUN.timeout - 60_000);
});

// ---- what happened to a nested run ----

const secs = (ms: number) => `${(ms / 1_000).toFixed(1)} seconds`;

// What the step did, not how long it took (#783's guard): the coordinator is gone, the step killed it rather than this
// file's own guard, and it never logged an exit of its own. The failure message says which time limit ran out.
function assertStepKilled(r: Observed, from: number | undefined, after: string): void {
  assert.ok(from !== undefined, `the workers of the nested run ${r.name ? `of "${r.name}" ` : ""}didn't all exit: ${JSON.stringify(entries(r))}`);
  if (r.guardKilled !== undefined) assert.fail(`the step didn't kill the coordinator: it was still running ${secs(r.guardKilled - from)} after ${after}, when the test killed it`);
  assert.ok(r.gone !== undefined, "the coordinator is still running");
  const own = entries(r).find((x) => x.coordinatorExited !== undefined);
  if (own) assert.fail(`the coordinator wasn't killed: it ended of itself ${secs(own.at - from)} after ${after}`);
}

Then("both workers of the nested run exited", RUN, async function () {
  const r = run(await ended(this));
  const exits = entries(r).filter((x) => x.workerExited !== undefined);
  assert.equal(exits.length, 2, `${exits.length} workers of the nested run exited: ${JSON.stringify(entries(r))}`);
});

Then("the step killed the coordinator after the last worker exited", RUN, async function () {
  const r = run(await ended(this));
  assertStepKilled(r, lastWorkerExit(r), "the last worker exited");
});

Then("the step killed the coordinator after the last worker was killed", RUN, async function () {
  const r = run(await ended(this));
  assertStepKilled(r, lastWorkerExit(r), "the last worker was killed");
});

Then("the step killed the coordinator after the worker exited", RUN, async function () {
  const r = run(await ended(this));
  assertStepKilled(r, lastWorkerExit(r), "the worker exited");
});

Then("the step killed the coordinator of {string} after its last worker exited", RUN, async function (name: string) {
  const r = run(await ended(this), name);
  assertStepKilled(r, lastWorkerExit(r), "its last worker exited");
});

Then("the step didn't kill the coordinator of {string}", RUN, async function (name: string) {
  const r = run(await ended(this), name);
  assert.ok(r.guardKilled === undefined, `the coordinator of "${name}" was still running when the test killed it`);
  assert.ok(entries(r).some((x) => x.coordinatorExited !== undefined), `the coordinator of "${name}" didn't end of itself: ${JSON.stringify(entries(r))}`);
});

function failure(c: Ctx): string {
  assert.ok(c.failure, "the scenario didn't fail: every nested run it started returned");
  const e = c.failure.error;
  return e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
}

Then("the scenario fails", RUN, async function () {
  failure(await ended(this));
});

function assertNames(message: string, r: Observed): void {
  for (const f of r.files) assert.ok(message.includes(f), `the failure doesn't name the nested run's feature file ${f}: ${message}`);
  if (r.tags) assert.ok(message.includes(r.tags), `the failure doesn't name the nested run's tags "${r.tags}": ${message}`);
  assert.match(message, /(didn't|did not|never) finish/i, `the failure doesn't say the nested run didn't finish: ${message}`);
}

Then("its failure names the practice suite's nested run as the one that didn't finish", RUN, async function () {
  const c = await ended(this);
  assertNames(failure(c), run(c));
});

Then("its failure names the nested run of {string} as the one that didn't finish", RUN, async function (name: string) {
  const c = await ended(this);
  assertNames(failure(c), run(c, name));
});

Then("its failure names the nested run of PBI {int}'s scenarios not tagged @local as the one that didn't finish", RUN, async function (pbi: number) {
  const c = await ended(this);
  const r = run(c, `PBI ${pbi}`);
  assert.equal(r.tags, "not @local");
  assertNames(failure(c), r);
});

Then("its failure doesn't name the nested run of {string}", RUN, async function (name: string) {
  const c = await ended(this);
  const message = failure(c);
  for (const f of run(c, name).files) assert.ok(!message.includes(f), `the failure names the nested run of "${name}" too: ${message}`);
});

Then("its failure says the nested run's workers had all exited and its coordinator was still running after {int} seconds", RUN, async function (s: number) {
  const message = failure(await ended(this));
  assert.match(message, /workers had all exited/i, `the failure doesn't say the nested run's workers had all exited: ${message}`);
  assert.ok(new RegExp(`coordinator was still running after ${s} seconds`, "i").test(message), `the failure doesn't say its coordinator was still running after ${s} seconds: ${message}`);
});

function assertNoneRunning(r: Observed): void {
  const left = [...(r.pid ? [r.pid] : []), ...r.processes].filter((p) => running(p));
  const ps = left.length ? spawnSync("ps", ["-o", "pid,ppid,pgid,stat,args", "-p", left.join(",")], { encoding: "utf8" }).stdout.replace(/\s+/g, " ").slice(0, 3000) : "";
  assert.deepEqual(left, [], `processes of the nested run still running: ${left.join(", ")}\n${ps}`);
}

Then("no process of the nested run is still running", RUN, async function () {
  assertNoneRunning(run(await ended(this)));
});

Then("no process of that nested run is still running", RUN, async function () {
  const [r] = [...(await ended(this)).runs.values()];
  assertNoneRunning(r);
});

Then("the nested run's report holds no `testRunFinished`", RUN, async function () {
  const r = run(await ended(this));
  assert.ok(!r.suite?.finished, "the nested run's report holds a testRunFinished");
});

Then("the nested run of {string} ended with a `testRunFinished` in its report", RUN, async function (name: string) {
  const r = run(await ended(this), name);
  assert.ok(r.suite?.finished, `the nested run of "${name}" has no testRunFinished in its report`);
});

Then("{string} passed in the nested run's report", RUN, async function (name: string) {
  const r = run(await ended(this));
  const k = r.suite?.cases.find((x) => x.name === name);
  assert.ok(k, `"${name}" isn't in the nested run's report`);
  assert.ok(k.statuses.every((s) => s === "PASSED"), `"${name}" didn't pass: ${JSON.stringify(k.statuses)}`);
});

Then("the coordinator was still running when {string} finished", RUN, async function (name: string) {
  const r = run(await ended(this));
  const done = entries(r).find((x) => x.scenarioFinished === name);
  assert.ok(done, `"${name}" never finished`);
  assert.ok(r.pid !== undefined && (r.gone === undefined || r.gone > done.at), `the coordinator was gone before "${name}" finished`);
});

// It checks that the step ended of itself, not how soon (#783's guard): the step's failure says which limit ran out.
Then("the step ends of itself after the last worker is killed", RUN, async function () {
  const c = await ended(this);
  const [r] = [...c.runs.values()];
  const last = lastWorkerExit(r);
  assert.ok(last !== undefined, `the nested run's workers didn't all exit: ${JSON.stringify(entries(r))}`);
  assert.ok(r.guardKilled === undefined, `the step didn't end: its nested run was still running ${secs(r.guardKilled! - last)} after the last worker was killed, when the test killed it`);
  assert.ok(c.ended !== undefined, "the step didn't end");
});

// ---- @local: the @pbi-396 scenarios in a fresh cell under the cell's caps ----

const IMAGE = "factory-cell:local";

function docker(args: string[], timeout = 120_000): { status: number | null; out: string } {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout, maxBuffer: 1024 ** 3 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Copies the mounted checkout to /tmp/repo, installs its packages, marks it ready, and stays up. */
const PREPARE = `set -u; mkdir -p /tmp/repo && cd /checkout && tar --exclude=./node_modules --exclude=./reports -cf - . | tar -C /tmp/repo -xf - \
&& cd /tmp/repo && npm ci > /tmp/install.log 2>&1 && touch /tmp/ready || exit 1; exec sleep infinity`;

// "the factory runs in the owner's Docker" is pbi-548's step, which checks Docker, the image, the cell network and
// the egress proxy. Defining it here too made this scenario ambiguous.

// The step mounts the checkout it runs from and never checks out a branch.
async function runInFreshCell(this: object, tags: string): Promise<void> {
  const c = ctx(this);
  const timeoutMs = parseRepoConfig(existsSync(".factory/config.yml") ? readFileSync(".factory/config.yml", "utf8") : null).commandTimeoutMinutes! * 60_000;
  const caps = ["--cpus", String(CELL_CAPS.cpus), "--memory", CELL_CAPS.memory, "--memory-swap", CELL_CAPS.memory, "--pids-limit", String(CELL_CAPS.pids)];
  const started = docker(["run", "-d", ...caps, "-v", `${process.cwd()}:/checkout:ro`, "--entrypoint", "sh", IMAGE, "-c", PREPARE]);
  assert.equal(started.status, 0, `the cell didn't start: ${started.out}`);
  c.cell = started.out.trim();
  const ready = await waitFor(() => docker(["exec", c.cell!, "test", "-e", "/tmp/ready"]).status === 0, 30 * 60_000);
  assert.ok(ready, `the cell wasn't ready within 30 minutes: ${docker(["exec", c.cell, "cat", "/tmp/install.log"]).out}`);
  const log = "/tmp/pbi695-nested.ndjson";
  const command = `NODE_OPTIONS="--import /tmp/repo/features/fixtures/pbi-695-cell-preload.ts" PBI695_CELL_LOG=${log} npm run bdd -- --tags '${tags.replace(/'/g, `'\\''`)}' 2>&1`;
  const began = Date.now();
  const r = spawnSync("docker", ["exec", "-w", "/tmp/repo", c.cell, "timeout", "-s", "KILL", String(timeoutMs / 1_000), "sh", "-c", command], { encoding: "utf8", maxBuffer: 1024 ** 3 });
  const ms = Date.now() - began;
  const read = (file: string) => docker(["exec", c.cell!, "cat", file]).out;
  c.cellRun = { status: r.status, ms, timeoutMs, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, log: read(log), report: read("/tmp/repo/reports/bdd.ndjson"), ps: docker(["exec", c.cell, "ps", "-eo", "pid,args"]).out };
}

When("a fresh cell, under the cell's caps, runs `npm run bdd -- --tags {string}` on a copy of the checkout it runs from", CELL, runInFreshCell);

function cellRun(world: object): NonNullable<Ctx["cellRun"]> {
  const r = ctx(world).cellRun;
  assert.ok(r, "the cell ran nothing");
  return r;
}

type NestedRecord = { pid: number; files: string[]; tags?: string; ended?: boolean; finished?: boolean };

function nestedRuns(world: object): NestedRecord[] {
  const byPid = new Map<number, NestedRecord>();
  for (const line of cellRun(world).log.split("\n").filter(Boolean)) {
    let m: NestedRecord & { exited?: boolean };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    const r = byPid.get(m.pid) ?? { pid: m.pid, files: [] };
    if (m.files) Object.assign(r, { files: m.files, tags: m.tags });
    if (m.exited) Object.assign(r, { ended: true, finished: m.finished });
    byPid.set(m.pid, r);
  }
  return [...byPid.values()];
}

/** Each failed scenario of the run's own report, with the messages its steps failed with. */
function failedScenarios(report: string): { name: string; messages: string[]; timedOut: boolean }[] {
  const pickles = new Map<string, string>();
  const cases = new Map<string, string>();
  const started = new Map<string, { name: string; messages: string[]; failed: boolean }>();
  const out: { name: string; messages: string[]; timedOut: boolean }[] = [];
  for (const line of report.split("\n").filter(Boolean)) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.pickle) pickles.set(m.pickle.id, m.pickle.name);
    if (m.testCase) cases.set(m.testCase.id, m.testCase.pickleId);
    if (m.testCaseStarted) started.set(m.testCaseStarted.id, { name: pickles.get(cases.get(m.testCaseStarted.testCaseId) ?? "") ?? "", messages: [], failed: false });
    if (m.testStepFinished) {
      const k = started.get(m.testStepFinished.testCaseStartedId);
      const res = m.testStepFinished.testStepResult;
      if (k && res.status === "FAILED") {
        k.failed = true;
        k.messages.push(res.message ?? res.exception?.message ?? "");
      }
    }
    if (m.testCaseFinished?.willBeRetried === false) {
      const k = started.get(m.testCaseFinished.testCaseStartedId);
      if (k?.failed) out.push({ name: k.name, messages: k.messages, timedOut: k.messages.some((x) => /timed out/i.test(x)) });
    }
  }
  return out;
}

/** For each nested run, whether it finished, or the scenario whose failure named it. */
function verdicts(world: object): { run: NestedRecord; finished: boolean; namedBy?: string }[] {
  const failed = failedScenarios(cellRun(world).report);
  return nestedRuns(world).map((run) => {
    if (run.finished) return { run, finished: true };
    const by = failed.find((f) => !f.timedOut && f.messages.some((m) => run.files.every((x) => m.includes(x)) && (!run.tags || m.includes(run.tags))));
    return { run, finished: false, namedBy: by?.name };
  });
}

Then("the command ends with an exit status of its own before the cell's command timeout", function () {
  const r = cellRun(this);
  assert.ok(r.ms < r.timeoutMs, `the command ran ${secs(r.ms)}, up to the cell's command timeout of ${secs(r.timeoutMs)}`);
  assert.ok(r.status !== null && r.status !== 137, `the command didn't end with a status of its own: ${r.status}\n${r.out.slice(-4_000)}`);
});

Then(
  "every nested run the scenarios started either ended with a `testRunFinished` in its report, or the scenario that started it failed within its time limit and named that nested run",
  function () {
    const v = verdicts(this);
    assert.ok(v.length > 0, `the scenarios started no nested run that the cell's log shows:\n${cellRun(this).log}`);
    const bad = v.filter((x) => !x.finished && !x.namedBy).map((x) => `${x.run.files.join(" ")} ${x.run.tags ?? ""}`.trim());
    assert.deepEqual(bad, [], "nested runs that neither finished nor were named by a scenario's failure");
  },
);

Then("no process of any nested run is still running in the cell", function () {
  const r = cellRun(this);
  const left = r.ps.split("\n").filter((l) => /cucumber\.js/.test(l));
  assert.deepEqual(left, [], "cucumber-js processes still running in the cell");
});

Then("the owner is told, for each nested run, whether it finished or which scenario's failure named it", function () {
  const v = verdicts(this);
  assert.ok(v.length > 0, "the scenarios started no nested run that the cell's log shows");
  const lines = v.map((x) => `${x.run.files.join(" ")}${x.run.tags ? ` --tags "${x.run.tags}"` : ""}: ${x.finished ? "finished" : x.namedBy ? `named by the failure of "${x.namedBy}"` : "neither finished nor named"}`);
  assert.ok(v.every((x) => x.finished || x.namedBy), lines.join("\n"));
  (this as { log?: (s: string) => void }).log?.(lines.join("\n"));
});
