// The worker (control plane redesign, §07, step 2 of §12). It sets up the egress proxy that cells reach the outside
// through, runs the scheduler's tick, and polls each board with the readiness judge. Today's control plane,
// src/main.ts, runs none of them, so each job runs in one process. It also works through the outbox (PBI 219): it
// mirrors every process's transitions and overrides onto the board, runs comment commands and announces decisions.
// `aspire run` starts it as the worker resource. A worker runs its jobs only while it holds the factory's worker lock, a session-level Postgres advisory lock
// on a connection of its own (PBI 157). One that can't take it stands by, and one whose lock connection closes exits.
// Each scheduler tick records the worker's heartbeat, the time it started, in worker_heartbeat (PBI 158). It builds the
// cell image from `main`'s fetched commit before the egress proxy, which runs from it, and then keeps it current with
// `main` on each poll, so a merged cell-side change reaches the next cell without a restart (PBI 210).
// PBI 960: first, so the live evidence check keeps every line printed from here on, as modules load included.
import "./process-output.ts";
import { liveEvidenceMemo, type RunningFactory } from "../scheduler/live-evidence.ts";
import { processFactory } from "./running-factory.ts";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadAppKey } from "../adapters/github/app-key.ts";
import pg from "pg";
import { githubRepoHost, type GitHubClient } from "../adapters/github/repo-host.ts";
import { GitHubRateLimits, jwtApp } from "../adapters/github/rate-limit.ts";
import { GitHubRequestCounts } from "../adapters/github/request-counts.ts";
import { GITHUB_ETAG_CACHE } from "../adapters/github/timed.ts";
import { pgHoldStore } from "../store/rate-holds.ts";
import type { BacklogAdapter, RepoHost } from "../adapters/types.ts";
import { haikuJudge, runAgent } from "../agent/run.ts";
import { currentCodingModel } from "../store/coding-model.ts";
import { currentEffort } from "../store/effort.ts";
import type { SplitDeps } from "../gate/split.ts";
import { blobReader, githubSources, missing, pacedApps, sop, type Source } from "../sources.ts";
import { viewerApi } from "../api/main.ts";
import { CACHE_FILLED_LABEL, CACHE_VOLUME_PREFIX, dockerCacheFill, dockerLauncher, ensureEgress, watchCell, type Launcher } from "../scheduler/launcher.ts";
import { repoHostCacheSource, setupCacheKeeper, type SetupCacheKeeper } from "./setup-cache.ts";
import { pgCacheStore } from "../store/setup-cache.ts";
import { repoName } from "../store/runs.ts";
import { tick, TICK_MS, type CiMemo, type FilesMemo, type RecheckHoursMemo, type TickDeps } from "../scheduler/scheduler.ts";
import { createPool, withTxOn } from "../store/db.ts";
import { recordHeartbeat } from "../store/heartbeat.ts";
import { clearRestartOnStart } from "../store/overrides.ts";
import { pollOnce, POLL_INTERVAL_MS, type PollDeps } from "../watcher/poller.ts";
import { realClock, type Clock } from "../clock.ts";
import { printStartLines } from "./start-lines.ts";
import { dockerBuilder, pollCellImage, startCellImage, type CellImageDeps } from "./cell-image.ts";
import { factoryRepoAt, factoryRepoName, mainDefaults } from "./main-defaults.ts";
import { OUTBOX_MS, workOutbox } from "./outbox.ts";
import { onRewriteAccepted, recheckAccepted } from "./rechecks.ts";
import { retroSources, runDueRetros, stageRecords, type RecordSources, type RetroDeps } from "../control/retro.ts";
import { agentCovering, fileDueRetros, mergedPullOf, sourceBoards, type RetroFilingDeps } from "../control/retro-filing.ts";
import { githubFlakyTracker, githubPullDiff, githubRetroTracker } from "../adapters/github/retro-tracker.ts";
import type { FlakyTracker } from "../control/flaky-filing.ts";
import { takeoverWatch } from "./takeover.ts";
import { cellCapWatch, dockerCellEvents, type CellEvent } from "./cell-caps.ts";

const execFileAsync = promisify(execFile);

type Egress = (cfg: { image: string; controlUrl: string; blob: string }) => Promise<void>;

