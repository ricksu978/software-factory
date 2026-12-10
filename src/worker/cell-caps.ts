// PBI 519: each cell runs under a memory cap and a process cap. The launcher starts every Docker cell with both
// (src/scheduler/launcher.ts). This module is the worker's watch over its cells: it reads what Docker reports about
// each cell and logs the item whose cell hit a cap, and which cap it hit. A cell that stops for any other reason,
// finishing on its own, an operator's stop override or the kill switch, is not logged as hitting a cap.
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type pg from "pg";
import { CELL_LABEL, type Run } from "../scheduler/launcher.ts";

/**
 * One event about a cell, in the shape `docker events --format '{{json .}}'` prints it. `Actor.ID` is the cell's
 * container ID, which is its run's execution name.
 *
 * Docker reports `oom` when a container's memory cgroup kills a process at its limit, `kill` with
 * `Attributes.signal` when a container is sent a signal, `die` with `Attributes.exitCode` when it exits, and `stop`
 * when `docker stop` stopped it. Docker reports nothing when a container's pids cgroup refuses a fork, so the watch's
 * source reports that as `pids-max`: the cell's process count reached its process cap, where its next fork is refused.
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

/** The item whose run's execution name is container `id`. Docker may print a short ID, so a prefix matches too. */
async function itemOf(pool: pg.Pool, id: string): Promise<{ id: string; externalId: string } | null> {
  const { rows } = await pool.query<{ id: string; external_id: string }>(
    `select i.id, i.external_id from run r join item i on i.id = r.item_id
      where r.execution_name = $1 or (length($1) >= 12 and starts_with(r.execution_name, $1))
      order by r.execution_name = $1 desc limit 1`,
    [id],
  );
  return rows[0] ? { id: rows[0].id, externalId: rows[0].external_id } : null;
}

/** The log line for a cell that hit `cap`, naming its item, or null for an event that says no cap was hit. */
export function capLine(event: CellEvent, item: { id: string; externalId: string } | null): string | null {
  if (event.Type !== "container") return null;
  const cell = `container ${event.Actor.ID.slice(0, 12)}`;
  const who = item ? `Item #${item.externalId} (${item.id})` : `A cell (${cell}) whose item the worker doesn't know`;
  const where = item ? ` (${cell})` : "";
  if (event.Action === "oom") {
    return `${who}: its cell${where} hit its memory cap, and the kernel killed a process in it. A cell that stops this way loses its claim when its lease runs out.`;
  }
  if (event.Action === "pids-max") {
    return `${who}: its cell${where} hit its process cap, so it can't start any more processes.`;
  }
  return null;
}

/** The worker's watch over its cells' caps. `pool` maps a cell's container ID to its item through its run. */
export function cellCapWatch(d: { pool: pg.Pool; log: Pick<Console, "log" | "warn" | "error"> }): CellCapWatch {
  return {
    async see(event) {
      if (capLine(event, null) === null) return;
      const line = capLine(event, await itemOf(d.pool, event.Actor.ID));
      if (line) d.log.warn(line);
    },
  };
}

const execFileAsync = promisify(execFile);
const defaultRun: Run = (file, args) => execFileAsync(file, args);

