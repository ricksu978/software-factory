import { After, AfterAll, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type pg from "pg";

// One Postgres serves the whole feature, and each scenario gets its own item, so seven scenarios cost one
// container start. Rows are set up with plain SQL; only the behaviour under test goes through src/store.
// Modules load lazily, so while they don't exist every scenario fails on its Then instead of crashing the run.
// PBI 9's steps reuse the "stored item" steps below, so they share this database and context through the exports.
const repo = process.cwd();
export const long = { timeout: 300_000 };

export type TestDb = { pool: pg.Pool; stop(): Promise<void> };
type Store = {
  transitionItem: (c: pg.PoolClient, itemId: string, event: string, actor: { actor: string; actorId: string }) => Promise<string>;
};
export type Ctx = { itemId?: string; error?: unknown; eventId?: string; eventKind?: string; out?: string; status?: number | null; probeDir?: string };

let db: TestDb | null | undefined;

export async function load<T>(path: string): Promise<T | null> {
  const file = join(repo, path);
  return existsSync(file) ? ((await import(pathToFileURL(file).href)) as T) : null;
}

export async function testDb(): Promise<TestDb | null> {
  if (db !== undefined) return db;
  const mod = await load<{ startTestDb: () => Promise<TestDb> }>("src/store/test-db.ts");
  db = mod ? await mod.startTestDb() : null;
  return db;
}

export function ctx(world: object): Ctx {
  const w = world as { pbi8?: Ctx };
  w.pbi8 ??= {};
  return w.pbi8;
}

/**
 * A database of the scenario's own in the shared test server, when a step made one (PBI 282). PBI 171's migrate steps
 * and its Thens run on it in place of the shared database.
 */
export type OwnDb = { name: string; url: string; pool: pg.Pool };

export function ownDb(world: object): OwnDb | undefined {
  return (world as { ownDb?: OwnDb }).ownDb;
}

export function need(): TestDb {
  assert.ok(db, "src/store/test-db.ts doesn't exist");
  return db;
}

async function newItem(state: string, generation = 0, owner: string | null = null): Promise<string | undefined> {
  const d = await testDb();
  if (!d) return undefined;
  const source = await d.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  const item = await d.pool.query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, lease_generation, lease_owner, lease_expires)
     values ($1, gen_random_uuid()::text, 'test item', $2, $3, $4, case when $4::text is null then null else now() + interval '5 minutes' end)
     returning id`,
    [source.rows[0].id, state, generation, owner],
  );
  return item.rows[0].id;
}

async function stored(itemId: string): Promise<{ state: string; lease_generation: number; lease_owner: string | null; lease_expires: Date | null }> {
  const r = await need().pool.query("select state, lease_generation, lease_owner, lease_expires from item where id = $1", [itemId]);
  return r.rows[0];
}

async function eventsFor(itemId: string): Promise<{ kind: string; payload: unknown }[]> {
  return (await need().pool.query("select kind, payload from event where item_id = $1 order by at", [itemId])).rows;
}

After({ tags: "@pbi-8" }, function () {
  const dir = ctx(this).probeDir;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

AfterAll(long, async function () {
  if (db) await db.stop();
});

Given("a fresh factory database with an item in state {string}", long, async function (state: string) {
  ctx(this).itemId = await newItem(state);
});

Given("a fresh factory database with an item in state {string} at lease generation {int}, leased by {string}", long, async function (state: string, generation: number, owner: string) {
  ctx(this).itemId = await newItem(state, generation, owner);
});

Given("the event table refuses new rows", long, async function () {
  const c = ctx(this);
  if (!db || !c.itemId) return;
  // Refuses inserts for this scenario's item only, so other scenarios sharing the database are unaffected.
  await db.pool.query(`
    create or replace function refuse_event() returns trigger language plpgsql as $$
    begin
      if new.item_id = '${c.itemId}' then raise exception 'event table refuses new rows'; end if;
      return new;
    end $$`);
  await db.pool.query("drop trigger if exists refuse_event on event; create trigger refuse_event before insert on event for each row execute function refuse_event()");
});

When("the item takes the event {string}", long, async function (event: string) {
  const c = ctx(this);
  const store = await load<Store>("src/store/items.ts");
  const tx = await load<{ withTx: <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>) => Promise<T> }>("src/store/db.ts");
  if (!db || !store || !tx || !c.itemId) return;
  const itemId = c.itemId;
  try {
    await tx.withTx(db.pool, (client) => store.transitionItem(client, itemId, event, { actor: "system", actorId: "test" }));
  } catch (e) {
    c.error = e;
  }
});

Then("the stored item's state is {string}", long, async function (state: string) {
  const c = ctx(this);
  assert.ok(c.itemId, "no item was created");
  assert.equal((await stored(c.itemId)).state, state);
});

Then("the event table holds exactly one new row, a {string} from {string} to {string} on {string}", long, async function (kind: string, from: string, to: string, event: string) {
  const c = ctx(this);
  assert.ok(c.itemId, "no item was created");
  assert.equal(c.error, undefined, `the move failed: ${String(c.error)}`);
  const rows = await eventsFor(c.itemId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, kind);
  assert.deepEqual(rows[0].payload, { from, to, event });
});

Then("the move fails", function () {
  assert.ok(ctx(this).error, "the move succeeded");
});

Then("the move fails with IllegalTransition", function () {
  const e = ctx(this).error as { name?: string } | undefined;
  assert.ok(e, "the move succeeded");
  assert.equal(e.name, "IllegalTransition");
});

Then("the event table holds no new row", long, async function () {
  const c = ctx(this);
  assert.ok(c.itemId, "no item was created");
  assert.equal((await eventsFor(c.itemId)).length, 0);
});

Then("the stored item's lease generation is {int}", long, async function (generation: number) {
  const c = ctx(this);
  assert.ok(c.itemId, "no item was created");
  assert.equal(c.error, undefined, `the move failed: ${String(c.error)}`);
  assert.equal((await stored(c.itemId)).lease_generation, generation);
});

Then("the stored item has no lease owner and no lease expiry", long, async function () {
  const c = ctx(this);
  assert.ok(c.itemId, "no item was created");
  const s = await stored(c.itemId);
  assert.equal(s.lease_owner, null);
  assert.equal(s.lease_expires, null);
});

Then("the stored item's lease owner is {string}", long, async function (owner: string) {
  const c = ctx(this);
  assert.ok(c.itemId, "no item was created");
  assert.equal((await stored(c.itemId)).lease_owner, owner);
});

Given("a fresh factory database with one event row", long, async function () {
  const c = ctx(this);
  const d = await testDb();
  if (!d) return;
  const r = await d.pool.query<{ id: string; kind: string }>(
    "insert into event (actor, actor_id, item_id, kind, payload) values ('system', 'test', null, 'probe', '{}') returning id, kind",
  );
  c.eventId = r.rows[0].id;
  c.eventKind = r.rows[0].kind;
});

When("I connect as {string} and update that event row", long, async function (role: string) {
  const c = ctx(this);
  if (!db || !c.eventId) return;
  const client = await db.pool.connect();
  try {
    await client.query(`set role ${role}`);
    await client.query("update event set kind = 'rewritten' where id = $1", [c.eventId]);
  } catch (e) {
    c.error = e;
  } finally {
    await client.query("reset role");
    client.release();
  }
});

Then("the update fails with a permission error", function () {
  const e = ctx(this).error as { code?: string } | undefined;
  assert.ok(db, "src/store/test-db.ts doesn't exist");
  assert.ok(e, "the update succeeded");
  assert.equal(e.code, "42501", `expected insufficient_privilege, got ${String(e)}`);
});

Then("the event row is unchanged", long, async function () {
  const c = ctx(this);
  assert.ok(c.eventId, "no event row was created");
  const r = await need().pool.query("select kind from event where id = $1", [c.eventId]);
  assert.equal(r.rows[0].kind, c.eventKind);
});

// The probe lives in a temp directory, so a crashed run can't leave a test file under src/ for npm test or git to pick up.
function runProbe(c: Ctx, skip: boolean): void {
  c.probeDir ??= mkdtempSync(join(tmpdir(), "pbi8-probe-"));
  const dir = c.probeDir;
  if (!existsSync(join(dir, "probe.test.ts"))) {
    const testDb = pathToFileURL(join(repo, "src", "store", "test-db.ts")).href;
    writeFileSync(
      join(dir, "probe.test.ts"),
      `import { describe, test } from "node:test";\nimport { dbTest, startTestDb } from ${JSON.stringify(testDb)};\n` +
        `describe("db probe", dbTest, () => {\n  test("reaches the database", async () => {\n    const d = await startTestDb();\n` +
        `    await d.pool.query("select 1");\n    await d.stop();\n  });\n});\n`,
    );
  }
  const env = { ...process.env };
  if (skip) env.FACTORY_DB_TESTS = "skip";
  else delete env.FACTORY_DB_TESTS;
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", join(dir, "probe.test.ts")], { cwd: repo, env, encoding: "utf8" });
  c.status = r.status;
  c.out = `${r.stdout}${r.stderr}`;
}

When("I run a test file that uses dbTest with {string}", long, function (_setting: string) {
  runProbe(ctx(this), true);
});

When("I run the same test file without that variable", long, function () {
  runProbe(ctx(this), false);
});

// dbTest skips the whole describe, which TAP reports as "ok N - db probe # SKIP <reason>". The "# skipped"
// summary counts skipped tests, not suites, so it stays 0 and can't be the check.
Then("its test is reported as skipped", function () {
  const c = ctx(this);
  assert.match(c.out ?? "", /^ok \d+ - db probe # SKIP/m, `not skipped:\n${c.out}`);
  assert.match(c.out ?? "", /^# pass 0$/m);
});

Then("its test runs and passes", function () {
  const c = ctx(this);
  assert.equal(c.status, 0, c.out ?? "");
  assert.match(c.out ?? "", /^# pass 1$/m, `didn't pass:\n${c.out}`);
  assert.doesNotMatch(c.out ?? "", /# SKIP/);
});
