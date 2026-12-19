// The regression test for the deadlock behind a parallel `npm run bdd` that now and then stopped producing output and
// stayed blocked (#649, src/bdd/deadlock.ts). It drives the suite's nested-run slots, features/support/nested-runs.ts's
// inNestedSlot, the way the suite's parallel workers do: BDD_WORKERS worker threads of one process, 2 when unset as in
// a cell, each taking a slot for a nested run again and again.
//
// The slots used to live in a directory named for the process id alone, and a process killed while it held a slot left
// that slot taken. A step's time limit, a scenario that kills a run, a cell's command timeout and the watchdog all kill
// cucumber-js processes that hold slots. Process ids come round again, so a later run's cucumber-js could get the id of
// one that died holding both slots: then every worker that needed a slot waited for one for good, and printed nothing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { NESTED_SLOTS } from "../../features/support/nested-runs.ts";

const WORKERS = Number(process.env.BDD_WORKERS?.trim() || 2);
const ROUNDS = 5;

const scratch = mkdtempSync(join(tmpdir(), "nested-slots-test-"));
const workers: Worker[] = [];
after(async () => {
  await Promise.all(workers.map((w) => w.terminate()));
  rmSync(scratch, { recursive: true, force: true });
});

/** A worker thread that takes a slot ROUNDS times, counting in `held` how many slots are held at once. */
const WORKER = `
import { workerData, parentPort } from "node:worker_threads";
const { inNestedSlot, NESTED_SLOTS } = await import(workerData.module);
const held = new Int32Array(workerData.held);
let most = 0;
for (let i = 0; i < workerData.rounds; i++) {
  await inNestedSlot(async () => {
    most = Math.max(most, Atomics.add(held, 0, 1) + 1);
    await new Promise((r) => setTimeout(r, 20));
    Atomics.sub(held, 0, 1);
  });
}
parentPort.postMessage({ most, slots: NESTED_SLOTS });
`;

/** Runs WORKERS threads with `TMPDIR` as their temp directory, and gives what each saw, or rejects after `ms`. */
function contend(tmp: string, ms: number): Promise<{ most: number; slots: number }[]> {
  const held = new SharedArrayBuffer(4);
  const module = new URL("../../features/support/nested-runs.ts", import.meta.url).href;
  const runs = Array.from({ length: WORKERS }, () => {
    const w = new Worker(WORKER, { eval: true, env: { ...process.env, TMPDIR: tmp }, workerData: { module, held, rounds: ROUNDS } });
    workers.push(w);
    return new Promise<{ most: number; slots: number }>((resolve, reject) => {
      w.once("message", resolve);
      w.once("error", reject);
      w.once("exit", (code) => reject(new Error(`a worker exited with code ${code} before it was done`)));
    });
  });
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the ${WORKERS} workers were still waiting for nested-run slots after ${ms / 1000} seconds`)), ms);
  });
  return Promise.race([Promise.all(runs), limit]).finally(() => clearTimeout(timer));
}

test(`${WORKERS} workers taking nested-run slots each get one in turn, and never more than NESTED_SLOTS at once`, { timeout: 60_000 }, async () => {
  const tmp = mkdtempSync(join(scratch, "fresh-"));
  const seen = await contend(tmp, 30_000);
  for (const s of seen) assert.ok(s.most <= NESTED_SLOTS, `${s.most} slots were held at once`);
});

test("a process that had this process's id and died holding every slot leaves no slot taken for this one", { timeout: 60_000 }, async () => {
  const tmp = mkdtempSync(join(scratch, "reused-id-"));
  // What a cucumber-js killed while it held both slots left behind, under the id this process has got again.
  for (let i = 0; i < NESTED_SLOTS; i++) {
    const slot = join(tmp, `bdd-nested-slots-${process.pid}`, String(i));
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "holder"), "a cucumber-js process that was killed while it held this slot\n");
  }
  const seen = await contend(tmp, 30_000);
  for (const s of seen) assert.ok(s.most <= NESTED_SLOTS, `${s.most} slots were held at once`);
});
