// PBI 583: an item a board read left out while its issue stayed open and labelled has a first miss recorded, moves to
// NeedsInput on the second, and goes back once a read holds it again. While it's off the board nothing claims it.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { BACK_ON_BOARD } from "../core/questions.ts";
import { answered } from "../api/reads.ts";
import { decide } from "../control/decisions.ts";
import { askAgain, heldAgain, firstMiss, moveOffBoard, OFF_BOARD_LINE, recordMiss } from "./board-misses.ts";
import { readStartLines } from "../worker/start-lines.ts";
import { withTx } from "./db.ts";
import { checkStalls, STALL_TIMEOUT_MS } from "../scheduler/stall.ts";
import { claimNext, ITEM_TAKEN_OFF_BOARD, ITEM_WITHDRAWN, LEASE_RAN_OUT, prWork, transitionItem } from "./items.ts";
import { dbTest, startTestDb } from "./test-db.ts";

const system = { actor: "system", actorId: "unit" } as const;
const NOW = new Date("2026-12-18T12:00:00Z");

describe("board misses", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let source: string;

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query(`truncate item, backlog_source, "user" cascade`);
    source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
  });

  async function item(name: string, state: string, pr = false): Promise<string> {
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state, backlog_rank) values ($1, $2, $2, $3, 1) returning id",
      [source, name, state],
    )).rows[0].id;
    await db.pool.query("insert into run (item_id, run_number, next_stage, pr_number) values ($1, 1, 'green', $2)", [id, pr ? 7 : null]);
    return id;
  }
  const state = async (id: string) => (await db.pool.query<{ state: string }>("select state from item where id = $1", [id])).rows[0].state;
  const offBoard = async (id: string) => (await db.pool.query<{ f: string | null }>("select off_board_from as f from item where id = $1", [id])).rows[0].f;
  const openQuestions = async (id: string) => (await db.pool.query(
    "select 1 from question where item_id = $1 and answer is null and closed_at is null", [id])).rowCount;
  const claim = () => withTx(db.pool, (c) => claimNext(c, "scheduler", NOW));

  async function moved(id: string): Promise<void> {
    assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "recorded" });
    assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "again", at: NOW });
    assert.equal(await moveOffBoard(db.pool, id, "the question", system), true);
  }

  test("the first miss is recorded and moves nothing, and a read that holds the item clears it", async () => {
    const id = await item("1", "InProgress");
    assert.equal(await firstMiss(db.pool, id), null);
    assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "recorded" });
    assert.deepEqual(await firstMiss(db.pool, id), NOW);
    assert.equal(await state(id), "InProgress");
    assert.equal(await heldAgain(db.pool, id, system), true);
    assert.equal(await firstMiss(db.pool, id), null);
    assert.equal(await heldAgain(db.pool, id, system), false, "an item with nothing recorded changes nothing");
  });

  test("a miss is recorded only for a Queued, InProgress or InReview item", async () => {
    for (const s of ["Eligible", "NotReady", "SignOff", "NeedsInput", "FeatureChangeRequest"]) {
      const id = await item(`s-${s}`, s);
      assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "none" }, s);
      assert.equal(await firstMiss(db.pool, id), null, s);
    }
  });

  test("the second miss moves the item to NeedsInput with its question, fences an InProgress cell, and a third asks nothing more", async () => {
    const id = await item("1", "InProgress");
    await db.pool.query("update item set lease_owner = 'cell', lease_expires = now() + interval '5 minutes' where id = $1", [id]);
    await moved(id);
    const row = (await db.pool.query("select state, lease_owner, off_board_from from item where id = $1", [id])).rows[0];
    assert.deepEqual(row, { state: "NeedsInput", lease_owner: null, off_board_from: "InProgress" });
    assert.equal(await openQuestions(id), 1);
    assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "none" });
    assert.equal(await moveOffBoard(db.pool, id, "again", system), false);
    assert.equal(await openQuestions(id), 1);
  });

  test("an item moved from InProgress or Queued, held again, has its question answered by the factory and is claimed from NeedsInput", async () => {
    const id = await item("1", "Queued");
    await moved(id);
    assert.equal(await claim(), null, "an item off the board isn't claimed");
    assert.equal(await heldAgain(db.pool, id, system), true);
    const q = (await db.pool.query("select answer, answered_by from question where item_id = $1", [id])).rows;
    assert.deepEqual(q, [{ answer: BACK_ON_BOARD, answered_by: null }]);
    assert.equal(await state(id), "NeedsInput");
    assert.equal(await offBoard(id), null);
    assert.equal((await claim())?.itemId, id);
  });

  test("taking an InProgress item off the board stops its started attempts, so the stall check leaves its next claim alone", async () => {
    const id = await item("1", "InProgress");
    const run = (await db.pool.query<{ id: string }>("select id from run where item_id = $1", [id])).rows[0].id;
    const old = new Date(NOW.getTime() - 60 * 60_000);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, 'green', 1, 'started', $2)", [run, old]);
    await moved(id);
    const a = (await db.pool.query("select status, message from stage_run where run_id = $1", [run])).rows;
    assert.deepEqual(a, [{ status: "stopped", message: ITEM_TAKEN_OFF_BOARD }]);
    assert.notEqual(ITEM_TAKEN_OFF_BOARD, ITEM_WITHDRAWN);
    assert.notEqual(ITEM_TAKEN_OFF_BOARD, LEASE_RAN_OUT);
    assert.equal(await heldAgain(db.pool, id, system), true);
    assert.equal((await claim())?.itemId, id);
    const stalled = await checkStalls({ pool: db.pool, now: NOW, stallTimeoutMs: STALL_TIMEOUT_MS, exited: async () => false });
    assert.deepEqual(stalled, []);
    assert.equal(await state(id), "InProgress", "the fresh claim keeps its cell");
    const tries = (await db.pool.query("select count(*)::int as n from stage_run where run_id = $1 and status = 'failed'", [run])).rows[0].n;
    assert.equal(tries, 0, "no try is spent");
  });

  test("an item moved from InReview, held again, goes back to InReview", async () => {
    const id = await item("1", "InReview", true);
    await moved(id);
    assert.equal(await heldAgain(db.pool, id, system), true);
    assert.equal(await state(id), "InReview");
    assert.equal(await openQuestions(id), 0);
  });

  test("an answer while the item is off the board doesn't make it claimable, and its PR keeps no slot", async () => {
    const id = await item("1", "InProgress", true);
    await moved(id);
    await db.pool.query("update question set answer = 'Carry on', decision = 'answer', answered_at = now() where item_id = $1", [id]);
    assert.equal(await claim(), null);
    const work = (await prWork(db.pool)).find((w) => w.id === id);
    assert.deepEqual({ pr: work?.pr, keeps: work?.keeps }, { pr: true, keeps: false });
  });

  test("an answer while the item is off the board doesn't read as answered, and the next poll that leaves it out asks again", async () => {
    const id = await item("1", "InProgress", true);
    await moved(id);
    await db.pool.query("update question set answer = 'Carry on', decision = 'answer', answered_at = now() where item_id = $1", [id]);
    assert.equal(await answered(db.pool, id, "NeedsInput"), false, "the item page doesn't say it waits for a cell");
    const answeredId = (await db.pool.query<{ id: string }>("select id from question where item_id = $1", [id])).rows[0].id;
    assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "reask", answered: answeredId });
    assert.equal(await askAgain(db.pool, id, "the question"), true);
    assert.equal(await openQuestions(id), 1, "it's back under Waiting on you, with a new 5-day limit");
    assert.equal(await askAgain(db.pool, id, "the question"), false, "a second ask finds the open question");
    assert.deepEqual(await recordMiss(db.pool, id, NOW), { kind: "none" });
    assert.equal(await claim(), null);
    assert.equal(await heldAgain(db.pool, id, system), true);
    assert.equal(await openQuestions(id), 0);
    assert.equal((await claim())?.itemId, id);
  });

  test("timing out keeps the item off the board, and a late answer reopens its question in NeedsInput, unclaimed, until a read holds it", async () => {
    const id = await item("1", "InProgress", true);
    await moved(id);
    await withTx(db.pool, (c) => transitionItem(c, id, "timed_out", system));
    assert.equal(await state(id), "Abandoned");
    assert.equal(await offBoard(id), "InProgress");
    const user = (await db.pool.query<{ id: string }>(
      `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'olu', 'olu', 'operator', false) returning id`,
    )).rows[0].id;
    assert.equal(await withTx(db.pool, (c) => decide(c, { itemId: id, userId: user, kind: "answer", text: "Carry on", via: "dashboard" })), "applied");
    assert.equal(await state(id), "NeedsInput");
    assert.equal(await offBoard(id), "InProgress");
    const last = (await db.pool.query<{ event: string }>(
      "select payload->>'event' as event from event where item_id = $1 and kind = 'transition' order by at desc, id desc limit 1", [id],
    )).rows[0];
    assert.equal(last.event, "reopened_question", "the move a re-queue makes, so no new edge");
    assert.equal(await openQuestions(id), 1, "the question is open again, with its clock reset");
    assert.equal(await claim(), null);
    assert.equal(await heldAgain(db.pool, id, system), true);
    assert.equal(await openQuestions(id), 0);
    assert.equal((await claim())?.itemId, id);
  });

  test("a re-queue of an item that timed out off the board keeps the mark, so an answer then doesn't get it claimed", async () => {
    const id = await item("1", "InProgress", true);
    await moved(id);
    await withTx(db.pool, (c) => transitionItem(c, id, "timed_out", system));
    await withTx(db.pool, (c) => transitionItem(c, id, "reopened_question", system, { question: "the question" }));
    assert.equal(await state(id), "NeedsInput");
    assert.equal(await offBoard(id), "InProgress");
    const user = (await db.pool.query<{ id: string }>(
      `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://dev.example.com', 'olu', 'olu', 'operator', false) returning id`,
    )).rows[0].id;
    assert.equal(await withTx(db.pool, (c) => decide(c, { itemId: id, userId: user, kind: "answer", text: "Carry on", via: "dashboard" })), "applied");
    assert.equal(await claim(), null);
    assert.equal(await heldAgain(db.pool, id, system), true);
    assert.equal((await claim())?.itemId, id);
  });

  test("an operator's re-queue out of Abandoned clears the off-board mark", async () => {
    const id = await item("1", "InProgress", true);
    await moved(id);
    await withTx(db.pool, (c) => transitionItem(c, id, "timed_out", system));
    await withTx(db.pool, (c) => transitionItem(c, id, "requeued", system));
    assert.equal(await offBoard(id), null);
  });

  test("the worker prints the start line as it starts (#583)", async () => {
    const lines = await readStartLines();
    assert.ok(lines.some((l) => l.file === "583.ts" && "line" in l && l.line === OFF_BOARD_LINE));
  });

  test("leaving NeedsInput another way, or moving outside the states a miss counts in, clears the miss and the mark", async () => {
    const off = await item("1", "InProgress", true);
    await moved(off);
    await withTx(db.pool, (c) => transitionItem(c, off, "withdrawn", system));
    assert.equal(await firstMiss(db.pool, off), null);
    assert.equal(await offBoard(off), null);
    const missed = await item("2", "InProgress");
    await recordMiss(db.pool, missed, NOW);
    await withTx(db.pool, (c) => transitionItem(c, missed, "lease_expired", system));
    assert.deepEqual(await firstMiss(db.pool, missed), NOW, "a move within the states a miss counts in keeps it");
    await withTx(db.pool, (c) => transitionItem(c, missed, "withdrawn", system));
    assert.equal(await firstMiss(db.pool, missed), null);
  });
});
