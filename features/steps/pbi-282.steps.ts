// Step definitions for features/pbi-282-dev-owner-onto-keycloak-owner.feature.
// Migrate runs through PBI 171's steps: src/store/migrate-cli.ts as a child process, as Aspire's `migrate` resource runs
// it locally, with PBI 171's dead or fake Keycloak. "It exits {int}" and the seed-owner steps are PBI 89's.
//
// "A database that migrate set up locally before this change" is a new database of the scenario's own in the shared
// test server (PBI 8's ownDb), which PBI 171's migrate steps and Thens then use. It holds the migrations as they were
// at this item's lock commit, recorded as migrate records them, so migrate later adds only this item's, and the two
// owners the migrate of that time left: the dev owner, keyed on the dev login, which holds that login as its GitHub
// login, and the realm's test owner, keyed on the realm's issuer and subject, with no GitHub login. The dev owner's row
// is written by position, in the column order those migrations give the "user" table, so nothing here names the column
// this item drops. "Migrate runs on an empty database" makes a new, empty database of the scenario's own too. Every
// other scenario runs on the shared database, emptied before it.
//
// The dev owner is known here by its row's id, read as it's set up. "No dev owner exists" means that row is gone and no
// user lacks an issuer. "Deleting the dev owner will fail" puts a trigger on "user" that raises on deleting that row.
//
// The /approve comment goes through the real handleWebhook and the worker's workOutbox, against a fake board. The
// changes-requested review goes through PBI 12's poller harness and PBI 181's item in review.
//
// The search for a user's provider reads the factory's code (src, web/src, aspire-apphost), its scripts and its test
// harness (features/steps, features/support) for the ways code names that column or the seed-owner word: in a column
// list, a comparison, an object key, a member access or `provider=`. The OIDC sign-in provider the BFF talks to is
// named differently, so it isn't counted. This file holds the search's own patterns, so it's left out of the search.
//
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import pg from "pg";
import { fakeBacklog, fakeRepoHost } from "../../src/adapters/fake.ts";
import type { FactoryWebhookEvent } from "../../src/adapters/types.ts";
import { PINNED_KEYCLOAK } from "../../src/store/keycloak-owner.ts";
import { handleWebhook } from "../../src/watcher/webhook.ts";
import { workOutbox } from "../../src/worker/outbox.ts";
import { ctx as p171, fakeKeycloak, realm, testOwner } from "./pbi-171.steps.ts";
import { holdItem, prOf } from "./pbi-181.steps.ts";
import { ctx as pollCtx, poll, polled, setup as pollSetup, stateOf } from "./pbi-12.steps.ts";
import { ctx as migrateCtx } from "./pbi-89.steps.ts";
import { long, need, ownDb, testDb, type OwnDb } from "./pbi-8.steps.ts";

const repo = process.cwd();
const MIGRATIONS = join(repo, "db", "migrations");
/** The migrations as they were at this item's lock commit, af93711: the schema migrate set up before this change. */
const BEFORE = [
  "001_init.sql", "002_item_blocked_by.sql", "003_cell_api.sql", "003_item_readiness_item_hash.sql", "004_user_github_login_ci.sql",
  "005_stage_run_message.sql", "006_event_at.sql", "007_additive_schema.sql", "008_item_repo.sql", "008_readiness_check.sql",
  "009_item_split.sql", "010_scenario_notes.sql", "011_item_issue_created_at.sql", "011_stage_run_restates.sql", "012_cell_image.sql",
  "012_close_orphaned_attempts.sql", "012_item_split_state.sql", "012_question_base_failure.sql", "013_main_break.sql",
  "013_question_closed_note.sql", "013_split_child.sql", "014_stage_run_ci_failure.sql", "015_item_board_priority.sql",
  "016_outbox_cutover.sql", "016_override_cleared_cause.sql", "016_readiness_check_verdict.sql", "017_outbox_effect.sql",
  "018_ci_rerun.sql", "018_item_bug_label.sql", "019_item_rule_changes.sql", "019_stage_run_retry_carry.sql",
  "020_feature_change_request.sql", "021_effort.sql", "022_feature_change_reminders.sql", "023_item_rewrite.sql",
  "023_run_issue_body.sql", "024_run_features_missing.sql",
];
const WEBHOOK_SECRET = "pbi-282-webhook-secret";
const REPO = "acme/totals";
const REVIEW_REPO = "acme/widgets";

