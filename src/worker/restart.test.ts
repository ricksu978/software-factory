import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { fakeClock } from "../clock.ts";
import { FIRST_RESTART_WAIT_MS, MAX_RESTART_WAIT_MS, restartWait, STEADY_MS, startWorkerProcess, superviseWorker, type SupervisedRun } from "./restart.ts";

/** A run the test ends by hand: fail() as a lost lock does, or stop() as a clean exit. */
function fakeRun() {
  let settle!: { resolve: () => void; reject: (e: unknown) => void };
  const done = new Promise<void>((resolve, reject) => void (settle = { resolve, reject }));
  done.catch(() => {});
  const run: SupervisedRun & { fail(): void; stopped: boolean } = {
    done,
    stopped: false,
    async stop() {
      run.stopped = true;
      settle.resolve();
    },
    fail() {
      settle.reject(new Error("the worker lost the worker lock"));
    },
  };
  return run;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function supervised(o: { throws?: () => boolean } = {}) {
  const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
  const lines: string[] = [];
  const line = (...a: unknown[]) => void lines.push(format(...a));
  const runs: ReturnType<typeof fakeRun>[] = [];
  const startsAt: number[] = [];
  const sup = superviseWorker({
    clock,
    log: { log: line, warn: line, error: line },
    async start() {
      startsAt.push(clock.now().getTime());
      if (o.throws?.()) throw new Error("connect ECONNREFUSED");
      const r = fakeRun();
      runs.push(r);
      return r;
    },
  });
  return { clock, lines, runs, startsAt, sup };
}

describe("the wait before a new start (PBI 377)", () => {
  test("starts at 5 seconds, doubles after each quick exit, and never passes 5 minutes", () => {
    const waits = [0, 1, 2, 3, 4, 5, 6, 7, 20].map(restartWait);
    assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
    assert.equal(FIRST_RESTART_WAIT_MS, 5_000);
    assert.equal(MAX_RESTART_WAIT_MS, 300_000);
  });
});

describe("superviseWorker (PBI 377)", () => {
  test("a worker that exits with a non-zero code is started again after the first wait, and the log says why and how long", async () => {
    const { clock, lines, runs, startsAt, sup } = supervised();
    await flush();
    runs[0].fail();
    await flush();
    assert.ok(lines.some((l) => /non-zero/.test(l) && /started again/.test(l) && /5 seconds/.test(l)), lines.join("\n"));
    await clock.advance(4_999);
    assert.equal(startsAt.length, 1);
    await clock.advance(1);
    await flush();
    assert.equal(startsAt.length, 2);
    await sup.stop();
  });

  test("a worker that keeps failing to start waits longer each time, up to the cap", async () => {
    const { clock, startsAt, sup } = supervised({ throws: () => true });
    await clock.advance(30 * 60_000);
    const waits = startsAt.slice(1).map((t, i) => t - startsAt[i]);
    assert.deepEqual(waits.slice(0, 8), [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    await sup.stop();
  });

  test("a worker that ran steadily for 10 minutes is started again after the first wait", async () => {
    let failing = true;
    const { clock, runs, startsAt, sup } = supervised({ throws: () => failing });
    await clock.advance(5_000 + 10_000 + 20_000);
    assert.equal(startsAt.length, 4);
    failing = false;
    await clock.advance(40_000);
    await flush();
    assert.equal(runs.length, 1);
    await clock.advance(STEADY_MS);
    runs[0].fail();
    await flush();
    const exitAt = clock.now().getTime();
    await clock.advance(5_000);
    await flush();
    assert.equal(startsAt.at(-1), exitAt + 5_000);
    await sup.stop();
  });

  test("a worker that exits soon after a start waits longer than before that start", async () => {
    const { clock, runs, startsAt, sup } = supervised();
    await flush();
    runs[0].fail();
    await flush();
    await clock.advance(5_000);
    await flush();
    runs[1].fail();
    await flush();
    const exitAt = clock.now().getTime();
    await clock.advance(10_000);
    await flush();
    assert.equal(startsAt.at(-1), exitAt + 10_000);
    await sup.stop();
  });

  test("a worker that exits with code 0 isn't started again, and the log says so", async () => {
    const { clock, lines, runs, startsAt, sup } = supervised();
    await flush();
    await runs[0].stop();
    await flush();
    await clock.advance(60 * 60_000);
    assert.equal(startsAt.length, 1);
    assert.ok(lines.some((l) => /cleanly/.test(l) && /won't be started again/.test(l)), lines.join("\n"));
    await sup.stop();
  });

  test("stop() stops the running worker and starts no other", async () => {
    const { clock, lines, runs, startsAt, sup } = supervised();
    await flush();
    await sup.stop();
    assert.ok(runs[0].stopped);
    await clock.advance(60 * 60_000);
    assert.equal(startsAt.length, 1);
    assert.ok(lines.some((l) => /aspire run/.test(l) && /won't be started again/.test(l)), lines.join("\n"));
  });

  test("stop() while a start is under way stops that worker once it has started, and the log says it exited cleanly", async () => {
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const lines: string[] = [];
    const line = (...a: unknown[]) => void lines.push(format(...a));
    const r = fakeRun();
    let started!: () => void;
    const sup = superviseWorker({
      clock,
      log: { log: line, warn: line, error: line },
      start: () => new Promise<SupervisedRun>((resolve) => void (started = () => resolve(r))),
    });
    let stopped = false;
    const stopping = sup.stop().then(() => void (stopped = true));
    await flush();
    assert.equal(stopped, false, "stop() returned before the worker being started had stopped");
    started();
    await stopping;
    assert.ok(r.stopped);
    assert.ok(lines.some((l) => /cleanly/.test(l) && /won't be started again/.test(l)), lines.join("\n"));
  });

  test("stop() while waiting to start again clears the wait", async () => {
    const { clock, runs, startsAt, sup } = supervised();
    await flush();
    runs[0].fail();
    await flush();
    await sup.stop();
    await clock.advance(60 * 60_000);
    assert.equal(startsAt.length, 1);
    assert.equal(clock.pending(), 0);
  });
});

describe("startWorkerProcess (PBI 377)", () => {
  const script = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), "pbi-377-"));
    const file = join(dir, "worker.mjs");
    writeFileSync(file, body);
    return file;
  };

  test("a child that exits with a non-zero code rejects its done", async () => {
    const run = await startWorkerProcess(script("process.exit(3);"));
    await assert.rejects(run.done, /code 3/);
  });

  test("a child that exits with code 0 resolves its done", async () => {
    const run = await startWorkerProcess(script("process.exit(0);"));
    await run.done;
  });

  test("stop() ends the child, and its done resolves", async () => {
    const run = await startWorkerProcess(script("setInterval(() => {}, 1000);"));
    await run.stop();
    await run.done;
  });
});
