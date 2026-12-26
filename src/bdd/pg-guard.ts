// The guard `npm run bdd` starts for its run's test servers (PBI 486): `node pg-guard.ts <registry>`. It runs in a
// session of its own, so a signal sent to the run's process group doesn't reach it, and reads a pipe from the run's main
// process. Once that pipe closes, because the run ended or because it was killed, SIGKILL included, the guard stops
// every server still recorded in the registry (src/store/test-db-registry.ts) and removes the registry.
import { rm } from "node:fs/promises";
import { GROUPS } from "../core/process-group.ts";
import { stopRegistered } from "../store/test-db-registry.ts";

const registry = process.argv[2];
if (!registry) {
  process.stderr.write("pg-guard: name the registry directory\n");
  process.exit(2);
}

// On Windows it shares the run's console (#1409), so a Ctrl+C there reaches it too. It carries on until the pipe closes.
if (!GROUPS) for (const s of ["SIGINT", "SIGBREAK", "SIGHUP"] as const) process.on(s, () => {});

let done = false;
async function finish(): Promise<void> {
  if (done) return;
  done = true;
  await stopRegistered(registry);
  await rm(registry, { recursive: true, force: true });
  process.exit(0);
}

process.stdin.on("end", finish);
process.stdin.on("close", finish);
process.stdin.on("error", finish);
process.stdin.resume();
