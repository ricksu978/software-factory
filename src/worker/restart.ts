// PBI 377: under `aspire run`, the worker resource runs the worker under this supervisor, so a worker that exits with a
// non-zero code, as one that lost the worker lock does, is started again instead of staying exited.
//
// A start that throws, or a run whose `done` rejects, is an exit with a non-zero code. A run whose `done` resolves, as it
// does after stop(), is an exit with code 0, which isn't started again. stop() is `aspire run` ending: it stops the
// worker running now, and no worker is started after it.
//
// The first wait before a new start is 5 seconds. Each exit that comes within 10 minutes of its start doubles the wait
// before the next, up to 5 minutes, so a database that stays down doesn't start the worker in a tight loop. A worker
// that ran 10 minutes or more counts as well again, so its next exit waits 5 seconds again.
//
// Run as a process (the AppHost's worker resource), it runs src/worker/main.ts as a child process and supervises that.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { realClock, type Clock } from "../clock.ts";

/** A worker the supervisor started: as src/worker/main.ts's startWorker returns one. */
export type SupervisedRun = { done: Promise<void>; stop(): Promise<void> };

export type SuperviseDeps = {
  /** Starts one worker. A start that throws is an exit with a non-zero code. */
  start: () => Promise<SupervisedRun>;
  /** The clock every wait before a new start runs on. realClock by default. */
  clock?: Clock;
  /** Where the supervisor's lines go: the worker resource's console. The console by default. */
  log?: Pick<Console, "log" | "warn" | "error">;
};

export type Supervisor = {
  /** Ends supervision, as `aspire run` ending does: stops the worker running now, and starts no other. */
  stop(): Promise<void>;
};

/** The wait before the first new start after a worker that ran steadily exits. */
export const FIRST_RESTART_WAIT_MS = 5_000;
/** The longest wait before a new start. */
export const MAX_RESTART_WAIT_MS = 5 * 60_000;
/** How long a worker runs before it counts as well again, so its next exit is started again within 30 seconds. */
export const STEADY_MS = 10 * 60_000;

/** The wait before a new start, after `quickExits` exits in a row that each came within STEADY_MS of their start. */
export function restartWait(quickExits: number): number {
  return Math.min(FIRST_RESTART_WAIT_MS * 2 ** Math.max(quickExits, 0), MAX_RESTART_WAIT_MS);
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} seconds`;
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Starts the worker, and starts it again after each exit with a non-zero code, waiting longer after each quick exit. */
export function superviseWorker(d: SuperviseDeps): Supervisor {
  const clock = d.clock ?? realClock;
  const log = d.log ?? console;
  let stopping = false;
  /** Exits in a row that came within STEADY_MS of their start. */
  let quickExits = 0;
  let timer: unknown;
  let run: SupervisedRun | undefined;
  /** The start under way, until it has settled. */
  let starting: Promise<unknown> | undefined;

  const exited = (startedAt: number, error: unknown) => {
    if (stopping) return;
    const ranMs = clock.now().getTime() - startedAt;
    if (ranMs >= STEADY_MS) quickExits = 0;
    const wait = restartWait(quickExits);
    quickExits++;
    log.error(`The worker exited with a non-zero code (${why(error)}), so it will be started again: waiting ${seconds(wait)} before starting it again.`);
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (stopping) return;
      log.log(`The worker resource waited ${seconds(wait)}, so it starts the worker again.`);
      // Not returned: a start that hangs on a database that doesn't answer mustn't hold up the clock's other timers.
      void begin();
    }, wait);
  };

  // The start under way is `starting` until its worker is `run`, so stop() always finds the worker it must stop: one
  // that comes up after `aspire run` ended is stopped by stop() like any other, and logged as exiting cleanly.
  const begin = () => {
    const startedAt = clock.now().getTime();
    const began = starting = d.start().then((r) => {
      run = r;
      r.done.then(
        () => {
          if (run === r) run = undefined;
          if (!stopping) log.log("The worker exited cleanly with code 0, so it won't be started again.");
        },
        (e: unknown) => {
          if (run === r) run = undefined;
          exited(startedAt, e);
        },
      );
    }, (e: unknown) => exited(startedAt, e)).finally(() => {
      if (starting === began) starting = undefined;
    });
    return began;
  };

  void begin();
  return {
    async stop() {
      if (stopping) return;
      stopping = true;
      clock.clearTimeout(timer);
      timer = undefined;
      log.log("`aspire run` is ending, so the worker resource stops the worker, and it won't be started again.");
      await starting;
      const r = run;
      run = undefined;
      if (r) {
        await r.stop().catch(() => {});
        await r.done.catch(() => {});
        log.log("The worker exited cleanly with code 0, so it won't be started again.");
      }
    },
  };
}

/**
 * Runs src/worker/main.ts as a child process: its `done` resolves when the child exits with code 0, or after stop(),
 * and rejects when it exits any other way. The child is handed an IPC channel, so it stops if this process goes away.
 */
export function startWorkerProcess(script = join(import.meta.dirname, "main.ts")): Promise<SupervisedRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
    let stopped = false;
    const done = new Promise<void>((res, rej) => {
      child.once("exit", (code, signal) => {
        if (code === 0 || stopped) res();
        else rej(new Error(`the worker process exited with ${code === null ? `signal ${signal}` : `code ${code}`}`));
      });
    });
    done.catch(() => {});
    child.once("error", reject);
    child.once("spawn", () => resolve({
      done,
      async stop() {
        stopped = true;
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await done.catch(() => {});
      },
    }));
  });
}

/** The worker resource's process: supervises the worker, and stops it with code 0 when `aspire run` ends. */
export function runSupervisor(): void {
  const sup = superviseWorker({ start: () => startWorkerProcess() });
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    void sup.stop().finally(() => process.exit(0));
  };
  process.once("SIGTERM", end);
  process.once("SIGINT", end);
}

if (import.meta.main) runSupervisor();
