// A nested suite or factory run in a child process of its own, with an explicit heap cap below 4 GiB (#661).
//
// A step that starts a nested run, such as `npm run bdd:repeat` or a worker host for #157's workers, starts it with
// startNestedRun. The child process starts with --max-old-space-size in its NODE_OPTIONS, the harness's
// NESTED_HEAP_CAP_MIB or the heapCapMiB the step asks for, in place of any cap the test process's own NODE_OPTIONS
// set, so every Node process the nested run starts has it too. The run belongs to the scenario running in this
// cucumber worker, which features/support/memory.ts names with beginScenario and ends with endScenario.
//
// How a nested run ends:
// - It exits, with any code: `ended` resolves with the code and its output, stdout and stderr together.
// - It runs out of heap, which V8 says on stderr before it aborts: `ended` rejects, saying the nested run ran out of heap.
// - It ends on a signal the harness didn't send, as SIGKILL from the out-of-memory killer: `ended` rejects, saying the
//   nested run was killed. A SIGKILL is recorded as an out-of-memory kill in the run's memory record.
// - A step stops it with `kill`: `ended` resolves with the signal.
// - It's still running when its scenario finishes: endScenario kills it, with every process under it, waits for it to
//   exit, and fails the scenario, saying the nested run was still running when the scenario finished and naming its
//   process id.
//
// While a nested run runs, it beats: every HEARTBEAT_MS it writes a line to stderr saying it's still running, naming
// its process id, its command, its scenario and how long it has run. The step waits on the nested run printing nothing
// of its own, and `npm run bdd`'s watchdog stops a run in which nothing is printed and no scenario finishes for its idle
// window, 10 minutes (src/bdd/watchdog.ts). A nested run of many scenarios, such as #661's @ac-1 practice run, which
// runs alone as a @serial scenario, took longer than that on a CI runner, and the watchdog stopped the whole suite while
// it was still making progress. A nested run that hangs still ends, by its step's own time limit and the kill its
// scenario's end gives it, and the beat ends with it.
//
// Each nested run is listed in the run's RUN_PROCESSES directory too, so the run kills it should the scenario not
// (src/bdd/scenario-processes.ts).
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GROUPS, signalGroup } from "../core/process-group.ts";
import { NESTED_HEAP_CAP_MIB, processTree, RUN_MEMORY, type NestedRunRecord } from "./memory.ts";
import { RUN_PROCESSES, running, startTime } from "./scenario-processes.ts";

const MIB = 1024 ** 2;

export type NestedRunSpec = {
  /** The program to run, such as process.execPath or npm, and its arguments. */
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** A heap cap of the step's own, in MiB, in place of the harness's. */
  heapCapMiB?: number;
  /** Opens an IPC channel to the child, with the advanced serialization, as a worker host's. */
  ipc?: boolean;
  /** How many pipes to open past stderr, at fd 3 on, such as the one a nested cucumber run's probe writes to (#695). */
  pipes?: number;
  /** Starts the child in a process group of its own, so a step can signal the whole group. Give it GROUPS, which leaves Windows out. */
  detached?: boolean;
  /** How often it beats and where the beat goes, in place of HEARTBEAT_MS and stderr, for tests. */
  heartbeat?: HeartbeatOptions;
};

export type NestedRunResult = { code: number | null; signal: NodeJS.Signals | null; out: string };

export type NestedRun = {
  pid: number;
  ended: Promise<NestedRunResult>;
  /** The child process, for its streams and its IPC channel. */
  child: ChildProcess;
  /** Everything the child has written so far, stdout and stderr together. */
  output(): string;
  /** Sends `signal`, SIGTERM by default, to the child, or to its whole process group with `group`. Not a kill to report. */
  kill(signal?: NodeJS.Signals, o?: { group?: boolean }): void;
};

type Live = { record: NestedRunRecord; child: ChildProcess; command: string; stopping: boolean; exited: Promise<void> };

type Current = { name: string; runs: Live[]; oomKills: { pid: number; scenario: string | null }[] };

/** The scenario running in this cucumber worker, which a worker thread runs one at a time. */
let current: Current | undefined;

/** Names the scenario that nested runs started from now on belong to. */
export function beginScenario(name: string): void {
  current = { name, runs: [], oomKills: [] };
}

/** The nested runs the scenario running now has started so far. */
export function scenarioRuns(): number {
  return current?.runs.length ?? 0;
}

/** V8's own words when a process runs out of heap. */
const OUT_OF_HEAP = /FATAL ERROR:[^\n]*(heap out of memory|Reached heap limit)|JavaScript heap out of memory/;

/** `env`'s NODE_OPTIONS with any --max-old-space-size taken out and `capMiB` put in. */
export function cappedNodeOptions(options: string | undefined, capMiB: number): string {
  const kept = (options ?? "").split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const o = kept[i];
    if (/^--max[-_]old[-_]space[-_]size=/.test(o)) continue;
    if (/^--max[-_]old[-_]space[-_]size$/.test(o)) {
      i++;
      continue;
    }
    out.push(o);
  }
  return [...out, `--max-old-space-size=${capMiB}`].join(" ");
}

function signalTree(pid: number, signal: NodeJS.Signals): void {
  // Windows has no /proc to read the tree from, so signalGroup ends what `taskkill` finds of it there.
  if (!GROUPS) return signalGroup(pid, signal);
  for (const p of processTree(pid).reverse()) {
    try {
      process.kill(p, signal);
    } catch {
      // gone already
    }
  }
}

/** How often a nested run that's still running says so: 2 minutes, well inside the watchdog's 10-minute idle window. */
export const HEARTBEAT_MS = 2 * 60_000;

export type HeartbeatOptions = { everyMs?: number; write?: (line: string) => void };

