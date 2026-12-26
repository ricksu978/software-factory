// Step definitions for the @db scenarios of features/pbi-515-claim-after-ci-finishes.feature. The rest of the feature
// runs the cell engine, in pbi-515.steps.ts.
//
// PBI 550's @db scenarios, of an item waiting on CI at Green with no PR open, PBI 784's, PBI 853's, #1175's and #1040's, run on these
// hooks and helpers too. So does PBI 853's @ac-2 cell scenario, whose Rule's Background starts the control plane.
//
// The scheduler scenarios run PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host,
// as PBI 265's and PBI 320's do, and reuse their items, priorities, board order and final-stage items, PBI 89's "the
// scheduler ticks once" and PBI 17's `item "A" is "Queued"`. Here the tick runs the real scheduler on the scenario's
// clock, which is the real clock until "the clock reads", with a launcher that records each cell it starts. The Floor
// scenarios run PBI 175's local factory and PBI 215's "opens the Floor", with an API that has the same fake repo host,
// and read the Production Line through PBI 430's rows, so PBI 329's `doesn't read "Queued"` reads the same Floor.
//
// The contract these steps set up, which the code reads:
// - A stage that ends its claim while CI on the commit it pushed is still running reports its attempt to the cell API's
//   POST /stage as `stopped`, with `ciPending: { sha, since }`: the commit, and when the stage began waiting on it, as
//   an ISO time. The cell API ends the claim, and the item goes back to Queued at the same stage through a transition
//   whose event is `ci_pending`, its payload carrying `stageId`, `attempt`, `sha` and `since`.
// - "Item X has an open PR whose head is H, and is Queued at <stage>" is an item in that state: its open run resumes at
//   the stage, its last attempt there was stopped, its PR is open on the repo host with H as its head, and its last
//   transition is that `ci_pending` one for H, begun 5 minutes ago unless the scenario names when. Open-pr's run has
//   passed every stage before open-pr, pr-review's every stage up to open-pr, and address's every stage up to pr-review.
// - CI on a commit is the fake repo host's: "still running" is `checksOnSha` answering pending, with the check pending
//   in `ciChecks` and `pendingChecks`. "Finishes with the check passed" and "has passed" answer success, with it passed.
// - The scheduler doesn't claim a Queued item whose `ci_pending` commit CI is still running on, until 60 minutes after
//   its `since`, and claims the next item in line instead. Floor's Production Line row for such an item says "waiting
//   on CI"; once CI on it finishes, or for any other item, it doesn't.
// - "A cell has started for item X" when the scheduler's launcher started one with X's ITEM_ID. "Item X finishes and
//   frees its WIP slot" moves it to Done, out of the slot it ran in.
import { After, AfterStep, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { apiApp } from "../../src/api/main.ts";
import { fakeBacklog, fakeRepoHost } from "../../src/adapters/fake.ts";
import type { CiCheck } from "../../src/adapters/types.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { appendEvent } from "../../src/store/events.ts";
import { overrideItem } from "../../src/store/items.ts";
import { TEST_AUDIENCE, TEST_ISSUER, testBearer } from "../support/split-services.ts";
import { call } from "./pbi-140.steps.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p175 } from "./pbi-175.steps.ts";
import { ctx as p265, itemOf, newItem } from "./pbi-265.steps.ts";
import { lease, openPr, run, setPriority, stages } from "./pbi-320.steps.ts";
import { rowFor } from "./pbi-430.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { ciPassed as ciPassed858, isPbi858 } from "./pbi-858.steps.ts";
import { pbi947 } from "./pbi-947.steps.ts";

const REPO = "octo/repo";
const MIN = 60_000;
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;
const STAGE = "(open-pr|address|pr-review)";
const LIST_NAME = `"(Production Line)"`;
const WAITING_ON_CI = /waiting on CI/i;

/** The stages each stage's run has passed before it, as the run reaches it. */
export const BEFORE: Record<string, string[]> = {
  red: ["understand", "specify", "sign-off"],
  green: ["understand", "specify", "sign-off", "red"],
  "open-pr": ["understand", "specify", "sign-off", "red", "green", "self-review"],
  "pr-review": ["understand", "specify", "sign-off", "red", "green", "self-review", "open-pr"],
  address: ["understand", "specify", "sign-off", "red", "green", "self-review", "open-pr", "pr-review"],
};

type Ctx = {
  /** The scheduler's clock, once a step set it. */
  clock: Date | null;
  /** The ITEM_ID of each cell the scheduler started, in order, over the whole scenario. */
  started: string[];
  /** Each item's open run, by the feature's name for it. */
  runs: Map<string, string>;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi515db?: Ctx };
  w.pbi515db ??= { clock: null, started: [], runs: new Map() };
  return w.pbi515db;
}

