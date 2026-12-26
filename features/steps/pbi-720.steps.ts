// Step definitions for features/pbi-720-run-end-sweep-real-start-time-on-windows.feature.
//
// The test plays the run's part in a cucumber worker of the suite's own. It makes a run directory of its own, starts
// each BFF as a small node program that just keeps running, and lists it with src/bdd/scenario-processes.ts's
// keepProcess, naming that directory, the way a run's scenarios list theirs. "When the run-end sweep runs" runs
// sweepRunProcesses, the sweep `npm run bdd` runs, on that directory, and keeps what it wrote.
//
// Both the listing and the sweep read process details through a ProcessReader the test hands them:
// - "On Linux" reads /proc as the machine's own reader does. On a machine that isn't Linux, which has no /proc, it gives
//   a stand-in stat line for each running process the test started, holding the time the test noted for it.
// - "On Windows" reads no /proc, since Windows has none, and gives as each process's start time the time the test
//   noted for it when it started it, in Windows' own form: a FILETIME, the count of 100-nanosecond intervals since
//   1601. A process the test didn't start has none.
// "Can't be read" makes the reader give nothing for that process: no /proc text on Linux, no start time on Windows.
//
// A process that's exited and whose id another has since been given can't be arranged on demand, so "a bystander is
// running with the process id the run listed for the BFF" moves the BFF's entry in the run's list, with the start time
// it gave, to the bystander's process id. To the sweep, that's a listed id now held by another process.
//
// Whatever a scenario leaves running, the After here kills, and it removes the run's directory.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepProcess, type ProcessReader, RUN_PROCESSES, running, sweepRunProcesses, systemReader } from "../../src/bdd/scenario-processes.ts";

type Platform = "Linux" | "Windows";

interface Ctx {
  platform: Platform;
  dir: string;
  bffs: ChildProcess[];
  bystander?: ChildProcess;
  /** The start time the test noted for each process it started, as Windows reports it. */
  windowsTimes: Map<number, string>;
  /** The processes whose details the reader gives nothing for. */
  unreadable: Set<number>;
  /** The run's list as it stood just before the sweep: each listed process id and the start time it gave. */
  listBeforeSweep?: Map<number, string>;
  /** What the sweep wrote. */
  output?: string;
}

const KEEP_RUNNING = "setInterval(() => undefined, 1_000);";
const IGNORE_STOP = "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1_000);";

/** 2025-12-31T00:00:00Z as a Windows FILETIME. */
const FILETIME_BASE = 134116128000000000n;
let noted = 0n;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ctx(world: unknown): Ctx {
  const c = (world as { pbi720?: Ctx }).pbi720;
  assert.ok(c, "no run was started");
  return c;
}

function reader(c: Ctx): ProcessReader {
  if (c.platform === "Windows") {
    return {
      platform: "win32",
      procStat: () => undefined,
      windowsStartTime: (pid) => (c.unreadable.has(pid) ? undefined : c.windowsTimes.get(pid)),
    };
  }
  return {
    platform: "linux",
    procStat: (pid) => {
      if (c.unreadable.has(pid)) return undefined;
      if (process.platform === "linux") return systemReader.procStat(pid);
      // No /proc here, so a running process the test started gets a stat line with the time the test noted for it.
      const started = c.windowsTimes.get(pid);
      return started && running(pid) ? `${pid} (node) S ${"0 ".repeat(18)}${started}` : undefined;
    },
    windowsStartTime: () => undefined,
  };
}

function start(c: Ctx, program: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", program], { stdio: "ignore" });
  child.on("error", () => undefined);
  assert.ok(child.pid !== undefined, "a process the test started has no process id");
  noted += 1n;
  c.windowsTimes.set(child.pid, String(FILETIME_BASE + noted * 10_000_000n));
  return child;
}

function newRun(world: unknown, platform: Platform, existing?: Ctx): Ctx {
  const c: Ctx = existing ?? {
    platform,
    dir: mkdtempSync(join(tmpdir(), "pbi-720-run-")),
    bffs: [],
    windowsTimes: new Map(),
    unreadable: new Set(),
  };
  c.platform = platform;
  (world as { pbi720?: Ctx }).pbi720 = c;
  return c;
}

