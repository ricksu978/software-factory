import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  endRunProcesses,
  endScenarioProcesses,
  GONE_POLL_MS,
  keepProcess,
  keptCount,
  parseWindowsStartTime,
  type ProcessReader,
  RUN_PROCESSES,
  running,
  sweepRunProcesses,
  systemReader,
  waitUntilGone,
} from "./scenario-processes.ts";

const PLAIN = "setInterval(() => {}, 60000); console.log('up');";
const STUBBORN = "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {}); setInterval(() => {}, 60000); console.log('up');";

/** Starts `code` in a node process of its own, and resolves once it says it's up, so its signal handlers are set. */
async function start(code: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
  return child;
}

const scratch = () => mkdtempSync(join(tmpdir(), "scenario-processes-test-"));

test("a kept process that exits when asked is gone once the scenario's processes are ended", async () => {
  const child = await start(PLAIN);
  keepProcess(child, {});
  assert.deepEqual(await endScenarioProcesses({ graceMs: 2_000, killMs: 5_000 }), []);
  assert.ok(!running(child.pid!));
  assert.equal(keptCount(), 0);
});

test("a kept process that ignores being asked to stop is killed once the grace runs out", async () => {
  const child = await start(STUBBORN);
  keepProcess(child, {});
  const began = Date.now();
  assert.deepEqual(await endScenarioProcesses({ graceMs: 200, killMs: 5_000 }), []);
  // A lower limit, which a busy machine can't fail and #1210 leaves alone. It's written as a clock reading against a
  // time, not a difference against a limit, since #783's guard can't tell a lower limit from an upper one.
  assert.ok(Date.now() >= began + 200, "the process was killed before its grace ran out");
  assert.equal(child.signalCode, "SIGKILL", "the process wasn't killed once its grace ran out");
  assert.ok(!running(child.pid!));
});

test("a kept process that has exited already is forgotten, and ending it is a no-op", async () => {
  const child = await start(PLAIN);
  keepProcess(child, {});
  child.kill("SIGKILL");
  await new Promise((r) => child.once("exit", r));
  assert.equal(keptCount(), 0);
  assert.deepEqual(await endScenarioProcesses({ graceMs: 50, killMs: 50 }), []);
});

test("a kept process is listed in the run's directory while it runs, and taken off when it exits", async () => {
  const dir = scratch();
  try {
    const child = await start(PLAIN);
    keepProcess(child, { [RUN_PROCESSES]: dir });
    assert.deepEqual(readdirSync(dir), [String(child.pid)]);
    await endScenarioProcesses({ graceMs: 2_000, killMs: 5_000 });
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("at the run's end, every process still listed in its directory is killed, and the directory removed", async () => {
  const dir = scratch();
  const child = await start(STUBBORN);
  keepProcess(child, { [RUN_PROCESSES]: dir });
  // The cucumber process that kept it is gone, so nothing takes it off the list when it exits.
  child.removeAllListeners("exit");
  assert.deepEqual(await endRunProcesses(dir, { waitMs: 5_000 }), { left: [], unread: [] });
  assert.ok(!running(child.pid!));
  assert.ok(!existsSync(dir));
});

test("a process the run didn't list is left running at the run's end", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000 }), { left: [], unread: [] });
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a listed process id now held by another process is left alone", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    writeFileSync(join(dir, String(other.pid)), "1");
    const lines: string[] = [];
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000, log: (l) => lines.push(l) }), { left: [], unread: [] });
    assert.ok(running(other.pid!));
    // #1180: the skip is said, so a BFF left running shows why in the run's output.
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, new RegExp(`skipping listed process ${other.pid}: `));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a run that never listed anything ends with nothing to do", async () => {
  assert.deepEqual(await endRunProcesses(join(tmpdir(), "scenario-processes-test-never-made"), { waitMs: 50 }), { left: [], unread: [] });
});

