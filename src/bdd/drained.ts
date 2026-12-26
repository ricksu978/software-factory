// How a run that starts cucumber-js reads the last of its output without waiting on what cucumber-js left running (#468,
// #721). A child's `close` event waits for every process that holds its output open, so a run that sweeps such
// processes starts its sweep from `exit`, once `drained` has settled.
import type { ChildProcess } from "node:child_process";

/** How long an exited cucumber-js's output gets to end. */
export const DRAIN_MS = 1_000;

/**
 * Settles once the output of `child`, which has exited, has been read to its end, or after DRAIN_MS: a process it
 * started that outlives it may hold its output open, and endRunProcesses ends that.
 */
export async function drained(child: ChildProcess): Promise<void> {
  const ends = [child.stdout!, child.stderr!].map((s) => new Promise<void>((resolve) => (s.closed ? resolve() : s.once("close", () => resolve()))));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(ends), new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))]);
  clearTimeout(timer);
  child.stdout!.destroy();
  child.stderr!.destroy();
}
