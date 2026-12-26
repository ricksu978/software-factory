// The shared helper that starts a nested run (#681): a cucumber-js run a step starts inside a scenario, to check how
// other scenarios behave. It runs the given feature files or scenarios from `cwd` with every file under
// features/support, as every run loads, and from features/steps only the step files that define the steps of the
// scenarios it runs, and gives back the run's exit code, its output and its Cucumber Messages report.
//
// Every place in the suite's step files that starts cucumber-js, through its bin, `npx cucumber-js`, `npm run bdd`,
// `npm run bdd:repeat` or `npm run coverage`, in its own code or through a function another step file exports, goes through nestedRun, apart
// from the places WITHOUT_HELPER lists by name, each with its reason, such as a step that checks `npm run bdd` itself.
//
// The run is cucumber-js's bin, started as `npm run bdd` starts it (src/bdd/run.ts): from `cwd`, with every file under
// features/support, and from features/steps only what src/bdd/step-files.ts chooses for the scenarios the run selects.
// It runs in one worker unless the arguments say otherwise, with --force-exit, writes its Cucumber Messages report to a
// temp file it reads back, and prints progress. It starts through startNestedRun (src/bdd/nested-runs.ts), so it runs
// with the harness's heap cap and belongs to the scenario running now (#661): it rejects when it runs out of heap or
// is killed by a signal it wasn't sent. It's started in a process group of its own, so its time limit kills
// everything under it. It takes one of the suite's nested-run slots (features/support/nested-runs.ts) unless told not
// to, so a caller that holds one already doesn't wait on itself.
//
// Once every worker of a nested run has exited, its coordinator, the cucumber-js process the helper starts, whose
// --parallel workers are threads of its own, has NESTED_RUN_LIMITS.coordinatorMs to end (#695). A coordinator still
// running when that time passes is killed, with every process under it, and nestedRun fails with a NestedRunUnfinished
// that names the run by the feature files and tags it was started with. A run whose workers are still running isn't
// killed for it, and a coordinator that ends within the time limit isn't killed. The run's test servers go in a
// registry of its own, and those its scenarios left running are stopped once it has ended.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inNestedSlot } from "../../features/support/nested-runs.ts";
import { startNestedRun } from "./nested-runs.ts";
import { running } from "./scenario-processes.ts";
import { stepFilesFor } from "./step-files.ts";
import { GROUPS } from "../core/process-group.ts";
import { DEFAULT_IDLE_SECONDS, descendants, idleWindow } from "./watchdog.ts";
import { REGISTRY_ENV, stopRegistered } from "../store/test-db-registry.ts";

const PROBE = fileURLToPath(new URL("./nested-run-probe.ts", import.meta.url));

/** The fd the probe writes its lines to. It must match PROBE_FD in nested-run-probe.ts, which isn't imported here, since
 * loading it would install its hook in whatever process loads this file. */
const PROBE_FD = 3;

/** What to run, and where. */
export type NestedRunOptions = {
  /** The directory the run starts in, the repo or a scratch copy of it. */
  cwd: string;
  /** The feature files, or `file:line` scenarios, to run, relative to `cwd`. */
  paths: string[];
  /** Further cucumber-js arguments, such as `--tags` or `--name`. */
  args?: string[];
  /** The run's environment; the helper's caller's process environment when unset. */
  env?: NodeJS.ProcessEnv;
  /** How long the run may take before it's killed, with everything it started. */
  timeoutMs?: number;
  /** Further support or step files to load, outside features/steps, relative to `cwd`, such as a practice step file. */
  imports?: string[];
  /** Whether the run takes one of the suite's nested-run slots; true when unset. */
  slot?: boolean;
  /** The cucumber-js bin to start; the one under `cwd`'s node_modules when unset. A test sets a stand-in. */
  bin?: string;
};

/** How long a run may take when its caller sets no limit. */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** How long a nested run's coordinator has to end once its workers have all exited, unless a test sets less. */
export const DEFAULT_COORDINATOR_MS = 60_000;

