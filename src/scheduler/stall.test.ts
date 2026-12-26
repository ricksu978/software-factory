import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { checkStalls, STALL_TIMEOUT_MS, stallFindings, stallMessage } from "./stall.ts";

const t0 = new Date("2026-12-18T10:00:00Z");
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);

test("a stall's message names the timeout, and an exit's says the cell exited without a result (PBI 739)", () => {
  assert.match(stallMessage("stalled", STALL_TIMEOUT_MS, t0), /^Stalled: .*since 2026-12-18T10:00:00\.000Z, past the 10-minute stall timeout/);
  assert.match(stallMessage("stalled", 90_000, t0), /1\.5-minute stall timeout/);
  assert.match(stallMessage("exited", STALL_TIMEOUT_MS, t0), /cell exited without reporting a result/);
});

test("a stall's carry holds its message, then what the attempt was briefed with, without an earlier stall's message (#1292)", () => {
  const earlier = stallMessage("stalled", STALL_TIMEOUT_MS, t0);
  const now = stallMessage("exited", STALL_TIMEOUT_MS, at(30));
  assert.deepEqual(stallFindings(now, [earlier, "CI failed on c0ffee1: the check \"ci\" failed"]), [now, "CI failed on c0ffee1: the check \"ci\" failed"]);
  assert.deepEqual(stallFindings(now, null), [now]);
});

