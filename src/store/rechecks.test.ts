import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { failedItems, failedOnMain } from "./rechecks.ts";
import { dbTest, startTestDb } from "./test-db.ts";

describe("Failed items the factory re-checks (PBI 369)", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  const at = (t: string) => new Date(`2026-11-20T${t}:00Z`);
  const item = async (n: string, state: string, moves: [string, string, string][], rechecks: string[] = []) => {
    const s = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', gen_random_uuid()::text) returning id")).rows[0].id;
    const id = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, $2, 't', $3) returning id", [s, n, state])).rows[0].id;
    for (const [t, to, event] of moves) {
      await db.pool.query("insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'transition', $3)", [at(t), id, JSON.stringify({ to, event })]);
    }
    for (const t of rechecks) await db.pool.query("insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'recheck', '{}')", [at(t), id]);
    return id;
  };

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db.stop();
  });

  test("only an item whose last move to Failed was dod_failed is listed, with its newest re-check since that move", async () => {
    const charged = await item("1", "Failed", [["08:00", "Failed", "dod_failed"]], ["10:00", "12:00"]);
    const fresh = await item("2", "Failed", [["08:00", "Failed", "dod_failed"]]);
    await item("3", "Failed", [["08:00", "Failed", "retries_exhausted"]]);
    // Failed on main, re-checked back to Accepted, then failed on main again: the earlier re-check doesn't count.
    const again = await item("4", "Failed", [["06:00", "Failed", "dod_failed"], ["07:00", "Accepted", "rechecked"], ["09:00", "Failed", "dod_failed"]], ["07:00"]);
    await item("5", "Accepted", [["08:00", "Failed", "dod_failed"], ["09:00", "Accepted", "rechecked"]]);
    const rows = await failedOnMain(db.pool);
    assert.deepEqual(rows.map((r) => [r.id, r.rechecked?.toISOString() ?? null]).sort(), [
      [charged, at("12:00").toISOString()], [fresh, null], [again, null],
    ].sort());
    assert.deepEqual((await failedOnMain(db.pool, fresh)).map((r) => r.id), [fresh]);
  });

  test("gives each item the time of its last move to Failed", async () => {
    const again = await item("6", "Failed", [["06:00", "Failed", "dod_failed"], ["07:00", "Accepted", "rechecked"], ["09:00", "Failed", "dod_failed"]]);
    const row = (await failedOnMain(db.pool, again))[0];
    assert.equal(row.failed_at.toISOString(), at("09:00").toISOString());
  });

  // PBI 337: Floor's "Failed" list takes every Failed item, whichever way it failed.
  test("every Failed item is listed once, with its last move to Failed and that move's event, oldest failure first", async () => {
    const retries = await item("7", "Failed", [["05:00", "Failed", "retries_exhausted"]]);
    const twice = await item("8", "Failed", [["01:00", "Failed", "dod_failed"], ["02:00", "Queued", "requeued"], ["04:00", "Failed", "retries_exhausted"]]);
    const requeued = await item("9", "Queued", [["03:00", "Failed", "retries_exhausted"], ["03:30", "Queued", "requeued"]]);
    const rows = (await failedItems(db.pool)).filter((r) => [retries, twice, requeued].includes(r.id));
    assert.deepEqual(rows.map((r) => [r.id, r.external_id, r.event, r.failed_at?.toISOString()]), [
      [twice, "8", "retries_exhausted", at("04:00").toISOString()],
      [retries, "7", "retries_exhausted", at("05:00").toISOString()],
    ]);
    const onMain = (await failedItems(db.pool)).find((r) => r.external_id === "1");
    assert.equal(onMain?.event, "dod_failed");
  });

  // PBI 549: an item whose cell died three times in a row at one stage names that stage.
  test("a Failed item's row carries the stage its move to Failed names, and null when the move names none", async () => {
    const died = await item("12", "Failed", []);
    await db.pool.query("insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'transition', $3)",
      [at("05:00"), died, JSON.stringify({ to: "Failed", event: "cell_died", stageId: "green", deaths: 3 })]);
    const retries = await item("13", "Failed", [["05:00", "Failed", "retries_exhausted"]]);
    const rows = await failedItems(db.pool);
    assert.equal(rows.find((r) => r.id === died)?.stage, "green");
    assert.equal(rows.find((r) => r.id === retries)?.stage, null);
  });

  // PBI 474: a Failed item whose issue a poll read as closed is out of Floor's "Failed" list and "Waiting on you".
  test("an item whose issue is closed is left out of the Failed list, and of failed on main when asked for open issues only", async () => {
    const closed = await item("10", "Failed", [["05:00", "Failed", "dod_failed"]]);
    const open = await item("11", "Failed", [["05:00", "Failed", "dod_failed"]]);
    await db.pool.query("update item set issue_closed = true where id = $1", [closed]);
    const listed = (await failedItems(db.pool)).map((r) => r.id);
    assert.ok(listed.includes(open));
    assert.ok(!listed.includes(closed));
    const waiting = (await failedOnMain(db.pool, null, { openIssues: true })).map((r) => r.id);
    assert.ok(waiting.includes(open));
    assert.ok(!waiting.includes(closed));
    // Run detail still reads the item's re-check, its issue closed or not.
    assert.deepEqual((await failedOnMain(db.pool, closed)).map((r) => r.id), [closed]);
  });
});