const floor = (world: object) => ((world as { pbi515floor?: boolean }).pbi515floor === true);

Before({ tags: "((@pbi-515 or @pbi-550 or @pbi-784 or @pbi-806 or @pbi-853 or @pbi-1175 or @pbi-1040) and @db) or (@pbi-853 and @ac-2)", ...long }, async function ({ pickle }) {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  const w = this as Record<string, unknown>;
  if (pickle.tags.some((t) => t.name === "@ac-6")) {
    // Floor names items by issue number, as PBI 430's scenarios do.
    w.pbi515floor = true;
    w.extByName = true;
    return;
  }
  // PBI 89's "the scheduler ticks once" runs the real scheduler here, on the scenario's clock, with a free slot claiming.
  p89(this).runTick = async () => {
    await schedulerTick(this);
  };
  p17(this).ticked = true;
});

After({ tags: "((@pbi-515 or @pbi-550 or @pbi-784 or @pbi-806 or @pbi-853 or @pbi-1175 or @pbi-1040) and @db) or (@pbi-853 and @ac-2)", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
  await p175(this).close?.();
});

// PBI 329's `item N's row in "Production Line" doesn't read "..."` reads the Floor PBI 89's context holds, through PBI
// 430's rows, so the Floor PBI 215's step opened goes there too.
AfterStep({ tags: "@pbi-515 and @ac-6" }, function ({ pickleStep }) {
  if (!/ opens the Floor$/.test(pickleStep.text)) return;
  const f = p175(this);
  const c = p89(this);
  c.status = f.status;
  c.html = f.page;
});

export async function schedulerTick(world: object): Promise<void> {
  const c = p89(world);
  const m = ctx(world);
  await tick({
    pool: pool(), now: m.clock ?? new Date(), killFlag: false, repoHost: c.host!, backlogFor: () => c.fake!.adapter,
    secret: CELL_SECRET, controlUrl: "http://control.test", sopVersion: "0.1.0",
    launcher: {
      async start(env) {
        m.started.push(env.ITEM_ID);
        return `cell-${m.started.length}`;
      },
      async stop() {},
    },
  });
}

// ---- the control plane, the Floor's API and the repo ----

/** The Floor's API, built once the Background said how the factory runs, with the scenario's fake repo host. */
export async function floorApi(world: object): Promise<void> {
  const f = p175(world);
  const c = p89(world);
  c.host ??= fakeRepoHost();
  c.fake ??= fakeBacklog();
  f.sourceId ??= (await pool().query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'pbi-515:' || gen_random_uuid()) returning id")).rows[0].id;
  c.sourceId ??= f.sourceId;
  if (f.api$) return;
  const api = apiApp({
    pool: pool(), issuer: TEST_ISSUER, audience: TEST_AUDIENCE, webhookSecret: "pbi-515", readBlob: async () => null, env: { ...f.env },
    verify: testBearer, repoHost: c.host,
  });
  f.api$ = api;
  f.close = async () => {
    f.close = undefined;
    if (f.api$ === api) f.api$ = undefined;
    await api.close();
  };
}

/** The repo the items are in, configured with a default branch head, so a first claim can pin it. */
export async function repo(world: object): Promise<void> {
  if (floor(world)) await floorApi(world);
  const c = p89(world);
  assert.ok(c.host && c.fake, "the control plane isn't running");
  await pool().query("insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do nothing", [`https://github.com/${REPO}`]);
  if (!c.host.heads.has(REPO)) c.host.heads.set(REPO, "0123456789abcdef0123456789abcdef01234567");
}

export const host = (world: object) => {
  const h = p89(world).host;
  assert.ok(h, "no repo host was set up");
  return h;
};

