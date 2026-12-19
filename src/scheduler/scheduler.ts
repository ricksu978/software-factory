// The scheduler (plan Task 13). Every TICK_MS it applies operator overrides, sends back expired leases, times out
// and reminds questions nobody answered, polls CI on merged items, re-checks items that failed on main (PBI 369), and
// starts a cell for each free slot under the WIP limit. Everything it decides comes from the database, so a restarted
// process picks up where the old one stopped and never starts a second cell for an item with a live lease (Review Focus 5).
import type pg from "pg";
import type { BacklogAdapter, CheckRun, RepoHost } from "../adapters/types.ts";
import { DEFAULT_FAILED_RECHECK_HOURS, failedRecheckHours } from "../config/repo-config.ts";
import { BASE, runToken } from "../control/cell-api.ts";
import { minutes, SLOW_TICK_MS, watch, watched, type Slow, type Watch } from "../control/slow-work.ts";
import type { ItemEvent } from "../core/states.ts";
import { withTx } from "../store/db.ts";
import { appendEvent, type Actor } from "../store/events.ts";
import { FAILED_ON_MAIN, LAST_RECHECK } from "../store/rechecks.ts";
import { claimNext, expireLeases, mainIsRed, overrideItem, prWork, transitionItem, withdrawnBeforeQueue } from "../store/items.ts";
import { waitingOnCi } from "../store/ci-wait.ts";
import { openLoans, recallLoan, returnedLoans, settleReturned } from "../store/loans.ts";
import { activeOverrides, clearItemOverrides } from "../store/overrides.ts";
import { repoName, runBranch } from "../store/runs.ts";
// The poller compares against the same hash, so a claim and a poll can never disagree about unchanged criteria.
import { criteriaHash } from "../watcher/poller.ts";
import type { Launcher } from "./launcher.ts";
import { checkStalls, STALL_TIMEOUT_MS } from "./stall.ts";
import { lendsSlot, shareSlots } from "./slots.ts";
import { failingTests } from "../core/failing-tests.ts";
import { bugItem, compareWithParent, type FailedCheck } from "./main-break.ts";

export const TICK_MS = 15_000;
const DAY_MS = 86_400_000;
const REMIND_AT_MS = [2 * DAY_MS, 4 * DAY_MS];
const TIMEOUT_MS = 5 * DAY_MS;
const NO_CI_AFTER_MS = 3_600_000;

export type TickDeps = {
  pool: pg.Pool;
  launcher: Launcher;
  now: Date;
  /** FACTORY_KILL=1 at worker start. It stops every cell, as a kill override does. */
  killFlag: boolean;
  repoHost: RepoHost;
  backlogFor: (sourceId: string) => BacklogAdapter;
  /** The secret that signs each cell's RUN_TOKEN, shared with the cell API. */
  secret: string;
  /** The control plane's URL as a cell reaches it, passed to the cell as CONTROL_URL. */
  controlUrl: string;
  /** The version of the loaded SOP file, pinned on a run's first claim. */
  sopVersion: string;
  /** PBI 739: how long an attempt may go without output or a progress report before it's failed. STALL_TIMEOUT_MS by default. */
  stallTimeoutMs?: number;
  /** Where a tick that runs long warns, and the clock that times it (PBI 134). */
  slow?: Slow;
  /** Failed CI reads kept across ticks, so a long red main doesn't re-read every commit each tick. Absent, each pass reads afresh. */
  ciMemo?: CiMemo;
  /** PBI 440: which locked feature files are missing at each green commit, kept across ticks. Absent, each pass reads afresh. */
  filesMemo?: FilesMemo;
  /** PBI 369: each repo's `failed_recheck_hours` kept across ticks. Absent, each pass reads config.yml afresh. */
  recheckHours?: RecheckHoursMemo;
  /**
   * The transaction each claim runs in, its pick, lease and pins (PBI 582). The worker runs it on its lock connection,
   * so a claim holds an item's row lock only while the worker's lock session lives, and can't commit once that session
   * has ended. withTx on the pool by default.
   */
  claimTx?: <T>(fn: (c: pg.PoolClient) => Promise<T>) => Promise<T>;
};
export type TickResult = { started: string[]; stopped: string[]; expired: string[] };

const system: Actor = { actor: "system", actorId: "scheduler" };

/**
 * Runs one item's or one cell's step and logs a failure instead of throwing, so one broken call can't stop the kill
 * switch reaching the other cells, or wedge every later tick before leases expire. The step retries next tick.
 */
async function isolated(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(`scheduler: ${what} failed, retrying next tick:`, e);
  }
}

/** One tick. One that runs for 5 minutes warns, and again every 5 minutes, naming the step it is in (PBI 134). */
export async function tick(d: TickDeps): Promise<TickResult> {
  const w = watch(SLOW_TICK_MS, SLOW_TICK_MS, (ms, step) => `slow: the scheduler tick has run for ${minutes(ms)}, in step "${step}"`, d.slow);
  return watched(w, () => tickSteps(d, w));
}

async function tickSteps(d: TickDeps, w: Watch): Promise<TickResult> {
  const result: TickResult = { started: [], stopped: [], expired: [] };
  w.step("applying overrides");
  const overrides = await activeOverrides(d.pool, d.now);
  const factory = (kind: string) => overrides.some((o) => o.scope === "factory" && o.kind === kind);

  // The kill switch stops every cell with a live lease and starts nothing. Their leases then run out as usual.
  if (d.killFlag || factory("kill")) {
    w.step("stopping every cell");
    for (const { execution_name, run_id, generation } of await liveCells(d)) {
      await isolated(`stopping ${execution_name}`, async () => {
        // PBI 739: the claim is marked stopped first, so the stall check never charges a try for the exit the factory
        // caused, should the kill switch be cleared before the lease runs out. Lease expiry stops its attempt as before.
        await d.pool.query("update run set cell_stopped_generation = $2 where id = $1", [run_id, generation]);
        await d.launcher.stop(execution_name);
        result.stopped.push(execution_name);
      });
    }
    return result;
  }

  await applyItemOverrides(d, overrides, result);
  w.step("expiring leases");
  result.expired = await withTx(d.pool, (c) => expireLeases(c, d.now));
  // PBI 739: after the leases that ran out, so a dead cell's attempt is stopped as before, an attempt whose live cell
  // went silent past the stall timeout, or whose cell exited without a result, is failed and its lease released.
  w.step("checking for stalled attempts");
  await isolated("the stall check", async () => {
    await checkStalls({
      pool: d.pool, now: d.now, stallTimeoutMs: d.stallTimeoutMs ?? STALL_TIMEOUT_MS,
      exited: async (name) => (await d.launcher.exited?.(name)) ?? false,
    });
  });
  w.step("chasing questions");
  await chaseQuestions(d);
  w.step("reminding feature change requests");
  await chaseFeatureChanges(d);
  w.step("polling merged CI");
  await pollMergedCi(d);
  w.step("re-checking Failed items");
  await recheckFailed(d);
  // Prepare restart (PBI 140): cells are told to stop at their next renewal and wrap up in their own time. The scheduler
  // never stops one itself, however long it runs (PBI 300). Nothing starts until the control plane or the worker
  // restarts, or an operator resumes.
  if (factory("pause") || factory("drain") || factory("restart")) return result;
  w.step("starting the next item");
  await startNext(d, result);
  return result;
}

/** Every cell with a live lease, by the execution name the launcher gave it. */
async function liveCells(d: TickDeps) {
  return (await d.pool.query<{ item_id: string; run_id: string; generation: number; execution_name: string }>(
    `select i.id as item_id, r.id as run_id, i.lease_generation as generation, r.execution_name
     from item i join run r on r.item_id = i.id and r.ended_at is null
     where i.state = 'InProgress' and i.lease_expires > $1 and r.execution_name is not null`,
    [d.now],
  )).rows;
}

