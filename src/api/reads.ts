// The API's reads of the factory's state (2026-11-07 design §05), from Postgres alone: the Floor, the parts of Run
// detail src/api/items.ts builds on, the Phase 0 exit report and the activity log. They answer in the shapes of
// src/api/shapes.ts.
import type { LiveEvidenceOverdue } from "../scheduler/live-evidence.ts";
import type pg from "pg";
import type { RepoHost } from "../adapters/types.ts";
import { classify, REGRESSION_TAG } from "../bdd/messages.ts";
import { itemDurations, type Move, type QuestionSpan, type StageSpan } from "../core/durations.ts";
import type { ItemState } from "../core/states.ts";
import { FEATURE_CHANGE } from "../control/decisions.ts";
import { unlockable } from "../control/unlock.ts";
import { ruleChangesHash } from "../gate/rule-changes.ts";
import { PRODUCTION_LINE_ROWS, twoLists, type FailedRow, type ProductionLineRow, type WaitingOnYouRow } from "../http/floor-lists.ts";
import { readCellImage } from "../store/cell-image.ts";
import { waitingOnCi } from "../store/ci-wait.ts";
import { actorJoin } from "../store/events.ts";
import { issueRepos } from "../store/issues.ts";
import { CELL_EXIT_DETAIL, claimKeys, ENDED_BY_BOARD_ORDER, factoryQueue, ITEM_TAKEN_OFF_BOARD, ITEM_WITHDRAWN, LEASE_RAN_OUT, mainIsRed, nextUp, openDependencies, prWork } from "../store/items.ts";
import { activeOverrides } from "../store/overrides.ts";
import { failedItems, failedOnMain } from "../store/rechecks.ts";
import { latestApproval, ruleChangesChecked, waitsForApproval } from "../store/rule-changes.ts";
import { repoName } from "../store/runs.ts";
import { splitChildren } from "../store/splits.ts";
import type { MergeWithheld } from "../watcher/merge.ts";
import type { ActivityRow, CiFailure, MainBreakRow, Phase0Row, Restart, RunDetail, Scenario } from "./shapes.ts";

/**
 * True for a SignOff or NeedsInput item whose question was answered, with no newer open question: it waits for a cell,
 * not on a person (Run contract 3, PBI 329). An item still off the board isn't, since no cell claims it (PBI 583).
 */
export async function answered(pool: pg.Pool, id: string, state: string): Promise<boolean> {
  return (await answerDecision(pool, id, state)) !== null;
}

/**
 * The decision on the last answered question of an answered item, as `answered` reads it: approve, changes or answer.
 * Null for an item that isn't answered. Floor and the item page word the label by it, so scenarios sent back for
 * changes don't read as approved.
 */
export async function answerDecision(pool: pg.Pool, id: string, state: string): Promise<string | null> {
  if (state !== "SignOff" && state !== "NeedsInput") return null;
  const r = (await pool.query<{ decision: string | null }>(
    `select (select q.decision from question q where q.item_id = i.id and q.answer is not null
               order by q.answered_at desc nulls last, q.asked_at desc limit 1) as decision
     from item i where i.id = $1 and i.off_board_from is null
       and exists (select from question q where q.item_id = i.id and q.answer is not null)
       and not exists (select from question q where q.item_id = i.id and q.answer is null and q.closed_at is null)`, [id],
  )).rows[0];
  return r ? (r.decision ?? "answer") : null;
}

/**
 * Which of PBI 265's selection overrides an item takes. Start now fits an item that can still be picked up: Eligible,
 * NotReady, Queued, or waiting on a question that's been answered. Move up and Move down fit an item in the factory
 * queue: Queued, or answered.
 */
export async function selectable(pool: pg.Pool, id: string, state: string): Promise<{ startable: boolean; movable: boolean }> {
  const movable = state === "Queued" || (await answered(pool, id, state));
  return { startable: movable || state === "Eligible" || state === "NotReady", movable };
}

