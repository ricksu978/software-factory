// #1409: starting a program so that one signal stops it and everything it started, and sending that signal. On Linux the
// program is started `detached: GROUPS`, at the head of a process group of its own. Windows has no process groups to
// signal, and a program started detached there gets a console window of its own, so there it's started as any other is,
// and `taskkill` ends it with what it finds under it, which leaves out some of what Git Bash starts: see `taskkill` below.
import { spawnSync, type ChildProcess } from "node:child_process";

/** Whether a program can be started at the head of a process group of its own: on every platform but Windows. */
export const GROUPS = process.platform !== "win32";

/** What signalGroup works with, each the real one when unset, so a test on one platform can check the other. */
export type GroupHooks = { groups?: boolean; kill?: (pid: number, signal: NodeJS.Signals) => unknown; endTree?: (pid: number) => void };

/**
 * Ends a process on Windows, where only a forced end reaches a program with no window, with every process `taskkill`
 * finds under it by parent id. A Git Bash program that `sh` started in the background has lost its parent by then, so it
 * isn't found and runs on until it ends by itself.
 */
const taskkill = (pid: number): void => void spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });

/**
 * Sends `signal` to the process group `leader`, started `detached: GROUPS`, heads. On Windows any signal ends the
 * process and what `taskkill` finds under it, unless it's known to have exited, since its id may be another process's by
 * then. A bare pid can't show that, so a caller that gives one makes sure it's still the same process. A group that has
 * already gone is no error.
 */
export function signalGroup(leader: ChildProcess | number, signal: NodeJS.Signals, hooks: GroupHooks = {}): void {
  const pid = typeof leader === "number" ? leader : leader.pid;
  if (pid === undefined) return;
  if (hooks.groups ?? GROUPS) {
    try {
      if (hooks.kill) hooks.kill(-pid, signal);
      else process.kill(-pid, signal);
    } catch {
      // The group has already gone.
    }
  } else if (typeof leader === "number" || (leader.exitCode === null && leader.signalCode === null)) {
    (hooks.endTree ?? taskkill)(pid);
  }
}