async function itemRow(c: pg.Pool | pg.PoolClient, itemId: string) {
  const r = await c.query<{
    state: string; source_id: string; external_id: string; run_id: string | null; run_number: number | null; branch: string | null;
    execution_name: string | null; next_stage: string | null; pr_number: number | null; merge_sha: string | null; repo_url: string | null;
  }>(
    `select i.state, i.source_id, i.external_id, r.id as run_id, r.run_number, r.branch, r.execution_name, r.next_stage, r.pr_number,
       r.merge_sha, repo.url as repo_url
     from item i
     left join lateral (select * from run where run.item_id = i.id and run.ended_at is null order by run.run_number desc limit 1) r on true
     left join repo on repo.id = r.repo_id
     where i.id = $1`,
    [itemId],
  );
  return r.rows[0];
}

/**
 * hold and unhold set `item.held`. stop_run stops the cell, fails the item through overrideTo and holds it. requeue
 * clears the hold and sends a Failed or Abandoned item back. Every one but hold is used up once applied, and an item's
 * other overrides end when it reaches Done, Failed, Abandoned or Split. A requeue stays until it runs, so one that
 * throws retries next tick.
 */
async function applyItemOverrides(d: TickDeps, overrides: Awaited<ReturnType<typeof activeOverrides>>, result: TickResult) {
  for (const o of overrides) {
    if (o.scope !== "item" || !o.targetId) continue;
    const itemId = o.targetId;
    await isolated(`${o.kind} on item ${itemId}`, async () => {
      if (o.kind === "hold") {
        await d.pool.query("update item set held = true where id = $1", [itemId]);
      } else if (o.kind === "unhold") {
        await withTx(d.pool, async (c) => {
          await c.query("update item set held = false where id = $1", [itemId]);
          await clearItemOverrides(c, itemId, ["hold", "unhold"]);
        });
      } else if (o.kind === "requeue") {
        await requeue(d, itemId);
      } else if (o.kind === "stop_run") {
        await stopRun(d, itemId, o, result);
      }
    });
  }
  await d.pool.query(
    `update override o set cleared_at = $1 from item i
     where o.cleared_at is null and o.scope = 'item' and o.kind <> 'requeue' and o.target_id = i.id
       and i.state in ('Done', 'Failed', 'Abandoned', 'Split')`,
    [d.now],
  );
}

/**
 * Stops the cell, then fails and holds the item and uses up the override in one transaction. A stop that throws
 * leaves all three for the next tick. The comment naming the kept branch comes last and is best effort.
 */
async function stopRun(d: TickDeps, itemId: string, o: { id: string; reason: string }, result: TickResult) {
  const row = await itemRow(d.pool, itemId);
  if (row?.state !== "InProgress") return void (await clearItemOverrides(d.pool, itemId, ["stop_run"]));
  if (row.execution_name) {
    await d.launcher.stop(row.execution_name);
    result.stopped.push(row.execution_name);
  }
  await withTx(d.pool, async (c) => {
    await overrideItem(c, itemId, "Failed", system, o.reason);
    await c.query("update item set held = true where id = $1", [itemId]);
    await clearItemOverrides(c, itemId, ["stop_run"]);
  });
  const branch = row.run_number !== null ? runBranch({ branch: row.branch, externalId: row.external_id, runNumber: row.run_number }) : null;
  const body = branch
    ? `An operator stopped this run: ${o.reason}. Its work is kept on the branch \`${branch}\`. Re-queue it to carry on.`
    : `An operator stopped this run: ${o.reason}. Re-queue it to carry on.`;
  await isolated(`commenting the stop on item ${itemId}`, () => d.backlogFor(row.source_id).comment(row.external_id, body, `stopped:${o.id}`));
}

/**
 * Sends a Failed or Abandoned item back and clears its hold (Run contract 1 and 7). One withdrawn from Eligible or
 * NotReady goes back to Eligible, through the readiness gate again (PBI 168). An Abandoned item whose question
 * is still open goes back to waiting on it, with the clock and reminders reset. A Failed item whose PR merged, whether
 * the factory recorded the merge or only GitHub knows of it, goes to Accepted on the same run and waits on main, and
 * starts no new run (PBI 440). An Abandoned item's run whose PR merged gives way to a new run on a new branch. A run
 * whose PR a person closed unmerged resumes at open-pr, from the kept branch, even when a question was open, which
 * then closes (PBI 194).
 */
async function requeue(d: TickDeps, itemId: string) {
  const row = await itemRow(d.pool, itemId);
  let prClosed = false;
  let mergeSha = row?.merge_sha ?? null;
  if (row?.pr_number != null && row.repo_url && row.merge_sha === null) {
    const pr = await d.repoHost.prState(repoName(row.repo_url), row.pr_number, []);
    prClosed = !pr.open && !pr.merged;
    if (pr.merged && pr.mergeSha) mergeSha = pr.mergeSha;
  }
  await withTx(d.pool, async (c) => {
    await c.query("update item set held = false where id = $1", [itemId]);
    await clearItemOverrides(c, itemId);
    if (!row || (row.state !== "Failed" && row.state !== "Abandoned")) return;
    // A requeue is a fresh start, so the open run's count of cell deaths starts again from 0 (PBI 549). Without this, an
    // item that went to Failed through cell_died would go straight back to Failed the next time its cell died.
    await c.query("update run set cell_deaths = 0, cell_death_stage = null where item_id = $1 and ended_at is null", [itemId]);
    // PBI 440: the merged work is already on main, so the item is Accepted on its run and waits on main. It's Done once
    // CI passes on a main commit that contains the merge and still holds the run's feature files (settleBranches).
    if (row.state === "Failed" && row.run_id && mergeSha) {
      await c.query("update run set merge_sha = $2, waits_on_branch = $3, features_missing = null where id = $1", [row.run_id, mergeSha, BASE]);
      await transitionItem(c, itemId, "requeued_merged", system);
      return;
    }
    const open = await c.query<{ id: string; kind: string; body: string }>(
      "select id, kind, body from question where item_id = $1 and answer is null and closed_at is null order by asked_at desc limit 1",
      [itemId],
    );
    // A person closed the PR, by hand or by the poller or webhook's withdrawal, so the item resumes at open-pr as it
    // does from InReview. A question it waited on when the PR closed closes too: reopening it would send the item
    // back to NeedsInput holding the closed PR, and the next poll would withdraw it again (PBI 194).
    if (prClosed && open.rowCount) {
      await c.query("update question set closed_at = now() where item_id = $1 and answer is null and closed_at is null", [itemId]);
    } else if (row.state === "Abandoned" && open.rowCount) {
      const event: ItemEvent = open.rows[0].kind === "sign_off" ? "reopened_signoff" : "reopened_question";
      // The worker quotes the question on the board from the transition's payload, so the person sees what they are
      // asked again (PBI 219).
      await transitionItem(c, itemId, event, system, { question: open.rows[0].body });
      await c.query("update question set asked_at = $2, reminders_sent = 0 where id = $1", [open.rows[0].id, d.now]);
      return;
    }
    // An item withdrawn before it was Queued never passed the readiness gate, so it goes back to Eligible to meet it
    // again rather than straight to Queued (PBI 168).
    if (row.state === "Abandoned" && (await withdrawnBeforeQueue(c, itemId))) {
      await transitionItem(c, itemId, "returned", system);
      return;
    }
    await transitionItem(c, itemId, "requeued", system);
    if (row.run_id && row.merge_sha) {
      await c.query("update run set ended_at = $2, outcome = 'requeued' where id = $1", [row.run_id, d.now]);
      await c.query(
        `insert into run (item_id, run_number, next_stage)
         values ($1, (select coalesce(max(run_number), 0) + 1 from run where item_id = $1), 'understand')`,
        [itemId],
      );
    } else if (row.run_id && prClosed) {
      // The closed PR is dropped, so the poller, which reads an InProgress run's PR, doesn't withdraw the item again
      // while open-pr opens a fresh one from the kept branch (PBI 142).
      await c.query("update run set next_stage = 'open-pr', pr_number = null, pr_url = null where id = $1", [row.run_id]);
    }
  });
}

