import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { format } from "node:util";
import pg from "pg";
import { fakeBacklog, fakeRepoHost } from "../adapters/fake.ts";
import { createPool, withTx } from "../store/db.ts";
import { acceptRewrite, keepRewrite, proposedRewrites } from "../store/rewrites.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { fakeClock, realClock } from "../clock.ts";
import { FAIL_WAIT_MS, HEARD_BY, LOCK_CHECK_MS, LOCK_RETRY_MS, lockConnection, startWorker, type LockNews, type Worker, type WorkerDeps } from "./main.ts";

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    await sleep(20);
  }
}

describe("the worker lock", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  const pools: ReturnType<typeof createPool>[] = [];
  const workers: Worker[] = [];
  const start = async (d: WorkerDeps) => {
    const w = await startWorker(d);
    workers.push(w);
    return w;
  };
  before(async () => {
    db = await startTestDb();
  });
  // A test that fails part way leaves no worker holding the lock for the next one.
  afterEach(async () => {
    for (const w of workers.splice(0)) await w.stop();
  });
  after(async () => {
    for (const p of pools) await p.end();
    await db?.stop();
  });

  /** A worker on a pool of its own, named `app` in pg_stat_activity, with no board and a launcher that starts nothing. */
  function deps(app: string, egress: string[] = []): { d: WorkerDeps; lines: string[] } {
    const pool = createPool(`${db.url}${db.url.includes("?") ? "&" : "?"}application_name=${app}`);
    pools.push(pool);
    const lines: string[] = [];
    const line = (...args: unknown[]) => void lines.push(format(...args));
    return {
      lines,
      d: {
        pool, sources: [], repoHost: fakeRepoHost(), launcher: { start: async () => "cell", stop: async () => {} },
        egress: async () => void egress.push(app), image: "i", controlUrl: "http://c", blob: "b",
        judge: async () => "", killFlag: false, secret: "s", sopVersion: "default@1",
        tickMs: 20, pollMs: 20, lockRetryMs: 50, log: { log: line, warn: line, error: line },
      },
    };
  }
  const ticks = (w: Worker) => w.runs.get("scheduler tick") ?? 0;
  const lockPids = async (app: string) => (await db.pool.query<{ pid: number }>(
    `select l.pid from pg_locks l join pg_stat_activity a on a.pid = l.pid
     where l.locktype = 'advisory' and l.granted and a.application_name = $1`, [app])).rows.map((r) => r.pid);

  test("a second worker stands by, touching nothing, until the first stops, and then takes over", async () => {
    const egress: string[] = [];
    const one = deps("one", egress);
    const two = deps("two", egress);
    const first = await start(one.d);
    await until("the first worker ticks", () => ticks(first) > 0);
    const second = await start(two.d);
    await sleep(300);
    assert.equal(ticks(second), 0);
    assert.deepEqual(egress, ["one"]);
    assert.ok(two.lines.some((l) => /another worker holds the worker lock/i.test(l) && /standing by/i.test(l)), two.lines.join("\n"));
    assert.equal((await lockPids("one")).length, 1);

    await first.stop();
    await first.done;
    await until("the second worker ticks", () => ticks(second) > 0);
    assert.deepEqual(egress, ["one", "two"]);
    assert.ok(two.lines.some((l) => /took the worker lock/.test(l)));
    assert.equal((await lockPids("two")).length, 1);
    await second.stop();
    await second.done;
    assert.equal((await lockPids("two")).length, 0);
  });

  test("a worker whose lock connection Postgres ends stops ticking and its done rejects", async () => {
    const one = deps("lost");
    const w = await start(one.d);
    await until("the worker ticks", () => ticks(w) > 0);
    await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("lost")]);
    // A tick's own pg_locks check can beat the connection's news, as Postgres may drop the lock from pg_locks first.
    await assert.rejects(w.done, (e: Error & { heardBy?: LockNews }) => /lost the worker lock/.test(e.message)
      && (e.heardBy === "error" || e.heardBy === "end" || e.heardBy === "pg_locks"));
    // A tick under way as the lock went may still end after done rejects (PBI 377), but no tick starts after it.
    await sleep(100);
    const n = ticks(w);
    await sleep(200);
    assert.equal(ticks(w), n);
    await w.stop();
  });

  // PBI 396.
  test("a standby on a fake clock tries for the lock again only once its clock moves the retry interval on", async () => {
    const one = deps("fake-one");
    const two = deps("fake-two");
    const first = await start(one.d);
    await until("the first worker ticks", () => ticks(first) > 0);
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const { lockRetryMs: _, ...rest } = two.d;
    const second = await start({ ...rest, clock });
    assert.ok(two.lines.some((l) => /tries again every 15 seconds/.test(l)), two.lines.join("\n"));
    await first.stop();
    await clock.advance(LOCK_RETRY_MS - 1);
    assert.equal(ticks(second), 0);
    assert.ok(!two.lines.some((l) => /took the worker lock/.test(l)));
    await clock.advance(1);
    assert.ok(two.lines.some((l) => /took the worker lock/.test(l)), two.lines.join("\n"));
    await until("the second worker ticks", () => ticks(second) > 0);
    assert.equal((await lockPids("fake-two")).length, 1);
  });

  // PBI 581.
  test("a standby on a fake clock that takes over waits for its first tick before its clock moves on", async () => {
    const one = deps("first-tick-one");
    const two = deps("first-tick-two");
    const first = await start(one.d);
    await until("the first worker ticks", () => ticks(first) > 0);
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const at: string[] = [];
    const { lockRetryMs: _, ...rest } = two.d;
    const second = await start({ ...rest, clock, tickMs: 1_000, now: () => (at.push(clock.now().toISOString()), clock.now()) });
    await first.stop();
    await clock.advance(LOCK_RETRY_MS);
    assert.ok(two.lines.some((l) => /took the worker lock/.test(l)), two.lines.join("\n"));
    assert.equal(ticks(second), 1);
    await clock.advance(1_000);
    assert.equal(ticks(second), 2);
    assert.deepEqual(at, ["2026-01-01T09:00:15.000Z", "2026-01-01T09:00:16.000Z"]);
  });

  test("a worker on a fake clock ticks at the clock's times, waiting for each tick before the next", async () => {
    await db.pool.query("delete from worker_heartbeat");
    const one = deps("fake-ticks");
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const w = await start({ ...one.d, clock, tickMs: 3_000 });
    await until("the worker ticks", () => ticks(w) > 0);
    await clock.advance(45_000);
    assert.equal(ticks(w), 16);
    const h = (await db.pool.query<{ ticked_at: Date }>("select ticked_at from worker_heartbeat")).rows;
    assert.equal(h[0].ticked_at.toISOString(), "2026-01-01T09:00:45.000Z");
  });

  test("a worker on a fake clock that never moves still exits once its lock connection closes", async () => {
    const one = deps("fake-lost");
    const w = await start({ ...one.d, clock: fakeClock() });
    await until("the worker ticks", () => ticks(w) > 0);
    await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("fake-lost")]);
    await assert.rejects(w.done, /lost the worker lock/);
  });

  // PBI 435: the news of a closed lock connection can come late, so a tick first asks Postgres whether the lock is held.
  test("a holder that hasn't heard its lock session ended runs no more ticks and exits at its next one", async () => {
    const one = deps("deaf");
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const proto = pg.Client.prototype as unknown as { emit: (this: pg.Client, e: string | symbol, ...a: unknown[]) => boolean };
    const emit = proto.emit;
    let deaf: number | undefined;
    proto.emit = function (e, ...a) {
      const pid = (this as unknown as { processID?: number }).processID;
      if (pid !== undefined && pid === deaf && (e === "error" || e === "end")) return true;
      return emit.call(this, e, ...a);
    };
    try {
      const w = await start({ ...one.d, clock, tickMs: 1_000 });
      await until("the worker ticks", () => ticks(w) > 0);
      [deaf] = await lockPids("deaf");
      await db.pool.query("select pg_terminate_backend($1)", [deaf]);
      await until("Postgres frees the lock", async () => (await lockPids("deaf")).length === 0);
      await clock.advance(1_000);
      await assert.rejects(w.done, (e: Error & { heardBy?: LockNews }) => /lost the worker lock/.test(e.message) && e.heardBy === "pg_locks");
      const beats = (await db.pool.query<{ ticked_at: Date }>("select ticked_at from worker_heartbeat")).rows.map((r) => r.ticked_at.toISOString());
      assert.ok(!beats.includes("2026-01-01T09:00:01.000Z"), "the worker ran the tick after its lock session ended");
      assert.ok(one.lines.some((l) => /Postgres no longer lists its lock session as holding the worker lock/.test(l)), one.lines.join("\n"));
    } finally {
      proto.emit = emit;
    }
  });

  test("a lock connection whose check times out still ends the worker while the pool hangs", async () => {
    const one = deps("hang");
    const pool = one.d.pool;
    let hang = false;
    const orig = pool.query.bind(pool) as (...a: unknown[]) => unknown;
    (pool as unknown as { query: unknown }).query = (...a: unknown[]) => {
      const text = typeof a[0] === "string" ? a[0] : (a[0] as { text?: string })?.text ?? "";
      return hang && text.includes("pg_locks") ? new Promise(() => {}) : orig(...a);
    };
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const w = await start({ ...one.d, clock, tickMs: 600_000, pollMs: 600_000, outboxMs: 600_000 });
    await until("the worker ticks", () => ticks(w) > 0);
    const [lockPid] = await lockPids("hang");
    const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
    const q = proto.query;
    proto.query = function (this: { processID?: number }, ...a: unknown[]) {
      if (this.processID === lockPid && a[0] === "select 1") return Promise.reject(new Error("Query read timeout"));
      return q.apply(this, a);
    };
    try {
      hang = true;
      void clock.advance(5_000);
      await assert.rejects(w.done, (e: Error & { heardBy?: LockNews }) =>
        /lost the worker lock: its lock connection closed \(Query read timeout\)/.test(e.message) && e.heardBy === "error");
    } finally {
      proto.query = q;
      hang = false;
    }
  });

  // PBI 571: a run of bdd:repeat says how the first worker heard of its lost lock, so the worker's error names the way.
  test("a worker that hears of its lost lock only by its connection's end names that way", async () => {
    const one = deps("ended");
    const proto = pg.Client.prototype as unknown as { emit: (this: pg.Client, e: string | symbol, ...a: unknown[]) => boolean };
    const emit = proto.emit;
    let quiet: number | undefined;
    proto.emit = function (e, ...a) {
      const pid = (this as unknown as { processID?: number }).processID;
      if (pid !== undefined && pid === quiet && e === "error") return true;
      return emit.call(this, e, ...a);
    };
    try {
      // No tick is due after the first, so no tick's pg_locks check can beat the connection's end to the worker.
      const w = await start({ ...one.d, tickMs: 60_000 });
      await until("the worker ticks", () => ticks(w) > 0);
      [quiet] = await lockPids("ended");
      await db.pool.query("select pg_terminate_backend($1)", [quiet]);
      await assert.rejects(w.done, (e: Error & { heardBy?: LockNews }) => /lost the worker lock/.test(e.message) && e.heardBy === "end");
    } finally {
      proto.emit = emit;
    }
  });

  // PBI 377: a job stuck on a database that stopped answering doesn't hold back the exit of a worker that lost its lock.
  test("a worker that loses its lock exits without waiting for a job that hangs", async () => {
    const one = deps("hung-job");
    let release!: () => void;
    const released = new Promise<void>((resolve) => void (release = resolve));
    // A job whose stop waits until the test releases it, as one stuck on a stalled pool does.
    const cellEvents = (): AsyncIterable<never> => ({
      [Symbol.asyncIterator]: () => ({ next: () => released.then(() => ({ done: true as const, value: undefined as never })) }),
    });
    try {
      const w = await start({ ...one.d, cellEvents });
      await until("the worker ticks", () => ticks(w) > 0);
      await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("hung-job")]);
      // It waits up to FAIL_WAIT_MS for the job, then exits anyway.
      const exited = await Promise.race([w.done.then(() => "resolved", () => "rejected"), sleep(FAIL_WAIT_MS + 5_000).then(() => "still running")]);
      assert.equal(exited, "rejected");
      // A tick under way as the lock went may still end after done rejects, but no tick starts after it.
      await sleep(100);
      const n = ticks(w);
      await sleep(200);
      assert.equal(ticks(w), n, "the worker ticked after its done rejected");
    } finally {
      release();
    }
  });

  // PBI 377: a fake clock waits for the work of each timer it fires, so a tick it fired that hangs on a database that
  // stopped answering would hold the clock, and with it the exit limit on that clock, until the database answered.
  test("a worker on a fake clock that loses its lock while a tick hangs exits once the clock moves its limit on", async () => {
    const one = deps("hung-tick-fake");
    const pool = one.d.pool as unknown as { query: (...a: unknown[]) => unknown; connect: (...a: unknown[]) => unknown };
    let hang = false;
    const query = pool.query.bind(pool);
    const connect = pool.connect.bind(pool);
    pool.query = (...a: unknown[]) => (hang ? new Promise(() => {}) : query(...a));
    pool.connect = (...a: unknown[]) => (hang ? new Promise(() => {}) : connect(...a));
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const w = await start({ ...one.d, clock, tickMs: 1_000, pollMs: 600_000, outboxMs: 600_000 });
    await until("the worker ticks", () => ticks(w) > 0);
    const pids = await lockPids("hung-tick-fake");
    hang = true;
    // The next tick falls due and hangs, so this move doesn't end while that tick holds the clock.
    void clock.advance(1_000);
    await sleep(100);
    await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [pids]);
    let exited: string | undefined;
    void w.done.then(() => (exited = "resolved"), () => (exited = "rejected"));
    const end = Date.now() + 5_000;
    while (!exited && Date.now() < end) {
      void clock.advance(250);
      await sleep(25);
    }
    assert.equal(exited ?? "still running", "rejected");
  });

  // PBI 377: a run every() started at once, not on a timer, holds no fake clock back, and a fake clock that stands still
  // never passes the exit limit on it, so with a run under way the limit runs on the real clock too.
  test("a worker on a fake clock that stands still exits within the limit while its first poll hangs", async () => {
    const one = deps("hung-poll-fake");
    const board = fakeBacklog();
    const id = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'hung-poll') returning id")).rows[0].id;
    let polled = false;
    const adapter = new Proxy(board.adapter, {
      get: (t, k, r) => k === "listEligible" ? () => {
        polled = true;
        return new Promise(() => {});
      } : Reflect.get(t, k, r),
    });
    const w = await start({ ...one.d, sources: [{ id, adapter }], clock: fakeClock(new Date("2026-01-01T09:00:00Z")) });
    await until("the poll hangs", () => polled);
    await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("hung-poll-fake")]);
    const exited = await Promise.race([w.done.then(() => "resolved", () => "rejected"), sleep(FAIL_WAIT_MS + 3_000).then(() => "still running")]);
    assert.equal(exited, "rejected");
  });

  // PBI 377: a job that ends within FAIL_WAIT_MS, as a tick recording the cell it launched does, ends before the exit.
  test("a worker that loses its lock waits for a job under way that ends in time before it exits", async () => {
    const one = deps("slow-job");
    let released = false;
    let release!: () => void;
    const ended = new Promise<void>((resolve) => void (release = () => {
      released = true;
      resolve();
    }));
    const cellEvents = (): AsyncIterable<never> => ({
      [Symbol.asyncIterator]: () => ({ next: () => ended.then(() => ({ done: true as const, value: undefined as never })) }),
    });
    try {
      const w = await start({ ...one.d, cellEvents });
      await until("the worker ticks", () => ticks(w) > 0);
      await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("slow-job")]);
      setTimeout(release, 1_000);
      let releasedFirst: boolean | undefined;
      await assert.rejects(w.done.finally(() => void (releasedFirst = released)), /lost the worker lock/);
      assert.equal(releasedFirst, true, "the worker exited before the job under way ended");
    } finally {
      release();
    }
  });

  // PBI 377: a cell launch under way when the lock goes isn't cut short by the exit limit, so the tick records the
  // cell it launched and the kill switch can find it. A launch can take longer than FAIL_WAIT_MS.
  test("a worker that loses its lock during a slow launch records the cell before it exits", async () => {
    await db.pool.query('truncate item, backlog_source, repo, "user" cascade');
    await db.pool.query("update wip_policy set current_wip = 1, review_capacity = 3, usage_paused_until = null");
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'slow-launch') returning id")).rows[0].id;
    const repo = (await db.pool.query<{ id: string }>("insert into repo (host_adapter, url) values ('fake', 'https://github.com/acme/slow') returning id")).rows[0].id;
    const itemId = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '1', 't', 'Queued') returning id", [source])).rows[0].id;
    const runId = (await db.pool.query<{ id: string }>(
      "insert into run (item_id, next_stage, config_sha, repo_id, sop_version) values ($1, 'green', 'pinned', $2, 'v0') returning id", [itemId, repo])).rows[0].id;
    const one = deps("slow-launch");
    let launched = false;
    let returned = false;
    const launcher = {
      start: async () => {
        launched = true;
        await sleep(FAIL_WAIT_MS + 1_500);
        returned = true;
        return "slow-cell";
      },
      stop: async () => {},
    };
    const w = await start({ ...one.d, launcher, tickMs: 600_000 });
    await until("the launch begins", () => launched);
    await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("slow-launch")]);
    let returnedFirst: boolean | undefined;
    await assert.rejects(w.done.finally(() => void (returnedFirst = returned)), /lost the worker lock/);
    assert.equal(returnedFirst, true, "the worker exited while its launch was under way");
    const r = await db.pool.query<{ execution_name: string | null }>("select execution_name from run where id = $1", [runId]);
    assert.equal(r.rows[0].execution_name, "slow-cell", "the worker exited before it recorded the cell it launched");
  });

  test("each way of hearing of a lost lock has its words", () => {
    assert.deepEqual(HEARD_BY, {
      error: "an error on its lock connection",
      end: "the end of its lock connection",
      pg_locks: "Postgres no longer listing its lock session as holding the worker lock",
    });
  });

  test("each take and launch is logged with the time on the worker's clock", async () => {
    const one = deps("timed");
    const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
    const w = await start({ ...one.d, clock });
    await until("the worker ticks", () => ticks(w) > 0);
    assert.ok(one.lines.includes("The worker took the worker lock at 2026-01-01T09:00:00.000Z, so it starts work."), one.lines.join("\n"));
  });

  // PBI 396: a standby on a fake clock tries once at its retry time, so the lock must already be free by then.
  test("a stopped worker has given the lock back by the time its stop returns", async () => {
    const one = deps("unlock");
    for (let i = 0; i < 5; i++) {
      const w = await startWorker(one.d);
      await until("the worker ticks", () => ticks(w) > 0);
      await w.stop();
      const r = await db.pool.query<{ n: number }>(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and granted");
      assert.equal(r.rows[0].n, 0, `stop ${i + 1} returned while the lock was still held`);
    }
  });

  // PBI 519: the worker watches its cells' caps while it holds the lock, and stops watching when it stops.
  test("a worker logs a cell's cap from its cell events, and ends their stream when it stops", async () => {
    const one = deps("caps");
    let ended = false;
    async function* cellEvents(signal: AbortSignal) {
      yield { Type: "container" as const, Action: "pids-max", Actor: { ID: "unknown-cell", Attributes: {} } };
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      ended = true;
    }
    const w = await startWorker({ ...one.d, cellEvents });
    await until("the worker logs the cap", () => one.lines.some((l) => /unknown-cel.*process cap/.test(l)));
    await w.stop();
    assert.ok(ended, "the cell events stream is still open after the worker stopped");
  });

  // PBI 582: a claim runs on the lock connection, so it holds a row lock only while the lock session lives.
  describe("a claim on the lock connection", () => {
    const table = "lock_claim_probe";
    before(async () => {
      await db.pool.query(`create table if not exists ${table} (n int primary key, claimed boolean not null default false)`);
    });
    beforeEach(async () => {
      await db.pool.query(`truncate ${table}`);
      await db.pool.query(`insert into ${table} (n) values (1)`);
    });
    /** Whether a session other than the test's holds row 1's lock. */
    const rowLocked = async () => {
      const c = await db.pool.connect();
      try {
        await c.query("begin");
        return (await c.query(`select n from ${table} where n = 1 for update skip locked`)).rowCount === 0;
      } finally {
        await c.query("rollback");
        c.release();
      }
    };
    const open = async (app: string) => {
      const { d } = deps(app);
      const closed: string[] = [];
      const l = await lockConnection(d.pool, realClock, (why) => void closed.push(why));
      assert.ok(await l.tryLock());
      return { l, closed };
    };

    test("runs in the session that holds the worker lock, and commits while it does", async () => {
      const { l } = await open("claim-ok");
      try {
        const pid = await l.claim(async (c) => {
          await c.query(`update ${table} set claimed = true where n = 1`);
          return (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
        });
        assert.deepEqual(await lockPids("claim-ok"), [pid]);
        assert.equal((await db.pool.query(`select claimed from ${table} where n = 1`)).rows[0].claimed, true);
      } finally {
        await l.close();
      }
    });

    test("loses its row lock the moment Postgres ends the lock session, and doesn't commit", async () => {
      const { l, closed } = await open("claim-lost");
      try {
        let freed: boolean | undefined;
        await assert.rejects(l.claim(async (c) => {
          await c.query(`select n from ${table} where n = 1 for update`);
          assert.ok(await rowLocked(), "the claim holds the row");
          await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("claim-lost")]);
          await until("Postgres frees the row", async () => !(await rowLocked()));
          freed = true;
          await c.query(`update ${table} set claimed = true where n = 1`);
        }));
        assert.ok(freed);
        assert.equal((await db.pool.query(`select claimed from ${table} where n = 1`)).rows[0].claimed, false);
        await until("the lock connection reports it closed", () => closed.length > 0);
      } finally {
        await l.close();
      }
    });

    test("doesn't hold up the lock check for longer than a check's time, however long it waits on GitHub", async () => {
      const { d } = deps("claim-slow");
      const clock = fakeClock();
      const closed: string[] = [];
      const l = await lockConnection(d.pool, clock, (why) => void closed.push(why));
      assert.ok(await l.tryLock());
      let letGo!: () => void;
      const github = new Promise<void>((resolve) => void (letGo = resolve));
      let inClaim!: () => void;
      const entered = new Promise<void>((resolve) => void (inClaim = resolve));
      try {
        const claim = l.claim(async (c) => {
          await c.query(`select n from ${table} where n = 1 for update`);
          inClaim();
          await github;
        });
        await entered;
        let checked = false;
        const check = l.check().then(() => void (checked = true));
        await clock.advance(LOCK_CHECK_MS - 1);
        assert.equal(checked, false, "the check gave up its wait before LOCK_CHECK_MS");
        await clock.advance(1);
        await until("the check gives up its wait and answers", () => checked);
        await check;
        assert.deepEqual(closed, [], "a claim still in progress counts as a live connection");
        letGo();
        await claim;
        assert.equal(clock.pending(), 0, "the check left a timer behind");
      } finally {
        letGo();
        await l.close();
      }
    });

    test("is refused once the lock connection has closed", async () => {
      const { l, closed } = await open("claim-after");
      await db.pool.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [await lockPids("claim-after")]);
      await until("the lock connection reports it closed", () => closed.length > 0);
      let ran = false;
      await assert.rejects(l.claim(async () => void (ran = true)), /lock connection/);
      assert.equal(ran, false);
      await l.close();
    });
  });

  test("a worker whose egress proxy fails throws and gives the lock back", async () => {
    const one = deps("noegress");
    await assert.rejects(startWorker({ ...one.d, egress: async () => { throw new Error("no docker"); } }), /egress proxy/);
    assert.equal((await lockPids("noegress")).length, 0);
  });

  // runProcess, as src/worker/restart.ts starts it under `aspire run` (PBI 377): the worker process exits with code 0,
  // giving the lock back, when its supervisor goes away or it gets SIGTERM, so it's not started again.
  describe("as its own process", () => {
    const ends: [string, (child: ReturnType<typeof spawn>) => void][] = [
      ["its supervisor's IPC channel closes", (child) => child.disconnect()],
      ["it gets SIGTERM", (child) => child.kill("SIGTERM")],
    ];
    for (const [what, end] of ends) {
      // Windows has no SIGTERM a process can catch: child.kill("SIGTERM") ends it outright, with no exit code.
      const skip = process.platform === "win32" && what.includes("SIGTERM") ? "Windows can't deliver a SIGTERM the process catches" : false;
      test(`exits with code 0 and gives the lock back when ${what}`, { skip }, async () => {
        const app = `proc-${what.includes("IPC") ? "ipc" : "term"}`;
        const child = spawn(process.execPath, ["features/fixtures/pbi-157-worker-process.ts"], {
          env: { ...process.env, FACTORY_DB_URI: `${db.url}${db.url.includes("?") ? "&" : "?"}application_name=${app}`, SOURCE_ID: crypto.randomUUID() },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        // Kept to show on failure only: with no board row, each poll logs that its source isn't found.
        let stderr = "";
        child.stderr!.on("data", (b: Buffer) => void (stderr += b));
        const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
        try {
          await until("the worker process takes the lock", async () => (await lockPids(app)).length === 1, 30_000);
          end(child);
          const code = await Promise.race([exited, new Promise<string>((resolve) =>
            setTimeout(() => resolve("still running 15 s later"), 15_000).unref())]);
          assert.equal(code, 0, stderr);
          assert.equal((await lockPids(app)).length, 0, stderr);
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      });
    }
  });
});

// PBI 377: a worker process stuck on a database that stopped answering still exits when told to stop, so its supervisor
// isn't left waiting on it and no worker process outlives `aspire run`.
describe("a worker process whose worker is stuck", () => {
  const skip = process.platform === "win32" ? "Windows can't deliver a SIGTERM the process catches" : false;
  test("exits with code 0 after its stop limit when it gets SIGTERM", { skip }, async () => {
    const child = spawn(process.execPath, ["features/fixtures/pbi-377-stuck-worker-process.ts"], {
      env: { ...process.env, STOP_WAIT_MS: "300" }, stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr!.on("data", (b: Buffer) => void (stderr += b));
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      await new Promise((resolve) => child.once("message", resolve));
      child.kill("SIGTERM");
      const code = await Promise.race([exited, new Promise<string>((resolve) =>
        setTimeout(() => resolve("still running 10 s later"), 10_000).unref())]);
      assert.equal(code, 0, stderr);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});

describe("the worker heartbeat", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });

  test("each tick records its time, a failed tick too, and a heartbeat that can't be written is logged", async () => {
    await db.pool.query("delete from worker_heartbeat");
    const lines: string[] = [];
    const line = (...args: unknown[]) => void lines.push(format(...args));
    const times: Date[] = [];
    let failHeartbeat = true;
    const pool = createPool(db.url);
    const realQuery = pool.query.bind(pool) as (...a: unknown[]) => Promise<unknown>;
    (pool as unknown as { query: unknown }).query = (...a: unknown[]) =>
      failHeartbeat && typeof a[0] === "string" && a[0].includes("worker_heartbeat") ? Promise.reject(new Error("refused")) : realQuery(...a);
    const w = await startWorker({
      pool, sources: [], repoHost: fakeRepoHost(), launcher: { start: async () => "cell", stop: async () => {} },
      egress: async () => {}, image: "i", controlUrl: "http://c", blob: "b",
      judge: async () => "", killFlag: false, secret: "s", sopVersion: "default@1",
      tickMs: 20, pollMs: 20, lockRetryMs: 50, log: { log: line, warn: line, error: line },
      now: () => {
        const d = new Date();
        times.push(d);
        return d;
      },
    });
    try {
      const ticks = () => w.runs.get("scheduler tick") ?? 0;
      await until("the worker ticks", () => ticks() > 0);
      assert.ok(lines.some((l) => /heartbeat couldn't be written/.test(l)), lines.join("\n"));
      failHeartbeat = false;
      const n = ticks();
      await until("the worker ticks again", () => ticks() > n + 1);
      const h = (await db.pool.query<{ ticked_at: Date }>("select ticked_at from worker_heartbeat")).rows;
      assert.equal(h.length, 1);
      assert.ok(times.some((t) => t.getTime() === h[0].ticked_at.getTime()));
    } finally {
      await w.stop();
      await pool.end();
    }
  });
});

// PBI 739: the stall check runs through the worker's own launcher wrapper, so it has to pass the launcher's exited on.
describe("the worker's stall check", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });

  test("a cell the launcher reports exited is failed by the worker's stall check", async () => {
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
    const item = (await db.pool.query<{ id: string }>(
      `insert into item (source_id, external_id, title, state, lease_owner, lease_expires, lease_generation)
       values ($1, '582', 't', 'InProgress', 'cell-a', now() + interval '6 hours', 3) returning id`, [source])).rows[0].id;
    const run = (await db.pool.query<{ id: string }>(
      "insert into run (item_id, next_stage, execution_name) values ($1, 'green', 'cell-a') returning id", [item])).rows[0].id;
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, 'green', 3, 'started', now())", [run]);
    const asked: string[] = [];
    const quiet = () => {};
    const w = await startWorker({
      pool: db.pool, sources: [], repoHost: fakeRepoHost(),
      launcher: { start: async () => "cell", stop: async () => {}, exited: async (n: string) => { asked.push(n); return true; } },
      egress: async () => {}, image: "i", controlUrl: "http://c", blob: "b", judge: async () => "", killFlag: false, secret: "s",
      sopVersion: "default@1", tickMs: 20, pollMs: 600_000, lockRetryMs: 50, log: { log: quiet, warn: quiet, error: quiet },
    });
    try {
      const status = async () => (await db.pool.query("select status from stage_run where run_id = $1", [run])).rows[0].status;
      await until("the stall check fails the exited cell's attempt", async () => (await status()) === "failed");
      assert.ok(asked.includes("cell-a"), "the stall check asked the launcher whether cell-a exited");
    } finally {
      await w.stop();
    }
  });
});