type Item = { id: string; ext: string; runId: string };
type Ctx = {
  /** The dev owner's row id, as the database before this change held it. */
  devId?: string;
  /** The user "exactly one user holds the GitHub login, ignoring case" found. */
  holder?: string;
  items: Map<string, Item>;
  /** The overrides the dev owner set and cleared. */
  overrides?: { set: string; cleared: string };
  rewriteId?: string;
  questionId?: string;
  board?: ReturnType<typeof fakeBacklog>;
  sourceId?: string;
  /** What went wrong delivering the comment or working the outbox, which the Thens report. */
  error?: unknown;
  /** Each line of code the search found naming a user's provider. */
  found?: string[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi282?: Ctx };
  w.pbi282 ??= { items: new Map() };
  return w.pbi282;
}

const poolOf = (world: object) => ownDb(world)?.pool ?? need().pool;
const localIssuer = () => `${PINNED_KEYCLOAK}/realms/${realm().realm}`;

/** A new, empty database in the shared test server, which the scenario's migrate steps and Thens use from here on. */
export async function freshDatabase(world: object): Promise<OwnDb> {
  const d = await testDb();
  assert.ok(d, "src/store/test-db.ts doesn't exist");
  const base = (d as unknown as { url: string }).url;
  const name = `pbi282_${Math.random().toString(36).slice(2, 10)}`;
  await d.pool.query(`create database ${name}`);
  // The url may name a socket directory in its query, which WHATWG URL can't parse, so only the database name is swapped.
  const [path, query] = base.split("?");
  const url = `${path.slice(0, path.lastIndexOf("/"))}/${name}${query ? `?${query}` : ""}`;
  const pool = new pg.Pool({ connectionString: url });
  // After's forced drop can reach a client pool.end() hasn't closed yet (issue #88); that admin shutdown is expected.
  pool.on("error", (e: Error & { code?: string }) => {
    if (e.code !== "57P01") throw e;
  });
  const own = { name, url, pool };
  (world as { ownDb?: OwnDb }).ownDb = own;
  return own;
}

/**
 * A new database of the scenario's own holding the migrations as they were at this item's lock commit, recorded as
 * migrate records them, and no user. PBI 489 sets up its provider-only users on it.
 */
export async function schemaBefore(world: object): Promise<pg.Pool> {
  const { pool } = await freshDatabase(world);
  await pool.query("create table schema_migrations (name text primary key, applied_at timestamptz not null default now())");
  for (const name of BEFORE) {
    await pool.query(readFileSync(join(MIGRATIONS, name), "utf8"));
    await pool.query("insert into schema_migrations (name) values ($1)", [name]);
  }
  return pool;
}

/** The database migrate run locally left before this change: its migrations, the dev owner and the realm's test owner. */
async function before(world: object, devLogin: string, issuer: string): Promise<void> {
  const pool = await schemaBefore(world);
  // The dev owner, as migrate's upsert of FACTORY_DEV_LOGIN wrote it. By position: id, the sign-in kind ('dev'),
  // subject, tenant_id, email, github_login, role, product_owner, added_by, added_at, issuer.
  const dev = await pool.query<{ id: string }>(
    `insert into "user" values (gen_random_uuid(), 'dev', $1, null, null, $1, 'owner', true, null, now(), null) returning id`, [devLogin]);
  ctx(world).devId = dev.rows[0].id;
  // The realm's test owner, as migrate's seed-owner of the realm's issuer and subject wrote it.
  await pool.query(`insert into "user" (issuer, subject, role) values ($1, $2, 'owner')`, [issuer, testOwner().id]);
}

async function keycloakOwnerId(world: object, issuer = localIssuer()): Promise<string | undefined> {
  return (await poolOf(world).query<{ id: string }>(`select id from "user" where issuer = $1 and subject = $2`, [issuer, testOwner().id])).rows[0]?.id;
}

export function devId(world: object): string {
  const id = ctx(world).devId;
  assert.ok(id, "no dev owner was set up");
  return id;
}

/** An item of the scenario's own database, with a source and an open run. */
async function ownItem(world: object, title: string): Promise<Item> {
  const c = ctx(world);
  const found = c.items.get(title);
  if (found) return found;
  const pool = poolOf(world);
  const source = await pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  const ext = String(c.items.size + 1);
  const item = await pool.query<{ id: string }>(
    "insert into item (source_id, external_id, title, state) values ($1, $2, $3, 'Queued') returning id", [source.rows[0].id, ext, title]);
  const run = await pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'red') returning id", [item.rows[0].id]);
  const made = { id: item.rows[0].id, ext, runId: run.rows[0].id };
  c.items.set(title, made);
  return made;
}