/** A context with no run yet, for a bystander started before the run. */
function early(world: unknown): Ctx {
  return (world as { pbi720?: Ctx }).pbi720 ?? newRun(world, "Linux");
}

function startBffs(world: unknown, platform: Platform, n: number, program = KEEP_RUNNING, unreadableAtListing = false): Ctx {
  const c = newRun(world, platform, (world as { pbi720?: Ctx }).pbi720);
  for (let i = 0; i < n; i++) {
    const bff = start(c, program);
    if (unreadableAtListing) c.unreadable.add(bff.pid!);
    keepProcess(bff, { [RUN_PROCESSES]: c.dir }, reader(c));
    if (unreadableAtListing) c.unreadable.delete(bff.pid!);
    c.bffs.push(bff);
  }
  return c;
}

const listedPath = (c: Ctx, pid: number) => join(c.dir, String(pid));

function bff(c: Ctx, which: "the" | "first" | "second"): ChildProcess {
  const b = c.bffs[which === "second" ? 1 : 0];
  assert.ok(b, `the run has no ${which} BFF`);
  return b;
}

async function exitUnlisted(c: Ctx, b: ChildProcess): Promise<void> {
  const path = listedPath(c, b.pid!);
  assert.ok(existsSync(path), `the run didn't list the BFF ${b.pid}`);
  const started = readFileSync(path, "utf8");
  const exit = new Promise((resolve) => b.once("exit", resolve));
  b.kill("SIGKILL");
  await exit;
  // keepProcess takes an exited process off the run's list; this run didn't get to.
  writeFileSync(path, started);
  // A process given the id later starts later, so its start time on Linux, in clock ticks, differs.
  await sleep(50);
}

function bystanderTakes(c: Ctx, b: ChildProcess): void {
  const by = start(c, KEEP_RUNNING);
  c.bystander = by;
  renameSync(listedPath(c, b.pid!), listedPath(c, by.pid!));
}

async function gone(pid: number): Promise<boolean> {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    if (!running(pid)) return true;
    await sleep(50);
  }
  return !running(pid);
}