/** Reads `docker events` lines for the cells' OOM kills, until `signal` aborts or the command ends. */
async function* dockerOomLines(signal: AbortSignal): AsyncIterable<string> {
  const child = spawn("docker", [
    "events", "--filter", "type=container", "--filter", `label=${CELL_LABEL}`, "--filter", "event=oom", "--format", "{{json .}}",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const kill = () => child.kill();
  signal.addEventListener("abort", kill, { once: true });
  child.on("error", () => undefined);
  try {
    yield* createInterface({ input: child.stdout });
  } finally {
    signal.removeEventListener("abort", kill);
    child.kill();
  }
}

export type CellEventDeps = {
  /** The lines `docker events` prints for cells' OOM kills. */
  oomLines?: (signal: AbortSignal) => AsyncIterable<string>;
  run?: Run;
  /** How often each cell's process count is read. */
  pollMs?: number;
};

/**
 * The cells at their process cap, from `docker ps` and `docker stats`. `atCap` holds the cells already reported, so a
 * cell is reported once each time it reaches its cap, and again only after it has dropped below it.
 */
export async function cellsAtProcessCap(run: Run, atCap: Set<string>): Promise<string[]> {
  const ids = (await run("docker", ["ps", "-q", "--no-trunc", "--filter", `label=${CELL_LABEL}`])).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!ids.length) {
    atCap.clear();
    return [];
  }
  const limits = new Map((await run("docker", ["inspect", "--format", "{{.Id}} {{.HostConfig.PidsLimit}}", ...ids])).stdout
    .split("\n").map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 2).map(([id, n]) => [id, Number(n)] as const));
  const counts = (await run("docker", ["stats", "--no-stream", "--format", "{{.Container}} {{.PIDs}}", ...ids])).stdout
    .split("\n").map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 2).map(([id, n]) => [id, Number(n)] as const);
  const hit: string[] = [];
  const seen = new Set<string>();
  for (const [id, pids] of counts) {
    seen.add(id);
    const limit = limits.get(id);
    if (!limit || limit <= 0) continue;
    if (pids >= limit) {
      if (!atCap.has(id)) hit.push(id);
      atCap.add(id);
    } else atCap.delete(id);
  }
  for (const id of atCap) if (!seen.has(id)) atCap.delete(id);
  return hit;
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() {
    clearTimeout(t);
    signal.removeEventListener("abort", done);
    resolve();
  }
  signal.addEventListener("abort", done, { once: true });
});

/**
 * The real source of cell events: `docker events` for the cells' OOM kills, and each cell's process count read every
 * `pollMs`, reported as `pids-max` when it reaches the cell's process cap. A `docker events` that ends is started again.
 * A failed read is skipped and tried again on the next poll. It ends when `signal` aborts.
 */
export async function* dockerCellEvents(outer?: AbortSignal, d: CellEventDeps = {}): AsyncIterable<CellEvent> {
  // Its own signal, aborted with `outer` or when the caller stops reading, so both readers always end.
  const inner = new AbortController();
  const signal = inner.signal;
  const stop = () => inner.abort();
  if (outer?.aborted) stop();
  outer?.addEventListener("abort", stop, { once: true });
  const oomLines = d.oomLines ?? dockerOomLines;
  const run = d.run ?? defaultRun;
  const pollMs = d.pollMs ?? 5000;
  const queue: CellEvent[] = [];
  let wake: (() => void) | undefined;
  const push = (e: CellEvent) => {
    queue.push(e);
    wake?.();
  };
  const ooms = (async () => {
    while (!signal.aborted) {
      try {
        for await (const line of oomLines(signal)) {
          try {
            const e = JSON.parse(line) as CellEvent;
            if (e?.Type === "container" && e.Actor?.ID) push(e);
          } catch {
            // Not an event: skipped.
          }
        }
      } catch {
        // docker events failed: started again after a pause.
      }
      await pause(pollMs, signal);
    }
  })();
  const pids = (async () => {
    const atCap = new Set<string>();
    while (!signal.aborted) {
      try {
        for (const id of await cellsAtProcessCap(run, atCap)) push({ Type: "container", Action: "pids-max", Actor: { ID: id, Attributes: {} } });
      } catch {
        // Docker didn't answer: read again on the next poll.
      }
      await pause(pollMs, signal);
    }
  })();
  signal.addEventListener("abort", () => wake?.(), { once: true });
  try {
    while (!signal.aborted) {
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
    }
  } finally {
    outer?.removeEventListener("abort", stop);
    stop();
    await Promise.all([ooms, pids]);
  }
}