function item(world: object, title: string): Item {
  const found = ctx(world).items.get(title);
  assert.ok(found, `no item "${title}" was set up`);
  return found;
}

Before({ tags: "@pbi-282 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
});

After({ tags: "@pbi-282", ...long }, async function () {
  // PBI 171's After runs only for its own scenarios, so the fake Keycloak it started for this one is closed here.
  const k = p171(this);
  if (k.fake) {
    k.fake.closeAllConnections();
    await new Promise<void>((resolve) => k.fake!.close(() => resolve()));
  }
  const own = ownDb(this);
  if (own) {
    await own.pool.end().catch(() => undefined);
    await (await testDb())?.pool.query(`drop database if exists ${own.name} with (force)`);
  }
});

// ---- the database before this change ----

Given("a database that migrate set up locally before this change, with the dev login {string} and pinned ports", long, async function (login: string) {
  await before(this, login, localIssuer());
});

Given("a database that migrate set up locally before this change, with the dev login {string}", long, async function (login: string) {
  // Under floating ports migrate seeded the test owner on the issuer the running Keycloak named, so that Keycloak
  // starts here, and PBI 171's "Keycloak answers on a port other than 7430" keeps it.
  const k = p171(this);
  await fakeKeycloak(k);
  await before(this, login, k.namedIssuer!);
});

Given("the dev owner holds the GitHub login {string} and the realm's test owner has none", async function (login: string) {
  const pool = poolOf(this);
  await pool.query(`update "user" set github_login = null where issuer = $1 and subject = $2`, [localIssuer(), testOwner().id]);
  await pool.query(`update "user" set github_login = $2 where id = $1`, [devId(this), login]);
});

Given("the dev owner signed off the scenarios of item {string}", async function (title: string) {
  const i = await ownItem(this, title);
  await poolOf(this).query("update run set signed_off_by = $2, signed_off_at = now(), features_lock_sha = 'l1', scenarios_sha = 'l1' where id = $1", [i.runId, devId(this)]);
});

Given("the dev owner answered a question on item {string}", async function (title: string) {
  const i = await ownItem(this, title);
  const q = await poolOf(this).query<{ id: string }>(
    `insert into question (item_id, kind, body, answer, answered_by, answered_at) values ($1, 'needs_input', 'Which currency?', 'Euros', $2, now()) returning id`,
    [i.id, devId(this)]);
  ctx(this).questionId = q.rows[0].id;
});

Given("the dev owner set an override and cleared another", async function () {
  const pool = poolOf(this);
  const set = await pool.query<{ id: string }>(
    `insert into override (scope, kind, value, reason, created_by) values ('factory', 'pause', 'true', 'a quiet weekend', $1) returning id`, [devId(this)]);
  const cleared = await pool.query<{ id: string }>(
    `insert into override (scope, kind, value, reason, created_by, cleared_at, cleared_by) values ('factory', 'wip', '2', 'a busy week', null, now(), $1) returning id`,
    [devId(this)]);
  ctx(this).overrides = { set: set.rows[0].id, cleared: cleared.rows[0].id };
});

Given("the dev owner accepted a proposed rewrite of item {string}", async function (title: string) {
  const i = await ownItem(this, title);
  const r = await poolOf(this).query<{ id: string }>(
    `insert into item_rewrite (item_id, text_hash, body, current, accepted_at, accepted_by) values ($1, 'h1', 'A clearer body', 'The body', now(), $2) returning id`,
    [i.id, devId(this)]);
  ctx(this).rewriteId = r.rows[0].id;
});

Given("the dev owner added the user {string} as an operator", async function (login: string) {
  await poolOf(this).query(
    `insert into "user" (issuer, subject, github_login, role, added_by) values ($1, $2, $2, 'operator', $3)`, [localIssuer(), login, devId(this)]);
});

Given("deleting the dev owner will fail", async function () {
  await poolOf(this).query(`
    create function pbi282_keep_dev_owner() returns trigger language plpgsql as $$
    begin
      raise exception 'the scenario keeps the dev owner';
    end $$`);
  await poolOf(this).query(
    `create trigger pbi282_keep_dev_owner before delete on "user" for each row when (old.id = '${devId(this)}'::uuid) execute function pbi282_keep_dev_owner()`);
});