/** The coordinator time limit nestedRun applies. A test may set it, and puts it back once its scenario ends. */
export const NESTED_RUN_LIMITS = { coordinatorMs: DEFAULT_COORDINATOR_MS };

/** A finished nested run. */
export type NestedRun = {
  /** cucumber-js's exit code, null when it was killed. */
  status: number | null;
  /** The signal that ended it, if one did. */
  signal: NodeJS.Signals | null;
  /** Whether the run was killed at its time limit. */
  stopped: boolean;
  /** Its stdout and stderr together. */
  out: string;
  /** Its Cucumber Messages report, as ndjson. */
  report: string;
  /** The step files under features/steps it loaded, relative to `cwd`. */
  stepFiles: string[];
};

/** The failure of a nested run whose coordinator was still running past its time limit after its workers had all exited. */
export class NestedRunUnfinished extends Error {
  override name = "NestedRunUnfinished";
  /** How the killed coordinator ended, all it printed and the report it wrote. */
  readonly result: NestedRun;
  constructor(message: string, result: NestedRun) {
    super(message);
    this.result = result;
  }
}

/** The nested run as its failure names it: its feature files, and the tags it was started with. */
export function describeRun(options: Pick<NestedRunOptions, "paths" | "args">): string {
  const args = options.args ?? [];
  const at = args.lastIndexOf("--tags");
  const tags = at >= 0 && at + 1 < args.length ? ` with --tags "${args[at + 1]}"` : "";
  return `the nested cucumber run of ${options.paths.join(" ")}${tags}`;
}

/**
 * The failure of a nested run its own time limit killed, `timeoutMs`, naming it as describeRun does. A caller that
 * checks a run's `stopped` throws it, since worker threads that block never exit, so the coordinator time limit never
 * starts for them, and only the run's own time limit ends it.
 */
export function stoppedAtLimit(options: Pick<NestedRunOptions, "paths" | "args">, result: NestedRun, timeoutMs: number): NestedRunUnfinished {
  return new NestedRunUnfinished(
    `${describeRun(options)} didn't finish: it was still running after ${seconds(timeoutMs)}, its time limit, so it was killed with every process under it. What it printed:\n${result.out.slice(-4_000)}`,
    result,
  );
}

/** The most a suite run may take: PBI 944's step, which calls PBI 396's runSuite, allows 30 minutes, so the run ends well inside that. */
export const SUITE_RUN_CAP_MS = 25 * 60_000;

/**
 * How long a suite run, the nested run PBI 396's runSuite starts, may take before it's killed and the scenario fails
 * naming it (#695): under the step limit of every step that calls runSuite, and a minute under the idle window of
 * `npm run bdd`'s watchdog, since a nested run's output goes to the step and not to the outer run, so the watchdog
 * would otherwise kill the whole run first.
 */
export function suiteRunMs(env: NodeJS.ProcessEnv = process.env): number {
  const w = idleWindow(env);
  const idleMs = ("seconds" in w ? w.seconds : DEFAULT_IDLE_SECONDS) * 1_000;
  return Math.min(idleMs - Math.min(60_000, idleMs / 10), SUITE_RUN_CAP_MS);
}

/**
 * Starts a nested run as nestedRun does, and fails with stoppedAtLimit's NestedRunUnfinished, naming the run, when its
 * own time limit killed it. Worker threads that block never exit, so the coordinator time limit never starts for them,
 * and only the run's own limit ends it (#695).
 */