/** Times out questions older than 5 days, and reminds at 2 and 4 days, once each. */
async function chaseQuestions(d: TickDeps) {
  const r = await d.pool.query<{ id: string; item_id: string; asked_at: Date; reminders_sent: number; source_id: string; external_id: string }>(
    `select q.id, q.item_id, q.asked_at, q.reminders_sent, i.source_id, i.external_id from question q join item i on i.id = q.item_id
     where q.answer is null and q.closed_at is null and i.state in ('SignOff', 'NeedsInput')`,
  );
  for (const q of r.rows) {
    await isolated(`chasing question ${q.id}`, async () => {
      const age = d.now.getTime() - q.asked_at.getTime();
      if (age > TIMEOUT_MS) return void (await withTx(d.pool, (c) => transitionItem(c, q.item_id, "timed_out", system)));
      const due = REMIND_AT_MS.filter((at) => age >= at).length;
      if (due <= q.reminders_sent) return;
      const body = `Reminder: this item is still waiting for you. With no answer it's abandoned ${Math.ceil((TIMEOUT_MS - age) / DAY_MS)} days from now.`;
      // asked_at is in the key, because a re-queue resets it and the reminders start again under new keys.
      await d.backlogFor(q.source_id).comment(q.external_id, body, `reminder:${q.id}:${q.asked_at.toISOString()}:${due}`);
      await d.pool.query("update question set reminders_sent = $2 where id = $1", [q.id, due]);
    });
  }
}

/**
 * PBI 366: reminds the owner on the PBI 2 and 4 days after an item moved to FeatureChangeRequest, once each, counted on
 * the run that holds the request. A reminder missed by a stopped worker is sent when it comes back. The item is never
 * abandoned for waiting, so no reminder says it will be.
 */
async function chaseFeatureChanges(d: TickDeps) {
  const r = await d.pool.query<{ item_id: string; run_id: string; reminders: number; moved: Date; source_id: string; external_id: string }>(
    `select i.id as item_id, r.id as run_id, r.feature_change_reminders as reminders, i.source_id, i.external_id,
       (select max(at) from event e where e.item_id = i.id and e.kind = 'transition' and e.payload->>'to' = 'FeatureChangeRequest') as moved
     from item i join lateral (select id, feature_change_reminders from run where run.item_id = i.id order by run_number desc, started_at desc limit 1) r on true
     where i.state = 'FeatureChangeRequest'`,
  );
  for (const row of r.rows) {
    if (!row.moved) continue;
    await isolated(`reminding the feature change request of item ${row.item_id}`, async () => {
      const due = REMIND_AT_MS.filter((at) => d.now.getTime() - row.moved.getTime() >= at).length;
      for (let n = row.reminders + 1; n <= due; n++) {
        await d.backlogFor(row.source_id).comment(row.external_id, featureChangeReminder(n), `feature-change-reminder:${row.run_id}:${row.moved.toISOString()}:${n}`);
        await d.pool.query("update run set feature_change_reminders = $2 where id = $1", [row.run_id, n]);
      }
    });
  }
}

/** The text of the `n`th reminder on an item waiting in FeatureChangeRequest. */
export function featureChangeReminder(n: number): string {
  const days = REMIND_AT_MS[n - 1] / DAY_MS;
  return `Reminder: this item has waited ${days} days on the Product Owner's decision on its feature change request. It waits until the Product Owner approves the change or asks for changes, on the item's Run detail or by replying \`/approve\` or \`/changes <note>\` here.`;
}

/** The newest commits of a branch that a green one is looked for in, so a long red stretch costs a bounded number of reads. */
const GREEN_LOOKBACK = 50;

/**
 * How long a failed CI read of a branch commit is trusted before it's read again. The green search on a red branch
 * walks up to GREEN_LOOKBACK commits, and every one is red, so reading each afresh every 15-second tick would cost
 * thousands of GitHub requests an hour. A failure rarely changes, but a re-run can turn it green, so it's re-read
 * after this long. A commit not yet failed, a new head among them, is read every pass.
 */
export const FAILED_RECHECK_MS = 10 * 60_000;

/** Failed CI reads of branch commits, keyed by repo and sha, with when each was read. One lives for the worker's life. */
export type CiMemo = Map<string, number>;

/**
 * Whether a file is missing at a commit, keyed by repo, sha and path. A commit's files never change, so one answer holds
 * for good, and an item held back by missing feature files reads its green commit once, not every tick. One lives for the
 * worker's life, and is emptied past FILES_MEMO_MAX entries.
 */
export type FilesMemo = Map<string, boolean>;
const FILES_MEMO_MAX = 10_000;

type MergedCiDeps = Pick<TickDeps, "pool" | "repoHost" | "backlogFor" | "now" | "ciMemo" | "filesMemo">;

/**
 * An Accepted item is Done once CI on its merge commit passes, and Failed when it never reports within an hour. A red
 * merge commit is compared with its first parent (PBI 255). When a check failed that the first parent passed, the
 * merge broke main: the item is Failed, the break is recorded and the factory files one bug item for it. When the first
 * parent failed the same checks, main was already red: the item stays Accepted and waits on main, and is Done once CI
 * passes on a later main commit, which also clears every break before it. The exception is the bug item of a standing
 * break: its merge is the fix for main, so main still red after it fails the item. Exported for PBI 255's steps, which run it
 * after each poll.
 */
export async function pollMergedCi(d: MergedCiDeps) {
  // One read of each commit's status per pass, however many items and breaks ask about it.
  const statuses = new Map<string, Promise<string>>();
  const status = (repo: string, sha: string) => {
    const key = `${repo}@${sha}`;
    if (!statuses.has(key)) statuses.set(key, d.repoHost.checksOnSha(repo, sha));
    return statuses.get(key)!;
  };
  await settleMerges(d, status);
  await fileBugItems(d);
  await d.pool.query(
    `update main_break b set bug_item_id = i.id from item i, item charged
     where b.bug_item_id is null and b.bug_external_id = i.external_id and charged.id = b.item_id and i.source_id = charged.source_id`,
  );
  await settleBranches(d, greenOn(d, remembered(d, status)));
}

/** How long a repo's `failed_recheck_hours` is trusted before config.yml is read again, so a tick doesn't read it each time. */
export const RECHECK_CONFIG_MS = 10 * 60_000;

/** Each repo's `failed_recheck_hours`, with when it was read. One lives for the worker's life. */
export type RecheckHoursMemo = Map<string, { hours: number; at: number }>;

type RecheckDeps = MergedCiDeps & { recheckHours?: RecheckHoursMemo };

/** The repo's `failed_recheck_hours` from config.yml on main, 8 when the key is missing, or when the file can't be read or is wrong. */
async function recheckHoursOf(d: RecheckDeps, repo: string): Promise<number> {
  const now = d.now.getTime();
  const memo = d.recheckHours?.get(repo);
  if (memo && now - memo.at < RECHECK_CONFIG_MS) return memo.hours;
  let hours = DEFAULT_FAILED_RECHECK_HOURS;
  try {
    hours = failedRecheckHours(await d.repoHost.readFile(repo, BASE, ".factory/config.yml"));
  } catch (e) {
    console.error(`scheduler: reading failed_recheck_hours for ${repo} failed, so Failed items there are re-checked every ${hours} hours:`, e);
  }
  d.recheckHours?.set(repo, { hours, at: now });
  return hours;
}