// The paths the cell API hands out: transcripts/<run>/<stage>-<attempt>.jsonl and reports/<run>/<stage>-<attempt>.ndjson.
export const BLOB_PATH = /^\/blobs\/((?:transcripts\/[0-9a-f-]{36}\/[a-z0-9-]+-\d+\.jsonl)|(?:reports\/[0-9a-f-]{36}\/[a-z0-9-]+-\d+\.ndjson))$/;

/** A banner once the Claude token is within 30 days of its 365-day life, counted from CLAUDE_TOKEN_CREATED_AT. */
export function tokenBanner(env: Record<string, string | undefined>, now = Date.now()): string | null {
  const created = Date.parse(env.CLAUDE_TOKEN_CREATED_AT ?? "");
  if (Number.isNaN(created)) return null;
  const days = Math.floor((created + 365 * 86_400_000 - now) / 86_400_000);
  return days <= 30 ? `The Claude token expires in ${Math.max(days, 0)} days. Make a new one with claude setup-token and update the secret.` : null;
}

/** Drops a row's `merge_withheld` when the run records none, so the row carries the key only when it holds (PBI 985). */
function withheld<T extends { merge_withheld?: MergeWithheld | null }>(r: T): T {
  if (r.merge_withheld) return r;
  const { merge_withheld: _, ...rest } = r;
  return rest as T;
}

