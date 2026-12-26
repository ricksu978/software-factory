import assert from "node:assert/strict";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import { fakeBacklog, fakeRepoHost } from "../adapters/fake.ts";
import { RateLimited } from "../adapters/github/rate-limit.ts";
import type { BacklogAdapter } from "../adapters/types.ts";
import { announcement, decide, OFF_BOARD_ANSWER } from "../control/decisions.ts";
import { withTx } from "../store/db.ts";
import { overrideItem, transitionItem } from "../store/items.ts";
import { writeOutboxRows } from "../store/outbox.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { backoffMs, MAX_ATTEMPTS, runRowEffects, workOutbox, type OutboxRow } from "./outbox.ts";

const system = { actor: "system" as const, actorId: "test" };

describe("backoffMs", () => {
  test("waits 30 seconds after the first failure, doubling up to 30 minutes", () => {
    assert.deepEqual([1, 2, 3, 6, 7, 20].map(backoffMs), [30_000, 60_000, 120_000, 960_000, 1_800_000, 1_800_000]);
  });
});

describe("workOutbox", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let source: string;
  let board: ReturnType<typeof fakeBacklog>;
  /** External ids whose every board call fails. */
  let refused: Set<string>;
  /** #1167: external ids whose every board call GitHub's rate limit refuses, until the time each names. */
  let limited: Map<string, Date>;

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query(`truncate item, backlog_source, "user" cascade`);
    source = (await db.pool.query<{ id: string }>(
      "insert into backlog_source (adapter, url, field_map) values ('fake', 'worker-outbox', $1) returning id",
      [JSON.stringify({ statusFor: { InProgress: "Doing", SignOff: "Sign-off" } })],
    )).rows[0].id;
    board = fakeBacklog();
    refused = new Set();
    limited = new Map();
    mock.method(console, "error", () => {});
  });

  const refusing = (): BacklogAdapter => new Proxy(board.adapter, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        if (refused.has(String(args[0]))) throw new Error("the board refuses");
        const until = limited.get(String(args[0]));
        if (until) throw new RateLimited({ installation: "board:acme", until, remaining: 0, limit: 5000 });
        return v.apply(target, args);
      };
    },
  });
  const deps = () => ({ pool: db.pool, backlogFor: () => refusing(), repoHost: fakeRepoHost() });

  async function item(ext: string, state: string): Promise<string> {
    await board.seed({ externalId: ext, title: `item ${ext}` });
    return (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state) values ($1, $2, 't', $3) returning id", [source, ext, state],
    )).rows[0].id;
  }
  const outbox = async () => (await db.pool.query<{ seq: string; consumer: string; event_id: string; item_id: string; attempts: number; due: boolean }>(
    "select seq, consumer, event_id, item_id, attempts, next_attempt_at <= now() as due from outbox order by seq",
  )).rows;
  const statuses = (ext: string) => board.adapter.getItem(ext).then((i) => i?.status);

  test("mirrors one item's rows in order and removes each", async () => {
    const id = await item("1", "Queued");
    await withTx(db.pool, (c) => transitionItem(c, id, "claimed", system));
    await withTx(db.pool, (c) => transitionItem(c, id, "scenarios_written", system));
    await workOutbox(deps());
    assert.equal(await statuses("1"), "Sign-off");
    assert.deepEqual(await outbox(), []);
  });

  test("a row a pre-219 process wrote is removed unhandled, and holds back none of its item's later rows", async () => {
    const id = await item("1", "Queued");
    // An old revision still running in a swap writes its row as PBI 218's code did, recording no outbox_worker_row, and its
    // own hook has already mirrored the change.
    await withTx(db.pool, async (c) => {
      const e = (await c.query<{ id: string }>(
        "insert into event (actor, actor_id, item_id, kind, payload) values ('system', 'old', $1, 'transition', $2) returning id",
        [id, { from: "Queued", to: "SignOff", event: "scenarios_written" }],
      )).rows[0].id;
      await c.query("insert into outbox (consumer, event_id, item_id) values ('board_mirror', $1, $2)", [e, id]);
    });
    await withTx(db.pool, (c) => transitionItem(c, id, "claimed", system));
    await workOutbox(deps());
    assert.equal(await statuses("1"), "Doing");
    assert.deepEqual(await board.comments("1"), []);
    assert.deepEqual(await outbox(), []);
  });

  test("a failed row stays with its attempt counted and a later due time, holds back its item's later rows, and no other item's", async () => {
    const a = await item("1", "Queued");
    const b = await item("2", "Queued");
    refused.add("1");
    await withTx(db.pool, (c) => transitionItem(c, a, "claimed", system));
    await withTx(db.pool, (c) => transitionItem(c, a, "scenarios_written", system));
    await withTx(db.pool, (c) => transitionItem(c, b, "claimed", system));
    await workOutbox(deps());
    assert.equal(await statuses("2"), "Doing");
    const left = await outbox();
    assert.deepEqual(left.map((r) => [r.item_id, r.attempts, r.due]), [[a, 1, false], [a, 0, true]]);
    // Once it's due again and the board takes it, both go, in order.
    refused.clear();
    await db.pool.query("update outbox set next_attempt_at = now()");
    await workOutbox(deps());
    assert.equal(await statuses("1"), "Sign-off");
    assert.deepEqual(await outbox(), []);
  });

  test("a row that fails its tenth attempt is marked failed and set aside, and its item's later rows run", async () => {
    const a = await item("1", "Queued");
    refused.add("1");
    await withTx(db.pool, (c) => transitionItem(c, a, "claimed", system));
    const failedAt = async () => (await db.pool.query<{ attempts: number; failed: boolean }>(
      "select attempts, failed_at is not null as failed from outbox order by seq limit 1",
    )).rows[0];
    for (let n = 1; n <= MAX_ATTEMPTS - 1; n++) {
      await db.pool.query("update outbox set next_attempt_at = now()");
      await workOutbox(deps());
    }
    assert.deepEqual(await failedAt(), { attempts: MAX_ATTEMPTS - 1, failed: false });
    await withTx(db.pool, (c) => transitionItem(c, a, "scenarios_written", system));
    await db.pool.query("update outbox set next_attempt_at = now()");
    await workOutbox(deps());
    assert.deepEqual(await failedAt(), { attempts: MAX_ATTEMPTS, failed: true });
    // Set aside, it's no longer tried even when due, and the item's later row is no longer held back.
    refused.clear();
    await db.pool.query("update outbox set next_attempt_at = now()");
    await workOutbox(deps());
    assert.equal(await statuses("1"), "Sign-off");
    assert.deepEqual((await outbox()).map((r) => [r.item_id, r.attempts]), [[a, MAX_ATTEMPTS]]);
  });

  test("#1167: a row GitHub's rate limit refuses keeps its count of attempts, is due at the reset, and is never set aside for it", async () => {
    const a = await item("1", "Queued");
    await withTx(db.pool, (c) => transitionItem(c, a, "claimed", system));
    await db.pool.query("update outbox set attempts = $1", [MAX_ATTEMPTS - 1]);
    const until = (await db.pool.query<{ t: Date }>("select now() + interval '10 minutes' as t")).rows[0].t;
    limited.set("1", until);
    await workOutbox(deps());
    const rows = (await db.pool.query<{ attempts: number; failed: boolean; next: Date }>(
      "select attempts, failed_at is not null as failed, next_attempt_at as next from outbox")).rows;
    assert.deepEqual(rows, [{ attempts: MAX_ATTEMPTS - 1, failed: false, next: until }]);
    limited.clear();
    await db.pool.query("update outbox set next_attempt_at = now()");
    await workOutbox(deps());
    assert.equal(await statuses("1"), "Doing");
    assert.deepEqual(await outbox(), []);
  });

  test("#1167: a row with one call refused for the rate limit and another failing counts the attempt", async () => {
    const a = await item("1", "Queued");
    await withTx(db.pool, (c) => transitionItem(c, a, "claimed", system));
    const until = new Date(Date.now() + 600_000);
    const mixed = new Proxy(board.adapter, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (prop === "setStatus") return async () => { throw new RateLimited({ installation: "board:acme", until, remaining: 0, limit: 5000 }); };
        if (prop === "claim") return async () => { throw new Error("the board refuses"); };
        return v;
      },
    });
    await workOutbox({ ...deps(), backlogFor: () => mixed });
    assert.deepEqual((await outbox()).map((r) => [r.attempts, r.due]), [[1, false]]);
  });

  const mirrorRow = async (id: string): Promise<OutboxRow> => {
    const r = (await outbox()).find((x) => x.consumer === "board_mirror" && x.item_id === id);
    assert.ok(r, "no board mirror row");
    return { seq: r.seq, consumer: "board_mirror", eventId: r.event_id, itemId: r.item_id };
  };

  test("a board mirror row handled twice sets the status and claims once, and leaves a later change on the board alone", async () => {
    const id = await item("1", "Queued");
    await withTx(db.pool, (c) => transitionItem(c, id, "claimed", system));
    const row = await mirrorRow(id);
    const setStatus = mock.method(board.adapter, "setStatus");
    const claim = mock.method(board.adapter, "claim");
    await runRowEffects(deps(), row);
    await board.adapter.setStatus("1", "Backlog");
    await runRowEffects(deps(), row);
    assert.equal(setStatus.mock.callCount(), 2, "the factory's set and the person's");
    assert.equal(claim.mock.callCount(), 1);
    assert.equal(await statuses("1"), "Backlog");
  });

  test("a board mirror row retried after its comment failed sets the status no more, posts the comment, and its record goes with the row", async () => {
    const id = await item("1", "InProgress");
    await withTx(db.pool, (c) => transitionItem(c, id, "scenarios_written", system));
    const comment = board.adapter.comment;
    let refuse = true;
    mock.method(board.adapter, "comment", async (...a: Parameters<typeof comment>) => {
      if (refuse) throw new Error("the board refuses comments");
      return comment.apply(board.adapter, a);
    });
    const setStatus = mock.method(board.adapter, "setStatus");
    await workOutbox(deps());
    assert.equal((await outbox()).length, 1);
    refuse = false;
    await db.pool.query("update outbox set next_attempt_at = now()");
    await workOutbox(deps());
    assert.equal(setStatus.mock.callCount(), 1);
    assert.equal((await board.comments("1")).length, 1);
    assert.deepEqual(await outbox(), []);
    assert.equal((await db.pool.query("select count(*)::int as n from outbox_effect")).rows[0].n, 0);
  });

  test("PBI 362: a board call whose record fails is logged as a failed record, and its row, its calls all done, is removed", async () => {
    const id = await item("1", "InProgress");
    await db.pool.query(`create or replace function refuse_set_status_record() returns trigger language plpgsql as $$
      begin if new.effect = 'setStatus' then raise exception 'refused'; end if; return new; end $$`);
    await db.pool.query("create trigger refuse_set_status_record before insert on outbox_effect for each row execute function refuse_set_status_record()");
    try {
      const logged = mock.method(console, "error", () => {});
      await withTx(db.pool, (c) => transitionItem(c, id, "scenarios_written", system));
      const [{ seq }] = (await db.pool.query<{ seq: string }>("select seq::text from outbox where item_id = $1", [id])).rows;
      const setStatus = mock.method(board.adapter, "setStatus");
      await workOutbox(deps());
      assert.equal(await statuses("1"), "Sign-off");
      assert.equal(setStatus.mock.callCount(), 1);
      assert.deepEqual(await outbox(), []);
      const lines = logged.mock.calls.map((c) => c.arguments.map(String).join(" "));
      assert.ok(lines.some((l) => l.includes(`recording setStatus failed for item ${id}, row ${seq},`)), lines.join("\n"));
      assert.ok(!lines.some((l) => /setStatus/.test(l) && !/record/.test(l)), lines.join("\n"));
    } finally {
      await db.pool.query("drop trigger refuse_set_status_record on outbox_effect; drop function refuse_set_status_record()");
    }
  });

  test("a decision's announcement quotes its text, and handling its row twice posts it once", async () => {
    const id = await item("1", "NeedsInput");
    const user = (await db.pool.query<{ id: string }>(
      `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'olu', 'olu', 'operator', false) returning id`,
    )).rows[0].id;
    await db.pool.query("insert into run (item_id, run_number, next_stage) values ($1, 1, 'green')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'needs_input', 'Which?')", [id]);
    assert.equal(await withTx(db.pool, (c) => decide(c, { itemId: id, userId: user, kind: "answer", text: "Use euros", via: "dashboard" })), "applied");
    const [r] = await outbox();
    const row: OutboxRow = { seq: r.seq, consumer: r.consumer as OutboxRow["consumer"], eventId: r.event_id, itemId: r.item_id };
    await runRowEffects(deps(), row);
    await runRowEffects(deps(), row);
    assert.deepEqual(await board.comments("1"), [announcement("answer", "Use euros")]);
  });

  test("an answer on an item off the board is announced on its issue in its stored repo, saying it waits to be back on the board (PBI 583)", async () => {
    const id = await item("131", "NeedsInput");
    await db.pool.query("update item set repo = 'acme/app', off_board_from = 'InProgress' where id = $1", [id]);
    const user = (await db.pool.query<{ id: string }>(
      `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'olu', 'olu', 'operator', false) returning id`,
    )).rows[0].id;
    await db.pool.query("insert into run (item_id, run_number, next_stage) values ($1, 1, 'green')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'needs_input', 'Withdraw it?')", [id]);
    assert.equal(await withTx(db.pool, (c) => decide(c, { itemId: id, userId: user, kind: "answer", text: "Carry on", via: "dashboard" })), "applied");
    const repos: (string | null | undefined)[] = [];
    const offBoard: BacklogAdapter = { ...board.adapter, comment: async (ext, body, key, repo) => {
      repos.push(repo);
      if (!repo) throw new Error(`no issue #${ext} on project 7`);
      return board.adapter.comment(ext, body, key);
    } };
    const [r] = await outbox();
    await runRowEffects({ ...deps(), backlogFor: () => offBoard }, { seq: r.seq, consumer: r.consumer as OutboxRow["consumer"], eventId: r.event_id, itemId: r.item_id });
    assert.deepEqual(repos, ["acme/app"]);
    assert.deepEqual(await board.comments("131"), [announcement("answer", "Carry on", undefined, true)]);
    assert.match(OFF_BOARD_ANSWER, /back on the board/);
  });

  test("a comment command's decision is announced in the same pass", async () => {
    const id = await item("1", "SignOff");
    await board.seed({ externalId: "1", title: "item 1", repo: "acme/app" });
    await db.pool.query(`insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'pat', 'pat', 'viewer', true)`);
    await db.pool.query("insert into run (item_id, next_stage, scenarios_sha) values ($1, 'specify', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'Sign off?')", [id]);
    await withTx(db.pool, async (c) => {
      const e = (await c.query<{ id: string }>(
        "insert into event (actor, actor_id, kind, payload) values ('system', 'github', 'webhook', $1) returning id",
        [{ event: { kind: "comment", externalId: "1", repo: "acme/app", login: "pat", body: "/approve", commentId: "c1" } }],
      )).rows[0].id;
      await writeOutboxRows(c, "comment_commands", e, [id]);
    });
    await workOutbox(deps());
    assert.deepEqual(await board.comments("1"), [announcement("approve", "")]);
    assert.deepEqual(await outbox(), []);
  });

  /** Item 1 in SignOff on "acme/app", with an open sign-off question, and a comment command row for `body`. */
  async function signOffComment(body: string): Promise<string> {
    const id = await item("1", "SignOff");
    await board.seed({ externalId: "1", title: "item 1", repo: "acme/app" });
    await db.pool.query(`insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'pat', 'pat', 'viewer', true)`);
    await db.pool.query("insert into run (item_id, next_stage, scenarios_sha) values ($1, 'specify', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'Sign off?')", [id]);
    await withTx(db.pool, async (c) => {
      const e = (await c.query<{ id: string }>(
        "insert into event (actor, actor_id, kind, payload) values ('system', 'github', 'webhook', $1) returning id",
        [{ event: { kind: "comment", externalId: "1", repo: "acme/app", login: "pat", body, commentId: "c1", postedAt: "2026-12-12T10:00:00.000Z" } }],
      )).rows[0].id;
      await writeOutboxRows(c, "comment_commands", e, [id]);
    });
    return id;
  }

  test("PBI 525: an applied /approve starts one scheduling pass once its row is done, and the answer keeps the reply and its posted time", async () => {
    const id = await signOffComment("/approve Looks good");
    const seen: number[] = [];
    await workOutbox({ ...deps(), schedulePass: async () => { seen.push((await outbox()).length); } });
    // The pass runs after the rows are handled, so it doesn't hold the outbox row's transaction open.
    assert.deepEqual(seen, [0]);
    const q = (await db.pool.query("select answer, answered_at from question where item_id = $1", [id])).rows[0];
    assert.deepEqual(q, { answer: "/approve Looks good", answered_at: new Date("2026-12-12T10:00:00.000Z") });
  });

  test("PBI 525: the dashboard's Approve starts one scheduling pass too, from its decision announcement", async () => {
    const id = await item("1", "SignOff");
    await board.seed({ externalId: "1", title: "item 1", repo: "acme/app" });
    const user = (await db.pool.query<{ id: string }>(`insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'pat', 'pat', 'viewer', true) returning id`)).rows[0].id;
    await db.pool.query("insert into run (item_id, next_stage, scenarios_sha) values ($1, 'sign-off', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'Sign off?')", [id]);
    assert.equal(await withTx(db.pool, (c) => decide(c, { itemId: id, userId: user, kind: "approve", text: "", via: "dashboard" })), "applied");
    let passes = 0;
    await workOutbox({ ...deps(), schedulePass: async () => { passes++; } });
    assert.equal(passes, 1);
  });

  test("PBI 525: a /changes, or an /approve that isn't applied, starts no scheduling pass", async () => {
    await signOffComment("/changes Cover refunds");
    let passes = 0;
    await workOutbox({ ...deps(), schedulePass: async () => { passes++; } });
    await db.pool.query(`truncate item, "user" cascade`);
    await signOffComment("/approve");
    await db.pool.query("update question set closed_at = now()");
    await workOutbox({ ...deps(), schedulePass: async () => { passes++; } });
    assert.equal(passes, 0);
  });

  test("PBI 525: a scheduling pass that fails is logged, and the decision stands with its row removed", async () => {
    const id = await signOffComment("/approve");
    const errors = mock.method(console, "error", () => {});
    await workOutbox({ ...deps(), schedulePass: async () => { throw new Error("no cell"); } });
    assert.ok(errors.mock.calls.some((c) => /scheduling pass/.test(String(c.arguments[0]))), "the failed pass isn't logged");
    assert.deepEqual(await outbox(), []);
    assert.equal((await db.pool.query("select decision from question where item_id = $1", [id])).rows[0].decision, "approve");
  });

  test("a comment command handled late leaves a question asked after the comment was posted alone", async () => {
    const id = await item("1", "SignOff");
    await board.seed({ externalId: "1", title: "item 1", repo: "acme/app" });
    await db.pool.query(`insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'pat', 'pat', 'viewer', true)`);
    await db.pool.query("insert into run (item_id, next_stage, scenarios_sha) values ($1, 'specify', 'abc')", [id]);
    await withTx(db.pool, async (c) => {
      const e = (await c.query<{ id: string }>(
        "insert into event (actor, actor_id, kind, payload, at) values ('system', 'github', 'webhook', $1, now() - interval '1 hour') returning id",
        [{ event: { kind: "comment", externalId: "1", repo: "acme/app", login: "pat", body: "/approve", commentId: "c1" } }],
      )).rows[0].id;
      await writeOutboxRows(c, "comment_commands", e, [id]);
    });
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'Sign off the rewrite?')", [id]);
    await workOutbox(deps());
    assert.deepEqual(await board.comments("1"), []);
    assert.equal((await db.pool.query("select answer from question where item_id = $1", [id])).rows[0].answer, null);
    assert.deepEqual(await outbox(), []);
  });

  /** Writes a comment command row for each item on a transaction it leaves open, and returns that transaction's client. */
  async function openDelivery(ids: string[], body: string) {
    const c = await db.pool.connect();
    await c.query("begin");
    const e = (await c.query<{ id: string }>(
      "insert into event (actor, actor_id, kind, payload) values ('system', 'github', 'webhook', $1) returning id",
      [{ event: { kind: "comment", externalId: "1", repo: "acme/app", login: "pat", body, commentId: crypto.randomUUID() } }],
    )).rows[0].id;
    await writeOutboxRows(c, "comment_commands", e, ids);
    return {
      async end(commit: boolean) {
        try { await c.query(commit ? "commit" : "rollback"); } finally { c.release(); }
      },
    };
  }

  test("PBI 353: a comment command row waits while an earlier one for its item is in an open delivery, and runs after it once that commits", async () => {
    const id = await item("1", "SignOff");
    const first = await openDelivery([id], "/noop first");
    const second = await openDelivery([id], "/noop second");
    await second.end(true);
    try {
      await workOutbox(deps());
      assert.equal((await outbox()).length, 1, "the later row ran while the earlier delivery was open");
    } finally {
      await first.end(true);
    }
    await workOutbox(deps());
    assert.deepEqual(await outbox(), []);
  });

  test("PBI 353: a comment command row runs once the earlier delivery for its item rolls back", async () => {
    const id = await item("1", "SignOff");
    const first = await openDelivery([id], "/noop first");
    const second = await openDelivery([id], "/noop second");
    await second.end(true);
    await workOutbox(deps());
    await first.end(false);
    assert.equal((await outbox()).length, 1);
    await workOutbox(deps());
    assert.deepEqual(await outbox(), []);
  });

  test("PBI 353: an open delivery for one item holds back no other item's comment command rows", async () => {
    const [a, b] = [await item("1", "SignOff"), await item("2", "SignOff")];
    const open = await openDelivery([a], "/noop open");
    try {
      const done = await openDelivery([b], "/noop other");
      await done.end(true);
      await workOutbox(deps());
      assert.deepEqual(await outbox(), []);
    } finally {
      await open.end(true);
    }
  });

  test("an override into SignOff quotes the item's open question on the board", async () => {
    const id = await item("1", "Failed");
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'Sign off?')", [id]);
    await withTx(db.pool, (c) => overrideItem(c, id, "SignOff", system, "back to sign-off"));
    await workOutbox(deps());
    const [comment] = await board.comments("1");
    assert.match(comment, /Waiting for sign-off[\s\S]*\n\nSign off\?$/);
  });
});