/**
 * PBI 369: re-checks each item that went to Failed with `dod_failed`, every `failed_recheck_hours` hours after it failed
 * (8 when the repo's .factory/config.yml has no such key), by running today's post-merge rules on its merge commit, as
 * an Accepted item's gets. Each re-check records an event of kind `recheck` on the item at `d.now`, so Floor and Run
 * detail show when it was last re-checked. When the rules no longer say the merge broke main, the item goes from Failed
 * to Accepted with the event `rechecked` in the same transaction, waits on main as the rules say, and gets one comment
 * saying why. Otherwise nothing else changes and nothing is commented, so a re-check that changes nothing makes no
 * noise. The tick runs it after pollMergedCi.
 */
export async function recheckFailed(d: RecheckDeps): Promise<void> {
  const r = await d.pool.query<MergeRow & { since: Date }>(
    `select i.id as item_id, r.id as run_id, r.repo_id, r.merge_sha, r.pr_number, repo.url as repo_url, i.source_id, i.external_id,
       (select max(e.at) from event e where e.item_id = i.id and e.kind = 'transition' and e.payload->>'to' = 'Accepted') as merged_at,
       coalesce(${LAST_RECHECK}, f.at) as since
     from item i ${FAILED_ON_MAIN}
     join lateral (select * from run where run.item_id = i.id and run.ended_at is null and run.merge_sha is not null order by run.run_number desc limit 1) r on true
     join repo on repo.id = r.repo_id
     where i.state = 'Failed'
     order by since`,
  );
  // One read of each commit's status per pass, however many items ask about it.
  const statuses = new Map<string, Promise<string>>();
  const status: Status = (repo, sha) => {
    const key = `${repo}@${sha}`;
    if (!statuses.has(key)) statuses.set(key, d.repoHost.checksOnSha(repo, sha));
    return statuses.get(key)!;
  };
  for (const row of r.rows) {
    await isolated(`re-checking item ${row.item_id}`, async () => {
      const hours = await recheckHoursOf(d, repoName(row.repo_url));
      if (d.now.getTime() - row.since.getTime() < hours * 3_600_000) return;
      const v = await verdictOn(d, status, row);
      const back = v.kind === "passed" || v.kind === "wait";
      // The re-check's own event id keys its comment, so a retried comment is posted once.
      const recheckId = await withTx(d.pool, async (c) => {
        const id = await appendEvent(c, { ...system, itemId: row.item_id, kind: "recheck", payload: { merge_sha: row.merge_sha, verdict: v.kind, moved: back }, at: d.now });
        if (v.kind === "passed" || v.kind === "wait") {
          await transitionItem(c, row.item_id, "rechecked", system);
          if (v.kind === "wait") await waitOnMain(d, c, row, v);
        }
        return id;
      });
      if (!back) return;
      const why = v.kind === "passed"
        ? `CI now passes on ${BASE} for the merge commit ${row.merge_sha}`
        : v.kind === "wait" && v.why === "already red"
          ? `CI failed on ${BASE} for the merge commit ${row.merge_sha}, but its first parent ${v.parent} failed the same checks, so ${BASE} was already red`
          : `CI on ${BASE} for the merge commit ${row.merge_sha} was cancelled, and no check failed`;
      const next = v.kind === "passed"
        ? "The item is Accepted again, and it's Done once the factory next reads CI on the merge commit."
        : `The item is Accepted again and waits on ${BASE}, and it's Done once CI passes on a later ${BASE} commit.`;
      const body = `Re-check: ${why}. Today's post-merge rules no longer say the merge broke ${BASE}, so the item no longer fails its Definition of Done. ${next}`;
      await isolated(`commenting the re-check on item ${row.item_id}`, () => d.backlogFor(row.source_id).comment(row.external_id, body, `rechecked:${recheckId}`));
    });
  }
}

/**
 * The status of a branch commit for the green search, answered "failure" from the memo while the failure was read
 * less than FAILED_RECHECK_MS ago. Only the green search uses it: an Accepted item's own merge commit is read afresh.
 */
function remembered(d: MergedCiDeps, status: Status): Status {
  const memo = d.ciMemo;
  if (!memo) return status;
  const now = d.now.getTime();
  for (const [key, at] of memo) if (now - at >= FAILED_RECHECK_MS) memo.delete(key);
  return async (repo, sha) => {
    const key = `${repo}@${sha}`;
    if (memo.has(key)) return "failure";
    const state = await status(repo, sha);
    if (state === "failure") memo.set(key, now);
    return state;
  };
}

type Status = (repo: string, sha: string) => Promise<string>;
/** The newest commit of `branch` that contains `sha`, `sha` itself included, on which CI passed, or null when none has. */
type GreenSince = (repo: string, branch: string, sha: string) => Promise<string | null>;

/**
 * GreenSince for one pass. Each branch's first-parent line is read once, from the first sha asked about, and its newest
 * green commit found once, so every waiting item and break on the branch is answered from that one read. Only a sha off
 * every line read so far, older than the first or off the branch, reads the branch again, from that sha.
 */
function greenOn(d: MergedCiDeps, status: Status): GreenSince {
  const lines = new Map<string, Promise<{ line: string[]; green: number }>[]>();
  const read = async (repo: string, branch: string, sha: string) => {
    const line = [sha, ...(await d.repoHost.commitsAfter(repo, branch, sha))];
    for (let i = line.length - 1; i >= Math.max(0, line.length - GREEN_LOOKBACK); i--) if ((await status(repo, line[i])) === "success") return { line, green: i };
    return { line, green: -1 };
  };
  return async (repo, branch, sha) => {
    const key = `${repo}@${branch}`;
    if (!lines.has(key)) lines.set(key, []);
    for (const earlier of lines.get(key)!) {
      // A read that failed answers nothing; the row that asked it already logged the failure.
      const { line, green } = await earlier.catch(() => ({ line: [] as string[], green: -1 }));
      const at = line.indexOf(sha);
      if (at >= 0) return green >= at ? line[green] : null;
    }
    const mine = read(repo, branch, sha);
    lines.get(key)!.push(mine);
    const { line, green } = await mine;
    return green >= 0 ? line[green] : null;
  };
}

type MergeRow = {
  item_id: string; run_id: string; repo_id: string; merge_sha: string; pr_number: number | null; repo_url: string;
  source_id: string; external_id: string; merged_at: Date | null;
};

/**
 * What today's post-merge rules say of a merge commit (PBI 255), read afresh from CI. `passed`: CI passed on it, so the
 * item is Done. `not yet`: CI hasn't said enough, so the next pass asks again. `wait`: the merge broke nothing, since
 * its only unpassed checks were cancelled or its first parent failed the same checks, so the item waits on main.
 * `charge`: the merge failed its Definition of Done, with the checks it failed that its first parent passed, or none
 * when there's nothing to compare. A Failed item's re-check asks the same (PBI 369).
 */
type Verdict =
  | { kind: "passed" }
  | { kind: "not yet" }
  | { kind: "wait"; why: "cancelled" }
  | { kind: "wait"; why: "already red"; parent: string | null; parentRuns: CheckRun[] }
  | { kind: "charge"; body: string; failed: CheckRun[] | null };

