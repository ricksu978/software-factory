// Step definitions for features/pbi-711-review-capacity-caps-open-factory-prs.feature. Its hooks also run for #725's,
// #735's, #897's, #899's, #921's and #596's scenarios and #974's @db one, which build on this harness
// (features/steps/pbi-725.steps.ts, features/steps/pbi-735.steps.ts, features/steps/pbi-897.steps.ts,
// features/steps/pbi-899.steps.ts, features/steps/pbi-921.steps.ts, features/steps/pbi-596.steps.ts,
// features/steps/pbi-974.steps.ts).
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, as PBI
// 265's, PBI 320's and PBI 515's scheduler scenarios do, and reuses their items, priorities, board order, final-stage
// items, CI on a commit and an item ending its claim on running CI. PBI 17's "is running in cell ... with a live lease",
// `item "A" is "Queued"` and PBI 177's `items "A" and "B" are "Queued"` and "exactly three cells have started" are
// reused, and so are PBI 140's "cell ... renews its lease", PBI 379's "green passes and cell ... ends its claim at the
// stage boundary" and PBI 515's "no cell has started". PBI 89's "the scheduler ticks once" runs the real scheduler here,
// on the real clock, with the WIP limit kept and a launcher that records each cell it starts, over the whole scenario.
//
// The contract these steps set up, which the code reads:
// - An open factory PR is the PR recorded on an item's open run (`run.pr_number`, on a `factory/` branch) that is open
//   on the repo host: neither merged nor closed. A pull request a person opened is open on the repo host on a branch of
//   their own, and no run records it.
// - "Current WIP" and "review capacity" are `wip_policy.current_wip` and `wip_policy.review_capacity`.
// - A new item is Queued with no run. An item "with its run part-way through, resuming from S" is Queued with an open
//   run whose next stage is S, having passed every stage before S.
// - An item "InReview, waiting on a reviewer" has an open factory PR and its run resumes at address. "Queued to address
//   requested changes" is the same, Queued. "Running at address in cell X" is InProgress with its lease held by X.
// - "Queued at pr-review" (or at address or green, #899) with a PR head is PBI 515's: the item's stage ended its claim
//   while CI on its head still ran. What CI on the head then does is the step after's.
// - PBI 562's "cell ...'s renewal tells it to carry on" is reused.
// - A renewal that tells a cell to end its claim at the next stage boundary is the one a drain gives (PBI 379):
//   `stop: false` with `restarting: true`. A cell that ends its claim at the stage boundary calls the cell API's release.
// - "The reviewer requests changes" is the item's `changes_requested` transition, InReview to Queued, its run still at
//   address. "The PR merges" is the PR merged on the repo host, its merge commit on the run, and the item's `merged`
//   transition to Accepted.
// - An item in SignOff whose question is unanswered has an open sign_off question with no answer.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mock } from "node:test";
import { tick } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { appendEvent } from "../../src/store/events.ts";
import { transitionItem } from "../../src/store/items.ts";
import { ctx as p140, cellRun, call } from "./pbi-140.steps.ts";
import { ctx as p17, newItem as runningItem } from "./pbi-17.steps.ts";
import { ctx as p265, itemOf, newItem, orderBoard } from "./pbi-265.steps.ts";
import { ctx as p301 } from "./pbi-301.steps.ts";
import { finalStage, lease, openPr, run, setPriority, SO_FAR, stages } from "./pbi-320.steps.ts";
import { BEFORE, ciRunning, ctx as p515, host, repo } from "./pbi-515-db.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "octo/repo";
const MIN = 60_000;
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;
const names = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const LIST = `((?:"[^"]+"(?:, | and )?)+)`;

/** The stages a run has passed when it resumes from each stage. */
const PASSED: Record<string, string[]> = {
  ...BEFORE,
  red: ["understand", "specify", "sign-off"],
  "self-review": ["understand", "specify", "sign-off", "red", "green"],
};

type Answer = { status: number; body: Record<string, any> };

/** The item's id, whichever feature's steps set it up. */
function idOf(world: object, name: string): string {
  const id = p17(world).items[name];
  assert.ok(id, `no item "${name}" was set up`);
  return id;
}

