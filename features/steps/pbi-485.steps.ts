// Step definitions for features/pbi-485-local-test-owner-is-product-owner.feature.
// - Migrate runs through PBI 171's runMigrate: src/store/migrate-cli.ts as a child process, as Aspire's `migrate`
//   resource runs it locally (FACTORY_ENV=local), on PBI 4's shared test database, with PBI 171's dead or fake Keycloak.
//   "It exits {int}" and "the migrate job runs seed-owner with" are PBI 89's steps, "no Keycloak is answering" and
//   "Keycloak answers on a port other than 7430" PBI 171's, "the realm's test owner is an owner and a product owner"
//   PBI 282's.
// - "Migrate runs as it does when published" runs the same migrate-cli.ts as the migrate job does: no FACTORY_ENV, no
//   FACTORY_DEV_LOGIN and no Keycloak.
// - The dashboard is PBI 19's: its "an item waits for sign-off on scenarios at" starts the split services, with the
//   test sign-in provider standing in for the local realm, and its Thens read the item. The realm's test owner signs in
//   there with the subject the realm import gives it. Migrate seeded that owner under the realm's issuer, so signing in
//   first moves the seeded row, as migrate left it, under the provider's issuer. Nothing else about the row changes, so
//   whether the API lets them sign off is whatever migrate made them.
// - "The AppHost is published" reads the AppHost's wiring as `aspire publish` would, against PBI 84's stand-in for
//   Aspire, which records the environment each resource is given.
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PINNED_KEYCLOAK } from "../../src/store/keycloak-owner.ts";
import { ctx as p171, realm, runMigrate, testOwner } from "./pbi-171.steps.ts";
import { ctx as p19, signIn, viaBff } from "./pbi-19.steps.ts";
import { readWiring, type Wiring } from "./pbi-84.steps.ts";
import { ctx as migrateCtx } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const repo = process.cwd();
const ISSUER = "https://id.example.com/realms/factory";

type Ctx = { wiring?: Wiring; error?: string };

function ctx(world: object): Ctx {
  const w = world as { pbi485?: Ctx };
  w.pbi485 ??= {};
  return w.pbi485;
}

const pool = () => need().pool;
const localIssuer = () => `${PINNED_KEYCLOAK}/realms/${realm().realm}`;

Before({ tags: "@pbi-485 and @db", ...long }, async function () {
  const d = await testDb();
  if (d) await d.pool.query('truncate item, backlog_source, repo, "user", session cascade');
});

After({ tags: "@pbi-485", ...long }, async function () {
  // PBI 171's and PBI 19's Afters run only for their own scenarios, so what this scenario started of theirs stops here.
  const k = p171(this);
  if (k.fake) {
    k.fake.closeAllConnections();
    await new Promise<void>((resolve) => k.fake!.close(() => resolve()));
  }
  await p19(this).dash?.stop();
});

// ---- Given ----

Given("migrate has run locally with no dev login and pinned ports", long, async function () {
  await runMigrate(this, null, "pinned");
});

Given("migrate has run locally with no dev login and pinned ports again", long, async function () {
  await runMigrate(this, null, "pinned");
});

Given("the realm's test owner is an owner but not a product owner", async function () {
  // As migrate left it before this change: an owner, keyed on the realm's issuer, with no product owner.
  await pool().query(
    `insert into "user" (issuer, subject, role, product_owner) values ($1, $2, 'owner', false)
     on conflict on constraint user_issuer_subject do update set role = 'owner', product_owner = false`,
    [localIssuer(), testOwner().id],
  );
});

Given("the realm's test owner is signed in to the dashboard", long, async function () {
  const dash = p19(this).dash;
  assert.ok(dash, "no dashboard is running: no item waits for sign-off");
  const subject = testOwner().id;
  await pool().query(`update "user" set issuer = $1 where issuer = $2 and subject = $3`, [dash.provider.issuer, localIssuer(), subject]);
  await signIn(dash, subject);
});