async function verdictOn(d: MergedCiDeps, status: Status, row: MergeRow): Promise<Verdict> {
  const repo = repoName(row.repo_url);
  const state = await status(repo, row.merge_sha);
  const late = row.merged_at !== null && d.now.getTime() - row.merged_at.getTime() > NO_CI_AFTER_MS;
  if (state === "success") return { kind: "passed" };
  if (state === "none" && late) return { kind: "charge", body: `No CI ran on ${BASE} for the merge commit ${row.merge_sha} within an hour, so the item failed its Definition of Done.`, failed: null };
  // PBI 423: no check failed and none still runs, and one was cancelled, as when a later merge's push cancelled it.
  if (state === "cancelled") return { kind: "wait", why: "cancelled" };
  if (state !== "failure") return { kind: "not yet" };

  const parent = await d.repoHost.firstParent(repo, row.merge_sha);
  const parentRuns = parent ? await d.repoHost.checkRuns(repo, parent) : [];
  const cmp = compareWithParent(await d.repoHost.checkRuns(repo, row.merge_sha), parentRuns);
  // A failed check still running on the first parent can't be compared yet. After an hour it counts as passed there.
  if (cmp.verdict === "undecided" && !late) return { kind: "not yet" };
  // No check failed on the merge: its only unpassed runs were cancelled, as when a later merge's push cancelled them
  // under `cancel-in-progress`. It broke nothing, so it isn't charged and no break is recorded.
  if (cmp.verdict === "cancelled") return { kind: "wait", why: "cancelled" };
  if (cmp.verdict === "already red") {
    // The bug item of a standing break is the fix for main. Its merge leaving main red fails it, rather than parking
    // the one item that can make main green behind itself. No new break is recorded, so no second bug item is filed.
    const fixes = await d.pool.query(
      "select 1 from main_break where repo_id = $1 and branch = $2 and bug_item_id = $3 and cleared_at is null limit 1",
      [row.repo_id, BASE, row.item_id],
    );
    if (fixes.rowCount) {
      return { kind: "charge", body: `CI failed on ${BASE} for the merge commit ${row.merge_sha}, the fix for ${BASE} being red, and ${BASE} is still red, so the item failed its Definition of Done. The failed run: https://github.com/${repo}/commit/${row.merge_sha}/checks`, failed: null };
    }
    return { kind: "wait", why: "already red", parent, parentRuns };
  }
  return {
    kind: "charge",
    body: `CI failed on ${BASE} for the merge commit ${row.merge_sha}, so the item failed its Definition of Done. The failed run: https://github.com/${repo}/commit/${row.merge_sha}/checks`,
    failed: cmp.verdict === "no checks" ? null : cmp.failed,
  };
}

/**
 * Sets the item's run to wait on main, inside the caller's transaction. When main was already red and no break stands,
 * main went red with no merge of the factory's to charge, by a push or a PR the factory doesn't hold. The break is
 * recorded at the first parent, the oldest red commit the factory knows of, with no item and no bug item, so Floor
 * shows main red until CI passes on it again. The factory files no bug item for a break it didn't make.
 */
async function waitOnMain(d: MergedCiDeps, c: pg.PoolClient, row: MergeRow, v: Extract<Verdict, { kind: "wait" }>) {
  await c.query("update run set waits_on_branch = $2 where id = $1", [row.run_id, BASE]);
  if (v.why !== "already red") return;
  await c.query(
    `insert into main_break (repo_id, branch, merge_sha, failed_checks, at)
     select $1, $2, $3, $4, $5 where not exists (select from main_break where repo_id = $1 and branch = $2 and cleared_at is null)
     on conflict (repo_id, merge_sha) do nothing`,
    [row.repo_id, BASE, v.parent, JSON.stringify(v.parentRuns.filter((r) => r.status === "failure").map((r): FailedCheck => ({ name: r.name, url: r.url, tests: [] }))), d.now],
  );
}

const WAITS = `The item stays Accepted and waits on ${BASE}, and it's Done once CI passes on a later ${BASE} commit.`;

async function settleMerges(d: MergedCiDeps, status: Status) {
  const r = await d.pool.query<MergeRow>(
    `select i.id as item_id, r.id as run_id, r.repo_id, r.merge_sha, r.pr_number, repo.url as repo_url, i.source_id, i.external_id,
       (select max(e.at) from event e where e.item_id = i.id and e.kind = 'transition' and e.payload->>'to' = 'Accepted') as merged_at
     from item i join run r on r.item_id = i.id and r.ended_at is null and r.merge_sha is not null join repo on repo.id = r.repo_id
     where i.state = 'Accepted' and r.waits_on_branch is null
     order by merged_at nulls last`,
  );
  for (const row of r.rows) {
    await isolated(`polling CI for item ${row.item_id}`, async () => {
      const v = await verdictOn(d, status, row);
      if (v.kind === "passed") return void (await withTx(d.pool, (c) => transitionItem(c, row.item_id, "dod_verified", system)));
      if (v.kind === "not yet") return;
      if (v.kind === "wait") {
        await withTx(d.pool, (c) => waitOnMain(d, c, row, v));
        const body = v.why === "cancelled"
          ? `CI on ${BASE} for the merge commit ${row.merge_sha} was cancelled before it finished, as when a later push to ${BASE} cancels it, and no check failed. ${WAITS}`
          : `CI failed on ${BASE} for the merge commit ${row.merge_sha}, but its first parent ${v.parent} failed the same checks, so ${BASE} was already red. ${WAITS}`;
        await isolated(`commenting the wait on item ${row.item_id}`, () => d.backlogFor(row.source_id).comment(row.external_id, body, `ci-wait:${row.merge_sha}`));
        return;
      }
      if (!v.failed) return charge(d, row, v.body);
      const repo = repoName(row.repo_url);
      const checks: FailedCheck[] = [];
      for (const run of v.failed) {
        const log = await d.repoHost.checkLog(repo, row.merge_sha, run.name).catch((e) => {
          console.error(`scheduler: reading the log of ${run.name} on ${row.merge_sha} failed, so its tests go unnamed:`, e);
          return null;
        });
        checks.push({ name: run.name, url: run.url, tests: failingTests(log) });
      }
      await charge(d, row, v.body, checks);
    });
  }
}

/** Fails the item and comments why. With `broke`, the merge broke main: the break is recorded in the same transaction. */
async function charge(d: MergedCiDeps, row: { item_id: string; repo_id: string; merge_sha: string; pr_number: number | null; source_id: string; external_id: string }, body: string, broke: FailedCheck[] | null = null) {
  await withTx(d.pool, async (c) => {
    await transitionItem(c, row.item_id, "dod_failed", system);
    if (broke) {
      // A later merge onto this one may have found main already red and recorded an uncharged break here while this
      // merge was still undecided. This merge broke main, so it takes that row over, and its bug item gets filed.
      await c.query(
        `insert into main_break (repo_id, branch, merge_sha, item_id, pr_number, failed_checks, at) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (repo_id, merge_sha) do update set item_id = excluded.item_id, pr_number = excluded.pr_number, failed_checks = excluded.failed_checks
         where main_break.item_id is null`,
        [row.repo_id, BASE, row.merge_sha, row.item_id, row.pr_number, JSON.stringify(broke), d.now],
      );
    }
  });
  await isolated(`commenting CI on item ${row.item_id}`, () => d.backlogFor(row.source_id).comment(row.external_id, body, `ci:${row.merge_sha}`));
}

/**
 * Files the bug item of each standing break that has none yet. A break that cleared before its bug item was filed, as
 * when filing failed for a few polls or a merge took over a cleared row, gets none: main is already green. The dedupe
 * key keeps a retry after a lost answer from filing a second.
 */
