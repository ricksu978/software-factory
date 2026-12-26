// Step definitions for features/pbi-618-red-main-bug-item-in-review-back-to-address.feature.
//
// The scenarios run the real poller over PBI 4's shared database, on PBI 235's harness: PBI 12's fake board and fake
// repo host, its "the poller runs once", PBI 235's items held in InReview with an open run and a PR in "acme/widgets",
// and CI on each commit through PBI 292's rules, which PBI 235 puts into the fake repo host before each poll. An item
// that a scenario names by text, "BUG", is held there the same way, under that external id.
//
// Main is the fake repo host's "acme/widgets@main" line and its head is the host's head of "acme/widgets", which the
// poller reads as the default branch's head. PBI 255's "commit <x> lands on main after commit <y>" moves both.
//
// The contract these steps set up, which the code reads:
// - Item 480 is held in Failed, with a run whose merge commit is the one the Background names, as PBI 255 records a
//   merge that broke main.
// - A break is a row of `main_break` for "acme/widgets" and "main", charged to item 480 and its merge commit, as PBI
//   255 records it. It stands while `cleared_at` is null. Its bug item's board id is `bug_external_id`, and once the
//   scenario holds the bug item, its row is `bug_item_id`. `failed_checks` holds the checks CI failed on the merge
//   commit, each with its URL and failing tests.
// - Item 483's "bug" label is on the board and in the factory's `bug_label`, as a poll reading the board leaves it,
//   but no break names it.
//
// No poll here runs the scheduler's CI check on merged commits, so nothing clears the break: it stands throughout.
//
// The Thens read what PBI 235's Thens read: the item's state, its open run's next stage, and its `changes_requested`
// transition events since the scenario held it in InReview, with their cause and findings.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { withTx } from "../../src/store/db.ts";
import { appendEvent } from "../../src/store/events.ts";
import { ctx as pbi12, polled, setup, stateOf } from "./pbi-12.steps.ts";
import { addCheck, assertHolds, changeEvents, findings, holdWithPr } from "./pbi-235.steps.ts";
import { namesWord } from "./pbi-292.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "acme/widgets";
const REPO_URL = `https://github.com/${REPO}`;
const MAIN = "main";

type Mine = {
  /** The standing break's row. */
  breakId?: string;
  /** The merge commit the break is charged to. */
  breakSha?: string;
};
function mine(world: object): Mine {
  const w = world as { pbi618?: Mine };
  w.pbi618 ??= {};
  return w.pbi618;
}

const pool = () => need().pool;

Before({ tags: "@pbi-618 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query('truncate item, event, backlog_source, repo, webhook_delivery, "user" cascade');
  const w = this as {
    mergedInto?: (n: number, branch: string, sha: string) => Promise<void>;
    brokeWithBug?: (sha: string, branch: string, name: string) => Promise<void>;
    holdsNamedItemIn?: (ext: string, state: string) => Promise<void>;
    runResumesFrom?: (ext: string, stage: string) => Promise<void>;
  };
  w.mergedInto = (n, branch, sha) => mergedInto(this, n, branch, sha);
  w.brokeWithBug = (sha, branch, name) => brokeWithBug(this, sha, branch, name);
  w.holdsNamedItemIn = (ext, state) => holdsIn(this, ext, state);
  w.runResumesFrom = (ext, stage) => resumesFrom(this, ext, stage);
});

// ---- the background: the merge that broke main, the break and its bug item ----

async function repoId(): Promise<string> {
  return (await pool().query<{ id: string }>(
    "insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do update set url = excluded.url returning id", [REPO_URL],
  )).rows[0].id;
}

function mainLine(world: object): string[] {
  const host = pbi12(world).host!;
  const key = `${REPO}@${MAIN}`;
  const list = host.branches.get(key) ?? [];
  host.branches.set(key, list);
  return list;
}