// ---- an empty database ----

When("migrate runs on an empty database", long, async function () {
  const own = await freshDatabase(this);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    FACTORY_DB_URI: own.url,
    // A file that doesn't exist, so migrate adds no backlog sources.
    FACTORY_SOURCES: join(repo, "features", "fixtures", "pbi-282-no-such-sources.yml"),
  };
  migrateCtx(this).started = spawnSync(process.execPath, ["src/store/migrate-cli.ts"], { env, cwd: repo, encoding: "utf8", timeout: 120_000 });
});

// ---- the owner's comment and review on GitHub ----

Given("item {string} waits for scenario sign-off", long, async function (title: string) {
  const c = ctx(this);
  const pool = need().pool;
  c.board = fakeBacklog();
  c.sourceId = (await pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id")).rows[0].id;
  const ext = await c.board.seed({ title, repo: REPO, status: "Sign-off" });
  const i = await pool.query<{ id: string }>("insert into item (source_id, external_id, title, state, repo) values ($1, $2, $3, 'SignOff', $4) returning id",
    [c.sourceId, ext, title, REPO]);
  const run = await pool.query<{ id: string }>(
    "insert into run (item_id, run_number, next_stage, scenarios_sha) values ($1, 1, 'signoff', 's1') returning id", [i.rows[0].id]);
  await pool.query("insert into question (item_id, kind, body, asked_at) values ($1, 'sign_off', 'Sign off the scenarios', now() - interval '1 minute')", [i.rows[0].id]);
  c.items.set(title, { id: i.rows[0].id, ext, runId: run.rows[0].id });
});

When("GitHub delivers a comment {string} by {string} on item {string}'s issue and the worker applies it", long, async function (body: string, login: string, title: string) {
  const c = ctx(this);
  const i = item(this, title);
  const pool = need().pool;
  try {
    const id = randomUUID();
    const raw = Buffer.from(JSON.stringify({ issue: { number: Number(i.ext) }, comment: { id, body }, repository: { full_name: REPO } }));
    const headers = {
      "x-github-delivery": id, "x-github-event": "issue_comment", "content-type": "application/json",
      "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`,
    };
    // Parsing GitHub's payload is the adapter's job, so a stub hands over the comment it names.
    const parse = (): FactoryWebhookEvent => ({ kind: "comment", externalId: i.ext, repo: REPO, login, body, commentId: id });
    await handleWebhook({ pool, secret: WEBHOOK_SECRET, parse }, { headers, rawBody: raw });
    await workOutbox({ pool, backlogFor: () => c.board!.adapter, repoHost: fakeRepoHost() });
  } catch (e) {
    c.error = e;
  }
});

Given("item {string} is in review on PR {int}", long, async function (title: string, n: number) {
  const p = pollCtx(this);
  assert.ok(await pollSetup(p), "the poller's fakes or database aren't available");
  await need().pool.query("insert into repo (host_adapter, url) values ('fake', $1) on conflict do nothing", [`https://github.com/${REVIEW_REPO}`]);
  const ext = await holdItem(this, p, "InReview", n, []);
  p.extIds = [ext];
  p.pr = n;
  const row = (await need().pool.query<{ id: string; run_id: string }>(
    "select i.id, r.id as run_id from item i join run r on r.item_id = i.id where i.source_id = $1 and i.external_id = $2", [p.sourceId, ext])).rows[0];
  ctx(this).items.set(title, { id: row.id, ext, runId: row.run_id });
});

When("{string} requests changes on PR {int}", long, async function (login: string, n: number) {
  prOf(this, n).reviews.push({ state: "changes_requested", submittedAt: new Date().toISOString(), author: login, body: "Please total the refunds too." });
  await poll(pollCtx(this));
});

// ---- the code ----

/** Where the factory's code, its scripts and its test harness live. */
const SEARCHED = ["src", "web/src", "scripts", "aspire-apphost", "features/steps", "features/support"];
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs|sh|ps1)$/;
const SELF = join("features", "steps", "pbi-282.steps.ts");
/** The ways code names a user's provider: the column in SQL, the field in an object, and seed-owner's word. */
const NAMES_PROVIDER = [
  /\(\s*provider\s*,/, // the first column of a column list
  /,\s*provider\s*[,)]/, // a later column of a column list
  /\bselect\s+provider\b/i,
  /\bprovider\s*(=|<>|!=)\s*('|\$\d)/, // compared in SQL
  /\bprovider\s+is\s+(not\s+)?null/i,
  /\bprovider\s*\?*:\s*(null|string|["'`])/, // a field of an object or a type
  /\b(?:v|u|p|row|rows\[\d\]|user|owner)\.provider\b/, // a user row's field; the OIDC test provider is held as c.provider and the like
  /["'`]provider["'`]/,
  /provider=/,
  /\bPROVIDERS\b/,
];

function files(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === "node_modules" || name === "bin" || name === "obj" || name === "dist") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full));
    else if (CODE.test(name)) out.push(full);
  }
  return out;
}