Given("a database where the owner {string} is an owner but not a product owner", async function (subject: string) {
  await pool().query(`insert into "user" (issuer, subject, role, product_owner) values ($1, $2, 'owner', false)`, [ISSUER, subject]);
});

// ---- When ----

When("migrate runs locally with no dev login and floating ports", long, async function () {
  await runMigrate(this, null, "floating");
});

When("the realm's test owner approves the sign-off with the dashboard button", long, async function () {
  const c = p19(this);
  assert.ok(c.dash && c.itemId, "no item waits for sign-off");
  const b = c.dash.browsers.get(testOwner().id);
  assert.ok(b, "the realm's test owner isn't signed in to the dashboard");
  const r = await viaBff(c.dash, b, "POST", `/bff/v1/items/${c.itemId}/decisions`, { kind: "approve", text: "" });
  c.status = r.status;
  c.page = r.body;
});

When("migrate runs as it does when published, with no local mode and no dev login", long, async function () {
  const db = (await testDb()) as unknown as { url: string };
  migrateCtx(this).started = spawnSync(process.execPath, ["src/store/migrate-cli.ts"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      FACTORY_DB_URI: db.url,
      // A file that doesn't exist, so migrate adds no backlog sources.
      FACTORY_SOURCES: join(repo, "features", "fixtures", "pbi-171-no-such-sources.yml"),
    },
  });
});

When("the AppHost is published", long, function () {
  const c = ctx(this);
  try {
    c.wiring = readWiring(false, false);
  } catch (e) {
    c.error = (e as Error).message;
  }
});

// ---- Then ----

Then("the realm's test owner from the issuer Keycloak named is an owner and a product owner", async function () {
  const issuer = p171(this).namedIssuer;
  assert.ok(issuer, "no Keycloak named an issuer");
  const rows = (await pool().query(`select role, product_owner from "user" where issuer = $1 and subject = $2`, [issuer, testOwner().id])).rows;
  assert.deepEqual(rows, [{ role: "owner", product_owner: true }], `the realm's test owner from ${issuer} is ${JSON.stringify(rows)}`);
});

Then("the approval is accepted", function () {
  const c = p19(this);
  assert.ok(c.status !== undefined, "no approval was sent");
  assert.ok(c.status >= 200 && c.status < 300, `the approval answered ${c.status}: ${c.page}`);
});

async function ownerNotProductOwner(subject: string): Promise<void> {
  const rows = (await pool().query(`select role, product_owner from "user" where subject = $1`, [subject])).rows;
  assert.deepEqual(rows, [{ role: "owner", product_owner: false }], `the user "${subject}" is ${JSON.stringify(rows)}`);
}

Then("the user {string} is still an owner but not a product owner", async function (subject: string) {
  await ownerNotProductOwner(subject);
});

Then("the user {string} is an owner but not a product owner", async function (subject: string) {
  await ownerNotProductOwner(subject);
});

Then("no user is a product owner", async function () {
  const rows = (await pool().query(`select issuer, subject from "user" where product_owner`)).rows;
  assert.deepEqual(rows, [], `these users are product owners: ${JSON.stringify(rows)}`);
});

function migrateEnv(world: object): Record<string, string> {
  const c = ctx(world);
  assert.ok(c.wiring, `the AppHost's wiring wasn't read: ${c.error ?? "no When ran"}`);
  const migrate = c.wiring.resources.find((r) => r.name === "migrate");
  assert.ok(migrate, "the published AppHost has no migrate");
  return migrate.env;
}

Then("the migrate it publishes has no local mode", function () {
  const env = migrateEnv(this);
  assert.equal(env.FACTORY_ENV, undefined, `the published migrate is given FACTORY_ENV=${env.FACTORY_ENV}`);
});

Then("the migrate it publishes has no dev login", function () {
  const env = migrateEnv(this);
  assert.equal(env.FACTORY_DEV_LOGIN, undefined, `the published migrate is given FACTORY_DEV_LOGIN=${env.FACTORY_DEV_LOGIN}`);
});
