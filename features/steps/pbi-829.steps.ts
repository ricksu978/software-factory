// Step definitions for features/pbi-829-run-end-check-freed-port-taken-again.feature.
//
// The check is #468's "every port a BFF in the run listened on is free" (features/steps/pbi-468.steps.ts:640). Its
// step and this file's "the check ... is made" both call that file's portCheck, so they make the very same check.
//
// @ac-1 runs #468's real BDD runs through #468's own steps, which keep the run and its BFFs' records in #468's context.
// "Another process" is a node process the test starts itself, outside the run: an HTTP server on the port it's given.
//
// @ac-2's "finished BDD run" is one the test makes itself, so it can leave a BFF of the run running: it starts one
// stand-in BFF (features/fixtures/pbi-468-bff.ts) per practice scenario, "Practice 1" to "Practice 4", each writing its
// record to the run's records file as a BFF of a real run does, waits until each answers, then stops every BFF but the
// ones the scenario keeps running. A kept BFF that "no longer listens" is sent SIGUSR2, on which the stand-in closes
// its server and keeps running. The run goes into #468's context as its last run, so the check reads it as any other.
//
// @ac-3 runs bdd:repeat through #376's steps, with a temp directory of the scenario's own as TMPDIR. Every nested run
// under it, #468's practice runs included, makes its scratch directory there, and #468's stand-in BFFs write their
// records into those. The other process watches that directory, and as soon as a recorded BFF's process is gone, opens
// a server on its port and says so on its stdout. Its TMPDIR is its own, so it never takes a port of a run outside it.
// The scenario "as CI runs it" has no Given: a Before hook starts the same process for it, in place of the rest of the
// suite's servers, which in CI take a freed port only now and then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answers } from "./pbi-288.steps.ts";
import { ctx as p376 } from "./pbi-376.steps.ts";
import { ctx as p468, FAKE_BFF, portCheck, readRecords, recordsIn, running, type BffRecord } from "./pbi-468.steps.ts";
import { startChildOnFreePort } from "../support/port-clash.ts";
import { livenessCheckFailed, livenessCheckPassed, madeLivenessCheck } from "./pbi-993.steps.ts";
import { tryWaitFor, waitFor } from "../../src/testing/wait.ts";
import { madeRepeatCheck, repeatCheckPassed } from "./pbi-681.steps.ts";

export { ctx as pbi829 };

const repo = process.cwd();
const PRACTICES = 4;

type Other = { child: ChildProcess; port: number };
type Ctx = {
  /** Whether the scenario's finished run is one this file makes, not yet made. */
  finished?: boolean;
  /** The exit code the finished run this file makes ends with: 1, a run that didn't pass, unless a step sets 0 (#1180). */
  status?: number;
  /** The run's BFFs kept running after the run ended. */
  kept: BffRecord[];
  /** The servers other processes opened on ports the run's BFFs freed. */
  others: Other[];
  /** The other process that takes each port a BFF frees under bdd:repeat, and the ports it took. */
  watcher?: { child: ChildProcess; taken: number[]; out: string[] };
  /** The check's result: undefined when it passes, and its message otherwise. */
  check?: { failure: string | undefined };
  dirs: string[];
  children: ChildProcess[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi829?: Ctx };
  w.pbi829 ??= { kept: [], others: [], dirs: [], children: [] };
  return w.pbi829;
}

const kill = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already
  }
};

After({ tags: "@pbi-829", timeout: 60_000 }, async function () {
  cleanUp(this);
});

/** Kills every process PBI 829's and PBI 468's steps started, and removes their directories. */
export function cleanUp(world: object): void {
  const w = world as { pbi829?: Ctx; pbi468?: object };
  const c = w.pbi829;
  if (c) for (const ch of c.children) if (ch.exitCode === null && ch.signalCode === null) kill(ch.pid);
  // #468's After runs for @pbi-468 only, so its context's processes and directories are cleaned up here.
  if (w.pbi468) {
    const h = p468(world);
    for (const ch of h.children) if (ch.exitCode === null && ch.signalCode === null) kill(ch.pid);
    for (const r of recordsIn(h)) if (r.event === "bff") kill(r.pid);
    for (const pid of h.pids) kill(pid);
    if (h.outside) kill(h.outside.pid);
    for (const d of h.dirs) rmSync(d, { recursive: true, force: true });
  }
  if (c) for (const d of c.dirs) rmSync(d, { recursive: true, force: true });
}

