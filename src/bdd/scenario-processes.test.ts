import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  endRunProcesses,
  endScenarioProcesses,
  keepProcess,
  keptCount,
  parseWindowsStartTime,
  type ProcessReader,
  RUN_PROCESSES,
  running,
  sweepRunProcesses,
  systemReader,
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
  assert.ok(Date.now() - began >= 200);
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
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000 }), { left: [], unread: [] });
    assert.ok(running(other.pid!));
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
  assert.deepEqual(await endRunProcesses(dir, { waitMs: 5_000, reader }), { left: [], unread: [] });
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
