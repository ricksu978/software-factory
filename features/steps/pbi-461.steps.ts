// Step definitions for features/pbi-461-non-uuid-id-answers-404.feature.
//
// Every scenario runs PBI 89's control plane, the split services in this process, on PBI 4's test database, with a
// fake board and a map of stored files for the blob store. The owner, who is also a product owner, signs in through the
// BFF, and every route and form is called through it, as the SPA calls them (web/src/api.ts). PBI 89's "the dashboard
// answers {int}" and "the item's sign-off question is answered with" are reused, and read the status and the item these
// steps record in PBI 89's context.
//
// The contract these steps set up, which the code reads:
// - The routes that name an item in their address, as the SPA calls them through the BFF:
//     the item's Run detail               GET  /bff/v1/items/{id}
//     the item's Build transcript file    GET  /bff/v1/blobs/transcripts/{id}/build-1.jsonl
//     the item's Build report file        GET  /bff/v1/blobs/reports/{id}/build-1.ndjson
//     the sign-off and answer form        POST /bff/v1/items/{id}/decisions          { kind, text }
//     the rule change approval form       POST /bff/v1/items/{id}/rule-approval      { ruleChangesHash }
//     the rewrite acceptance form         POST /bff/v1/items/{id}/rewrite-acceptance { rewrite }
//     the feature change decision form    POST /bff/v1/items/{id}/feature-change     { decision, note }
//   and the overrides that name it in their body, each POST /bff/v1/overrides { kind, itemId, reason }.
// - Every form is filled in correctly but for the item's id: a kind its route takes, a reason, a uuid for the proposed
//   rewrite, and so on.
// - The API's pool is wrapped, so every query it or the BFF sends, on the pool or on a client checked out of it, is
//   recorded with its parameters while a When runs. "The database was never asked about" an id means no recorded
//   query names the id in its text or its parameters.
// - The API is given a board to accept rewrites on (PBI 439), as the factory's API has, so the rewrite acceptance form
//   answers an unknown item as the factory does, not with the 503 of an API that can't edit the board.
// - "Changes nothing" is read from the database: the item, run, question, override, event and outbox rows are the same
//   after the When as before it. Nothing goes to the board but through the outbox, so no new outbox row means no
//   comment or board change waits to go to it.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { RewriteDeps } from "../../src/control/rewrite-acceptance.ts";
import { browserOf, signIn, viaBff } from "./pbi-19.steps.ts";
import { ctx as p89, usePool } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const UNKNOWN = "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a";
const OWNER = "pbi461-owner";
const REASON = "pbi-461 reason";

type Call = { method: "GET" | "POST"; path: (id: string) => string; body?: (id: string) => unknown };
type Answer = { name: string; status: number; body: string };
type Snapshot = Record<string, string>;

type Ctx = {
  /** Every query the API and the BFF sent while recording was on, as its text and its parameters. */
  queries: string[];
  recording: boolean;
  /** The known items' external ids, by id. */
  ext: Map<string, string>;
  /** The run the background's item has, and its Build stage's stored files. */
  runId?: string;
  /** What each route or form answered, for the id the When named, and for the unknown item. */
  answers: Answer[];
  unknownAnswers: Answer[];
  /** The id the last When named. */
  id?: string;
  /** The database as it was just before the When. */
  before?: Snapshot;
  /** What the last single call answered. */
  last?: Answer;
};

function ctx(world: object): Ctx {
  const w = world as { pbi461?: Ctx };
  w.pbi461 ??= { queries: [], recording: false, ext: new Map(), answers: [], unknownAnswers: [] };
  return w.pbi461;
}

const pool = () => need().pool;