/**
 * Resolves once `child` has printed `line`, through the shared wait helper (#1211), and fails if it exits first or
 * the helper's limit passes. Either failure shows what it printed.
 */
async function printed(child: ChildProcess, out: string[], line: string, what: string): Promise<void> {
  try {
    await waitFor(`${what} says "${line}"`, () => {
      if (out.join("").includes(line)) return true;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`${what} exited with code ${child.exitCode}, signal ${child.signalCode}, before it said "${line}"`);
      }
      return false;
    });
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}:\n${out.join("")}`);
  }
}

function capture(child: ChildProcess): string[] {
  const out: string[] = [];
  for (const s of [child.stdout, child.stderr]) s?.on("data", (b: Buffer) => out.push(b.toString()));
  return out;
}

// ---- another process on a freed port ----

const OTHER_SERVER = `import { createServer } from "node:http";
const port = Number(process.env.PORT);
const server = createServer((_req, res) => res.end("the other process's server\\n"));
server.on("error", (e) => { console.error(String(e)); process.exit(1); });
server.listen(port, () => console.log("the other process listens on port " + port));
`;

/**
 * Starts another process, outside any BDD run, that opens a server on `port`, and waits until it listens. Resolves
 * false when the port was taken already: between a BFF's exit and this listen, a scenario in another cucumber worker
 * may pick the freed port for a server of its own, which leaves the port taken, as the scenarios set up.
 */
async function openOther(world: object, port: number): Promise<boolean> {
  const c = ctx(world);
  const child = spawn(process.execPath, ["--input-type=module", "-e", OTHER_SERVER], {
    cwd: repo,
    env: { PATH: process.env.PATH ?? "", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  c.children.push(child);
  const out = capture(child);
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await printed(child, out, `listens on port ${port}`, `the other process on port ${port}`);
  } catch (e) {
    if (child.exitCode === null) throw e;
    // Its "exit" can come before the last of its stderr is read.
    await closed;
    if (out.join("").includes("EADDRINUSE")) return false;
    throw e;
  }
  c.others.push({ child, port });
  return true;
}

/** The run's BFFs: those of the last run in #468's context. */
function runBffs(world: object): BffRecord[] {
  const run = p468(world).run;
  assert.ok(run, "no BDD run ran");
  const list = run.records.filter((r): r is BffRecord => r.event === "bff");
  assert.ok(list.length > 0, `the run started no BFF:\n${run.out.split("\n").slice(-40).join("\n")}`);
  return list;
}

/** The run's BFFs that have exited, kept by no step of this scenario, whose ports no other process has taken yet. */
async function exitedBffs(world: object): Promise<BffRecord[]> {
  const c = ctx(world);
  const list = runBffs(world).filter((b) => !c.kept.some((k) => k.pid === b.pid) && !c.others.some((o) => o.port === b.port));
  // A BFF the run stopped may take a moment to be gone after the run's own process.
  const ok = await tryWaitFor("the run's BFFs have exited", () => !list.some((b) => running(b.pid)));
  const left = list.filter((b) => running(b.pid));
  assert.ok(ok, `the run's BFFs ${left.map((b) => `${b.pid} on port ${b.port}`).join(", ")} haven't exited`);
  return list;
}

const ONE_PORT = /^another process opens a server on the port (?:one|another) of the run's BFFs listened on, after that BFF has exited$/;

// A Given in one scenario and a When in others: cucumber matches a step whatever its keyword.
When(ONE_PORT, { timeout: 5 * 60_000 }, async function () {
  const list = await exitedBffs(this);
  assert.ok(list.length > 0, "no BFF of the run has exited whose port is still to take");
  // A port another worker's scenario took first is passed over for the next one; the run has 2 or 4 of them.
  const tried: number[] = [];
  for (const port of new Set(list.map((b) => b.port))) {
    if (await openOther(this, port)) return;
    tried.push(port);
  }
  assert.fail(`every port the run's exited BFFs freed was taken by another process first: ${tried.join(", ")}`);
});

