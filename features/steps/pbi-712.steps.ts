// Step definitions for features/pbi-712-start-now-over-wip-limit.feature.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, and
// builds on the harnesses of the features it reuses steps from:
// - Items are PBI 265's, on PBI 89's board, so its "Start now", hold and release go through the BFF as the signed-in
//   operator, and PBI 105's `item "C" is Queued` sets one up here through `itemIs`. Items waiting on a person are PBI
//   17's, as are the Thens that read an item's state.
// - The scheduler is PBI 17's tick, on the scenario's clock, with its recording launcher and PBI 177's "ticks again".
//   Its board and repo host are PBI 89's.
// - A Start now item waiting on CI is PBI 515's: its cell ends its claim through the real cell API with `ciPending`,
//   and CI on a commit is the fake repo host's checks on it.
// - Main and its break are PBI 562's: item 480's merge commit broke main, and "BUG" is the break's bug item.
// - Drain, Pause and the kill switch are factory overrides an operator sets, and Resume clears them. A usage pause is
//   the WIP policy's `usage_paused_until`, which an operator clears through the Configuration page's changeSetting.
//
// The contract these steps set up, which the code reads:
// - An item "in flight" is one in InProgress. Current WIP is the WIP policy's `current_wip`.
// - An item "marked Start now" has an active item override of kind `start_now`, with a reason, set by the operator.
// - A running item's cell holds its lease, which runs out 5 minutes after the scenario starts, and its open run names
//   the cell as its `execution_name`.
// - A claim ends when the item moves to Done, out of the slot it ran in.
// - An open factory PR is PBI 711's: the PR recorded on an item's open run that hasn't merged. Review capacity counts them.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { changeSetting } from "../../src/http/configuration.ts";
import { pollMergedCi } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { overrideItem } from "../../src/store/items.ts";
import { setOverride } from "../../src/store/overrides.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p265, inState, itemOf, newItem, openRun, orderBoard } from "./pbi-265.steps.ts";
import { finalStage, lease, openPr, run, stages } from "./pbi-320.steps.ts";
import { BEFORE, ctx as p515, repo, waitingOnCi } from "./pbi-515-db.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "octo/repo";
const MAIN_REPO = "acme/widgets";
const EVERY_CHECK = ["test", "bdd", "lint", "build"];
const MIN = 60_000;
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;
const names = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

type Ctx = { operator?: string };

function ctx(world: object): Ctx {
  const w = world as { pbi712?: Ctx };
  w.pbi712 ??= {};
  return w.pbi712;
}

// ---- hooks ----

Before({ tags: "@pbi-712", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  // One clock for the scheduler and the leases it sets: the real one, as the scenario starts.
  p17(this).now = new Date();
  // PBI 105's `item "C" is Queued` sets the item up on PBI 89's board, as PBI 265's scenarios do. PBI 562's break files
  // its bug item before the scenario says it's Queued, so that one moves to Queued instead.
  (this as { itemIs?: (name: string, state: string) => Promise<void> }).itemIs = async (name, state) => {
    const filed = p17(this).items[name];
    if (filed && !p265(this).items.has(name)) {
      await pool().query("update item set state = $2 where id = $1", [filed, state]);
      return;
    }
    await inState(this, name, state);
  };
});

// PBI 17's scheduler runs on PBI 89's board and repo host, and its overrides are the signed-in operator's. PBI 562's
// main steps wire their own board in, which this leaves alone.
BeforeStep({ tags: "@pbi-712" }, async function () {
  const control = p89(this);
  const s = p17(this);
  if (control.fake && !s.backlog) s.backlog = control.fake as never;
  if (control.host && !s.repoHost) s.repoHost = control.host as never;
  if (!s.operator && control.login) s.operator = await operator(this);
});