const override = (kind: string): Call => ({
  method: "POST", path: () => "/bff/v1/overrides", body: (id) => ({ kind, itemId: id, reason: REASON }),
});
const itemForm = (what: string, body: unknown): Call => ({
  method: "POST", path: (id) => `/bff/v1/items/${encodeURIComponent(id)}/${what}`, body: () => body,
});
const OVERRIDES: Record<string, Call> = {
  "hold": override("hold"),
  "unhold": override("unhold"),
  "stop the run": override("stop_run"),
  "re-queue": override("requeue"),
  "start now": override("start_now"),
  "move up": override("move_up"),
  "move down": override("move_down"),
  "unlock scenarios": override("unlock_scenarios"),
};
const ROUTES: Record<string, Call> = {
  "the item's Run detail": { method: "GET", path: (id) => `/bff/v1/items/${encodeURIComponent(id)}` },
  "the item's Build transcript file": { method: "GET", path: (id) => `/bff/v1/blobs/transcripts/${id}/build-1.jsonl` },
  "the item's Build report file": { method: "GET", path: (id) => `/bff/v1/blobs/reports/${id}/build-1.ndjson` },
  "the sign-off and answer form": itemForm("decisions", { kind: "approve", text: "" }),
  "the rule change approval form": itemForm("rule-approval", { ruleChangesHash: "0".repeat(64) }),
  "the rewrite acceptance form": { ...itemForm("rewrite-acceptance", null), body: () => ({ rewrite: randomUUID() }) },
  "the feature change decision form": itemForm("feature-change", { decision: "approve", note: "" }),
  ...Object.fromEntries(Object.entries(OVERRIDES).map(([k, v]) => [`the ${k} override`, v])),
};
const FORMS: Record<string, Call> = {
  "sign off the scenarios": itemForm("decisions", { kind: "approve", text: "" }),
  "ask for changes to the scenarios": itemForm("decisions", { kind: "changes", text: "please cover the empty list" }),
  "answer the item's question": itemForm("decisions", { kind: "answer", text: "use the default" }),
  "approve the item's rule changes": itemForm("rule-approval", { ruleChangesHash: "0".repeat(64) }),
  "accept the item's proposed rewrite": { ...itemForm("rewrite-acceptance", null), body: () => ({ rewrite: randomUUID() }) },
  "approve a feature change request": itemForm("feature-change", { decision: "approve", note: "" }),
  "turn down a feature change request": itemForm("feature-change", { decision: "changes", note: "not this way" }),
  ...OVERRIDES,
};

