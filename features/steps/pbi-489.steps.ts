// Step definitions for features/pbi-489-human-event-keeps-actor-name-after-fold.feature.
// The dev owner's database, migrate run locally, "it exits {int}", "no dev owner exists", "deleting the dev owner will
// fail" and "the user the factory knows as {string} is the realm's test owner" are PBI 282's, 171's and 89's steps.
// They run on a database of the scenario's own (PBI 8's ownDb), and so do this file's.
//
// "A database that migrate set up before this change" is that database with PBI 282's earlier migrations and no user.
// A user known only by a provider is written by position, in the column order those migrations give "user": id, the
// sign-in kind, subject, tenant_id, email, github_login, role, product_owner, added_by, added_at, issuer. So nothing
// here names the column PBI 282 dropped, which PBI 282's search of the test harness would find. A user seeded with an
// issuer is an owner, as seed-owner makes one. The seed-owner step (PBI 89) runs on the scenario's database.
//
// What a user did is written as the factory writes it, through appendEvent: a setting change is a `setting` event
// with no item; a rule approval is a `rule_change_approved` event whose hash is that of the rule changes the item's
// readiness check read; a feature change decision is a `decision` event about the feature change. Each names its
// actor by the user's id, as every human event does.
//
// "The activity log shows that ..." is PBI 175's step, which reads the Activity page from an API on the scenario's
// database. The item page is the API's itemDetail(): its rule changes' approval
// and its feature change decision, as Run detail shows them. "I note every event row" reads every column of every
// event row, which the Then compares after migrate.
//
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type pg from "pg";
import { itemDetail } from "../../src/api/items.ts";
import { FEATURE_CHANGE } from "../../src/control/decisions.ts";
import { ruleChangesHash } from "../../src/gate/rule-changes.ts";
import { appendEvent } from "../../src/store/events.ts";
import { RULE_CHANGE_APPROVED, type RuleChange } from "../../src/store/rule-changes.ts";
import { ctx as p171 } from "./pbi-171.steps.ts";
import { devId, schemaBefore } from "./pbi-282.steps.ts";
import { long, need, ownDb, testDb } from "./pbi-8.steps.ts";

/** The rule changes item "Rules"' readiness check read, which the approval approves. */
const RULES: RuleChange[] = [{ place: { kind: "spec", section: "§6" }, before: "The owner signs off.", after: "The product owner signs off." }];

type Ctx = {
  /** Each user set up here, by its subject. */
  users: Map<string, string>;
  /** The older dev owner's row id. */
  olderDevId?: string;
  items: Map<string, string>;
  /** Every event row, as "I note every event row" read it. */
  noted?: unknown[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi489?: Ctx };
  w.pbi489 ??= { users: new Map(), items: new Map() };
  return w.pbi489;
}

const poolOf = (world: object): pg.Pool => ownDb(world)?.pool ?? need().pool;

function userId(world: object, subject: string): string {
  const id = ctx(world).users.get(subject);
  assert.ok(id, `no user "${subject}" was set up`);
  return id;
}

function olderDevId(world: object): string {
  const id = ctx(world).olderDevId;
  assert.ok(id, "no older dev owner was set up");
  return id;
}

/** An item of the scenario's database, with a source and an open run. Item "Rules" holds the rule changes its readiness check read. */
async function item(world: object, title: string): Promise<string> {
  const c = ctx(world);
  const found = c.items.get(title);
  if (found) return found;
  const pool = poolOf(world);
  const source = await pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  const made = await pool.query<{ id: string }>(
    "insert into item (source_id, external_id, title, state) values ($1, $2, $3, 'Eligible') returning id", [source.rows[0].id, String(c.items.size + 1), title]);
  const id = made.rows[0].id;
  await pool.query("insert into run (item_id, run_number, next_stage) values ($1, 1, 'red')", [id]);
  c.items.set(title, id);
  return id;
}

async function changedReviewCapacity(world: object, actorId: string, from: string, to: string): Promise<void> {
  await appendEvent(poolOf(world) as unknown as pg.ClientBase, {
    actor: "human", actorId, itemId: null, kind: "setting", payload: { setting: "review capacity", from, to, reason: "the queue is long" },
  });
}

async function approvedRuleChanges(world: object, actorId: string, title: string): Promise<void> {
  const id = await item(world, title);
  const pool = poolOf(world);
  await pool.query("update item set rule_changes = $2 where id = $1", [id, JSON.stringify(RULES)]);
  await appendEvent(pool as unknown as pg.ClientBase, {
    actor: "human", actorId, itemId: id, kind: RULE_CHANGE_APPROVED, payload: { rulesHash: ruleChangesHash(RULES), changes: RULES },
  });
}

async function decidedFeatureChange(world: object, actorId: string, title: string, kind: "approve" | "changes"): Promise<void> {
  const id = await item(world, title);
  await appendEvent(poolOf(world) as unknown as pg.ClientBase, {
    actor: "human", actorId, itemId: id, kind: "decision",
    payload: { about: FEATURE_CHANGE, kind, via: "dashboard", text: kind === "approve" ? "" : "Keep the old totals." },
  });
}

async function everyEvent(world: object): Promise<unknown[]> {
  return (await poolOf(world).query("select id, at, actor, actor_id, item_id, kind, payload from event order by id")).rows;
}

async function page(world: object, title: string) {
  const id = ctx(world).items.get(title);
  assert.ok(id, `no item "${title}" was set up`);
  const detail = await itemDetail(poolOf(world), id, false, new Date());
  assert.ok(detail, `the item page of item "${title}" found no item`);
  return detail;
}