/** Item `n`, held in Failed, whose PR merged into main as `sha`, which is now main's only commit and its head. */
async function mergedInto(world: object, n: number, branch: string, sha: string): Promise<void> {
  assert.equal(branch, MAIN);
  const c = pbi12(world);
  assert.ok(await setup(c), "the poller's fakes or database aren't available");
  const ext = String(n);
  await c.fake!.seed({ externalId: ext, labels: ["factory"], repo: REPO });
  const id = (await pool().query<{ id: string }>(
    "insert into item (source_id, external_id, title, state, repo) values ($1, $2, $3, 'Failed', $4) returning id",
    [c.sourceId, ext, `Item ${n}`, REPO],
  )).rows[0].id;
  await pool().query(
    `insert into run (item_id, repo_id, run_number, next_stage, branch, pr_number, pr_url, merge_sha, config_sha)
     values ($1, $2, 1, 'open-pr', $3, 57, $4, $5, 'c1')`,
    [id, await repoId(), `factory/pbi-${n}-r1`, `${REPO_URL}/pull/57`, sha],
  );
  await withTx(pool(), async (tx) => {
    await appendEvent(tx, { actor: "system", actorId: "poller", itemId: id, kind: "transition", payload: { from: "InReview", to: "Accepted", event: "merged" } });
    await appendEvent(tx, { actor: "system", actorId: "scheduler", itemId: id, kind: "transition", payload: { from: "Accepted", to: "Failed", event: "dod_failed" } });
  });
  const line = mainLine(world);
  line.splice(0, line.length, sha);
  c.host!.heads.set(REPO, sha);
}

/** The standing break of main, charged to item 480's merge commit `sha`, whose bug item on the board is `name`. */
async function brokeWithBug(world: object, sha: string, branch: string, name: string): Promise<void> {
  assert.equal(branch, MAIN);
  const c = pbi12(world);
  const charged = (await pool().query<{ id: string; pr_number: number }>(
    `select i.id, r.pr_number from item i join run r on r.item_id = i.id where i.source_id = $1 and r.merge_sha = $2`, [c.sourceId, sha],
  )).rows[0];
  assert.ok(charged, `no item merged as commit "${sha}"`);
  const held = (await pool().query<{ id: string }>("select id from item where source_id = $1 and external_id = $2", [c.sourceId, name])).rows[0];
  const r = await pool().query<{ id: string }>(
    `insert into main_break (repo_id, branch, merge_sha, item_id, pr_number, failed_checks, bug_external_id, bug_item_id)
     values ($1, $2, $3, $4, $5, '[]', $6, $7) returning id`,
    [await repoId(), MAIN, sha, charged.id, charged.pr_number, name, held?.id ?? null],
  );
  const m = mine(world);
  m.breakId = r.rows[0].id;
  m.breakSha = sha;
}

/** Makes item `ext`'s row the break's bug item when the break names it. */
async function linkBug(world: object, ext: string): Promise<void> {
  const m = mine(world);
  if (!m.breakId) return;
  const c = pbi12(world);
  await pool().query(
    `update main_break set bug_item_id = (select id from item where source_id = $2 and external_id = $3)
     where id = $1 and bug_external_id = $3`,
    [m.breakId, c.sourceId, ext],
  );
}

Given("the head of {string} is {string}", function (branch: string, sha: string) {
  assert.equal(branch, MAIN);
  assert.ok(mainLine(this).includes(sha), `commit "${sha}" isn't on ${MAIN}: ${JSON.stringify(mainLine(this))}`);
  pbi12(this).host!.heads.set(REPO, sha);
  assert.equal(pbi12(this).host!.heads.get(REPO), mainLine(this).at(-1), `"${sha}" isn't the newest commit on ${MAIN}`);
});

Given("CI failed the check {string} on {string} at {string}, failing the test {string}", async function (check: string, sha: string, url: string, test: string) {
  const rule = { name: check, conclusion: "failure" as const, url, failingTests: [test] };
  addCheck(this, sha, rule);
  assertHolds(this, sha, rule);
  // CI failing on the break's merge commit is what the break records as its failed checks.
  const m = mine(this);
  if (m.breakId && m.breakSha === sha) {
    const r = await pool().query(
      "update main_break set failed_checks = failed_checks || $2::jsonb where id = $1 and cleared_at is null",
      [m.breakId, JSON.stringify([{ name: check, url, tests: [test] }])],
    );
    assert.equal(r.rowCount, 1, `the break charged to "${sha}" doesn't stand`);
  }
});

