// `npm run bdd` (PBI 390) runs the BDD suite in cucumber-js's own parallel workers. How many comes from one setting,
// BDD_WORKERS, so a cell, CI and a person's machine can each set their own; unset or empty, it's DEFAULT_WORKERS. A
// count that isn't a whole number above zero is refused before anything runs. The parallel rule for @serial lives in
// the suite's support code, features/support/parallel.ts, which src/bdd/parallel.ts holds the logic of, and the plugin
// src/bdd/serial-last.ts runs the @serial scenarios last.
//
// cucumber-js runs from the directory `npm run bdd` starts in, with the suite's support code and step definitions,
// writing the Cucumber Messages report Red and Green read to reports/bdd.ndjson, and any arguments after `--` on top.
//
// Every local Postgres server the run starts is stopped by the time the run ends, however it ends (PBI 486). The run
// names a registry of its own in REGISTRY_ENV, where startTestDb records each server, and stops what is left there once
// cucumber-js exits. A guard in a session of its own does the same once the pipe from this process closes, so a run
// killed as a whole, SIGKILL included, still leaves no server running. A server another run, or no run, started is in
// no registry of this run's, so it's left alone.
//
// The run lists the processes its scenarios start in a directory of its own, named to cucumber-js in RUN_PROCESSES, and
// once cucumber-js has ended, however it ended, it kills any still running (PBI 468, src/bdd/scenario-processes.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REGISTRY_ENV, stopRegistered } from "../store/test-db-registry.ts";
import { endRunProcesses, RUN_PROCESSES } from "./scenario-processes.ts";

/** The plugin that orders the @serial scenarios last, so they don't leave workers idle (src/bdd/parallel.ts). */
const SERIAL_LAST = pathToFileURL(join(import.meta.dirname, "serial-last.ts")).href;

export const SETTING = "BDD_WORKERS";
/** More than one, so an unset count still runs in parallel, and few enough for a cell's or CI's two to four cores. */
export const DEFAULT_WORKERS = 4;
export const REFUSAL = `the worker count must be a whole number above zero. Set ${SETTING} to one, such as 4, or leave it unset for ${DEFAULT_WORKERS}.`;

/** The worker count `env` sets, or the refusal when it sets one that isn't a whole number above zero. */
export function workerCount(env: NodeJS.ProcessEnv): { workers: number } | { error: string } {
  const raw = env[SETTING]?.trim();
  if (raw === undefined || raw === "") return { workers: DEFAULT_WORKERS };
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return { error: `${SETTING} is ${JSON.stringify(env[SETTING])}: ${REFUSAL}` };
  return { workers: Number(raw) };
}

/** cucumber-js's arguments for `npm run bdd -- <extra>` in `workers` workers. An explicit --parallel in `extra` wins. */
export function cucumberArgs(workers: number, extra: string[]): string[] {
  const own = extra.some((a) => a === "--parallel" || a.startsWith("--parallel="));
  return [
    "--import", "features/support/**/*.ts",
    "--import", "features/steps/**/*.ts",
    "--format", "message:reports/bdd.ndjson",
    "--plugin", SERIAL_LAST,
    ...(own ? [] : ["--parallel", String(workers)]),
    ...extra,
  ];
}

/** Runs the suite from `cwd`, and gives back cucumber-js's exit code, or 2 when the worker count is refused. */
export async function main(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const count = workerCount(env);
  if ("error" in count) {
    process.stderr.write(`npm run bdd: ${count.error}\n`);
    return 2;
  }
  const registry = mkdtempSync(join(tmpdir(), "bdd-pg-"));
  const guard = startGuard(registry);
  const bin = join(cwd, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js");
  const listed = mkdtempSync(join(tmpdir(), "bdd-run-processes-"));
  const child = spawn(process.execPath, [bin, ...cucumberArgs(count.workers, argv)], {
    cwd,
    env: { ...env, [REGISTRY_ENV]: registry, [RUN_PROCESSES]: listed },
    stdio: "inherit",
  });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  const handlers = (["SIGINT", "SIGTERM"] as const).map((s) => [s, forward(s)] as const);
  for (const [s, h] of handlers) process.on(s, h);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  } finally {
    await stopRegistered(registry);
    // The guard finds the registry empty, removes it, and exits. One that never started leaves it to this process.
    if (guard.pid === undefined) rmSync(registry, { recursive: true, force: true });
    guard.stdin?.end();
    for (const [s, h] of handlers) process.off(s, h);
    const left = await endRunProcesses(listed);
    if (left.length > 0) process.stderr.write(`npm run bdd: processes ${left.join(", ")} the run started were still running when it gave up on them\n`);
  }
}

/** PBI 486's guard, src/bdd/pg-guard.ts, in a session of its own, reading a pipe this process holds until it ends. */
function startGuard(registry: string): ChildProcess {
  const guard = spawn(process.execPath, [join(import.meta.dirname, "pg-guard.ts"), registry], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  guard.on("error", () => undefined);
  guard.unref();
  (guard.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  return guard;
}
