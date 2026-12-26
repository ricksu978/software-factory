import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { fakeBacklog, fakeRepoHost } from "../adapters/fake.ts";
import { RerunRefused, type CheckRun } from "../adapters/types.ts";
import { runToken } from "../control/cell-api.ts";
import type { FlakyTracker } from "../control/flaky-filing.ts";
import { waitingOnCi as itemsOnCi } from "../store/ci-wait.ts";
import { withTx, withTxOn } from "../store/db.ts";
import type pg from "pg";
import { appendEvent } from "../store/events.ts";
import { expireLeases, transitionItem } from "../store/items.ts";
import { clearRestartOnStart, setOverride, type OverrideKind } from "../store/overrides.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { GitHubRateLimits } from "../adapters/github/rate-limit.ts";
import { fakeLauncher } from "./launcher.ts";
import { FAILED_RECHECK_MS, tick, type CiMemo, type FilesMemo } from "./scheduler.ts";
import { STALL_TIMEOUT_MS } from "./stall.ts";

// The scenarios in features/pbi-17-scheduler.feature cover WIP, the brake, the kill switch, stop and re-queue. These
// cover the rest of plan Task 13's list.
const NOW = new Date("2026-11-06T10:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const DAY = 86_400_000;
const REPO = "ricksu978/software-factory";

describe("scheduler", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let backlog: ReturnType<typeof fakeBacklog>;
  let repoHost: ReturnType<typeof fakeRepoHost>;
  let source: string;
  let repoId: string;
  let operator: string;
  let launcher: ReturnType<typeof fakeLauncher>;
  let started: Record<string, string>[];
  let stopped: string[];

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query("truncate item, override, \"user\", repo, backlog_source cascade");
    await db.pool.query("update wip_policy set current_wip = 1, review_capacity = 3, usage_paused_until = null");
    source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
    repoId = (await db.pool.query<{ id: string }>("insert into repo (host_adapter, url) values ('github', $1) returning id", [`https://github.com/${REPO}`])).rows[0].id;
    operator = (await db.pool.query<{ id: string }>("insert into \"user\" (issuer, subject, role) values ('https://dev.example.com', 'op', 'operator') returning id")).rows[0].id;
    backlog = fakeBacklog();
    repoHost = fakeRepoHost();
    repoHost.heads.set(REPO, "c0ffee0");
    launcher = fakeLauncher();
    started = launcher.started;
    stopped = launcher.stopped;
  });

  const run = (now = NOW, killFlag = false, flakyTracker?: FlakyTracker) =>
    tick({ pool: db.pool, launcher, now, killFlag, repoHost, backlogFor: () => backlog.adapter, secret: "s3cret", controlUrl: "http://control:7400", sopVersion: "default@1", flakyTracker });
  async function item(externalId: string, state: string, set = ""): Promise<string> {
    await backlog.seed({ externalId, repo: REPO, acceptanceCriteria: ["it works", "it's fast"] });
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state) values ($1, $2, 't', $3) returning id", [source, externalId, state],
    )).rows[0].id;
    if (set) await db.pool.query(`update item set ${set} where id = $1`, [id]);
    return id;
  }
  const openRun = async (itemId: string, set = "next_stage = 'green'") => {
    const id = (await db.pool.query<{ id: string }>("insert into run (item_id) values ($1) returning id", [itemId])).rows[0].id;
    await db.pool.query(`update run set ${set} where id = $1`, [id]);
    return id;
  };
  const override = (kind: OverrideKind, targetId: string | null = null) =>
    setOverride(db.pool, { scope: targetId ? "item" : "factory", targetId, kind, reason: "unit", createdBy: operator, expiresAt: null });
  const state = async (id: string) => (await db.pool.query("select state, held from item where id = $1", [id])).rows[0];

  const atAddress = async (st: string, pr: { open: boolean; merged: boolean }, set = "") => {
    const id = await item("57", st, set);
    const { number } = await repoHost.openOrUpdatePr({ repo: REPO, branch: "b57", base: "main", title: "t", body: "" });
    Object.assign(repoHost.prs.find((p) => p.number === number)!, pr);
    await openRun(id, `next_stage = 'address', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0', pr_number = ${number}`);
    return id;
  };

  test("an answered NeedsInput item at address whose PR merged starts no cell (#596)", async () => {
    const id = await atAddress("NeedsInput", { open: false, merged: true });
    await db.pool.query("insert into question (item_id, kind, body, answer, decision, answered_at) values ($1, 'needs_input', 'Which way?', 'This way', 'answer', now())", [id]);
    await run();
    assert.deepEqual(started.map((e) => e.RESUME_FROM), []);
  });

  test("a passed-over item logs its PR's state once (#596)", async (t) => {
    await atAddress("Queued", { open: false, merged: true });
    const lines = [t.mock.method(console, "log"), t.mock.method(console, "error")];
    await run();
    assert.equal(lines.flatMap((m) => m.mock.calls).filter((c) => /passing over .* merged/.test(String(c.arguments[0]))).length, 1);
  });

  test("an answered NeedsInput item at address isn't claimed while a check on its PR's head still runs, and is once it finishes (#725)", async () => {
    const id = await atAddress("NeedsInput", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h1" });
    await db.pool.query("insert into question (item_id, kind, body, answer, decision, answered_at) values ($1, 'needs_input', 'Try again?', 'Try again', 'answer', $2)", [id, ago(60_000)]);
    repoHost.ciChecks.set(`${REPO}@h1`, [{ name: "ci", conclusion: "pending", url: "https://ci/ci" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "the answer doesn't skip the wait on the head");
    assert.equal((await state(id)).state, "NeedsInput");
    repoHost.ciChecks.set(`${REPO}@h1`, [{ name: "ci", conclusion: "success", url: "https://ci/ci" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
  });

  test("a person's answer to the pending-CI question lets address be claimed past the status it named, and the factory's own answer doesn't (#725)", async () => {
    const id = await atAddress("NeedsInput", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h1" });
    const user = (await db.pool.query<{ id: string }>("insert into \"user\" (issuer, subject, role) values ('test', 'answers-725', 'owner') returning id")).rows[0].id;
    const body = 'CI on h1 stayed pending for 60 minutes, so the cell stopped waiting. This check is still pending: "deploy/preview". Look at why the check hasn\'t reported, then rerun it or answer how the run should go on.';
    await db.pool.query("insert into question (item_id, kind, body, answer, decision, answered_at, pending_ci) values ($1, 'needs_input', $2, 'Go on', 'answer', $3, $4)",
      [id, body, ago(60_000), JSON.stringify({ stageId: "address", sha: "h1", unread: true })]);
    repoHost.ciChecks.set(`${REPO}@h1`, [{ name: "ci", conclusion: "success", url: "https://ci/ci" }]);
    repoHost.statuses.set(`${REPO}@h1`, [{ context: "deploy/preview", state: "pending" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "no person answered it");
    await db.pool.query("update question set answered_by = $2 where item_id = $1", [id, user]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
    const claimed = await db.pool.query("select payload->'headWait' as w from event where item_id = $1 and payload->>'event' = 'claimed'", [id]);
    assert.deepEqual(claimed.rows.map((r) => r.w), [null], "the claim asks nothing again");
  });

  test("an item whose address ended on ci_pending waits on its PR's new head when a person pushed during the wait (#725)", async () => {
    const id = await atAddress("Queued", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h2" });
    const runId = (await db.pool.query<{ id: string }>("select id from run where item_id = $1", [id])).rows[0].id;
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'address', 1, 'stopped')", [runId]);
    const since = ago(5 * 60_000);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: runId, itemId: id, kind: "transition", at: since,
      payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "address", attempt: 1, sha: "abc1234", since: since.toISOString() } }));
    // The push cancelled CI on the commit address waited on, and CI on the new head still runs.
    repoHost.checks.set(`${REPO}@abc1234`, "cancelled");
    repoHost.ciChecks.set(`${REPO}@h2`, [{ name: "ci", conclusion: "pending", url: "https://ci/ci" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "CI on the new head holds it");
    repoHost.ciChecks.set(`${REPO}@h2`, [{ name: "ci", conclusion: "success", url: "https://ci/ci" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
  });

  /** An item address queued through ci_pending on abc1234, 5 minutes ago, whose PR's head is `headSha`. */
  const ownWait = async (headSha: string | null) => {
    const id = await atAddress("Queued", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha });
    const since = ago(5 * 60_000);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: "cell", itemId: id, kind: "transition", at: since,
      payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "address", attempt: 1, sha: "abc1234", since: since.toISOString(), capMinutes: 90 } }));
    return id;
  };

  test("CI still running on address's old commit doesn't hold it once every check on the PR's new head has passed, but does while the head can't be read (#725)", async () => {
    const id = await ownWait(null);
    repoHost.checks.set(`${REPO}@abc1234`, "pending");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "the head can't be read");
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h2" });
    repoHost.checks.set(`${REPO}@h2`, "success");
    repoHost.ciChecks.set(`${REPO}@h2`, [{ name: "ci", conclusion: "success", url: "https://ci/ci" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
  });

  test("one pass reads a repo's required checks and a commit's checks once for an item both CI waits look at (#725)", async () => {
    const id = await ownWait("abc1234");
    repoHost.branchRules.set(`${REPO}@main`, ["lint", "ci"]);
    repoHost.checks.set(`${REPO}@abc1234`, "success");
    repoHost.ciChecks.set(`${REPO}@abc1234`, [{ name: "lint", conclusion: "success", url: "https://ci/l" }]);
    const reads: string[] = [];
    const counting = { ...repoHost,
      requiredChecks: (r: string, b: string) => { reads.push("requiredChecks"); return repoHost.requiredChecks!(r, b); },
      reportedChecksOnSha: (r: string, sha: string) => { reads.push("reportedChecksOnSha"); return repoHost.reportedChecksOnSha!(r, sha); },
      checksOnSha: (r: string, sha: string) => { reads.push("checksOnSha"); return repoHost.checksOnSha(r, sha); } };
    assert.deepEqual([...await itemsOnCi(db.pool, counting, NOW, counting)], [id]);
    assert.deepEqual(reads.sort(), ["checksOnSha", "reportedChecksOnSha", "requiredChecks"]);
  });

  test("a claim past the limit on a head pushed during address's own wait records the wait on that head (#725)", async () => {
    const id = await atAddress("Queued", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h2" });
    const since = ago(66 * 60_000);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: "cell", itemId: id, kind: "transition", at: since,
      payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "address", attempt: 1, sha: "abc1234", since: since.toISOString(), capMinutes: 60 } }));
    repoHost.checks.set(`${REPO}@abc1234`, "cancelled");
    repoHost.ciChecks.set(`${REPO}@h2`, [{ name: "ci", conclusion: "pending", url: "https://ci/ci" }]);
    const seen = ago(61 * 60_000);
    await run(seen);
    await run(ago(2 * 60_000));
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "held for the whole limit on h2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
    const claimed = await db.pool.query("select payload->'headWait' as w from event where item_id = $1 and payload->>'event' = 'claimed'", [id]);
    assert.deepEqual(claimed.rows.map((r) => r.w), [{ sha: "h2", since: seen.toISOString() }]);
  });

  test("a claim past address's own wait records it when a required check never reported, though the check runs passed (#725)", async () => {
    const id = await atAddress("Queued", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "abc1234" });
    const since = ago(61 * 60_000);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: "cell", itemId: id, kind: "transition", at: since,
      payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "address", attempt: 1, sha: "abc1234", since: since.toISOString(), capMinutes: 60 } }));
    repoHost.branchRules.set(`${REPO}@main`, ["ci", "scenarios"]);
    repoHost.checks.set(`${REPO}@abc1234`, "success");
    repoHost.ciChecks.set(`${REPO}@abc1234`, [{ name: "ci", conclusion: "success", url: "https://ci/ci" }]);
    await run(ago(2 * 60_000));
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "held within the limit");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
    const claimed = await db.pool.query("select payload->'headWait' as w from event where item_id = $1 and payload->>'event' = 'claimed'", [id]);
    assert.deepEqual(claimed.rows.map((r) => r.w), [{ sha: "abc1234", since: since.toISOString() }]);
  });

  test("a run a person cancelled before a required check reported holds address for its hour, not the repo's longer limit (#725, #1040)", async () => {
    const id = await atAddress("Queued", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "abc1234" });
    const since = ago(61 * 60_000);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: "cell", itemId: id, kind: "transition", at: since,
      payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "address", attempt: 1, sha: "abc1234", since: since.toISOString(), cancelledAt: ago(60 * 60_000).toISOString(), capMinutes: 90 } }));
    await db.pool.query("update run set branch = 'b57', run_number = 1 where item_id = $1", [id]);
    repoHost.branches.set(`${REPO}@b57`, ["abc1234"]);
    repoHost.branchRules.set(`${REPO}@main`, ["lint", "ci"]);
    repoHost.checks.set(`${REPO}@abc1234`, "cancelled");
    repoHost.ciChecks.set(`${REPO}@abc1234`, [{ name: "lint", conclusion: "success", url: "https://ci/l" }, { name: "tests (1)", conclusion: "cancelled", url: "https://ci/t" }]);
    await run(ago(2 * 60_000));
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "held within the hour");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id]);
  });

  test("a hand-back between two reads of the same head doesn't restart the pending-CI limit (#725, #1408)", async () => {
    const id = await atAddress("Queued", { open: true, merged: false });
    Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h1" });
    const runId = (await db.pool.query<{ id: string }>("select id from run where item_id = $1", [id])).rows[0].id;
    repoHost.ciChecks.set(`${REPO}@h1`, [{ name: "ci", conclusion: "pending", url: "https://ci/ci" }]);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "system", actorId: "poller", itemId: id, kind: "transition", at: ago(70 * 60_000),
      payload: { event: "changes_requested", from: "InReview", to: "Queued" } }));
    await run(ago(40 * 60_000));
    assert.deepEqual(started.map((e) => e.ITEM_ID), [], "CI on the head holds it within the limit");
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: runId, itemId: id, kind: "transition", at: ago(5 * 60_000),
      payload: { event: "lease_expired", from: "InProgress", to: "Queued", reason: "context_failed", stageId: "address", call: "GET /context", status: 502, error: null, message: "bad gateway" } }));
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [id], "the wait on h1 began 70 minutes ago, so the item is claimed and its cell asks");
  });

  // Each way a claim that took up an overdue wait can end, and whether the wait on the same head goes on after it.
  const attemptOf = (stage: string, set: string) => async (id: string, runId: string) => {
    await db.pool.query(`insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, $2, 1, 'started', clock_timestamp())`, [runId, stage]);
    await db.pool.query(`update stage_run set ${set} where run_id = $1`, [runId]);
    await withTx(db.pool, (c) => transitionItem(c, id, "lease_expired", { actor: "agent", actorId: runId }, { reason: "restart" }));
  };
  const ends: [string, boolean, ((id: string, runId: string) => Promise<void>) | "start fails"][] = [
    ["its cell fails to start", true, "start fails"],
    ["its lease runs out before an attempt", true, async (id) => {
      await db.pool.query("update item set lease_expires = $2 where id = $1", [id, ago(60_000)]);
      assert.deepEqual(await withTx(db.pool, (c) => expireLeases(c, NOW)), [id]);
    }],
    ["a restart ends it during the base merge", true, attemptOf("merge", "status = 'passed', tokens_in = 5")],
    ["a restart stops its address attempt while it reads CI", true, attemptOf("address", "status = 'stopped', tokens_in = 0, tokens_out = 0")],
    ["a restart stops its address attempt once its agent ran", false, attemptOf("address", "status = 'stopped', transcript_ref = 't'")],
    ["its address attempt failed", false, attemptOf("address", "status = 'failed'")],
  ];
  for (const [how, kept, end] of ends) {
    test(`a claim past the pending-CI limit ${kept ? "keeps" : "doesn't keep"} the wait's start on the same head when ${how} (#725)`, async (t) => {
      const id = await atAddress("Queued", { open: true, merged: false });
      Object.assign(repoHost.prs.find((p) => p.branch === "b57")!, { headSha: "h1" });
      const runId = (await db.pool.query<{ id: string }>("select id from run where item_id = $1", [id])).rows[0].id;
      repoHost.ciChecks.set(`${REPO}@h1`, [{ name: "ci", conclusion: "pending", url: "https://ci/ci" }]);
      const since = ago(61 * 60_000);
      await withTx(db.pool, (c) => appendEvent(c, { actor: "system", actorId: "poller", itemId: id, kind: "transition", at: since,
        payload: { event: "changes_requested", from: "InReview", to: "Queued" } }));
      await run(ago(2 * 60_000));
      assert.deepEqual(started.map((e) => e.ITEM_ID), [], "held within the limit");
      if (end === "start fails") {
        t.mock.method(console, "error", () => {});
        t.mock.method(launcher, "start", async () => { throw new Error("no cell"); }, { times: 1 });
      }
      await run();
      if (end !== "start fails") await end(id, runId);
      assert.equal((await state(id)).state, "Queued");
      started.length = 0;
      await run(new Date(NOW.getTime() + 60_000));
      assert.deepEqual(started.map((e) => e.ITEM_ID), kept ? [id] : [], kept ? "claimed again at once" : "a wait of its own begins");
      const claimed = await db.pool.query("select payload->'headWait' as w from event where item_id = $1 and payload->>'event' = 'claimed' order by at", [id]);
      assert.deepEqual(claimed.rows.map((r) => r.w), Array(kept ? 2 : 1).fill({ sha: "h1", since: since.toISOString() }));
    });
  }

  test("a held item's PR isn't read (#596)", async (t) => {
    await atAddress("Queued", { open: true, merged: false }, "held = true");
    const reads = t.mock.method(repoHost, "prState");
    for (let n = 0; n < 4; n++) await run();
    assert.equal(reads.mock.callCount(), 0);
  });


  for (const kind of ["drain", "pause"] as const) {
    test(`a factory ${kind} starts nothing, and resume lifts it`, async () => {
      await item("1", "Queued");
      await override(kind);
      await run();
      assert.deepEqual(started, []);
      await override("resume");
      await run();
      assert.equal(started.length, 1);
    });
  }

  // PBI 515: an item whose stage ended its claim while CI on its commit still ran.
  const waitingOnCi = async (externalId: string, sha: string, since: Date, set = "backlog_rank = 1", extra: Record<string, unknown> = {}) => {
    const id = await item(externalId, "Queued", set);
    const runId = await openRun(id, `next_stage = 'open-pr', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'open-pr', 1, 'stopped')", [runId]);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: runId, itemId: id, kind: "transition", at: since,
      payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "open-pr", attempt: 1, sha, since: since.toISOString(), ...extra } }));
    return id;
  };

  test("an item whose CI still runs is passed over for the next in line, and claimed once CI finishes (PBI 515)", async () => {
    const waiting = await waitingOnCi("1", "c0ffee1", new Date(NOW.getTime() - 5 * 60_000));
    const behind = await item("2", "Queued", "backlog_rank = 2");
    repoHost.checks.set(`${REPO}@c0ffee1`, "pending");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [behind]);
    assert.equal((await state(waiting)).state, "Queued");
    await db.pool.query("update item set state = 'Done' where id = $1", [behind]);
    await run();
    assert.equal(started.length, 1, "still running, so it is passed over again");
    repoHost.checks.set(`${REPO}@c0ffee1`, "failure");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [behind, waiting]);
  });

  test("an item GitHub's rate limit stopped is passed over until the reset its transition names, then claimed (#1167)", async () => {
    const id = await item("1", "Queued", "backlog_rank = 1");
    const runId = await openRun(id, `next_stage = 'pr-review', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'pr-review', 1, 'stopped')", [runId]);
    const until = new Date(NOW.getTime() + 20 * 60_000);
    await withTx(db.pool, (c) => appendEvent(c, { actor: "agent", actorId: runId, itemId: id, kind: "transition", at: ago(60_000),
      payload: { event: "rate_limited", from: "InProgress", to: "Queued", stageId: "pr-review", attempt: 1, until: until.toISOString(), pushed: true } }));
    const behind = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [behind], "the limit hasn't reset, so the next in line is claimed instead");
    await db.pool.query("update item set state = 'Done' where id = $1", [behind]);
    await run(new Date(until.getTime() - 1));
    assert.equal(started.length, 1, "still before the reset");
    await run(until);
    assert.deepEqual(started.map((e) => e.ITEM_ID), [behind, id]);
  });

  test("a hold that begins during the claim step stops the claim (#1165)", async () => {
    await waitingOnCi("1", "c0ffee1", new Date(NOW.getTime() - 5 * 60_000));
    const next = await item("2", "Queued", "backlog_rank = 2");
    await openRun(next, `next_stage = 'green', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    const logs: string[] = [];
    const limits = new GitHubRateLimits({ now: () => NOW, log: (l) => void logs.push(l) });
    const budget = (remaining: number) => limits.record("acme", { status: 200, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(NOW.getTime() / 1000 + 1200) } });
    budget(501);
    // The tick's own CI read is the answer that takes the budget to 10%.
    repoHost.checksOnSha = async () => (budget(500), "pending");
    await tick({ pool: db.pool, launcher, now: NOW, killFlag: false, repoHost, backlogFor: () => backlog.adapter, secret: "s3cret", controlUrl: "http://control:7400", sopVersion: "default@1", rateLimits: { limits, installation: "acme" } });
    assert.equal(logs.length, 1);
    assert.deepEqual(started.map((e) => e.ITEM_ID), []);
  });

  test("an item whose CI failed while another check still runs is passed over until that check finishes (PBI 515)", async () => {
    const waiting = await waitingOnCi("1", "c0ffee1", new Date(NOW.getTime() - 5 * 60_000));
    repoHost.checks.set(`${REPO}@c0ffee1`, "failure");
    repoHost.ciChecks.set(`${REPO}@c0ffee1`, [{ name: "lint", conclusion: "failure", url: "https://ci/lint" }, { name: "ci", conclusion: "pending", url: "https://ci/ci" }]);
    await run();
    assert.equal(started.length, 0, "a failed check beside a running one is CI still running");
    repoHost.ciChecks.set(`${REPO}@c0ffee1`, [{ name: "lint", conclusion: "failure", url: "https://ci/lint" }, { name: "ci", conclusion: "success", url: "https://ci/ci" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [waiting]);
  });

  test("an item whose stage re-ran a failed check is passed over while the check still shows its old run, and claimed once CI shows the re-run (#974)", async () => {
    const rerun = { checks: ["unit"], old: [{ name: "unit", url: "https://ci/unit/1" }] };
    const waiting = await waitingOnCi("1", "c0ffee1", new Date(NOW.getTime() - 60_000), "backlog_rank = 1", { rerun });
    repoHost.checks.set(`${REPO}@c0ffee1`, "failure");
    repoHost.ciChecks.set(`${REPO}@c0ffee1`, [{ name: "unit", conclusion: "failure", url: "https://ci/unit/1" }]);
    await run();
    assert.equal(started.length, 0, "the re-run doesn't show yet, so CI is still running");
    repoHost.ciChecks.set(`${REPO}@c0ffee1`, [{ name: "unit", conclusion: "failure", url: "https://ci/unit/2" }]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [waiting]);
  });

  test("an item whose CI still runs 60 minutes after its stage began waiting is claimed, so its claim asks about it (PBI 515)", async () => {
    const since = new Date(NOW.getTime() - 60 * 60_000 + 1);
    const waiting = await waitingOnCi("1", "c0ffee1", since);
    repoHost.checks.set(`${REPO}@c0ffee1`, "pending");
    await run();
    assert.equal(started.length, 0);
    await run(new Date(since.getTime() + 60 * 60_000));
    assert.deepEqual(started.map((e) => e.ITEM_ID), [waiting]);
  });

  test("an item whose commit no check has reported on yet is held for 10 minutes, as the cell API reads it as pending (PBI 515)", async () => {
    const since = new Date(NOW.getTime() - 60_000);
    const waiting = await waitingOnCi("1", "c0ffee1", since);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), []);
    await run(new Date(since.getTime() + 10 * 60_000));
    assert.deepEqual(started.map((e) => e.ITEM_ID), [waiting]);
  });

  // PBI 582: the worker runs each claim on its lock connection, so a claim can't commit once its lock session ends.
  test("each claim runs in the transaction claimTx gives, and one that fails there claims nothing and starts no cell", async () => {
    const a = await item("1", "Queued");
    const tx: string[] = [];
    const claimTx = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
      const c = await db.pool.connect();
      try {
        tx.push("claim");
        return await withTxOn(c, fn);
      } finally {
        c.release();
      }
    };
    const deps = { pool: db.pool, launcher, now: NOW, killFlag: false, repoHost, backlogFor: () => backlog.adapter, secret: "s3cret", controlUrl: "http://control:7400", sopVersion: "default@1" };
    await assert.rejects(tick({ ...deps, claimTx: async () => { throw new Error("the lock session ended"); } }), /the lock session ended/);
    assert.equal(started.length, 0);
    assert.equal((await state(a)).state, "Queued");
    await tick({ ...deps, claimTx });
    assert.deepEqual(tx, ["claim"]);
    assert.deepEqual(started.map((e) => e.ITEM_ID), [a]);
  });

  test("a tick fails an attempt silent past the stall timeout, or whose cell the launcher says exited, and sends its item back to Queued (PBI 739)", async () => {
    const leased = `lease_owner = 'cell-x', lease_expires = '${new Date(NOW.getTime() + 60_000).toISOString()}'`;
    const silent = await item("1", "InProgress", leased);
    const exited = await item("2", "InProgress", leased);
    const working = await item("3", "InProgress", leased);
    const attempt = async (itemId: string, cell: string, progressAt: Date) => {
      const runId = await openRun(itemId, `next_stage = 'green', execution_name = '${cell}', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
      await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, 'green', 1, 'started', $2)", [runId, progressAt]);
      return runId;
    };
    const runs = [
      await attempt(silent, "cell-silent", new Date(NOW.getTime() - STALL_TIMEOUT_MS)),
      await attempt(exited, "cell-gone", NOW),
      await attempt(working, "cell-busy", new Date(NOW.getTime() - STALL_TIMEOUT_MS + 1)),
    ];
    launcher.hasExited = async (name) => name === "cell-gone";
    await run();
    const status = async (runId: string) => (await db.pool.query("select status from stage_run where run_id = $1", [runId])).rows[0].status;
    assert.deepEqual([await status(runs[0]), await status(runs[1]), await status(runs[2])], ["failed", "failed", "started"]);
    // The working item holds the WIP slot, so both wait in Queued, their leases released, for the next claim.
    const lease = async (id: string) => (await db.pool.query("select state, lease_owner from item where id = $1", [id])).rows[0];
    assert.deepEqual([await lease(silent), await lease(exited), await lease(working)],
      [{ state: "Queued", lease_owner: null }, { state: "Queued", lease_owner: null }, { state: "InProgress", lease_owner: "cell-x" }]);
  });

  test("a cell that reported started, printed boom and exited 1 leaves its exit code and output on the attempt the stall check fails (PBI 719)", async () => {
    const id = await item("1", "InProgress", `lease_owner = 'cell-x', lease_expires = '${new Date(NOW.getTime() + 4 * 60_000).toISOString()}'`);
    const runId = await openRun(id, `next_stage = 'green', execution_name = 'cell-dead', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, 'green', 1, 'started', $2)",
      [runId, new Date(NOW.getTime() - 60_000)]);
    launcher.hasExited = async () => true;
    let exit: { code: number; output: string } | null = null;
    launcher.exited = async () => exit;
    launcher.watching = async () => exit === null;
    // --rm has removed the container, but the watch hasn't read its exit yet: the attempt waits for it.
    await run(NOW);
    const row = async () => (await db.pool.query("select status, message from stage_run where run_id = $1", [runId])).rows[0];
    assert.equal((await row()).status, "started");
    exit = { code: 1, output: "boom\n" };
    await run(new Date(NOW.getTime() + 15_000));
    const a = await row();
    assert.equal(a.status, "failed");
    assert.match(a.message, /exited without reporting a result/);
    assert.match(a.message, /exited with code 1\. Its last line of output:\nboom$/);
  });

  test("a cell whose watch ended without its exit is failed at once without the exit detail, as before (PBI 719)", async () => {
    const id = await item("1", "InProgress", `lease_owner = 'cell-x', lease_expires = '${new Date(NOW.getTime() + 4 * 60_000).toISOString()}'`);
    const runId = await openRun(id, `next_stage = 'green', execution_name = 'cell-gone', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, 'green', 1, 'started', $2)",
      [runId, new Date(NOW.getTime() - 60_000)]);
    // The cell exited while the worker was down and --rm removed it, so the watch tidy started read nothing.
    launcher.hasExited = async () => true;
    launcher.exited = async () => null;
    launcher.watching = async () => false;
    await run(NOW);
    const a = (await db.pool.query("select status, message from stage_run where run_id = $1", [runId])).rows[0];
    assert.equal(a.status, "failed");
    assert.match(a.message, /exited without reporting a result/);
    assert.doesNotMatch(a.message, /exited with code/);
  });

  test("a cell the kill switch stopped costs no try when the switch is cleared before its lease runs out (PBI 739)", async () => {
    const id = await item("1", "InProgress", `lease_owner = 'cell-x', lease_expires = '${new Date(NOW.getTime() + 5 * 60_000).toISOString()}'`);
    const runId = await openRun(id, `next_stage = 'green', execution_name = 'cell-k', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, progress_at) values ($1, 'green', 1, 'started', $2)", [runId, NOW]);
    await run(NOW, true);
    assert.deepEqual(stopped, ["cell-k"]);
    // The switch is cleared a minute later: the cell is gone, but its exit was the factory's doing.
    launcher.hasExited = async (name) => name === "cell-k";
    await run(new Date(NOW.getTime() + 60_000));
    assert.equal((await db.pool.query("select status from stage_run where run_id = $1", [runId])).rows[0].status, "started");
    // Lease expiry then stops the attempt, which spends no try, as before.
    await run(new Date(NOW.getTime() + 6 * 60_000));
    assert.equal((await db.pool.query("select status from stage_run where run_id = $1", [runId])).rows[0].status, "stopped");
  });

  test("a cell gets exactly the six Run contract 5 variables, and the first claim pins the run", async () => {
    const id = await item("1", "Queued");
    await run();
    const r = (await db.pool.query("select id, repo_id, config_sha, sop_version, execution_name from run where item_id = $1", [id])).rows[0];
    const gen = (await db.pool.query<{ lease_generation: number }>("select lease_generation from item where id = $1", [id])).rows[0].lease_generation;
    assert.deepEqual(started, [{
      RUN_ID: r.id, ITEM_ID: id, GENERATION: String(gen), RUN_TOKEN: runToken("s3cret", r.id, gen), CONTROL_URL: "http://control:7400", RESUME_FROM: "understand",
    }]);
    assert.deepEqual({ ...r, id: undefined }, { id: undefined, repo_id: repoId, config_sha: "c0ffee0", sop_version: "default@1", execution_name: "cell-1" });
  });

  test("a claim that opens a new run writes the criteria hash, and a resumed run keeps its pins", async () => {
    const fresh = await item("1", "Queued");
    await run();
    const hash = (await db.pool.query("select criteria_hash from item where id = $1", [fresh])).rows[0].criteria_hash;
    assert.match(hash, /^[0-9a-f]{64}$/);
    await db.pool.query("truncate item cascade");
    const resumed = await item("2", "Queued", "criteria_hash = 'old'");
    await openRun(resumed, `next_stage = 'address', config_sha = 'pinned', repo_id = '${repoId}', sop_version = 'v0'`);
    await run();
    assert.equal((await db.pool.query("select criteria_hash from item where id = $1", [resumed])).rows[0].criteria_hash, "old");
    assert.equal((await db.pool.query("select config_sha from run where item_id = $1", [resumed])).rows[0].config_sha, "pinned");
  });

  test("an item whose repo isn't configured is held with the reason, and the next tick starts the item behind it", async () => {
    await backlog.seed({ externalId: "1", repo: "someone/else" });
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state, backlog_rank) values ($1, '1', 't', 'Queued', 1) returning id", [source],
    )).rows[0].id;
    const behind = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.equal(started.length, 0);
    assert.deepEqual(await state(id), { state: "Queued", held: true });
    assert.match((await backlog.comments("1")).join(), /someone\/else isn't configured/);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [behind]);
  });

  test("while any run waits for its usage reset, nothing at all starts", async () => {
    const limited = await item("1", "Queued");
    await openRun(limited, `resume_at = '${new Date(NOW.getTime() + 600_000).toISOString()}'`);
    await item("2", "Queued");
    await run();
    assert.deepEqual(started, []);
    await run(new Date(NOW.getTime() + 600_001));
    assert.equal(started.length, 1);
  });

  test("while usage is paused under the reserve, nothing starts", async () => {
    await item("1", "Queued");
    await db.pool.query("update wip_policy set usage_paused_until = $1", [new Date(NOW.getTime() + 60_000)]);
    await run();
    assert.deepEqual(started, []);
  });

  test("stopping a run comments its branch on the item", async () => {
    const id = await item("7", "InProgress", `lease_owner = 'cell', lease_expires = '${new Date(NOW.getTime() + 60_000).toISOString()}'`);
    await openRun(id, "execution_name = 'cell-7', run_number = 2");
    await override("stop_run", id);
    await run();
    assert.deepEqual(stopped, ["cell-7"]);
    assert.match((await backlog.comments("7")).join("\n"), /`factory\/pbi-7-r2`/);
  });

  test("an item's overrides end when it reaches Done, Failed or Abandoned", async () => {
    const id = await item("1", "Done");
    await override("hold", id);
    await run();
    const left = await db.pool.query("select 1 from override where target_id = $1 and cleared_at is null", [id]);
    assert.equal(left.rowCount, 0);
  });

  test("a Split parent's overrides end, since Split is an end state", async () => {
    const id = await item("1", "Split");
    await override("hold", id);
    await run();
    const left = await db.pool.query("select 1 from override where target_id = $1 and cleared_at is null", [id]);
    assert.equal(left.rowCount, 0);
  });

  test("a question gets a reminder at 2 days and at 4, once each", async () => {
    const id = await item("1", "SignOff");
    await openRun(id, "next_stage = 'sign-off'");
    await db.pool.query("insert into question (item_id, kind, body, asked_at) values ($1, 'sign_off', 'q', $2)", [id, ago(2 * DAY + 1)]);
    await run();
    await run(new Date(NOW.getTime() + 600_000));
    assert.equal((await backlog.comments("1")).length, 1);
    await run(new Date(NOW.getTime() + 2 * DAY));
    assert.equal((await backlog.comments("1")).length, 2);
    assert.equal((await db.pool.query("select reminders_sent from question where item_id = $1", [id])).rows[0].reminders_sent, 2);
  });

  test("a reminder on an item off the board goes straight to its issue in its stored repo (PBI 583)", async () => {
    const id = await item("131", "NeedsInput", `repo = '${REPO}', off_board_from = 'InProgress'`);
    await openRun(id);
    await db.pool.query("insert into question (item_id, kind, body, asked_at) values ($1, 'needs_input', 'q', $2)", [id, ago(2 * DAY + 1)]);
    // The issue is off the board, so a comment that has to find it there fails, as GitHub's adapter's would.
    const repos: (string | null | undefined)[] = [];
    const offBoard = { ...backlog.adapter, comment: async (ext: string, body: string, key: string, repo?: string | null) => {
      repos.push(repo);
      if (!repo) throw new Error(`no issue #${ext} on project 7`);
      return backlog.adapter.comment(ext, body, key);
    } };
    await tick({ pool: db.pool, launcher, now: NOW, killFlag: false, repoHost, backlogFor: () => offBoard, secret: "s3cret", controlUrl: "http://control:7400", sopVersion: "default@1" });
    assert.deepEqual(repos, [REPO]);
    assert.equal((await backlog.comments("131")).length, 1);
    assert.equal((await db.pool.query("select reminders_sent from question where item_id = $1", [id])).rows[0].reminders_sent, 1);
  });

  /** An item moved to FeatureChangeRequest `waited` before NOW, as PBI 364's cell API moves it. */
  async function inFeatureChange(externalId: string, waited: number): Promise<{ id: string; runId: string }> {
    const id = await item(externalId, "FeatureChangeRequest");
    const runId = await openRun(id, `next_stage = 'green', feature_change = '[]'`);
    await db.pool.query(
      `insert into event (item_id, kind, actor, actor_id, payload, at) values ($1, 'transition', 'agent', $2, '{"event": "feature_change_requested", "from": "InProgress", "to": "FeatureChangeRequest"}', $3)`,
      [id, runId, ago(waited)],
    );
    return { id, runId };
  }

  test("an item in FeatureChangeRequest gets a reminder at 2 days and at 4, once each, none saying it's abandoned, and is never abandoned (PBI 366)", async () => {
    const { id, runId } = await inFeatureChange("1", 2 * DAY + 1);
    await run();
    await run(new Date(NOW.getTime() + 600_000));
    assert.equal((await backlog.comments("1")).length, 1);
    await run(new Date(NOW.getTime() + 2 * DAY));
    await run(new Date(NOW.getTime() + 30 * DAY));
    const comments = await backlog.comments("1");
    assert.equal(comments.length, 2);
    for (const c of comments) {
      assert.match(c, /^Reminder: .*Product Owner's decision on its feature change request/);
      assert.doesNotMatch(c, /abandon/i);
    }
    assert.equal((await db.pool.query("select feature_change_reminders from run where id = $1", [runId])).rows[0].feature_change_reminders, 2);
    assert.equal((await state(id)).state, "FeatureChangeRequest");
  });

  test("an item first seen in FeatureChangeRequest past 4 days gets both reminders on one tick (PBI 366)", async () => {
    await inFeatureChange("1", 4 * DAY + 1);
    await run();
    assert.equal((await backlog.comments("1")).length, 2);
  });

  test("an item in FeatureChangeRequest counts toward review capacity and keeps a slot only while its PR is open, lent while it waits (PBI 711, #921)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 1, current_wip = 1");
    await inFeatureChange("1", 3_600_000);
    const fresh = await item("2", "Queued");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [fresh], "with no PR, it holds no slot and doesn't fill review capacity");
    await db.pool.query("update wip_policy set current_wip = 2");
    const withPr = await inFeatureChange("3", 3_600_000);
    await db.pool.query("update run set pr_number = 7 where id = $1", [withPr.runId]);
    const atOpenPr = await item("4", "Queued", "backlog_rank = 4");
    await openRun(atOpenPr, "next_stage = 'open-pr'");
    const behind = await item("5", "Queued", "backlog_rank = 5");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [fresh, behind], "its open PR fills a review capacity of 1, so its lent slot passes over open-pr");
    assert.equal((await loan(behind)).lent_by, withPr.id, "it keeps the one free slot, and lends it");
  });

  // PBI 711: each item with an open factory PR keeps one slot until its PR closes. The scenarios cover the rest.
  test("an InReview item with an open PR lends the only free slot, and a merged PR neither keeps nor lends one (PBI 711, PBI 897)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const reviewed = await item("1", "InReview");
    const runId = await openRun(reviewed, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const fresh = await item("2", "Queued");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [fresh]);
    assert.equal((await loan(fresh)).lent_by, reviewed, "the claim takes the InReview item's kept slot on loan");
    await db.pool.query("update run set merge_sha = 'm1' where id = $1", [runId]);
    await db.pool.query("update item set state = 'Accepted' where id = $1", [reviewed]);
    await db.pool.query("update item set state = 'Done' where id = $1", [fresh]);
    const after = await item("3", "Queued");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [fresh, after]);
    assert.equal((await loan(after)).lent_by, null, "the merged PR's item lends nothing, so the slot is simply free");
  });

  test("a PR item that depends on an item the factory holds lends it its slot, and one that depends on an untracked issue keeps it, lent while its PR waits on a reviewer (PBI 711, PBI 897)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const pr = await item("1", "InReview", "blocked_by = '{2}'");
    await openRun(pr, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const dependency = await item("2", "Queued", "board_priority = 5");
    const third = await item("3", "Queued", "board_priority = 1");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [dependency]);
    assert.equal((await loan(dependency)).lent_by, null, "PR work takes the slot as PR work, not on loan");
    await db.pool.query("update item set state = 'Done' where id = $1", [dependency]);
    await db.pool.query("update item set blocked_by = '{999}' where id = $1", [pr]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [dependency, third]);
    assert.equal((await loan(third)).lent_by, pr, "the InReview item keeps the slot its dependency freed, and lends it");
  });

  test("a Queued PR item takes its kept slot ahead of an item at priority 1 (PBI 711)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    await item("1", "Queued", "board_priority = 1, issue_created_at = '2026-09-01'");
    const pr = await item("2", "Queued", "board_priority = 5, issue_created_at = '2026-09-02'");
    await openRun(pr, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [pr]);
  });

  test("an InReview PR item doesn't keep the only slot from a Queued PR item at address (PBI 711)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const waiting = await item("1", "InReview", "issue_created_at = '2026-09-02'");
    await openRun(waiting, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const toAddress = await item("2", "Queued", "issue_created_at = '2026-09-01'");
    await openRun(toAddress, `next_stage = 'address', pr_number = 8, repo_id = '${repoId}', config_sha = 'x'`);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [toAddress]);
  });

  // PBI 735: a PR item waiting on CI lends its kept slot, and takes it back once CI finishes. The scenarios cover the rest.
  const prOnCi = async (externalId: string, sha: string, set = "backlog_rank = 1") => {
    const id = await waitingOnCi(externalId, sha, new Date(NOW.getTime() - 5 * 60_000), set);
    await db.pool.query("update run set next_stage = 'pr-review', pr_number = 7 where item_id = $1", [id]);
    repoHost.checks.set(`${REPO}@${sha}`, "pending");
    return id;
  };
  const loan = async (id: string) =>
    (await db.pool.query("select lent_by, loan_recalled from item where id = $1 and lent_generation = lease_generation", [id])).rows[0];

  test("a PR item waiting on CI lends its slot, and once CI finishes with no slot free the tick recalls the loan (PBI 735)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await prOnCi("1", "c0ffee1");
    const borrower = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [borrower]);
    assert.deepEqual(await loan(borrower), { lent_by: lender, loan_recalled: false });
    await run();
    assert.equal((await loan(borrower)).loan_recalled, false, "while CI still runs, the loan stands");
    repoHost.checks.set(`${REPO}@c0ffee1`, "success");
    await run();
    assert.equal(started.length, 1);
    assert.equal((await loan(borrower)).loan_recalled, true);
  });

  test("a free slot beside the lent one takes the first claim, which holds no loan, and CI finishing recalls nothing (PBI 735)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 2");
    const lender = await prOnCi("1", "c0ffee1");
    const first = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [first]);
    assert.equal((await loan(first)).lent_by, null);
    repoHost.checks.set(`${REPO}@c0ffee1`, "success");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [first, lender]);
    assert.equal((await loan(first)).loan_recalled, false);
  });

  test("a lent slot is lent once, and a FeatureChangeRequest item's kept slot is lent too (PBI 735, #921)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 2");
    const lender = await prOnCi("1", "c0ffee1");
    const { id: waiting, runId: waitingRun } = await inFeatureChange("9", 3_600_000);
    await db.pool.query("update run set pr_number = 9 where id = $1", [waitingRun]);
    const a = await item("2", "Queued", "backlog_rank = 2");
    const b = await item("3", "Queued", "backlog_rank = 3");
    const c = await item("4", "Queued", "backlog_rank = 4");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).sort(), [a, b].sort());
    assert.deepEqual([(await loan(a)).lent_by, (await loan(b)).lent_by].sort(), [lender, waiting].sort());
    await run();
    assert.equal(started.length, 2, "each slot is lent once, so the next tick claims nothing more");
    assert.equal((await state(c)).state, "Queued");
    repoHost.checks.set(`${REPO}@c0ffee1`, "success");
    await run();
    assert.equal(started.length, 2, "no slot is free for the lender");
    const borrower = (await loan(a)).lent_by === lender ? a : b;
    const other = borrower === a ? b : a;
    assert.equal((await loan(borrower)).loan_recalled, true, "the lender's loan is recalled");
    assert.equal((await loan(other)).loan_recalled, false, "the FeatureChangeRequest item still waits, so its loan stands");
  });

  test("once CI finishes, a free slot claims the lender while its loan is still out (PBI 735)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 2");
    const other = await item("0", "Queued", "backlog_rank = 0");
    const lender = await prOnCi("1", "c0ffee1");
    const a = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [other, a]);
    assert.equal((await loan(a)).lent_by, lender);
    await db.pool.query("update item set state = 'Done' where id = $1", [other]);
    repoHost.checks.set(`${REPO}@c0ffee1`, "success");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [other, a, lender]);
    assert.equal((await loan(a)).loan_recalled, false);
  });

  test("a PR item waiting on CI at address lends its slot, as at pr-review (PBI 735, #921)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await prOnCi("1", "c0ffee1");
    await db.pool.query("update run set next_stage = 'address' where item_id = $1", [lender]);
    const borrower = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [borrower]);
    assert.equal((await loan(borrower)).lent_by, lender);
  });

  test("a PR item waiting on CI at self-review keeps its slot empty (PBI 735, #921)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await prOnCi("1", "c0ffee1");
    await db.pool.query("update run set next_stage = 'self-review' where item_id = $1", [lender]);
    await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started, []);
  });

  test("at review capacity, a lent slot passes over an item resuming at open-pr for the one behind it (PBI 735)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 1, current_wip = 1");
    await prOnCi("1", "c0ffee1");
    const atOpenPr = await item("2", "Queued", "backlog_rank = 2");
    await openRun(atOpenPr, "next_stage = 'open-pr'");
    const behind = await item("3", "Queued", "backlog_rank = 3");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [behind]);
  });

  test("a Start now item never takes a lent slot: it's claimed over the limit with no loan, and CI finishing recalls nothing of it (PBI 735, PBI 712)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await prOnCi("1", "c0ffee1");
    const s = await item("2", "Queued", "backlog_rank = 2");
    await override("start_now", s);
    const b = await item("3", "Queued", "backlog_rank = 3");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).sort(), [s, b].sort());
    assert.equal((await loan(s)).lent_by, null, "the Start now item holds no loan");
    assert.equal((await loan(b)).lent_by, lender, "the lent slot goes to the next item in claim order");
    repoHost.checks.set(`${REPO}@c0ffee1`, "success");
    await run();
    assert.equal((await loan(s)).loan_recalled, false, "a Start now item's cell isn't told to hand back");
  });

  // PBI 897: a PR item InReview, waiting on a reviewer, lends its kept slot too, and the review sending it back recalls the loan.
  test("an InReview PR item lends its slot, and once the review sends it back with no slot free the tick recalls the loan (PBI 897)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await item("1", "InReview", "backlog_rank = 1");
    await openRun(lender, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const borrower = await item("2", "Queued", "backlog_rank = 2");
    const next = await item("3", "Queued", "backlog_rank = 3");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [borrower]);
    assert.deepEqual(await loan(borrower), { lent_by: lender, loan_recalled: false });
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [borrower], "the slot is lent once");
    assert.equal((await state(next)).state, "Queued");
    assert.equal((await loan(borrower)).loan_recalled, false, "while the PR waits on a reviewer, the loan stands");
    await db.pool.query("update item set state = 'Queued' where id = $1", [lender]);
    await run();
    assert.equal(started.length, 1);
    assert.equal((await loan(borrower)).loan_recalled, true);
  });

  test("a borrower handing back a recalled loan returns its slot to the lender, though a Start now cell over the limit fills the count (PBI 897, PBI 712)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 1, current_wip = 1");
    const lender = await item("1", "InReview", "backlog_rank = 1");
    await openRun(lender, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const s = await item("2", "Queued", "backlog_rank = 2");
    await override("start_now", s);
    const b = await item("3", "Queued", "backlog_rank = 3");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).sort(), [s, b].sort());
    await db.pool.query("update item set state = 'Queued' where id = $1", [lender]);
    await run();
    assert.equal((await loan(b)).loan_recalled, true);
    await withTx(db.pool, (c) => transitionItem(c, b, "lease_expired", { actor: "system", actorId: "test" }));
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).slice(2), [lender], "the lender takes the slot its borrower handed back");
    assert.equal((await state(b)).state, "Queued");
    await db.pool.query("update item set state = 'InReview', lease_owner = null where id = $1", [lender]);
    await db.pool.query("update item set state = 'Queued' where id = $1", [lender]);
    await run();
    assert.equal(started.length, 3, "the returned slot goes back once only");
  });

  test("a CI lender whose borrower handed back stays within current WIP while a Start now cell fills it (PBI 735, PBI 897)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await prOnCi("1", "c0ffee1");
    const s = await item("2", "Queued", "backlog_rank = 2");
    await override("start_now", s);
    const b = await item("3", "Queued", "backlog_rank = 3");
    await run();
    repoHost.checks.set(`${REPO}@c0ffee1`, "success");
    await run();
    assert.equal((await loan(b)).loan_recalled, true);
    await withTx(db.pool, (c) => transitionItem(c, b, "lease_expired", { actor: "system", actorId: "test" }));
    await run();
    const running = (await db.pool.query<{ n: number }>("select count(*)::int as n from item where state = 'InProgress'")).rows[0].n;
    assert.equal(running, 1, "no item without Start now is claimed until fewer items are in flight than current WIP");
    assert.equal((await state(lender)).state, "Queued");
  });

  test("once one of two PRs at capacity merges, the next item takes the freed slot, not a loan (PBI 711, PBI 897)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 2, current_wip = 2");
    const p1 = await item("1", "InReview", "backlog_rank = 1");
    const r1 = await openRun(p1, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const p2 = await item("2", "InReview", "backlog_rank = 2");
    await openRun(p2, `next_stage = 'address', pr_number = 8, repo_id = '${repoId}', config_sha = 'x'`);
    const a = await item("3", "Queued", "backlog_rank = 3");
    await openRun(a, "next_stage = 'open-pr'");
    const b = await item("4", "Queued", "backlog_rank = 4");
    await openRun(b, "next_stage = 'open-pr'");
    await run();
    assert.equal(started.length, 0, "at capacity a lent slot takes no item about to open a PR");
    await db.pool.query("update run set merge_sha = 'm1' where id = $1", [r1]);
    await db.pool.query("update item set state = 'Accepted' where id = $1", [p1]);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [a, b]);
    assert.equal((await loan(a)).lent_by, null, "A holds the slot P1's merge freed");
    assert.equal((await loan(b)).lent_by, p2, "B holds the slot P2 lends");
  });

  test("a slot handed back that a standing break's bug item takes isn't the lender's too: the lender waits for a free slot (PBI 897, PBI 712, PBI 735)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 3, current_wip = 1");
    const lender = await item("1", "InReview", "backlog_rank = 1");
    await openRun(lender, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const borrower = await item("2", "Queued", "backlog_rank = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [borrower]);
    await db.pool.query("update item set state = 'Queued' where id = $1", [lender]);
    await run();
    assert.equal((await loan(borrower)).loan_recalled, true);
    const bug = await item("3", "Queued", "backlog_rank = 3");
    await standingBreak(bug, false);
    await withTx(db.pool, (c) => transitionItem(c, borrower, "lease_expired", { actor: "system", actorId: "test" }));
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).slice(1), [bug], "the bug item takes the slot handed back, and the lender waits");
    assert.equal((await state(lender)).state, "Queued");
    const running = (await db.pool.query<{ n: number }>("select count(*)::int as n from item where state = 'InProgress'")).rows[0].n;
    assert.equal(running, 1, "no more cells run than current WIP");
    await db.pool.query("update item set state = 'Done' where id = $1", [bug]);
    await db.pool.query("update main_break set cleared_at = now()");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).slice(2), [lender], "once a slot is free, the lender takes it");
  });

  test("a merge commit with no checks an hour after the merge fails the item, and a green one makes it Done", async () => {
    const silent = await item("1", "Accepted");
    await openRun(silent, `merge_sha = 'aaa1111', repo_id = '${repoId}'`);
    await db.pool.query("insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'transition', '{\"to\":\"Accepted\"}')", [ago(3_600_001), silent]);
    const green = await item("2", "Accepted");
    await openRun(green, `merge_sha = 'bbb2222', repo_id = '${repoId}'`);
    repoHost.checks.set(`${REPO}@bbb2222`, "success");
    await run();
    assert.equal((await state(silent)).state, "Failed");
    assert.match((await backlog.comments("1")).join(), /No CI ran on main/);
    assert.equal((await state(green)).state, "Done");
  });

  // PBI 255: a red merge commit compared with its first parent. The scenarios cover the rest.
  async function redMerge(externalId: string, sha: string, parent: string, mergeRuns: CheckRun[], parentRuns: CheckRun[], mergedAgo = 60_000) {
    const id = await item(externalId, "Accepted");
    await openRun(id, `merge_sha = '${sha}', repo_id = '${repoId}', pr_number = 9`);
    await db.pool.query("insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'transition', '{\"to\":\"Accepted\"}')", [ago(mergedAgo), id]);
    repoHost.parents.set(`${REPO}@${sha}`, parent);
    repoHost.runs.set(`${REPO}@${sha}`, mergeRuns);
    repoHost.runs.set(`${REPO}@${parent}`, parentRuns);
    repoHost.checks.set(`${REPO}@${sha}`, "failure");
    return id;
  }
  const check = (name: string, status: CheckRun["status"]): CheckRun => ({ name, status, url: `https://github.com/${REPO}/runs/${name}` });

  test("a red merge whose failed check still runs on its first parent waits a poll, and counts it passed after an hour (PBI 255)", async () => {
    const id = await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "pending")]);
    await run();
    assert.equal((await state(id)).state, "Accepted");
    await run(new Date(NOW.getTime() + 3_600_000));
    assert.equal((await state(id)).state, "Failed");
    assert.equal(backlog.filed.length, 1);
  });

  test("a red merge waits for its other checks, so its bug item names every machine's failing tests", async () => {
    const id = await redMerge("1", "m1", "p1", [check("tests (1)", "failure"), check("tests (2)", "pending")], [check("tests (1)", "success"), check("tests (2)", "success")]);
    await run();
    assert.equal((await state(id)).state, "Accepted");
    assert.equal(backlog.filed.length, 0);
    repoHost.runs.set(`${REPO}@m1`, [check("tests (1)", "failure"), check("tests (2)", "failure"), check("ci", "failure")]);
    await run();
    assert.equal((await state(id)).state, "Failed");
    const { rows } = await db.pool.query<{ failed_checks: { name: string }[] }>("select failed_checks from main_break");
    assert.deepEqual(rows[0].failed_checks.map((c) => c.name), ["tests (1)", "tests (2)", "ci"]);
  });

  test("a red merge with no failed check run, as with CI that reports statuses, is charged and files no bug item (PBI 255)", async () => {
    const id = await redMerge("1", "m1", "p1", [], []);
    await run();
    assert.equal((await state(id)).state, "Failed");
    assert.equal(backlog.filed.length, 0);
    assert.equal((await db.pool.query("select count(*)::int as n from main_break")).rows[0].n, 0);
  });

  test("a merge commit GitHub reads as cancelled, no check failed, isn't charged and waits on main (PBI 423)", async () => {
    const id = await redMerge("1", "m1", "p1", [check("test", "cancelled"), check("lint", "success")], [check("test", "success")]);
    repoHost.checks.set(`${REPO}@m1`, "cancelled");
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1"]);
    await run();
    assert.equal((await state(id)).state, "Accepted");
    assert.match((await backlog.comments("1")).join(), /was cancelled/);
    assert.equal((await db.pool.query("select count(*)::int as n from main_break")).rows[0].n, 0);
  });

  test("a merge whose own run was cancelled by the next merge isn't charged: it waits on main and the next merge is charged with the break (PBI 255)", async () => {
    const first = await redMerge("1", "m1", "p1", [check("test", "cancelled")], [check("test", "success")]);
    const second = await redMerge("2", "m2", "m1", [check("test", "failure")], [check("test", "cancelled")], 50_000);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run();
    assert.equal((await state(first)).state, "Accepted");
    assert.match((await backlog.comments("1")).join(), /was cancelled/);
    assert.equal((await state(second)).state, "Failed");
    assert.deepEqual((await db.pool.query("select merge_sha from main_break")).rows, [{ merge_sha: "m2" }]);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await run();
    assert.equal((await state(first)).state, "Done");
  });

  test("a bug item names no label of its own, so the board adds only its own opt-in label (PBI 255)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    const fileItem = backlog.adapter.fileItem;
    const asked: string[][] = [];
    backlog.adapter.fileItem = async (p, key) => { asked.push(p.labels); return fileItem(p, key); };
    await run();
    backlog.adapter.fileItem = fileItem;
    assert.deepEqual(asked, [[]]);
  });

  test("a bug item whose filing fails is filed on a later tick, and once (PBI 255)", async () => {
    const id = await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    const fileItem = backlog.adapter.fileItem;
    backlog.adapter.fileItem = async () => { throw new Error("GitHub is down"); };
    await run();
    assert.equal((await state(id)).state, "Failed");
    assert.equal(backlog.filed.length, 0);
    backlog.adapter.fileItem = fileItem;
    await run();
    await run();
    assert.equal(backlog.filed.length, 1);
    assert.equal((await db.pool.query("select bug_external_id from main_break")).rows[0].bug_external_id, backlog.filed[0]);
  });

  test("a break that clears before its bug item could be filed gets none (PBI 255)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    const fileItem = backlog.adapter.fileItem;
    backlog.adapter.fileItem = async () => { throw new Error("GitHub is down"); };
    await run();
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await run();
    backlog.adapter.fileItem = fileItem;
    await run();
    assert.equal((await db.pool.query("select cleared_sha from main_break")).rows[0].cleared_sha, "f1");
    assert.equal(backlog.filed.length, 0);
  });

  // PBI 562: while a break stands, its bug item gets a slot over the WIP limit, and nothing else is claimed.
  // The break is charged to item 480, whose merge broke main. `charged` false records main red with no item to charge.
  const standingBreak = async (bugItemId: string | null, charged = true) =>
    db.pool.query("insert into main_break (repo_id, branch, merge_sha, failed_checks, bug_item_id, at, item_id) values ($1, 'main', 'm1', '[]', $2, $3, $4)",
      [repoId, bugItemId, NOW, charged ? await item("480", "Failed") : null]);

  test("while main is red, the bug item is claimed over the WIP limit and past the brake, and nothing else (PBI 562)", async () => {
    await item("1", "InProgress", `lease_owner = 'c', lease_expires = '${new Date(NOW.getTime() + 60_000).toISOString()}'`);
    await db.pool.query("update wip_policy set review_capacity = 0");
    const other = await item("2", "Queued", "issue_created_at = '2026-09-01'");
    const bug = await item("3", "Queued", "issue_created_at = '2026-09-02'");
    await standingBreak(bug);
    await run();
    assert.equal((await state(bug)).state, "InProgress");
    assert.equal((await state(other)).state, "Queued");
    await db.pool.query("update wip_policy set current_wip = 5");
    await run();
    assert.equal(started.length, 1);
    assert.equal((await state(other)).state, "Queued");
  });

  test("while main is red with its bug item not yet filed, nothing is claimed (PBI 562)", async () => {
    const other = await item("2", "Queued");
    await standingBreak(null);
    await db.pool.query("update wip_policy set current_wip = 3");
    await run();
    assert.deepEqual(started, []);
    assert.equal((await state(other)).state, "Queued");
  });

  test("a break with no item charged, which gets no bug item, holds no claim back (PBI 562)", async () => {
    const other = await item("2", "Queued");
    await standingBreak(null, false);
    await run();
    assert.equal((await state(other)).state, "InProgress");
  });

  test("once main is green again, a bug item stops coming first and is ordered as any bug item, and its issue says the cause still stands (PBI 255, #1058)", async () => {
    const charged = await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    await run();
    const bug = await item(backlog.filed[0], "Queued", "issue_created_at = '2026-09-02'");
    const urgent = await item("90", "Queued", "issue_created_at = '2026-09-01', bug_label = true, board_priority = 1");
    assert.ok(charged && bug && urgent);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await db.pool.query("update wip_policy set current_wip = 0");
    await run();
    assert.ok((await db.pool.query("select cleared_sha from main_break where bug_item_id = $1", [bug])).rows[0]?.cleared_sha === "f1");
    await db.pool.query("update wip_policy set current_wip = 1");
    await run();
    assert.equal((await state(urgent)).state, "InProgress");
    assert.equal((await state(bug)).state, "Queued");
    const comments = await backlog.comments(backlog.filed[0]);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /green at commit `f1`.*cause that broke `main` still stands/s);
  });

  test("a break that clears before the poller brings its bug item in comments once the bug item is linked (#1058)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    await run();
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await run();
    assert.equal((await db.pool.query("select cleared_sha from main_break")).rows[0]?.cleared_sha, "f1");
    assert.deepEqual(await backlog.comments(backlog.filed[0]), []);
    await item(backlog.filed[0], "Queued");
    await run();
    await run();
    const comments = await backlog.comments(backlog.filed[0]);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /green at commit `f1`.*cause that broke `main` still stands/s);
  });

  test("a break cleared by a merged change of its bug item comments nothing on it (#1058)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    await run();
    const bug = await item(backlog.filed[0], "Accepted");
    await db.pool.query(
      "insert into run (item_id, run_number, next_stage, merge_sha, repo_id, config_sha) values ($1, 1, 'open-pr', 'f1', (select id from repo limit 1), 'c1')", [bug]);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await run();
    assert.equal((await db.pool.query("select cleared_sha from main_break where bug_item_id = $1", [bug])).rows[0]?.cleared_sha, "f1");
    assert.deepEqual(await backlog.comments(backlog.filed[0]), []);
  });

  test("a withdrawn bug item gets no comment when its break clears (#1058)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    await run();
    const bug = await item(backlog.filed[0], "Abandoned");
    await backlog.adapter.close!(backlog.filed[0]);
    repoHost.checks.set(`${REPO}@m1`, "success");
    await run();
    assert.equal((await db.pool.query("select cleared_sha from main_break where bug_item_id = $1", [bug])).rows[0]?.cleared_sha, "m1");
    assert.deepEqual(await backlog.comments(backlog.filed[0]), []);
  });

  test("a bug item whose merge leaves main red with the same checks is charged, not set to wait (PBI 255)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    await run();
    const bug = await redMerge(backlog.filed[0], "m2", "m1", [check("test", "failure")], [check("test", "failure")]);
    await db.pool.query("update main_break set bug_item_id = $1", [bug]);
    await run();
    assert.equal((await state(bug)).state, "Failed");
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [bug])).rows[0].waits_on_branch, null);
    assert.equal(backlog.filed.length, 1);
    assert.equal((await db.pool.query("select count(*)::int as n from main_break where cleared_at is null")).rows[0].n, 1);
  });

  test("one read of main per pass answers every waiting item and standing break on it (PBI 255)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    const second = await redMerge("2", "m2", "m1", [check("test", "failure")], [check("test", "failure")], 50_000);
    const third = await redMerge("3", "m3", "m2", [check("test", "failure")], [check("test", "failure")], 40_000);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2", "m3"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run();
    const commitsAfter = repoHost.commitsAfter;
    const asked: string[] = [];
    repoHost.commitsAfter = async (repo, branch, sha) => { asked.push(sha); return commitsAfter(repo, branch, sha); };
    await run();
    assert.deepEqual(asked, ["m1"]);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2", "m3", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    asked.length = 0;
    await run();
    repoHost.commitsAfter = commitsAfter;
    assert.deepEqual(asked, ["m1"]);
    assert.equal((await state(second)).state, "Done");
    assert.equal((await state(third)).state, "Done");
    assert.equal((await db.pool.query("select cleared_sha from main_break")).rows[0].cleared_sha, "f1");
  });

  test("a red main's failed commits are read once per recheck window, not every tick, and a re-run turned green is seen after it (PBI 255)", async () => {
    await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    const second = await redMerge("2", "m2", "m1", [check("test", "failure")], [check("test", "failure")], 50_000);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2", "x1", "x2"]);
    for (const sha of ["x1", "x2"]) repoHost.checks.set(`${REPO}@${sha}`, "failure");
    await db.pool.query("update wip_policy set current_wip = 0");
    const ciMemo: CiMemo = new Map();
    const memoRun = (now: Date) =>
      tick({ pool: db.pool, launcher, now, killFlag: false, repoHost, backlogFor: () => backlog.adapter, secret: "s3cret", controlUrl: "http://control:7400", sopVersion: "default@1", ciMemo });
    await memoRun(NOW);
    await memoRun(NOW);
    const checksOnSha = repoHost.checksOnSha;
    const read: string[] = [];
    repoHost.checksOnSha = async (repo, sha) => { read.push(sha); return checksOnSha(repo, sha); };
    await memoRun(new Date(NOW.getTime() + 15_000));
    assert.equal(read.length, 0);
    repoHost.checks.set(`${REPO}@x2`, "success");
    await memoRun(new Date(NOW.getTime() + FAILED_RECHECK_MS));
    repoHost.checksOnSha = checksOnSha;
    assert.ok(read.includes("x2"));
    assert.equal((await state(second)).state, "Done");
    assert.equal((await db.pool.query("select cleared_sha from main_break")).rows[0].cleared_sha, "x2");
  });

  test("a merge onto a main already red with no standing break records the break at its first parent, charges nothing and files no bug item (PBI 255)", async () => {
    const first = await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "failure")]);
    const second = await redMerge("2", "m2", "m1", [check("test", "failure")], [check("test", "failure")], 50_000);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run();
    await run();
    assert.equal((await state(first)).state, "Accepted");
    assert.equal((await state(second)).state, "Accepted");
    assert.equal(backlog.filed.length, 0);
    const breaks = (await db.pool.query("select merge_sha, item_id, failed_checks, cleared_at from main_break")).rows;
    assert.deepEqual(breaks, [{ merge_sha: "p1", item_id: null, failed_checks: [{ name: "test", url: `https://github.com/${REPO}/runs/test`, tests: [] }], cleared_at: null }]);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await run();
    assert.equal((await state(first)).state, "Done");
    assert.equal((await db.pool.query("select cleared_sha from main_break")).rows[0].cleared_sha, "f1");
  });

  test("a merge found broken after a later merge recorded main red at it uncharged takes that break over and files its bug item (PBI 255)", async () => {
    // A host that can't re-run a check leaves the first merge's failure standing, so the second reads main as red (#1019).
    repoHost.rerunChecksOnSha = undefined;
    const first = await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "pending")]);
    const second = await redMerge("2", "m2", "m1", [check("test", "failure")], [check("test", "failure")], 50_000);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run();
    assert.equal((await state(first)).state, "Accepted");
    assert.equal((await db.pool.query("select item_id from main_break where merge_sha = 'm1'")).rows[0].item_id, null);
    repoHost.runs.set(`${REPO}@p1`, [check("test", "success")]);
    await run();
    assert.equal((await state(first)).state, "Failed");
    assert.equal((await state(second)).state, "Accepted");
    const breaks = (await db.pool.query("select merge_sha, item_id, pr_number, bug_external_id from main_break")).rows;
    assert.equal(breaks.length, 1);
    assert.deepEqual(breaks[0], { merge_sha: "m1", item_id: first, pr_number: 9, bug_external_id: backlog.filed[0] });
    assert.equal(backlog.filed.length, 1);
  });

  test("a merge found broken after the uncharged break recorded at it cleared takes it over and files no bug item (PBI 255)", async () => {
    // A host that can't re-run a check leaves the first merge's failure standing, so the second reads main as red (#1019).
    repoHost.rerunChecksOnSha = undefined;
    const first = await redMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "pending")]);
    await redMerge("2", "m2", "m1", [check("test", "failure")], [check("test", "failure")], 50_000);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run();
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2", "f1"]);
    repoHost.checks.set(`${REPO}@f1`, "success");
    await run();
    assert.equal((await db.pool.query("select cleared_sha from main_break where merge_sha = 'm1'")).rows[0].cleared_sha, "f1");
    repoHost.runs.set(`${REPO}@p1`, [check("test", "success")]);
    await run();
    assert.equal((await state(first)).state, "Failed");
    assert.equal((await db.pool.query("select item_id from main_break where merge_sha = 'm1'")).rows[0].item_id, first);
    assert.equal(backlog.filed.length, 0);
  });

  // PBI 369: an item that failed its Definition of Done on main is re-checked every failed_recheck_hours hours. The
  // scenarios cover the rest.
  const HOUR = 3_600_000;
  async function failedMerge(externalId: string, sha: string, parent: string, mergeRuns: CheckRun[], parentRuns: CheckRun[], failedAgo = 0, event = "dod_failed") {
    const id = await redMerge(externalId, sha, parent, mergeRuns, parentRuns, failedAgo + HOUR);
    await db.pool.query("update item set state = 'Failed' where id = $1", [id]);
    await db.pool.query(
      "insert into event (at, actor, actor_id, item_id, kind, payload) values ($1, 'system', 't', $2, 'transition', $3)",
      [ago(failedAgo), id, JSON.stringify({ from: "Accepted", to: "Failed", event })],
    );
    repoHost.branches.set(`${REPO}@main`, [parent, sha]);
    await db.pool.query("update wip_policy set current_wip = 0");
    return id;
  }
  const rechecks = async (id: string) =>
    (await db.pool.query<{ at: Date }>("select at from event where item_id = $1 and kind = 'recheck' order by at", [id])).rows.map((r) => r.at.toISOString());
  const later = (ms: number) => new Date(NOW.getTime() + ms);

  // #1019: a check that failed only on the merge is re-run once before a break. The scenarios cover the rest.
  const MIN = 60_000;
  const flakyHost = () => {
    const filed: { title: string; body: string }[] = [];
    /** What the next filings throw, one each. */
    const failures: Error[] = [];
    const tracker = {
      issuesWithLabel: async () => [], label: async () => true, createLabel: async () => {}, comment: async () => {}, comments: async () => [],
      fileIssue: async (_repo: string, issue: { title: string; body: string }) => {
        const failure = failures.shift();
        if (failure) throw failure;
        return filed.push(issue), 1000 + filed.length;
      },
    } as unknown as FlakyTracker;
    return { filed, failures, tracker };
  };
  const at = (name: string, status: CheckRun["status"], n: number): CheckRun => ({ name, status, url: `https://github.com/${REPO}/runs/${n}` });
  const breaks = async () => (await db.pool.query("select merge_sha, item_id from main_break")).rows;
  /** A merge 50 minutes old whose checks `rerun` have just been re-run, and are pending; `others` failed on both commits. */
  async function rerunning(rerun: string[], others: string[] = []) {
    const asked: string[][] = [];
    repoHost.rerunChecksOnSha = async (_repo, _sha, checks) => (asked.push(checks), { rerun: checks, refused: [] });
    const red = others.map((n, i) => at(n, "failure", 800 + i));
    const id = await redMerge("1", "m1", "p1", [...red, ...rerun.map((n, i) => at(n, "failure", 901 + i))], [...red, ...rerun.map((n) => at(n, "success", 1))], 50 * MIN);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1"]);
    for (const n of rerun) repoHost.logs.set(`${REPO}@m1:${n}`, `not ok 1 - ${n} parses the config\n`);
    await db.pool.query("update wip_policy set current_wip = 0");
    const flaky = flakyHost();
    const poll = (minutes: number) => run(later(minutes * MIN), false, flaky.tracker);
    const now = (...runs: CheckRun[]) => repoHost.runs.set(`${REPO}@m1`, [...red, ...runs]);
    await poll(0);
    assert.deepEqual(asked, [rerun]);
    now(...rerun.map((n, i) => at(n, "pending", 911 + i)));
    return { id, poll, now, filed: flaky.filed, failures: flaky.failures };
  }

  /** Two merges in a row, both failing `test`, on a parent that passed it. */
  async function twoMerges() {
    const first = await redMerge("1", "m1", "p1", [at("test", "failure", 901)], [at("test", "success", 1)], 10 * MIN);
    const second = await redMerge("2", "m2", "m1", [at("test", "failure", 902)], [at("test", "failure", 901)], 5 * MIN);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1", "m2"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    const asked: string[] = [];
    const failures: Error[] = [];
    repoHost.rerunChecksOnSha = async (_repo, sha, checks) => {
      const failure = failures.shift();
      if (failure) throw failure;
      asked.push(sha);
      return { rerun: checks, refused: [] };
    };
    const undecided = async () => {
      assert.deepEqual(await breaks(), []);
      for (const id of [first, second]) {
        assert.equal((await state(id)).state, "Accepted");
        assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [id])).rows[0].waits_on_branch, null);
      }
    };
    return { first, second, asked, failures, undecided };
  }

  test("a merge onto one whose re-run is due, not shown or running waits, then has its own check re-run once that one passes (#1019)", async () => {
    const m = await twoMerges();
    m.failures.push(Object.assign(new Error("bad gateway"), { name: "HttpError", status: 502 }));
    await run(later(0));
    assert.deepEqual(m.asked, []);
    await m.undecided();
    await run(later(MIN));
    assert.deepEqual(m.asked, ["m1"]);
    await m.undecided();
    repoHost.runs.set(`${REPO}@m1`, [at("test", "pending", 911)]);
    // More than an hour after the second merge, a check still running on its parent would count as passed there.
    await run(later(56 * MIN));
    assert.deepEqual(m.asked, ["m1"]);
    await m.undecided();
    repoHost.runs.set(`${REPO}@m1`, [at("test", "success", 911)]);
    repoHost.checks.set(`${REPO}@m1`, "success");
    await run(later(59 * MIN));
    assert.equal((await state(m.first)).state, "Done");
    assert.deepEqual(m.asked, ["m1", "m2"]);
    repoHost.runs.set(`${REPO}@m2`, [at("test", "failure", 912)]);
    await run(later(60 * MIN));
    assert.equal((await state(m.second)).state, "Failed");
    assert.deepEqual(await breaks(), [{ merge_sha: "m2", item_id: m.second }]);
  });

  test("a merge onto one whose re-run failed again waits on main, and the first merge alone is charged (#1019)", async () => {
    const m = await twoMerges();
    await run(later(0));
    await m.undecided();
    repoHost.runs.set(`${REPO}@m1`, [at("test", "failure", 911)]);
    await run(later(MIN));
    assert.equal((await state(m.first)).state, "Failed");
    assert.equal((await state(m.second)).state, "Accepted");
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [m.second])).rows[0].waits_on_branch, "main");
    assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: m.first }]);
    assert.deepEqual(m.asked, ["m1"]);
  });

  test("a re-run still running past an hour after the merge isn't read as main already red, and its second failure is charged (#1019)", async () => {
    const m = await rerunning(["test"], ["lint"]);
    await m.poll(11);
    assert.equal((await state(m.id)).state, "Accepted");
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [m.id])).rows[0].waits_on_branch, null);
    assert.deepEqual(await breaks(), []);
    m.now(at("test", "failure", 911));
    await m.poll(12);
    assert.equal((await state(m.id)).state, "Failed");
    assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: m.id }]);
    assert.equal(backlog.filed.length, 1);
  });

  test("a re-run that failed again waits for another still running past an hour after the merge, for an hour after the ask (#1019)", async () => {
    const m = await rerunning(["bdd", "test"]);
    m.now(at("bdd", "failure", 911), at("test", "pending", 912));
    await m.poll(59);
    assert.equal((await state(m.id)).state, "Accepted");
    assert.deepEqual(await breaks(), []);
    await m.poll(60);
    assert.equal((await state(m.id)).state, "Failed");
    assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: m.id }]);
  });

  test("a check that passed on its re-run is filed as flaky when the other failed check was already red on the parent (#1019)", async () => {
    const m = await rerunning(["test"], ["lint"]);
    m.now(at("test", "success", 911));
    await m.poll(5);
    await m.poll(6);
    assert.equal((await state(m.id)).state, "Accepted");
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [m.id])).rows[0].waits_on_branch, "main");
    assert.equal(m.filed.length, 1);
    assert.match(m.filed[0].title, /test parses the config/);
    assert.match(m.filed[0].body, /runs\/911/);
  });

  test("a check that passed on its re-run is filed as flaky when the merge is charged as main's fix that left it red (#1019)", async () => {
    const m = await rerunning(["test"], ["lint"]);
    await db.pool.query("insert into main_break (repo_id, branch, merge_sha, bug_item_id, bug_external_id, failed_checks, at) values ($1, 'main', 'p1', $2, '1', '[]', $3)", [repoId, m.id, NOW]);
    m.now(at("test", "success", 911));
    await m.poll(5);
    assert.equal((await state(m.id)).state, "Failed");
    assert.equal(m.filed.length, 1);
  });

  const badGateway = () => Object.assign(new Error("bad gateway"), { name: "HttpError", status: 502 });
  const rateLimit = () => Object.assign(new Error("rate limited"), { name: "RateLimited", hold: {} });
  for (const [what, failure] of [["GitHub failing", badGateway], ["GitHub's rate limit refusing", rateLimit]] as const) {
    test(`${what} the flaky filing holds the charge for the check that failed again, and the next pass does both (#1019)`, async () => {
      const m = await rerunning(["test", "bdd"]);
      m.now(at("test", "success", 911), at("bdd", "failure", 912));
      m.failures.push(failure());
      await m.poll(5);
      assert.deepEqual(m.failures, []);
      assert.equal(m.filed.length, 0);
      assert.equal((await state(m.id)).state, "Accepted");
      assert.deepEqual(await breaks(), []);
      await m.poll(6);
      await m.poll(7);
      assert.equal(m.filed.length, 1);
      assert.match(m.filed[0].title, /test parses the config/);
      assert.equal((await state(m.id)).state, "Failed");
      assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: m.id }]);
      assert.equal(backlog.filed.length, 1);
    });
  }

  test("GitHub failing the flaky filing holds the charge of main's fix that left it red, and the next pass does both (#1019)", async () => {
    const m = await rerunning(["test"], ["lint"]);
    await db.pool.query("insert into main_break (repo_id, branch, merge_sha, bug_item_id, bug_external_id, failed_checks, at) values ($1, 'main', 'p1', $2, '1', '[]', $3)", [repoId, m.id, NOW]);
    m.now(at("test", "success", 911));
    m.failures.push(badGateway());
    await m.poll(5);
    assert.equal((await state(m.id)).state, "Accepted");
    assert.equal(m.filed.length, 0);
    await m.poll(6);
    assert.equal((await state(m.id)).state, "Failed");
    assert.equal(m.filed.length, 1);
  });

  test("a re-run GitHub lists no run of yet isn't read as passed, and its second failure is charged (#1019)", async () => {
    const m = await rerunning(["test"]);
    m.now(at("lint", "success", 2));
    for (const status of ["success", "cancelled"] as const) {
      repoHost.checks.set(`${REPO}@m1`, status);
      await m.poll(1);
      assert.equal((await state(m.id)).state, "Accepted");
      assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [m.id])).rows[0].waits_on_branch, null);
    }
    // Past an hour after the merge, a commit with no check at all would be charged for having no CI.
    m.now();
    repoHost.checks.delete(`${REPO}@m1`);
    await m.poll(11);
    assert.equal((await state(m.id)).state, "Accepted");
    m.now(at("lint", "success", 2), at("test", "failure", 911));
    repoHost.checks.set(`${REPO}@m1`, "failure");
    await m.poll(20);
    assert.equal((await state(m.id)).state, "Failed");
    assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: m.id }]);
    assert.equal(backlog.filed.length, 1);
  });

  test("a re-run GitHub lists no run of yet isn't read as main already red by the other failed check (#1019)", async () => {
    const m = await rerunning(["test"], ["lint"]);
    m.now();
    await m.poll(5);
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [m.id])).rows[0].waits_on_branch, null);
    m.now(at("test", "success", 911));
    await m.poll(6);
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [m.id])).rows[0].waits_on_branch, "main");
    assert.equal(m.filed.length, 1);
  });

  test("a re-run isn't asked for while another check still runs, until two hours after the merge, when a refusal is charged (#1019)", async () => {
    let asked = 0;
    repoHost.rerunChecksOnSha = async (_repo, _sha, checks) => {
      asked++;
      throw new RerunRefused(checks.map((check) => ({ check, reason: "This workflow is already running" })));
    };
    const id = await redMerge("1", "m1", "p1", [at("tests (1)", "failure", 901), at("tests (2)", "pending", 902)], [at("tests (1)", "success", 1), at("tests (2)", "success", 2)], 61 * MIN);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run(later(0));
    await run(later(59 * MIN));
    assert.equal(asked, 0);
    assert.equal((await state(id)).state, "Accepted");
    assert.deepEqual(await breaks(), []);
    await run(later(60 * MIN));
    assert.equal(asked, 1);
    assert.equal((await state(id)).state, "Failed");
    assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: id }]);
  });

  test("a re-run held while another check still runs past the hour is asked for once that check ends (#1019)", async () => {
    const asked: string[][] = [];
    repoHost.rerunChecksOnSha = async (_repo, _sha, checks) => (asked.push(checks), { rerun: checks, refused: [] });
    const id = await redMerge("1", "m1", "p1", [at("tests (1)", "failure", 901), at("tests (2)", "pending", 902)], [at("tests (1)", "success", 1), at("tests (2)", "success", 2)], 61 * MIN);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run(later(0));
    assert.deepEqual(asked, []);
    repoHost.runs.set(`${REPO}@m1`, [at("tests (1)", "failure", 901), at("tests (2)", "success", 902)]);
    await run(later(MIN));
    assert.deepEqual(asked, [["tests (1)"]]);
    assert.equal((await state(id)).state, "Accepted");
    assert.deepEqual(await breaks(), []);
  });

  test("a check someone re-ran by hand before the factory's ask isn't charged while it runs (#1019)", async () => {
    const id = await redMerge("1", "m1", "p1", [at("test", "failure", 901)], [at("test", "success", 1)], 30 * MIN);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    repoHost.rerunChecksOnSha = async () => {
      repoHost.runs.set(`${REPO}@m1`, [at("test", "pending", 905)]);
      repoHost.checks.set(`${REPO}@m1`, "pending");
      throw new Error("no failed check named test on m1");
    };
    await run(later(0));
    await run(later(MIN));
    assert.equal((await state(id)).state, "Accepted");
    assert.deepEqual(await breaks(), []);
    repoHost.runs.set(`${REPO}@m1`, [at("test", "success", 905)]);
    repoHost.checks.set(`${REPO}@m1`, "success");
    await run(later(2 * MIN));
    assert.equal((await state(id)).state, "Done");
  });

  test("a check that failed again is charged, not re-run through one cancelled on the first run (#1019)", async () => {
    const asked: string[][] = [];
    repoHost.rerunChecksOnSha = async (_repo, _sha, checks) => (asked.push(checks), { rerun: checks, refused: [] });
    const id = await redMerge("1", "m1", "p1", [at("tests (3)", "failure", 901), at("ci", "cancelled", 902)], [at("tests (3)", "success", 1), at("ci", "success", 2)], 30 * MIN);
    repoHost.branches.set(`${REPO}@main`, ["p1", "m1"]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await run(later(0));
    repoHost.runs.set(`${REPO}@m1`, [at("tests (3)", "failure", 911), at("ci", "failure", 912)]);
    await run(later(10 * MIN));
    assert.deepEqual(asked, [["tests (3)"]]);
    assert.equal((await state(id)).state, "Failed");
    assert.deepEqual(await breaks(), [{ merge_sha: "m1", item_id: id }]);
  });

  test("a check that failed again on its re-run is never filed as flaky, though a person's later re-run passes (#1019)", async () => {
    const m = await rerunning(["test"]);
    m.now(at("test", "failure", 911));
    await m.poll(5);
    assert.equal((await state(m.id)).state, "Failed");
    // The move's event carries the database's clock, and the re-check counts its hours from it.
    await db.pool.query("update event set at = $2 where item_id = $1 and payload->>'to' = 'Failed'", [m.id, later(5 * MIN)]);
    m.now(at("test", "success", 921));
    repoHost.checks.set(`${REPO}@m1`, "success");
    await m.poll(9 * 60);
    assert.equal((await state(m.id)).state, "Accepted");
    await m.poll(9 * 60 + 1);
    assert.equal((await state(m.id)).state, "Done");
    assert.deepEqual(m.filed, []);
  });

  test("a Failed item is first re-checked 8 hours after it failed, and one on a main already red goes back to Accepted and waits on main (PBI 369)", async () => {
    const id = await failedMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "failure")]);
    const before = (await backlog.comments("1")).length;
    await run(later(8 * HOUR - 60_000));
    assert.deepEqual(await rechecks(id), []);
    assert.equal((await state(id)).state, "Failed");
    await run(later(8 * HOUR));
    assert.deepEqual(await rechecks(id), [later(8 * HOUR).toISOString()]);
    assert.equal((await state(id)).state, "Accepted");
    const moves = (await db.pool.query("select payload from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'rechecked'", [id])).rows;
    assert.deepEqual(moves.map((m) => [m.payload.from, m.payload.to]), [["Failed", "Accepted"]]);
    assert.equal((await db.pool.query("select waits_on_branch from run where item_id = $1", [id])).rows[0].waits_on_branch, "main");
    const comments = (await backlog.comments("1")).slice(before);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /re-check/i);
    assert.match(comments[0], /m1/);
    assert.match(comments[0], /p1/);
    await run(later(16 * HOUR));
    assert.equal((await backlog.comments("1")).length, before + 1);
    assert.equal((await rechecks(id)).length, 1);
  });

  test("a merge that still broke main stays Failed with no comment, and is re-checked again failed_recheck_hours later (PBI 369)", async () => {
    repoHost.files.set(`${REPO}@main:.factory/config.yml`, "failed_recheck_hours: 2\n");
    const id = await failedMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")]);
    const before = (await backlog.comments("1")).length;
    for (const h of [1, 2, 3, 4]) await run(later(h * HOUR));
    assert.deepEqual(await rechecks(id), [later(2 * HOUR).toISOString(), later(4 * HOUR).toISOString()]);
    assert.equal((await state(id)).state, "Failed");
    assert.equal((await backlog.comments("1")).length, before);
    assert.equal(backlog.filed.length, 0);
  });

  test("a merge commit whose CI now passes goes back to Accepted, and is Done on the next pass (PBI 369)", async () => {
    const id = await failedMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")], 8 * HOUR);
    repoHost.runs.set(`${REPO}@m1`, [check("test", "success")]);
    repoHost.checks.set(`${REPO}@m1`, "success");
    await run();
    assert.equal((await state(id)).state, "Accepted");
    assert.match((await backlog.comments("1")).at(-1)!, /now passes/);
    await run(later(60_000));
    assert.equal((await state(id)).state, "Done");
  });

  test("an item that went to Failed for another reason is never re-checked (PBI 369)", async () => {
    const id = await failedMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "failure")], 8 * HOUR, "retries_exhausted");
    await run(later(HOUR));
    assert.deepEqual(await rechecks(id), []);
    assert.equal((await state(id)).state, "Failed");
  });

  test("a config whose failed_recheck_hours is wrong re-checks every 8 hours (PBI 369)", async () => {
    repoHost.files.set(`${REPO}@main:.factory/config.yml`, "failed_recheck_hours: nope\n");
    const id = await failedMerge("1", "m1", "p1", [check("test", "failure")], [check("test", "success")], 8 * HOUR);
    await run();
    assert.equal((await rechecks(id)).length, 1);
  });

  test("re-queueing an Abandoned item with its sign-off still open sends it back to SignOff with a fresh clock", async () => {
    const id = await item("1", "Abandoned", "held = true");
    await openRun(id, "next_stage = 'sign-off'");
    await db.pool.query("insert into question (item_id, kind, body, asked_at, reminders_sent) values ($1, 'sign_off', 'q', $2, 2)", [id, ago(6 * DAY)]);
    await override("requeue", id);
    await run();
    assert.deepEqual(await state(id), { state: "SignOff", held: false });
    const q = (await db.pool.query("select asked_at, reminders_sent from question where item_id = $1", [id])).rows[0];
    assert.deepEqual(q, { asked_at: NOW, reminders_sent: 0 });
    // The board comment quotes the question again, from the transition's payload (PBI 219).
    const ev = (await db.pool.query("select payload from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'reopened_signoff'", [id])).rows[0];
    assert.equal(ev.payload.question, "q");
  });

  test("re-queueing an item that went to Failed through cell_died counts its cell's deaths from 0 again (PBI 549)", async () => {
    const id = await item("1", "Failed");
    const runId = await openRun(id, "next_stage = 'green', cell_deaths = 3, cell_death_stage = 'green'");
    await override("requeue", id);
    await run();
    assert.deepEqual((await db.pool.query("select cell_deaths, cell_death_stage from run where id = $1", [runId])).rows[0], { cell_deaths: 0, cell_death_stage: null });
    await db.pool.query("update item set state = 'InProgress', lease_expires = $2 where id = $1", [id, NOW]);
    await withTx(db.pool, (c) => expireLeases(c, new Date(NOW.getTime() + 1_000)));
    assert.equal((await state(id)).state, "Queued");
  });

  test("re-queueing an item withdrawn from NotReady sends it back to Eligible, not Queued (PBI 168)", async () => {
    const id = await item("1", "Abandoned");
    await db.pool.query(
      `insert into event (actor, actor_id, item_id, kind, payload) values ('system', 'poller', $1, 'transition', '{"from":"NotReady","to":"Abandoned","event":"withdrawn"}')`,
      [id],
    );
    await override("requeue", id);
    await run();
    assert.deepEqual(await state(id), { state: "Eligible", held: false });
  });

  test("re-queueing a Failed item whose PR merged sends it to Accepted on the same run, waiting on main, with no new run (PBI 440)", async () => {
    const id = await item("1", "Failed");
    await openRun(id, `merge_sha = 'abc1234', run_number = 1, branch = 'factory/pbi-1-r1', repo_id = '${repoId}', config_sha = 'x'`);
    await override("requeue", id);
    await run();
    const runs = (await db.pool.query("select run_number, ended_at is not null as ended, branch, waits_on_branch from run where item_id = $1 order by run_number", [id])).rows;
    assert.deepEqual(runs, [{ run_number: 1, ended: false, branch: "factory/pbi-1-r1", waits_on_branch: "main" }]);
    assert.deepEqual(await state(id), { state: "Accepted", held: false });
    const moves = (await db.pool.query("select payload from event where item_id = $1 and kind = 'transition'", [id])).rows;
    assert.deepEqual(moves.map((m) => [m.payload.from, m.payload.to, m.payload.event]), [["Failed", "Accepted", "requeued_merged"]]);
    assert.deepEqual(started, []);
  });

  test("re-queueing a Failed item whose PR a person merged unrecorded records the merge and sends it to Accepted (PBI 440)", async () => {
    const id = await item("1", "Failed");
    await openRun(id, `next_stage = 'address', pr_number = 9, run_number = 1, repo_id = '${repoId}', config_sha = 'x'`);
    repoHost.prs.push({
      number: 9, repo: REPO, branch: "factory/pbi-1-r1", base: "main", title: "t", body: "", headSha: null, open: false, merged: true,
      mergeSha: "m3rg001", mergeable: null, reviewers: [], comments: [], reviews: [],
    });
    await override("requeue", id);
    await run();
    assert.equal((await state(id)).state, "Accepted");
    const r = (await db.pool.query("select merge_sha, waits_on_branch, ended_at from run where item_id = $1", [id])).rows;
    assert.deepEqual(r, [{ merge_sha: "m3rg001", waits_on_branch: "main", ended_at: null }]);
  });

  test("an Abandoned item whose PR merged still gets a new run when re-queued", async () => {
    const id = await item("1", "Abandoned");
    await openRun(id, `merge_sha = 'abc1234', run_number = 1, branch = 'factory/pbi-1-r1', repo_id = '${repoId}', config_sha = 'x'`);
    await db.pool.query("update wip_policy set current_wip = 0");
    await override("requeue", id);
    await run();
    const runs = (await db.pool.query("select run_number, ended_at is not null as ended, next_stage from run where item_id = $1 order by run_number", [id])).rows;
    assert.deepEqual(runs, [{ run_number: 1, ended: true, next_stage: null }, { run_number: 2, ended: false, next_stage: "understand" }]);
    assert.equal((await state(id)).state, "Queued");
  });

  test("a re-queued merged item is Done only once CI passes on a main commit that still has its feature files (PBI 440)", async () => {
    const id = await item("1", "Failed");
    const files = ["features/pbi-1-a.feature", "features/pbi-2-b.feature"];
    await openRun(id, `merge_sha = 'm1', run_number = 1, repo_id = '${repoId}', config_sha = 'x', locked_files = '{${files.join(",")}}'`);
    repoHost.branches.set(`${REPO}@main`, ["m1", "r1", "s1"]);
    // r1 reverted one of the files and is green; s1 brought it back and isn't green yet.
    repoHost.files.set(`${REPO}@r1:${files[1]}`, "b");
    repoHost.checks.set(`${REPO}@r1`, "success");
    for (const f of files) repoHost.files.set(`${REPO}@s1:${f}`, "x");
    await override("requeue", id);
    await run();
    assert.equal((await state(id)).state, "Accepted");
    assert.deepEqual((await db.pool.query("select features_missing from run where item_id = $1", [id])).rows[0].features_missing, [files[0]]);
    await run(later(60_000));
    assert.equal((await state(id)).state, "Accepted");
    repoHost.checks.set(`${REPO}@s1`, "success");
    await run(later(120_000));
    assert.equal((await state(id)).state, "Done");
    assert.equal((await db.pool.query("select features_missing from run where item_id = $1", [id])).rows[0].features_missing, null);
  });

  test("a re-queued merged item held back by missing feature files reads its green commit's files once, not every tick (PBI 440)", async () => {
    const id = await item("1", "Failed");
    const files = ["features/pbi-1-a.feature", "features/pbi-1-b.feature", "features/pbi-1-c.feature"];
    await openRun(id, `merge_sha = 'm1', run_number = 1, repo_id = '${repoId}', config_sha = 'x', locked_files = '{${files.join(",")}}'`);
    repoHost.branches.set(`${REPO}@main`, ["m1", "r1"]);
    repoHost.checks.set(`${REPO}@r1`, "success");
    let reads = 0;
    const readFile = repoHost.readFile.bind(repoHost);
    repoHost.readFile = async (...a) => { if (a[1] === "r1") reads++; return readFile(...a); };
    await override("requeue", id);
    const filesMemo: FilesMemo = new Map();
    for (let i = 0; i < 10; i++) {
      await tick({ pool: db.pool, launcher, now: later(i * 15_000), killFlag: false, repoHost, backlogFor: () => backlog.adapter, secret: "s3cret", controlUrl: "http://control:7400", sopVersion: "default@1", filesMemo });
    }
    assert.equal((await state(id)).state, "Accepted");
    assert.equal(reads, files.length);
  });

  test("re-queueing an Abandoned item whose PR a person closed resumes its run at open-pr", async () => {
    const id = await item("1", "Abandoned");
    await openRun(id, `next_stage = 'address', pr_number = 9, repo_id = '${repoId}', config_sha = 'x'`);
    repoHost.prs.push({
      number: 9, repo: REPO, branch: "factory/pbi-1-r1", base: "main", title: "t", body: "", headSha: null, open: false, merged: false,
      mergeSha: null, mergeable: null, reviewers: [], comments: [], reviews: [],
    });
    await db.pool.query("update wip_policy set current_wip = 0");
    await override("requeue", id);
    await run();
    const r = (await db.pool.query("select next_stage, pr_number, pr_url from run where item_id = $1", [id])).rows[0];
    // The closed PR is forgotten, so the poller doesn't withdraw the item again while open-pr opens a fresh one (PBI 142).
    assert.deepEqual(r, { next_stage: "open-pr", pr_number: null, pr_url: null });
  });

  test("re-queueing an item withdrawn from NeedsInput for a closed PR resumes at open-pr and closes its question (PBI 194)", async () => {
    const id = await item("1", "Abandoned");
    await openRun(id, `next_stage = 'address', pr_number = 9, repo_id = '${repoId}', config_sha = 'x'`);
    await db.pool.query("insert into question (item_id, kind, body, asked_at) values ($1, 'needs_input', 'q', $2)", [id, ago(DAY)]);
    repoHost.prs.push({
      number: 9, repo: REPO, branch: "factory/pbi-1-r1", base: "main", title: "t", body: "", headSha: null, open: false, merged: false,
      mergeSha: null, mergeable: null, reviewers: [], comments: [], reviews: [],
    });
    await db.pool.query("update wip_policy set current_wip = 0");
    await override("requeue", id);
    await run();
    // Back to NeedsInput holding PR 9, the next poll would withdraw it again, and every re-queue would end the same way.
    assert.notEqual((await state(id)).state, "NeedsInput");
    const r = (await db.pool.query("select next_stage, pr_number, pr_url from run where item_id = $1", [id])).rows[0];
    assert.deepEqual(r, { next_stage: "open-pr", pr_number: null, pr_url: null });
    const open = (await db.pool.query("select count(*)::int as n from question where item_id = $1 and answer is null and closed_at is null", [id])).rows[0].n;
    assert.equal(open, 0);
  });

  test("an item that names no repo is held with the reason", async () => {
    await backlog.seed({ externalId: "1", repo: null });
    const id = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '1', 't', 'Queued') returning id", [source])).rows[0].id;
    await run();
    assert.deepEqual(await state(id), { state: "Queued", held: true });
    assert.match((await backlog.comments("1")).join(), /names no repo/);
  });

  test("a pin that fails for a passing reason, such as GitHub being down, leaves the item as it was", async () => {
    const id = await item("1", "Queued");
    repoHost.heads.clear();
    await assert.rejects(run(), /no default branch head/);
    assert.deepEqual(await state(id), { state: "Queued", held: false });
    assert.equal((await db.pool.query("select count(*)::int as n from run where item_id = $1", [id])).rows[0].n, 0);
  });

  test("with three answered sign-offs and nothing else waiting, one of them starts", async () => {
    for (const ext of ["1", "2", "3"]) {
      const id = await item(ext, "SignOff");
      await openRun(id, `next_stage = 'red', repo_id = '${repoId}', config_sha = 'x'`);
      await db.pool.query("insert into question (item_id, kind, body, answer, answered_at) values ($1, 'sign_off', 'q', 'approve', $2)", [id, NOW]);
    }
    await run();
    assert.equal(started.length, 1);
  });

  test("one tick fills every free slot under the WIP limit, and no more (PBI 177)", async () => {
    await db.pool.query("update wip_policy set current_wip = 3");
    const running = await item("0", "InProgress", `lease_expires = '${new Date(NOW.getTime() + 300_000).toISOString()}'`);
    const queued = [await item("1", "Queued", "backlog_rank = 1"), await item("2", "Queued", "backlog_rank = 2"), await item("3", "Queued", "backlog_rank = 3")];
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), queued.slice(0, 2));
    assert.equal((await state(running)).state, "InProgress");
    assert.equal((await state(queued[2])).state, "Queued");
    await run();
    assert.equal(started.length, 2);
  });

  // PBI 712: a Start now item is claimed over the WIP limit and past review_capacity, and counts among the items in flight.
  const live = () => `lease_expires = '${new Date(NOW.getTime() + 300_000).toISOString()}'`;

  test("with every slot taken, a Start now item is claimed over the limit, and the item behind it isn't (PBI 712)", async () => {
    await item("0", "InProgress", live());
    const behind = await item("1", "Queued", "backlog_rank = 1");
    const first = await item("2", "Queued", "backlog_rank = 2");
    await override("start_now", first);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [first]);
    assert.equal((await state(behind)).state, "Queued");
    await run();
    assert.equal(started.length, 1, "claimed once");
  });

  const inProgress = async () =>
    (await db.pool.query("select external_id from item where state = 'InProgress' order by external_id")).rows.map((r) => r.external_id);

  test("an item with its own Start now leaves a PR item its kept slot and goes over the limit (PBI 712, PBI 1080)", async () => {
    const p = await item("7", "Queued");
    await openRun(p, `next_stage = 'address', pr_number = 7, repo_id = '${repoId}', config_sha = 'x'`);
    const s = await item("2", "Queued");
    await override("start_now", s);
    await run();
    assert.deepEqual(await inProgress(), ["2", "7"]);
  });

  test("two PR items, one with its own Start now, both start in one tick (PBI 711, PBI 712, PBI 1080)", async () => {
    await db.pool.query("update wip_policy set current_wip = 2, review_capacity = 2");
    const p = await item("7", "Queued");
    const q = await item("8", "Queued");
    for (const [id, n] of [[p, 7], [q, 8]] as const) await openRun(id, `next_stage = 'address', pr_number = ${n}, repo_id = '${repoId}', config_sha = 'x'`);
    await override("start_now", p);
    await run();
    assert.deepEqual(await inProgress(), ["7", "8"]);
  });

  test("a PR item a Start now item depends on takes its own kept slot, and another PR item keeps its own (PBI 1080)", async () => {
    await db.pool.query("update wip_policy set current_wip = 2, review_capacity = 2");
    const p = await item("7", "Queued");
    const q = await item("8", "Queued");
    for (const [id, n] of [[p, 7], [q, 8]] as const) await openRun(id, `next_stage = 'address', pr_number = ${n}, repo_id = '${repoId}', config_sha = 'x'`);
    const a = await item("1", "Queued", "blocked_by = '{8}'");
    await override("start_now", a);
    await run();
    assert.deepEqual(await inProgress(), ["7", "8"]);
  });

  test("every claimable Start now item gets a cell over the limit in one tick (PBI 712)", async () => {
    await item("0", "InProgress", live());
    const a = await item("1", "Queued", "backlog_rank = 1");
    const b = await item("2", "Queued", "backlog_rank = 2");
    await override("start_now", a);
    await override("start_now", b);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID).sort(), [a, b].sort());
  });

  test("over the cap, an item without Start now waits until fewer items are in flight than current WIP (PBI 712)", async () => {
    await db.pool.query("update wip_policy set current_wip = 2");
    const a = await item("0", "InProgress", live());
    const b = await item("1", "InProgress", live());
    const s = await item("2", "Queued", "backlog_rank = 1");
    const d = await item("3", "Queued", "backlog_rank = 2");
    await override("start_now", s);
    await run();
    await db.pool.query("update item set state = 'Done' where id = $1", [a]);
    await run();
    assert.equal((await state(d)).state, "Queued");
    await db.pool.query("update item set state = 'Done' where id = $1", [b]);
    await run();
    assert.equal((await state(d)).state, "InProgress");
  });

  test("with the open factory PRs at review capacity, a Start now item is claimed and new work without it isn't (PBI 712)", async () => {
    await db.pool.query("update wip_policy set review_capacity = 0");
    const plain = await item("1", "Queued", "backlog_rank = 1");
    const first = await item("2", "Queued", "backlog_rank = 2");
    await override("start_now", first);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [first]);
    assert.equal((await state(plain)).state, "Queued");
  });

  test("a Start now item isn't claimed while usage is paused or main is red, save the break's bug item (PBI 712)", async () => {
    await item("0", "InProgress", live());
    const s = await item("1", "Queued");
    await override("start_now", s);
    await db.pool.query("update wip_policy set usage_paused_until = $1", [new Date(NOW.getTime() + 3_600_000)]);
    await run();
    assert.equal(started.length, 0);
    await db.pool.query("update wip_policy set usage_paused_until = null");
    const bug = await item("2", "Queued");
    await standingBreak(bug);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [bug]);
    assert.equal((await state(s)).state, "Queued");
  });

  test("a free slot goes to a standing break's bug item before a Start now item (PBI 712)", async () => {
    const s = await item("1", "Queued");
    await override("start_now", s);
    const bug = await item("2", "Queued");
    await standingBreak(bug, false);
    await db.pool.query("update wip_policy set current_wip = 2");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [bug, s]);
  });

  test("while a break with a bug item stands, even one that drains nothing, a Start now item gets no slot over the limit (PBI 712)", async () => {
    const s = await item("1", "Queued");
    await override("start_now", s);
    const bug = await item("2", "Queued");
    await standingBreak(bug, false);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [bug]);
    assert.equal((await state(s)).state, "Queued");
    await db.pool.query("update main_break set cleared_at = now()");
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [bug, s]);
  });

  test("a break with no item charged drains nothing, so a Start now item still goes over the limit (PBI 712)", async () => {
    await item("0", "InProgress", live());
    const s = await item("1", "Queued");
    await override("start_now", s);
    await standingBreak(null, false);
    await run();
    assert.deepEqual(started.map((e) => e.ITEM_ID), [s]);
  });

  test("a Start now start that fails ends the tick's starts, so nothing else is claimed that tick (PBI 712)", async () => {
    await db.pool.query("update wip_policy set current_wip = 3");
    const s = await item("1", "Queued", "backlog_rank = 2");
    await item("2", "Queued", "backlog_rank = 1");
    await override("start_now", s);
    let calls = 0;
    launcher.start = async () => {
      calls++;
      throw new Error("docker is down");
    };
    await run();
    assert.equal(calls, 1);
  });

  test("a cell starts with its repo's filled package cache, and without one when the repo has none or the lookup fails (PBI 1076)", async () => {
    await db.pool.query("update wip_policy set current_wip = 3");
    const opts: unknown[] = [];
    launcher.start = async (_env, o) => {
      opts.push(o);
      return `cell-${opts.length}`;
    };
    const asked: string[] = [];
    let answer: () => Promise<string | null> = async () => "factory-cache-acme-app-aaa111";
    const withCache = () => tick({ pool: db.pool, launcher, now: NOW, killFlag: false, repoHost, backlogFor: () => backlog.adapter, secret: "s3cret",
      controlUrl: "http://control:7400", sopVersion: "default@1", cacheVolumeFor: (r) => { asked.push(r); return answer(); } });
    await item("1", "Queued", "backlog_rank = 1");
    await withCache();
    answer = async () => null;
    await item("2", "Queued", "backlog_rank = 2");
    await withCache();
    answer = async () => { throw new Error("store down"); };
    await item("3", "Queued", "backlog_rank = 3");
    await withCache();
    assert.deepEqual(asked, [REPO, REPO, REPO]);
    assert.deepEqual(opts, [{ cacheVolume: "factory-cache-acme-app-aaa111" }, undefined, undefined]);
  });

  test("a start that fails ends the tick's starts, so the item it sent back isn't claimed again the same tick", async () => {
    await db.pool.query("update wip_policy set current_wip = 3");
    await item("1", "Queued");
    let calls = 0;
    launcher.start = async () => {
      calls++;
      throw new Error("docker is down");
    };
    await run();
    assert.equal(calls, 1);
  });

  test("a bug item whose start fails isn't claimed again the same tick, while its break stands with no item charged (PBI 711)", async () => {
    await db.pool.query("update wip_policy set current_wip = 3");
    const bug = await item("1", "Queued");
    await standingBreak(bug, false);
    const tried: string[] = [];
    launcher.start = async (env) => {
      tried.push(env.ITEM_ID);
      throw new Error("docker is down");
    };
    await run();
    assert.deepEqual(tried, [bug]);
  });

  test("a start that fails moves the item out of InProgress, so the generation it handed out is never valid again", async () => {
    const id = await item("1", "Queued");
    launcher.start = async () => {
      throw new Error("docker is down");
    };
    await run();
    const r = (await db.pool.query("select state, lease_generation from item where id = $1", [id])).rows[0];
    assert.deepEqual(r, { state: "Queued", lease_generation: 2 });
  });

  test("the kill switch still stops the other cells when one stop fails", async () => {
    for (const [ext, cell] of [["1", "cell-a"], ["2", "cell-b"]]) {
      const id = await item(ext, "InProgress", `lease_owner = 'x', lease_expires = '${new Date(NOW.getTime() + 60_000).toISOString()}'`);
      await openRun(id, `execution_name = '${cell}'`);
    }
    const stop = launcher.stop;
    launcher.stop = async (name) => {
      if (name === "cell-a") throw new Error("gone");
      await stop(name);
    };
    await run(NOW, true);
    assert.deepEqual(stopped, ["cell-b"]);
  });

  test("an override that keeps failing doesn't stop leases expiring or new cells starting", async () => {
    const stuck = await item("1", "Abandoned");
    await openRun(stuck, `pr_number = 9, repo_id = '${repoId}', config_sha = 'x'`);
    await override("requeue", stuck); // prState throws: the fake holds no PR 9
    const expired = await item("2", "InProgress", `lease_owner = 'x', lease_expires = '${ago(1).toISOString()}'`);
    await openRun(expired);
    // The same tick claims the expired item again, so what tick reports is the evidence, not the item's state.
    assert.deepEqual((await run()).expired, [expired]);
    assert.equal(started.length, 1);
    // The failed requeue stays active, so it applies once GitHub answers.
    repoHost.prs.push({
      number: 9, repo: REPO, branch: "factory/pbi-1-r1", base: "main", title: "t", body: "", headSha: null, open: false, merged: false,
      mergeSha: null, mergeable: null, reviewers: [], comments: [], reviews: [],
    });
    await run();
    assert.deepEqual(await state(stuck), { state: "Queued", held: false });
  });

  test("an expired item whose cell exited gets the exit code and output on its started attempt, and one still running doesn't (PBI 719)", async () => {
    await db.pool.query("update wip_policy set current_wip = 0");
    const attempts: Record<string, string> = {};
    for (const [ext, cell] of [["1", "cell-dead"], ["2", "cell-alive"]]) {
      const id = await item(ext, "InProgress", `lease_owner = 'x', lease_expires = '${ago(1).toISOString()}'`);
      attempts[cell] = await openRun(id, `execution_name = '${cell}'`);
      await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'green', 1, 'started')", [attempts[cell]]);
    }
    const asked: string[] = [];
    launcher.exited = async (name) => {
      asked.push(name);
      return name === "cell-dead" ? { code: 1, output: "boom\n" } : null;
    };
    await run();
    assert.deepEqual(asked.sort(), ["cell-alive", "cell-dead"]);
    const message = async (runId: string) => (await db.pool.query("select message from stage_run where run_id = $1", [runId])).rows[0].message;
    assert.match(await message(attempts["cell-dead"]!), /exited with code 1\..*\nboom$/s);
    assert.equal(await message(attempts["cell-alive"]!), "The cell's lease ran out before it reported this attempt.");
  });

  test("a launcher that can't read a dead cell still lets its lease expire, with the lease message (PBI 719)", async () => {
    await db.pool.query("update wip_policy set current_wip = 0");
    const id = await item("1", "InProgress", `lease_owner = 'x', lease_expires = '${ago(1).toISOString()}'`);
    const runId = await openRun(id, "execution_name = 'cell-a'");
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'green', 1, 'started')", [runId]);
    launcher.exited = async () => {
      throw new Error("Docker is down");
    };
    assert.deepEqual((await run()).expired, [id]);
    assert.equal((await db.pool.query("select message from stage_run where run_id = $1", [runId])).rows[0].message,
      "The cell's lease ran out before it reported this attempt.");
  });

  test("the tick tidies away exited cells, keeping those of InProgress items (PBI 719)", async () => {
    await db.pool.query("update wip_policy set current_wip = 0");
    const live = await item("1", "InProgress", `lease_owner = 'x', lease_expires = '${new Date(NOW.getTime() + 60_000).toISOString()}'`);
    await openRun(live, "execution_name = 'cell-live'");
    const expired = await item("2", "InProgress", `lease_owner = 'x', lease_expires = '${ago(1).toISOString()}'`);
    await openRun(expired, "execution_name = 'cell-expired'");
    const done = await item("3", "Done");
    await openRun(done, "execution_name = 'cell-done'");
    const kept: string[][] = [];
    launcher.tidy = async (keep) => void kept.push([...keep].sort());
    await run();
    assert.deepEqual(kept, [["cell-live"]]);
  });

  test("after a re-queue reopens a question, its reminders come again", async () => {
    const id = await item("1", "SignOff");
    await openRun(id, "next_stage = 'sign-off'");
    await db.pool.query("insert into question (item_id, kind, body, asked_at) values ($1, 'sign_off', 'q', $2)", [id, ago(4 * DAY + 1)]);
    const reminders = async () => (await backlog.comments("1")).filter((b) => b.startsWith("Reminder")).length;
    await run(); // the first round's reminder, posted at 4 days
    assert.equal(await reminders(), 1);
    // An operator abandons it, then re-queues it, which resets the clock.
    await db.pool.query("update item set state = 'Abandoned' where id = $1", [id]);
    await db.pool.query("update wip_policy set current_wip = 0");
    await override("requeue", id);
    await run();
    // 4 days on, the same reminder count is due again. A key without asked_at would match the first round's and be skipped.
    await run(new Date(NOW.getTime() + 4 * DAY + 1));
    assert.equal(await reminders(), 2);
  });

  test("resume records who lifted the pause, and why", async () => {
    await override("pause");
    await setOverride(db.pool, { scope: "factory", targetId: null, kind: "resume", reason: "fixed", createdBy: operator, expiresAt: null });
    const rows = (await db.pool.query("select kind, reason, cleared_by from override order by created_at")).rows;
    assert.deepEqual(rows, [{ kind: "pause", reason: "unit", cleared_by: operator }, { kind: "resume", reason: "fixed", cleared_by: operator }]);
  });

  test("resume lifts a kill override too, so the factory starts work again", async () => {
    await override("kill");
    await setOverride(db.pool, { scope: "factory", targetId: null, kind: "resume", reason: "all clear", createdBy: operator, expiresAt: null });
    const kills = (await db.pool.query("select cleared_by from override where kind = 'kill'")).rows;
    assert.deepEqual(kills, [{ cleared_by: operator }]);
  });

  // PBI 140: Prepare restart. A restart override starts nothing. PBI 300: it never stops a cell either, however long the
  // cell runs, so each cell wraps up in its own time and its attempt stays open until the cell reports it.
  const prepared = async (minutesAgo: number) => {
    await override("restart");
    await db.pool.query("update override set created_at = $1 where kind = 'restart'", [ago(minutesAgo * 60_000)]);
  };
  const running = async (externalId: string, cell: string) => {
    const id = await item(externalId, "InProgress", `lease_owner = '${cell}', lease_expires = '${new Date(NOW.getTime() + 240_000).toISOString()}', lease_generation = 1`);
    const runId = await openRun(id, `next_stage = 'green', execution_name = '${cell}'`);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'green', 1, 'started')", [runId]);
    return { id, runId };
  };

  test("a restart being prepared starts nothing and stops no cell", async () => {
    await item("1", "Queued");
    await running("2", "cell-2");
    await prepared(14);
    await run();
    assert.deepEqual(started, []);
    assert.deepEqual(stopped, []);
  });

  test("hours after a restart was prepared, a running cell isn't stopped and its attempt stays open", async () => {
    const a = await running("2", "cell-2");
    await prepared(180);
    await run();
    assert.deepEqual(stopped, []);
    assert.equal((await state(a.id)).state, "InProgress");
    const attempt = (await db.pool.query("select status, ended_at from stage_run where run_id = $1", [a.runId])).rows[0];
    assert.deepEqual(attempt, { status: "started", ended_at: null });
    assert.deepEqual(started, [], "the factory still starts nothing until it restarts");
  });

  test("FACTORY_RESTART_WAIT_MINUTES stops nothing", async () => {
    const before = process.env.FACTORY_RESTART_WAIT_MINUTES;
    process.env.FACTORY_RESTART_WAIT_MINUTES = "0";
    try {
      await running("2", "cell-2");
      await prepared(5);
      await run();
      assert.deepEqual(stopped, []);
    } finally {
      if (before === undefined) delete process.env.FACTORY_RESTART_WAIT_MINUTES;
      else process.env.FACTORY_RESTART_WAIT_MINUTES = before;
    }
  });

  test("clearRestartOnStart clears only the restart override, and resume clears one too", async () => {
    await override("pause");
    await prepared(20);
    await clearRestartOnStart(db.pool);
    const kinds = (await db.pool.query("select kind from override where cleared_at is null")).rows.map((r) => r.kind);
    assert.deepEqual(kinds, ["pause"]);
    await prepared(1);
    await override("resume");
    const restarts = (await db.pool.query("select cleared_by from override where kind = 'restart' order by created_at")).rows;
    assert.equal(restarts.at(-1).cleared_by, operator);
  });

  test("an override with a blank reason is refused", async () => {
    await assert.rejects(setOverride(db.pool, { scope: "factory", targetId: null, kind: "pause", reason: " ", createdBy: operator, expiresAt: null }), /needs a reason/);
  });
});