After({ tags: "@pbi-712", ...long }, async function () {
  // PBI 89 closes its control plane only in its own scenarios.
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

async function operator(world: object): Promise<string> {
  const c = ctx(world);
  if (c.operator) return c.operator;
  const login = p89(world).login;
  assert.ok(login, "no operator is signed in");
  const r = await pool().query<{ id: string }>(`select id from "user" where github_login = $1`, [login]);
  assert.ok(r.rowCount, `no user "${login}"`);
  c.operator = r.rows[0].id;
  return c.operator;
}

// ---- the policy ----

Given("the review capacity is {int}", long, async function (n: number) {
  const set = await pool().query("update wip_policy set review_capacity = $1", [n]);
  assert.equal(set.rowCount, 1, `setting the review capacity changed ${set.rowCount} row(s), not one`);
});

// ---- items ----

async function startNow(world: object, name: string): Promise<void> {
  await setOverride(pool(), {
    scope: "item", targetId: itemOf(world, name).id, kind: "start_now", reason: "the operator wants it running now",
    createdBy: await operator(world), expiresAt: null,
  });
  assert.ok(await markedStartNow(name, world), `item "${name}" isn't marked Start now`);
}

async function markedStartNow(name: string, world: object): Promise<boolean> {
  const r = await pool().query(
    `select 1 from override where scope = 'item' and target_id = $1 and kind::text = 'start_now' and cleared_at is null
       and (expires_at is null or expires_at > now())`,
    [itemOf(world, name).id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** An item a cell runs, holding its claim with a live lease, its open run naming the cell. */
async function running(world: object, name: string, cell: string): Promise<string> {
  const id = await newItem(world, name, "InProgress");
  await openRun(id, "green");
  await pool().query("insert into stage_run (run_id, stage_id, attempt, status) select id, 'understand', 1, 'passed' from run where item_id = $1", [id]);
  await pool().query("update run set execution_name = $2 where item_id = $1 and ended_at is null", [id, cell]);
  await pool().query(
    "update item set lease_generation = 1, lease_owner = 'scheduler', lease_expires = $2 where id = $1",
    [id, new Date((p17(world).now ?? new Date()).getTime() + 5 * MIN)],
  );
  return id;
}

Given(re(`item "([^"]+)" is running in cell "([^"]+)" with a live lease, without Start now`), long, async function (name: string, cell: string) {
  await running(this, name, cell);
  assert.ok(!(await markedStartNow(name, this)), `item "${name}" is marked Start now`);
});

Given(re(`item "([^"]+)" is running in cell "([^"]+)" with a live lease, and marked Start now`), long, async function (name: string, cell: string) {
  await running(this, name, cell);
  await startNow(this, name);
});

Given(re(`item "([^"]+)" is Queued and marked Start now`), long, async function (name: string) {
  await newItem(this, name, "Queued");
  await startNow(this, name);
});

Given(re(`item "([^"]+)" is Queued without Start now`), long, async function (name: string) {
  await newItem(this, name, "Queued");
  assert.ok(!(await markedStartNow(name, this)), `item "${name}" is marked Start now`);
});

Given(re(`item "([^"]+)" is Queued without Start now, first on the board`), long, async function (name: string) {
  await newItem(this, name, "Queued");
  const others = [...p265(this).items.entries()].filter(([n]) => n !== name).sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  await orderBoard(this, [name, ...others]);
  assert.ok(!(await markedStartNow(name, this)), `item "${name}" is marked Start now`);
});

Given(re(`item "([^"]+)" is Queued, marked Start now, and has no "bug" label`), long, async function (name: string) {
  await newItem(this, name, "Queued");
  await startNow(this, name);
  const r = (await pool().query<{ bug_label: boolean }>("select bug_label from item where id = $1", [itemOf(this, name).id])).rows[0];
  assert.equal(r.bug_label, false, `item "${name}" has the "bug" label`);
});

// As PBI 515's "is InProgress at open-pr in a cell", with the cell named and Start now on it.
Given(re(`item "([^"]+)" is InProgress at open-pr in cell "([^"]+)", and marked Start now`), long, async function (name: string, cell: string) {
  await repo(this);
  const id = await newItem(this, name, "InProgress");
  const runId = await run(id, "open-pr");
  p515(this).runs.set(name, runId);
  await stages(runId, BEFORE["open-pr"], "open-pr");
  await openPr(this, name, runId);
  await lease(id);
  await pool().query("update run set execution_name = $2 where id = $1", [runId, cell]);
  await startNow(this, name);
});

Given(re(`item "([^"]+)" has an open PR whose head is "([^"]+)", is Queued at (address), and is marked Start now`), long, async function (name: string, sha: string, stage: string) {
  await waitingOnCi(this, name, sha, stage, new Date((p17(this).now ?? new Date()).getTime() - 5 * MIN));
  await startNow(this, name);
});

/** `n` items with an open factory PR, each InReview and waiting on a reviewer, as PBI 711's are. */
async function openFactoryPrs(world: object, n: number): Promise<void> {
  await repo(world);
  for (let i = 0; i < n; i++) await finalStage(world, `W${i + 1}`, "InReview");
  const open = (await pool().query<{ n: number }>(
    `select count(*)::int as n from item i where i.state = 'InReview'
       and exists (select from run r where r.item_id = i.id and r.ended_at is null and r.pr_number is not null and r.merge_sha is null)`,
  )).rows[0].n;
  assert.equal(open, n, `${open} items have an open factory PR, not ${n}`);
}

Given("{int} items have open factory PRs, waiting on a reviewer", long, async function (n: number) {
  await openFactoryPrs(this, n);
});

// Since PBI 711, review_capacity caps the factory's open PRs, not every item waiting on a person, so each item waits
// as a PR in review, the one kind of waiting that review_capacity counts.
Given("{int} items wait on a person: unanswered sign-offs, unanswered questions or PRs in review", long, async function (n: number) {
  await openFactoryPrs(this, n);
});

// ---- claims ending ----

When(re(`item "([^"]+)" is done and its cell ends its claim`), long, async function (name: string) {
  const id = itemOf(this, name).id;
  const to = await withTx(pool(), (c) => overrideItem(c, id, "Done", { actor: "system", actorId: "pbi-712" }, "the scenario finishes the item"));
  assert.equal(to, "Done", `item "${name}" moved to ${to}, not Done`);
  const ended = await pool().query("update item set lease_owner = null, lease_expires = null where id = $1", [id]);
  assert.equal(ended.rowCount, 1, `ending item "${name}"'s claim changed ${ended.rowCount} row(s), not one`);
});

// ---- CI ----

/** CI on `sha` finishes, with its check passed or failed, on the fake repo host, as PBI 515's steps have it. */
function ciFinishes(world: object, sha: string, conclusion: "success" | "failure"): void {
  const h = p89(world).host;
  assert.ok(h, "no repo host was set up");
  const key = `${REPO}@${sha}`;
  const pending = (h.pendingChecks.get(key) ?? []).filter((x) => x !== "ci");
  h.pendingChecks.set(key, pending);
  const checks = [...(h.ciChecks.get(key) ?? []).filter((x) => x.name !== "ci"),
    { name: "ci", conclusion, url: "https://github.com/acme/widgets/actions/runs/7201", completedAt: new Date().toISOString() }];
  h.ciChecks.set(key, checks);
  h.checks.set(key, checks.some((x) => x.conclusion === "failure") ? "failure" : pending.length ? "pending" : "success");
}

When(re(`CI on "([^"]+)" passes`), function (sha: string) {
  ciFinishes(this, sha, "success");
});

When(re(`CI on "([^"]+)" fails`), function (sha: string) {
  ciFinishes(this, sha, "failure");
});

// A commit lands on main after the one that broke it and CI passes every check on it, and the scheduler's poll of
// merged CI, as each tick runs it, clears the break.
When("CI passes on a later {string} commit and the break is cleared", long, async function (branch: string) {
  assert.equal(branch, "main");
  const host = p89(this).host!;
  const line = `${MAIN_REPO}@${branch}`;
  const commits = host.branches.get(line) ?? [];
  assert.ok(commits.length, "nothing is on main");
  const fix = "f1x0001";
  host.parents.set(`${MAIN_REPO}@${fix}`, commits.at(-1)!);
  host.branches.set(line, [...commits, fix]);
  host.heads.set(MAIN_REPO, fix);
  const key = `${MAIN_REPO}@${fix}`;
  host.runs.set(key, EVERY_CHECK.map((name, i) => ({ name, status: "success" as const, url: `https://github.com/${MAIN_REPO}/runs/${950 + i}` })));
  host.checks.set(key, "success");
  const s = p17(this);
  await pollMergedCi({ pool: pool(), repoHost: host, backlogFor: () => p89(this).fake!.adapter, now: s.now ?? new Date() });
  const standing = await pool().query("select 1 from main_break where cleared_at is null");
  assert.equal(standing.rowCount, 0, "the break on main still stands");
});

// ---- the factory's brakes ----

async function factoryOverride(world: object, kind: "pause" | "resume" | "drain" | "kill", reason: string): Promise<void> {
  await setOverride(pool(), { scope: "factory", targetId: null, kind, reason, createdBy: await operator(world), expiresAt: null });
  const active = (await pool().query<{ kind: string }>(
    `select kind::text as kind from override where scope = 'factory' and cleared_at is null
       and (expires_at is null or expires_at > now()) and kind in ('pause', 'drain', 'kill')`,
  )).rows.map((r) => r.kind);
  if (kind === "resume") assert.deepEqual(active, [], `the factory still has an active ${active.join(", ")} after resuming`);
  else assert.ok(active.includes(kind), `no active factory ${kind} was set`);
}

Given("an operator pauses the factory with the reason {string}", long, async function (reason: string) {
  await factoryOverride(this, "pause", reason);
});

Given("an operator turns on the kill switch", long, async function () {
  await factoryOverride(this, "kill", "the scenario stops everything");
});

When("the operator resumes the factory", long, async function () {
  await factoryOverride(this, "resume", "the scenario resumes the factory");
});

When("the operator clears the drain", long, async function () {
  await factoryOverride(this, "resume", "the scenario clears the drain");
});

When("the operator turns off the kill switch", long, async function () {
  await factoryOverride(this, "resume", "the scenario turns off the kill switch");
});

When("{string} clears the usage pause, giving the reason {string}", long, async function (login: string, reason: string) {
  const by = (await pool().query<{ id: string }>(`select id from "user" where github_login = $1`, [login])).rows[0]?.id;
  assert.ok(by, `no user "${login}"`);
  const checked = await changeSetting(pool(), by, "usage_pause", "", reason);
  assert.ok(checked.ok, `clearing the usage pause was turned down: ${JSON.stringify(checked)}`);
});

// ---- Thens ----

async function inFlight(world: object): Promise<string[]> {
  const ids = (await pool().query<{ id: string }>("select id from item where state = 'InProgress'")).rows.map((r) => r.id);
  const byId = new Map(Object.entries(p17(world).items).map(([n, id]) => [id, n]));
  return ids.map((id) => byId.get(id) ?? id).sort();
}

Then("{int} items are in flight", long, async function (n: number) {
  const flying = await inFlight(this);
  assert.equal(flying.length, n, `${flying.length} items are in flight, not ${n}: ${flying.join(", ")}`);
});

Then(re(`items ((?:"[^"]+"(?:, | and ))+"[^"]+") are the (\\d+) items in flight`), long, async function (list: string, n: string) {
  const flying = await inFlight(this);
  assert.equal(flying.length, Number(n), `${flying.length} items are in flight, not ${n}: ${flying.join(", ")}`);
  assert.deepEqual(flying, names(list).sort());
});

Then(re(`items ((?:"[^"]+"(?:, | and ))+"[^"]+") are in flight`), long, async function (list: string) {
  assert.deepEqual(await inFlight(this), names(list).sort());
});

Then(re(`no cell started for item "([^"]+)"`), long, async function (name: string) {
  const s = p17(this);
  assert.ok(s.ticked, "the scheduler never ticked");
  const id = s.items[name];
  assert.ok(id, `no item ${name}`);
  assert.ok(!s.started.some((e) => e.ITEM_ID === id), `a cell started for item "${name}"`);
  const cells = (await pool().query("select 1 from run where item_id = $1 and execution_name is not null", [id])).rowCount;
  assert.equal(cells, 0, `item "${name}"'s run names a cell`);
});
