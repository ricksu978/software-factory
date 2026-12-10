import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { endRunProcesses, endScenarioProcesses, keepProcess, keptCount, RUN_PROCESSES, running } from "./scenario-processes.ts";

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
  assert.deepEqual(await endRunProcesses(dir, { waitMs: 5_000 }), []);
  assert.ok(!running(child.pid!));
  assert.ok(!existsSync(dir));
});

test("a process the run didn't list is left running at the run's end", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000 }), []);
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a listed process id now held by another process is left alone", async () => {
  const dir = scratch();
  const other = await start(PLAIN);
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, String(other.pid)), "1");
    assert.deepEqual(await endRunProcesses(dir, { waitMs: 1_000 }), []);
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a run that never listed anything ends with nothing to do", async () => {
  assert.deepEqual(await endRunProcesses(join(tmpdir(), "scenario-processes-test-never-made"), { waitMs: 50 }), []);
});
