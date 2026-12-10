import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import { createPool, migrate } from "./db.ts";
import { register } from "./test-db-registry.ts";

const run = promisify(execFile);

type TestDb = { pool: pg.Pool; url: string; stop(opts?: { beforeContainerStop?: () => void }): Promise<void> };

/**
 * A throwaway, migrated Postgres for tests, one server per call. With FACTORY_PG_BIN set, as in a cell (PBI 22), it
 * starts its own server from those binaries in a temp directory, listening on a Unix socket only. Otherwise it needs a
 * Docker daemon and starts a Testcontainers Postgres, as CI does. A local server started inside `npm run bdd` is
 * recorded in the run's registry, so the run stops it when it ends, however it ends (PBI 486).
 */
export async function startTestDb(): Promise<TestDb> {
  const bin = process.env.FACTORY_PG_BIN;
  if (bin) return localServer(bin);
  // Loaded only here, so a cell image without dev dependencies can still import this file.
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  const container = await new PostgreSqlContainer("postgres:17").start();
  return started(container.getConnectionUri(), () => container.stop().then(() => undefined));
}

async function localServer(bin: string): Promise<TestDb> {
  const dir = await mkdtemp(join(tmpdir(), "pg-"));
  const data = join(dir, "data");
  const user = userInfo().username;
  // Recorded before it starts, so a BDD run killed while it starts still stops it when the run ends (PBI 486).
  const unregister = register({ bin, dir, data });
  const stop = async () => {
    await run(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"]);
    await rm(dir, { recursive: true, force: true });
    await unregister();
  };
  try {
    await run(join(bin, "initdb"), ["-D", data, "--auth=trust", "-U", user, "--no-sync"]);
    await run(join(bin, "pg_ctl"), ["-D", data, "-l", join(dir, "log"), "-w", "-o", `-c listen_addresses='' -c unix_socket_directories='${dir}' -c fsync=off`, "start"]);
  } catch (e) {
    // pg_ctl -w can time out after the server started, so stop it, if it runs, before deleting its directory.
    await stop().catch(() => rm(dir, { recursive: true, force: true }).then(unregister));
    throw e;
  }
  // pg reads a host that is a path as the socket's directory.
  const url = `postgresql://${encodeURIComponent(user)}@/postgres?host=${encodeURIComponent(dir)}`;
  return started(url, stop);
}

/** A local Postgres a test can stop and start again, with no migrations run on it. */
export type RestartablePg = { url: string; stop(): Promise<void>; start(): Promise<void>; shutdown(): Promise<void> };

/**
 * A Postgres from the binaries in `bin`, in a temp directory named from `prefix`, listening on a Unix socket only, that
 * its test can stop and start (PBI 133). Like startTestDb's servers, it is recorded in the BDD run's registry before it
 * starts, so the run stops it when it ends, however it ends, and shutdown() takes the record out (PBI 486).
 */
export async function restartableLocalPg(bin: string, prefix: string): Promise<RestartablePg> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const data = join(dir, "data");
  const user = userInfo().username;
  const unregister = register({ bin, dir, data });
  const start = async () => {
    await run(join(bin, "pg_ctl"), ["-D", data, "-l", join(dir, "log"), "-w", "-o", `-c listen_addresses='' -c unix_socket_directories='${dir}' -c fsync=off`, "start"]);
  };
  // Fast shutdown ends every session with an admin-shutdown error, as a server restart does.
  const stop = async () => {
    await run(join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"]);
  };
  const shutdown = async () => {
    await stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    await unregister();
  };
  try {
    await run(join(bin, "initdb"), ["-D", data, "--auth=trust", "-U", user, "--no-sync"]);
    await start();
  } catch (e) {
    await shutdown();
    throw e;
  }
  return { url: `postgresql://${encodeURIComponent(user)}@/postgres?host=${encodeURIComponent(dir)}`, start, stop, shutdown };
}

async function started(url: string, shutdown: () => Promise<void>): Promise<TestDb> {
  const pool = createPool(url);
  // Every client that connected and hasn't yet closed its socket (issue #88). pool.end() resolves once each idle
  // client is told to end, before its socket closes, and the pool emits `remove` only from client.end()'s callback.
  // Tracked by identity from the start, so a client still closing from earlier counts, a client that emits `remove`
  // twice does no harm, and one whose connect failed, which never emits `connect`, is never waited for.
  const live = new Set<pg.PoolClient>();
  let drained: (() => void) | null = null;
  pool.on("connect", (c) => live.add(c));
  pool.on("remove", (c) => {
    live.delete(c);
    if (live.size === 0) drained?.();
  });
  try {
    await migrate(pool);
  } catch (e) {
    // No reaper cleans up after a local server, so a failed start shuts down what it began.
    await pool.end().catch(() => undefined);
    await shutdown().catch(() => undefined);
    throw e;
  }
  return {
    pool,
    url,
    async stop(opts = {}) {
      const closed = new Promise<void>((resolve) => (drained = resolve));
      await pool.end();
      if (live.size > 0) await closed;
      opts.beforeContainerStop?.();
      await shutdown();
    },
  };
}

/** Options for every describe that calls startTestDb. Set FACTORY_DB_TESTS=skip on a machine with neither Docker nor FACTORY_PG_BIN. */
export const dbTest = { skip: process.env.FACTORY_DB_TESTS === "skip" && "no Docker daemon here" };