describe("checkStalls (PBI 739)", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let source: string;

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query("truncate item, backlog_source cascade");
    source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
  });

  /** An InProgress item leased to `cell-a` until `until`, its run at `stage`, with `earlier` attempts there before a started one. */
  async function running(stage: string, opts: { progress?: Date | null; earlier?: { status: string; carry?: number }[]; until?: Date } = {}) {
    const item = (await db.pool.query<{ id: string }>(
      `insert into item (source_id, external_id, title, state, lease_owner, lease_expires, lease_generation)
       values ($1, gen_random_uuid()::text, 't', 'InProgress', 'cell-a', $2, 3) returning id`, [source, opts.until ?? at(60)])).rows[0].id;
    const run = (await db.pool.query<{ id: string }>(
      "insert into run (item_id, next_stage, execution_name) values ($1, $2, 'cell-a') returning id", [item, stage])).rows[0].id;
    const earlier = opts.earlier ?? [];
    for (const [i, e] of earlier.entries()) {
      await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, retry_carry) values ($1, $2, $3, $4, $5::jsonb)",
        [run, stage, i + 1, e.status, e.carry === undefined ? null : JSON.stringify({ tried: e.carry, findings: [] })]);
    }
    const attempt = earlier.length + 1;
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, $2, $3, 'started', $4)",
      [run, stage, attempt, opts.progress === undefined ? t0 : opts.progress]);
    return { item, run, attempt };
  }
  const check = (now: Date, exited = false) =>
    checkStalls({ pool: db.pool, now, stallTimeoutMs: STALL_TIMEOUT_MS, exited: async () => exited });
  const attemptRow = async (run: string, attempt: number) =>
    (await db.pool.query("select status, ended_at, message, failure_reason, retry_carry from stage_run where run_id = $1 and attempt = $2", [run, attempt])).rows[0];
  const itemRow = async (id: string) =>
    (await db.pool.query("select state, lease_owner, lease_expires, lease_generation from item where id = $1", [id])).rows[0];

  test("hands the retry the findings the stalled attempt was briefed with, after the stall's message (#1292)", async () => {
    const a = await running("green", { earlier: [{ status: "failed" }] });
    const lint = "commands.lint `npm run lint` exited 1: src/totals.ts:12 unused variable";
    await db.pool.query("update stage_run set briefed_findings = $2::jsonb where run_id = $1 and attempt = 2", [a.run, JSON.stringify([lint])]);
    await check(at(10));
    const carry = (await attemptRow(a.run, 2)).retry_carry;
    assert.equal(carry.findings.length, 2);
    assert.match(carry.findings[0], /^Stalled: /);
    assert.equal(carry.findings[1], lint);
  });

  test("leaves an attempt alone until the stall timeout has passed since its last progress", async () => {
    const a = await running("green", { progress: at(8) });
    assert.deepEqual(await check(at(17.99)), []);
    assert.equal((await attemptRow(a.run, 1)).status, "started");
    assert.equal((await itemRow(a.item)).lease_owner, "cell-a");
  });

  test("fails a silent attempt at the timeout, releases the lease and requeues an item with tries left, carrying the tries", async () => {
    const a = await running("green", { earlier: [{ status: "failed" }, { status: "failed" }] });
    assert.deepEqual(await check(at(10)), [{ itemId: a.item, runId: a.run, stageId: "green", attempt: 3, reason: "stalled" }]);
    const s = await attemptRow(a.run, 3);
    assert.equal(s.status, "failed");
    assert.equal(s.ended_at.toISOString(), at(10).toISOString());
    assert.match(s.message, /10-minute stall timeout/);
    // #756: a failed attempt's reason is never empty, so the stall says why.
    assert.equal(s.failure_reason, s.message);
    assert.equal(s.retry_carry.tried, 3);
    const i = await itemRow(a.item);
    assert.deepEqual([i.state, i.lease_owner, i.lease_expires, i.lease_generation], ["Queued", null, null, 4]);
  });

  test("doesn't fail an attempt whose progress moved on after the check read it, before its transaction", async () => {
    const a = await running("green");
    const stalled = await checkStalls({
      pool: db.pool, now: at(10), stallTimeoutMs: STALL_TIMEOUT_MS,
      // The cell API takes a progress report while the check is still looking at the cells it read.
      exited: async () => {
        await db.pool.query("update stage_run set progress_at = $2 where run_id = $1", [a.run, at(9.5)]);
        return false;
      },
    });
    assert.deepEqual(stalled, []);
    assert.equal((await attemptRow(a.run, 1)).status, "started");
    const i = await itemRow(a.item);
    assert.deepEqual([i.state, i.lease_owner], ["InProgress", "cell-a"]);
  });

  test("fails an attempt whose cell exited at once, without waiting out the timeout", async () => {
    const a = await running("green");
    assert.equal((await check(at(1), true))[0]?.reason, "exited");
    const s = await attemptRow(a.run, 1);
    assert.match(s.message, /exited without reporting a result/);
    assert.equal(s.failure_reason, s.message);
  });

  test("the stall that spends green's last try sends the item to Failed through retries_exhausted", async () => {
    const a = await running("green", { earlier: [{ status: "failed", carry: 2 }, { status: "stopped" }, { status: "failed" }] });
    await check(at(10));
    // An exhausted attempt carries no tries, as the engine's doesn't, so a re-queue gives the next claim green's full tries.
    assert.equal((await attemptRow(a.run, 4)).retry_carry, null);
    assert.equal((await itemRow(a.item)).state, "Failed");
    // The board's comment on the move to Failed carries the payload's question, so it says the attempt stalled.
    const ev = await db.pool.query("select payload from event where item_id = $1 order by at desc limit 1", [a.item]);
    assert.match(ev.rows[0].payload.question, /^Stalled:/);
  });

  test("a stalled attempt of a step the SOP doesn't list, a base merge, asks a question instead of failing the item", async () => {
    const a = await running("merge");
    assert.equal((await check(at(10)))[0]?.stageId, "merge");
    assert.equal((await itemRow(a.item)).state, "NeedsInput");
    const q = await db.pool.query("select body from question where item_id = $1", [a.item]);
    assert.match(q.rows[0].body, /merge attempt 1 used up the stage's tries\. Stalled:/);
  });

  test("a stage that goes to needs_input on failure asks a question once its tries are spent", async () => {
    const a = await running("understand");
    await check(at(10));
    assert.equal((await itemRow(a.item)).state, "NeedsInput");
    const q = await db.pool.query("select kind, body from question where item_id = $1", [a.item]);
    assert.equal(q.rows[0].kind, "needs_input");
    assert.match(q.rows[0].body, /understand attempt 1 used up the stage's tries\. Stalled:/);
  });

  test("green's stall counts every earlier green attempt in the claim, a passed one too, as the engine's budget does", async () => {
    // Green 1 passed, open-pr sent the item back in the same claim, green 2 and 3 failed: green 4 is the last of 4 tries.
    const a = await running("green", { earlier: [{ status: "passed" }, { status: "failed" }, { status: "failed" }] });
    await claimAt(a, [-30, -5, -3, -1], -40);
    await check(at(10));
    assert.equal((await attemptRow(a.run, 4)).retry_carry, null);
    assert.equal((await itemRow(a.item)).state, "Failed");
  });

  /** Sets each attempt's start, minutes from t0, and records the item's `claimed` transition at `claimed` minutes. */
  async function claimAt(a: { item: string; run: string }, starts: number[], claimed: number) {
    for (const [i, m] of starts.entries()) {
      await db.pool.query("update stage_run set started_at = $3 where run_id = $1 and attempt = $2", [a.run, i + 1, at(m)]);
    }
    await db.pool.query(
      "insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'transition', '{\"event\":\"claimed\"}'::jsonb)",
      [at(claimed), a.item]);
  }

  test("green's stall counts only the current claim's green attempts, so a pass in an ended claim spends none", async () => {
    // Claim 1: green 1 passed. Claim 2: green 2 and 3 failed, green 4 stalls with one of the claim's 4 tries left.
    const a = await running("green", { earlier: [{ status: "passed" }, { status: "failed" }, { status: "failed" }] });
    await claimAt(a, [-30, -5, -3, -1], -10);
    await check(at(10));
    assert.equal((await attemptRow(a.run, 4)).retry_carry.tried, 3);
    assert.equal((await itemRow(a.item)).state, "Queued");
  });

  test("green's stall adds the tries the run's last failed green attempt carried into this claim", async () => {
    // Claim 1 ended on green 1 failed with 2 tries carried. Claim 2: green 2 failed, green 3 stalls on the last try.
    const a = await running("green", { earlier: [{ status: "failed", carry: 2 }, { status: "failed" }] });
    await claimAt(a, [-30, -5, -1], -10);
    await check(at(10));
    assert.equal((await attemptRow(a.run, 3)).retry_carry, null);
    assert.equal((await itemRow(a.item)).state, "Failed");
  });

  test("another stage's tries still count back only to a passed attempt", async () => {
    const a = await running("red", { earlier: [{ status: "failed" }, { status: "passed" }] });
    await check(at(10));
    assert.equal((await attemptRow(a.run, 3)).retry_carry.tried, 1);
  });

  test("another stage's stall counts only the current claim's attempts, so a re-queue after its tries ran out gets them all", async () => {
    // Claim 1: red 1 to 3 failed, the last exhausted with no carry, and a person re-queued the item. Claim 2: red 4 stalls.
    const a = await running("red", { earlier: [{ status: "failed", carry: 1 }, { status: "failed", carry: 2 }, { status: "failed" }] });
    await claimAt(a, [-50, -40, -30, -1], -10);
    await check(at(10));
    assert.equal((await attemptRow(a.run, 4)).retry_carry.tried, 1);
    assert.equal((await itemRow(a.item)).state, "Queued");
  });

  test("another stage's stall adds the tries its last attempt before the claim carried into it", async () => {
    // Claim 1 ended on red 1 failed with 1 try carried. Claim 2: red 2 failed, red 3 stalls on red's last try.
    const a = await running("red", { earlier: [{ status: "failed", carry: 1 }, { status: "failed" }] });
    await claimAt(a, [-30, -5, -1], -10);
    await check(at(10));
    assert.equal((await attemptRow(a.run, 3)).retry_carry, null);
    assert.equal((await itemRow(a.item)).state, "NeedsInput");
  });

  test("a claim the factory stopped under the kill switch is left to lease expiry, its exit charged no try", async () => {
    const a = await running("green");
    await db.pool.query("update run set cell_stopped_generation = 3 where id = $1", [a.run]);
    assert.deepEqual(await check(at(11), true), []);
    assert.equal((await attemptRow(a.run, 1)).status, "started");
    assert.equal((await itemRow(a.item)).state, "InProgress");
  });

  test("an attempt with no progress time, which the cell API never saw start, isn't checked", async () => {
    const a = await running("green", { progress: null });
    assert.deepEqual(await check(at(60), true), []);
    assert.equal((await attemptRow(a.run, 1)).status, "started");
  });
  test("PBI 719: an exited cell's failed attempt gives its exit code and last lines, once the launcher can tell how it ended", async () => {
    const a = await running("green");
    let exit: { code: number; output: string } | "pending" = "pending";
    const run = (now: Date) =>
      checkStalls({ pool: db.pool, now, stallTimeoutMs: STALL_TIMEOUT_MS, exited: async () => true, exit: async () => exit });
    // Docker has removed the cell, but the watch hasn't read its exit yet: the check waits for it.
    assert.deepEqual(await run(at(1)), []);
    assert.equal((await attemptRow(a.run, 1)).status, "started");
    exit = { code: 1, output: "starting\nboom\n" };
    assert.equal((await run(at(1.25)))[0]?.reason, "exited");
    const s = await attemptRow(a.run, 1);
    assert.equal(s.status, "failed");
    assert.match(s.message, /exited without reporting a result/);
    assert.match(s.message, /exited with code 1\. Its last 2 lines of output:\nstarting\nboom$/);
    assert.equal(s.failure_reason, s.message);
  });

  test("PBI 719: an exited cell whose watch never ends is still failed at the stall timeout", async () => {
    const a = await running("green");
    const run = (now: Date) =>
      checkStalls({ pool: db.pool, now, stallTimeoutMs: STALL_TIMEOUT_MS, exited: async () => true, exit: async () => "pending" });
    assert.deepEqual(await run(at(5)), []);
    assert.equal((await run(at(10)))[0]?.reason, "stalled");
    assert.equal((await attemptRow(a.run, 1)).status, "failed");
  });

  test("PBI 719: an exited cell the launcher can't tell the exit of is failed at once, without the exit detail, as before", async () => {
    const a = await running("green");
    const r = await checkStalls({ pool: db.pool, now: at(1), stallTimeoutMs: STALL_TIMEOUT_MS, exited: async () => true, exit: async () => null });
    assert.equal(r[0]?.reason, "exited");
    const s = await attemptRow(a.run, 1);
    assert.equal(s.status, "failed");
    assert.match(s.message, /exited without reporting a result/);
    assert.doesNotMatch(s.message, /exited with code/);
  });
});
