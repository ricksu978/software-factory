// Step definitions for features/pbi-514-bug-group-priority-oldest-issue-claim-order.feature.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, set up
// as PBI 265's, PBI 320's, PBI 378's and PBI 491's scenarios set theirs up. Their items, priorities, final-stage items,
// "bug" labels, dependencies, board order, polls, ticks, Move up, Move down, Start now and Production Line steps are
// reused.
//
// The contract these steps set up, which the code reads:
// - When an item's GitHub issue was created reaches the factory in the board item's `createdAt`, and the poller writes
//   it to `item.issue_created_at` (PBI 187). A step that says when issues were created sets both, as a poll would.
// - Unless a scenario says otherwise, items' issues were created in the order the scenario sets the items up, a minute
//   apart. After each step, an item that has no creation time yet gets the next one, on the board and in the factory.
// - Someone reordering the board changes the board's ranks alone. The next poll reads them.
// - A standing break's bug item is a row of `main_break` whose `bug_item_id` is the item, not cleared (PBI 255).
import { After, AfterStep, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { ctx as p265, inState, itemOf, newItem } from "./pbi-265.steps.ts";
import { finalStage, setPriority } from "./pbi-320.steps.ts";
import { carriesBug } from "./pbi-378.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const BUG = "bug";
const REPO = "octo/repo";
const pool = () => need().pool;
const names = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const LIST = `((?:"[^"]+"(?:, | and )?)+)`;
const re = (s: string) => new RegExp(`^${s}$`);

type Ctx = {
  /** The items that have a creation time for their issue, on the board and in the factory. */
  dated: Set<string>;
  /** The next default creation time, a minute after the last. */
  next: number;
};

function ctx(world: object): Ctx {
  const w = world as { pbi514?: Ctx };
  w.pbi514 ??= { dated: new Set(), next: Date.parse("2026-10-01T09:00:00Z") };
  return w.pbi514;
}

Before({ tags: "@pbi-514", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  p89(this).runTick = async (once) => {
    await once();
  };
  (this as { itemIs?: (name: string, state: string) => Promise<void> }).itemIs = (name, state) => inState(this, name, state);
  (this as { finishKeepsSlotFree?: boolean }).finishKeepsSlotFree = true;
  p17(this).ticked = true;
  p17(this).now = new Date();
});

After({ tags: "@pbi-514", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- when each issue was created ----

/** Records that the item's issue was created at `at`, on the board and in the factory, as a poll would. */
async function created(world: object, name: string, at: Date): Promise<void> {
  const it = itemOf(world, name);
  const fake = p89(world).fake!;
  const fi = await fake.adapter.getItem(it.ext);
  assert.ok(fi, `the board has no item "${name}"`);
  await fake.seed({ ...fi, createdAt: at.toISOString() });
  await pool().query("update item set issue_created_at = $2 where id = $1", [it.id, at]);
  ctx(world).dated.add(name);
}

/** Gives each item set up without a creation time the next one, so issues were created in the order the items were set up. */
export async function dateUndated(world: object): Promise<void> {
  if (!p89(world).fake) return;
  const m = ctx(world);
  for (const name of p265(world).items.keys()) {
    if (m.dated.has(name)) continue;
    await created(world, name, new Date(m.next));
    m.next += 60_000;
  }
}

AfterStep({ tags: "@pbi-514" }, async function () {
  await dateUndated(this);
});

Given(re(`the issues of items ${LIST} were created in that order`), async function (list: string) {
  const order = names(list);
  const base = Date.parse("2026-09-01T09:00:00Z");
  for (const [i, name] of order.entries()) await created(this, name, new Date(base + i * 60_000));
});

// ---- the board's order ----

/** Gives every named item its place on the board, 1 first, changing the board alone for the next poll to read. */
async function reorderBoard(world: object, order: string[]): Promise<void> {
  const fake = p89(world).fake!;
  for (const [i, name] of order.entries()) {
    const it = itemOf(world, name);
    const fi = await fake.adapter.getItem(it.ext);
    assert.ok(fi, `the board has no item "${name}"`);
    await fake.seed({ ...fi, rank: i + 1 });
    it.rank = i + 1;
  }
}

When(re(`someone reorders the board to ${LIST}`), async function (list: string) {
  const order = names(list);
  assert.deepEqual([...order].sort(), [...p265(this).items.keys()].sort(), "the board's new order doesn't name every item on it");
  await reorderBoard(this, order);
});

When(re(`a new issue "([^"]+)" is created, at the top of the board, and becomes Queued with priority (\\d+)`), async function (name: string, p: string) {
  const others = [...p265(this).items.entries()].sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  await newItem(this, name, "Queued");
  await setPriority(this, name, Number(p));
  await created(this, name, new Date());
  await reorderBoard(this, [name, ...others]);
});

// ---- items ----

Given(re(`item "([^"]+)" is Queued, has priority (\\d+), and carries the "bug" label on the board`), async function (name: string, p: string) {
  await newItem(this, name, "Queued");
  await setPriority(this, name, Number(p));
  const fake = p89(this).fake!;
  const fi = await fake.adapter.getItem(itemOf(this, name).ext);
  assert.ok(fi, `the board has no item "${name}"`);
  await fake.seed({ ...fi, labels: [...new Set([...fi.labels, BUG])] });
});

Given(re(`items ${LIST} have an open PR, are Queued to address requested changes, and have priority (\\d+)`), async function (list: string, p: string) {
  for (const name of names(list)) {
    await finalStage(this, name, "Queued to address requested changes");
    await setPriority(this, name, Number(p));
  }
});

Given(re(`item "([^"]+)" is the Queued bug item the factory filed because commit "([^"]+)" broke "([^"]+)"`), async function (name: string, sha: string, branch: string) {
  const id = await newItem(this, name, "Queued");
  await carriesBug(this, name);
  const repoId = (await pool().query<{ id: string }>(
    "insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do update set url = excluded.url returning id", [`https://github.com/${REPO}`],
  )).rows[0].id;
  await pool().query(
    `insert into main_break (repo_id, branch, merge_sha, failed_checks, bug_external_id, bug_item_id) values ($1, $2, $3, '[]', $4, $5)`,
    [repoId, branch, sha, itemOf(this, name).ext, id],
  );
});

// ---- states ----

// PBI 177's steps read two or three items' states. This one reads four.
Then(re(`items "([^"]+)", "([^"]+)", "([^"]+)" and "([^"]+)" are "([^"]+)"`), async function (a: string, b: string, c: string, d: string, expected: string) {
  for (const name of [a, b, c, d]) {
    const r = await pool().query<{ state: string }>("select state from item where id = $1", [itemOf(this, name).id]);
    assert.equal(r.rows[0]?.state, expected, `item ${name} is ${r.rows[0]?.state}, not ${expected}`);
  }
});