export type WorkerDeps = {
  pool: pg.Pool;
  /** The boards it polls. An item's board is the source it came from. */
  sources: Source[];
  repoHost: RepoHost;
  /**
   * #826: the rate-limit tracker the App's requests feed, and the installation `repoHost` goes to. Each board's poll is
   * held back by its source's installation, and the scheduler's CI reads by `installation`. Unset, nothing holds them.
   * #1165: the scheduler claims nothing while `installation` or any source's owner's board token is held.
   */
  rateLimits?: GitHubRateLimits;
  installation?: string;
  launcher: Launcher;
  /** Sets up the egress proxy, once, before the first tick. */
  egress: Egress;
  /** CELL_IMAGE, which the proxy runs from. */
  image: string;
  /** CELL_CONTROL_URL: the cell API as a cell reaches it, passed to each cell and let through the proxy. */
  controlUrl: string;
  /** FACTORY_BLOB, whose port the proxy lets through. */
  blob: string;
  judge: PollDeps["judge"];
  split?: SplitDeps;
  /** FACTORY_KILL=1 at start. */
  killFlag: boolean;
  /** CELL_SECRET, which signs each cell's run token. */
  secret: string;
  sopVersion: string;
  tickMs?: number;
  /** How often it works through the outbox. OUTBOX_MS by default. */
  outboxMs?: number;
  /**
   * What each scheduler tick reads its time from, once, as the tick starts, in place of the clock's now(). That time is
   * the tick's `now`, and the worker's heartbeat records it (PBI 158). `clock.now` by default.
   */
  now?: () => Date;
  /**
   * The clock every timer of the worker runs on: each scheduler tick, the outbox loop, each board poll, the standby's
   * lock retry, the holder's lock check and the slow-work warnings of a tick or a poll. Each tick reads its time from
   * it too (PBI 396). realClock by default.
   */
  clock?: Clock;
  pollMs?: number;
  /** How often a standby tries for the worker lock again. LOCK_RETRY_MS by default. */
  lockRetryMs?: number;
  /** How often the holder checks its lock connection. LOCK_CHECK_MS by default (PBI 944). */
  lockCheckMs?: number;
  /** PBI 960: the factory as it runs now, which the tick's live evidence check reads. Absent, none is checked. */
  runningFactory?: RunningFactory;
  /** Where the worker's log lines go. The console by default. */
  log?: Pick<Console, "log" | "warn" | "error">;
  /**
   * Keeps the cell image current with `main` (PBI 210), and the default policies the poller reads are `main`'s at the
   * commit last fetched into its checkout (PBI 261). Without it, the worker leaves the image as it is and the poller
   * reads the defaults beside its code.
   */
  cellImage?: Omit<CellImageDeps, "pool" | "log">;
  /**
   * What Docker reports about the cells (PBI 519). With it, the worker logs each item whose cell hit its memory cap or
   * its process cap, and which cap. Without it, the worker watches no cell.
   */
  cellEvents?: (signal: AbortSignal) => AsyncIterable<CellEvent>;
  /**
   * The Retro agent and its model (PBI 451). With it, the worker sweeps the queued Retros on each tick, each read on its
   * clock. Without it, Retros stay queued.
   */
  retro?: Pick<RetroDeps, "agent" | "model"> & {
    /** #1052: where the Retro's records read stored transcripts and the branch's commits. Unset, they read neither. */
    sources?: RecordSources;
  };
  /**
   * Where and how a recorded Retro's improvements are filed as retro PBIs or comments (PBI 452). With it, each Retro
   * sweep is followed by a filing sweep. Without it, recorded Retros wait to be filed.
   */
  retroFiling?: Omit<RetroFilingDeps, "pool" | "now" | "defaults" | "boardFor">;
  /**
   * The issue host flaky-test issues are filed through: by the scheduler, for a main check that failed and passed on its
   * re-run (#1019), and by the poller, for a CI re-run it asked for on a PR in review or on a merge check that passed
   * (#1137). Unset, neither files any.
   */
  flakyTracker?: FlakyTracker;
  /**
   * PBI 1076: keeps each repo's package cache filled. With it, the worker polls it on each board poll's interval, and
   * each cell of a repo with a filled cache starts with it mounted read-only. Without it, no cell has a cache mount.
   */
  setupCache?: SetupCacheKeeper;
};

export type Worker = {
  /** How many times each job has run, failed runs included, keyed by its name in the log. */
  runs: Map<string, number>;
  /** Settles once the worker has stopped: it resolves after stop(), and rejects when the worker lost the worker lock. */
  done: Promise<void>;
  stop(): Promise<void>;
};

/** Runs `fn` once and logs a failure as "<what> failed:" instead of throwing. True when it succeeded. */
export async function attempt(what: string, fn: () => Promise<unknown>, log: Pick<Console, "error"> = console): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    log.error(`${what} failed:`, e);
    return false;
  }
}

/**
 * Runs `fn` now and then `ms` after each run ends, on `clock`, so two runs never overlap. A failure is logged and the
 * next run goes ahead. Each run is counted in `runs`. Returns the call that stops it, which waits for a run under way,
 * with `first`, the first run, which settles once that run ends, and `abandon`, which stops it without waiting for a run
 * under way (PBI 377), and `busy`, which says whether a run is under way. A run under way still counts once it ends.
 */
function every(clock: Clock, ms: number, what: string, fn: () => Promise<unknown>, runs: Map<string, number>, log: Pick<Console, "error">): Stop & { first: Promise<void>; abandon(): void; busy(): boolean } {
  let stopped = false;
  let running = false;
  let timer: unknown;
  let current = Promise.resolve();
  let abandoned!: () => void;
  const gone = new Promise<void>((resolve) => void (abandoned = resolve));
  // Returns the run, so a fake clock waits for it before it fires the next timer. Once abandoned, a run stuck on a
  // database that stopped answering no longer holds the clock, so the clock can still pass a failed worker's exit limit.
  const run = () => {
    current = (async () => {
      running = true;
      await attempt(what, fn, log);
      running = false;
      runs.set(what, (runs.get(what) ?? 0) + 1);
      if (!stopped) timer = clock.setTimeout(run, ms);
    })();
    return Promise.race([current, gone]);
  };
  // The first run starts at once, outside a timer, so a fake clock is told to wait for it as it waits for each run after
  // (PBI 944): a move ends only once it has ended, and a step's next check sees what it did.
  const first = run();
  clock.hold?.(first);
  return Object.assign(async () => {
    stopped = true;
    clock.clearTimeout(timer);
    await current;
  }, {
    first,
    abandon() {
      stopped = true;
      clock.clearTimeout(timer);
      abandoned();
    },
    busy: () => running,
  });
}

type Stop = () => Promise<void>;

/**
 * The key of the factory's worker lock, a session-level advisory lock. Migrations lock 7400 (src/store/db.ts), so the
 * worker takes the one beside it.
 */
export const WORKER_LOCK_KEY = 7401;
/** How often a standby tries for the worker lock again. A takeover therefore starts within this of the holder stopping. */
export const LOCK_RETRY_MS = 15_000;
/** How often the holder checks its lock connection with a query, so a connection that died silently is caught too. */
export const LOCK_CHECK_MS = 5_000;
/** How long a worker that failed waits for the job under way before it exits anyway (PBI 377). */
export const FAIL_WAIT_MS = 5_000;
/**
 * How long a worker process told to stop, by SIGTERM, SIGINT or its supervisor going away, waits for its worker to stop
 * before it exits anyway (PBI 377). Longer than FAIL_WAIT_MS, so a cell launch under way has time to return and be recorded.
 */