After({ tags: "@pbi-489", ...long }, async function () {
  // PBI 171's and PBI 282's Afters run only for their own scenarios, so the fake Keycloak and the database are closed here.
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

Given("a database that migrate set up before this change", long, async function () {
  await schemaBefore(this);
});

Given("an older second dev owner holds the GitHub login {string}", async function (login: string) {
  const r = await poolOf(this).query<{ id: string }>(
    `insert into "user" values (gen_random_uuid(), 'dev', $1, null, null, $1, 'owner', true, null, now() - interval '1 day', null) returning id`, [login]);
  ctx(this).olderDevId = r.rows[0].id;
});

async function providerOnly(world: object, kind: string, subject: string, email: string | null, login: string | null): Promise<void> {
  const r = await poolOf(world).query<{ id: string }>(
    `insert into "user" values (gen_random_uuid(), $1, $2, null, $3, $4, 'operator', false, null, now(), null) returning id`, [kind, subject, email, login]);
  ctx(world).users.set(subject, r.rows[0].id);
}

async function seeded(world: object, issuer: string, subject: string, email: string | null, login: string | null): Promise<void> {
  const r = await poolOf(world).query<{ id: string }>(
    `insert into "user" (issuer, subject, email, github_login, role) values ($1, $2, $3, $4, 'owner') returning id`, [issuer, subject, email, login]);
  ctx(world).users.set(subject, r.rows[0].id);
}

Given("a user known only by provider {string} and subject {string} holds the GitHub login {string}", async function (kind: string, subject: string, login: string) {
  await providerOnly(this, kind, subject, null, login);
});

Given("a user known only by provider {string} and subject {string} has the email {string} and no GitHub login", async function (kind: string, subject: string, email: string) {
  await providerOnly(this, kind, subject, email, null);
});

Given("a user seeded with issuer {string} and subject {string} holds the GitHub login {string}", async function (issuer: string, subject: string, login: string) {
  await seeded(this, issuer, subject, null, login);
});

Given("a user seeded with issuer {string} and subject {string} has no GitHub login", async function (issuer: string, subject: string) {
  await seeded(this, issuer, subject, null, null);
});

Given("a user seeded with issuer {string} and subject {string} has no email and no GitHub login", async function (issuer: string, subject: string) {
  await seeded(this, issuer, subject, null, null);
});

// ---- what each user did ----

Given("the dev owner changed review capacity from {string} to {string}", async function (from: string, to: string) {
  await changedReviewCapacity(this, devId(this), from, to);
});

Given("the dev owner approved the rule changes of item {string}", async function (title: string) {
  await approvedRuleChanges(this, devId(this), title);
});

Given("the dev owner approved the feature change request on item {string}", async function (title: string) {
  await decidedFeatureChange(this, devId(this), title, "approve");
});

Given("the dev owner asked for changes to the feature change request on item {string}", async function (title: string) {
  await decidedFeatureChange(this, devId(this), title, "changes");
});

Given("the older dev owner approved the rule changes of item {string}", async function (title: string) {
  await approvedRuleChanges(this, olderDevId(this), title);
});

Given("the older dev owner approved the feature change request on item {string}", async function (title: string) {
  await decidedFeatureChange(this, olderDevId(this), title, "approve");
});

Given("the provider-only user {string} changed review capacity from {string} to {string}", async function (subject: string, from: string, to: string) {
  await changedReviewCapacity(this, userId(this, subject), from, to);
});

Given("the provider-only user {string} approved the rule changes of item {string}", async function (subject: string, title: string) {
  await approvedRuleChanges(this, userId(this, subject), title);
});

Given("the provider-only user {string} approved the feature change request on item {string}", async function (subject: string, title: string) {
  await decidedFeatureChange(this, userId(this, subject), title, "approve");
});

Given("the provider-only user {string} asked for changes to the feature change request on item {string}", async function (subject: string, title: string) {
  await decidedFeatureChange(this, userId(this, subject), title, "changes");
});

Given("I note every event row", async function () {
  ctx(this).noted = await everyEvent(this);
});

// ---- Then ----

Then("the item page of item {string} says {string} approved the rule change", async function (title: string, by: string) {
  const r = (await page(this, title)).ruleChanges;
  assert.ok(r, `the item page of item "${title}" shows no rule changes`);
  assert.ok(r.approval, `the item page of item "${title}" shows no approval of its rule changes`);
  assert.equal(r.approval.by, by, `the item page of item "${title}" says ${r.approval.by} approved the rule change`);
});

async function decision(world: object, title: string, kind: "approve" | "changes", by: string): Promise<void> {
  const d = (await page(world, title)).featureChangeDecision;
  assert.ok(d, `the item page of item "${title}" shows no decision on its feature change request`);
  assert.deepEqual({ kind: d.kind, by: d.by }, { kind, by }, `the item page of item "${title}" shows the wrong decision or decider`);
}

Then("the feature change request on item {string} is recorded as approved by {string}", async function (title: string, by: string) {
  await decision(this, title, "approve", by);
});

Then("the feature change request on item {string} is recorded as turned down by {string}", async function (title: string, by: string) {
  await decision(this, title, "changes", by);
});

Then("the user seeded with subject {string} holds the GitHub login {string}", async function (subject: string, login: string) {
  const rows = (await poolOf(this).query(`select github_login from "user" where id = $1`, [userId(this, subject)])).rows;
  assert.deepEqual(rows, [{ github_login: login }]);
});

Then("every event row is exactly as noted, and no event row was added or removed", async function () {
  const noted = ctx(this).noted;
  assert.ok(noted, "no event rows were noted");
  assert.deepEqual(await everyEvent(this), noted);
});