When("another process opens a server on each port the run's BFFs listened on, after the BFF on it has exited", { timeout: 10 * 60_000 }, async function () {
  const ports = [...new Set((await exitedBffs(this)).map((b) => b.port))];
  assert.ok(ports.length > 0, "no BFF of the run has exited");
  // A port some process outside the run took first is taken already, which is the state this step sets up.
  for (const port of ports) await openOther(this, port);
});

// ---- the check ----

// #1180's check "no BFF process the run started is still running" is the same check: both call #468's portCheck.
const CHECKS = ["every port a BFF in the run listened on is free", "no BFF process the run started is still running"];

When("the check {string} is made", { timeout: 60_000 }, async function (name: string) {
  assert.ok(CHECKS.includes(name), `PBI 829's steps make no check "${name}"`);
  ctx(this).check = { failure: await portCheck(this) };
});

function checkResult(world: object): { failure: string | undefined } {
  const r = ctx(world).check;
  assert.ok(r, "the check was never made");
  return r;
}

// #993's liveness check scenarios share these two step texts, so a scenario that made that check goes to its file, and
// #681's check on repeats shares "the check passes", so a scenario that ran that check goes to #681's file.
Then("the check passes", function () {
  if (madeLivenessCheck(this)) return livenessCheckPassed(this);
  if (madeRepeatCheck(this)) return repeatCheckPassed(this);
  const { failure } = checkResult(this);
  assert.equal(failure, undefined, `the check fails: ${failure}`);
});

Then("the check fails", function () {
  if (madeLivenessCheck(this)) return livenessCheckFailed(this);
  assert.notEqual(checkResult(this).failure, undefined, "the check passes");
});

const word = (s: string | number) => new RegExp(`(?<![\\w])${String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);

function namesKept(world: object): void {
  const c = ctx(world);
  const failure = checkResult(world).failure;
  assert.ok(failure !== undefined, "the check passes");
  assert.ok(c.kept.length > 0, "no BFF of the run is still running");
  for (const b of c.kept) {
    assert.match(failure, word(b.pid), `the message doesn't name the still-running BFF's process id ${b.pid}: ${failure}`);
    assert.match(failure, word(b.port), `the message doesn't name the port ${b.port} the still-running BFF ${b.pid} listened on: ${failure}`);
    assert.ok(b.scenario, `the still-running BFF ${b.pid} recorded no practice scenario`);
    assert.match(failure, word(b.scenario), `the message doesn't name "${b.scenario}", which started the still-running BFF ${b.pid}: ${failure}`);
  }
}

Then("its message names the still-running BFF's process id, the port it listened on and the practice scenario that started it", function () {
  assert.equal(ctx(this).kept.length, 1, "not exactly one BFF of the run is still running");
  namesKept(this);
});

Then("its message names each still-running BFF's process id, the port it listened on and the practice scenario that started it", function () {
  assert.equal(ctx(this).kept.length, 2, "not exactly two BFFs of the run are still running");
  namesKept(this);
});

Then("its message doesn't name the port the other process took", function () {
  const failure = checkResult(this).failure;
  assert.ok(failure !== undefined, "the check passes");
  const others = ctx(this).others;
  assert.ok(others.length > 0, "no other process took a port");
  for (const o of others) assert.doesNotMatch(failure, word(o.port), `the message names port ${o.port}, which the other process took: ${failure}`);
});

Then("the server the other process opened is still answering on that port", async function () {
  const others = ctx(this).others;
  assert.equal(others.length, 1, `${others.length} other processes opened a server, not one`);
  const o = others[0];
  assert.ok(o.child.exitCode === null && o.child.signalCode === null, `the other process on port ${o.port} has exited`);
  assert.ok(await answers(o.port), `the other process's server doesn't answer on port ${o.port}`);
});

// ---- @ac-2: a finished run the test makes itself ----