/** The repo CI steps read, octo/repo unless a feature that reuses them (PBI 728) names its own as `ciRepo`. */
const ciRepo = (world: object) => (world as { ciRepo?: string }).ciRepo ?? REPO;

export function ciRunning(world: object, sha: string, check = "ci"): void {
  const h = host(world);
  const key = `${ciRepo(world)}@${sha}`;
  h.checks.set(key, "pending");
  h.pendingChecks.set(key, [...new Set([...(h.pendingChecks.get(key) ?? []), check])]);
  const others = (h.ciChecks.get(key) ?? []).filter((x) => x.name !== check);
  h.ciChecks.set(key, [...others, { name: check, conclusion: "pending", url: "https://github.com/acme/widgets/actions/runs/7201" }]);
}

function ciPassed(world: object, sha: string, check = "ci"): void {
  const h = host(world);
  const key = `${ciRepo(world)}@${sha}`;
  const pending = (h.pendingChecks.get(key) ?? []).filter((x) => x !== check);
  h.pendingChecks.set(key, pending);
  const checks: CiCheck[] = [...(h.ciChecks.get(key) ?? []).filter((x) => x.name !== check),
    { name: check, conclusion: "success", url: "https://github.com/acme/widgets/actions/runs/7201", completedAt: new Date().toISOString() }];
  h.ciChecks.set(key, checks);
  h.checks.set(key, checks.some((x) => x.conclusion === "failure") ? "failure" : pending.length ? "pending" : "success");
}

/** A time the feature names, "2026-12-06 09:00", in UTC. */
export function utc(when: string): Date {
  const t = Date.parse(`${when.replace(" ", "T")}:00Z`);
  assert.ok(!Number.isNaN(t), `"${when}" isn't a time`);
  return new Date(t);
}

export const now = (world: object) => ctx(world).clock ?? new Date();

// ---- items ----

/**
 * An item whose stage ended its claim while CI on its PR's head `sha` was still running, begun at `since`: Queued, its
 * run resuming at `stage`, its last attempt there stopped, its PR open with `sha` as its head, and its last transition
 * the `ci_pending` one. With `withPr` false, as at Green before any PR, the item has no PR.
 */
export async function waitingOnCi(world: object, name: string, sha: string, stage: string, since: Date, withPr = true): Promise<string> {
  await repo(world);
  const id = await newItem(world, name, "Queued");
  const runId = await run(id, stage);
  ctx(world).runs.set(name, runId);
  await stages(runId, BEFORE[stage]);
  await pool().query(
    "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values ($1, $2, 1, 'stopped', $3, $3, $4)",
    [runId, stage, since, `CI on ${sha} was still running, so the claim ended.`],
  );
  if (withPr) {
    const pr = await openPr(world, name, runId);
    pr.headSha = sha;
  }
  await withTx(pool(), (c) => appendEvent(c, {
    actor: "agent", actorId: runId, itemId: id, kind: "transition", at: since,
    payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: stage, attempt: 1, sha, since: since.toISOString() },
  }));
  return id;
}

async function queued(world: object, name: string): Promise<void> {
  await repo(world);
  await newItem(world, name, "Queued");
}

Given(re(`item "([^"]+)" has an open PR whose head is "([^"]+)", and is Queued at ${STAGE}`), long, async function (name: string, sha: string, stage: string) {
  await waitingOnCi(this, name, sha, stage, new Date(now(this).getTime() - 5 * MIN));
});

Given(re(`item ([0-9]+) has an open PR whose head is "([^"]+)", and is Queued at ${STAGE}`), long, async function (n: string, sha: string, stage: string) {
  await waitingOnCi(this, n, sha, stage, new Date(now(this).getTime() - 5 * MIN));
});

Given(re(`item "([^"]+)" has an open PR whose head is "([^"]+)", is Queued at ${STAGE}, and has priority (\\d+)`), long, async function (name: string, sha: string, stage: string, p: string) {
  await waitingOnCi(this, name, sha, stage, new Date(now(this).getTime() - 5 * MIN));
  await setPriority(this, name, Number(p));
});