When("I search the factory's code, its scripts and its test harness for a user's provider", function () {
  const found: string[] = (ctx(this).found = []);
  for (const dir of SEARCHED) {
    for (const file of files(join(repo, dir))) {
      const rel = relative(repo, file);
      if (rel === SELF || rel.split(sep).join("/").startsWith("db/migrations/")) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, n) => {
        if (NAMES_PROVIDER.some((p) => p.test(line))) found.push(`${rel}:${n + 1}: ${line.trim()}`);
      });
    }
  }
});

// ---- Then ----

Then("it exits with an error", function () {
  const r = migrateCtx(this).started;
  assert.ok(r, "migrate never ran");
  assert.notEqual(r.status, 0, `migrate exited ${r.status}`);
});

Then("the realm's test owner holds the GitHub login {string}", async function (login: string) {
  const rows = (await poolOf(this).query(`select github_login from "user" where issuer = $1 and subject = $2`, [localIssuer(), testOwner().id])).rows;
  assert.deepEqual(rows, [{ github_login: login }]);
});

Then("the realm's test owner from the issuer Keycloak named holds the GitHub login {string}", async function (login: string) {
  const issuer = p171(this).namedIssuer;
  assert.ok(issuer, "no Keycloak named an issuer");
  const rows = (await poolOf(this).query(`select github_login from "user" where issuer = $1 and subject = $2`, [issuer, testOwner().id])).rows;
  assert.deepEqual(rows, [{ github_login: login }]);
});

Then("the realm's test owner is an owner and a product owner", async function () {
  const rows = (await poolOf(this).query(`select role, product_owner from "user" where issuer = $1 and subject = $2`, [localIssuer(), testOwner().id])).rows;
  assert.deepEqual(rows, [{ role: "owner", product_owner: true }]);
});

Then("no dev owner exists", async function () {
  const pool = poolOf(this);
  const id = ctx(this).devId;
  if (id) assert.equal((await pool.query(`select 1 from "user" where id = $1`, [id])).rowCount, 0, "the dev owner's row is still there");
  const without = (await pool.query(`select subject, github_login from "user" where issuer is null`)).rows;
  assert.deepEqual(without, [], "a user known by no issuer, as the dev owner was, still exists");
});

Then("exactly one user holds the GitHub login {string}", async function (login: string) {
  const r = await poolOf(this).query(`select id from "user" where github_login = $1`, [login]);
  assert.equal(r.rowCount, 1, `users holding ${login}: ${JSON.stringify(r.rows)}`);
});

Then("exactly one user holds the GitHub login {string}, ignoring case", async function (login: string) {
  const r = await poolOf(this).query<{ id: string; github_login: string }>(`select id, github_login from "user" where lower(github_login) = lower($1)`, [login]);
  assert.equal(r.rowCount, 1, `users holding ${login}, ignoring case: ${JSON.stringify(r.rows)}`);
  ctx(this).holder = r.rows[0].id;
});

Then("that user is the realm's test owner", async function () {
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  assert.equal(ctx(this).holder, owner);
});

Then("the dev owner still holds the GitHub login {string} and is an owner and a product owner", async function (login: string) {
  const rows = (await poolOf(this).query(`select github_login, role, product_owner from "user" where id = $1`, [devId(this)])).rows;
  assert.deepEqual(rows, [{ github_login: login, role: "owner", product_owner: true }]);
});

async function signedOffBy(world: object, title: string): Promise<string | null> {
  const r = await poolOf(world).query<{ signed_off_by: string | null }>("select signed_off_by from run where id = $1", [item(world, title).runId]);
  return r.rows[0]?.signed_off_by ?? null;
}