/** A reader that reads process details the way Windows does, with `times` as each process's start time. */
function windows(times: Map<number, string>): ProcessReader {
  return { platform: "win32", procStat: () => undefined, windowsStartTime: (pid) => times.get(pid) };
}

test("on Windows, a kept process is listed with the start time Windows gives", async () => {
  const dir = scratch();
  const child = await start(PLAIN);
  try {
    keepProcess(child, { [RUN_PROCESSES]: dir }, windows(new Map([[child.pid!, "134116128000000000"]])));
    assert.equal(readFileSync(join(dir, String(child.pid)), "utf8"), "134116128000000000");
  } finally {
    child.kill("SIGKILL");
    await endScenarioProcesses({ graceMs: 50, killMs: 5_000 });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on Windows, a listed process still the one listed is killed at the run's end", async () => {
  const dir = scratch();
  const child = await start(PLAIN);
  child.removeAllListeners("exit");
  writeFileSync(join(dir, String(child.pid)), "134116128000000000");
  const reader = windows(new Map([[child.pid!, "134116128000000000"]]));
  assert.deepEqual(await endRunProcesses(dir, { waitMs: 60_000, reader }), { left: [], unread: [] });
  assert.ok(!running(child.pid!));
});

test("on Windows, a listed process id now held by a process that started at another time is left alone", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    writeFileSync(join(dir, String(other.pid)), "134116128000000000");
    const reader = windows(new Map([[other.pid!, "134116128010000000"]]));
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000, reader }), { left: [], unread: [] });
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a listed process whose start time can't be read now is left running and given as unread", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    writeFileSync(join(dir, String(other.pid)), "134116128000000000");
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000, reader: windows(new Map()) }), { left: [], unread: [other.pid] });
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a process listed with no start time is left running and given as unread, on Linux too", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    writeFileSync(join(dir, String(other.pid)), "");
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000 }), { left: [], unread: [other.pid] });
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a listed process with no start time that has exited is passed over without a word", async () => {
  const dir = scratch();
  const child = await start(PLAIN);
  child.kill("SIGKILL");
  await new Promise((r) => child.once("exit", r));
  writeFileSync(join(dir, String(child.pid)), "");
  assert.deepEqual(await endRunProcesses(dir, { waitMs: 50, reader: windows(new Map()) }), { left: [], unread: [] });
});

test("the sweep names each process it left running because its start time couldn't be read", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    writeFileSync(join(dir, String(other.pid)), "");
    let out = "";
    await sweepRunProcesses(dir, { waitMs: 50, reader: windows(new Map()), write: (t) => void (out += t) });
    assert.match(out, new RegExp(`\\b${other.pid}\\b.*start time couldn't be read`));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a listed process that exits while its start time is read isn't named as left running", async () => {
  const dir = scratch();
  const child = await start(PLAIN);
  child.kill("SIGKILL");
  await new Promise((r) => child.once("exit", r));
  writeFileSync(join(dir, String(child.pid)), "134116128000000000");
  // The process has exited already, and the reader has it running until its start time is asked for. Ending it inside
  // the read instead would leave it a zombie on Linux until the read returns.
  let read = false;
  const reader: ProcessReader = {
    platform: "win32",
    procStat: (pid) => (read ? undefined : `${pid} (node) S`),
    windowsStartTime: () => {
      read = true;
      return undefined;
    },
  };
  let out = "";
  const end = await sweepRunProcesses(dir, { waitMs: 50, reader, write: (t) => void (out += t) });
  assert.ok(read, "the sweep never read the start time");
  assert.deepEqual(end, { left: [], unread: [] });
  assert.equal(out, `npm run bdd: skipping listed process ${child.pid}: it isn't running\n`);
});

test("the sweep writes nothing when it has killed every listed process", async () => {
  const dir = scratch();
  let out = "";
  await sweepRunProcesses(dir, { waitMs: 50, write: (t) => void (out += t) });
  assert.equal(out, "");
});