export async function nestedRunToEnd(options: NestedRunOptions): Promise<NestedRun> {
  const r = await nestedRun(options);
  if (r.stopped) throw stoppedAtLimit(options, r, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return r;
}

const seconds = (ms: number) => `${Number((ms / 1_000).toFixed(3))} seconds`;

/** A place in a step file that starts a nested run without the helper, and why. */
export type WithoutHelper = { file: string; reason: string };

/** The places that start a nested run without the helper, each a step file under features/steps, with its reason. */
export const WITHOUT_HELPER: WithoutHelper[] = [
  {
    file: "features/steps/pbi-89.steps.ts",
    reason: "A @local step that runs PBI 2's AppHost scenarios with `npx cucumber-js` on the owner's machine, as the owner runs them; CI never runs it.",
  },
  {
    file: "features/steps/pbi-208.steps.ts",
    reason: "A @local step that runs the AppHost suites of PBI 6, 89 and 156 with `npx cucumber-js` on the owner's machine, as the owner runs them; CI never runs it.",
  },
  {
    file: "features/steps/pbi-376.steps.ts",
    reason: "It checks `npm run bdd:repeat` itself, so it starts that script; bdd:repeat loads only the step files its scenario needs (src/bdd/repeat.ts).",
  },
  {
    file: "features/steps/pbi-390.steps.ts",
    reason: "It checks `npm run bdd` itself, its worker count and its report, so it starts `npm run bdd` and cucumber-js's bin over practice suites.",
  },
  {
    file: "features/steps/pbi-418.steps.ts",
    reason: "A @local step that runs `npm run bdd` over the BFF suites 10 times in a scratch copy of the repo, through PBI 390's runInScratch, as the owner runs them; CI never runs it.",
  },
  {
    file: "features/steps/pbi-419.steps.ts",
    reason: "A @local step that runs `npm run bdd` over the whole suite 5 times through PBI 390's runInScratch, as the owner runs it, which CI never runs; and the step PBI 468's scenarios share, which hands them to PBI 468's runTwoPractices, on this list for its own reason.",
  },
  {
    file: "features/steps/pbi-468.steps.ts",
    reason: "It checks that `npm run bdd` and cucumber-js end the BFFs their scenarios start, so it starts them itself and watches their process tree as they run.",
  },
  {
    file: "features/steps/pbi-486.steps.ts",
    reason: "It checks that `npm run bdd` stops every Postgres server its run started, however the run ends, so it starts `npm run bdd` itself.",
  },
  {
    file: "features/steps/pbi-503.steps.ts",
    reason: "A dry run of one practice feature in an empty temp directory, which loads no step file at all, only to read the feature's report.",
  },
  {
    file: "features/steps/pbi-519.steps.ts",
    reason: "A @local step that runs `npm run bdd` over the whole suite inside a factory cell, through the cell's shell, where the helper can't start it; CI never runs it.",
  },
  {
    file: "features/steps/pbi-548.steps.ts",
    reason: "A @local step that runs `npm run bdd` over the whole suite inside a factory cell, through the cell's shell, where the helper can't start it; CI never runs it.",
  },
  {
    file: "features/steps/pbi-649.steps.ts",
    reason: "It checks `npm run bdd`'s watchdog over practice suites, so it starts `npm run bdd` itself.",
  },
  {
    file: "features/steps/pbi-661.steps.ts",
    reason: "It measures `npm run bdd`'s own memory harness, its heap cap, budget and record, over practice suites and the whole suite, so it starts scripts/bdd.ts itself through startNestedRun.",
  },
  {
    file: "features/steps/pbi-681.steps.ts",
    reason: "It checks the shared helper against `npm run bdd` itself, the run that loads every step file, so it starts `npm run bdd`.",
  },
  {
    file: "features/steps/pbi-721.steps.ts",
    reason: "It checks that `npm run bdd:repeat` itself sweeps the BFFs each repeat leaves running, so it starts that script against a practice project and kills its cucumber-js mid-repeat; bdd:repeat loads only the step files its scenario needs (src/bdd/repeat.ts).",
  },
  {
    file: "features/steps/pbi-726.steps.ts",
    reason: "It checks `npm run coverage` itself, which starts scripts/bdd.ts under coverage (src/coverage/run.ts), so it has to start that script.",
  },
  {
    file: "features/steps/pbi-775.steps.ts",
    reason: "It checks that PBI 582's takeover scenarios pass every time under `npm run bdd:repeat` and the faults it hands its run, so it starts bdd:repeat through PBI 376's repeat; bdd:repeat loads only the step files its scenario needs (src/bdd/repeat.ts).",
  },
  {
    file: "features/steps/pbi-798.steps.ts",
    reason: "A @local step that runs `npm run bdd` and `npm run bdd:repeat` over the suite or some of its scenarios inside a factory cell, through the cell's shell, where the helper can't start it; CI never runs it.",
  },
  {
    file: "features/steps/pbi-990.steps.ts",
    reason: "A @local step that runs `npm run bdd -- --tags \"not @local\"` over the whole suite in a scratch copy of the repo, through PBI 390's runInScratch, as CI runs it; CI never runs that step.",
  },
  {
    file: "features/steps/pbi-1197.steps.ts",
    reason: "It checks that `npm test` and `npm run bdd` fetch the suite's Docker images before their first test, so it starts `npm run bdd` itself, in a scratch copy with a stand-in `docker`.",
  },
  {
    file: "features/steps/pbi-1190.steps.ts",
    reason: "It passes Node an `--import` of its own, a fixture that speeds up timers, before cucumber-js's bin, which the helper has no option for; and it loads only a fixture step file, nothing from features/steps.",
  },
  {
    file: "features/steps/pbi-1317.steps.ts",
    reason: "It checks `npm run bdd`'s own memory harness over practice runs with two workers, so it starts scripts/bdd.ts itself through PBI 661's practiceRun, on this list for its own reason.",
  },
  {
    file: "features/steps/pbi-1285.steps.ts",
    reason: "It checks the practice run of the nested-run sample, which is PBI 661's practice run of `npm run bdd`'s memory harness, so it starts that run through PBI 661's practiceRunOfSuiteScenarios, on this list for its own reason.",
  },
  {
    file: "features/steps/pbi-1347.steps.ts",
    reason: "A run of one practice feature in an empty temp directory, with a practice step file whose Then throws and nothing from features/steps or features/support, only to read the failing report the practice repo's Red needs, as PBI 503 reads its dry-run report.",
  },
];

/** The arguments cucumber-js's bin gets for a nested run that loads `stepFiles`, writing its report to `report`. */
export function nestedArgs(options: NestedRunOptions, stepFiles: string[], report: string): string[] {
  const args = options.args ?? [];
  const has = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));
  return [
    "--import", "features/support/**/*.ts",
    ...stepFiles.flatMap((f) => ["--import", f]),
    ...(options.imports ?? []).flatMap((f) => ["--import", f]),
    "--format", `message:${report}`,
    ...(stdoutFormat(args) ? [] : ["--format", "progress"]),
    ...(has("--parallel") ? [] : ["--parallel", "1"]),
    ...(has("--force-exit") ? [] : ["--force-exit"]),
    ...args,
    ...options.paths,
  ];
}