Given(/^a finished BDD run of practice scenarios, each of which started a BFF(, whose exit code says it passed)?$/, function (passed: string | undefined) {
  if (passed) ctx(this).status = 0;
  finishedRun(this);
});

/** What the finished run this file makes printed: lines of its own, each with a token no other run prints (#1180). */
function madeOutput(): string {
  const token = Math.random().toString(36).slice(2, 10);
  const lines = Array.from({ length: 60 }, (_, i) => `practice run ${token} printed line ${i + 1} of 60`);
  return `${lines.join("\n")}\n`;
}

/** Starts one stand-in BFF per practice scenario, then stops all but the first `keep`, and stores the run. */
async function makeRun(world: object, keep: number, listening: boolean): Promise<void> {
  const c = ctx(world);
  const h = p468(world);
  assert.ok(c.finished, "the scenario has no finished BDD run to make");
  assert.ok(!h.run, "the finished BDD run is made already");
  const dir = mkdtempSync(join(tmpdir(), "pbi829-run-"));
  h.dirs.push(dir);
  const records = join(dir, "records.ndjson");
  writeFileSync(records, "");
  const started: { child: ChildProcess; port: number; scenario: string }[] = [];
  for (const p of h.practices) {
    // Each BFF starts on a free port, or another when that one is taken (features/support/port-clash.ts, startChildOnFreePort).
    const { value: child, port } = await startChildOnFreePort(world, "a practice scenario's BFF", (port) => {
      const child = spawn(process.execPath, [FAKE_BFF], {
        cwd: repo,
        env: { PATH: process.env.PATH ?? "", PORT: String(port), PBI468_MODE: "plain", PBI468_RECORDS: records, PBI468_SCENARIO: p.name },
        stdio: ["ignore", "pipe", "pipe"],
      });
      h.children.push(child);
      return child;
    }, answers, { instance: p.name });
    started.push({ child, port, scenario: p.name });
  }
  for (const s of started) assert.ok(await answers(s.port), `the BFF of "${s.scenario}" doesn't answer on port ${s.port}`);
  // The run ends: every BFF but the kept ones stops.
  for (const s of started.slice(keep)) {
    const exited = new Promise((resolve) => s.child.once("exit", resolve));
    s.child.kill("SIGTERM");
    await exited;
  }
  // A BFF that found its port taken recorded itself before it exited, so only the started ones count.
  const bffs = readRecords(records).filter((r): r is BffRecord => r.event === "bff" && started.some((s) => s.port === r.port));
  assert.equal(bffs.length, started.length, `${bffs.length} of the run's ${started.length} BFFs recorded themselves`);
  for (const s of started.slice(0, keep)) {
    const b = bffs.find((r) => r.port === s.port);
    assert.ok(b && running(b.pid), `the BFF of "${s.scenario}" isn't running`);
    if (!listening) {
      const out: string[] = [];
      s.child.stdout!.on("data", (x: Buffer) => out.push(String(x)));
      s.child.kill("SIGUSR2");
      await printed(s.child, out, "stopped listening", `the BFF of "${s.scenario}"`);
      assert.ok(!(await answers(s.port)), `the BFF of "${s.scenario}" still answers on port ${s.port}`);
    }
    c.kept.push(b);
  }
  // A BFF that exited because its port was taken never listened, so it isn't one of the run's BFFs.
  const pids = new Set(started.map((s) => s.child.pid));
  const runRecords = readRecords(records).filter((r) => r.event !== "bff" || pids.has((r as BffRecord).pid));
  h.run = { status: c.status ?? 1, signal: null, out: madeOutput(), report: "", results: [], records: runRecords, forced: false };
}

Given("one of the run's BFFs is still running and listening on its port after the run ended", { timeout: 10 * 60_000 }, async function () {
  await makeRun(this, 1, true);
});

/** Makes the finished run "a finished BDD run of practice scenarios, each of which started a BFF" names. */
export function finishedRun(world: object): void {
  const h = p468(world);
  assert.equal(h.practices.length, 0, "the BDD run already has practice scenarios");
  for (let i = 1; i <= PRACTICES; i++) h.practices.push({ name: `Practice ${i}`, kind: "passes" });
  ctx(world).finished = true;
}

