import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { migrate } from "./db.ts";
import { main } from "./migrate-cli.ts";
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
  const oldUser = async (kind: string, subject: string, login: string | null) =>
    (await pool.query<{ id: string }>(
      `insert into "user" values (gen_random_uuid(), $1, $2, null, null, $3, 'owner', true, null, now(), null) returning id`,
      [kind, subject, login],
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
    await pool.query(`insert into "user" (provider, subject, email, role) values ('google', 'g-1', 'ann@example.com', 'viewer')`);
    await pool.query(`insert into "user" (provider, subject, role) values ('google', 'g-2', 'operator')`);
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
