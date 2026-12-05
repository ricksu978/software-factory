// The workers a scenario starts (PBI 419), in the test's own process or as processes of their own. A step that starts a
// worker hands it to startedWorker, so that worker has stopped ticking before the next scenario in this cucumber worker
// starts, however long it takes to stop and even when it never stops on its own. Before this, an earlier scenario's
// worker could tick into the next scenario and overwrite the heartbeat that scenario set.
//
// This file's After hook runs after every step file's After hooks, because cucumber runs After hooks in the reverse of
// the order they were defined, and the suite loads features/support before features/steps. By then a scenario's own
// hooks have asked its workers to stop, and may have given up on one. The hook ends each worker handed here with
// src/bdd/started-workers.ts's endWorker: it asks the worker to stop, waits 2 seconds, then halts it. A Before hook does
// the same for any worker still kept, such as one handed over after its scenario's After hooks ran.
import { After, Before } from "@cucumber/cucumber";
import { endWorker, HALT_MS, STOP_GRACE_MS, type StartedWorker } from "../../src/bdd/started-workers.ts";

export type { StartedWorker };

const HOOK = { timeout: STOP_GRACE_MS + HALT_MS + 10_000 };

const kept: StartedWorker[] = [];

/** Records that the scenario whose world is `world` started `worker`. */
export function startedWorker(_world: object, worker: StartedWorker): void {
  kept.push(worker);
}

/** Ends every kept worker, and forgets it. A cucumber worker runs one scenario at a time, so each is that scenario's. */
async function endAll(): Promise<void> {
  await Promise.all(kept.splice(0).map(async (w) => {
    if ((await endWorker(w)) === "late") console.error(`[started workers] ${w.name} didn't halt within ${HALT_MS / 1000} seconds`);
  }));
}

Before(HOOK, endAll);
After(HOOK, endAll);