export const STOP_WAIT_MS = 15_000;

/**
 * How a worker heard that its lock connection closed (PBI 571): an error on the connection, a query on it that failed
 * included; the connection's end; or Postgres no longer listing its session as holding the worker lock (PBI 435).
 */
export type LockNews = "error" | "end" | "pg_locks";
/** Each way of hearing of a lost lock in words, as a run of `npm run bdd:repeat` reports it. */
export const HEARD_BY: Record<LockNews, string> = {
  error: "an error on its lock connection",
  end: "the end of its lock connection",
  pg_locks: "Postgres no longer listing its lock session as holding the worker lock",
};

/** The error a worker's `done` rejects with once its lock connection has closed, naming how it heard. */
export class LostLock extends Error {
  readonly heardBy: LockNews;
  constructor(message: string, heardBy: LockNews) {
    super(message);
    this.heardBy = heardBy;
  }
}

/**
 * The worker lock in pg_locks: a bigint advisory key has its high half in classid, its low half in objid and objsubid 1.
 * Advisory locks are per database but pg_locks lists the whole server's, so the row must be this database's.
 */
const LOCK_ROW = `locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
  and classid = 0 and objid = ${WORKER_LOCK_KEY} and objsubid = 1 and granted`;

/** The session that holds the worker lock, or null when none does. */
async function lockHolder(pool: pg.Pool): Promise<number | null> {
  return (await pool.query<{ pid: number }>(`select pid from pg_locks where ${LOCK_ROW}`)).rows[0]?.pid ?? null;
}

/** Whether an item is queued, which a takeover should launch a cell for. */
async function anyQueued(pool: pg.Pool): Promise<boolean> {
  return (await pool.query("select 1 from item where state = 'Queued' limit 1")).rowCount! > 0;
}

/**
 * Opens the worker's lock connection, a client of its own with its pool's settings, outside the pool, so the pool never
 * hands it out or drops it. `onClose` is called once if the connection errors or ends before close() is called, or if
 * holds() finds Postgres no longer lists its session as holding the lock, with why and the way it heard. The scheduler's claims run on it too (PBI
 * 582). Exported for its tests.
 */
export async function lockConnection(pool: pg.Pool, clock: Clock, onClose: (why: string, by: LockNews) => void) {
  const client = new pg.Client({ ...(pool.options as pg.ClientConfig), keepAlive: true, query_timeout: LOCK_CHECK_MS * 2 });
  let closing = false;
  let closed = false;
  const lost = (why: string, by: LockNews) => {
    if (closing || closed) return;
    closed = true;
    onClose(why, by);
  };
  client.on("error", (e) => lost(e.message, "error"));
  client.on("end", () => lost("the connection ended", "end"));
  await client.connect();
  // A claim's transaction and the check's query take turns on the connection, so the check's query never lands inside
  // a claim, where a failed statement would make it fail too.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const mine = turn.catch(() => {}).then(fn);
    turn = mine.catch(() => {});
    return mine;
  };
  return {
    /** Takes the worker lock if no other session holds it. True when this connection now holds it. */
    async tryLock(): Promise<boolean> {
      const r = await client.query<{ locked: boolean }>("select pg_try_advisory_lock($1) as locked", [WORKER_LOCK_KEY]);
      return r.rows[0].locked;
    },
    /**
     * Whether Postgres still lists this connection's session as holding the worker lock, asked through the pool. The
     * news of a closed lock connection can reach the worker late (PBI 435), after Postgres has freed the lock and a
     * standby may have taken it, so the holder asks before each tick. A session no longer listed counts as closed. A
     * pool that can't answer leaves the answer to the lock connection's own events and checks. That includes a pool that
     * hangs, on its query or on a checkout: the answer is given up after LOCK_CHECK_MS on the worker's clock, so a hung
     * pool neither holds up the lock check nor stops it from running again. The give-up runs on the worker's clock like
     * every other timer here, so a worker on a fake clock sets no timer on the real clock (PBI 396).
     */
    async holds(): Promise<boolean> {
      if (closing || closed) return false;
      const pid = (client as unknown as { processID?: number | null }).processID;
      if (!pid) return true;
      let timer: unknown;
      const gaveUp = new Promise<null>((resolve) => {
        timer = clock.setTimeout(() => resolve(null), LOCK_CHECK_MS);
      });
      let held: boolean | null;
      try {
        const asked = pool.query(`select 1 from pg_locks where ${LOCK_ROW} and pid = $1`, [pid])
          .then((r) => r.rowCount! > 0);
        asked.catch(() => {});
        held = await Promise.race([asked, gaveUp]);
      } catch {
        return true;
      } finally {
        clock.clearTimeout(timer);
      }
      if (held === null) return true;
      if (!held) lost("Postgres no longer lists its lock session as holding the worker lock", "pg_locks");
      return held;
    },
    /**
     * Checks the lock connection with a timed query first, so a dead connection is caught even while the pool hangs,
     * then asks whether Postgres still lists its session as holding the lock. The timed query waits its turn behind a
     * claim in progress, and a claim can spend a while on GitHub calls when it pins a run. So the wait is given up after
     * LOCK_CHECK_MS on the worker's clock: a claim still in progress counts as a live connection, the query is skipped
     * rather than queued, and the check goes on to ask Postgres through the pool. A slow GitHub can't hold up the lock
     * check that way (PBI 435). Once the query has its turn, its own query_timeout bounds it.
     */
    async check(): Promise<void> {
      if (closing || closed) return;
      let timer: unknown;
      let gaveUp = false;
      const asked = inTurn(async () => {
        if (gaveUp) return;
        clock.clearTimeout(timer);
        await client.query("select 1");
      });
      const busy = new Promise<void>((resolve) => {
        timer = clock.setTimeout(() => {
          gaveUp = true;
          resolve();
        }, LOCK_CHECK_MS);
      });
      try {
        await Promise.race([asked, busy]);
      } finally {
        clock.clearTimeout(timer);
      }
      await this.holds();
    },
    /**
     * Runs `fn` in a transaction on this connection, so in the session that holds the worker lock (PBI 582). When
     * Postgres ends that session, it ends the transaction with it: the claim's row locks go at once, and it can't
     * commit. A connection already closed runs nothing.
     */
    claim<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      return inTurn(() => {
        if (closing || closed) throw new Error("the worker's lock connection has closed, so it claims nothing");
        return withTxOn(client, fn);
      });
    },
    /**
     * Gives the lock back, then closes the connection. Postgres frees a closed session's locks only once its backend
     * exits, a moment after end() resolves, so the explicit unlock is what lets a standby take the lock at its next try.
     */
    async close(): Promise<void> {
      if (closing) return;
      closing = true;
      if (!closed) await client.query("select pg_advisory_unlock_all()").catch(() => {});
      await client.end().catch(() => {});
    },
  };
}