export async function floor(pool: pg.Pool, opts: { repoHost?: Pick<RepoHost, "checksOnSha" | "ciChecksOnSha"> & Partial<Pick<RepoHost, "readFile" | "requiredChecks" | "reportedChecksOnSha">>; now?: Date } = {}) {
  // One row per item, by its oldest open question, counted as the scheduler counts the waiting (Run contract 3). The
  // question shown is that oldest one's.
  // PBI 985: a NeedsInput or InReview row whose PR the poller passes over for a failed Definition of Done line carries
  // what the open run records of it: the PR, its head and the failed lines.
  const asked = (await pool.query<{ id: string; external_id: string; title: string; state: string; since: Date; question: string; merge_withheld?: MergeWithheld }>(
    `select distinct on (i.id) i.id, i.external_id, i.title, i.state, q.asked_at as since, q.body as question, r.merge_withheld from item i
     join question q on q.item_id = i.id and q.answer is null and q.closed_at is null
     left join lateral (select merge_withheld from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     where i.state in ('SignOff', 'NeedsInput') order by i.id, q.asked_at, q.id`,
  )).rows.map(withheld);
  const reviews = (await pool.query(
    `select i.id, i.external_id, i.title, i.state, (select max(at) from event e where e.item_id = i.id and e.payload->>'to' = 'InReview') as since,
       r.pr_number, r.pr_url, r.merge_withheld
     from item i left join lateral (select pr_number, pr_url, merge_withheld from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     where i.state = 'InReview'`,
  )).rows.map(withheld);
  // PBI 366: an item in FeatureChangeRequest waits on the Product Owner from its move there, with no question asked.
  const featureChanges = (await pool.query(
    `select i.id, i.external_id, i.title, i.state, true as feature_change,
       (select max(at) from event e where e.item_id = i.id and e.kind = 'transition' and e.payload->>'to' = 'FeatureChangeRequest') as since
     from item i where i.state = 'FeatureChangeRequest'`,
  )).rows;
  const capacity = (await pool.query<{ review_capacity: number }>("select review_capacity from wip_policy limit 1")).rows[0]?.review_capacity ?? 3;
  // An engine rule or a judge flag is stored at index 0 with its explanation in reason, as the gate's comment reads it.
  // A Not ready item waits from its last move to NotReady, or else from the gate's verdict.
  const notReady = (await pool.query<{ id: string; external_id: string; title: string; state: string; failed: string[]; since: Date | null }>(
    `select i.id, i.external_id, i.title, i.state, coalesce(array_agg(case when p.criterion_index > 0 then p.criterion else p.reason end order by p.criterion_index)
       filter (where p.id is not null), '{}') as failed,
       coalesce((select max(e.at) from event e where e.item_id = i.id and e.kind in ('transition', 'override') and e.payload->>'to' = 'NotReady'), max(p.at)) as since
     from item i left join policy_result p on p.item_id = i.id and p.file = 'dor' and p.status = 'failed'
       and p.at = (select max(at) from policy_result where item_id = i.id and file = 'dor')
     where i.state = 'NotReady' group by i.id`,
  )).rows;
  // PBI 960: an Accepted item whose live evidence hasn't shown live_evidence_hours after the running factory began running
  // its merge waits on a person from then, with the check, what the factory found and the commit it runs.
  const liveEvidence = (await pool.query<{ id: string; external_id: string; title: string; state: string; since: Date | null; live_evidence: LiveEvidenceOverdue; pr_number: number | null; pr_url: string | null }>(
    `select i.id, i.external_id, i.title, i.state, r.live_evidence_since as since, r.live_evidence_overdue as live_evidence, r.pr_number, r.pr_url
     from item i join lateral (select * from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     where i.state = 'Accepted' and r.live_evidence_overdue is not null`,
  )).rows;
  // PBI 215: items waiting on a question that says the base fails in the cell, for Floor's notice.
  const baseFails = (await pool.query<{ id: string; external_id: string; title: string; sha: string; tests: string[] }>(
    `select i.id, i.external_id, i.title, q.base_failure->>'sha' as sha,
       coalesce((select array_agg(t) from jsonb_array_elements_text(q.base_failure->'tests') t), '{}') as tests
     from item i join question q on q.item_id = i.id and q.answer is null and q.closed_at is null and q.base_failure is not null
     where i.state = 'NeedsInput' order by q.asked_at`,
  )).rows;
  // PBI 255: each break on main that still stands, with the item it charged and its bug item, for Floor's notice.
  const mainBreaks = (await pool.query<{ branch: string; sha: string; repo_url: string; pr_number: number | null; charged: string | null; bug_external_id: string | null; bug_id: string | null; bug_title: string | null; bug_state: string | null }>(
    `select b.branch, b.merge_sha as sha, repo.url as repo_url, b.pr_number, charged.external_id as charged, b.bug_external_id, bug.id as bug_id, bug.title as bug_title, bug.state as bug_state
     from main_break b join repo on repo.id = b.repo_id left join item charged on charged.id = b.item_id left join item bug on bug.id = b.bug_item_id
     where b.cleared_at is null order by b.at`,
  )).rows.map(({ repo_url, ...b }): MainBreakRow => ({ ...b, repo: repoName(repo_url) }));
  const overrides = await activeOverrides(pool, new Date());
  const overridden = new Set(overrides.filter((o) => o.scope === "item").map((o) => o.targetId));
  const badges = (r: { id: string; held: boolean }) => [...(r.held ? ["held"] : []), ...(overridden.has(r.id) ? ["override"] : [])];
  // PBI 292: an item In progress whose run's newest attempt is a Green attempt sent back to fix a CI failure is fixing
  // CI, with the commit CI failed on and the failed checks.
  // The last agent message is the newest non-empty one the open run's stages sent (the cell API cuts it to 500). The
  // factory's own note on an attempt it closed (PBI 239), or one a withdrawal (PBI 574) or a
  // move off the board (PBI 583) stopped, isn't an agent message, so Floor skips it; Run detail shows it.
  // A dead cell's exit code and last lines (PBI 719) stay on Run detail too: Floor cuts them off the stall check's note.
  const active = (await pool.query(
    `select i.id, i.external_id, i.title, i.state, i.held, r.next_stage as stage, r.pr_number, r.pr_url,
       (select max(started_at) from stage_run s where s.run_id = r.id) as since,
       coalesce((select sum(cost_usd) from stage_run s where s.run_id = r.id), 0)::text as cost,
       (select split_part(message, $2, 1) from stage_run s where s.run_id = r.id and message <> '' and left(message, length($1)) <> $1 and message <> $3 and message <> $4 order by ended_at desc nulls last, started_at desc limit 1) as message,
       (select case when s.stage_id = 'green' then s.ci_failure end from stage_run s
         where s.run_id = r.id order by s.started_at desc, s.attempt desc limit 1) as ci_failure
     from item i left join lateral (select * from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     where i.state = 'InProgress' order by i.title`,
    [LEASE_RAN_OUT, CELL_EXIT_DETAIL, ITEM_WITHDRAWN, ITEM_TAKEN_OFF_BOARD],
  )).rows.map(({ held, ...a }) => ({ ...a, badges: badges({ id: a.id, held }), waitsOn: [] as string[] }));
  const factory = overrides.filter((o) => o.scope === "factory").map((o) => ({ kind: o.kind, reason: o.reason }));
  // A restart being prepared (PBI 140) and a drain (PBI 316) both show how many cells still hold a live lease, counted
  // once so the two lines agree. None is stopped (PBI 300).
  const prepared = overrides.find((o) => o.scope === "factory" && o.kind === "restart");
  const draining = factory.some((o) => o.kind === "drain");
  const running = prepared || draining
    ? (await pool.query<{ n: number }>("select count(*)::int as n from item where state = 'InProgress' and lease_expires > now()")).rows[0].n
    : undefined;
  const restart: Restart | null = prepared ? { running: running!, reason: prepared.reason } : null;
  // The claimable items come from the claim's own query, so Production Line can't show an order the claim doesn't
  // take. It applies the same brake the scheduler does (PBI 711): with the open factory PRs at review capacity, only
  // PR work is claimed.
  const work = await prWork(pool);
  const prs = work.filter((w) => w.pr).length;
  // The items waiting on a person are shown apart from review capacity, which caps the open factory PRs alone.
  const waitingCount = asked.length + featureChanges.length + reviews.length;
  const queue = await factoryQueue(pool);
  // PBI 515: the Queued items the scheduler passes over while CI on their stage's commit still runs. They aren't
  // claimable, as the scheduler skips them, and their rows say they wait on CI.
  const onCi = await waitingOnCi(pool, opts.repoHost, opts.now ?? new Date(), opts.repoHost);
  // PBI 562: while main is red the scheduler claims only a standing break's bug item, past the brake.
  const claimable = await nextUp(pool, PRODUCTION_LINE_ROWS,
    (await mainIsRed(pool)) ? { bugOnly: true, skip: onCi } : { skip: onCi, ...(prs >= capacity ? { only: work.map((w) => w.id) } : {}) });
  // PBI 320: each item's priority and group, an item in the group through a dependent included.
  const keys = await claimKeys(pool);
  // PBI 369: each item that failed its Definition of Done on main, since its move to Failed, and when the factory
  // last re-checked it. One whose issue is closed doesn't wait on anyone (PBI 474).
  const failed = await failedOnMain(pool, null, { openIssues: true });
  // PBI 337: every Failed item, whichever way it failed, for Floor's "Failed" list, but one whose issue is closed (PBI 474).
  const allFailed = await failedItems(pool);
  // PBI 430: each split child the factory holds, with the parent it's part of.
  const parents = new Map((await pool.query<{ child: string; id: string; external_id: string }>(
    `select c.id as child, p.id, p.external_id from split_child sc join item p on p.id = sc.parent_id
     join item c on c.source_id = p.source_id and c.external_id = sc.external_id`,
  )).rows.map((r) => [r.child, { id: r.id, external_id: r.external_id }]));
  const repos = await issueRepos(pool, [...asked, ...featureChanges, ...reviews, ...notReady, ...active, ...queue, ...baseFails, ...failed, ...allFailed, ...liveEvidence].map((r) => r.id));
  const withRepo = <T extends { id: string }>(rows: T[]) => rows.map((r) => ({ ...r, repo: repos.get(r.id) ?? null }));
  const part = (id: string) => parents.get(id) ?? null;
  const waiting: Omit<WaitingOnYouRow, "repo">[] = [
    ...asked.map((r) => ({ ...r, why: r.state === "SignOff" ? "sign-off" as const : "question" as const, partOf: part(r.id) })),
    ...reviews.map((r) => ({ ...r, why: "review" as const, partOf: part(r.id) })),
    ...featureChanges.map((r) => ({ ...r, why: "feature-change" as const, partOf: part(r.id) })),
    ...notReady.map((r) => ({ ...r, why: "not-ready" as const, partOf: part(r.id) })),
    ...failed.map(({ failed_at, ...f }) => ({ ...f, state: "Failed", since: failed_at, why: "failed-on-main" as const, partOf: part(f.id) })),
    ...liveEvidence.map((r) => ({ ...r, why: "live-evidence" as const, partOf: part(r.id) })),
  ];
  const queued = (r: (typeof queue)[number]): Omit<ProductionLineRow, "repo"> => ({
    id: r.id, external_id: r.external_id, title: r.title, state: r.state, stage: null, since: null, cost: null, message: null, ci_failure: null,
    badges: badges(r), waitsOn: r.blocked_by, partOf: part(r.id), resumes_at: r.resumes_at, decision: r.decision,
    ...(onCi.has(r.id) ? { waiting_on_ci: true } : {}),
  });
  const inQueue = new Map(queue.map((r) => [r.id, r]));
  const lists = twoLists({
    waiting: withRepo(waiting),
    inProgress: withRepo(active.map((a) => ({ ...a, partOf: part(a.id) }))),
    claimable: withRepo(claimable.flatMap((c) => (inQueue.has(c.id) ? [queued(inQueue.get(c.id)!)] : []))),
    queue: withRepo(queue.map(queued)),
  });
  const failedList: FailedRow[] = withRepo(allFailed.map((f) => ({ ...f, partOf: part(f.id) })));
  return {
    ...lists, failed: failedList, waitingCount, openPrs: prs, capacity, factory, keys,
    baseFails: withRepo(baseFails), mainBreaks,
    restart, running, cellImage: await readCellImage(pool),
  };
}

