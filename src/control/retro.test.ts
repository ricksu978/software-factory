// PBI 451: a Retro runs after each PBI closes.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { AgentArgs, AgentResult } from "../agent/run.ts";
import { withTx } from "../store/db.ts";
const system = { actor: "system" as const, actorId: "unit" };
import { overrideItem, transitionItem } from "../store/items.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import {
  finalOfMove, finalStageOf, parentFinal, parseRetro, retroCalls, retroPrompt, retryDelayMs, retrosOf, retroWaiting,
  runDueRetros, stageRecords, MAX_TRIES, RETRY_BASE_MS, RETRY_MAX_MS, type RetroDeps, type RetroRecord,
} from "./retro.ts";

const readable = JSON.stringify({
  "What went well": [{ text: "Specify covered every criterion" }],
  "What can be improved": [{ text: "Green broke a lint rule", kind: "mistake", stage: "Green", record: "Green attempt 1 transcript", about: "code" }],
});

const given: RetroRecord[] = [{ stage: "Green", record: "Green attempt 1 transcript" }, { stage: "Green", record: "r" }];

describe("parseRetro", () => {
  test("reads both sections", () => {
    assert.deepEqual(parseRetro(readable, given), {
      wentWell: [{ text: "Specify covered every criterion" }],
      canBeImproved: [{ text: "Green broke a lint rule", kind: "mistake", stage: "Green", record: "Green attempt 1 transcript", about: "code" }],
    });
  });

  test("reads the object out of prose or a code fence around it", () => {
    assert.ok(parseRetro("Here it is:\n```json\n" + readable + "\n```", given));
  });

  test("takes empty sections, but not a missing one", () => {
    assert.deepEqual(parseRetro('{"What went well": [], "What can be improved": []}', given), { wentWell: [], canBeImproved: [] });
    assert.equal(parseRetro('{"What went well": []}', given), null);
    assert.equal(parseRetro('{"What can be improved": []}', given), null);
  });

  test("turns down text that isn't one JSON object", () => {
    for (const t of ["I am not sure", "[]", "{not json}", ""]) assert.equal(parseRetro(t, given), null, t);
  });

  test("turns down an improvement without a known kind, a stage, a record or whether it is about process or code", () => {
    const improvement = { text: "t", kind: "mistake", stage: "Green", record: "r", about: "process" };
    const brokens = [{ kind: undefined }, { kind: "bad luck" }, { stage: "" }, { record: " " }, { text: "" }, { about: undefined }, { about: "both" }];
    for (const broken of brokens) {
      const reply = JSON.stringify({ "What went well": [], "What can be improved": [{ ...improvement, ...broken }] });
      assert.equal(parseRetro(reply, given), null, JSON.stringify(broken));
    }
    const ok = JSON.stringify({ "What went well": [], "What can be improved": [{ ...improvement, kind: "inefficiency" }] });
    assert.equal(parseRetro(ok, given)?.canBeImproved[0].kind, "inefficiency");
    const code = JSON.stringify({ "What went well": [], "What can be improved": [{ ...improvement, about: " code " }] });
    assert.equal(parseRetro(code, given)?.canBeImproved[0].about, "code");
  });
});

test("parseRetro turns down an improvement citing a record the call wasn't given", () => {
  const reply = (record: string) => JSON.stringify({
    "What went well": [], "What can be improved": [{ text: "Review missed a bug", kind: "mistake", stage: "Review", record, about: "process" }],
  });
  assert.equal(parseRetro(reply("Review round 7 findings"), given), null);
  assert.equal(parseRetro(reply("Green attempt 1 transcript"), []), null);
  assert.equal(parseRetro(reply(" Green attempt 1 transcript "), given)?.canBeImproved[0].record, "Green attempt 1 transcript");
});

describe("retroPrompt", () => {
  test("names the item, each record by stage and the reply asked for", () => {
    const p = retroPrompt("Checkout", [{ stage: "Green", record: "Green attempt 2 transcript", detail: "failed" }]);
    for (const s of ['"Checkout"', "Stage: Green. Record: Green attempt 2 transcript. failed", "What went well", "What can be improved", "mistake", "inefficiency", '"about"', '"process"', '"code"']) {
      assert.ok(p.includes(s), s);
    }
  });
});

