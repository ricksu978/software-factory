import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { withTx } from "../store/db.ts";
import { deadCellMessage, transitionItem } from "../store/items.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { stallMessage } from "../scheduler/stall.ts";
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

  test("shows a stall-failed attempt's note without its dead cell's exit code and output, which stay on Run detail", async () => {
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit2') returning id")).rows[0].id;
    const item = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '2', 't', 'InProgress') returning id", [source])).rows[0].id;
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, next_stage) values ($1, 'green') returning id", [item])).rows[0].id;
    const output = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const lastProgress = new Date("2026-11-06T08:29:00Z");
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values
         ($1, 'red', 1, 'passed', '2026-11-06T08:00:00Z', '2026-11-06T08:05:00Z', 'Wrote the step definitions'),
         ($1, 'green', 1, 'failed', '2026-11-06T08:10:00Z', '2026-11-06T08:30:00Z', $2),
         ($1, 'green', 2, 'started', '2026-11-06T08:31:00Z', null, null)`,
      [run, stallMessage("exited", 600_000, lastProgress, { code: 1, output })],
    );
    const shown = (await floor(db.pool)).productionLine.find((r) => r.id === item);
    assert.equal(shown?.message, stallMessage("exited", 600_000, lastProgress));
  });

  test("skips the factory's note on an attempt a withdrawal stopped (PBI 574), as it skips the lease note", async () => {
    const system = { actor: "system", actorId: "test" } as const;
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit3') returning id")).rows[0].id;
    const item = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '3', 't', 'InProgress') returning id", [source])).rows[0].id;
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, next_stage) values ($1, 'open-pr') returning id", [item])).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values
         ($1, 'open-pr', 1, 'passed', now() - interval '20 minutes', now() - interval '15 minutes', 'Opened PR 57'),
         ($1, 'pr-review', 1, 'started', now() - interval '10 minutes', null, null)`,
      [run],
    );
    for (const event of ["withdrawn", "requeued", "claimed"] as const) await withTx(db.pool, (c) => transitionItem(c, item, event, system));
    const shown = (await floor(db.pool)).productionLine.find((r) => r.id === item);
    assert.equal(shown?.message, "Opened PR 57");
  });

  test("skips the factory's note on an attempt a move off the board stopped (PBI 583), once the item is claimed again", async () => {
    const system = { actor: "system", actorId: "test" } as const;
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit4') returning id")).rows[0].id;
    const item = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '4', 't', 'InProgress') returning id", [source])).rows[0].id;
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, next_stage) values ($1, 'green') returning id", [item])).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values
         ($1, 'red', 1, 'passed', now() - interval '20 minutes', now() - interval '15 minutes', 'Wrote the step definitions'),
         ($1, 'green', 1, 'started', now() - interval '10 minutes', null, null)`,
      [run],
    );
    for (const event of ["taken_off_board", "claimed"] as const) await withTx(db.pool, (c) => transitionItem(c, item, event, system));
    const shown = (await floor(db.pool)).productionLine.find((r) => r.id === item);
    assert.equal(shown?.message, "Wrote the step definitions");
  });
});