/**
 * The item's own scenarios with their verdict in the latest red and the latest green report, read from the stored
 * reports with classify. A report that's gone leaves its column empty.
 */
export async function verdicts(deps: { readBlob?: (path: string) => Promise<string | null> }, externalId: string, stages: { stage_id: string; report_ref: string | null }[]): Promise<RunDetail["verdicts"]> {
  if (!deps.readBlob) return [];
  const tag = `@pbi-${externalId}`;
  const byName = new Map<string, { red: string; green: string }>();
  for (const stage of ["red", "green"] as const) {
    const ref = stages.filter((s) => s.stage_id === stage && s.report_ref).at(-1)?.report_ref;
    const text = ref ? await deps.readBlob(ref) : null;
    for (const r of text ? classify(text).values() : []) {
      if (!r.tags.includes(tag)) continue;
      const row = byName.get(r.name) ?? { red: "", green: "" };
      row[stage] = r.verdict;
      byName.set(r.name, row);
    }
  }
  return [...byName].map(([name, v]) => ({ name, ...v }));
}

/**
 * Spec §13's Phase 0 exit measure from this database: every run with a merge sha, oldest merge first. A run's merge
 * date is the item's first move to Accepted after the run started, and its cost is its own stage runs' sum.
 */
export async function phase0(pool: pg.Pool): Promise<Phase0Row[]> {
  const rows = (await pool.query<Omit<Phase0Row, "repo">>(
    `select * from (
       select i.id as item_id, i.external_id, i.title, r.pr_url, r.risk_tier, r.tier_reasons,
         (select min(e.at) from event e where e.item_id = r.item_id and e.kind = 'transition' and e.payload->>'to' = 'Accepted' and e.at >= r.started_at) as merged_at,
         coalesce((select sum(s.cost_usd) from stage_run s where s.run_id = r.id), 0)::float8 as cost
       from run r join item i on i.id = r.item_id where r.merge_sha is not null) m
     order by merged_at nulls last`,
  )).rows;
  const repos = await issueRepos(pool, rows.map((r) => r.item_id));
  return rows.map((r) => ({ ...r, repo: repos.get(r.item_id) ?? null }));
}

