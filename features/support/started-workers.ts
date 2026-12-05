// The workers a scenario starts (PBI 419), in the test's own process or as processes of their own. A step that starts a
// worker hands it to startedWorker, so that worker has stopped ticking before the next scenario in this cucumber worker
// starts, however long it takes to stop and even when it never stops on its own. Until then, an earlier scenario's
// worker could tick into the next scenario and overwrite the heartbeat that scenario set.
//
// Not built yet: startedWorker keeps nothing, so a worker is stopped only by its own scenario's hooks, as before.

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

/** Records that the scenario whose world is `world` started `worker`. */
export function startedWorker(_world: object, _worker: StartedWorker): void {}