async function fileBugItems(d: MergedCiDeps) {
  const r = await d.pool.query<{ id: string; merge_sha: string; branch: string; pr_number: number | null; pr_url: string | null; failed_checks: FailedCheck[]; repo_url: string; source_id: string; external_id: string }>(
    `select b.id, b.merge_sha, b.branch, b.pr_number, b.failed_checks, repo.url as repo_url, i.source_id, i.external_id,
       (select r.pr_url from run r where r.item_id = b.item_id and r.merge_sha = b.merge_sha order by r.started_at desc limit 1) as pr_url
     from main_break b join repo on repo.id = b.repo_id join item i on i.id = b.item_id
     where b.bug_external_id is null and b.cleared_at is null order by b.at`,
  );
  for (const b of r.rows) {
    await isolated(`filing the bug item for ${b.merge_sha}`, async () => {
      const { title, body } = bugItem({ sha: b.merge_sha, branch: b.branch, prNumber: b.pr_number, prUrl: b.pr_url, itemExternalId: b.external_id, checks: b.failed_checks });
      const externalId = await d.backlogFor(b.source_id).fileItem({ title, body, labels: [], repo: repoName(b.repo_url) }, `main-break:${b.merge_sha}`);
      await d.pool.query("update main_break set bug_external_id = $2 where id = $1", [b.id, externalId]);
    });
  }
}

/**
 * A break stands until CI passes on a commit of its branch that contains the merge commit that broke it, and an item
 * waiting on a branch is Done once CI passes on a commit of it that contains the item's merge commit. Breaks are asked
 * about first, oldest first, then waiting items in the order they merged, so the first sha asked about on a branch is
 * usually its oldest and its one read of the branch answers every row.
 */
async function settleBranches(d: MergedCiDeps, greenSince: GreenSince) {
  const breaks = await d.pool.query<{ id: string; merge_sha: string; branch: string; repo_url: string }>(
    "select b.id, b.merge_sha, b.branch, repo.url as repo_url from main_break b join repo on repo.id = b.repo_id where b.cleared_at is null order by b.at",
  );
  for (const b of breaks.rows) {
    await isolated(`checking whether ${b.merge_sha}'s break cleared`, async () => {
      const green = await greenSince(repoName(b.repo_url), b.branch, b.merge_sha);
      if (green) await d.pool.query("update main_break set cleared_at = $2, cleared_sha = $3 where id = $1", [b.id, d.now, green]);
    });
  }
  const waiting = await d.pool.query<{ item_id: string; run_id: string; merge_sha: string; branch: string; repo_url: string; files: string[] | null; requeued: boolean }>(
    `select i.id as item_id, r.id as run_id, r.merge_sha, r.waits_on_branch as branch, repo.url as repo_url, r.locked_files as files,
       (select e.payload->>'event' from event e where e.item_id = i.id and e.kind = 'transition' and e.payload->>'to' = 'Accepted'
        order by e.at desc, e.id desc limit 1) = 'requeued_merged' as requeued
     from item i join run r on r.item_id = i.id and r.ended_at is null and r.merge_sha is not null join repo on repo.id = r.repo_id
     where i.state = 'Accepted' and r.waits_on_branch is not null
     order by (select max(e.at) from event e where e.item_id = i.id and e.kind = 'transition' and e.payload->>'to' = 'Accepted') nulls last`,
  );
  for (const row of waiting.rows) {
    await isolated(`checking the branch item ${row.item_id} waits on`, async () => {
      const repo = repoName(row.repo_url);
      const green = await greenSince(repo, row.branch, row.merge_sha);
      if (!green) return;
      // PBI 440: an item a person re-queued after its PR merged is Done only while the feature files its run added or
      // changed are still on the branch at the green commit. A later item may have edited them, which is fine.
      const missing = row.requeued ? await missingFiles(d, repo, green, row.files ?? []) : [];
      if (missing.length) {
        await d.pool.query("update run set features_missing = $2 where id = $1", [row.run_id, missing]);
        return;
      }
      await withTx(d.pool, async (c) => {
        await c.query("update run set features_missing = null where id = $1", [row.run_id]);
        await transitionItem(c, row.item_id, "dod_verified", system);
      });
    });
  }
}

/** The files of `paths` that aren't in `repo` at `sha`. */
async function missingFiles(d: MergedCiDeps, repo: string, sha: string, paths: string[]): Promise<string[]> {
  const memo = d.filesMemo;
  if (memo && memo.size > FILES_MEMO_MAX) memo.clear();
  const missing: string[] = [];
  for (const path of paths) {
    const key = `${repo}@${sha}:${path}`;
    let gone = memo?.get(key);
    if (gone === undefined) {
      gone = (await d.repoHost.readFile(repo, sha, path)) === null;
      memo?.set(key, gone);
    }
    if (gone) missing.push(path);
  }
  return missing;
}

/**
 * While main is red, claims only the bug item of a standing break, over the WIP limit (PBI 562). Otherwise starts a cell for each free slot under the WIP limit, so a live raise of current WIP fills the new slots in one tick
 * (PBI 177). With the running count at or over the limit, a lowered one, it starts nothing and stops nothing (spec §7,
 * Damping). Nothing starts while usage is paused or any run waits for its usage reset, as spec §7 requires.
 * PBI 711: each item with an open factory PR keeps one slot until its PR closes, in claim order, and is claimed into it
 * once it can be. One blocked by an item it depends on lends that item its slot. The slots left take other work only
 * while the open factory PRs are below review_capacity. Each item is tried at most once a tick, so one a pin failure or
 * a failed start sent back to Queued is never claimed twice in one tick, and either ends the starts of other work.
 * A Start now item is the exception to the limit and to review_capacity: it's claimed on the tick, in a cell over the
 * limit if every slot is taken, and counts as running (PBI 712).
 * PBI 735: the slot kept for a PR item waiting on CI is lent to the next item in claim order, at or over review_capacity
 * too, though there never to an item whose run resumes at open-pr. Once CI on the lender's PR finishes and no slot is
 * free, the tick recalls the loan. PBI 897: so is the slot kept for an InReview PR item waiting on a reviewer, recalled
 * once the review sends it back. #921: and the slot kept for one waiting on CI at address or green, or on a person in
 * NeedsInput or FeatureChangeRequest, recalled once it can be claimed again. A borrower that handed back a recalled loan returns its slot to the lender.
 */
async function startNext(d: TickDeps, result: TickResult) {
  const policy = (await d.pool.query<{ current_wip: number; review_capacity: number; usage_paused_until: Date | null }>(
    "select current_wip, review_capacity, usage_paused_until from wip_policy limit 1",
  )).rows[0];
  if (policy.usage_paused_until && policy.usage_paused_until > d.now) return;
  const counts = (await d.pool.query<{ running: number; running_start_now: number; resuming: boolean; start_now: boolean; broken: boolean }>(
    `select
       exists (select from main_break where cleared_at is null and bug_item_id is not null) as broken,
       (select count(*)::int from item where state = 'InProgress') as running,
       (select count(*)::int from item i where i.state = 'InProgress' and exists (select from override o where o.scope = 'item'
         and o.kind = 'start_now' and o.target_id = i.id and o.cleared_at is null and (o.expires_at is null or o.expires_at > now())))
         as running_start_now,
       exists (select from override o join item i on i.id = o.target_id where o.scope = 'item' and o.kind = 'start_now'
         and o.cleared_at is null and (o.expires_at is null or o.expires_at > now()) and i.state in ('Queued', 'SignOff', 'NeedsInput')) as start_now,
       exists (select from run where ended_at is null and resume_at > $1) as resuming`,
    [d.now],
  )).rows[0];
  if (counts.resuming) return;

  // PBI 562: while a break on main stands, its bug item is claimed even with the running count at current WIP, and past
  // review capacity, and no other item is claimed. Once the bug item is running, nothing is claimable, so it's
  // claimed once. A break whose bug item isn't filed yet claims nothing. The slot over the limit is the bug item's alone:
  // its cell counts as running, so once main passes, items are claimed only under the limit again.
  // PBI 515 holds here too: a bug item whose stage waits on CI is passed over like any other.
  if (await mainIsRed(d.pool)) {
    const skip = await waitingOnCi(d.pool, d.repoHost, d.now, d.repoHost);
    while ((await startOne(d, { bugOnly: true, skip }, result)) === "started");
    return;
  }
  // PBI 735: once the tick's claims are done, a loan whose lender can be claimed with no slot free is recalled.
  const ci: { skip?: Set<string> } = {};
  await claimFree(d, result, policy, counts, ci);
  await recallLoans(d, policy.current_wip, ci.skip);
}