/**
 * The 100 newest events, newest first, for the activity log (PBI 105). Only `from`, `to` and `event` leave the
 * payload, so a decision's text or a readiness detail never reaches the page. A setting change (PBI 175) also gives its
 * setting, and its reason (PBI 176), which an operator wrote for everyone to read. A factory-wide event has no item.
 */
export async function activity(pool: pg.Pool): Promise<ActivityRow[]> {
  const rows = (await pool.query<Omit<ActivityRow, "repo"> & { item_id: string | null }>(
    `select e.at, i.id as item_id, i.external_id, i.title, e.kind, e.payload->>'from' as "from", e.payload->>'to' as "to", e.payload->>'event' as event,
       coalesce(u.github_login, e.actor_id) as actor, e.payload->>'setting' as setting,
       case when e.kind = 'setting' then e.payload->>'reason' end as reason,
       e.kind = 'setting' and coalesce(e.payload->>'cleared', '') = 'true' as cleared
     from event e left join item i on i.id = e.item_id
       ${actorJoin("e.kind = 'setting'")}
     order by e.at desc, e.id desc limit 100`,
  )).rows;
  const repos = await issueRepos(pool, [...new Set(rows.flatMap((r) => (r.item_id ? [r.item_id] : [])))]);
  return rows.map(({ item_id, ...r }) => ({ ...r, repo: item_id ? (repos.get(item_id) ?? null) : null }));
}