/** The step "one of the run's BFFs is still running and listening on its port after the run ended". */
export async function oneBffStillListening(world: object): Promise<void> {
  await makeRun(world, 1, true);
}

/** The ports the run's BFFs listened on, from the records they wrote. */
export function runBffPorts(world: object): number[] {
  const run = p468(world).run;
  return (run?.records ?? []).filter((r): r is BffRecord => r.event === "bff").map((r) => r.port);
}

Given("one of the run's BFFs is still running after the run ended, but no longer listening on its port", { timeout: 10 * 60_000 }, async function () {
  await makeRun(this, 1, false);
});

Given("two of the run's BFFs are still running and listening on their ports after the run ended", { timeout: 10 * 60_000 }, async function () {
  await makeRun(this, 2, true);
});

// ---- @ac-3: another process that takes each freed port under bdd:repeat ----

const WATCHER = `import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.PBI829_WATCH;
const handled = new Set();

function running(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

function take(key, port) {
  handled.add(key);
  const server = createServer((_req, res) => res.end("the other process's server\\n"));
  // A port something else holds now is tried again on a later scan.
  server.once("error", () => handled.delete(key));
  server.listen(port, () => console.log("took " + port));
}

function scan() {
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.startsWith("pbi468-practice-")) continue;
    let text;
    try {
      text = readFileSync(join(dir, e, "records.ndjson"), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\\n")) {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      if (r.event !== "bff" || !(r.port > 0)) continue;
      const key = r.pid + ":" + r.port;
      if (!handled.has(key) && !running(r.pid)) take(key, r.port);
    }
  }
}

setInterval(scan, 20);
console.log("watching " + dir);
`;

/** Starts another process, outside any BDD run, that takes each port a BFF of a run under bdd:repeat frees. */
async function watchFreedPorts(world: object): Promise<void> {
  const c = ctx(world);
  assert.ok(!c.watcher, "another process already takes the ports BFFs free");
  const dir = mkdtempSync(join(tmpdir(), "pbi829-tmp-"));
  c.dirs.push(dir);
  const child = spawn(process.execPath, ["--input-type=module", "-e", WATCHER], {
    cwd: repo,
    env: { PATH: process.env.PATH ?? "", PBI829_WATCH: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  c.children.push(child);
  const out = capture(child);
  const taken: number[] = [];
  child.stdout!.on("data", (b: Buffer) => {
    for (const m of b.toString().matchAll(/^took (\d+)$/gm)) taken.push(Number(m[1]));
  });
  await printed(child, out, `watching ${dir}`, "the other process");
  c.watcher = { child, taken, out };
  // bdd:repeat's runs, and every run nested under them, make their temp directories in `dir`.
  const r = p376(world);
  r.env = { ...r.env, TMPDIR: dir };
}

Given("another process that opens a server on each port a BFF of a BDD run listens on, as soon as that BFF exits", { timeout: 2 * 60_000 }, async function () {
  await watchFreedPorts(this);
});

// "Beside the rest of the suite, as CI runs it": in CI, a server another scenario starts now and then lands on a port a
// BFF of the run freed, and the run-end check then fails the run. Which port another scenario picks is chance, so it
// seldom comes in a few runs on a quiet machine. The rest of the suite's servers are stood in for here by the other
// process, which takes each port a BFF frees, so every run meets what CI meets only now and then.
// CI runs it 3 times; the owner runs it 20 times in its @local copy.
const CI_SCENARIOS = new Set([3, 20].map((n) => `The scenario passes on each of ${n} runs in a row beside the rest of the suite, as CI runs it`));

Before({ tags: "@pbi-829 and @ac-3", timeout: 2 * 60_000 }, async function ({ pickle }) {
  if (CI_SCENARIOS.has(pickle.name)) await watchFreedPorts(this);
});

Then("the other process took at least one port a BFF freed during the runs", function () {
  const w = ctx(this).watcher;
  assert.ok(w, "no other process watched the runs");
  assert.ok(w.taken.length > 0, `the other process took no port a BFF freed:\n${w.out.join("")}`);
});
