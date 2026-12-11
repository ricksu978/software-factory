import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deadCellMessage } from "../store/items.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { floor, tokenBanner } from "./reads.ts";

describe("tokenBanner", () => {
  const day = 86_400_000;
  test("shows within 30 days of the token's 365-day life, and not before", () => {
    const now = Date.parse("2027-11-01T00:00:00Z");
    assert.match(tokenBanner({ CLAUDE_TOKEN_CREATED_AT: new Date(now - 340 * day).toISOString() }, now) ?? "", /expires in 25 days/);
    assert.equal(tokenBanner({ CLAUDE_TOKEN_CREATED_AT: new Date(now - 300 * day).toISOString() }, now), null);
    assert.equal(tokenBanner({}, now), null);
  });
});

describe("floor's last agent message (PBI 719)", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });

  test("skips the factory's note on an attempt whose dead cell's exit code and output it gives, as it skips the plain lease note", async () => {
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
    const item = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '1', 't', 'InProgress') returning id", [source])).rows[0].id;
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, next_stage) values ($1, 'green') returning id", [item])).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values
         ($1, 'red', 1, 'passed', '2026-11-06T08:00:00Z', '2026-11-06T08:05:00Z', 'Wrote the step definitions'),
         ($1, 'green', 1, 'stopped', '2026-11-06T08:10:00Z', '2026-11-06T08:30:00Z', $2)`,
      [run, deadCellMessage({ code: 1, output: "boom\n" })],
    );
    const shown = (await floor(db.pool)).productionLine.find((r) => r.id === item);
    assert.equal(shown?.message, "Wrote the step definitions");
  });
});