/**
 * Takes the worker lock, or stands by for it, and returns at once either way. Once it holds the lock, it sets up the egress
 * proxy, then starts the outbox loop, the tick and one poll loop per board. A standby does none of that: it tries for the lock
 * again every `lockRetryMs`. Either way it first clears a restart prepared before it started. A worker whose lock connection closes stops its jobs and its `done` rejects. startWorker
 * throws if the lock connection can't be opened, or if the proxy fails for a worker that took the lock at once.
 */
export async function startWorker(d: WorkerDeps): Promise<Worker> {
  const log = d.log ?? console;
  const clock = d.clock ?? realClock;
  const runs = new Map<string, number>();
  let settle!: { resolve: () => void; reject: (e: unknown) => void };
  const done = new Promise<void>((resolve, reject) => void (settle = { resolve, reject }));
  // runProcess and the caller read done. Marked handled here, so a worker nobody watches can't crash its process.
  done.catch(() => {});
  let state: "standby" | "holding" | "stopped" = "standby";
  let stopJobs: (Stop & { firstTick: Promise<void>; abandon(): void; busy(): boolean }) | undefined;
  let retry: unknown;
  let check: unknown;
  let pending = Promise.resolve();
  let lock: Awaited<ReturnType<typeof lockConnection>> | undefined;
  let stopSharing: (() => void) | undefined;

  // A prepared restart holds back the tick, which runs here, so a worker restarted on its own clears it too (PBI 140).
  // A standby clears it as well: the restart was meant to end once the worker process came back.
  await clearRestartOnStart(d.pool);
  // A takeover under way finishes first, so the timers it sets are cleared after it.
  const halt = async () => {
    // First, so a worker that stopped, lost its lock or failed to start reads the shared holds no more (#1184).
    stopSharing?.();
    clock.clearTimeout(retry);
    await pending;
    clock.clearTimeout(retry);
    clock.clearTimeout(check);
    watch.stop();
    await stopJobs?.();
    stopJobs = undefined;
    await lock?.close();
  };
  /** The cell launches under way. A failed worker waits for each before its exit limit starts. */
  const launching = new Set<Promise<unknown>>();
  // PBI 377: a worker that failed, as one that lost its lock does, exits once its lock connection has closed and the job
  // under way has ended, or FAIL_WAIT_MS after, whichever comes first. A cell launch under way isn't cut short: the limit
  // starts only once each launch has returned, so the tick that launched a cell has FAIL_WAIT_MS to record it, and the
  // kill switch can find it. A worker that failed starts no cell after, so none can begin unseen. The limit keeps a job stuck on a database that stopped
  // answering from holding the exit back until the database answers again, as the worker resource starts no new worker
  // until then. Such a job claims nothing once the lock connection has closed, and isn't run again. The limit runs on
  // the worker's clock, as every other timer of the worker does. Abandoning the jobs lets a fake clock move on past a
  // run stuck on the database, as every() says, so the limit still passes as the clock moves on. A fake clock that
  // stands still never passes it, though, so when a run is under way the limit also runs on the real clock. A worker
  // that fails with no run under way has nothing to wait for and sets no timer on the real clock, as PBI 396 has a
  // worker on a fake clock do.
  let failed = false;
  const fail = (e: Error) => {
    if (state === "stopped") return;
    state = "stopped";
    failed = true;
    log.error(e.message);
    clock.clearTimeout(retry);
    clock.clearTimeout(check);
    stopJobs?.abandon();
    const closed = (lock?.close() ?? Promise.resolve()).catch(() => {});
    const busy = stopJobs?.busy() ?? false;
    const halted = halt().catch(() => {});
    let limit: unknown;
    let real: NodeJS.Timeout | undefined;
    let exited = false;
    const capped = Promise.allSettled([...launching]).then(() => new Promise<void>((resolve) => {
      if (exited) return resolve();
      limit = clock.setTimeout(resolve, FAIL_WAIT_MS);
      if (busy && clock !== realClock) {
        real = setTimeout(resolve, FAIL_WAIT_MS);
        real.unref();
      }
    }));
    void closed.then(() => Promise.race([halted, capped])).then(() => {
      exited = true;
      clock.clearTimeout(limit);
      clearTimeout(real);
      settle.reject(e);
    });
  };
  const lost = (why: string, by: LockNews) => fail(state === "holding"
    ? new LostLock(`the worker lost the worker lock: its lock connection closed (${why}), so it stops ticking and exits`, by)
    : new LostLock(`the worker's lock connection closed while it stood by (${why}), so it exits`, by));
  lock = await lockConnection(d.pool, clock, lost);
  const held = lock;
  // PBI 435: each step of a takeover is logged with the time on the worker's clock.
  const watch = takeoverWatch({ clock, log, queued: () => anyQueued(d.pool) });
  /** Tells the watch which session holds the lock the standby couldn't take. A pool that can't answer tells it nothing. */
  const seeHolder = async () => {
    const pid = await lockHolder(d.pool).catch(() => undefined);
    if (pid !== undefined && state === "standby") watch.held(pid);
  };
  const launcher: Launcher = {
    async start(env, opts) {
      // A tick that claimed just as the worker failed starts no cell its exit could cut short (PBI 377). The tick's
      // failed start hands the item back, as any failed start does.
      if (failed) throw new Error("the worker has failed, as one that lost its lock does, so it starts no cell");
      const launch = opts ? d.launcher.start(env, opts) : d.launcher.start(env);
      launching.add(launch);
      void launch.then(() => launching.delete(launch), () => launching.delete(launch));
      const name = await launch;
      watch.launched(env.ITEM_ID);
      return name;
    },
    stop: (executionName) => d.launcher.stop(executionName),
    // PBI 719: the sweep reads how a dead cell exited, and then removes it, through the launcher the worker was given.
    ...(d.launcher.exited ? { exited: (executionName: string) => d.launcher.exited!(executionName) } : {}),
    ...(d.launcher.tidy ? { tidy: (keep: string[]) => d.launcher.tidy!(keep) } : {}),
    // PBI 739: the stall check asks the launcher whether a cell exited, so the wrapper passes that through.
    ...(d.launcher.hasExited ? { hasExited: (executionName: string) => d.launcher.hasExited!(executionName) } : {}),
    // PBI 719: and whether its watch may still read how an exited cell ended, so the stall check waits for that exit.
    ...(d.launcher.watching ? { watching: (executionName: string) => d.launcher.watching!(executionName) } : {}),
  };
  const fenced: WorkerDeps = { ...d, launcher };
  // Before each tick the holder asks Postgres whether its session still holds the lock, so a holder that hears of its
  // lost lock late claims no item a standby may already be taking over (PBI 435).
  const holding = () => held.holds();
  // Each claim runs on the lock connection, so a claim the lock check let through still can't outlast the lock (PBI 582).
  const claimTx = <T>(fn: (c: pg.PoolClient) => Promise<T>) => held.claim(fn);

  /** Sets up the egress proxy, then starts the jobs. Called once the worker holds the lock. */
  const work = async () => {
    // A failed build is logged and leaves the image there was, so the worker still starts on it. A later poll tries again.
    if (d.cellImage) await attempt("building the cell image from main", () => startCellImage({ ...d.cellImage!, pool: d.pool, log }), log);
    // Cells reach nothing but GitHub, npm, the cell API and the blobs, through the egress proxy (Task 13).
    try {
      await d.egress({ image: d.image, controlUrl: d.controlUrl, blob: d.blob });
    } catch (e) {
      throw new Error(`the egress proxy couldn't be set up, so the worker starts no cell: ${e instanceof Error ? e.message : e}`, { cause: e });
    }
    if (state !== "holding") return;
    stopJobs = jobs(fenced, clock, runs, log, holding, claimTx);
    checkLater();
  };
  // Each check is set once the one before it has answered, so a fake clock waits for its query.
  const checkLater = () => {
    check = clock.setTimeout(() => held.check().then(() => {
      if (state === "holding") checkLater();
    }, (e: Error) => lost(e.message, "error")), d.lockCheckMs ?? LOCK_CHECK_MS);
  };
  const tryAgain = () => {
    retry = clock.setTimeout(() => {
      return pending = (async () => {
        if (state !== "standby") return;
        let got: boolean;
        try {
          got = await held.tryLock();
        } catch (e) {
          return lost(e instanceof Error ? e.message : String(e), "error");
        }
        if (state !== "standby") return;
        if (!got) {
          await seeHolder();
          return tryAgain();
        }
        state = "holding";
        watch.retriedFree();
        watch.took();
        await work().catch((e: Error) => fail(e));
        // The takeover's first tick runs as part of this timer's work, so a fake clock waits for it before it moves on,
        // as it does for each tick after, and the next tick comes one interval after it on the worker's clock (PBI 581).
        await stopJobs?.firstTick;
      })();
    }, d.lockRetryMs ?? LOCK_RETRY_MS);
  };

  // The poll and the tick refresh before they read; this keeps the worker's other GitHub calls current between them.
  stopSharing = d.rateLimits?.share();
  try {
    if (await held.tryLock()) {
      state = "holding";
      watch.took();
      await work();
    } else {
      log.log(`Another worker holds the worker lock, so this worker is standing by. It tries again every ${(d.lockRetryMs ?? LOCK_RETRY_MS) / 1000} seconds.`);
      await seeHolder();
      tryAgain();
    }
  } catch (e) {
    state = "stopped";
    await halt();
    throw e;
  }
  return {
    runs,
    done,
    async stop() {
      if (state === "stopped") return void (await done.catch(() => {}));
      state = "stopped";
      await halt();
      settle.resolve();
    },
  };
}

