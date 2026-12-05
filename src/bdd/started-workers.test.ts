import assert from "node:assert/strict";
import { test } from "node:test";
import { endWorker, type StartedWorker } from "./started-workers.ts";

const never = () => new Promise<void>(() => {});

function worker(stop: () => Promise<void>, halt: () => Promise<void> = async () => {}): StartedWorker & { calls: string[] } {
  const calls: string[] = [];
  return {
    name: "a worker",
    calls,
    stop: () => (calls.push("stop"), stop()),
    halt: () => (calls.push("halt"), halt()),
  };
}

test("a worker that stops within the grace isn't halted", async () => {
  const w = worker(async () => {});
  assert.equal(await endWorker(w, { graceMs: 50, haltMs: 50 }), "stopped");
  assert.deepEqual(w.calls, ["stop"]);
});

test("a worker that takes longer than the grace to stop is halted", async () => {
  const w = worker(() => new Promise((r) => setTimeout(r, 500)));
  assert.equal(await endWorker(w, { graceMs: 20, haltMs: 50 }), "halted");
  assert.deepEqual(w.calls, ["stop", "halt"]);
});

test("a worker that never stops is halted", async () => {
  const w = worker(never);
  assert.equal(await endWorker(w, { graceMs: 20, haltMs: 50 }), "halted");
});

test("a stop that throws or rejects counts as stopped", async () => {
  assert.equal(await endWorker(worker(async () => { throw new Error("gone"); }), { graceMs: 20, haltMs: 20 }), "stopped");
  assert.equal(await endWorker(worker(() => { throw new Error("sync"); }), { graceMs: 20, haltMs: 20 }), "stopped");
});

test("a halt that never settles is given up on, so the hook still ends", async () => {
  const w = worker(never, never);
  assert.equal(await endWorker(w, { graceMs: 10, haltMs: 20 }), "late");
});
