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
//
// The start time comes from /proc on Linux and from Windows' own record of the process on Windows (PBI 720). Before
// that, Windows gave none, so a blank listed time matched a blank read one and the sweep killed whatever held a listed
// id. Now a listed process whose start time can't be read, when it's listed or when the run ends, is left running, and
// the sweep names it.
import { AssertionError } from "node:assert/strict";
import { type ChildProcess, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The setting that names the directory a run lists its scenarios' processes in. */
export const RUN_PROCESSES = "BDD_RUN_PROCESSES";

/** How long a kept process gets to exit once asked before it's killed. */
export const STOP_GRACE_MS = 2_000;
/** How long to wait for a killed process to exit before giving up on it. */
export const KILL_MS = 10_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The processes this cucumber worker's scenario has started and that haven't exited. */
const kept = new Set<ChildProcess>();

/**
 * How the run reads a process's details (PBI 720). On Linux they come from /proc. On Windows there's no /proc, and the
 * start time comes from Windows' own record of the process. Tests hand in a reader of their own to read them the way
 * either platform does.
 */
export interface ProcessReader {
  /** The platform whose way of reading process details this reader follows. */
  platform: "linux" | "win32";
  /** The text of /proc/<pid>/stat, or undefined where there's no /proc or no such process. */
  procStat(pid: number): string | undefined;
  /** The time Windows gives as `pid`'s start, as it reports it, or undefined where it can't be read. */
  windowsStartTime(pid: number): string | undefined;
}

function readProcStat(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
}

/** The start time in Windows' answer to the query readWindowsStartTime makes: a FILETIME, or undefined where it gave none. */
export function parseWindowsStartTime(stdout: string): string | undefined {
  const time = stdout.trim();
  return /^\d+$/.test(time) ? time : undefined;
}

/**
 * Windows' start time for `pid`, as a FILETIME in UTC: the count of 100-nanosecond intervals since 1601. Undefined where
 * there's no such process, or Windows won't say, as it won't for some processes another user runs.
 */
function readWindowsStartTime(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const query = `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc()`;
  try {
    const r = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    return r.status === 0 ? parseWindowsStartTime(r.stdout ?? "") : undefined;
  } catch {
    return undefined;
  }
}

/** The reader for the machine this runs on. */
export const systemReader: ProcessReader = {
  platform: process.platform === "win32" ? "win32" : "linux",
  procStat: readProcStat,
  windowsStartTime: readWindowsStartTime,
};

/**
 * `pid`'s start time as `reader`'s platform gives it: on Linux, /proc's count of clock ticks since boot; on Windows, a
 * FILETIME. Undefined where it can't be read.
 */
export function startTime(pid: number, reader: ProcessReader = systemReader): string | undefined {
  if (reader.platform === "win32") return reader.windowsStartTime(pid) || undefined;
  const stat = reader.procStat(pid);
  if (stat === undefined) return undefined;
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || undefined;
}

/** Whether a process with `pid` is running: it exists and isn't a zombie waiting to be reaped. */
export function running(pid: number, reader: ProcessReader = systemReader): boolean {
  const stat = reader.procStat(pid);
  if (stat !== undefined) {
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/**
 * Keeps `child`, a process the running scenario started, so it's ended with the scenario, and lists it in the run's
 * directory when `env` names one, so the run ends it should the scenario not.
 */
export function keepProcess(child: ChildProcess, env: NodeJS.ProcessEnv = process.env, reader: ProcessReader = systemReader): void {
  const pid = child.pid;
  if (pid === undefined || exited(child)) return;
  kept.add(child);
  const dir = env[RUN_PROCESSES];
  const listed = dir ? join(dir, String(pid)) : undefined;
  if (listed) {
    try {
      writeFileSync(listed, startTime(pid, reader) ?? "");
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

/** What the run-end sweep left running. */
export interface RunEnd {
  /** The processes it killed that were still running when it gave up on them. */
  left: number[];
  /** The listed processes still running that it didn't kill, because a start time couldn't be read to tell them. */
  unread: number[];
}

/**
 * Kills every process still listed in the run's directory `dir` that is still the process listed, waits up to `waitMs`
 * for each to be gone, and removes the directory. A listed process whose start time couldn't be read, when it was
 * listed or now, may not be the one listed, so it's left running and given in `unread`. Each other listed process it
 * skips gets a line to `o.log` saying why, so a BFF left running shows in the run's output (#1180).
 */
export async function endRunProcesses(
  dir: string,
  o: { waitMs?: number; reader?: ProcessReader; log?: (line: string) => void } = {},
): Promise<RunEnd> {
  const reader = o.reader ?? systemReader;
  const waitMs = o.waitMs ?? KILL_MS;
  const log = o.log ?? (() => undefined);
  let listed: string[] = [];
  try {
    listed = readdirSync(dir).filter((f) => /^\d+$/.test(f));
  } catch {
    return { left: [], unread: [] };
  }
  const ours: number[] = [];
  const unread: number[] = [];
  for (const f of listed) {
    const pid = Number(f);
    let started = "";
    try {
      started = readFileSync(join(dir, f), "utf8");
    } catch (e) {
      log(`skipping listed process ${pid}: couldn't read its start time: ${String(e)}\n`);
      continue;
    }
    if (!running(pid, reader)) {
      log(`skipping listed process ${pid}: it isn't running\n`);
      continue;
    }
    const now = startTime(pid, reader);
    if (started === "" || now === undefined) {
      // It may have exited while its start time was read, which takes a moment on Windows. The sweep names the rest.
      if (running(pid, reader)) unread.push(pid);
      else log(`skipping listed process ${pid}: it isn't running\n`);
      continue;
    }
    if (now !== started) {
      log(`skipping listed process ${pid}: it started at ${JSON.stringify(now)}, not the listed ${JSON.stringify(started)}\n`);
      continue;
    }
    try {
      process.kill(pid, "SIGKILL");
      ours.push(pid);
    } catch (e) {
      log(`skipping listed process ${pid}: killing it failed: ${String(e)}\n`);
    }
  }
  const end = Date.now() + waitMs;
  let left = ours.filter((pid) => running(pid, reader));
  while (left.length > 0 && Date.now() < end) {
    await pause(50);
    left = left.filter((pid) => running(pid, reader));
  }
  rmSync(dir, { recursive: true, force: true });
  return { left, unread };
}

/**
 * The run-end sweep `npm run bdd` runs once cucumber-js has ended: endRunProcesses on `dir`, writing to `write` why it
 * skipped each listed process and which it left running because their start time couldn't be read. Fails naming the
 * processes it killed that were still running when it gave up on them, as a BFF left running fails the run (#1180).
 */
export async function sweepRunProcesses(
  dir: string,
  o: { waitMs?: number; reader?: ProcessReader; write?: (text: string) => void } = {},
): Promise<RunEnd> {
  const write = o.write ?? ((text: string) => void process.stderr.write(text));
  const end = await endRunProcesses(dir, { waitMs: o.waitMs, reader: o.reader, log: (line) => write(`npm run bdd: ${line}`) });
  for (const pid of end.unread) write(`npm run bdd: left process ${pid} running, as its start time couldn't be read to tell it's the one the run started\n`);
  if (end.left.length > 0) throw new Error(`processes ${end.left.join(", ")} were still running when it gave up on them`);
  return end;
}

/** How long waitUntilGone waits for a process to be gone before failing (#993). */
export const GONE_DEADLINE_MS = 5_000;
/** The longest waitUntilGone pauses between two asks whether the process is running (#1210). */
export const GONE_POLL_MS = 50;

/**
 * What waitUntilGone asks whether a process is running with, and pauses with, so a test can count its asks and its
 * pauses (#1210). Each is the real one when unset.
 */
export type GoneHooks = { running?: (pid: number) => boolean; sleep?: (ms: number) => Promise<void> };

/**
 * Waits until no process with `pid` is running, asking again and again, and settles as soon as it's gone. Fails with an
 * AssertionError naming `pid` as still running if it is still running once `deadlineMs` has passed (#993).
 */
export async function waitUntilGone(pid: number, deadlineMs = GONE_DEADLINE_MS, hooks: GoneHooks = {}): Promise<void> {
  const ask = hooks.running ?? running;
  const sleep = hooks.sleep ?? pause;
  const deadline = Date.now() + deadlineMs;
  while (ask(pid)) {
    if (Date.now() >= deadline) throw new AssertionError({ message: `the process ${pid} is still running ${deadlineMs} ms after the check began` });
    await sleep(Math.min(GONE_POLL_MS, Math.max(1, deadline - Date.now())));
  }
}