/** Whether `args` name a --format that writes to stdout, one without `:<file>`, of which cucumber-js takes only one. */
function stdoutFormat(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const m = /^--format(?:=(.*))?$/.exec(args[i]!);
    if (!m) continue;
    const v = m[1] ?? args[i + 1] ?? "";
    if (!/^[\w@./-]+:/.test(v) || /^\w:[\\/]/.test(v)) return true;
  }
  return false;
}

/** The step files a nested run of `options` loads: those its scenarios need, or every one when its features can't be read. */
export function nestedStepFiles(options: NestedRunOptions): string[] {
  try {
    return stepFilesFor({ cwd: options.cwd, paths: options.paths, args: options.args });
  } catch {
    // A feature file that doesn't parse: cucumber-js reports it, as a run that loads every step file would.
    return ["features/steps/**/*.ts"];
  }
}

/** Starts a nested run of `options.paths` that loads features/support and only the step files that define its steps. */
export async function nestedRun(options: NestedRunOptions): Promise<NestedRun> {
  const stepFiles = nestedStepFiles(options);
  const start = () => startRun(options, stepFiles);
  return options.slot === false ? start() : inNestedSlot(start);
}

async function startRun(options: NestedRunOptions, stepFiles: string[]): Promise<NestedRun> {
  // The run's test servers go in a registry of its own, inside the outer run's when there is one, so the outer run's
  // guard still stops them should it be killed first. A server can outlive a coordinator that was killed, since a
  // daemon is no longer under it, so whatever is left there is stopped once the coordinator has ended.
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  const outer = env[REGISTRY_ENV];
  const registry = mkdtempSync(join(outer && existsSync(outer) ? outer : tmpdir(), "nested-run-"));
  try {
    return await coordinate(options, stepFiles, { ...env, [REGISTRY_ENV]: registry });
  } finally {
    await stopRegistered(registry);
    rmSync(registry, { recursive: true, force: true });
  }
}

