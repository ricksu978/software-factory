// How the BDD suite ends a factory worker a scenario started (PBI 419): it asks the worker to stop, and halts it if it
// hasn't stopped within a grace period, so it has stopped ticking before the next scenario in the cucumber worker starts.
// features/support/started-workers.ts runs this from its hooks.

/** A worker a scenario started. */
export type StartedWorker = {
  /** Who it is, for a log line. */
  name: string;
  /** Asks the worker to stop, and settles once it has stopped ticking. It may take long, or never settle. */
  stop(): Promise<void>;
  /**
   * Stops it ticking at once, whatever it's doing, and settles once it has: a process is killed, and an in-process
   * worker's timers and connections are cut.
   */
  halt(): Promise<void>;
};

/** How long a worker gets to stop once asked before it's halted. */
export const STOP_GRACE_MS = 2_000;
/** How long a halt may take before it's given up on. */
export const HALT_MS = 20_000;

const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms).unref());

/** Settles with `value` once `fn` settles, however it does, a throw included. */
const settled = <T>(fn: () => Promise<unknown>, value: T) => Promise.resolve().then(fn).then(() => value, () => value);

/**
 * Asks `w` to stop and gives it `graceMs`, then halts it. Gives "stopped" when it stopped in time, "halted" when it was
 * halted, and "late" when the halt didn't settle within `haltMs` either.
 */
export async function endWorker(w: StartedWorker, o = { graceMs: STOP_GRACE_MS, haltMs: HALT_MS }): Promise<"stopped" | "halted" | "late"> {
  const stopped = await Promise.race([settled(() => w.stop(), "stopped" as const), after(o.graceMs, "late" as const)]);
  if (stopped === "stopped") return stopped;
  return Promise.race([settled(() => w.halt(), "halted" as const), after(o.haltMs, "late" as const)]);
}