Given(re(`item "([^"]+)"'s open-pr stage began waiting on CI for its PR's head "([^"]+)" at "([^"]+)" UTC and ended its claim`), long, async function (name: string, sha: string, when: string) {
  await waitingOnCi(this, name, sha, "open-pr", utc(when));
});

Given(re(`item "([^"]+)" is Queued at (open-pr)`), long, async function (name: string, stage: string) {
  if (!p265(this).items.has(name)) {
    await repo(this);
    const id = await newItem(this, name, "Queued");
    const runId = await run(id, stage);
    ctx(this).runs.set(name, runId);
    await stages(runId, BEFORE[stage]);
  }
  const r = (await pool().query<{ state: string; next_stage: string | null }>(
    "select i.state, r.next_stage from item i left join run r on r.item_id = i.id and r.ended_at is null where i.id = $1", [itemOf(this, name).id],
  )).rows[0];
  assert.deepEqual(r, { state: "Queued", next_stage: stage }, `item "${name}" isn't Queued at ${stage}`);
});

Given(re(`item "([^"]+)" is InProgress at open-pr in a cell, holding the only WIP slot`), long, async function (name: string) {
  await repo(this);
  const id = await newItem(this, name, "InProgress");
  const runId = await run(id, "open-pr");
  ctx(this).runs.set(name, runId);
  await stages(runId, BEFORE["open-pr"], "open-pr");
  await openPr(this, name, runId);
  await lease(id);
  await pool().query("update run set execution_name = $2 where id = $1", [runId, `cell-${name}`]);
  const w = (await pool().query<{ current_wip: number; running: number }>(
    "select current_wip, (select count(*)::int from item where state = 'InProgress') as running from wip_policy limit 1",
  )).rows[0];
  assert.equal(w.running, w.current_wip, `item "${name}" doesn't hold the only WIP slot: ${w.running} running under a WIP of ${w.current_wip}`);
});

Given(re(`item "([^"]+)" is Queued and next in line`), long, async function (name: string) {
  await queued(this, name);
});

Given(re(`item "([^"]+)" is Queued and comes after item "([^"]+)" in the claim order`), long, async function (name: string, before: string) {
  await queued(this, name);
  assert.ok(itemOf(this, name).rank > itemOf(this, before).rank, `item "${name}" isn't below item "${before}" on the board`);
});

Given(re(`item "([^"]+)" is Queued, has priority (\\d+), and is last on the board`), long, async function (name: string, p: string) {
  await queued(this, name);
  await setPriority(this, name, Number(p));
  const last = Math.max(...[...p265(this).items.values()].map((it) => it.rank));
  assert.equal(itemOf(this, name).rank, last, `item "${name}" isn't last on the board`);
});

Given(re(`item ([0-9]+) is Queued and never started`), long, async function (n: string) {
  await queued(this, n);
});

Given(re(`no other item is Queued`), long, async function () {
  const named = new Set([...p265(this).items.values()].map((it) => it.id));
  const others = (await pool().query<{ id: string }>("select id from item where state = 'Queued'")).rows.filter((r) => !named.has(r.id));
  assert.deepEqual(others, [], "other items are Queued");
  assert.equal([...p265(this).items.values()].length, 1, "the scenario set up more than one item");
});

Given(re(`the factory has (\\d+) WIP slots?`), long, async function (n: string) {
  await pool().query("update wip_policy set current_wip = $1", [Number(n)]);
});

// ---- CI and the clock ----

Given(re(`the check "([^"]+)" is still running on "([^"]+)"`), function (check: string, sha: string) {
  // #947's cell scenarios label a person's commit, whose checks run on PBI 515's cell CI, not this fake repo host.
  if (pbi947.active(this)) return pbi947.running(this, check, sha);
  ciRunning(this, sha, check);
});

Given(re(`the check "([^"]+)" is still running on "([^"]+)" and on "([^"]+)"`), function (check: string, a: string, b: string) {
  ciRunning(this, a, check);
  ciRunning(this, b, check);
});

Given(re(`CI has passed on "([^"]+)"`), function (sha: string) {
  // #858's cell scenarios run on PBI 550's harness, whose CI is by Green's commit labels.
  if (isPbi858(this)) return ciPassed858(this, sha);
  ciPassed(this, sha);
});

