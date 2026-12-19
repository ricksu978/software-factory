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
//
// A watchdog keeps the run from hanging (#649, src/bdd/watchdog.ts). The run says at its start the idle window it
// watches for. It passes cucumber-js's output on, and reads the progress src/bdd/watch-plugin.ts writes. Once the window
// passes with no output and no scenario finished, it asks cucumber-js for a diagnostic report, says which worker was
// blocked in which scenario and step and where its thread was waiting, kills cucumber-js and every process under it,
// and exits STOPPED_EXIT.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REGISTRY_ENV, stopRegistered } from "../store/test-db-registry.ts";
import { endRunProcesses, RUN_PROCESSES } from "./scenario-processes.ts";
import { WATCH_FILE, WATCH_PARENT } from "./watch-file.ts";
import { descendants, FileTail, idleWindow, IdleClock, IDLE_SETTING, Progress, STOPPED_EXIT, stopReport, takeReport, workerStacks, type Envelope } from "./watchdog.ts";

export { IDLE_SETTING };

/** The plugin that orders the @serial scenarios last, so they don't leave workers idle (src/bdd/parallel.ts). */
const SERIAL_LAST = pathToFileURL(join(import.meta.dirname, "serial-last.ts")).href;
/** The plugin that writes the run's progress for the watchdog (#649). */
const WATCH_PLUGIN = pathToFileURL(join(import.meta.dirname, "watch-plugin.ts")).href;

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

/**
 * Runs the suite from `cwd`, and gives back cucumber-js's exit code, 2 when the worker count or the idle window is
 * refused, or STOPPED_EXIT when the watchdog stopped the run.
 */
export async function main(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const count = workerCount(env);
  if ("error" in count) {
    process.stderr.write(`npm run bdd: ${count.error}\n`);
    return 2;
  }
  const idle = idleWindow(env);
  if ("error" in idle) {
    process.stderr.write(`npm run bdd: ${idle.error}\n`);
    return 2;
  }
  process.stdout.write(`npm run bdd: the watchdog stops the run after an idle window of ${idle.seconds} seconds in which no worker produces output and no scenario finishes (${IDLE_SETTING}).\n`);
  const registry = mkdtempSync(join(tmpdir(), "bdd-pg-"));
  const guard = startGuard(registry);
  const bin = join(cwd, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js");
  const listed = mkdtempSync(join(tmpdir(), "bdd-run-processes-"));
  const watch = mkdtempSync(join(tmpdir(), "bdd-watch-"));
  const progressFile = join(watch, "progress.ndjson");
  writeFileSync(progressFile, "");
  const reports = join(watch, "reports");
  const child = spawn(
    process.execPath,
    ["--report-on-signal", "--report-signal=SIGUSR2", `--report-directory=${reports}`, bin, ...cucumberArgs(count.workers, argv), "--plugin", WATCH_PLUGIN],
    {
      cwd,
      env: { ...env, [REGISTRY_ENV]: registry, [RUN_PROCESSES]: listed, [WATCH_FILE]: progressFile, [WATCH_PARENT]: String(process.pid) },
      stdio: ["inherit", "pipe", "pipe"],
    },
  );
  const clock = new IdleClock(idle.seconds * 1000);
  const progress = new Progress();
  const threads = new Map<string, number>();
  const tail = new FileTail(progressFile);
  const readProgress = () => {
    for (const line of tail.lines()) {
      let m: Envelope & { thread?: { workerId: string; threadId: number } };
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.thread) threads.set(m.thread.workerId, m.thread.threadId);
      else if (progress.add(m)) clock.activity();
    }
  };
  for (const [from, to] of [[child.stdout!, process.stdout], [child.stderr!, process.stderr]] as const) {
    from.on("data", (b: Buffer) => {
      clock.activity();
      to.write(b);
    });
  }
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  const handlers = (["SIGINT", "SIGTERM"] as const).map((s) => [s, forward(s)] as const);
  for (const [s, h] of handlers) process.on(s, h);
  let stopped = false;
  const stop = async () => {
    // Whatever goes wrong in saying why, the run is still stopped.
    try {
      const report = await takeReport(child, reports).catch((e: unknown) => ({ report: undefined, why: `the diagnostic report couldn't be read: ${String(e)}` }));
      readProgress();
      process.stderr.write(stopReport({ seconds: idle.seconds, running: progress.running(), stacks: workerStacks(report.report), threads, why: report.why }));
    } catch (e) {
      process.stderr.write(`npm run bdd: stopping the run, but couldn't say what it was waiting on: ${String(e)}\n`);
    }
    // Every process under cucumber-js first, while they can still be found by their parent.
    for (const pid of [...descendants(child.pid!), child.pid!]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone already
      }
    }
  };
  const watching = setInterval(() => {
    if (stopped) return;
    readProgress();
    if (!clock.idle()) return;
    stopped = true;
    void stop();
  }, Math.min(1000, idle.seconds * 100));
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (c, signal) => resolve(c ?? (signal ? 1 : 0)));
    });
    await drained(child);
    return stopped ? STOPPED_EXIT : code;
  } finally {
    clearInterval(watching);
    await stopRegistered(registry);
    // The guard finds the registry empty, removes it, and exits. One that never started leaves it to this process.
    if (guard.pid === undefined) rmSync(registry, { recursive: true, force: true });
    guard.stdin?.end();
    for (const [s, h] of handlers) process.off(s, h);
    const left = await endRunProcesses(listed);
    if (left.length > 0) process.stderr.write(`npm run bdd: processes ${left.join(", ")} the run started were still running when it gave up on them\n`);
    rmSync(watch, { recursive: true, force: true });
  }
}

/**
 * Settles once cucumber-js's output has been read to its end, or after a second: a process it started that outlives it
 * may hold its output open, and endRunProcesses ends that.
 */
function drained(child: ChildProcess): Promise<void> {
  const ends = [child.stdout!, child.stderr!].map((s) => new Promise<void>((resolve) => (s.closed ? resolve() : s.once("close", () => resolve()))));
  return Promise.race([Promise.all(ends), new Promise((resolve) => setTimeout(resolve, 1000))]).then(() => {
    child.stdout!.destroy();
    child.stderr!.destroy();
  });
}

/** PBI 486's guard, src/bdd/pg-guard.ts, in a session of its own, reading a pipe this process holds until it ends. */
function startGuard(registry: string): ChildProcess {
  const guard = spawn(process.execPath, [join(import.meta.dirname, "pg-guard.ts"), registry], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  guard.on("error", () => undefined);
  guard.unref();
  (guard.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  return guard;
}
