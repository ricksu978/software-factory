// Step definitions for features/pbi-525-signoff-answer-starts-red-and-keeps-reply-text.feature.
//
// Every scenario runs PBI 89's control plane with a fake board and a fake repo host, on PBI 4's test database. Item 41
// is PBI 430's item 41, issue #41 on the board, set up through PBI 430's `asking`, so PBI 329's and PBI 430's steps the
// feature shares read it: "every cell is busy with another item", "item 41's run resumes at ...", and, as Thens here,
// "item 41 is in SignOff with its sign-off approved" and "item 41 is in SignOff, waiting on the owner's sign-off of its
// scenarios". The board names the item's repo "acme/widgets", and "pat" is a product owner by that GitHub login.
//
// The clock: "the clock reads 10:00:00" fixes 10:00:00 at the scenario's real time then, and every time the feature
// names is placed that far from it, so a lease the scheduler gives at the fake time and one PBI 265's busy item holds
// on the real clock compare as the feature says. One cell is the WIP limit of 1. Nothing ticks on its own.
//
// The contract these steps set up, which the code reads:
// - GitHub's comment reaches the webhook intake (handleWebhook) as a comment event whose `postedAt` is the time it was
//   posted, as an ISO string, which the adapter reads from GitHub's `created_at`. The worker then works through the
//   outbox at once (workOutbox), as it does every second.
// - The worker hands workOutbox a `schedulePass`, which runs one scheduler tick on the worker's clock. That pass isn't
//   the periodic pass: only "the scheduler runs one pass" runs that.
// - A claim is made at the `now` its tick ran at: the item's lease runs out LEASE_EXPIRY_MS after it.
// - The sign-off question's `answer` holds the reply whole, `answered_at` the time it was posted, and `answered_by`
//   the user it maps to.
// - An empty reply is logged through console.error, in a line that says the answer's text was empty, names the sign-off
//   question, and names the item by its id or as #41.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { FactoryWebhookEvent } from "../../src/adapters/types.ts";
import { fakeLauncher } from "../../src/scheduler/launcher.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { LEASE_EXPIRY_MS, transitionItem } from "../../src/store/items.ts";
import { handleWebhook } from "../../src/watcher/webhook.ts";
import { workOutbox } from "../../src/worker/outbox.ts";
import { ctx as p265, itemOf, seedBoard } from "./pbi-265.steps.ts";
import { asking, idOf, titled } from "./pbi-430.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "acme/widgets";
const WEBHOOK_SECRET = "webhook-secret";
const TIME = `(\\d\\d:\\d\\d:\\d\\d)`;
const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);

type Ctx = {
  /** The real time "the clock reads" fixed, and the feature's time it stands for, in seconds since midnight. */
  base: number;
  origin: number;
  /** The fake clock's reading now, in the feature's seconds since midnight. */
  now: number;
  /** The scheduler's periodic passes run. */
  periodic: number;
  /** Every line logged through console.error since the scenario began. */
  errors: string[];
  restore?: () => void;
};

function ctx(world: object): Ctx {
  const w = world as { pbi525?: Ctx };
  w.pbi525 ??= { base: Date.now(), origin: 36_000, now: 36_000, periodic: 0, errors: [] };
  return w.pbi525;
}

const seconds = (hms: string) => {
  const [h, m, s] = hms.split(":").map(Number);
  return h * 3600 + m * 60 + s;
};

/** A time the feature names, on the scenario's clock. */
function at(world: object, hms: string): Date {
  const c = ctx(world);
  return new Date(c.base + (seconds(hms) - c.origin) * 1000);
}

/** The fake clock's reading. */
function clock(world: object): Date {
  const c = ctx(world);
  return new Date(c.base + (c.now - c.origin) * 1000);
}

