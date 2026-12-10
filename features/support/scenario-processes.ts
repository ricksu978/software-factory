// The processes a scenario starts, such as a BFF (PBI 468), have exited before the next scenario in this cucumber worker
// begins, whether the scenario passed or failed, and whoever's scenario it was. A step hands each one to
// src/bdd/scenario-processes.ts's keepProcess, as PBI 288's shared BFF start step does.
//
// This file's After hook runs after every step file's After hooks, because cucumber runs After hooks in the reverse of
// the order they were defined, and the suite loads features/support before features/steps. By then an item's own hooks
// have asked its BFF to stop, and may have given up on it. The hook asks each process still kept to stop, kills it once
// the grace runs out, and waits until it has exited. A Before hook does the same for any process still kept, such as
// one a timed-out step started after its scenario's After hooks ran.
import { After, Before } from "@cucumber/cucumber";
import { endScenarioProcesses, KILL_MS, STOP_GRACE_MS } from "../../src/bdd/scenario-processes.ts";

const HOOK = { timeout: STOP_GRACE_MS + KILL_MS + 10_000 };

async function endAll(): Promise<void> {
  const left = await endScenarioProcesses();
  if (left.length > 0) console.error(`[scenario processes] ${left.join(", ")} didn't exit within ${KILL_MS / 1000} seconds of being killed`);
}

Before(HOOK, endAll);
After(HOOK, endAll);
