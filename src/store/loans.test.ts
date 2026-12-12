// PBI 735: a claim into a lent slot records its lender, the claim filter that keeps an open-pr item out of a lent slot
// at review capacity, and the loans the scheduler recalls.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { withTx } from "./db.ts";
import { claimNext, transitionItem } from "./items.ts";
import { loanOf, openLoans, recallLoan } from "./loans.ts";
import { dbTest, startTestDb } from "./test-db.ts";

describe("slot loans", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let source: string;

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query(`truncate item, backlog_source cascade`);
    source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
  });

  async function item(name: string, state: string, rank: number, nextStage?: string): Promise<string> {
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state, backlog_rank) values ($1, $2, $2, $3, $4) returning id",
      [source, name, state, rank],
    )).rows[0].id;
    if (nextStage) await db.pool.query("insert into run (item_id, run_number, next_stage) values ($1, 1, $2)", [id, nextStage]);
    return id;
  }
  const claim = (o: Parameters<typeof claimNext>[3] = {}) => withTx(db.pool, (c) => claimNext(c, "scheduler", new Date(), o));

  test("noOpenPr passes over an item whose run resumes at open-pr", async () => {
    await item("O", "Queued", 1, "open-pr");
    const g = await item("G", "Queued", 2, "green");
    assert.equal((await claim({ noOpenPr: true }))?.itemId, g);
    assert.equal(await claim({ noOpenPr: true }), null);
  });

  test("a claim into a lent slot records its lender, and a later claim of the item doesn't", async () => {
    const p = await item("P", "Queued", 1, "pr-review");
    const b = await item("B", "Queued", 2);
    assert.equal((await claim({ only: [b], lentBy: p }))?.itemId, b);
    assert.deepEqual(await loanOf(db.pool, b), { lender: p, recalled: false });
    assert.deepEqual(await openLoans(db.pool), [{ borrower: b, lender: p }]);
    await withTx(db.pool, (c) => transitionItem(c, b, "lease_expired", { actor: "system", actorId: "unit" }));
    assert.equal(await loanOf(db.pool, b), null, "the loan ends with the claim");
    assert.deepEqual(await openLoans(db.pool), []);
    assert.equal((await claim({ only: [b] }))?.itemId, b);
    assert.equal(await loanOf(db.pool, b), null);
  });

  test("a recalled loan is no longer open, and its borrower reads it recalled", async () => {
    const p = await item("P", "Queued", 1, "pr-review");
    const b = await item("B", "Queued", 2);
    await claim({ only: [b], lentBy: p });
    await recallLoan(db.pool, b);
    assert.deepEqual(await loanOf(db.pool, b), { lender: p, recalled: true });
    assert.deepEqual(await openLoans(db.pool), []);
  });

  test("a loan whose lender is running is settled, so it isn't open", async () => {
    const p = await item("P", "Queued", 1, "pr-review");
    const b = await item("B", "Queued", 2);
    await claim({ only: [b], lentBy: p });
    await claim({ only: [p] });
    assert.deepEqual(await openLoans(db.pool), []);
  });
});
