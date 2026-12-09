import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { itemPolicies } from "./policy-results.ts";
import { dbTest, startTestDb } from "./test-db.ts";

describe("an item's policy results as its page shows them (PBI 339)", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  const item = async () => {
    const s = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', gen_random_uuid()::text) returning id")).rows[0].id;
    return (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '1', 't', 'Eligible') returning id", [s])).rows[0].id;
  };
  /** One readiness check at `at`: each row is [index, criterion, status, reason]. */
  const check = async (id: string, at: string, rows: [number, string, string, string][]) => {
    for (const [i, criterion, status, reason] of rows) {
      await db.pool.query("insert into policy_result (item_id, file, source, criterion_index, criterion, status, reason, at) values ($1, 'dor', 'repo', $2, $3, $4, $5, $6)",
        [id, i, criterion, status, reason, at]);
    }
  };
  const shown = async (id: string) => (await itemPolicies(db.pool, id)).map((p) => [p.criterion, p.status, p.reason]);

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db.stop();
  });

  test("a flag an earlier check raised is gone once the newest check raises none", async () => {
    const id = await item();
    await check(id, "2026-11-28T09:00:00Z", [[0, "readiness flag", "failed", "The item text names a customer"], [1, "One", "failed", "too big"], [2, "Two", "passed", ""]]);
    await check(id, "2026-11-28T10:00:00Z", [[1, "One", "passed", ""], [2, "Two", "passed", ""]]);
    assert.deepEqual(await shown(id), [["One", "passed", ""], ["Two", "passed", ""]]);
  });

  test("every flag the newest check raised shows, and none an earlier check raised", async () => {
    const id = await item();
    await check(id, "2026-11-28T09:00:00Z", [[0, "readiness flag", "failed", "The item text links a private document"], [1, "One", "passed", ""]]);
    await check(id, "2026-11-28T10:00:00Z", [[0, "readiness flag", "failed", "The item text names a customer"], [0, "readiness flag", "failed", "The item text contains a password"], [1, "One", "passed", ""]]);
    const rows = await shown(id);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.filter((r) => r[0] === "readiness flag").map((r) => r[2]).sort(), ["The item text contains a password", "The item text names a customer"]);
    assert.deepEqual(rows.at(-1), ["One", "passed", ""]);
  });

  test("each dor.md line keeps the newest result it has", async () => {
    const id = await item();
    await check(id, "2026-11-28T09:00:00Z", [[1, "One", "failed", "too big"], [2, "Two", "passed", ""]]);
    await check(id, "2026-11-28T10:00:00Z", [[0, "The factory doesn't know this item's repo", "failed", "x"]]);
    assert.deepEqual(await shown(id), [["The factory doesn't know this item's repo", "failed", "x"], ["One", "failed", "too big"], ["Two", "passed", ""]]);
  });

  test("a line the file no longer has shows nothing once a newer check judged the current lines (PBI 478)", async () => {
    const id = await item();
    await check(id, "2026-11-28T09:00:00Z", [[1, "One", "passed", ""], [2, "Two", "passed", ""], [3, "Three", "failed", "no owner"]]);
    await check(id, "2026-11-28T10:00:00Z", [[1, "One", "passed", ""], [2, "Three", "passed", ""]]);
    await check(id, "2026-11-28T11:00:00Z", [[0, "readiness flag", "failed", "a password"]]);
    assert.deepEqual(await shown(id), [["readiness flag", "failed", "a password"], ["One", "passed", ""], ["Three", "passed", ""]]);
  });
});
