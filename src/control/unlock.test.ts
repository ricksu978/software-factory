// PBI 358: an operator unlocks an item's signed-off scenarios, sending it back to Specify and sign-off.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { withTx } from "../store/db.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { UNLOCK_STOPPED, UNLOCKED_NOTE, unlockable, unlockScenarios } from "./unlock.ts";

describe("unlockScenarios", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let sourceId: string;
  let operator: string;
  let owner: string;
  const at = new Date("2026-11-30T10:15:00Z");

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query('truncate item, backlog_source, override, "user" cascade');
    sourceId = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
    const person = async (login: string, role: string) => (await db.pool.query<{ id: string }>(
      `insert into "user" (issuer, subject, role, github_login) values ('https://dev.example.com', $1, $2, $1) returning id`, [login, role],
    )).rows[0].id;
    operator = await person("octo", "operator");
    owner = await person("pia", "viewer");
  });

  /** An item in `state` with an open run at `stage`, its scenarios locked at "abc123" and signed off by pia, or not locked. */
  let n = 358;
  async function item(state: string, stage: string, locked = true): Promise<{ id: string; run: string }> {
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state) values ($1, $2, 't', $3) returning id", [sourceId, String(n++), state],
    )).rows[0].id;
    const run = (await db.pool.query<{ id: string }>(
      `insert into run (item_id, run_number, next_stage, branch, pr_number, scenarios_sha, features_lock_sha, locked_files, signed_off_by, signed_off_at)
       values ($1, 1, $2, 'factory/pbi-358-r1', 57, 'abc123', $3, $4, $5, $6) returning id`,
      [id, stage, locked ? "abc123" : null, locked ? ["features/pbi-358.feature"] : null, locked ? owner : null, locked ? at : null],
    )).rows[0].id;
    return { id, run };
  }

  const unlock = (itemId: string) => withTx(db.pool, (c) => unlockScenarios(c, { itemId, userId: operator, reason: "the refund rule changed", at }));

  test("clears the lock and the sign-off, sends the run back to Specify and queues the item on the same run", async () => {
    const { id, run } = await item("InReview", "pr-review");
    assert.equal(await unlockable(db.pool, id), true);
    assert.equal(await unlock(id), "unlocked");
    const r = (await db.pool.query("select id, next_stage, branch, pr_number, features_lock_sha, locked_files, signed_off_by, signed_off_at from run where item_id = $1", [id])).rows;
    assert.deepEqual(r, [{ id: run, next_stage: "specify", branch: "factory/pbi-358-r1", pr_number: 57, features_lock_sha: null, locked_files: null, signed_off_by: null, signed_off_at: null }]);
    assert.equal((await db.pool.query("select state from item where id = $1", [id])).rows[0].state, "Queued");
    assert.equal(await unlockable(db.pool, id), false);
  });

  test("logs the override and an override event naming it, by the operator at the time given", async () => {
    const { id } = await item("InReview", "pr-review");
    await unlock(id);
    const o = (await db.pool.query("select scope, kind, reason, created_by, created_at, cleared_at from override where target_id = $1", [id])).rows;
    assert.deepEqual(o, [{ scope: "item", kind: "unlock_scenarios", reason: "the refund rule changed", created_by: operator, created_at: at, cleared_at: null }]);
    const e = (await db.pool.query("select actor, actor_id, payload, at from event where item_id = $1 and kind = 'override'", [id])).rows;
    assert.deepEqual(e, [{
      actor: "human", actor_id: operator, at,
      payload: { from: "InReview", to: "Queued", reason: "the refund rule changed", kind: "unlock_scenarios" },
    }]);
  });

  test("closes an open question with a note that the scenarios were unlocked, and leaves an answered one alone", async () => {
    const { id } = await item("NeedsInput", "address");
    await db.pool.query("insert into question (item_id, kind, body, answer, answered_at) values ($1, 'needs_input', 'Which currency?', 'EUR', now())", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'needs_input', 'CI failed')", [id]);
    await unlock(id);
    const q = (await db.pool.query("select body, answer, closed_at, closed_note from question where item_id = $1 order by body", [id])).rows;
    assert.deepEqual(q, [
      { body: "CI failed", answer: null, closed_at: at, closed_note: UNLOCKED_NOTE },
      { body: "Which currency?", answer: "EUR", closed_at: null, closed_note: null },
    ]);
  });

  test("stops an InProgress item's started attempt and fences its cell", async () => {
    const { id, run } = await item("InProgress", "green");
    await db.pool.query("update item set lease_generation = 3, lease_owner = 'cell', lease_expires = now() + interval '5 minutes' where id = $1", [id]);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, 'green', 1, 'started', now())", [run]);
    await unlock(id);
    const s = (await db.pool.query("select status, ended_at, message from stage_run where run_id = $1", [run])).rows;
    assert.deepEqual(s, [{ status: "stopped", ended_at: at, message: UNLOCK_STOPPED }]);
    const i = (await db.pool.query("select state, lease_generation, lease_owner from item where id = $1", [id])).rows[0];
    assert.deepEqual(i, { state: "Queued", lease_generation: 4, lease_owner: null });
  });

  test("writes nothing for an item whose open run has no lock, one with no open run, or an Accepted one", async () => {
    const specify = await item("InProgress", "specify", false);
    const done = await item("Done", "address");
    await db.pool.query("update run set ended_at = now() where id = $1", [done.run]);
    const accepted = await item("Accepted", "address");
    for (const { id } of [specify, done, accepted]) {
      assert.equal(await unlockable(db.pool, id), false);
      assert.equal(await unlock(id), "no_lock");
    }
    assert.equal((await db.pool.query("select count(*)::int as n from override")).rows[0].n, 0);
    assert.equal((await db.pool.query("select count(*)::int as n from event where kind = 'override'")).rows[0].n, 0);
  });
  // A merge webhook locks the item, then the run. The unlock takes them in the same order, so it waits for the merge
  // instead of deadlocking with it, and then finds the item Accepted and nothing to unlock.
  test("an unlock racing a merge waits for it, then finds nothing to unlock", async () => {
    const { id, run } = await item("InReview", "pr-review");
    const merge = await db.pool.connect();
    try {
      await merge.query("begin");
      await merge.query("select state from item where id = $1 for update", [id]);
      await merge.query("update item set state = 'Accepted' where id = $1", [id]);
      const unlocking = unlock(id);
      await new Promise((r) => setTimeout(r, 300));
      await merge.query("update run set merge_sha = 'm1' where id = $1", [run]);
      await merge.query("commit");
      assert.equal(await unlocking, "no_lock");
    } finally {
      merge.release();
    }
    assert.equal((await db.pool.query("select features_lock_sha from run where id = $1", [run])).rows[0].features_lock_sha, "abc123");
  });
});
