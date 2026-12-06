// Step definitions for features/pbi-353-comment-commands-in-seq-order.feature. The scenarios share PBI 8's database,
// PBI 156's two fake boards and PBI 218's and PBI 219's items, people and worker: "the worker works through the outbox"
// is PBI 219's step, running src/worker/outbox.ts's workOutbox once.
//
// A delivery goes through the real handleWebhook. One that is "held open" runs until its COMMIT, and waits there, with
// its rows written but not committed, until the scenario commits it or makes it fail and roll back. The client it runs
// on is the pool's own, behind a stand-in that only holds back that COMMIT. Before it waits, the rows' places in the
// outbox are read on the delivery's own transaction, so a step can say which place each row took.
//
// What the worker acted on is read from a log a trigger on the outbox writes as each row is deleted, which the worker
// does once it has run every effect of the row. The log is written in the worker's own transaction, so a row the
// worker tried and then left is never in it, and its order is the order the worker handled the rows in.
//
// An open delivery's outbox row holds a key-share lock on its item's row, through the foreign key. A worker that runs a
// comment command for that item while the delivery is open would wait on that lock until the delivery ends, so the
// worker's own pool here gives up on a lock after a short wait: such a row fails and is tried again later, as any
// failing row is, and the pass ends rather than waiting for the scenario.
import { After, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import type { FactoryWebhookEvent } from "../../src/adapters/types.ts";
import { createPool } from "../../src/store/db.ts";
import { CONSUMER } from "../../src/store/outbox.ts";
import { handleWebhook } from "../../src/watcher/webhook.ts";
import { item, outbox, REPO } from "./pbi-218.steps.ts";
import { boardNamed, ctx as p219, MAIN } from "./pbi-219.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const pool = () => need().pool;
const num = (issue: string) => issue.replace(/^#/, "");
const WEBHOOK_SECRET = "pbi-353-webhook-secret";
/** How long the worker's pool waits on a lock before the statement fails. */
const LOCK_TIMEOUT_MS = 2_000;
const LOG = "pbi353_handled";

/** One delivery of a comment, held at its COMMIT until `finish`, or let through at once. */
type Delivery = {
  issue: string;
  body: string;
  /** The places in the outbox its comment command rows took, as read on its own transaction. */
  seqs: bigint[];
  settled: boolean;
  finish(commit: boolean): Promise<void>;
};

type Ctx = { deliveries: Delivery[]; logging: boolean; workerPool?: pg.Pool };

function ctx(world: object): Ctx {
  const w = world as { pbi353?: Ctx };
  w.pbi353 ??= { deliveries: [], logging: false };
  return w.pbi353;
}

After({ tags: "@pbi-353", timeout: long.timeout }, async function () {
  const c = ctx(this);
  // An open delivery holds locks the next scenario's truncate would wait on.
  for (const d of c.deliveries) if (!d.settled) await d.finish(false).catch(() => {});
  if (c.workerPool) await c.workerPool.end().catch(() => {});
  p219(this).workerPool = undefined;
  if (c.logging) {
    await pool().query(`drop trigger if exists ${LOG} on outbox`);
    await pool().query(`drop function if exists ${LOG}()`);
    await pool().query(`drop table if exists ${LOG}`);
  }
});

/**
 * Starts the log of rows the worker handled, and gives the worker a pool that gives up on a lock. It runs before the
 * scenario's first delivery, since adding the trigger waits on any open transaction that wrote to the outbox.
 */
async function setUp(world: object): Promise<void> {
  const c = ctx(world);
  if (c.logging) return;
  await pool().query(`create table if not exists ${LOG} (n bigserial primary key, seq bigint not null, consumer text not null, event_id uuid not null, item_id uuid)`);
  await pool().query(`truncate ${LOG}`);
  await pool().query(
    `create or replace function ${LOG}() returns trigger language plpgsql as $$
     begin
       insert into ${LOG} (seq, consumer, event_id, item_id) values (old.seq, old.consumer, old.event_id, old.item_id);
       return old;
     end $$`,
  );
  await pool().query(`create or replace trigger ${LOG} after delete on outbox for each row execute function ${LOG}()`);
  c.logging = true;
  const url = (need() as { url?: string }).url;
  assert.ok(url, "the test database names no URL to open the worker's own pool on");
  c.workerPool = createPool(url, { onConnect: async (client) => { await client.query(`set lock_timeout = ${LOCK_TIMEOUT_MS}`); } });
  p219(world).workerPool = c.workerPool;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The webhook's pool, whose clients hold their COMMIT back until `release` says whether it commits or fails. */
function holdingPool(deliveryId: string, reached: (seqs: bigint[]) => void, release: Promise<boolean>): pg.Pool {
  const base = pool();
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(t, p) {
              const v = Reflect.get(t, p, t);
              if (p !== "query") return typeof v === "function" ? v.bind(t) : v;
              return async (text: unknown, ...rest: unknown[]) => {
                if (typeof text === "string" && text.trim().toLowerCase() === "commit") {
                  const r = await t.query<{ seq: string }>(
                    `select o.seq from outbox o join event e on e.id = o.event_id
                     where e.payload->>'deliveryId' = $1 and o.consumer = $2 order by o.seq`,
                    [deliveryId, CONSUMER.commentCommands],
                  );
                  reached(r.rows.map((x) => BigInt(x.seq)));
                  if (!(await release)) throw new Error(`the delivery ${deliveryId} fails before it commits`);
                }
                return (t.query as (...a: unknown[]) => unknown).call(t, text, ...rest);
              };
            },
          });
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** GitHub delivers the comment through handleWebhook, which runs up to its COMMIT and waits there. */
async function deliver(world: object, issue: string, login: string, body: string): Promise<Delivery> {
  await setUp(world);
  const id = randomUUID();
  const raw = Buffer.from(JSON.stringify({ issue: { number: Number(num(issue)) }, comment: { id, body }, repository: { full_name: REPO } }));
  const headers = {
    "x-github-delivery": id, "x-github-event": "issue_comment", "content-type": "application/json",
    "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`,
  };
  // Parsing GitHub's payload is the adapter's job, so a stub hands over the comment it names.
  const parse = (): FactoryWebhookEvent => ({ kind: "comment", externalId: num(issue), repo: REPO, login, body, commentId: id });
  const reached = deferred<bigint[]>();
  const release = deferred<boolean>();
  const done = handleWebhook({ pool: holdingPool(id, reached.resolve, release.promise), secret: WEBHOOK_SECRET, parse }, { headers, rawBody: raw });
  // A delivery that ends before its COMMIT is held never reaches it.
  done.then(() => reached.reject(new Error(`the delivery of "${body}" ended before its commit`)), (e) => reached.reject(e));
  const seqs = await reached.promise;
  assert.ok(seqs.length > 0, `the delivery of "${body}" wrote no comment command row`);
  const d: Delivery = {
    issue, body, seqs, settled: false,
    async finish(commit: boolean) {
      release.resolve(commit);
      try {
        if (commit) {
          const r = await done;
          assert.equal(r.status, 204, `the delivery of "${body}" answered ${r.status}`);
        } else {
          await done.then(() => assert.fail(`the delivery of "${body}" committed`), () => undefined);
        }
      } finally {
        d.settled = true;
      }
    },
  };
  ctx(world).deliveries.push(d);
  return d;
}

function delivery(world: object, body: string): Delivery {
  const found = ctx(world).deliveries.filter((d) => d.body === body);
  assert.equal(found.length, 1, `${found.length} deliveries of "${body}"`);
  return found[0];
}

const maxSeq = (ds: Delivery[]) => ds.flatMap((d) => d.seqs).reduce((a, b) => (b > a ? b : a), -1n);
const minSeq = (d: Delivery) => d.seqs.reduce((a, b) => (b < a ? b : a));

/** The comments the worker acted on for the item, by their text, in the order it acted on them. */
async function actedOn(world: object, issue: string): Promise<string[]> {
  const id = await item(world, issue, MAIN);
  const r = await pool().query<{ body: string }>(
    `select e.payload->'event'->>'body' as body from ${LOG} h join event e on e.id = h.event_id
     where h.item_id = $1 and h.consumer = $2 order by h.n`,
    [id, CONSUMER.commentCommands],
  );
  return r.rows.map((x) => x.body);
}

// ---- GitHub's webhook ----

When("GitHub delivers a comment {string} by {string} on issue {string}, and that delivery is held open", long, async function (body: string, login: string, issue: string) {
  await deliver(this, issue, login, body);
});

When("GitHub then delivers a comment {string} by {string} on issue {string}, and that delivery is held open", long, async function (body: string, login: string, issue: string) {
  const before = maxSeq(ctx(this).deliveries);
  const d = await deliver(this, issue, login, body);
  assert.ok(minSeq(d) > before, `the row of "${body}" took place ${minSeq(d)}, not after ${before}`);
});

async function laterAndCommits(world: object, body: string, login: string, issue: string): Promise<void> {
  const earlier = ctx(world).deliveries.filter((x) => x.issue === issue);
  assert.ok(earlier.length > 0, `no earlier delivery on issue ${issue}`);
  const before = maxSeq(earlier);
  const d = await deliver(world, issue, login, body);
  assert.ok(minSeq(d) > before, `the row of "${body}" took place ${minSeq(d)}, not after ${before}`);
  await d.finish(true);
}

When(
  "GitHub then delivers a comment {string} by {string} on issue {string}, whose row takes a later place in the outbox and commits",
  long,
  async function (body: string, login: string, issue: string) {
    await laterAndCommits(this, body, login, issue);
  },
);

When(
  "GitHub then delivers a comment {string} by {string} on issue {string}, whose row takes the latest place in the outbox and commits",
  long,
  async function (body: string, login: string, issue: string) {
    const before = maxSeq(ctx(this).deliveries);
    await laterAndCommits(this, body, login, issue);
    assert.ok(minSeq(delivery(this, body)) > before, `the row of "${body}" doesn't take the latest place`);
  },
);

When("GitHub then delivers a comment {string} by {string} on issue {string}, and that delivery commits", long, async function (body: string, login: string, issue: string) {
  const d = await deliver(this, issue, login, body);
  await d.finish(true);
});

When("the delivery of {string} commits", long, async function (body: string) {
  const d = delivery(this, body);
  assert.equal(d.settled, false, `the delivery of "${body}" already ended`);
  await d.finish(true);
});

When("the delivery of {string} fails and rolls back, leaving nothing in the outbox", long, async function (body: string) {
  const d = delivery(this, body);
  assert.equal(d.settled, false, `the delivery of "${body}" already ended`);
  await d.finish(false);
  const left = (await outbox()).filter((r) => d.seqs.includes(BigInt(r.seq)));
  assert.deepEqual(left, [], `the rolled-back delivery of "${body}" left rows in the outbox`);
});

Then("the delivery of {string} on item {string} is still open", long, async function (body: string, issue: string) {
  const d = delivery(this, body);
  assert.equal(d.issue, issue);
  assert.equal(d.settled, false, `the delivery of "${body}" ended`);
  const seen = (await outbox()).filter((r) => d.seqs.includes(BigInt(r.seq)));
  assert.deepEqual(seen, [], `the rows of the open delivery of "${body}" are committed`);
});

// ---- what the worker acted on ----

Then("the comment {string} on item {string} has not been acted on", long, async function (body: string, issue: string) {
  const acted = await actedOn(this, issue);
  assert.ok(!acted.includes(body), `the worker acted on "${body}" for item ${issue}: ${JSON.stringify(acted)}`);
});

Then("no comment command on item {string} has been acted on", long, async function (issue: string) {
  assert.deepEqual(await actedOn(this, issue), [], `the worker acted on comment commands for item ${issue}`);
});

Then("the worker acted on {string} before {string} for item {string}", long, async function (first: string, second: string, issue: string) {
  const acted = await actedOn(this, issue);
  assert.deepEqual(acted.filter((b) => b === first || b === second), [first, second], `the worker acted on these for item ${issue}: ${JSON.stringify(acted)}`);
});

Then("the worker acted on the comments on item {string} in this order:", long, async function (issue: string, table: DataTable) {
  const want = table.hashes().map((r) => r.comment);
  assert.deepEqual(await actedOn(this, issue), want);
});

// ---- the decisions ----

Then("the scenarios of item {string} were sent back for changes, and are not signed off", long, async function (issue: string) {
  const id = await item(this, issue, MAIN);
  const q = (await pool().query<{ decision: string | null }>(
    "select decision from question where item_id = $1 and kind = 'sign_off' order by asked_at desc limit 1", [id],
  )).rows[0];
  assert.equal(q?.decision, "changes", `the sign-off of item ${issue} was decided as ${q?.decision}`);
  const run = (await pool().query<{ signed_off_by: string | null; next_stage: string | null }>(
    "select signed_off_by, next_stage from run where item_id = $1 order by started_at desc limit 1", [id],
  )).rows[0];
  assert.equal(run.signed_off_by, null, `the scenarios of item ${issue} are signed off`);
  assert.equal(run.next_stage, "specify", `the run of item ${issue} resumes at ${run.next_stage}`);
});

// ---- the board's comments ----

async function noneSaying(world: object, issue: string, what: string, re: RegExp): Promise<void> {
  const all = await boardNamed(world, MAIN).fake.comments(num(issue));
  assert.deepEqual(all.filter((b) => re.test(b)), [], `item ${issue} on the board has a comment saying ${what}`);
}

Then("item {string} on the board has no comment saying the scenarios were signed off", long, async function (issue: string) {
  await noneSaying(this, issue, "the scenarios were signed off", /Scenarios signed off/);
});

Then("item {string} on the board has no comment saying the scenarios were sent back for changes", long, async function (issue: string) {
  await noneSaying(this, issue, "the scenarios were sent back", /Scenarios sent back for changes/);
});
