// The processes a scenario starts and that must not outlive it (PBI 468), such as the BFF PBI 288's shared start step
// runs on a port of its own. Before this, a BFF stopped only when the After hook of the item whose scenario started it
// ran and finished, so a BFF outlived its scenario when the scenario carried another item's tag, when a step failed or
// timed out before that hook knew of it, when it ignored being asked to stop, or when the run itself was stopped. A BFF
// left running kept its port, and later runs in the same cell found that port taken.
//
// Two places end them:
// - The scenario. A step hands each process it starts to keepProcess, and features/support/scenario-processes.ts's
//   hooks run endScenarioProcesses after every scenario, and before every scenario for one handed over too late. It asks
//   each kept process to stop, kills it once the grace runs out, and waits until it has exited, so it has exited before
//   the next scenario in the cucumber worker begins, whether the scenario passed or failed.
// - The run. `npm run bdd` (src/bdd/run.ts) makes a directory and names it in RUN_PROCESSES. keepProcess lists each
//   process there by its process id, with its start time so a reused id isn't taken for it, and takes it off once it
//   exits. Once cucumber-js has ended, however it ended, a signal or a killed worker process included, the run kills
//   every process still listed, waits until each is gone, and removes the directory. A process the run didn't start is
//   never listed, so it's left running.
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The setting that names the directory a run lists its scenarios' processes in. */
export const RUN_PROCESSES = "BDD_RUN_PROCESSES";

/** How long a kept process gets to exit once asked before it's killed. */
export const STOP_GRACE_MS = 2_000;
/** How long to wait for a killed process to exit before giving up on it. */
export const KILL_MS = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The processes this cucumber worker's scenario has started and that haven't exited. */
const kept = new Set<ChildProcess>();

/** The start time /proc gives `pid`, in clock ticks since boot, or "" where there's no /proc or no such process. */
function startTime(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  } catch {
    return "";
  }
}

/** Whether a process with `pid` is running: it exists and isn't a zombie waiting to be reaped. */
export function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/**
 * Keeps `child`, a process the running scenario started, so it's ended with the scenario, and lists it in the run's
 * directory when `env` names one, so the run ends it should the scenario not.
 */
export function keepProcess(child: ChildProcess, env: NodeJS.ProcessEnv = process.env): void {
  const pid = child.pid;
  if (pid === undefined || exited(child)) return;
  kept.add(child);
  const dir = env[RUN_PROCESSES];
  const listed = dir ? join(dir, String(pid)) : undefined;
  if (listed) {
    try {
      writeFileSync(listed, startTime(pid));
    } catch {
      // The run's directory is gone, so the run has ended. The scenario still ends the process.
    }
  }
  child.once("exit", () => {
    kept.delete(child);
    if (listed) rmSync(listed, { force: true });
  });
}

/** How many kept processes haven't exited. */
export const keptCount = (): number => kept.size;

/** Settles once `child` has exited, or after `ms`, giving whether it has exited. */
function exitWithin(child: ChildProcess, ms: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", done);
      resolve(exited(child));
    }, ms);
    function done() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once("exit", done);
  });
}

/** Asks `child` to stop, kills it after `graceMs`, and gives whether it exited within `killMs` after that. */
async function end(child: ChildProcess, o: { graceMs: number; killMs: number }): Promise<boolean> {
  if (exited(child)) return true;
  child.kill("SIGTERM");
  if (await exitWithin(child, o.graceMs)) return true;
  child.kill("SIGKILL");
  return exitWithin(child, o.killMs);
}

/**
 * Ends every kept process, and forgets it. A cucumber worker runs one scenario at a time, so each is that scenario's.
 * Gives the process ids of any that hadn't exited when it gave up on them.
 */
export async function endScenarioProcesses(o = { graceMs: STOP_GRACE_MS, killMs: KILL_MS }): Promise<number[]> {
  const all = [...kept];
  kept.clear();
  const ended = await Promise.all(all.map((child) => end(child, o)));
  return all.filter((_, i) => !ended[i]).map((child) => child.pid!);
}

/**
 * Kills every process still listed in the run's directory `dir` that is still the process listed, waits up to `waitMs`
 * for each to be gone, and removes the directory. Gives the process ids of any still running when it gave up.
 */
export async function endRunProcesses(dir: string, o = { waitMs: KILL_MS }): Promise<number[]> {
  let listed: string[] = [];
  try {
    listed = readdirSync(dir).filter((f) => /^\d+$/.test(f));
  } catch {
    return [];
  }
  const ours: number[] = [];
  for (const f of listed) {
    const pid = Number(f);
    let started = "";
    try {
      started = readFileSync(join(dir, f), "utf8");
    } catch {
      continue;
    }
    if (!running(pid) || startTime(pid) !== started) continue;
    try {
      process.kill(pid, "SIGKILL");
      ours.push(pid);
    } catch {
      // gone already
    }
  }
  const end = Date.now() + o.waitMs;
  let left = ours.filter(running);
  while (left.length > 0 && Date.now() < end) {
    await sleep(50);
    left = left.filter(running);
  }
  rmSync(dir, { recursive: true, force: true });
  return left;
}