describe("parentFinal", () => {
  test("is Done or Not Done when every child agrees, and Partially Done for a mix", () => {
    assert.equal(parentFinal(["Done", "Done"]), "Done");
    assert.equal(parentFinal(["Not Done", "Not Done"]), "Not Done");
    assert.equal(parentFinal(["Done", "Not Done"]), "Partially Done");
    assert.equal(parentFinal(["Partially Done", "Partially Done"]), "Partially Done");
  });
});

describe("finalOfMove", () => {
  test("Done closes as Done, Abandoned from Queued or later as Not Done, and every other move leaves the item open", () => {
    assert.equal(finalOfMove("Accepted", "Done"), "Done");
    assert.equal(finalOfMove("Split", "Done", "Partially Done"), "Partially Done");
    assert.equal(finalOfMove("InReview", "Abandoned"), "Not Done");
    assert.equal(finalOfMove("SignOff", "Abandoned"), "Not Done");
    assert.equal(finalOfMove("Eligible", "Abandoned"), null);
    assert.equal(finalOfMove("NotReady", "Abandoned"), null);
    assert.equal(finalOfMove("Done", "Queued"), null);
    assert.equal(finalOfMove("Abandoned", "Eligible"), null);
  });
});

describe("retryDelayMs", () => {
  test("doubles from the base with each try, up to the most", () => {
    assert.equal(retryDelayMs(1), RETRY_BASE_MS);
    assert.equal(retryDelayMs(2), 2 * RETRY_BASE_MS);
    assert.equal(retryDelayMs(30), RETRY_MAX_MS);
  });
});

