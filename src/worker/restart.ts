// PBI 377: under `aspire run`, the worker resource runs the worker under this supervisor, so a worker that exits with a
// non-zero code, as one that lost the worker lock does, is started again instead of staying exited.
//
// A start that throws, or a run whose `done` rejects, is an exit with a non-zero code. A run whose `done` resolves, as it
// does after stop(), is an exit with code 0, which isn't started again. stop() is `aspire run` ending: it stops the
// worker running now, and no worker is started after it.
import type { Clock } from "../clock.ts";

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

/** The longest wait before a new start. */
export const MAX_RESTART_WAIT_MS = 5 * 60_000;
/** How long a worker runs before it counts as well again, so its next exit is started again within 30 seconds. */
export const STEADY_MS = 10 * 60_000;

/** Starts the worker, and starts it again after each exit with a non-zero code. Not yet: it starts the worker once. */
export function superviseWorker(d: SuperviseDeps): Supervisor {
  const first = d.start().catch(() => undefined);
  return {
    async stop() {
      const run = await first;
      await run?.stop();
    },
  };
}