/** `p` with every query on it, and on each client checked out of it, recorded while `c.recording` is on. */
function spied(p: pg.Pool, c: Ctx): pg.Pool {
  const note = (args: unknown[]) => {
    if (!c.recording) return;
    const [q, params] = args as [unknown, unknown];
    const text = typeof q === "string" ? q : JSON.stringify(q);
    c.queries.push(`${text} ${JSON.stringify(params ?? null)}`);
  };
  const clients = new WeakMap<object, object>();
  const wrapClient = (client: pg.PoolClient) => {
    if (!clients.has(client)) {
      clients.set(client, new Proxy(client, {
        get(t, k) {
          const v = Reflect.get(t, k, t);
          if (k === "query") return (...a: unknown[]) => (note(a), (v as (...a: unknown[]) => unknown).apply(t, a));
          return typeof v === "function" ? v.bind(t) : v;
        },
      }));
    }
    return clients.get(client) as pg.PoolClient;
  };
  return new Proxy(p, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (k === "query") return (...a: unknown[]) => (note(a), (v as (...a: unknown[]) => unknown).apply(t, a));
      if (k === "connect") {
        return (cb?: unknown) => {
          assert.equal(cb, undefined, "a caller checked a client out with a callback, which the spy doesn't follow");
          return (v as () => Promise<pg.PoolClient>).call(t).then(wrapClient);
        };
      }
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

Before({ tags: "@pbi-461", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, outbox, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set usage_paused_until = null, current_wip = 1");
  const c = ctx(this);
  usePool(spied(d.pool, c));
  const world = this;
  const rewrites: RewriteDeps = {
    readBody: async (ext) => (await p89(world).fake!.adapter.getItem(ext))?.body ?? null,
    editBody: async () => {},
    recheck: async () => {},
  };
  (this as { controlRewrites?: RewriteDeps }).controlRewrites = rewrites;
});

After({ tags: "@pbi-461", ...long }, async function () {
  usePool(null);
  // PBI 89 closes its control plane only in its own scenarios.
  await p89(this).close?.();
});

// ---- the background ----

Given("the owner, who is also a product owner, is signed in to the dashboard", long, async function () {
  const c = p89(this);
  assert.ok(c.dash, "the control plane isn't running");
  await pool().query(
    `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://unsigned.test/microsoft', $1, $1, 'owner', true)`, [OWNER],
  );
  c.login = OWNER;
  await signIn(c.dash, OWNER);
});

Given("the factory knows item {string}, which has a finished Build stage with a stored transcript and report", async function (id: string) {
  const c = p89(this);
  const own = ctx(this);
  const ext = await c.fake!.seed({ title: "a known item", repo: "octo/repo", acceptanceCriteria: ["it works"] });
  await pool().query("insert into item (id, source_id, external_id, title, state) values ($1, $2, $3, 'a known item', 'InProgress')", [id, c.sourceId, ext]);
  own.ext.set(id, ext);
  const runId = (await pool().query<{ id: string }>(
    "insert into run (item_id, run_number, next_stage, scenarios_sha) values ($1, 1, 'review', 'abc') returning id", [id],
  )).rows[0].id;
  own.runId = runId;
  const transcript = `transcripts/${runId}/build-1.jsonl`;
  const report = `reports/${runId}/build-1.ndjson`;
  await pool().query(
    `insert into stage_run (run_id, stage_id, attempt, model, status, started_at, ended_at, transcript_ref, report_ref)
     values ($1, 'build', 1, 'claude-opus-5-5', 'passed', now() - interval '10 minutes', now() - interval '2 minutes', $2, $3)`,
    [runId, transcript, report],
  );
  c.blobs!.set(transcript, `{"type":"assistant","message":"built it"}\n`);
  c.blobs!.set(report, `{"testCaseFinished":{}}\n`);
});

Given("item {string} is Queued and not held", async function (id: string) {
  await pool().query("update item set state = 'Queued', held = false where id = $1", [id]);
  await pool().query("update run set ended_at = now(), outcome = 'requeued' where item_id = $1 and ended_at is null", [id]);
  await pool().query("delete from override where target_id = $1", [id]);
});

Given("item {string} is waiting for the owner's sign-off of its scenarios", async function (id: string) {
  // PBI 89's "the item's sign-off question is answered with" reads the item from its context.
  p89(this).itemId = id;
  await pool().query("update item set state = 'SignOff' where id = $1", [id]);
  await pool().query("update run set next_stage = 'sign-off', scenarios_sha = 'abc' where item_id = $1 and ended_at is null", [id]);
  await pool().query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'Are these scenarios right?')", [id]);
});

// ---- calling the routes ----

async function call(world: object, name: string, k: Call, id: string): Promise<Answer> {
  const c = p89(world);
  const b = await browserOf(c.dash!, c.login!);
  const s = await viaBff(c.dash!, b, k.method, k.path(id), k.body?.(id));
  return { name, status: s.status, body: s.body };
}

/** A snapshot of everything a form could change, read straight from the database. */
async function snapshot(): Promise<Snapshot> {
  const tables: Record<string, string> = {
    item: "select * from item order by id",
    run: "select * from run order by id",
    question: "select * from question order by id",
    override: "select * from override order by id",
    event: "select * from event order by id",
    outbox: "select * from outbox order by seq",
  };
  const out: Snapshot = {};
  for (const [name, sql] of Object.entries(tables)) out[name] = JSON.stringify((await pool().query(sql)).rows);
  return out;
}

async function callAll(world: object, calls: [string, Call][], id: string, alsoUnknown: boolean) {
  const own = ctx(world);
  own.id = id;
  own.before = await snapshot();
  own.answers = [];
  own.unknownAnswers = [];
  own.queries = [];
  own.recording = true;
  try {
    for (const [name, k] of calls) own.answers.push(await call(world, name, k, id));
  } finally {
    own.recording = false;
  }
  if (alsoUnknown) for (const [name, k] of calls) own.unknownAnswers.push(await call(world, name, k, UNKNOWN));
}

function pick(table: { raw(): string[][] }, from: Record<string, Call>): [string, Call][] {
  return table.raw().slice(1).map(([name]) => {
    const k = from[name.trim()];
    assert.ok(k, `no route or form "${name}"`);
    return [name.trim(), k];
  });
}

When("the owner calls each of these dashboard routes for the item {string}:", long, async function (id: string, table) {
  await callAll(this, pick(table, ROUTES), id, true);
});

When("the owner sends each of these forms for the item {string}:", long, async function (id: string, table) {
  await callAll(this, pick(table, FORMS), id, false);
});

When("the owner calls every dashboard route and sends every form that names an item, for the item {string}", long, async function (id: string) {
  await callAll(this, [...Object.entries(ROUTES), ...Object.entries(FORMS)], id, false);
});

When("the owner sends a hold override for the item {string} with the reason {string}", long, async function (id: string, reason: string) {
  const own = ctx(this);
  own.id = id;
  own.before = await snapshot();
  own.queries = [];
  own.recording = true;
  try {
    own.last = await call(this, "the hold override", { ...override("hold"), body: () => ({ kind: "hold", itemId: id, reason }) }, id);
  } finally {
    own.recording = false;
  }
  p89(this).status = own.last.status;
});

When("the owner opens the Run detail of item {string}", long, async function (id: string) {
  const own = ctx(this);
  own.last = await call(this, "the item's Run detail", ROUTES["the item's Run detail"], id);
  p89(this).status = own.last.status;
});

When("the owner sends the sign off the scenarios form for item {string}", long, async function (id: string) {
  const own = ctx(this);
  own.last = await call(this, "sign off the scenarios", FORMS["sign off the scenarios"], id);
  p89(this).status = own.last.status;
});

// ---- what they answered ----

const listed = (as: Answer[]) => as.map((a) => `${a.name}: ${a.status} ${a.body.slice(0, 160)}`).join("\n  ");

function allAnswer(world: object, status: number) {
  const as = ctx(world).answers;
  assert.ok(as.length, "nothing was called");
  const off = as.filter((a) => a.status !== status);
  assert.equal(off.length, 0, `these didn't answer ${status}:\n  ${listed(off)}`);
}

Then("every one of those routes answers {int}", function (status: number) {
  allAnswer(this, status);
});

Then("every one of those forms answers {int}", function (status: number) {
  allAnswer(this, status);
});

Then("every one of them answers {int}", function (status: number) {
  allAnswer(this, status);
});

Then("each route's answer has the same status it gives the unknown item {string}", function (unknown: string) {
  const own = ctx(this);
  assert.equal(unknown, UNKNOWN, "the steps call the unknown item the feature names");
  const off = own.answers.flatMap((a, i) => a.status === own.unknownAnswers[i]?.status ? []
    : [{ ...a, body: `${a.body.slice(0, 120)} (the unknown item: ${own.unknownAnswers[i]?.status})` }]);
  assert.equal(off.length, 0, `these answered otherwise than for the unknown item:\n  ${listed(off)}`);
});

Then("no route answered 400 or 500", function () {
  const off = ctx(this).answers.filter((a) => a.status === 400 || a.status === 500);
  assert.equal(off.length, 0, `these answered 400 or 500:\n  ${listed(off)}`);
});

Then("the factory's database was never asked about {string}", function (id: string) {
  const asked = ctx(this).queries.filter((q) => q.includes(id));
  assert.equal(asked.length, 0, `the database was asked about ${id}:\n  ${asked.join("\n  ")}`);
});

Then("the dashboard answers 404, saying there's no such item", function () {
  const last = ctx(this).last;
  assert.ok(last, "nothing was sent");
  assert.equal(last.status, 404, `it answered ${last.status}: ${last.body}`);
  assert.match(last.body, /no such item/i);
});

Then("the dashboard doesn't say the override's kind or reason is wrong", function () {
  const last = ctx(this).last!;
  assert.doesNotMatch(last.body, /kind|reason/i, `the answer speaks of the override's kind or reason: ${last.body}`);
});

// ---- what changed ----

async function unchanged(world: object, tables: string[]) {
  const before = ctx(world).before;
  assert.ok(before, "nothing was sent");
  const after = await snapshot();
  const changed = tables.filter((t) => before[t] !== after[t]);
  assert.deepEqual(changed, [], `these changed: ${changed.map((t) => `${t}\n    before ${before[t]}\n    after  ${after[t]}`).join("\n  ")}`);
}

Then("no override, decision or answer has been recorded", async function () {
  await unchanged(this, ["override", "question", "event"]);
});

Then("no comment or board change is waiting to go to the board", async function () {
  await unchanged(this, ["outbox"]);
});

Then("no item's state or place in the queue has changed", async function () {
  await unchanged(this, ["item"]);
});

Then("item {string} is just as it was", async function (id: string) {
  const before = JSON.parse(ctx(this).before!.item) as { id: string }[];
  const now = (await pool().query("select * from item where id = $1", [id])).rows[0];
  assert.deepEqual(JSON.parse(JSON.stringify(now)), before.find((r) => r.id === id));
  await unchanged(this, ["run", "question"]);
});

Then("item {string} is not held", async function (id: string) {
  const item = (await pool().query<{ held: boolean }>("select held from item where id = $1", [id])).rows[0];
  assert.equal(item.held, false, "the item is held");
  const holds = (await pool().query("select kind, reason from override where target_id = $1 and kind = 'hold' and cleared_at is null", [id])).rows;
  assert.deepEqual(holds, [], "the item has an active hold");
});

Then("the factory's override history has no entry for {string}", async function (id: string) {
  const named = (await pool().query("select * from override where target_id::text = $1", [id])).rows;
  assert.deepEqual(named, []);
  await unchanged(this, ["override"]);
});

Then("item {string} is held with the reason {string}", async function (id: string, reason: string) {
  const holds = (await pool().query<{ reason: string }>("select reason from override where target_id = $1 and kind = 'hold' and cleared_at is null", [id])).rows;
  assert.deepEqual(holds.map((h) => h.reason), [reason]);
});

Then("the dashboard answers 200 with the item's Run detail", function () {
  const last = ctx(this).last!;
  assert.equal(last.status, 200, `it answered ${last.status}: ${last.body}`);
  const detail = JSON.parse(last.body) as { item: { id: string }; stages: { stage_id: string }[] };
  assert.equal(detail.item.id, ctx(this).ext.keys().next().value);
  assert.ok(detail.stages.some((s) => s.stage_id === "build"), "the Run detail shows no Build stage");
});

Then("the item's Build transcript file and Build report file are each served with 200", async function () {
  const last = ctx(this).last!;
  const detail = JSON.parse(last.body) as { stages: { stage_id: string; transcript_ref: string | null; report_ref?: string | null }[] };
  const build = detail.stages.find((s) => s.stage_id === "build")!;
  const run = ctx(this).runId!;
  const refs = [build.transcript_ref ?? `transcripts/${run}/build-1.jsonl`, build.report_ref ?? `reports/${run}/build-1.ndjson`];
  const c = p89(this);
  const b = await browserOf(c.dash!, c.login!);
  for (const ref of refs) {
    const s = await viaBff(c.dash!, b, "GET", `/bff/v1/blobs/${ref}`);
    assert.equal(s.status, 200, `${ref} answered ${s.status}: ${s.body}`);
    assert.equal(s.body, c.blobs!.get(ref));
  }
});