Then("the scenarios of item {string} were signed off by the realm's test owner", async function (title: string) {
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  assert.equal(await signedOffBy(this, title), owner);
});

Then("the scenarios of item {string} were still signed off by the dev owner", async function (title: string) {
  assert.equal(await signedOffBy(this, title), devId(this));
});

Then("the question on item {string} was answered by the realm's test owner", async function (title: string) {
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  const rows = (await poolOf(this).query("select answered_by from question where item_id = $1", [item(this, title).id])).rows;
  assert.deepEqual(rows, [{ answered_by: owner }]);
});

Then("both overrides name the realm's test owner where they named the dev owner", async function () {
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  const o = ctx(this).overrides;
  assert.ok(o, "no overrides were set up");
  const rows = (await poolOf(this).query<{ id: string; created_by: string | null; cleared_by: string | null }>(
    "select id, created_by, cleared_by from override where id = any($1::uuid[])", [[o.set, o.cleared]])).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.deepEqual({ created_by: byId.get(o.set)?.created_by, cleared_by: byId.get(o.set)?.cleared_by }, { created_by: owner, cleared_by: null });
  assert.deepEqual({ created_by: byId.get(o.cleared)?.created_by, cleared_by: byId.get(o.cleared)?.cleared_by }, { created_by: null, cleared_by: owner });
});

Then("the proposed rewrite of item {string} was accepted by the realm's test owner", async function (title: string) {
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  const rows = (await poolOf(this).query("select accepted_by from item_rewrite where item_id = $1", [item(this, title).id])).rows;
  assert.deepEqual(rows, [{ accepted_by: owner }]);
});

Then("the user {string} was added by the realm's test owner", async function (login: string) {
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  const rows = (await poolOf(this).query(`select added_by from "user" where github_login = $1`, [login])).rows;
  assert.deepEqual(rows, [{ added_by: owner }]);
});

Then("the scenarios of item {string} are signed off by the realm's test owner", async function (title: string) {
  assert.equal(ctx(this).error, undefined, `delivering the comment or working the outbox failed: ${String(ctx(this).error)}`);
  const owner = await keycloakOwnerId(this);
  assert.ok(owner, "the realm's test owner doesn't exist");
  assert.equal(await signedOffBy(this, title), owner);
});

Then("no refusal reply is posted on the issue", async function () {
  const c = ctx(this);
  const [i] = [...c.items.values()];
  const comments = await c.board!.comments(i.ext);
  assert.deepEqual(comments.filter((b) => /\bOnly an? /.test(b)), [], `refusals on the issue: ${JSON.stringify(comments)}`);
});

Then("the factory counts the review and sends item {string} back to address it", long, async function (title: string) {
  const p = pollCtx(this);
  polled(p);
  const i = item(this, title);
  assert.equal(await stateOf(p, i.ext), "Queued");
  const run = (await need().pool.query<{ next_stage: string }>("select next_stage from run where id = $1", [i.runId])).rows[0];
  assert.equal(run?.next_stage, "address");
});

Then("the user the factory knows as {string} is the realm's test owner", async function (login: string) {
  const rows = (await poolOf(this).query(`select issuer, subject from "user" where lower(github_login) = lower($1)`, [login])).rows;
  assert.deepEqual(rows, [{ issuer: localIssuer(), subject: testOwner().id }]);
});

Then("the user table has no provider column", async function () {
  const r = await poolOf(this).query(
    `select column_name from information_schema.columns where table_schema = current_schema() and table_name = 'user' and column_name = 'provider'`);
  assert.equal(r.rowCount, 0, "the user table still has a provider column");
});

Then("every user must have an issuer and a subject", async function () {
  const rows = (await poolOf(this).query(
    `select column_name, is_nullable from information_schema.columns
     where table_schema = current_schema() and table_name = 'user' and column_name in ('issuer', 'subject') order by column_name`)).rows;
  assert.deepEqual(rows, [{ column_name: "issuer", is_nullable: "NO" }, { column_name: "subject", is_nullable: "NO" }]);
});

Then("nothing outside the database migrations names it", function () {
  const found = ctx(this).found;
  assert.ok(found, "nothing was searched");
  assert.deepEqual(found, [], `code that names a user's provider:\n${found.join("\n")}`);
});