function coordinate(options: NestedRunOptions, stepFiles: string[], env: NodeJS.ProcessEnv): Promise<NestedRun> {
  const limitMs = NESTED_RUN_LIMITS.coordinatorMs;
  const dir = mkdtempSync(join(tmpdir(), "bdd-nested-run-"));
  const report = join(dir, "report.ndjson");
  delete env.CUCUMBER_WORKER_ID;
  const bin = options.bin ?? join(options.cwd, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js");
  // A nested suite run, so it runs in a child process with the harness's heap cap, for the scenario running now (#661),
  // with the probe preloaded into its coordinator and a pipe for the probe's lines (#695).
  const nested = startNestedRun({
    command: process.execPath,
    args: ["--import", PROBE, bin, ...nestedArgs(options, stepFiles, report)],
    cwd: options.cwd,
    env,
    detached: GROUPS,
    pipes: PROBE_FD - 2,
  });
  const child = nested.child;
  // Every process under the coordinator first, found while they still have their parent, then its process group. The
  // group goes through nested.kill, so startNestedRun counts it as the harness's kill and not as an out-of-memory one.
  const killAll = () => {
    const under = child.pid === undefined ? [] : descendants(child.pid);
    nested.kill("SIGKILL", { group: true });
    nested.kill("SIGKILL");
    for (const pid of under) {
      try {
        if (running(pid)) process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  };
  let stopped = false;
  const timer = setTimeout(() => {
    stopped = true;
    killAll();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  // The probe reports each worker thread the coordinator starts and each that exits. Once they've all exited, the
  // coordinator has limitMs to end.
  const workers = new Set<number>();
  let started = 0;
  let coordinatorTimer: NodeJS.Timeout | undefined;
  let unfinished = false;
  let buffered = "";
  child.stdio[PROBE_FD]?.on("data", (b: Buffer) => {
    buffered += b.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      let m: { workerStarted?: number; workerExited?: number };
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.workerStarted !== undefined) {
        started++;
        workers.add(m.workerStarted);
        clearTimeout(coordinatorTimer);
        coordinatorTimer = undefined;
      }
      if (m.workerExited !== undefined) workers.delete(m.workerExited);
      if (started > 0 && workers.size === 0 && coordinatorTimer === undefined && !unfinished && !stopped) {
        coordinatorTimer = setTimeout(() => {
          // "close" waits for every process holding the run's pipes; a coordinator that already exited isn't unfinished.
          if (child.exitCode !== null || child.signalCode !== null) return;
          unfinished = true;
          killAll();
        }, limitMs);
      }
    }
  });
  const done = () => {
    clearTimeout(timer);
    clearTimeout(coordinatorTimer);
    const text = existsSync(report) ? readFileSync(report, "utf8") : "";
    rmSync(dir, { recursive: true, force: true });
    return text;
  };
  return nested.ended.then(
    ({ code, signal, out }) => {
      const result: NestedRun = { status: code, signal, stopped, out, report: done(), stepFiles };
      if (!unfinished) return result;
      throw new NestedRunUnfinished(
        `${describeRun(options)} didn't finish: its workers had all exited and its coordinator was still running after ${seconds(limitMs)}, so it was killed. What it printed:\n${result.out.slice(-4_000)}`,
        result,
      );
    },
    (e: unknown) => {
      done();
      throw e;
    },
  );
}
