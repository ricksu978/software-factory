// What tells this process apart from every other process on the machine, its own earlier ones included (#649): its
// process id with its start time. A temp directory the suite's worker threads share is named with it, not with the
// process id alone. Process ids come round again, so a directory named for the id alone can be one an earlier process
// left behind, such as one killed while it held a nested-run slot (features/support/nested-runs.ts), and the process
// that gets that id again would take its leftovers for its own.

import { readFileSync } from "node:fs";

/**
 * `<pid>-<start>`, where start is the process's start time in clock ticks since boot from /proc, the same in every
 * thread of the process. Where there's no /proc, start is the second it started, from its uptime.
 */
export function processIdentity(pid = process.pid): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (start) return `${pid}-${start}`;
  } catch {
    // no /proc here
  }
  return `${pid}-${Math.floor((Date.now() - process.uptime() * 1000) / 1000)}`;
}