// ---- the items in review ----

Given("the factory holds item {string} in state {string} with PR {int} in {string}", long, async function (ext: string, state: string, n: number, repo: string) {
  await holdWithPr(this, ext, state, n, repo);
  await linkBug(this, ext);
});

Given("the factory holds item {int} in state {string} with PR {int} in {string}, and item {int} carries the {string} label", long,
  async function (n: number, state: string, pr: number, repo: string, again: number, label: string) {
    assert.equal(again, n);
    assert.equal(label, "bug");
    const c = await holdWithPr(this, String(n), state, pr, repo);
    const onBoard = await c.fake!.adapter.getItem(String(n));
    assert.ok(onBoard, `the board has no item ${n}`);
    await c.fake!.seed({ ...onBoard, labels: [...new Set([...onBoard.labels, label])] });
    await pool().query("update item set bug_label = true where source_id = $1 and external_id = $2", [c.sourceId, String(n)]);
  });

// ---- the Thens ----

async function holdsIn(world: object, ext: string, state: string): Promise<void> {
  const c = pbi12(world);
  polled(c);
  assert.equal(await stateOf(c, ext), state, `item ${ext} isn't ${state}`);
}

/** Item `ext`'s open run resumes from `stage`. PBI 711 defines the step's text, and hands it here for these scenarios. */
async function resumesFrom(world: object, ext: string, stage: string): Promise<void> {
  const c = pbi12(world);
  polled(c);
  const r = await pool().query(
    "select r.next_stage from run r join item i on i.id = r.item_id where i.source_id = $1 and i.external_id = $2 and r.ended_at is null",
    [c.sourceId, ext],
  );
  assert.deepEqual(r.rows, [{ next_stage: stage }]);
}

Then("item {string}'s {string} event names CI failing on {string} as its cause", long, async function (ext: string, event: string, sha: string) {
  const all = await changeEvents(this, ext, true, event);
  assert.ok(all.length > 0, `item ${ext} has no "${event}" event`);
  const cause = all.at(-1)!.cause;
  assert.equal(cause?.kind, "ci_failed", `the cause is ${JSON.stringify(cause)}`);
  assert.equal(cause?.sha, sha);
});

Then("item {string}'s findings say CI failed on {string}", long, async function (ext: string, sha: string) {
  const f = await findings(this, ext);
  assert.ok(f.some((x) => x.includes("CI failed") && x.includes(sha)), `no finding says CI failed on "${sha}": ${JSON.stringify(f)}`);
});

Then("item {string}'s findings name the check {string} and {string}", long, async function (ext: string, check: string, url: string) {
  const f = await findings(this, ext);
  assert.ok(f.some((x) => namesWord(x, check) && x.includes(url)), `no finding names the check "${check}" and ${url}: ${JSON.stringify(f)}`);
});

Then("item {string}'s findings name the test {string}", long, async function (ext: string, test: string) {
  const f = await findings(this, ext);
  assert.ok(f.some((x) => x.includes(test)), `no finding names the test "${test}": ${JSON.stringify(f)}`);
});

Then("item {string}'s findings name the tests {string} and {string}", long, async function (ext: string, a: string, b: string) {
  const f = await findings(this, ext);
  for (const t of [a, b]) assert.ok(f.some((x) => x.includes(t)), `no finding names the test "${t}": ${JSON.stringify(f)}`);
});

Then("item {string}'s findings don't name the check {string}", long, async function (ext: string, check: string) {
  const f = await findings(this, ext);
  assert.ok(!f.some((x) => namesWord(x.replace(/\bCI failed\b/g, ""), check)), `a finding names the check "${check}": ${JSON.stringify(f)}`);
  assert.ok(!f.some((x) => x.includes("actions/runs/7600")), `a finding names the passed check's URL: ${JSON.stringify(f)}`);
});

Then("item {string} has exactly {int} {string} event since it came to InReview", long, async function (ext: string, n: number, event: string) {
  const all = await changeEvents(this, ext, true, event);
  assert.equal(all.length, n, `item ${ext}'s "${event}" events: ${JSON.stringify(all)}`);
});