/** The claims into the free slots under the WIP limit, and Start now's over it. `ci.skip` gets the tick's CI read. */
async function claimFree(
  d: TickDeps, result: TickResult, policy: { current_wip: number; review_capacity: number },
  counts: { running: number; running_start_now: number; start_now: boolean; broken: boolean }, ci: { skip?: Set<string> },
) {
  let free = policy.current_wip - counts.running;
  // PBI 897: a slot a borrower handed back on a recalled review loan is its lender's, even when a Start now cell fills
  // the count. One handed back on a CI loan goes to its lender only when a slot is free, as under PBI 735.
  const returned = await returnedLoans(d.pool);
  // PBI 712: a Start now item is claimed even with every slot taken, so only a factory with no free slot, no slot handed
  // back and no Start now item to claim stops here. It asks the repo host nothing.
  if (free <= 0 && returned.length === 0 && (!counts.start_now || counts.broken)) return;
  // PBI 515: a Queued item whose stage ended its claim while CI on its commit still ran is passed over until that CI
  // finishes or the repo's `ci_pending_minutes` is up. Read once per tick. PBI 735: a PR item's kept slot is lent meanwhile.
  const skip = await waitingOnCi(d.pool, d.repoHost, d.now, d.repoHost);
  ci.skip = skip;
  // PBI 255: the bug item of a break that still stands comes first, ahead of the slots kept for PR work and ahead of
  // Start now too. With no such bug item, no claim is tried for one. A bug item this tick tried is never tried again in
  // it, even one a failed start sent back to Queued.
  const bugs = (await d.pool.query<{ id: string }>(
    "select bug_item_id as id from main_break where cleared_at is null and bug_item_id is not null")).rows.map((r) => r.id);
  if (bugs.length > 0) while (free > 0 && (await startOne(d, { bugOnly: true, skip }, result)) === "started") free--;
  const tried = new Set([...skip, ...bugs]);
  // PBI 897: each lender whose borrower handed back its recalled loan is claimed into the slot handed back, ahead of the
  // kept slots and the rest. For a loan lent while the lender waited on a reviewer, a Start now cell over the limit may
  // still fill the count (PBI 712), so the claim doesn't wait for a free slot then: it's claimed while the count, less
  // the running Start now cells, is under the limit. The Start now cell is never the one to hand back. A slot a standing
  // break's bug item took is gone, though, and while a break stands nothing goes over the limit (PBI 712), so then the
  // lender waits for a free slot as under PBI 735. A loan lent while CI ran works as under PBI 735: its lender is
  // claimed only into a free slot.
  // Each returned loan is settled on this tick, claimed or not, so its slot goes back once only. A lender that can't be
  // claimed now takes a free slot later.
  if (returned.length > 0) await settleReturned(d.pool, returned.map((r) => r.borrower));
  for (const { lender, duringReview } of returned) {
    if (tried.has(lender)) continue;
    if (free <= 0 && (!duringReview || counts.broken || free + counts.running_start_now <= 0)) continue;
    const outcome = await startOne(d, { only: [lender], skip: tried }, result);
    tried.add(lender);
    if (outcome === "halt") return;
    if (outcome === "started") free--;
  }
  const work = free > 0 ? await lendingWork(d.pool, skip) : [];
  const share = shareSlots(free, work, policy.review_capacity);
  // A kept slot whose item can't be claimed now, one held by a running dependency say, stays empty. Each item is tried once.
  for (const id of share.kept) await startOne(d, { only: [id], skip: tried }, result);
  const others = new Set([...tried, ...work.map((w) => w.id)]);
  for (let free = share.others; free > 0; free--) {
    const outcome = await startOne(d, { skip: others }, result);
    if (outcome === "halt") return;
    if (outcome === "none") break;
  }
  // PBI 735: the slot kept for a PR item waiting on CI, or on a reviewer (PBI 897), takes the next item in claim order, on loan, after the free
  // slots, so a claim a free slot could take holds no loan. At or over review capacity, no item whose run resumes at
  // open-pr takes one, so no PR opens from a lent slot. No Start now item takes one either: its cell is never told to
  // hand back (PBI 712), so the Start now claims below take it over the limit, with no loan to recall.
  const capped = work.filter((w) => w.pr).length >= policy.review_capacity;
  const review = new Set(work.filter((w) => w.review).map((w) => w.id));
  for (const lender of share.lent) {
    const outcome = await startOne(d, { skip: others, lentBy: lender, lentDuringReview: review.has(lender), noOpenPr: capped, noStartNow: true }, result);
    if (outcome === "halt") return;
    if (outcome === "none") break;
  }
  // PBI 712: every Start now item still claimable is claimed now, in a cell over the WIP limit when every slot is
  // taken, past review_capacity too. No running cell stops for it. Its cell counts as running, so once the factory is
  // over the cap, an item without Start now is claimed only when fewer items are in flight than current WIP. A draining
  // break on main returned above. A standing break with a bug item filed, even one that drains nothing, keeps main red,
  // so Start now gets no slot over the limit until it's cleared; a break with no bug item holds back no claim.
  // A kept slot's item was tried already, so it isn't tried twice in the tick.
  if (!counts.start_now || counts.broken) return;
  const once = new Set([...tried, ...share.kept]);
  while ((await startOne(d, { startNowOnly: true, skip: once }, result)) === "started");
}

/**
 * PBI 735: the PR work, each item marked `lending` when it's a PR item waiting on CI at pr-review: Queued at pr-review
 * while CI on its PR's head still runs (`skip`). #921: at address or green too.
 * PBI 897: a PR item InReview, its PR waiting on a reviewer, is marked `lending` too, since it can't be claimed until
 * the review sends it back. #921: and so is one waiting on a person, in NeedsInput with its question unanswered, or in
 * FeatureChangeRequest until the Product Owner decides. `lendsSlot` holds the rule.
 * PBI 899: each PR item waiting on CI, at any stage, is marked `waiting`, so it ranks behind the ones with work to do now.
 * A lender still waiting whose slot a borrower holds now takes no part in the sharing: its slot is already filled.
 * Once it can be claimed (CI finished, the review sent it back, the question was answered or the Product Owner decided) it keeps its slot again, so a free slot claims it,
 * or its loan is recalled.
 */