// PBI 261.
describe("the worker's default policies", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let root: string;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("the gate checks the default dor.md on the fetched main, not the checkout's disk", async () => {
    await db.pool.query('truncate item, backlog_source, repo, "user" cascade');
    await db.pool.query("delete from cell_image");
    root = mkdtempSync(join(tmpdir(), "worker-defaults-"));
    const seed = join(root, "seed");
    const checkout = join(root, "checkout");
    git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(root, "init", "-q", "-b", "main", seed);
    for (const n of ["dor", "scenarios", "pr-review", "risk"]) write(seed, `policy/${n}.md`, n === "dor" ? "- [ ] Size is 5 or less\n" : `${n}\n`);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "a");
    git(seed, "remote", "add", "origin", join(root, "origin.git"));
    git(seed, "push", "-q", "origin", "main");
    git(root, "clone", "-q", join(root, "origin.git"), checkout);
    write(checkout, "policy/dor.md", "- [ ] Has a designer's sign-off\n");

    const repo = "acme/web";
    const host = fakeRepoHost();
    host.files.set(`${repo}@w1:.factory/dod.md`, "- [ ] Tests pass\n");
    host.files.set(`${repo}@w1:.factory/config.yml`, "bdd:\n  parse: p\n  run: r\n  report: x.ndjson\ncommands:\n  test: t\n  lint: l\n");
    host.heads.set(repo, "w1");
    await db.pool.query("insert into repo (host_adapter, url) values ('fake', $1)", [`https://github.com/${repo}`]);
    const board = fakeBacklog();
    const id = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
    await board.seed({ labels: ["factory"], repo });
    const asked: string[] = [];
    const judge = async (_item: unknown, dor: { criteria: { index: number; text: string }[] }) => {
      asked.push(...dor.criteria.map((c) => c.text));
      return [...dor.criteria.map((c) => JSON.stringify({ index: c.index, status: "passed", reason: "ok" })), JSON.stringify({ flags: [] })].join("\n");
    };
    const builder = { build: async () => {}, revision: async () => null };
    const quiet = () => {};
    const w = await startWorker({
      pool: db.pool, sources: [{ id, adapter: board.adapter }], repoHost: host, launcher: { start: async () => "cell", stop: async () => {} },
      egress: async () => {}, image: "i", controlUrl: "http://c", blob: "b", judge: judge as never, killFlag: false, secret: "s",
      sopVersion: "default@1", tickMs: 20, pollMs: 20, lockRetryMs: 50, log: { log: quiet, warn: quiet, error: quiet },
      cellImage: { checkout, builder },
    });
    try {
      await until("the judge is asked", () => asked.length > 0);
      assert.deepEqual([...new Set(asked)], ["Size is 5 or less"]);
    } finally {
      await w.stop();
    }
  });

  // PBI 439: an acceptance wakes the worker, which polls the item's board at once, well before its tick or poll comes
  // round, and marks the rewrite rechecked even when that poll fails.
  for (const fails of [false, true]) {
    test(`an accepted rewrite is rechecked at once by the worker, and marked rechecked${fails ? " though its poll fails" : ""}`, async () => {
      await db.pool.query('truncate item, backlog_source, repo, "user" cascade');
      const board = fakeBacklog();
      const id = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
      let lists = 0;
      const adapter = new Proxy(board.adapter, {
        get: (t, k, r) => k === "listEligible"
          ? async (...a: unknown[]) => {
            lists++;
            if (fails) throw new Error("the board is rate limited");
            return (t.listEligible as (...a: unknown[]) => unknown)(...a);
          }
          : Reflect.get(t, k, r),
      });
      const lines: string[] = [];
      const line = (...args: unknown[]) => void lines.push(format(...args));
      const w = await startWorker({
        pool: db.pool, sources: [{ id, adapter }], repoHost: fakeRepoHost(), launcher: { start: async () => "cell", stop: async () => {} },
        egress: async () => {}, image: "i", controlUrl: "http://c", blob: "b", judge: async () => "", killFlag: false, secret: "s",
        sopVersion: "default@1", tickMs: 600_000, pollMs: 600_000, lockRetryMs: 50, log: { log: line, warn: line, error: line },
      });
      try {
      await until("the first poll runs", () => (w.runs.get(`polling source ${id}`) ?? 0) > 0 && (w.runs.get("rechecking accepted rewrites") ?? 0) > 0);
      const before = lists;
      const itemId = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '1', 't', 'NotReady') returning id", [id])).rows[0].id;
      const owner = (await db.pool.query<{ id: string }>(`insert into "user" (issuer, subject, github_login, role) values ('https://dev.example.com', 'o', 'olive', 'owner') returning id`)).rows[0].id;
      await keepRewrite(db.pool, { itemId, textHash: "h1", body: "new", current: "old" });
      const [p] = await proposedRewrites(db.pool, itemId);
      await withTx(db.pool, (c) => acceptRewrite(c, { itemId, rewriteId: p.id, userId: owner, at: new Date(), issueBody: "old" }));
      const rechecked = async () => (await db.pool.query("select 1 from item_rewrite where id = $1 and rechecked_at is not null", [p.id])).rowCount === 1;
      await until("the accepted rewrite is rechecked", rechecked, 5_000);
      assert.equal(lists, before + 1, "the acceptance runs one poll of its board");
      if (fails) assert.ok(lines.some((l) => /rechecking the rewrites accepted on source/.test(l) && /rate limited/.test(l)), lines.join("\n"));
      } finally {
        await w.stop();
      }
    });
  }
});
