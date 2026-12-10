import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { activity, featureChangeDecision } from "../api/reads.ts";
import { FEATURE_CHANGE } from "../control/decisions.ts";
import { migrate } from "./db.ts";
import { appendEvent } from "./events.ts";
import { main } from "./migrate-cli.ts";
import { latestApproval, RULE_CHANGE_APPROVED } from "./rule-changes.ts";
import { dbTest, startTestDb } from "./test-db.ts";

// Migration 025 (redesign step 9, PBI 282): the dev owner moves onto the local Keycloak owner, and provider goes.
const MIGRATIONS = join(import.meta.dirname, "..", "..", "db", "migrations");
const LOCAL = { "factory.owner_issuer": "http://localhost:7430/realms/factory", "factory.owner_subject": "kc-owner" };

describe("migration 025 drops provider", dbTest, () => {
  let server: Awaited<ReturnType<typeof startTestDb>>;
  let pool: pg.Pool;
  let name: string;
  let url: string;

  before(async () => {
    server = await startTestDb();
  });
  after(async () => {
    await server.stop();
  });

  /** A new database at the schema just before 025. */
  beforeEach(async () => {
    name = `drop_provider_${Math.random().toString(36).slice(2, 10)}`;
    await server.pool.query(`create database ${name}`);
    const [path, query] = server.url.split("?");
    url = `${path.slice(0, path.lastIndexOf("/"))}/${name}${query ? `?${query}` : ""}`;
    pool = new pg.Pool({ connectionString: url });
    // The forced drop can reach a client pool.end() hasn't closed yet (issue #88); that admin shutdown is expected.
    pool.on("error", (e: Error & { code?: string }) => {
      if (e.code !== "57P01") throw e;
    });
    await pool.query("create table schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql") && n < "025").sort()) {
      await pool.query(readFileSync(join(MIGRATIONS, f), "utf8"));
      await pool.query("insert into schema_migrations (name) values ($1)", [f]);
    }
  });
  afterEach(async () => {
    await pool.end();
    await server.pool.query(`drop database ${name} with (force)`);
  });

  /** A user as the schema before 025 held it, written by position: id, sign-in kind, subject, ..., issuer. */
  const oldUser = async (kind: string, subject: string, login: string | null, role = "owner", productOwner = true) =>
    (await pool.query<{ id: string }>(
      `insert into "user" values (gen_random_uuid(), $1, $2, null, null, $3, $4, $5, null, now(), null) returning id`,
      [kind, subject, login, role, productOwner],
    )).rows[0].id;

  test("moves the dev owner's login and what it did onto the Keycloak owner it creates, then deletes it", async () => {
    const dev = await oldUser("dev", "octo", "Octo");
    await pool.query(`insert into "user" (issuer, subject, role, added_by) values ('https://id.test', 'kim', 'operator', $1)`, [dev]);
    await pool.query(`insert into override (scope, kind, value, reason, created_by, cleared_by) values ('factory', 'pause', 'true', 'r', $1, $1)`, [dev]);
    await migrate(pool, LOCAL);
    const owner = (await pool.query(`select id, github_login, role, product_owner from "user" where issuer = $1 and subject = $2`,
      [LOCAL["factory.owner_issuer"], LOCAL["factory.owner_subject"]])).rows;
    assert.equal(owner.length, 1);
    const { id, ...rest } = owner[0];
    assert.deepEqual(rest, { github_login: "Octo", role: "owner", product_owner: true });
    assert.equal((await pool.query(`select 1 from "user" where id = $1`, [dev])).rowCount, 0);
    assert.deepEqual((await pool.query(`select added_by from "user" where subject = 'kim'`)).rows, [{ added_by: id }]);
    assert.deepEqual((await pool.query(`select created_by, cleared_by from override`)).rows, [{ created_by: id, cleared_by: id }]);
    const cols = (await pool.query(`select column_name, is_nullable from information_schema.columns where table_name = 'user' order by ordinal_position`)).rows;
    assert.deepEqual(cols.map((c) => c.column_name), ["id", "subject", "tenant_id", "email", "github_login", "role", "product_owner", "added_by", "added_at", "issuer"]);
    assert.equal(cols.find((c) => c.column_name === "issuer")?.is_nullable, "NO");
  });

  /** An item, and a setting change, a rule approval and a feature change decision `actorId` made on it, as the factory logs them. */
  const didThings = async (actorId: string) => {
    const source = (await pool.query<{ id: string }>(`insert into backlog_source (adapter, url) values ('fake', 'test:1') returning id`)).rows[0].id;
    const item = (await pool.query<{ id: string }>(
      `insert into item (source_id, external_id, title, state) values ($1, '1', 'Totals', 'Eligible') returning id`, [source])).rows[0].id;
    const human = { actor: "human" as const, actorId };
    await appendEvent(pool as unknown as pg.ClientBase, { ...human, itemId: null, kind: "setting", payload: { setting: "review capacity", from: "3", to: "5" } });
    await appendEvent(pool as unknown as pg.ClientBase, { ...human, itemId: item, kind: RULE_CHANGE_APPROVED, payload: { rulesHash: "h" } });
    await appendEvent(pool as unknown as pg.ClientBase, { ...human, itemId: item, kind: "decision", payload: { about: FEATURE_CHANGE, kind: "approve" } });
    return item;
  };
  const events = async () => (await pool.query("select * from event order by id")).rows;
  /** Who the activity log, the rule approval and the feature change decision name. */
  const named = async (item: string) => [
    (await activity(pool)).find((r) => r.kind === "setting")?.actor, (await latestApproval(pool, item))?.by, (await featureChangeDecision(pool, item))?.by,
  ];

  test("what the dev owner did names the Keycloak owner it moved onto, and no event row changes", async () => {
    const dev = await oldUser("dev", "octo", "octo");
    const item = await didThings(dev);
    const before = await events();
    await migrate(pool, LOCAL);
    assert.deepEqual(await named(item), ["octo", "octo", "octo"]);
    assert.deepEqual(await events(), before);
  });

  test("what an older second dev owner did names the Keycloak owner too", async () => {
    await oldUser("dev", "octo", "octo");
    const older = (await pool.query<{ id: string }>(
      `insert into "user" values (gen_random_uuid(), 'dev', 'octo-old', null, null, 'octo-old', 'owner', true, null, now() - interval '1 day', null) returning id`,
    )).rows[0].id;
    const item = await didThings(older);
    await migrate(pool, LOCAL);
    assert.deepEqual(await named(item), ["octo", "octo", "octo"]);
  });

  test("a failed move of the dev owner changes no event row", async () => {
    const dev = await oldUser("dev", "octo", "octo");
    await didThings(dev);
    const before = await events();
    await assert.rejects(migrate(pool));
    assert.deepEqual(await events(), before);
    assert.equal((await pool.query("select 1 from user_moved")).rowCount, 0);
  });

  test("what a folded provider-only user did names the user it was folded into, and no event row changes", async () => {
    const old = await oldUser("google", "g-1", "ann", "operator", false);
    await pool.query(`insert into "user" (issuer, subject, github_login, role) values ('https://id.test', 'ann', 'lee', 'owner')`);
    const item = await didThings(old);
    const before = await events();
    const env = { FACTORY_DB_URI: url } as NodeJS.ProcessEnv;
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=ann", "replaces=google:g-1"], env), 0);
    assert.deepEqual(await named(item), ["lee", "lee", "lee"]);
    assert.deepEqual(await events(), before);
  });

  test("a user folded into one that later moves onto another names the last of them", async () => {
    const g = await oldUser("google", "g-1", null, "operator", false);
    const item = await didThings(g);
    // A dev owner that also holds an issuer, written by position, so g-1 folds into it, and 025 then moves it onto the Keycloak owner.
    await pool.query(`insert into "user" values (gen_random_uuid(), 'dev', 'kim', null, null, 'kim', 'owner', true, null, now(), 'https://id.test')`);
    await pool.query("select factory_rekey_user('google:g-1', 'https://id.test', 'kim')");
    await migrate(pool, LOCAL);
    assert.deepEqual(await named(item), ["kim", "kim", "kim"]);
  });

  test("a database that applied 025 before user_moved existed gets user_moved, and no factory_rekey_user, when migrate runs it after 025", async () => {
    // Back to the schema before this PBI: 024_user_rekey.sql's function, and no user_moved.
    await pool.query("drop table user_moved");
    await pool.query("delete from schema_migrations where name = '024_user_rekey_moved.sql'");
    await pool.query("drop function factory_rekey_user(text, text, text)");
    await pool.query(readFileSync(join(MIGRATIONS, "024_user_rekey.sql"), "utf8"));
    // 025 onwards as they ran there, before this migration.
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql") && n >= "025").sort()) {
      await pool.query(readFileSync(join(MIGRATIONS, f), "utf8"));
      await pool.query("insert into schema_migrations (name) values ($1)", [f]);
    }
    await migrate(pool, LOCAL);
    assert.equal((await pool.query("select 1 from schema_migrations where name = '024_user_rekey_moved.sql'")).rowCount, 1);
    assert.equal((await pool.query(`select to_regprocedure('factory_rekey_user(text, text, text)') as fn`)).rows[0].fn, null);
    assert.equal((await pool.query("select count(*)::int as n from user_moved")).rows[0].n, 0);
  });

  test("refuses a dev owner when migrate wasn't told the Keycloak owner, and changes nothing", async () => {
    const dev = await oldUser("dev", "octo", "octo");
    await assert.rejects(migrate(pool), /dev owner/);
    assert.equal((await pool.query(`select 1 from "user" where id = $1`, [dev])).rowCount, 1);
    assert.equal((await pool.query(`select 1 from schema_migrations where name like '025%'`)).rowCount, 0);
  });

  test("refuses a user known only by another provider, naming seed-owner's issuer=", async () => {
    await oldUser("microsoft", "m-1", null);
    await assert.rejects(migrate(pool, LOCAL), /issuer=/);
    assert.equal((await pool.query(`select 1 from "user" where subject = 'm-1'`)).rowCount, 1);
  });

  test("with no dev owner, leaves the users it has and adds none", async () => {
    await pool.query(`insert into "user" (issuer, subject, role) values ('https://id.test', 'u-1', 'viewer')`);
    await migrate(pool, LOCAL);
    assert.deepEqual((await pool.query(`select subject from "user"`)).rows, [{ subject: "u-1" }]);
  });

  test("seed-owner's replaces= gives each provider-only user an issuer in its own run, so 025 then applies", async () => {
    const a = await oldUser("google", "g-1", "ann");
    const b = await oldUser("microsoft", "m-1", null);
    await pool.query(`insert into override (scope, kind, value, reason, created_by) values ('factory', 'pause', 'true', 'r', $1)`, [a]);
    const env = { FACTORY_DB_URI: url } as NodeJS.ProcessEnv;
    // The first run commits its seed, though m-1 still stops 025.
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=ann", "replaces=google:g-1"], env), 1);
    assert.equal((await pool.query(`select 1 from schema_migrations where name like '025%'`)).rowCount, 0);
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=bo", "replaces=microsoft:m-1"], env), 0);
    assert.equal((await pool.query(`select 1 from schema_migrations where name like '025%'`)).rowCount, 1);
    const users = (await pool.query(`select id, issuer, subject, github_login, role from "user" order by subject`)).rows;
    assert.deepEqual(users, [
      { id: a, issuer: "https://id.test", subject: "ann", github_login: "ann", role: "owner" },
      { id: b, issuer: "https://id.test", subject: "bo", github_login: null, role: "owner" },
    ]);
    assert.deepEqual((await pool.query(`select created_by from override`)).rows, [{ created_by: a }]);
    assert.equal((await pool.query(`select to_regprocedure('factory_rekey_user(text, text, text)') as fn`)).rows[0].fn, null);
  });

  test("seed-owner's replaces= folds a provider-only user into a user already seeded with the new issuer", async () => {
    const old = await oldUser("google", "g-1", "ann");
    const kept = (await pool.query<{ id: string }>(
      `insert into "user" (issuer, subject, role) values ('https://id.test', 'ann', 'viewer') returning id`,
    )).rows[0].id;
    await pool.query(`insert into override (scope, kind, value, reason, created_by) values ('factory', 'pause', 'true', 'r', $1)`, [old]);
    const env = { FACTORY_DB_URI: url } as NodeJS.ProcessEnv;
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=ann", "replaces=google:g-1"], env), 0);
    assert.equal((await pool.query(`select 1 from schema_migrations where name like '025%'`)).rowCount, 1);
    assert.deepEqual((await pool.query(`select id, github_login, role, product_owner from "user"`)).rows, [
      { id: kept, github_login: "ann", role: "owner", product_owner: true },
    ]);
    assert.deepEqual((await pool.query(`select created_by from override`)).rows, [{ created_by: kept }]);
  });

  test("seed-owner's replaces= keeps a viewer a viewer, and a fold keeps the higher role", async () => {
    await oldUser("google", "g-1", null, "viewer", false);
    await oldUser("google", "g-2", null, "operator", false);
    await pool.query(`insert into "user" (issuer, subject, role) values ('https://id.test', 'bo', 'viewer')`);
    const env = { FACTORY_DB_URI: url } as NodeJS.ProcessEnv;
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=ann", "replaces=google:g-1"], env), 1);
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=bo", "replaces=google:g-2"], env), 0);
    assert.deepEqual((await pool.query(`select subject, role, product_owner from "user" order by subject`)).rows, [
      { subject: "ann", role: "viewer", product_owner: false },
      { subject: "bo", role: "operator", product_owner: false },
    ]);
  });

  test("seed-owner's replaces= refuses a user it doesn't know and seeds nothing", async () => {
    await oldUser("google", "g-1", null);
    const env = { FACTORY_DB_URI: url } as NodeJS.ProcessEnv;
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=x", "replaces=google:nobody"], env), 1);
    assert.equal((await pool.query(`select 1 from "user" where subject = 'x'`)).rowCount, 0);
  });

  test("after 025, seed-owner's replaces= says there is nothing left to replace", async () => {
    await migrate(pool, LOCAL);
    const env = { FACTORY_DB_URI: url } as NodeJS.ProcessEnv;
    assert.equal(await main(["seed-owner", "issuer=https://id.test", "subject=x", "replaces=google:g-1"], env), 1);
    assert.equal((await pool.query(`select 1 from "user" where subject = 'x'`)).rowCount, 0);
  });
});