describe("the Retro queue", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let sourceId: string;
  const at = new Date("2026-12-05T12:00:00Z");

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query("truncate item, backlog_source cascade");
    sourceId = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
  });

  let n = 451;
  /** An item in `state`. Unless `ran` is false, it ran a stage: one Green attempt in its run (PBI 710). */
  async function item(state: string, ran = true): Promise<string> {
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state) values ($1, $2, 't', $3) returning id", [sourceId, String(n++), state],
    )).rows[0].id;
    const run = (await db.pool.query<{ id: string }>(
      "insert into run (item_id, run_number, config_sha, sop_version, scenarios_sha) values ($1, 1, 'c', 'default@1', 's') returning id", [id],
    )).rows[0].id;
    if (ran) await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'green', 1, 'passed')", [run]);
    return id;
  }

  function deps(replies: (AgentResult | Error)[], now = at): RetroDeps & { calls: AgentArgs[] } {
    const calls: AgentArgs[] = [];
    return {
      pool: db.pool, model: "claude-opus-5-5", now: () => now, records: async () => given, calls,
      agent: async (a) => {
        const r = replies[calls.length];
        calls.push(a);
        if (r instanceof Error) throw r;
        return r;
      },
    };
  }
  const result = (r: Partial<AgentResult>): AgentResult => ({
    ok: true, text: readable, costUsd: 0.05, tokensIn: 100, tokensOut: 10, model: "claude-opus-5-5", limit: null, usage: null, transcript: "", ...r,
  });

  test("an item that reaches Done through the state machine closes there and has its Retro queued", async () => {
    const id = await item("Accepted");
    await withTx(db.pool, (c) => transitionItem(c, id, "dod_verified", system));
    assert.equal(await finalStageOf(db.pool, id), "Done");
    assert.equal((await retroWaiting(db.pool, id))?.tries, 0);
  });

  test("a Split parent that reaches Done closes with no Retro", async () => {
    const id = await item("Split");
    await withTx(db.pool, (c) => transitionItem(c, id, "children_done", system));
    assert.equal(await finalStageOf(db.pool, id), "Done");
    assert.equal(await retroWaiting(db.pool, id), null);
  });

  const close = (id: string) => withTx(db.pool, (c) => transitionItem(c, id, "dod_verified", system, {}, { at }));
  const retros = async (id: string) => (await db.pool.query("select 1 from retro where item_id = $1", [id])).rowCount ?? 0;

  test("a close handled twice queues one Retro", async () => {
    const id = await item("Accepted");
    await close(id);
    await assert.rejects(close(id), /no edge from Done/);
    await withTx(db.pool, (c) => overrideItem(c, id, "Done", system, "again"));
    assert.equal(await retros(id), 1);
  });

  test("the Product Owner's withdrawal of an item from Queued or later closes it as Not Done and queues its Retro", async () => {
    const id = await item("InReview");
    await withTx(db.pool, (c) => transitionItem(c, id, "withdrawn", system));
    assert.equal(await finalStageOf(db.pool, id), "Not Done");
    assert.equal((await retroWaiting(db.pool, id))?.tries, 0);
  });

  test("an item withdrawn before it was Queued stays open, and gets no Retro", async () => {
    const id = await item("Eligible");
    await withTx(db.pool, (c) => transitionItem(c, id, "withdrawn", system));
    assert.equal(await finalStageOf(db.pool, id), null);
    assert.equal(await retros(id), 0);
  });

  test("an item that ran no stage closes as Not Done with no Retro, and as Done once it has run one (PBI 710)", async () => {
    const id = await item("Queued", false);
    await withTx(db.pool, (c) => transitionItem(c, id, "withdrawn", system, {}, { at }));
    assert.equal(await finalStageOf(db.pool, id), "Not Done");
    assert.equal(await retros(id), 0);
    await withTx(db.pool, (c) => transitionItem(c, id, "requeued", system));
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) select id, 'green', 1, 'passed' from run where item_id = $1", [id]);
    await withTx(db.pool, (c) => overrideItem(c, id, "Accepted", system, "built"));
    await close(id);
    assert.equal(await retros(id), 1);
  });

  test("a Retro queued for an item that ran no stage is recorded with no call, and files nothing (PBI 710)", async () => {
    const id = await item("Abandoned", false);
    await db.pool.query("update item set final_stage = 'Not Done' where id = $1", [id]);
    await db.pool.query("insert into retro (item_id, queued_at, due_at, tries) values ($1, $2, $2, 1)", [id, at]);
    const d = deps([result({})]);
    await runDueRetros(d);
    assert.equal(d.calls.length, 0);
    assert.equal((await retroCalls(db.pool, id)).length, 0);
    assert.equal(await retroWaiting(db.pool, id), null);
    assert.deepEqual(await retrosOf(db.pool, id), []);
    const r = (await db.pool.query("select recorded_at, filed_at, given_up_at from retro where item_id = $1", [id])).rows[0];
    assert.deepEqual(r, { recorded_at: at, filed_at: at, given_up_at: null });
  });

  test("an override out of Done reopens the item, and its next close queues a second Retro", async () => {
    const id = await item("Accepted");
    await close(id);
    await runDueRetros(deps([result({})]));
    await withTx(db.pool, (c) => overrideItem(c, id, "Accepted", system, "the merge was reverted"));
    assert.equal(await finalStageOf(db.pool, id), null);
    await close(id);
    assert.equal(await finalStageOf(db.pool, id), "Done");
    assert.equal(await retros(id), 2);
    assert.equal((await retroWaiting(db.pool, id))?.tries, 0);
  });

  test("an item closed as Not Done and requeued is open again, and its close as Done queues a second Retro", async () => {
    const id = await item("InReview");
    await withTx(db.pool, (c) => transitionItem(c, id, "withdrawn", system, {}, { at }));
    await runDueRetros(deps([result({})]));
    await withTx(db.pool, (c) => transitionItem(c, id, "requeued", system));
    assert.equal(await finalStageOf(db.pool, id), null);
    await withTx(db.pool, (c) => overrideItem(c, id, "Accepted", system, "merged by hand"));
    await close(id);
    assert.equal(await finalStageOf(db.pool, id), "Done");
    assert.equal(await retros(id), 2);
  });

  test("an override from Done to Abandoned changes the final stage and queues no second Retro", async () => {
    const id = await item("Accepted");
    await close(id);
    await withTx(db.pool, (c) => overrideItem(c, id, "Abandoned", system, "it was never wanted"));
    assert.equal(await finalStageOf(db.pool, id), "Not Done");
    assert.equal(await retros(id), 1);
  });

  test("a Split parent closes at the final stage its move carries, or as Not Done in Abandoned, with no Retro", async () => {
    const partly = await item("Split");
    await withTx(db.pool, (c) => transitionItem(c, partly, "children_done", system, { final: "Partially Done" }));
    assert.equal(await finalStageOf(db.pool, partly), "Partially Done");
    const not = await item("Split");
    await withTx(db.pool, (c) => transitionItem(c, not, "children_not_done", system));
    assert.equal(await finalStageOf(db.pool, not), "Not Done");
    assert.equal(await retros(partly) + await retros(not), 0);
  });

  test("a call that throws records a call that spent nothing, and the Retro waits to be tried again", async () => {
    const id = await item("Accepted");
    const d = deps([new Error("never started")]);
    await close(id);
    await runDueRetros(d);
    const [call] = await retroCalls(db.pool, id);
    assert.deepEqual({ ...call, ranAt: call.ranAt.toISOString() }, {
      model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0, ranAt: at.toISOString(),
    });
    assert.deepEqual(await retroWaiting(db.pool, id), { dueAt: new Date(at.getTime() + RETRY_BASE_MS), tries: 1 });
  });

  test("a usage limit waits for its reset, and a later readable reply is recorded", async () => {
    const id = await item("Accepted");
    const resets = new Date("2026-12-05T14:00:00Z");
    await close(id);
    await runDueRetros(deps([result({ ok: false, text: "limit", limit: { resetsAt: resets.getTime() / 1000 } })]));
    assert.deepEqual((await retroWaiting(db.pool, id))?.dueAt, resets);
    await runDueRetros(deps([result({})], new Date(resets.getTime() - 1)));
    assert.equal((await retrosOf(db.pool, id)).length, 0);
    await runDueRetros(deps([result({})], resets));
    assert.equal((await retrosOf(db.pool, id)).length, 1);
    assert.equal(await retroWaiting(db.pool, id), null);
    assert.equal((await retroCalls(db.pool, id)).length, 2);
  });

  test("stageRecords names each attempt, CI failure, question, readiness check and re-run, with its times", async () => {
    const id = await item("Done", false);
    const run = (await db.pool.query<{ id: string }>("select id from run where item_id = $1", [id])).rows[0].id;
    const green = (await db.pool.query<{ id: string }>(
      `insert into stage_run (run_id, stage_id, attempt, status, tokens_in, tokens_out, cost_usd, started_at, ended_at, message)
       values ($1, 'green', 1, 'failed', 10, 2, 0.5, '2026-12-05T10:00:00Z', '2026-12-05T10:30:00Z', 'Lint failed') returning id`,
      [run],
    )).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, started_at, ci_failure)
       values ($1, 'green', 2, 'passed', '2026-12-05T11:00:00Z', $2)`,
      [run, { sha: "abcdef123456", checks: [{ name: "ci", url: "u", failingTests: ["checkout total"] }] }],
    );
    await db.pool.query(
      `insert into question (item_id, stage_run_id, kind, body, asked_at, answer, answered_at)
       values ($1, $2, 'needs_input', 'Which currency?', '2026-12-05T10:10:00Z', 'EUR', '2026-12-07T10:10:00Z')`,
      [id, green],
    );
    await db.pool.query(
      `insert into readiness_check (item_id, model, tokens_in, tokens_out, cost_usd, ran_at, verdict)
       values ($1, 'haiku', 1, 1, 0, '2026-12-05T09:00:00Z', $2)`,
      [id, { outcome: "failed", lines: [{ criterion: "@ac-1", reason: "vague" }] }],
    );
    await db.pool.query("insert into ci_rerun (run_id, sha, checks, requested_at) values ($1, 'abcdef123456', '{ci}', '2026-12-05T11:30:00Z')", [run]);
    assert.deepEqual(await stageRecords(db.pool, id), [
      { stage: "Readiness", record: "Readiness check 1", detail: "judged the item at 2026-12-05T09:00:00.000Z: failed. @ac-1: vague" },
      {
        stage: "green", record: "green attempt 1 transcript",
        detail: "failed, started 2026-12-05T10:00:00.000Z, ended 2026-12-05T10:30:00.000Z, 10 tokens in, 2 out, $0.5000. Its last message: Lint failed",
      },
      { stage: "green", record: "green attempt 2 transcript", detail: "passed, started 2026-12-05T11:00:00.000Z, not ended" },
      { stage: "green", record: "green attempt 2 CI failure", detail: "CI failed on abcdef1: ci (checkout total)" },
      {
        stage: "green", record: "Question 1",
        detail: "a question asked by green attempt 1 at 2026-12-05T10:10:00.000Z: Which currency?. It was answered at 2026-12-07T10:10:00.000Z: EUR",
      },
      { stage: "CI", record: "CI re-run of abcdef1", detail: "re-ran ci at 2026-12-05T11:30:00.000Z" },
    ]);
  });

  test("each Retro in a sweep is timed by its own call, not the sweep's start", async () => {
    const a = await item("Accepted");
    const b = await item("Accepted");
    await close(a);
    await close(b);
    let clock = at;
    let calls = 0;
    await runDueRetros({
      pool: db.pool, model: "m", now: () => clock, records: async () => given,
      agent: async () => {
        calls++;
        clock = new Date(clock.getTime() + 10 * 60_000);
        return result({ ok: false, text: "API Error" });
      },
    });
    assert.equal(calls, 2);
    const ranAts = [...(await retroCalls(db.pool, a)), ...(await retroCalls(db.pool, b))].map((c) => c.ranAt.toISOString()).sort();
    assert.deepEqual(ranAts, ["2026-12-05T12:00:00.000Z", "2026-12-05T12:10:00.000Z"]);
    const dues = [(await retroWaiting(db.pool, a))!.dueAt, (await retroWaiting(db.pool, b))!.dueAt].map((d) => d.toISOString()).sort();
    assert.deepEqual(dues, [
      new Date(at.getTime() + 10 * 60_000 + RETRY_BASE_MS).toISOString(),
      new Date(at.getTime() + 20 * 60_000 + RETRY_BASE_MS).toISOString(),
    ]);
  });

  test("a Retro is given up after MAX_TRIES failed or unreadable calls, usage limits not counted", async () => {
    const id = await item("Accepted");
    await close(id);
    let clock = at;
    const sweep = (r: AgentResult) => runDueRetros({ pool: db.pool, model: "m", now: () => clock, records: async () => given, agent: async () => r });
    const limit = result({ ok: false, text: "limit", limit: { resetsAt: at.getTime() / 1000 } });
    await sweep(limit);
    for (let i = 0; i < MAX_TRIES; i++) {
      assert.ok(await retroWaiting(db.pool, id), `waiting before miss ${i + 1}`);
      clock = (await retroWaiting(db.pool, id))!.dueAt;
      await sweep(i % 2 ? result({ text: "I am not sure" }) : result({ ok: false, text: "API Error" }));
    }
    assert.equal(await retroWaiting(db.pool, id), null);
    assert.equal((await retrosOf(db.pool, id)).length, 0);
    assert.equal((await retroCalls(db.pool, id)).length, MAX_TRIES + 1);
    clock = new Date(clock.getTime() + 30 * 24 * 3600_000);
    await sweep(result({}));
    assert.equal((await retroCalls(db.pool, id)).length, MAX_TRIES + 1);
    // A reopen and a new close queue a new Retro.
    await withTx(db.pool, (c) => overrideItem(c, id, "Accepted", system, "reverted"));
    await close(id);
    assert.equal((await retroWaiting(db.pool, id))?.tries, 0);
  });
});