After({ tags: "@pbi-720" }, function () {
  const c = (this as { pbi720?: Ctx }).pbi720;
  if (!c) return;
  for (const p of [...c.bffs, c.bystander]) {
    if (p && p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  }
  rmSync(c.dir, { recursive: true, force: true });
});

// ---- Given ----

Given("a run on {word} that started a BFF and listed it", function (platform: Platform) {
  startBffs(this, platform, 1);
});

Given("a run on {word} that started a BFF and listed it with the time it started", function (platform: Platform) {
  startBffs(this, platform, 1);
});

Given("a run on {word} that started two BFFs and listed both", function (platform: Platform) {
  startBffs(this, platform, 2);
});

Given("a run on Windows that started a BFF which keeps running when it is asked to stop, and listed it", function () {
  startBffs(this, "Windows", 1, IGNORE_STOP);
});

Given("a run on {word} that started a BFF whose start time couldn't be read when the run listed it", function (platform: Platform) {
  startBffs(this, platform, 1, KEEP_RUNNING, true);
});

Given("the BFF has exited without the run taking it off its list", async function () {
  const c = ctx(this);
  await exitUnlisted(c, bff(c, "the"));
});

Given("the first BFF has exited without the run taking it off its list", async function () {
  const c = ctx(this);
  await exitUnlisted(c, bff(c, "first"));
});

Given("a bystander is running with the process id the run listed for the BFF", function () {
  const c = ctx(this);
  bystanderTakes(c, bff(c, "the"));
});

Given("a bystander is running with the process id the run listed for the first BFF", function () {
  const c = ctx(this);
  bystanderTakes(c, bff(c, "first"));
});

Given("a bystander is running", function () {
  const c = early(this);
  c.bystander = start(c, KEEP_RUNNING);
});

Given("the second BFF is still running", function () {
  const c = ctx(this);
  assert.ok(running(bff(c, "second").pid!), "the second BFF isn't running");
});

Given("both BFFs are still running", function () {
  const c = ctx(this);
  for (const w of ["first", "second"] as const) assert.ok(running(bff(c, w).pid!), `the ${w} BFF isn't running`);
});

Given("the BFF's start time can't be read", function () {
  const c = ctx(this);
  c.unreadable.add(bff(c, "the").pid!);
});

Given("the first BFF's start time can't be read", function () {
  const c = ctx(this);
  c.unreadable.add(bff(c, "first").pid!);
});

// ---- When ----

When("the run-end sweep runs", { timeout: 120_000 }, async function () {
  const c = ctx(this);
  c.listBeforeSweep = new Map(
    readdirSync(c.dir)
      .filter((f) => /^\d+$/.test(f))
      .map((f) => [Number(f), readFileSync(join(c.dir, f), "utf8")]),
  );
  let output = "";
  await sweepRunProcesses(c.dir, { waitMs: 60_000, reader: reader(c), write: (text) => void (output += text) });
  c.output = output;
});

// ---- Then ----

Then("the bystander is still running", function () {
  const c = ctx(this);
  assert.ok(c.bystander, "no bystander was started");
  assert.ok(running(c.bystander.pid!), `the sweep killed the bystander ${c.bystander.pid}, a process the run didn't start`);
});

Then("the BFF is gone", async function () {
  const c = ctx(this);
  const pid = bff(c, "the").pid!;
  assert.ok(await gone(pid), `the BFF ${pid} is still running after the sweep`);
});

Then("the second BFF is gone", async function () {
  const c = ctx(this);
  const pid = bff(c, "second").pid!;
  assert.ok(await gone(pid), `the second BFF ${pid} is still running after the sweep`);
});

// A Given before the sweep, and a Then after it, where its start time couldn't be read.
Then("the BFF is still running", function () {
  const c = ctx(this);
  const pid = bff(c, "the").pid!;
  const after = c.output !== undefined ? ", after the sweep, though its start time couldn't be read" : "";
  assert.ok(running(pid), `the BFF ${pid} isn't running${after}`);
});

Then("the first BFF is still running", function () {
  const c = ctx(this);
  const pid = bff(c, "first").pid!;
  assert.ok(running(pid), `the sweep killed the first BFF ${pid}, though its start time couldn't be read`);
});

Then("the run's list gave the time the BFF started, as Windows reports it", function () {
  const c = ctx(this);
  const pid = bff(c, "the").pid!;
  assert.ok(c.listBeforeSweep?.has(pid), `the run's list had no entry for the BFF ${pid}`);
  assert.equal(c.listBeforeSweep!.get(pid), c.windowsTimes.get(pid), "the run's list didn't give the BFF's start time as Windows reports it");
});

Then("the sweep's output names no process as left running", function () {
  const c = ctx(this);
  assert.equal(c.output, "", `the sweep wrote ${JSON.stringify(c.output)}`);
});

/** Whether the sweep's output names `pid` as left running because its start time couldn't be read. */
function namedUnread(output: string, pid: number): boolean {
  return output
    .split("\n")
    .some((line) => new RegExp(`\\b${pid}\\b`).test(line) && /start time/i.test(line) && /(couldn't|could not|can't|cannot) be read/i.test(line));
}

Then("the sweep's output names the BFF's process id as left running because its start time couldn't be read", function () {
  const c = ctx(this);
  const pid = bff(c, "the").pid!;
  assert.ok(namedUnread(c.output ?? "", pid), `the sweep's output doesn't name ${pid} as left running for its start time: ${JSON.stringify(c.output)}`);
});

Then("the sweep's output names the first BFF's process id, and not the second's", function () {
  const c = ctx(this);
  const first = bff(c, "first").pid!;
  const second = bff(c, "second").pid!;
  const out = c.output ?? "";
  assert.ok(namedUnread(out, first), `the sweep's output doesn't name the first BFF ${first}: ${JSON.stringify(out)}`);
  assert.ok(!new RegExp(`\\b${second}\\b`).test(out), `the sweep's output names the second BFF ${second}: ${JSON.stringify(out)}`);
});