/**
 * Starts the outbox loop, the tick and one poll loop per board. Returns the call that stops them all, with `firstTick`,
 * which settles once the first scheduler tick ends.
 */
function jobs(
  d: WorkerDeps, clock: Clock, runs: Map<string, number>, log: Pick<Console, "log" | "warn" | "error">, holding: () => Promise<boolean>,
  claimTx: NonNullable<TickDeps["claimTx"]>,
): Stop & { firstTick: Promise<void>; abandon(): void; busy(): boolean } {
  const backlogFor = (id: string) => d.sources.find((s) => s.id === id)?.adapter ?? missing<BacklogAdapter>(`no backlog source ${id}`);
  let ticked = false;
  const ciMemo: CiMemo = new Map();
  const filesMemo: FilesMemo = new Map();
  const recheckHours: RecheckHoursMemo = new Map();
  const liveEvidence = liveEvidenceMemo();
  const slow = { clock };
  // The default policies come from the commit of `main` the cell image loop last fetched into the checkout, so a merged
  // change to one re-checks NotReady items on the next poll with no restart (PBI 261), and a retro PBI is written
  // against the current default Definition of Ready (PBI 452).
  const defaults = d.cellImage && mainDefaults(d.cellImage);
  // One scheduling pass at a time: the periodic tick's, or one an /approve starts from the outbox (PBI 525).
  let passing: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => Promise<void>): Promise<void> => {
    const p = passing.then(fn);
    passing = p.catch(() => {});
    return p;
  };
  // #1165: a new cell spends the board token of the owner of each user's board as well as the installation's budget, so
  // a hold on any source's board token stops the tick claiming, as a hold on the installation does.
  const boardTokens = [...new Set(d.sources.flatMap((s) => (s.board ? [s.board] : [])))];
  const schedulerPass = async () => {
    if (!(await holding())) return;
    const now = d.now ? d.now() : clock.now();
    try {
      await tick({
        pool: d.pool, launcher: d.launcher, now, killFlag: d.killFlag, repoHost: d.repoHost, backlogFor,
        secret: d.secret, controlUrl: d.controlUrl, sopVersion: d.sopVersion, ciMemo, filesMemo, recheckHours, liveEvidence,
        slow, claimTx, ...(d.runningFactory ? { factory: d.runningFactory } : {}),
        ...(d.flakyTracker ? { flakyTracker: d.flakyTracker } : {}),
        ...(d.setupCache ? { cacheVolumeFor: (repo: string) => d.setupCache!.volumeFor(repo) } : {}),
        ...(d.rateLimits && d.installation ? { rateLimits: { limits: d.rateLimits, installation: d.installation, boards: boardTokens } } : {}),
      });
    } finally {
      // Every tick records the heartbeat, one with nothing to do, one under the kill switch and one that failed too,
      // because each shows the worker is alive (PBI 158). A heartbeat that can't be written is logged, not thrown, so
      // the tick's own outcome is what the log reports for it.
      try {
        await recordHeartbeat(d.pool, now);
      } catch (e) {
        log.error("The worker heartbeat couldn't be written:", e);
      }
    }
  };
  const schedulerTick = every(clock, d.tickMs ?? TICK_MS, "scheduler tick", () => serial(async () => {
    await schedulerPass();
    if (!ticked) log.log("The worker ran its first scheduler tick.");
    ticked = true;
  }), runs, log);
  const loops: Stop[] = [schedulerTick];
  /** The jobs run by every(), which abandon() stops without waiting for a run under way. */
  const timed: { abandon(): void; busy(): boolean }[] = [schedulerTick];
  let abandoned = false;
  // #775: every other timed loop starts once the first scheduler tick has ended, passed or failed, so that tick never
  // races the worker's own poll or outbox for a queued item's row lock and leaves the item to the next tick. A loop
  // stopped or abandoned before then never starts.
  const timedLoop = (...a: Parameters<typeof every>): Stop => {
    let loop: ReturnType<typeof every> | undefined;
    let cancelled = false;
    void schedulerTick.first.then(() => {
      if (!cancelled && !abandoned) loop = every(...a);
    });
    timed.push({
      abandon() {
        cancelled = true;
        loop?.abandon();
      },
      busy: () => loop?.busy() ?? false,
    });
    return async () => {
      cancelled = true;
      if (loop) await loop();
    };
  };
  // PBI 451: the Retros queued as items closed run here, apart from the tick, so a slow Retro call never holds it up.
  if (d.retro) {
    const retro = d.retro;
    const now = () => (d.now ? d.now() : clock.now());
    const filing = d.retroFiling;
    loops.push(timedLoop(clock, d.tickMs ?? TICK_MS, "running due Retros", async () => {
      await runDueRetros({ pool: d.pool, agent: retro.agent, model: retro.model, now, records: (itemId) => stageRecords(d.pool, itemId, retro.sources) });
      // PBI 452: each recorded Retro's improvements become retro PBIs, or comments on open ones that cover them.
      // Each goes on the board that maps the repo it's filed in, so the factory picks it up there.
      if (filing) await fileDueRetros({ ...filing, pool: d.pool, now, boardFor: sourceBoards(d.pool, d.sources), ...(defaults ? { defaults } : {}) });
    }, runs, log));
  }
  // The outbox starts the pass an /approve asks for and goes on, so a tick under way never holds up its rows. Stop
  // waits, after every loop has stopped, for a pass under way (PBI 525).
  loops.push(timedLoop(clock, d.outboxMs ?? OUTBOX_MS, "working through the outbox", () => workOutbox({
    pool: d.pool, backlogFor, repoHost: d.repoHost,
    schedulePass: async () => void serial(schedulerPass).catch((e) => log.error("The scheduling pass an /approve started failed:", e)),
  }), runs, log));
  // Each rule an item says it changes is held to the factory's spec and policy files on that same fetched main (PBI 395).
  const factoryRepo = d.cellImage && factoryRepoAt(d.cellImage);
  // Each board files its splits as child issues on itself (PBI 144). One board's polls run one at a time, so a recheck
  // for an accepted rewrite (PBI 439) never runs beside the regular poll.
  const polls = new Map<string, () => Promise<unknown>>();
  for (const s of d.sources) {
    const split = d.split && { ...d.split, file: s.file };
    let last: Promise<unknown> = Promise.resolve();
    const poll = () => (last = last.catch(() => undefined).then(() => pollOnce({
      pool: d.pool, adapter: s.adapter, repoHost: d.repoHost, judge: d.judge, sourceId: s.id, split, slow, ...(defaults ? { defaults } : {}),
      ...(d.flakyTracker ? { flakyTracker: d.flakyTracker } : {}),
      ...(factoryRepo ? { factoryRepo } : {}),
      ...(d.rateLimits && s.installation ? { rateLimits: { limits: d.rateLimits, installation: s.installation, ...(s.board ? { board: s.board } : {}) } } : {}),
    })));
    polls.set(s.id, poll);
    loops.push(timedLoop(clock, d.pollMs ?? POLL_INTERVAL_MS, `polling source ${s.id}`, poll, runs, log));
  }
  // PBI 439: a rewrite the owner accepted on the dashboard is checked again at once: its rewrite_accepted event wakes
  // the worker. The tick runs the same recheck too, for an acceptance whose notification was missed. Rechecks run one
  // at a time, and each is counted in runs as "rechecking accepted rewrites".
  const RECHECK = "rechecking accepted rewrites";
  let rechecking: Promise<unknown> = Promise.resolve();
  const recheck = () => (rechecking = rechecking.catch(() => undefined).then(() => recheckAccepted(d.pool, polls, log)));
  loops.push(timedLoop(clock, d.tickMs ?? TICK_MS, RECHECK, recheck, runs, log));
  const listening = onRewriteAccepted(d.pool, () => {
    if (abandoned) return;
    // #775: as the timed loops, a recheck waits for the first scheduler tick to end.
    void schedulerTick.first.then(async () => {
      if (abandoned) return;
      await attempt(RECHECK, recheck, log);
      runs.set(RECHECK, (runs.get(RECHECK) ?? 0) + 1);
    });
  }, log).catch((e: Error) => {
    log.error("The worker couldn't listen for accepted rewrites, so they're rechecked on its tick:", e.message);
    return async () => {};
  });
  loops.push(async () => {
    await (await listening)();
    await rechecking.catch(() => undefined);
  });
  if (d.cellEvents) {
    const watch = cellCapWatch({ pool: d.pool, log });
    const abort = new AbortController();
    const events = d.cellEvents(abort.signal);
    const watching = (async () => {
      for await (const e of events) await attempt("watching the cells' caps", () => watch.see(e), log);
    })().catch((e: Error) => log.error("The worker stopped watching the cells' caps:", e.message));
    loops.push(async () => {
      abort.abort();
      await watching;
    });
  }
  // PBI 1076: each poll starts the package cache fills the repos need and returns without waiting for them.
  if (d.setupCache) {
    const keeper = d.setupCache;
    loops.push(timedLoop(clock, d.pollMs ?? POLL_INTERVAL_MS, "polling main for package caches", () => keeper.poll(), runs, log));
  }
  if (d.cellImage) {
    const cellImage = { ...d.cellImage, pool: d.pool, log };
    loops.push(timedLoop(clock, d.pollMs ?? POLL_INTERVAL_MS, "polling main for the cell image", () => pollCellImage(cellImage), runs, log));
  }
  return Object.assign(async () => {
    await Promise.all(loops.map((stop) => stop()));
    // The outbox's last run may have started a pass after the scheduler tick stopped.
    await passing;
  }, {
    firstTick: schedulerTick.first,
    /** Stops each job from running again, without waiting for a run under way (PBI 377). */
    abandon() {
      abandoned = true;
      for (const loop of timed) loop.abandon();
    },
    /** Whether a run of a job run by every() is under way. */
    busy: () => timed.some((loop) => loop.busy()),
  });
}