function nameOf(world: object, id: string): string {
  return Object.entries(p17(world).items).find(([, v]) => v === id)?.[0] ?? id;
}

Before({ tags: "@pbi-711 or @pbi-725 or @pbi-735 or @pbi-897 or @pbi-899 or @pbi-921 or @pbi-1258 or @pbi-596 or (@pbi-974 and @db)", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  // PBI 17's running items take their leases from this clock, the real one the tick and the cell API run on.
  p17(this).now = new Date();
  p17(this).ticked = true;
  p89(this).runTick = async () => {
    await schedulerTick(this);
  };
});

After({ tags: "@pbi-711 or @pbi-725 or @pbi-735 or @pbi-897 or @pbi-899 or @pbi-921 or @pbi-1258 or @pbi-596 or (@pbi-974 and @db)", ...long }, async function () {
  // PBI 379's "green passes and cell ... ends its claim at the stage boundary" runs PBI 301's cell engine.
  mock.timers.reset();
  for (const root of p301(this).roots) rmSync(root, { recursive: true, force: true });
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

/** One tick of the real scheduler. Each cell it starts is recorded for PBI 515's, PBI 177's and these steps alike. */
async function schedulerTick(world: object): Promise<void> {
  const c = p89(world);
  const m = p515(world);
  const s = p17(world);
  await tick({
    pool: pool(), now: m.clock ?? new Date(), killFlag: false, repoHost: c.host!, backlogFor: () => c.fake!.adapter,
    secret: CELL_SECRET, controlUrl: "http://control.test", sopVersion: "0.1.0",
    launcher: {
      async start(env) {
        m.started.push(env.ITEM_ID);
        s.started.push(env);
        return `cell-${m.started.length}`;
      },
      async stop() {},
    },
  });
}

// ---- the factory ----

Given(re(`the factory has current WIP (\\d+) and a review capacity of (\\d+)`), long, async function (wip: string, capacity: string) {
  await repo(this);
  const r = await pool().query("update wip_policy set mode = 'fixed', current_wip = $1, review_capacity = $2", [Number(wip), Number(capacity)]);
  assert.equal(r.rowCount, 1, "the WIP policy isn't one row");
});

// ---- items with an open factory PR ----

Given(re(`item "([^"]+)" has an open factory PR and is InReview, waiting on a reviewer`), long, async function (name: string) {
  await repo(this);
  await finalStage(this, name, "InReview");
});

Given(re(`item "([^"]+)" has an open factory PR and is Queued to address requested changes`), long, async function (name: string) {
  await repo(this);
  await finalStage(this, name, "Queued to address requested changes");
});

Given(re(`items ${LIST} each have an open factory PR and are Queued to address requested changes, in that claim order`), long, async function (list: string) {
  await repo(this);
  for (const name of names(list)) await finalStage(this, name, "Queued to address requested changes");
});

/** Gives an item already set up, Queued with no run, its open run at `stage` and its open factory PR. */
async function prRunAt(world: object, name: string, stage: string, passed: string[]) {
  const id = itemOf(world, name).id;
  const runId = await run(id, stage);
  p515(world).runs.set(name, runId);
  await stages(runId, passed);
  const pr = await openPr(world, name, runId);
  return { id, runId, pr };
}

/** PBI 515's item whose stage ended its claim while CI on its PR's head `sha` was still running, 5 minutes ago. */
async function endedOnCi(world: object, name: string, stage: string, sha: string): Promise<void> {
  const since = new Date(Date.now() - 5 * MIN);
  const { id, runId, pr } = await prRunAt(world, name, stage, BEFORE[stage]);
  pr.headSha = sha;
  await pool().query(
    "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values ($1, $2, 1, 'stopped', $3, $3, $4)",
    [runId, stage, since, `CI on ${sha} was still running, so the claim ended.`],
  );
  await withTx(pool(), (c) => appendEvent(c, {
    actor: "agent", actorId: runId, itemId: id, kind: "transition", at: since,
    payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: stage, attempt: 1, sha, since: since.toISOString() },
  }));
}

Given(re(`items ${LIST} are Queued to address requested changes`), long, async function (list: string) {
  for (const name of names(list)) await prRunAt(this, name, "address", SO_FAR);
});

Given(re(`item "([^"]+)" has an open factory PR whose head is "([^"]+)", and is Queued at (pr-review|address|green|open-pr)`), long, async function (name: string, sha: string, stage: string) {
  await repo(this);
  await newItem(this, name, "Queued");
  await endedOnCi(this, name, stage, sha);
});

Given(re(`item "([^"]+)" has an open factory PR whose head is "([^"]+)", is Queued at (pr-review|address|green|open-pr), and has priority (\\d+)`), long, async function (name: string, sha: string, stage: string, p: string) {
  await repo(this);
  await newItem(this, name, "Queued");
  await endedOnCi(this, name, stage, sha);
  await setPriority(this, name, Number(p));
});

Given(re(`item "([^"]+)" has an open factory PR and is running at address in cell "([^"]+)" with a live lease`), long, async function (name: string, cell: string) {
  await repo(this);
  const id = await newItem(this, name, "InProgress");
  const runId = await run(id, "address");
  p515(this).runs.set(name, runId);
  await stages(runId, SO_FAR, "address");
  await openPr(this, name, runId);
  await pool().query("update item set lease_generation = 1, lease_owner = $2, lease_expires = now() + interval '4 minutes' where id = $1", [id, cell]);
  await pool().query("update run set execution_name = $2 where id = $1", [runId, cell]);
});

Given(re(`item "([^"]+)" has an open factory PR and is InProgress at pr-review in a cell, holding the only WIP slot`), long, async function (name: string) {
  await repo(this);
  const id = await newItem(this, name, "InProgress");
  const runId = await run(id, "pr-review");
  p515(this).runs.set(name, runId);
  await stages(runId, BEFORE["pr-review"], "pr-review");
  await openPr(this, name, runId);
  await lease(id);
  await pool().query("update run set execution_name = $2 where id = $1", [runId, `cell-${name}`]);
  const w = (await pool().query<{ current_wip: number; running: number }>(
    "select current_wip, (select count(*)::int from item where state = 'InProgress') as running from wip_policy limit 1",
  )).rows[0];
  assert.equal(w.running, w.current_wip, `item "${name}" doesn't hold the only WIP slot: ${w.running} running under a WIP of ${w.current_wip}`);
});

// ---- other items ----

async function fresh(world: object, name: string): Promise<void> {
  await repo(world);
  await newItem(world, name, "Queued");
}

Given(re(`items ${LIST} are new and Queued(?:, in that claim order)?`), long, async function (list: string) {
  for (const name of names(list)) await fresh(this, name);
});

Given(re(`item "([^"]+)" is new and Queued`), long, async function (name: string) {
  await fresh(this, name);
});

Given(re(`item "([^"]+)" is new and Queued, and next in line`), long, async function (name: string) {
  await fresh(this, name);
});

Given(re(`item "([^"]+)" is new and Queued, has priority (\\d+), and is first on the board`), long, async function (name: string, p: string) {
  await fresh(this, name);
  await setPriority(this, name, Number(p));
  const others = [...p265(this).items.entries()].filter(([n]) => n !== name).sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  await orderBoard(this, [name, ...others]);
});

Given(re(`item "([^"]+)" is Queued with its run part-way through, resuming from "([^"]+)"`), long, async function (name: string, stage: string) {
  const passed = PASSED[stage];
  assert.ok(passed, `no run resumes from "${stage}" here`);
  await repo(this);
  const id = await newItem(this, name, "Queued");
  const runId = await run(id, stage);
  p515(this).runs.set(name, runId);
  await stages(runId, passed);
});

// As PBI 300's item at green, which PBI 379's "green passes and cell ... ends its claim at the stage boundary" runs.
Given(re(`item "([^"]+)" is running at green in cell "([^"]+)" with a live lease`), long, async function (name: string, cell: string) {
  const s = p17(this);
  const id = await runningItem(s, name, "InProgress", { owner: cell, expires: new Date(s.now!.getTime() + 4 * MIN) });
  const r = await pool().query<{ id: string }>(
    "insert into run (item_id, next_stage, execution_name, branch) values ($1, 'green', $2, 'factory/pbi-x-r1') returning id", [id, cell]);
  await pool().query(
    `insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'understand', 1, 'passed'), ($1, 'red', 1, 'passed'),
       ($1, 'green', 1, 'started')`, [r.rows[0].id]);
});

async function signOffUnanswered(world: object, name: string): Promise<void> {
  await repo(world);
  const id = await newItem(world, name, "SignOff");
  const runId = await run(id, "sign-off");
  await stages(runId, ["understand", "specify"]);
  await pool().query(
    "insert into question (item_id, kind, body, asked_at) values ($1, 'sign_off', 'Do these scenarios say what you want?', now() - interval '1 hour')", [id]);
}

Given(re(`items ${LIST} are in SignOff with their sign-off questions unanswered`), long, async function (list: string) {
  for (const name of names(list)) await signOffUnanswered(this, name);
});

Given(re(`item "([^"]+)" is in SignOff with its sign-off question unanswered`), long, async function (name: string) {
  await signOffUnanswered(this, name);
});

Given(re(`a person "([^"]+)" has an open pull request she opened herself in the same repo`), long, async function (login: string) {
  await repo(this);
  const h = host(this);
  const { number } = await h.openOrUpdatePr({ repo: REPO, branch: `${login}/fix-typo`, base: "main", title: "Fix a typo", body: `Opened by ${login}.` });
  const pr = h.prs.find((p) => p.repo === REPO && p.number === number)!;
  pr.headSha = "da7a000000000000000000000000000000000001";
  const recorded = await pool().query("select 1 from run where pr_number = $1", [number]);
  assert.equal(recorded.rowCount, 0, `${login}'s pull request is recorded on a run`);
});

// ---- what happens ----

When(re(`cell "([^"]+)" ends its claim at the stage boundary`), long, async function (cell: string) {
  const r = await call(this, await cellRun(cell), "POST", "release", {});
  assert.equal(r.status, 200, `the cell API answered ${cell}'s release with ${r.status}: ${JSON.stringify(r.body)}`);
});

When(re(`the reviewer requests changes on item "([^"]+)"'s PR`), long, async function (name: string) {
  const id = itemOf(this, name).id;
  await withTx(pool(), (c) => transitionItem(c, id, "changes_requested", { actor: "system", actorId: "pbi-711" }));
});

When(re(`item "([^"]+)"'s PR merges`), long, async function (name: string) {
  const it = itemOf(this, name);
  const pr = host(this).prs.find((p) => p.repo === REPO && p.branch === `factory/pbi-${it.ext}-r1`);
  assert.ok(pr, `item "${name}" has no PR`);
  pr.open = false;
  pr.merged = true;
  pr.mergeSha = `feedface${String(pr.number).padStart(32, "0")}`;
  await pool().query("update run set merge_sha = $2 where item_id = $1 and ended_at is null", [it.id, pr.mergeSha]);
  await withTx(pool(), (c) => transitionItem(c, it.id, "merged", { actor: "system", actorId: "pbi-711" }));
});

When(re(`CI on "([^"]+)" finishes with the check "([^"]+)" failed`), function (sha: string, check: string) {
  const h = host(this);
  const key = `${REPO}@${sha}`;
  h.pendingChecks.set(key, (h.pendingChecks.get(key) ?? []).filter((x) => x !== check));
  h.ciChecks.set(key, [...(h.ciChecks.get(key) ?? []).filter((x) => x.name !== check),
    { name: check, conclusion: "failure", url: "https://github.com/acme/widgets/actions/runs/7201", completedAt: new Date().toISOString() }]);
  h.checks.set(key, "failure");
});

// ---- renewals ----

function renewalsOf(world: object, n: number): { cell: string; answer: Answer }[] {
  const rs = p140(world).renewals.slice(-n);
  assert.equal(rs.length, n, `${n} cells didn't renew`);
  for (const r of rs) assert.equal(r.answer.status, 200, `${r.cell}'s renewal wasn't answered: ${JSON.stringify(r.answer)}`);
  return rs;
}

function renewalOf(world: object, cell: string): Answer {
  const r = p140(world).renewals.filter((x) => x.cell === cell).at(-1);
  assert.ok(r, `cell ${cell} didn't renew its lease`);
  assert.equal(r.answer.status, 200, `${cell}'s renewal wasn't answered: ${JSON.stringify(r.answer)}`);
  return r.answer;
}

const endsAtBoundary = (a: Answer) => a.body.restarting === true;

Then(re(`both renewals tell the cell to carry on`), function () {
  for (const r of renewalsOf(this, 2)) assert.equal(r.answer.body.stop, false, `${r.cell}'s renewal told it to stop: ${JSON.stringify(r.answer.body)}`);
});

Then(re(`neither renewal tells the cell to end its claim at the next stage boundary`), function () {
  for (const r of renewalsOf(this, 2)) {
    assert.ok(!endsAtBoundary(r.answer), `${r.cell}'s renewal tells it to end its claim at the next stage boundary: ${JSON.stringify(r.answer.body)}`);
  }
});

Then(re(`cell "([^"]+)"'s renewal tells it to end its claim at the next stage boundary`), function (cell: string) {
  const a = renewalOf(this, cell);
  assert.equal(a.body.stop, false, `${cell}'s renewal told it to stop: ${JSON.stringify(a.body)}`);
  assert.ok(endsAtBoundary(a), `${cell}'s renewal doesn't tell it to end its claim at the next stage boundary: ${JSON.stringify(a.body)}`);
});

Then(re(`cell "([^"]+)"'s renewal doesn't tell it to end its claim at the next stage boundary`), function (cell: string) {
  const a = renewalOf(this, cell);
  assert.ok(!endsAtBoundary(a), `${cell}'s renewal tells it to end its claim at the next stage boundary: ${JSON.stringify(a.body)}`);
});

// ---- cells and states ----

function startedFor(world: object): string[] {
  return p515(world).started.map((id) => nameOf(world, id));
}

Then(re(`exactly one cell has started, for item "([^"]+)"`), function (name: string) {
  idOf(this, name);
  assert.deepEqual(startedFor(this), [name], "the cells started, by item");
});

Then(re(`exactly two cells have started, one for each of "([^"]+)" and "([^"]+)"`), function (a: string, b: string) {
  idOf(this, a);
  idOf(this, b);
  assert.deepEqual([...startedFor(this)].sort(), [a, b].sort(), "the cells started, by item");
});

Then(re(`no cell has started for item "([^"]+)" or item "([^"]+)"`), function (a: string, b: string) {
  const started = startedFor(this);
  for (const name of [a, b]) {
    idOf(this, name);
    assert.ok(!started.includes(name), `a cell started for item "${name}": cells started for ${JSON.stringify(started)}`);
  }
});

async function stateOf(world: object, name: string): Promise<{ state: string; next_stage: string | null }> {
  return (await pool().query<{ state: string; next_stage: string | null }>(
    `select i.state, (select r.next_stage from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) as next_stage
     from item i where i.id = $1`, [idOf(world, name)],
  )).rows[0];
}

// Five items or more: PBI 177's steps read two or three.
Then(re(`items ((?:"[^"]+", ){3,}"[^"]+" and "[^"]+") are "([^"]+)"`), long, async function (list: string, expected: string) {
  const all = names(list);
  for (const name of all) {
    const r = await stateOf(this, name);
    assert.equal(r.state, expected, `item "${name}" is ${r.state}, not ${expected}`);
  }
});

Then(re(`item "([^"]+)" is "([^"]+)" at (pr-review)`), long, async function (name: string, state: string, stage: string) {
  const r = await stateOf(this, name);
  assert.deepEqual(r, { state, next_stage: stage }, `item "${name}" is ${r.state} at ${r.next_stage}`);
});

Then(re(`item "([^"]+)"'s run resumes from "([^"]+)"`), long, async function (name: string, stage: string) {
  // PBI 618's scenarios read the run of an item they hold on PBI 235's harness, through `runResumesFrom`.
  const own = (this as { runResumesFrom?: (name: string, stage: string) => Promise<void> }).runResumesFrom;
  if (own) return own(name, stage);
  const r = await stateOf(this, name);
  assert.equal(r.next_stage, stage, `item "${name}"'s run resumes from ${r.next_stage}`);
});