/** Each acceptance criterion, in order, with the scenarios the feature files tag @ac-N for it, the Nth criterion. */
export function criteriaWithScenarios(acceptanceCriteria: string[], files: RunDetail["features"]): NonNullable<RunDetail["criteria"]> {
  const byAc = new Map<number, Scenario[]>();
  for (const { text } of files) {
    let tags: string[] = [];
    let featureTags: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith("@")) tags.push(...t.split(/\s+/));
      else if (/^Feature:/.test(t)) {
        featureTags = tags;
        tags = [];
      } else if (/^Scenario( Outline)?:/.test(t)) {
        const scenario = { name: t.replace(/^Scenario( Outline)?:\s*/, ""), regression: [...featureTags, ...tags].includes(REGRESSION_TAG) };
        for (const tag of tags) {
          const n = /^@ac-(\d+)$/.exec(tag)?.[1];
          if (n) byAc.set(Number(n), [...(byAc.get(Number(n)) ?? []), scenario]);
        }
        tags = [];
      } else if (t && !t.startsWith("#")) tags = [];
    }
  }
  return acceptanceCriteria.map((criterion, i) => ({ criterion, scenarios: byAc.get(i + 1) ?? [] }));
}

/**
 * PBI 292: the CI failure the item is fixing, while it's In progress on an open run whose newest attempt is a Green
 * attempt the cell reported as fixing one. Null otherwise.
 */
export function fixingCi(state: string, run: { open?: boolean } | null, stages: { stage_id: string; attempt: number; started_at?: Date; ci_failure?: CiFailure | null }[]): CiFailure | null {
  if (state !== "InProgress" || !run?.open) return null;
  const newest = stages.reduce<(typeof stages)[number] | null>((a, s) =>
    !a || (s.started_at?.getTime() ?? 0) > (a.started_at?.getTime() ?? 0) || ((s.started_at?.getTime() ?? 0) === (a.started_at?.getTime() ?? 0) && s.attempt > a.attempt) ? s : a, null);
  return newest?.stage_id === "green" ? newest.ci_failure ?? null : null;
}

