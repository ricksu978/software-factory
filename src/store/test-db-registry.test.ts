import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { restartableLocalPg, startTestDb } from "./test-db.ts";
import { REGISTRY_ENV, stopRegistered } from "./test-db-registry.ts";

const bin = process.env.FACTORY_PG_BIN;
const local = { skip: !bin && "no FACTORY_PG_BIN here" };

/** The live postgres processes whose command line names `data`. */
function postmasters(data: string): number[] {
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) continue;
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      if (args[0].endsWith("postgres") && args.includes(data)) out.push(Number(name));
    } catch {
      // gone while we looked
    }
  }
  return out;
}

const dataOf = (url: string) => join(decodeURIComponent(/[?&]host=([^&]+)/.exec(url)![1]), "data");

async function withRegistry<T>(fn: (registry: string) => Promise<T>): Promise<T> {
  const registry = mkdtempSync(join(tmpdir(), "registry-test-"));
  const saved = process.env[REGISTRY_ENV];
  process.env[REGISTRY_ENV] = registry;
  try {
    return await fn(registry);
  } finally {
    if (saved === undefined) delete process.env[REGISTRY_ENV];
    else process.env[REGISTRY_ENV] = saved;
    rmSync(registry, { recursive: true, force: true });
  }
}

test("a local test server is recorded in the run's registry while it runs, and stop() takes it out", local, async () => {
  await withRegistry(async (registry) => {
    const db = await startTestDb();
    assert.equal(readdirSync(registry).length, 1);
    await db.stop();
    assert.deepEqual(readdirSync(registry), []);
  });
});

test("PBI 133's restartable server is recorded too, so stopRegistered stops it, and shutdown() takes the record out", local, async () => {
  await withRegistry(async (registry) => {
    const pg = await restartableLocalPg(bin!, "pg133-test-");
    assert.equal(readdirSync(registry).length, 1);
    await pg.shutdown();
    assert.deepEqual(readdirSync(registry), []);

    const left = await restartableLocalPg(bin!, "pg133-test-");
    const data = dataOf(left.url);
    assert.ok(postmasters(data).length > 0);
    await stopRegistered(registry);
    assert.deepEqual(postmasters(data), []);
    assert.ok(!existsSync(data));
    assert.deepEqual(readdirSync(registry), []);
  });
});

test("stopRegistered stops every server left in the registry, removes its directory and empties the registry", local, async () => {
  await withRegistry(async (registry) => {
    const a = await startTestDb();
    const b = await startTestDb();
    await a.pool.end();
    await b.pool.end();
    const dirs = [dataOf(a.url), dataOf(b.url)];
    for (const d of dirs) assert.ok(postmasters(d).length > 0);
    await stopRegistered(registry);
    for (const d of dirs) {
      assert.deepEqual(postmasters(d), []);
      assert.ok(!existsSync(d));
    }
    assert.deepEqual(readdirSync(registry), []);
  });
});

test("a server started with no registry set is left to whoever started it", local, async () => {
  const saved = process.env[REGISTRY_ENV];
  delete process.env[REGISTRY_ENV];
  try {
    const db = await startTestDb();
    await db.stop();
  } finally {
    if (saved !== undefined) process.env[REGISTRY_ENV] = saved;
  }
});

test("the guard stops the registry's servers once the pipe from its run closes, and removes the registry", local, async () => {
  const registry = mkdtempSync(join(tmpdir(), "registry-test-"));
  const saved = process.env[REGISTRY_ENV];
  process.env[REGISTRY_ENV] = registry;
  let data: string;
  try {
    const db = await startTestDb();
    await db.pool.end();
    data = dataOf(db.url);
  } finally {
    if (saved === undefined) delete process.env[REGISTRY_ENV];
    else process.env[REGISTRY_ENV] = saved;
  }
  const guard = spawn(process.execPath, [join(import.meta.dirname, "..", "bdd", "pg-guard.ts"), registry], { stdio: ["pipe", "ignore", "inherit"] });
  const exited = new Promise((r) => guard.on("close", r));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(postmasters(data).length > 0, "the guard stopped the server before its pipe closed");
  guard.stdin!.end();
  await exited;
  assert.deepEqual(postmasters(data), []);
  assert.ok(!existsSync(registry));
});