async function lendingWork(pool: pg.Pool, skip: Set<string>) {
  const work = await prWork(pool);
  const prs = work.filter((w) => w.pr).map((w) => w.id);
  const ready = new Set(work.filter((w) => w.ready).map((w) => w.id));
  const rows = prs.length === 0 ? [] : (await pool.query<{ id: string; state: string; next_stage: string | null }>(
    `select i.id, i.state, (select r.next_stage from run r where r.item_id = i.id and r.ended_at is null
       order by r.started_at desc limit 1) as next_stage
     from item i where i.id = any($1::uuid[])`,
    [prs])).rows.filter((r) => lendsSlot({ state: r.state, nextStage: r.next_stage, ciRunning: skip.has(r.id), answered: ready.has(r.id) }));
  const review = new Set(rows.filter((r) => r.state === "InReview").map((r) => r.id));
  const lenders = new Set(rows.map((r) => r.id));
  // A lender still waiting whose slot is out on loan already has it filled by its borrower, so it neither keeps a slot
  // nor lends one again this tick: its kept slot is lent once, and no other item's kept slot goes to a second loan.
  // Once it can be claimed it keeps a slot as before, so a free slot claims it this tick.
  const lent = work.length === 0 ? new Set<string>() : new Set((await pool.query<{ lender: string }>(
    `select distinct lent_by as lender from item
     where state = 'InProgress' and lent_by = any($1::uuid[]) and lent_generation = lease_generation`,
    [work.map((w) => w.id)])).rows.map((r) => r.lender));
  return work.map((w) => lent.has(w.id) && lenders.has(w.id)
    ? { ...w, keeps: false, lending: false, review: false, waiting: w.pr && skip.has(w.id) }
    : { ...w, lending: lenders.has(w.id), review: review.has(w.id), waiting: w.pr && skip.has(w.id) });
}

/**
 * PBI 735: recalls each loan whose lender, a PR item, can be claimed now that CI on its PR has finished, its review
 * sent it back (PBI 897), or its question was answered or its feature change request decided (#921), while no slot is free for it. The borrower's cell is then told on its lease renewal to hand back its claim at its next stage
 * boundary, and the lender is claimed into the slot on the tick after. With a free slot, this tick claimed the lender
 * already. `skip` is the tick's CI read, made here only when a loan is open.
 */
async function recallLoans(d: TickDeps, wip: number, skip: Set<string> | undefined) {
  const loans = await openLoans(d.pool);
  if (loans.length === 0) return;
  const running = (await d.pool.query<{ n: number }>("select count(*)::int as n from item where state = 'InProgress'")).rows[0].n;
  if (running < wip) return;
  const waiting = skip ?? (await waitingOnCi(d.pool, d.repoHost, d.now, d.repoHost));
  const claimable = new Set((await prWork(d.pool)).filter((w) => w.pr && w.keeps && w.ready && !waiting.has(w.id)).map((w) => w.id));
  for (const { borrower, lender } of loans) if (claimable.has(lender)) await recallLoan(d.pool, borrower);
}

/** Main-red bug-only claims (PBI 562), the items passed over while CI on their stage's commit still runs (PBI 515),
 * the one PR item a kept slot may take (PBI 711), Start now claims over the limit (PBI 712), and a claim into a lent
 * slot (PBI 735). */
type ClaimOpts = { bugOnly?: boolean; startNowOnly?: boolean; skip: Set<string>; only?: string[]; lentBy?: string; lentDuringReview?: boolean; noOpenPr?: boolean; noStartNow?: boolean };

/**
 * Claims and starts one cell. "none" when nothing is claimable, and "halt" when a pin or a start failed, so nothing
 * more should start this tick.
 */
async function startOne(d: TickDeps, opts: ClaimOpts, result: TickResult): Promise<"started" | "none" | "halt"> {
  let started: string | null | false;
  try {
    started = await claimAndStart(d, opts);
  } catch (e) {
    if (!(e instanceof PinError)) throw e;
    // The claim rolled back. Held, the item can't come first in line again, so it never blocks the items behind it.
    await d.pool.query("update item set held = true where id = $1", [e.itemId]);
    // A held item reaches this once per hold, and the time keeps a second hold after a re-queue from reusing the key.
    const body = `The factory can't start this item: ${e.message}. Fix it, then re-queue the item.`;
    await isolated(`commenting the hold on item ${e.itemId}`, () => d.backlogFor(e.sourceId).comment(e.externalId, body, `pin:${d.now.toISOString()}`));
    return "halt";
  }
  if (started === null) return "none";
  if (started === false) return "halt";
  result.started.push(started);
  return "started";
}

/** Thrown when a run can't be pinned for a reason that a retry won't fix. */
class PinError extends Error {
  itemId: string;
  sourceId: string;
  externalId: string;
  constructor(message: string, itemId: string, sourceId: string, externalId: string) {
    super(message);
    this.itemId = itemId;
    this.sourceId = sourceId;
    this.externalId = externalId;
  }
}

/**
 * Claims and pins in one transaction, and starts the cell only after that commits. Starting inside the transaction
 * would let a rollback reuse the generation, and so the RUN_TOKEN, of a cell that had already started. A start that
 * fails moves the item out of InProgress, which raises the generation past anything the launcher might have begun.
 * Null when nothing is claimable, and false when the start failed.
 */
async function claimAndStart(d: TickDeps, opts: ClaimOpts): Promise<string | null | false> {
  const claimed = await claimAndPin(d, opts);
  if (!claimed) return null;
  const { claim, env } = claimed;
  let name: string;
  try {
    name = await d.launcher.start(env);
  } catch (e) {
    console.error(`scheduler: starting a cell for item ${claim.itemId} failed:`, e);
    await withTx(d.pool, async (c) => {
      const still = await c.query("select 1 from item where id = $1 and state = 'InProgress' and lease_generation = $2", [claim.itemId, claim.generation]);
      if (still.rowCount) await transitionItem(c, claim.itemId, "lease_expired", system);
    });
    return false;
  }
  await d.pool.query("update run set execution_name = $2 where id = $1", [claim.runId, name]);
  return name;
}

async function claimAndPin(d: TickDeps, opts: ClaimOpts) {
  const tx = d.claimTx ?? (<T>(fn: (c: pg.PoolClient) => Promise<T>) => withTx(d.pool, fn));
  return tx(async (c) => {
    const claim = await claimNext(c, "scheduler", d.now, opts);
    if (!claim) return null;
    const run = (await c.query<{ next_stage: string; config_sha: string | null; source_id: string; external_id: string }>(
      "select r.next_stage, r.config_sha, i.source_id, i.external_id from run r join item i on i.id = r.item_id where r.id = $1",
      [claim.runId],
    )).rows[0];
    // A run's first claim pins the repo, its config commit and the SOP, and records the criteria it started from.
    // Any failure rolls the claim back, so the item stays where it was.
    if (run.config_sha === null) {
      const item = await d.backlogFor(run.source_id).getItem(run.external_id);
      const fail = (why: string) => new PinError(why, claim.itemId, run.source_id, run.external_id);
      if (!item?.repo) throw fail("the item names no repo");
      const repo = await c.query<{ id: string }>("select id from repo where url = $1", [`https://github.com/${item.repo}`]);
      if (!repo.rowCount) throw fail(`the repo ${item.repo} isn't configured`);
      const sha = await d.repoHost.defaultBranchSha(item.repo);
      await c.query("update run set repo_id = $2, config_sha = $3, sop_version = $4 where id = $1", [claim.runId, repo.rows[0].id, sha, d.sopVersion]);
      await c.query("update item set criteria_hash = $2 where id = $1", [claim.itemId, criteriaHash(item.acceptanceCriteria)]);
    }
    // Run contract 5: these six and nothing else. The launcher adds only the model and egress variables.
    const env = {
      RUN_ID: claim.runId, ITEM_ID: claim.itemId, GENERATION: String(claim.generation),
      RUN_TOKEN: runToken(d.secret, claim.runId, claim.generation), CONTROL_URL: d.controlUrl, RESUME_FROM: run.next_stage,
    };
    return { claim, env };
  });
}