/**
 * PBI 395: the rule changes the item's last readiness check read, whether the item waits for the owner's approval of
 * them, the approval that matches them as they read now, and whether this viewer may approve. Null when it read none.
 */
export async function ruleChangesOf(pool: pg.Pool, id: string, isOwner: boolean): Promise<RunDetail["ruleChanges"]> {
  const changes = await ruleChangesChecked(pool, id);
  if (!changes?.length) return null;
  const waiting = await waitsForApproval(pool, id);
  const approval = await latestApproval(pool, id);
  return {
    changes, waiting, canApprove: waiting && isOwner,
    approval: approval && approval.rulesHash === ruleChangesHash(changes) ? { by: approval.by, at: approval.at } : null,
  };
}

/** PBI 365: the latest decision on a feature change request of the item, with who made it and when, or null. */
export async function featureChangeDecision(pool: pg.Pool, id: string): Promise<{ kind: "approve" | "changes"; by: string; at: Date } | null> {
  return (await pool.query<{ kind: "approve" | "changes"; by: string; at: Date }>(
    `select e.payload->>'kind' as kind, coalesce(u.github_login, u.email, u.subject) as by, e.at from event e
     ${actorJoin()}
     where e.item_id = $1 and e.kind = 'decision' and e.payload->>'about' = $2 order by e.at desc limit 1`, [id, FEATURE_CHANGE],
  )).rows[0] ?? null;
}

/**
 * Where an item stands, for Run detail in the API (redesign step 8b): an operator's override
 * buttons, or null for anyone else, its Start now with its open dependencies (PBI 1080) and a Move the board's order
 * ended, which anyone sees, its claim key,
 * a Split parent's children and a Failed item's last re-check. `repoHost` is the one Floor reads CI with, so a dependency
 * the scheduler passes over while CI on its commit runs says so, as Floor's row for it does (PBI 515).
 */
export async function itemStanding(
  pool: pg.Pool, id: string, state: string, canOperate: boolean, now = new Date(),
  repoHost?: Pick<RepoHost, "checksOnSha" | "ciChecksOnSha"> & Partial<Pick<RepoHost, "readFile">>,
) {
  const held = (await pool.query<{ held: boolean }>("select held from item where id = $1", [id])).rows[0].held;
  // An active Start now shows to anyone who opens the page (PBI 265).
  const startNow = (await pool.query<{ reason: string; by: string | null }>(
    `select o.reason, u.github_login as by from override o left join "user" u on u.id = o.created_by
     where o.scope = 'item' and o.target_id = $1 and o.kind = 'start_now' and o.cleared_at is null and (o.expires_at is null or o.expires_at > now())
     order by o.created_at desc limit 1`, [id],
  )).rows[0] ?? null;
  // PBI 358: the item's active Unlock scenarios, which shows to anyone who opens the page with an override badge.
  const unlocked = (await pool.query<{ reason: string; by: string | null; at: Date }>(
    `select o.reason, u.github_login as by, o.created_at as at from override o left join "user" u on u.id = o.created_by
     where o.scope = 'item' and o.target_id = $1 and o.kind = 'unlock_scenarios' and o.cleared_at is null and (o.expires_at is null or o.expires_at > now())
     order by o.created_at desc, o.id desc limit 1`, [id],
  )).rows[0] ?? null;
  // PBI 311: the item's latest Move up or Move down, when the board's order ended it, shows to anyone who opens the page.
  const latestMove = (await pool.query<{ kind: "move_up" | "move_down"; cleared_at: Date | null; cleared_cause: string | null }>(
    `select kind, cleared_at, cleared_cause from override where scope = 'item' and target_id = $1 and kind in ('move_up', 'move_down')
     order by created_at desc, id desc limit 1`, [id],
  )).rows[0];
  const moveEnded = latestMove?.cleared_at && latestMove.cleared_cause === ENDED_BY_BOARD_ORDER
    ? { control: latestMove.kind === "move_up" ? "Move up" as const : "Move down" as const, at: latestMove.cleared_at }
    : null;
  const claim = (await claimKeys(pool, [id])).get(id) ?? null;
  // PBI 1080: each open dependency with its own repo, as every list on Floor links it (issueRepos), and whether the
  // scheduler passes it over while CI on its commit runs. One the factory holds no item for has no repo it can tell.
  const deps = startNow ? await openDependencies(pool, id) : [];
  const tracked = deps.flatMap((d) => (d.id ? [d.id] : []));
  const depRepos = await issueRepos(pool, tracked);
  const onCi = tracked.length ? await waitingOnCi(pool, repoHost, now, repoHost) : new Set<string>();
  return {
    controls: canOperate
      ? {
        held, stoppable: state === "InProgress", requeueable: state === "Failed" || state === "Abandoned", ...(await selectable(pool, id, state)),
        unlockable: await unlockable(pool, id),
      }
      : null,
    startNow,
    // PBI 1080: an item marked Start now names each open dependency, down the chain, and what it needs to start.
    openDependencies: deps.map((d) => ({
      ...d, repo: d.id ? depRepos.get(d.id) ?? null : null, ...(d.id && onCi.has(d.id) ? { waitingOnCi: true } : {}),
    })),
    unlocked,
    moveEnded,
    claim,
    splitInto: (await splitChildren(pool, [id])).get(id) ?? [],
    recheck: await recheckOf(pool, id, state),
    featuresMissing: await featuresMissingOf(pool, id, state),
  };
}

