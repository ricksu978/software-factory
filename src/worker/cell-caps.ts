// PBI 519: each cell runs under a memory cap and a process cap. The launcher starts every Docker cell with both
// (src/scheduler/launcher.ts). This module is the worker's watch over its cells: it reads what Docker reports about
// each cell and logs the item whose cell hit a cap, and which cap it hit. A cell that stops for any other reason,
// finishing on its own, an operator's stop override or the kill switch, is not logged as hitting a cap.
import type pg from "pg";

/**
 * One event about a cell, in the shape `docker events --format '{{json .}}'` prints it. `Actor.ID` is the cell's
 * container ID, which is its run's execution name.
 *
 * Docker reports `oom` when a container's memory cgroup kills a process at its limit, `kill` with
 * `Attributes.signal` when a container is sent a signal, `die` with `Attributes.exitCode` when it exits, and `stop`
 * when `docker stop` stopped it. Docker reports nothing when a container's pids cgroup refuses a fork, so the watch's
 * source reports that as `pids-max`: the cell's pids cgroup counted a refused fork (its `pids.events` `max` went up).
 */
export type CellEvent = {
  Type: "container";
  Action: "oom" | "kill" | "die" | "stop" | "pids-max" | (string & {});
  Actor: { ID: string; Attributes: Record<string, string> };
};

export type CellCapWatch = {
  /** Takes one event about a cell, and logs it when it says the cell hit its memory cap or its process cap. */
  see(event: CellEvent): Promise<void>;
};

/** The worker's watch over its cells' caps. `pool` maps a cell's container ID to its item through its run. */
export function cellCapWatch(_d: { pool: pg.Pool; log: Pick<Console, "log" | "warn" | "error"> }): CellCapWatch {
  return {
    async see() {},
  };
}

/** The real source of cell events: `docker events` for the cells' containers, and each cell's refused forks. */
export async function* dockerCellEvents(_signal?: AbortSignal): AsyncIterable<CellEvent> {}