test("Windows' answer gives the start time as a FILETIME, or nothing when it gave none", () => {
  assert.equal(parseWindowsStartTime("134116128000000000\r\n"), "134116128000000000");
  assert.equal(parseWindowsStartTime(""), undefined);
  assert.equal(parseWindowsStartTime("Get-Process : Cannot find a process\r\n"), undefined);
});

test("on this machine, the system reader reads the test's own start time", { skip: process.platform !== "win32" && process.platform !== "linux" }, () => {
  if (systemReader.platform === "win32") assert.match(systemReader.windowsStartTime(process.pid) ?? "", /^\d+$/);
  else assert.ok(systemReader.procStat(process.pid));
});

// #993: the #649 liveness checks wait for a killed process to be gone, rather than ask once straight after the kill.
// #1210: the tests count the check's asks and the pauses it asks for, through its hooks, rather than time it, so a busy
// machine can't fail them.

/** waitUntilGone's hooks, recording each ask and each pause in order, with `onPause` run as each pause is made. */
function recorder(onPause: (ms: number, n: number) => unknown = () => {}) {
  const events: (["ask", number, boolean] | ["pause", number])[] = [];
  const hooks = {
    running: (pid: number) => {
      const r = running(pid);
      events.push(["ask", pid, r]);
      return r;
    },
    sleep: async (ms: number) => {
      events.push(["pause", ms]);
      await onPause(ms, events.filter((e) => e[0] === "pause").length);
    },
  };
  const pauses = () => events.flatMap((e) => (e[0] === "pause" ? [e[1]] : []));
  return { events, hooks, pauses };
}

test("waitUntilGone settles once a process that ends a moment later is gone, at its next ask", { skip: process.platform !== "linux" }, async () => {
  const child = await start(PLAIN);
  let endedAt = -1;
  const r = recorder(async (_ms, n) => {
    // The process ends during the check's second pause.
    if (n !== 2) return;
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    endedAt = r.events.length;
  });
  await waitUntilGone(child.pid!, 60_000, r.hooks);
  assert.ok(!running(child.pid!));
  assert.ok(endedAt > 0, "the check settled before the process ended");
  assert.deepEqual(r.events[0]?.[0], "ask", "the check paused before it first asked");
  assert.deepEqual(r.events.slice(endedAt), [["ask", child.pid!, false]], "the check didn't settle at its first ask after the process ended");
  const long = r.pauses().filter((ms) => ms > GONE_POLL_MS);
  assert.deepEqual(long, [], `the check paused longer than the ${GONE_POLL_MS} ms between two asks`);
});

test("waitUntilGone settles at once for a process that's already gone", async () => {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  const r = recorder();
  await waitUntilGone(child.pid!, 60_000, r.hooks);
  assert.deepEqual(r.events, [["ask", child.pid!, false]], "the check didn't settle at its first ask, with no pause");
});

test("waitUntilGone fails, naming the process as still running, once the deadline passes and not before", async (t) => {
  const child = await start(PLAIN);
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    // Each pause moves the fake clock on by what the check asked for, so its deadline passes with no real wait.
    const r = recorder((ms) => t.mock.timers.tick(ms));
    await assert.rejects(waitUntilGone(child.pid!, 60_000, r.hooks), (e: unknown) => {
      assert.ok(e instanceof assert.AssertionError);
      assert.match(e.message, new RegExp(`\\b${child.pid}\\b.*still running`));
      return true;
    });
    assert.equal(Date.now(), 1_060_000, "the check failed with the fake clock at another time than its deadline");
    assert.equal(r.pauses().reduce((a, b) => a + b, 0), 60_000, "the check's pauses don't add up to its deadline");
    assert.ok(r.events.every((e) => e[0] === "pause" || e[2]), "the check saw the process gone");
    assert.ok(running(child.pid!), "the check killed the process");
  } finally {
    t.mock.timers.reset();
    child.kill("SIGKILL");
  }
});