/**
 * PBI 440: the feature files an Accepted item's open run added or changed that the factory found gone from the branch
 * it waits on, at a commit where CI passed, with that branch. Null when none is missing or the item isn't Accepted.
 */
async function featuresMissingOf(pool: pg.Pool, id: string, state: string): Promise<RunDetail["featuresMissing"]> {
  if (state !== "Accepted") return null;
  const row = (await pool.query<{ branch: string; files: string[] }>(
    `select waits_on_branch as branch, features_missing as files from run
     where item_id = $1 and ended_at is null and waits_on_branch is not null and cardinality(features_missing) > 0
     order by run_number desc limit 1`, [id],
  )).rows[0];
  return row ? { branch: row.branch, files: row.files } : null;
}

/** PBI 369: when a Failed item that failed its Definition of Done on main was last re-checked. Null for any other item. */
async function recheckOf(pool: pg.Pool, id: string, state: string): Promise<RunDetail["recheck"]> {
  if (state !== "Failed") return null;
  const row = (await failedOnMain(pool, id))[0];
  return row ? { last: row.rechecked } : null;
}

/** Where the item's time went (PBI 187): its moves, every run's stage attempts and its questions, read up to `now`. */
export async function itemTime(pool: pg.Pool, id: string, state: ItemState, now: Date) {
  // An item held from before issue_created_at was stored counts from its first logged event until a poll fills it in.
  const createdAt = (await pool.query<{ at: Date | null }>(
    "select coalesce(issue_created_at, (select min(at) from event where item_id = $1)) as at from item where id = $1", [id],
  )).rows[0].at;
  const moves = (await pool.query<Move>(
    `select payload->>'from' as from, payload->>'to' as to, at from event
     where item_id = $1 and kind in ('transition', 'override') and payload ? 'to' order by at, id`, [id],
  )).rows;
  const stages = (await pool.query<StageSpan>(
    `select s.stage_id as "stageId", s.started_at as "startedAt", s.ended_at as "endedAt", r.ended_at as "runEndedAt"
     from stage_run s join run r on r.id = s.run_id where r.item_id = $1 order by s.started_at`, [id],
  )).rows;
  const questions = (await pool.query<QuestionSpan>(
    `select kind, asked_at as "askedAt", answered_at as "answeredAt", closed_at as "closedAt" from question where item_id = $1`, [id],
  )).rows;
  return itemDurations({ createdAt, state, now, moves, stages, questions });
}
