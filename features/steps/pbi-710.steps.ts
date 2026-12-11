// Step definitions for features/pbi-710-no-retro-before-any-stage-ran.feature.
//
// Every scenario runs PBI 451's close path and Retro sweep, with PBI 452's filing sweep after it, against PBI 451's fake
// board and scripted Retro agent and PBI 452's fake repos, and PBI 453's control plane for the item page. Their steps
// are reused: the factory's own repo, the `retro` labels, the Retro agent's improvements, the operator signing in, a PBI
// whose run has records, a split parent, Human Review, closing as Done and as Not Done, the time coming to try the Retro
// again, what was filed and commented on, and the item page's Retro section.
//
// The contract these steps read:
// - A stage attempt is a stage_run row of one of the item's runs. "A PBI whose run holds readiness checks and no stage
//   attempt" is PBI 452's PBI with a run opened and no stage_run in it, and a readiness_check row for each check, its
//   verdict's outcome the check's result. A PBI whose run has records has a stage attempt for each record of a stage
//   (PBI 451's ranStages), and "X runs these records" adds them to its latest run.
// - The Retro agent is PBI 451's scripted one, and its Background reply cites "Green attempt 1 transcript". So that a
//   call the factory should not have made is a readable Retro and files a retro PBI, as the feature says, the records
//   a PBI that ran no stage gives that call are its readiness checks and that record.
// - "The Product Owner closes issue N", "takes the label off issue N" and "closes X as Not Done" are the board's
//   withdrawal, `withdrawn`, through PBI 451's close path, as the poller or webhook fires it; the fake board's issue is
//   closed, or loses the label, first. "An operator overrides X to Abandoned from the dashboard" is overrideItem, the
//   override the API's dashboard route makes, followed by the rest of PBI 451's close path. "The Product Owner reopens
//   issue N" reopens the board's issue and re-queues the item, `requeued`, from Abandoned to Queued.
// - "X closed as Not Done (or Done) before this change, with a Retro queued for it" is the item at Abandoned (or Done)
//   with that final stage and a retro row queued and due, as the close path wrote it before this change. "Whose first
//   call failed" adds the failed retro_call and pushes its due time on, as runDueRetros does after one failed call.
// - A Retro "is queued" for an item when the item has a retro row, whatever came of it since. A Retro "is recorded as
//   done" when the item's latest retro row is recorded, recorded_at set, and not given up. "Waiting to be tried again"
//   is PBI 451's: retroWaiting has the item's Retro.
// - "The worker sweeps Retros" is PBI 451's sweep; "a day later" moves the clock on a day first.
// - "No issue gets a comment from the Retro" reads every issue in PBI 452's fake repos.
// - The Retro section "says the item has no Retro" when its text holds the words "no Retro".
import { Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { withTx } from "../../src/store/db.ts";
import { overrideItem, transitionItem } from "../../src/store/items.ts";
import { retryDelayMs, retroWaiting, type RetroRecord } from "../../src/control/retro.ts";
import {
  close, closeParents, ctx as retroCtx, item, mirrorBoard, now, openRunOf, po, ranStages, setNow, sweep,
} from "./pbi-451.steps.ts";
import { addPbi, allIssues } from "./pbi-452.steps.ts";
import { retro, short } from "./pbi-453.steps.ts";
import { text } from "./pbi-279.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const DAY_MS = 24 * 3600 * 1000;
/** The record PBI 452's Background reply cites. */
const CITED: RetroRecord = { stage: "Green", record: "Green attempt 1 transcript" };

type Ctx = { callsBefore: number };

function ctx(world: object): Ctx {
  const w = world as { pbi710?: Ctx };
  w.pbi710 ??= { callsBefore: 0 };
  return w.pbi710;
}

const pool = () => need().pool;

/** The title of the scenario's item that is issue `n` in `repo`. */
function titleOf(world: object, n: number, repo: string): string {
  const hit = [...retroCtx(world).items].find(([, v]) => v.ext === String(n));
  assert.ok(hit, `no item is issue ${n} in ${repo} in this scenario`);
  return hit[0];
}

/** Gives the item a readiness check for each result, in order, an hour apart, ending before the scenario's time. */
async function readinessChecks(world: object, itemId: string, results: string[]): Promise<RetroRecord[]> {
  const end = now(world).getTime() - 3600_000;
  for (const [i, outcome] of results.entries()) {
    await pool().query(
      `insert into readiness_check (item_id, kind, model, tokens_in, tokens_out, cost_usd, ran_at, verdict)
       values ($1, 'judge', 'claude-opus-5-5', 1000, 50, 0.01, $2, $3)`,
      [itemId, new Date(end - (results.length - 1 - i) * 3600_000), { outcome }],
    );
  }
  return results.map((_, i) => ({ stage: "Readiness", record: `Readiness check ${i + 1}` }));
}

/** Makes the item one that ran no stage: no stage attempt in any run, a run opened, and readiness checks with `results`. */
async function ranNoStage(world: object, title: string, results: string[]): Promise<void> {
  const id = item(world, title).id;
  await pool().query("delete from stage_run where run_id in (select id from run where item_id = $1)", [id]);
  const runs = (await pool().query("select 1 from run where item_id = $1", [id])).rowCount;
  if (!runs) await openRunOf(id);
  const records = await readinessChecks(world, id, results);
  retroCtx(world).records.set(title, [...records, CITED]);
}

async function pbiWithChecks(world: object, title: string, n: number, repo: string, results: string[]): Promise<void> {
  await addPbi(world, title, n, repo, [], "Queued");
  await ranNoStage(world, title, results);
}

// ---- the PBI ----

Given("a PBI {string}, issue {int} in {string}, whose run holds one readiness check that passed and no stage attempt", long,
  async function (title: string, n: number, repo: string) {
    await pbiWithChecks(this, title, n, repo, ["passed"]);
  });

Given("a PBI {string}, issue {int} in {string}, whose run holds these readiness checks and no stage attempt:", long,
  async function (title: string, n: number, repo: string, table: DataTable) {
    await pbiWithChecks(this, title, n, repo, table.hashes().map((r) => r.result));
  });

Given("{string} is Queued", long, async function (title: string) {
  await pool().query("update item set state = 'Queued', final_stage = null where id = $1", [item(this, title).id]);
});

Given("{string} has run these records:", long, async function (title: string, table: DataTable) {
  const id = item(this, title).id;
  const records = table.hashes().map((r) => ({ stage: r.stage, record: r.record }));
  await pool().query("delete from stage_run where run_id in (select id from run where item_id = $1)", [id]);
  await ranStages(id, records);
  retroCtx(this).records.set(title, records);
});

Given("{string} has run readiness checks and no stage attempt, and is Queued", long, async function (title: string) {
  await ranNoStage(this, title, ["passed"]);
  await pool().query("update item set state = 'Queued', final_stage = null where id = $1", [item(this, title).id]);
});

Given("the Specify attempt of {string} failed", long, async function (title: string) {
  const r = await pool().query(
    "update stage_run set status = 'failed' where stage_id = 'specify' and run_id in (select id from run where item_id = $1)",
    [item(this, title).id],
  );
  assert.ok(r.rowCount, `"${title}" has no Specify attempt`);
});

/** The item closed at `final` and a Retro queued for it, as the close path wrote it before this change. */
async function closedBefore(world: object, title: string, final: "Done" | "Not Done"): Promise<string> {
  const id = item(world, title).id;
  const at = new Date(now(world).getTime() - 60_000);
  await pool().query("update item set state = $2, final_stage = $3 where id = $1", [id, final === "Done" ? "Done" : "Abandoned", final]);
  return (await pool().query<{ id: string }>(
    "insert into retro (item_id, queued_at, due_at) values ($1, $2, $2) returning id", [id, at],
  )).rows[0].id;
}

Given("{string} closed as Not Done before this change, with a Retro queued for it", long, async function (title: string) {
  await closedBefore(this, title, "Not Done");
});

Given("{string} closed as Done, with a Retro queued for it", long, async function (title: string) {
  await closedBefore(this, title, "Done");
});

Given("{string} closed as Not Done before this change, with a Retro queued for it whose first call failed", long, async function (title: string) {
  const retroId = await closedBefore(this, title, "Not Done");
  const ranAt = new Date(now(this).getTime() - 30_000);
  await pool().query(
    `insert into retro_call (retro_id, item_id, outcome, model, effort, tokens_in, tokens_out, cost_usd, ran_at)
     values ($1, $2, 'failed', 'claude-opus-5-5', 'high', 1000, 50, 0.01, $3)`,
    [retroId, item(this, title).id, ranAt],
  );
  await pool().query("update retro set tries = 1, due_at = $2 where id = $1", [retroId, new Date(ranAt.getTime() + retryDelayMs(1))]);
  ctx(this).callsBefore = retroCtx(this).calls.length;
});

// ---- the Product Owner, the operator and the worker ----

When("the Product Owner closes issue {int} in {string}", long, async function (n: number, repo: string) {
  const title = titleOf(this, n, repo);
  await retroCtx(this).board.adapter.close(item(this, title).ext);
  await close(this, title, "Not Done");
});

When("the Product Owner takes the label {string} off issue {int} in {string}", long, async function (label: string, n: number, repo: string) {
  const title = titleOf(this, n, repo);
  const board = retroCtx(this).board;
  const ext = item(this, title).ext;
  const onBoard = await board.adapter.getItem(ext);
  assert.ok(onBoard, `issue ${n} isn't on the board`);
  await board.seed({ ...onBoard, labels: onBoard.labels.filter((l) => l !== label) });
  await close(this, title, "Not Done");
});

When("the Product Owner reopens issue {int} in {string}", long, async function (n: number, repo: string) {
  const title = titleOf(this, n, repo);
  const board = retroCtx(this).board;
  const ext = item(this, title).ext;
  const onBoard = await board.adapter.getItem(ext);
  assert.ok(onBoard, `issue ${n} isn't on the board`);
  await board.seed({ ...onBoard, closed: false });
  await withTx(pool(), (c) => transitionItem(c, item(this, title).id, "requeued", po, {}, { at: now(this) }));
  await mirrorBoard(this);
});

When("{string} runs these records:", long, async function (title: string, table: DataTable) {
  const id = item(this, title).id;
  const records = table.hashes().map((r) => ({ stage: r.stage, record: r.record }));
  await ranStages(id, records);
  // It ran its stages and its PR merged, so it waits on its Definition of Done, as PBI 451's "closes as Done" needs.
  await pool().query("update item set state = 'Accepted' where id = $1", [id]);
  retroCtx(this).records.set(title, records);
});

When("an operator overrides {string} to {string} from the dashboard with the reason {string}", long,
  async function (title: string, to: string, reason: string) {
    await withTx(pool(), (c) => overrideItem(c, item(this, title).id, to as never, { actor: "human", actorId: "octo" }, reason, { at: now(this) }));
    await closeParents(this);
    await mirrorBoard(this);
    await sweep(this);
  });

When("the worker sweeps Retros", long, async function () {
  await sweep(this);
});

When("the worker sweeps Retros a day later", long, async function () {
  setNow(this, new Date(now(this).getTime() + DAY_MS));
  await sweep(this);
});

// ---- the Retro ----

async function retroRows(world: object, title: string) {
  return (await pool().query<{ recorded_at: Date | null; given_up_at: Date | null }>(
    "select recorded_at, given_up_at from retro where item_id = $1 order by queued_at desc", [item(world, title).id],
  )).rows;
}

Then("a Retro is queued for {string}", long, async function (title: string) {
  const rows = await retroRows(this, title);
  assert.ok(rows.length > 0, `no Retro is queued for "${title}"`);
});

Then("no Retro is queued for {string}", long, async function (title: string) {
  const rows = await retroRows(this, title);
  assert.equal(rows.length, 0, `${rows.length} Retro(s) are queued for "${title}"`);
});

Then("the Retro on {string} is recorded as done", long, async function (title: string) {
  const [latest] = await retroRows(this, title);
  assert.ok(latest, `"${title}" has no Retro`);
  assert.equal(latest.given_up_at, null, `the Retro on "${title}" was given up`);
  assert.ok(latest.recorded_at, `the Retro on "${title}" isn't recorded as done`);
});

Then("no Retro on {string} is waiting to be tried again", long, async function (title: string) {
  const w = await retroWaiting(pool(), item(this, title).id);
  assert.equal(w, null, `a Retro on "${title}" is waiting, due at ${w?.dueAt.toISOString()} after ${w?.tries} call(s)`);
});

Then("the Retro agent was not called", function () {
  const calls = retroCtx(this).calls;
  assert.equal(calls.length, 0, `the Retro agent was called ${calls.length} time(s)`);
});

Then("the Retro agent was not called again", function () {
  const more = retroCtx(this).calls.length - ctx(this).callsBefore;
  assert.equal(more, 0, `the Retro agent was called ${more} more time(s)`);
});

Then("the Retro call was for {string}", function (title: string) {
  const calls = retroCtx(this).calls;
  assert.ok(calls.length > 0, "the Retro agent was never called");
  for (const c of calls) assert.ok(c.prompt.includes(JSON.stringify(title)), `a Retro call wasn't for "${title}":\n${c.prompt.slice(0, 300)}`);
});

Then("no issue gets a comment from the Retro", function () {
  const commented = allIssues(this).filter((i) => i.comments.length > 0);
  assert.equal(commented.length, 0, `the Retro commented on ${commented.map((i) => `${i.repo}#${i.number}`).join(", ")}`);
});

// ---- the item page ----

Then("the Retro section says the item has no Retro", function () {
  const s = retro(this);
  assert.ok(/\bno Retro\b/i.test(text(s)), `the Retro section doesn't say the item has no Retro: ${short(s)}`);
});