When(re(`CI on "([^"]+)" finishes with the check "([^"]+)" passed`), function (sha: string, check: string) {
  ciPassed(this, sha, check);
});

Given(re(`the clock reads "([^"]+)" UTC`), function (when: string) {
  ctx(this).clock = utc(when);
});

// ---- the cells ----

// PBI 711's item at pr-review ends its claim this way too, so the attempt reported is the stage the run is in.
When(re(`item "([^"]+)"'s cell ends its claim because CI on its PR's head "([^"]+)" is still running`), long, async function (name: string, sha: string) {
  ciRunning(this, sha);
  const it = itemOf(this, name);
  const runId = ctx(this).runs.get(name);
  assert.ok(runId, `item "${name}" has no run`);
  const pr = host(this).prs.find((p) => p.repo === REPO && p.branch === `factory/pbi-${it.ext}-r1`);
  assert.ok(pr, `item "${name}" has no PR`);
  pr.headSha = sha;
  const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [it.id])).rows[0].g;
  const since = new Date(Date.now() - 2 * MIN).toISOString();
  // The stage the cell is in: open-pr here, and pr-review for PBI 711's item.
  const stageId = (await pool().query<{ s: string }>("select next_stage as s from run where id = $1", [runId])).rows[0].s;
  const r = await call(this, { runId, generation }, "POST", "stage", {
    stageId, attempt: 1, status: "stopped", model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0,
    message: `CI on ${sha} is still running, so the claim ends until it finishes.`, ciPending: { sha, since },
  });
  assert.equal(r.status, 200, `the cell API answered ${r.status}: ${JSON.stringify(r.body)}`);
});

When(re(`item "([^"]+)" finishes and frees its WIP slot`), long, async function (name: string) {
  const id = itemOf(this, name).id;
  await withTx(pool(), (c) => overrideItem(c, id, "Done", { actor: "system", actorId: "pbi-515" }, "the scenario finishes the item"));
});

// ---- Thens ----

export async function stateAt(world: object, name: string): Promise<{ state: string; next_stage: string | null }> {
  return (await pool().query<{ state: string; next_stage: string | null }>(
    `select i.state, (select r.next_stage from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) as next_stage
     from item i where i.id = $1`, [itemOf(world, name).id],
  )).rows[0];
}

Then(re(`item "([^"]+)" is "([^"]+)" at (open-pr)`), long, async function (name: string, state: string, stage: string) {
  const r = await stateAt(this, name);
  assert.deepEqual(r, { state, next_stage: stage }, `item "${name}" is ${r.state} at ${r.next_stage}`);
});

Then(re(`no cell has started for item "([^"]+)"`), long, async function (name: string) {
  const id = itemOf(this, name).id;
  assert.ok(!ctx(this).started.includes(id), `a cell started for item "${name}"`);
  const cells = (await pool().query<{ execution_name: string }>("select execution_name from run where item_id = $1 and execution_name is not null", [id])).rows;
  assert.deepEqual(cells, [], `item "${name}"'s run has a cell`);
});

Then(re(`no cell has started`), function () {
  const started = ctx(this).started;
  const names = new Map([...p265(this).items].map(([n, it]) => [it.id, n]));
  assert.deepEqual(started, [], `cells started for ${started.map((id) => `item "${names.get(id) ?? id}"`).join(", ")}`);
});

Then(re(`a cell has started for item "([^"]+)"`), function (name: string) {
  const id = itemOf(this, name).id;
  assert.ok(ctx(this).started.includes(id), `no cell started for item "${name}"`);
});

Then(re(`item ([0-9]+)'s row in ${LIST_NAME} says it is waiting on CI`), function (n: string, list: string) {
  const r = rowFor(this, list, n);
  assert.match(r.text, WAITING_ON_CI, `item ${n}'s row in "${list}" doesn't say it is waiting on CI: ${r.text}`);
});

Then(re(`item ([0-9]+)'s row in ${LIST_NAME} doesn't say it is waiting on CI`), function (n: string, list: string) {
  const r = rowFor(this, list, n);
  assert.doesNotMatch(r.text, WAITING_ON_CI, `item ${n}'s row in "${list}" says it is waiting on CI: ${r.text}`);
});