/**
 * Writes a line every `everyMs`, HEARTBEAT_MS by default, to stderr by default, saying the nested run `run` is still
 * running, until the function it gives back is called.
 */
export function heartbeat(run: { pid: number | undefined; command: string; scenario: string | null }, o: HeartbeatOptions = {}): () => void {
  const started = Date.now();
  const write = o.write ?? ((line: string) => process.stderr.write(line));
  const of = run.scenario === null ? "" : ` of ${JSON.stringify(run.scenario)}`;
  const timer = setInterval(() => {
    write(`npm run bdd: nested run ${run.pid ?? "?"} (${run.command})${of} is still running after ${Math.round((Date.now() - started) / 1000)} s\n`);
  }, o.everyMs ?? HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** Starts a nested run in a child process for the scenario running now. */
export function startNestedRun(spec: NestedRunSpec): NestedRun {
  const cap = spec.heapCapMiB ?? NESTED_HEAP_CAP_MIB;
  const base = spec.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...base, NODE_OPTIONS: cappedNodeOptions(base.NODE_OPTIONS, cap) };
  // A nested cucumber-js writes no scenario of its own into the outer run's memory record.
  delete env[RUN_MEMORY];
  const stdio: StdioOptions = [
    "ignore", "pipe", "pipe",
    ...Array.from({ length: spec.pipes ?? 0 }, () => "pipe" as const),
    ...(spec.ipc ? ["ipc" as const] : []),
  ];
  const child = spawn(spec.command, spec.args ?? [], {
    cwd: spec.cwd, env, stdio, detached: spec.detached, ...(spec.ipc ? { serialization: "advanced" as const } : {}),
  });
  const chunks: string[] = [];
  for (const s of [child.stdout, child.stderr]) s?.on("data", (b: Buffer) => chunks.push(b.toString()));
  const owner = current;
  const record: NestedRunRecord = { pid: child.pid ?? -1, heapCapBytes: cap * MIB, startedAt: Date.now(), exitedAt: null };
  let markExited!: () => void;
  const live: Live = { record, child, command: [spec.command, ...(spec.args ?? [])].join(" "), stopping: false, exited: new Promise((r) => (markExited = r)) };
  owner?.runs.push(live);
  const stopBeat = heartbeat({ pid: child.pid, command: live.command, scenario: owner?.name ?? null }, spec.heartbeat);
  void live.exited.then(stopBeat);
  const listed = child.pid !== undefined && process.env[RUN_PROCESSES] ? join(process.env[RUN_PROCESSES]!, String(child.pid)) : undefined;
  if (listed) {
    try {
      writeFileSync(listed, startTime(child.pid!) ?? "");
    } catch {
      // The run's directory is gone, so the run has ended. The scenario still ends the process.
    }
  }
  const ended = new Promise<NestedRunResult>((resolve, reject) => {
    child.on("error", (e) => {
      record.exitedAt ??= Date.now();
      markExited();
      reject(e);
    });
    child.on("exit", () => {
      record.exitedAt = Date.now();
      if (listed) rmSync(listed, { force: true });
      markExited();
    });
    child.on("close", (code, signal) => {
      record.exitedAt ??= Date.now();
      markExited();
      const out = chunks.join("");
      const pid = record.pid;
      if (OUT_OF_HEAP.test(out)) {
        reject(Object.assign(new Error(`the nested run ${pid} (${live.command}) ran out of heap: it hit its heap cap of ${cap} MiB`), { out }));
      } else if (signal && !live.stopping) {
        if (signal === "SIGKILL") owner?.oomKills.push({ pid, scenario: owner.name });
        reject(Object.assign(new Error(`the nested run ${pid} (${live.command}) was killed by ${signal}, as the out-of-memory killer kills a process`), { out }));
      } else resolve({ code, signal, out });
    });
  });
  ended.catch(() => {});
  return {
    pid: record.pid,
    ended,
    child,
    output: () => chunks.join(""),
    kill(signal = "SIGTERM", o = {}) {
      live.stopping = true;
      if (o.group) return signalGroup(child, signal);
      if (child.pid === undefined) return;
      try {
        child.kill(signal);
      } catch {
        // gone already
      }
    },
  };
}

/** Runs a nested run in a child process for the scenario running now, and gives back how it ended. */
export async function runNested(spec: NestedRunSpec): Promise<NestedRunResult> {
  return startNestedRun(spec).ended;
}

/** How long endScenario waits for a nested run it killed to exit. */
const KILL_WAIT_MS = 10_000;

/**
 * Ends the scenario running now: kills each of its nested runs still running, with every process under it, and waits
 * for it to exit. Gives back the scenario's nested runs, the out-of-memory kills among them, and why the scenario fails,
 * when a nested run was still running.
 */
export async function endScenario(): Promise<{ nestedRuns: NestedRunRecord[]; oomKills: { pid: number; scenario: string | null }[]; failure?: string }> {
  const c = current;
  current = undefined;
  if (!c) return { nestedRuns: [], oomKills: [] };
  const left = c.runs.filter((r) => r.record.exitedAt === null && r.child.exitCode === null && r.child.signalCode === null);
  for (const r of left) {
    r.stopping = true;
    signalTree(r.record.pid, "SIGKILL");
  }
  await Promise.all(left.map((r) => Promise.race([r.exited, new Promise((resolve) => setTimeout(resolve, KILL_WAIT_MS))])));
  const failure = left.length
    ? left.map((r) => `the nested run ${r.record.pid} (${r.command}) was still running when the scenario finished, so the harness stopped it${running(r.record.pid) ? ", but it hadn't exited 10 seconds later" : ""}`).join("\n")
    : undefined;
  return { nestedRuns: c.runs.map((r) => r.record), oomKills: c.oomKills, failure };
}