/** Reads the worker's settings from `env` and starts it with the real board, repo host, launcher and judge. */
export async function main(env: NodeJS.ProcessEnv, egress: Egress = ensureEgress): Promise<Worker> {
  // #1083: live evidence for rare events, one line per file in src/worker/start-lines/, each printed once as the worker starts.
  await printStartLines();
  loadAppKey(env);
  if (env.FACTORY_ENV !== "local") throw new Error("Azure mode isn't wired yet: the worker launches cells with Docker only. Run it under `aspire run`.");
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  // The readiness judge's Agent SDK reads CLAUDE_CODE_OAUTH_TOKEN from the environment, so it's checked here too.
  const [dbUri, blob, secret, appId, appKey, , image, controlUrl] =
    ["FACTORY_DB_URI", "FACTORY_BLOB", "CELL_SECRET", "GITHUB_APP_ID", "GITHUB_APP_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CELL_IMAGE", "CELL_CONTROL_URL"].map(need);

  const pool = createPool(dbUri);
  // #826: each installation's requests go through its own App, paced by one tracker of every installation's rate limit.
  // The holds GitHub announces are shared with the API and the cell API through the database.
  // #1318: the requests the tracker's clients send are counted by route, and logged each hour, at a stop and at the limit.
  const counts = new GitHubRequestCounts({ process: "worker", etag: GITHUB_ETAG_CACHE });
  const rateLimits = new GitHubRateLimits({ store: pgHoldStore(pool), counts });
  const appFor = pacedApps(rateLimits, appId, appKey);
  const { sources, installationId } = await githubSources(pool, jwtApp(appId, appKey), env.GITHUB_PROJECT_TOKEN || null, appFor, rateLimits);
  if (!sources.length) console.warn("No backlog source is configured yet, so the factory takes no item. Add config/sources.yml and restart aspire run.");
  const app = installationId === null ? jwtApp(appId, appKey) : appFor(installationId);
  const repoHost = installationId === null ? missing<RepoHost>("no repo is configured") : githubRepoHost(app, installationId);
  const effort = () => currentEffort(pool);
  const checkout = join(import.meta.dirname, "..", "..");
  const factoryRepo = env.FACTORY_REPO || await factoryRepoName({ checkout });
  if (!factoryRepo) console.warn("The factory's own repo isn't known, so Retros aren't filed as retro PBIs. Set FACTORY_REPO to owner/name.");
  const retroFiling: WorkerDeps["retroFiling"] = factoryRepo && installationId !== null
    ? {
      // Each retro PBI carries the opt-in label of the board that maps the repo it's filed in; this is the poller's
      // default, for a repo no board maps.
      factoryRepo, optInLabel: "factory", model: sop.models.coding, writer: (a) => runAgent(a),
      tracker: githubRetroTracker(() => app.getInstallationOctokit(installationId) as unknown as Promise<GitHubClient>),
      covering: agentCovering(runAgent, sop.models.coding, pool),
      // PBI 917: a code problem's retro PBI quotes the part of the item's merged PR diff it is about.
      mergedDiff: async (itemId) => {
        const pr = await mergedPullOf(pool, itemId);
        return pr ? githubPullDiff(() => app.getInstallationOctokit(installationId) as unknown as Promise<GitHubClient>)(pr.repo, pr.number) : null;
      },
    }
    : undefined;
  // PBI 1076: each repo's package cache is filled in a container of its own from the cell image, cloning with a token
  // that can only read the repo, and a volume a refill replaced is removed once no running cell mounts it. The filled
  // caches are recorded in the database, so a restart keeps them.
  const setupCache = installationId === null ? undefined : setupCacheKeeper({
    ...repoHostCacheSource({ repoNames: async () => (await pool.query<{ url: string }>("select url from repo")).rows.map((r) => repoName(r.url)), repoHost }),
    store: pgCacheStore(pool),
    fill: dockerCacheFill({ image, ...(repoHost.readToken ? { token: async (repo: string) => (await repoHost.readToken!(repo)).token } : {}) }),
    remove: async (volume) => void (await execFileAsync("docker", ["volume", "rm", volume])),
    listVolumes: async () => (await execFileAsync("docker", ["volume", "ls", "-q", "--filter", `name=${CACHE_VOLUME_PREFIX}`])).stdout.split("\n").map((l) => l.trim()).filter(Boolean),
    filledVolumes: async () => (await execFileAsync("docker", ["volume", "ls", "-q", "--filter", `label=${CACHE_FILLED_LABEL}`])).stdout.split("\n").map((l) => l.trim()).filter(Boolean),
    log: (line) => console.log(line),
  });
  // The hourly timer starts with the worker and stops with it, as one that stopped, lost its lock or failed to start;
  // a request before then is still counted, since a count ends the hour under way itself.
  const stopCounting = counts.start();
  const started = startWorker({
    pool, sources, repoHost, rateLimits, ...(installationId === null ? {} : { installation: String(installationId) }),
    // A main check that passes on its re-run (#1019), and a re-run the poller asked for that passes (#1137), file their
    // tests as flaky through the same paced installation.
    ...(installationId === null ? {} : { flakyTracker: githubFlakyTracker(() => app.getInstallationOctokit(installationId) as unknown as Promise<GitHubClient>) }),
    launcher: dockerLauncher({ image, watch: (id) => watchCell(id) }), egress, image, controlUrl, blob,
    // Each judge and split call reads the effort setting as it runs, so a change reaches the next one (PBI 319).
    judge: haikuJudge(sop, runAgent, effort),
    // One split cache for every poll, so a re-gate of item text already split doesn't ask the coding model again.
    // #1404: each split and rewrite reads the coding model setting as it runs too, the SOP's while none is set.
    split: { sop, agent: runAgent, seen: new Map(), effort, codingModel: () => currentCodingModel(pool) },
    // Each Retro runs on the coding model, at the effort set when its call runs (PBI 451): the coding model setting as it
    // is then, or the SOP's while none is set (#1404).
    // #1052: its records read each attempt's stored transcript and the commits the item's branch gained between attempts.
    retro: {
      agent: runAgent, model: sop.models.coding,
      sources: retroSources({ pool, readBlob: blobReader(blob), ...(repoHost.branchCommits ? { branchCommits: repoHost.branchCommits.bind(repoHost) } : {}) }),
    },
    // PBI 452: each Retro's improvements are filed in the factory's repo or the item's, written on the coding model.
    ...(retroFiling ? { retroFiling } : {}),
    killFlag: env.FACTORY_KILL === "1", secret, sopVersion: sop.version,
    ...(setupCache ? { setupCache } : {}),
    // PBI 519: the worker logs each item whose cell hit its memory cap or its process cap.
    cellEvents: (signal) => dockerCellEvents(signal),
    // The worker runs from the operator's checkout, which `main` is fetched into. Its working tree is never touched.
    cellImage: { checkout, builder: dockerBuilder(), tag: image },
    // PBI 960: the live evidence check reads this process's output, its checkout's HEAD, and the API's answers from the
    // API's own app built in this process, as a viewer. Only the factory's own repo's items are held for it.
    runningFactory: processFactory({ checkout, repo: factoryRepo || null, api: viewerApi({ pool, repoHost, readBlob: blobReader(blob), env: { ...env }, sop }) }),
  });
  let worker: Worker;
  try {
    worker = await started;
  } catch (e) {
    stopCounting();
    throw e;
  }
  worker.done.then(stopCounting, stopCounting);
  return { ...worker, async stop() { stopCounting(); await worker.stop(); } };
}

/**
 * Runs the worker as this process: a worker that fails to start, or that stops with an error, as one that lost the worker
 * lock does, exits it with code 1, and the platform restarts it: under `aspire run`, src/worker/restart.ts (PBI 377).
 * SIGTERM, SIGINT, or the supervisor that started it going away, stops the worker, giving the lock back, and exits it
 * with code 0, so it isn't started again.
 */
export function runProcess(start: () => Promise<Worker>, stopWaitMs = STOP_WAIT_MS): void {
  const started = start();
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    // A worker stuck on a database that stopped answering, in its start or its stop, would never exit on the signal, and
    // its supervisor would wait on it for ever. So it exits stopWaitMs after the signal anyway: its lock connection
    // closes with the process, which gives the lock back.
    setTimeout(() => process.exit(0), stopWaitMs);
    void started.then((w) => w.stop()).then(() => process.exit(0), () => process.exit(0));
  };
  process.once("SIGTERM", end);
  process.once("SIGINT", end);
  if (process.send) process.once("disconnect", end);
  started.then((w) => w.done).then(() => {
    if (ending) process.exit(0);
  }, (e) => {
    if (ending) return process.exit(0);
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

if (import.meta.main) runProcess(() => main(process.env));