Before({ tags: "@pbi-525", ...long }, async function () {
  const c = ctx(this);
  const original = console.error;
  console.error = (...args: unknown[]) => {
    c.errors.push(args.map((a) => (a instanceof Error ? `${a.message}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
  c.restore = () => {
    console.error = original;
  };
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 10, usage_paused_until = null");
  // PBI 430's items are named by issue number: item 41 is issue #41.
  (this as Record<string, unknown>).extByName = true;
});

After({ tags: "@pbi-525", ...long }, async function () {
  ctx(this).restore?.();
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- set-up ----

Given(re(`"([^"]+)" is a product owner whose GitHub login is "([^"]+)"`), async function (_name: string, login: string) {
  await pool().query(
    `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://unsigned.test/microsoft', $1, $1, 'viewer', true)`,
    [login],
  );
});

Given(re(`the clock reads ${TIME}`), function (hms: string) {
  const c = ctx(this);
  c.base = Date.now();
  c.origin = seconds(hms);
  c.now = c.origin;
});

Given(re(`item ([0-9]+) "([^"]+)" is in SignOff, with its sign-off question open since ${TIME}`), long, async function (n: string, title: string, since: string) {
  await asking(this, n, "sign_off", [at(this, since)], "Sign off the scenarios");
  await titled(this, n, title);
  // The item's issue is in the feature's repo, on the board and in the factory.
  const it = itemOf(this, n);
  const fi = await p89(this).fake!.adapter.getItem(it.ext);
  await seedBoard(this, n, it.ext, it.rank, { ...fi, repo: REPO });
  await pool().query("update item set repo = $2 where id = $1", [it.id, REPO]);
});

Given(re(`one cell is free`), async function () {
  await pool().query("update wip_policy set current_wip = 1");
  const busy = await pool().query("select from item where state = 'InProgress'");
  assert.equal(busy.rowCount, 0, "a cell is already busy");
});

Given(re(`the scheduler's next periodic pass is due at ${TIME}`), function (hms: string) {
  // Nothing ticks on its own here: the periodic pass runs only when a step says so, and it isn't due before this.
  assert.ok(seconds(hms) > ctx(this).now, "the periodic pass is due already");
});

// ---- the scheduler ----

/** One scheduler tick at the fake clock's time. */
async function pass(world: object): Promise<void> {
  const c = p89(world);
  await tick({
    pool: pool(), launcher: fakeLauncher(), now: clock(world), killFlag: false, repoHost: c.host!, backlogFor: () => c.fake!.adapter,
    secret: CELL_SECRET, controlUrl: "http://control.test", sopVersion: "0.1.0",
  });
  await noteClaim(world);
}

/** Hands PBI 329's "item N's run resumes at" the claim of item 41, once it's claimed. */
async function noteClaim(world: object): Promise<void> {
  if (!p265(world).items.has("41")) return;
  const id = idOf(world, "41");
  const r = (await pool().query<{ run_id: string }>(
    "select r.id as run_id from item i join run r on r.item_id = i.id and r.ended_at is null where i.id = $1 and i.state = 'InProgress'", [id],
  )).rows[0];
  if (r) (world as { pbi329?: { claim?: unknown } }).pbi329 = { ...(world as { pbi329?: object }).pbi329, claim: { itemId: id, runId: r.run_id } } as never;
}

/** The worker's pass over the outbox, as it runs every second, with the scheduling pass it may start. */
async function worker(world: object): Promise<void> {
  const c = p89(world);
  await workOutbox({ pool: pool(), backlogFor: () => c.fake!.adapter, repoHost: c.host!, schedulePass: () => pass(world) });
  await noteClaim(world);
}

When(re(`the scheduler runs one pass`), long, async function () {
  ctx(this).periodic++;
  await pass(this);
});

When(re(`a cell frees up(?: at ${TIME})?`), long, async function (hms?: string) {
  if (hms) ctx(this).now = seconds(hms);
  const busy = (await pool().query<{ id: string }>("select id from item where state = 'InProgress' and id <> $1 limit 1", [idOf(this, "41")])).rows[0];
  assert.ok(busy, "no cell is busy with another item");
  // The busy item's cell opened its PR, so it leaves InProgress and its slot.
  await withTx(pool(), (t) => transitionItem(t, busy.id, "pr_opened", { actor: "system", actorId: "pbi-525" }));
});

When(re(`(\\d+) seconds pass on the clock`), long, async function (s: string) {
  ctx(this).now += Number(s);
  // The worker keeps working through the outbox every second.
  await worker(this);
});

// ---- GitHub's comment ----

async function deliver(world: object, body: string, login: string, issue: string, postedAt: string): Promise<void> {
  const id = randomUUID();
  const number = issue.replace(/^#/, "");
  const posted = at(world, postedAt).toISOString();
  const raw = Buffer.from(JSON.stringify({
    action: "created", issue: { number: Number(number) }, repository: { full_name: REPO },
    comment: { id, body, created_at: posted, user: { login, type: "User" } },
  }));
  const headers = {
    "x-github-delivery": id, "x-github-event": "issue_comment", "content-type": "application/json",
    "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`,
  };
  // Parsing GitHub's payload is the adapter's job, so a stub hands over the comment it names, with its posted time.
  const parse = (): FactoryWebhookEvent => ({ kind: "comment", externalId: number, repo: REPO, login, body, commentId: id, postedAt: posted });
  const r = await handleWebhook({ pool: pool(), secret: WEBHOOK_SECRET, parse }, { headers, rawBody: raw });
  assert.equal(r.status, 204, `the webhook answered ${r.status}`);
  // GitHub delivers the comment as it's posted, and the worker handles it straight away.
  await worker(world);
}

// Cucumber matches a step by its text alone, so these serve as both a Given and a When.
When(re(`GitHub delivers a comment "([^"]*)" by "([^"]+)" on issue "([^"]+)", posted at ${TIME}`), long,
  async function (body: string, login: string, issue: string, posted: string) {
    await deliver(this, body, login, issue, posted);
  });

When(re(`GitHub delivers this comment by "([^"]+)" on issue "([^"]+)", posted at ${TIME}:`), long,
  async function (login: string, issue: string, posted: string, body: string) {
    await deliver(this, body, login, issue, posted);
  });

When(re(`GitHub deliver(?:s|ed) a comment with empty text by "([^"]+)" on issue "([^"]+)", posted at ${TIME}`), long,
  async function (login: string, issue: string, posted: string) {
    await deliver(this, "", login, issue, posted);
  });

// ---- the claim ----

/** When item N was claimed, by its lease: a claim at `now` leases the item until now + LEASE_EXPIRY_MS. */
async function claimedAt(world: object, n: string): Promise<Date | null> {
  const id = idOf(world, n);
  const claimed = await pool().query(
    "select from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'claimed'", [id]);
  if ((claimed.rowCount ?? 0) === 0) return null;
  const lease = (await pool().query<{ lease_expires: Date | null }>("select lease_expires from item where id = $1", [id])).rows[0]?.lease_expires;
  assert.ok(lease, `item ${n} was claimed but holds no lease`);
  return new Date(lease.getTime() - LEASE_EXPIRY_MS);
}

Then(re(`item ([0-9]+) has been claimed by a cell`), async function (n: string) {
  const state = (await pool().query<{ state: string }>("select state from item where id = $1", [idOf(this, n)])).rows[0]?.state;
  assert.ok(await claimedAt(this, n), `item ${n} hasn't been claimed: it's in ${state}`);
  assert.equal(state, "InProgress", `item ${n} was claimed but is in ${state}`);
});

Then(re(`item ([0-9]+) has not been claimed`), async function (n: string) {
  const when = await claimedAt(this, n);
  assert.equal(when, null, `item ${n} was claimed at ${when?.toISOString()}`);
  const state = (await pool().query<{ state: string }>("select state from item where id = $1", [idOf(this, n)])).rows[0]?.state;
  assert.notEqual(state, "InProgress");
});

Then(re(`item ([0-9]+)'s claim was made no later than ${TIME}`), async function (n: string, hms: string) {
  const when = await claimedAt(this, n);
  assert.ok(when, `item ${n} hasn't been claimed`);
  const by = at(this, hms);
  assert.ok(when.getTime() <= by.getTime(), `item ${n} was claimed ${(when.getTime() - by.getTime()) / 1000} seconds after ${hms}`);
});

Then(re(`the scheduler's periodic pass has not run`), function () {
  assert.equal(ctx(this).periodic, 0, `the periodic pass ran ${ctx(this).periodic} times`);
});

// ---- the sign-off question ----

type Question = { answer: string | null; answered_at: Date | null; answered_by_login: string | null; decision: string | null; closed_at: Date | null };

/** Item N's sign-off question, the one its Background asked. */
async function question(world: object, n: string): Promise<Question> {
  const q = (await pool().query<Question>(
    `select q.answer, q.answered_at, u.github_login as answered_by_login, q.decision, q.closed_at
     from question q left join "user" u on u.id = q.answered_by where q.item_id = $1 and q.kind = 'sign_off' order by q.asked_at limit 1`,
    [idOf(world, n)],
  )).rows[0];
  assert.ok(q, `item ${n} has no sign-off question`);
  return q;
}

async function recordsText(world: object, n: string, text: string): Promise<void> {
  const q = await question(world, n);
  assert.equal(q.answer, text, `item ${n}'s sign-off question records the answer text ${JSON.stringify(q.answer)}`);
}

Then(re(`item ([0-9]+)'s sign-off question records the answer text "([^"]*)"`), async function (n: string, text: string) {
  await recordsText(this, n, text);
});

Then(re(`item ([0-9]+)'s sign-off question records this answer text:`), async function (n: string, text: string) {
  await recordsText(this, n, text);
});

Then(re(`item ([0-9]+)'s sign-off question records that it was answered at ${TIME}`), async function (n: string, hms: string) {
  const q = await question(this, n);
  assert.ok(q.answered_at, `item ${n}'s sign-off question records no answer time`);
  const want = at(this, hms);
  const off = (q.answered_at.getTime() - want.getTime()) / 1000;
  assert.ok(Math.abs(off) < 1, `item ${n}'s sign-off question records that it was answered ${off} seconds from ${hms}`);
});

Then(re(`item ([0-9]+)'s sign-off question records that "([^"]+)" answered it`), async function (n: string, login: string) {
  const q = await question(this, n);
  assert.equal(q.answered_by_login, login, `item ${n}'s sign-off question records ${q.answered_by_login} as answering it`);
});

Then(re(`item ([0-9]+)'s sign-off question is still open, with no answer recorded`), async function (n: string) {
  const q = await question(this, n);
  assert.equal(q.answer, null, `item ${n}'s sign-off question records the answer ${JSON.stringify(q.answer)}`);
  assert.equal(q.answered_at, null, `item ${n}'s sign-off question records an answer time`);
  assert.equal(q.decision, null, `item ${n}'s sign-off question records the decision ${q.decision}`);
  assert.equal(q.closed_at, null, `item ${n}'s sign-off question was closed`);
});

// ---- the log ----

Then(re(`the log holds an error saying an answer with empty text arrived for item ([0-9]+)'s sign-off question`), function (n: string) {
  const it = itemOf(this, n);
  const errors = ctx(this).errors;
  const line = errors.find((e) => /empty/i.test(e) && /sign-off|sign_off|signoff/i.test(e) && (e.includes(it.id) || e.includes(`#${it.ext}`)));
  assert.ok(line, `no error says an answer with empty text arrived for item ${n}'s sign-off question. The errors logged:\n${errors.join("\n") || "(none)"}`);
});
