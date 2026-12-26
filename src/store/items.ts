import type pg from "pg";
import { next, overrideTo, type ItemEvent, type ItemState } from "../core/states.ts";
import type { CellExit } from "../scheduler/launcher.ts";
import { transitionLine } from "../control/console-log.ts";
import { settleFinalStage, type FinalStage } from "../control/retro.ts";
import { inTx, runAfterCommit } from "./db.ts";
import { appendEvent, type Actor } from "./events.ts";
import { CONSUMER, writeOutboxRows } from "./outbox.ts";

export class IllegalTransition extends Error {
  override name = "IllegalTransition";
  constructor(from: ItemState, event: ItemEvent) {
    super(`no edge from ${from} on ${event}`);
  }
}

/**
 * Writes the control plane's console line for a transition or override once its transaction commits (PBI 105), and
 * none when it rolls back. Its board effects are the worker's, from the event's outbox row (PBI 219).
 */
function logAfterCommit(c: pg.PoolClient, externalId: string, from: ItemState, to: ItemState, event: ItemEvent | "override"): void {
  runAfterCommit(c, async () => console.log(transitionLine(externalId, from, to, event)));
}

/**
 * Moves an item along one state-machine edge. It writes the state, its event and the event's board mirror outbox row
 * on the caller's withTx transaction, so all commit or none does, and leaving InProgress fences the old cell (Run contract 2).
 * Outside withTx it refuses before any write: the row lock, the atomicity and the console line all depend on it.
 * `detail` adds fields to the event's payload, such as the attempts behind retries_exhausted, and `opts.at` times the event.
 */
export async function transitionItem(
  c: pg.PoolClient, itemId: string, event: ItemEvent, actor: Actor, detail: Record<string, unknown> = {}, opts: { at?: Date } = {},
): Promise<ItemState> {
  if (!inTx(c)) throw new Error("transitionItem needs a client inside withTx");
  const r = await c.query<{ state: ItemState; external_id: string }>("select state, external_id from item where id = $1 for update", [itemId]);
  if (r.rowCount === 0) throw new Error(`no item ${itemId}`);
  const from = r.rows[0].state;
  const to = next(from, event);
  if (!to) throw new IllegalTransition(from, event);
  if (from === "InProgress") {
    await c.query("update item set state = $2, lease_generation = lease_generation + 1, lease_owner = null, lease_expires = null where id = $1", [itemId, to]);
  } else {
    await c.query("update item set state = $2 where id = $1", [itemId, to]);
  }
  await clearBoardMiss(c, itemId, from, to, event);
  // A withdrawal fences the InProgress item's cell, so its attempts still started are stopped with it (PBI 574).
  if (from === "InProgress" && event === "withdrawn") await closeStartedAttempts(c, itemId, opts.at ?? null, null, ITEM_WITHDRAWN);
  // Taking an InProgress item off the board fences its cell the same way, so its started attempts stop too (PBI 583).
  if (from === "InProgress" && event === "taken_off_board") await closeStartedAttempts(c, itemId, opts.at ?? null, null, ITEM_TAKEN_OFF_BOARD);
  // A merge answers whatever the item waited on, so its open question closes unanswered and nobody is asked any more (PBI 194).
  if (from === "NeedsInput" && to === "Accepted") {
    await c.query("update question set closed_at = now() where item_id = $1 and answer is null and closed_at is null", [itemId]);
  }
  // An item that reaches Done, or Abandoned from Queued or later, closes there as Done or Not Done, and its Retro is
  // queued in the same commit. A Split parent closes at the final stage its move carries, with no Retro of its own,
  // since each of its children gets one. One that leaves Done or Abandoned for an open state is open again (PBI 451).
  await settleFinalStage(c, itemId, from, to, opts.at ?? null, detail.final as FinalStage | undefined);
  const eventId = await appendEvent(c, { ...actor, itemId, kind: "transition", at: opts.at, payload: { ...detail, from, to, event } });
  await writeOutboxRows(c, CONSUMER.boardMirror, eventId, [itemId]);
  logAfterCommit(c, r.rows[0].external_id, from, to, event);
  return to;
}

/**
 * An operator's move to any state, such as a stopped run going to Failed (overrideTo, plan Task 3). It writes like
 * transitionItem, fences the old cell when leaving InProgress, and logs an override event with the reason and its board
 * mirror outbox row, so the worker mirrors it onto the board. An override into SignOff or NeedsInput records the open
 * question of that kind in its payload, so the board's waiting comment quotes it. `detail.kind` names the item
 * override behind the move in the payload, such as PBI 358's unlock_scenarios, and `detail.at` times the event.
 */
export async function overrideItem(
  c: pg.PoolClient, itemId: string, to: ItemState, actor: Actor, reason: string, detail: { kind?: string; at?: Date } = {},
): Promise<ItemState> {
  if (!inTx(c)) throw new Error("overrideItem needs a client inside withTx");
  const r = await c.query<{ state: ItemState; external_id: string }>("select state, external_id from item where id = $1 for update", [itemId]);
  if (r.rowCount === 0) throw new Error(`no item ${itemId}`);
  const from = r.rows[0].state;
  const target = overrideTo(from, to);
  if (from === "InProgress") {
    await c.query("update item set state = $2, lease_generation = lease_generation + 1, lease_owner = null, lease_expires = null where id = $1", [itemId, target]);
  } else {
    await c.query("update item set state = $2 where id = $1", [itemId, target]);
  }
  await clearBoardMiss(c, itemId, from, target, "override");
  // An operator's move closes or reopens the item as a transition does (PBI 451).
  await settleFinalStage(c, itemId, from, target, detail.at ?? null);
  // An override into a wait quotes the item's open question on the board, as a transition into one does, so the
  // worker's board mirror reads it from the payload as it was when the override committed.
  const waitKind = target === "SignOff" ? "sign_off" : target === "NeedsInput" ? "needs_input" : null;
  const question = waitKind
    ? (await c.query<{ body: string }>(
        "select body from question where item_id = $1 and kind = $2 and answer is null and closed_at is null order by asked_at desc limit 1",
        [itemId, waitKind],
      )).rows[0]?.body
    : undefined;
  const eventId = await appendEvent(c, {
    ...actor, itemId, kind: "override", at: detail.at,
    payload: { from, to: target, reason, ...(question ? { question } : {}), ...(detail.kind ? { kind: detail.kind } : {}) },
  });
  await writeOutboxRows(c, CONSUMER.boardMirror, eventId, [itemId]);
  logAfterCommit(c, r.rows[0].external_id, from, target, "override");
  return target;
}

/**
 * PBI 583: a board miss counts only while the item stays in a state a miss moves, or waits off the board in NeedsInput.
 * Leaving NeedsInput, or going anywhere else, clears the recorded miss and the off-board mark, so neither outlives the
 * wait it was about. Two moves keep the mark: timing out to Abandoned, so a late answer or a re-queue still finds the
 * item off the board, and `reopened_question`, the move back to NeedsInput that either one makes with the question open
 * again. Any other move out of Abandoned clears it.
 */
async function clearBoardMiss(c: pg.PoolClient, itemId: string, from: ItemState, to: ItemState, event: ItemEvent | "override"): Promise<void> {
  if (from !== "NeedsInput" && from !== "Abandoned" && ["Queued", "InProgress", "InReview", "NeedsInput"].includes(to)) return;
  if (event === "timed_out" || event === "reopened_question") return;
  await c.query("update item set board_missed_at = null, off_board_from = null where id = $1 and (board_missed_at is not null or off_board_from is not null)", [itemId]);
}

export const LEASE_RENEW_MS = 60_000;
export const LEASE_EXPIRY_MS = 300_000;

const system = (actorId: string): Actor => ({ actor: "system", actorId });

// An item's active item overrides of the given kinds, for the claim order below.
const activeOn = (kinds: string) =>
  `o.scope = 'item' and o.target_id = i.id and o.kind in (${kinds}) and o.cleared_at is null and (o.expires_at is null or o.expires_at > now())`;
// Start now (PBI 265, spec §8) puts an item ahead of every other claimable item, answered ones included.
const START_NOW = `exists (select from override o where ${activeOn("'start_now'")})`;
// Move up and Move down (PBI 265) give an item a place in the factory queue, its latest move's key, in place of its
// own one. The board's own order is never touched. A board poll holds the move on its side of the item it passed (PBI
// 311, keepMovesInPlace). A key is an issue time, a rank and a tie, each compared in turn, nulls last (PBI 514): an
// unmoved item's issue time is when its GitHub issue was created, in seconds since 1970, its rank is its board rank and
// its tie is its id read as a 128-bit number, so no two items' keys are equal, even when two backlog sources both rank
// from 1. Since every poll reads an issue's creation time, the board's order only counts among items the factory has
// no creation time for yet. A move stores a key strictly between the two items it lands between. Its issue time is
// absolute, so a board reorder or a newer issue leaves the move as it was. A moved item that has a board rank keeps its
// rank as an offset from that board rank, so when a board change shifts it and the items around it alike, it moves
// with them and keeps its moved place. One with no board rank keeps an absolute rank. A move stored before PBI 514 has
// no issue time and keeps the item's own.
const LATEST_MOVE = `(select o.value from override o where ${activeOn("'move_up', 'move_down'")} order by o.created_at desc, o.id desc limit 1)`;
const QUEUE_AT = `(case when ${LATEST_MOVE} ? 'at' then (${LATEST_MOVE}->>'at')::numeric else extract(epoch from i.issue_created_at)::numeric end)`;
const ID_NUM = `((('x' || substr(replace(i.id::text, '-', ''), 1, 16))::bit(64)::bigint::numeric + 9223372036854775808) * 18446744073709551616
       + (('x' || substr(replace(i.id::text, '-', ''), 17, 16))::bit(64)::bigint::numeric + 9223372036854775808))`;
const QUEUE_RANK = `(case when ${LATEST_MOVE} is null then i.backlog_rank
       when ${LATEST_MOVE} ? 'offset' then i.backlog_rank + (${LATEST_MOVE}->>'offset')::numeric
       else (${LATEST_MOVE}->>'rank')::numeric end)`;
const QUEUE_TIE = `coalesce((${LATEST_MOVE}->>'tie')::numeric, ${ID_NUM})`;
// A SignOff or NeedsInput item whose question was answered, and that has no newer open one. A NeedsInput item still off
// the board isn't, whoever answered it, until a board read holds it again (PBI 583).
export const ANSWERED = `(i.state in ('SignOff', 'NeedsInput') and i.off_board_from is null
           and exists (select from question q where q.item_id = i.id and q.answer is not null)
           and not exists (select from question q where q.item_id = i.id and q.answer is null and q.closed_at is null))`;
// The decision on an item's last answered question: approve, changes or answer (PBI 329).
const LATEST_DECISION = `(select q.decision from question q where q.item_id = i.id and q.answer is not null
           order by q.answered_at desc nulls last, q.asked_at desc limit 1)`;
// The bug item of a break on main that still stands (PBI 255), ahead of everything else, Start now included.
const MAIN_BREAK_BUG = `exists (select from main_break b where b.bug_item_id = i.id and b.cleared_at is null)`;
// #1058: an item is a bug item when it carries the board's "bug" label (PBI 378) or is the bug item of a break on main,
// standing or cleared. A break that cleared with no fix merged leaves its bug item queued, ordered as any bug item is.
const BUG = `(i.bug_label or exists (select from main_break b where b.bug_item_id = i.id))`;
// PBI 320: an item is final-stage on its own while its open run's PR is open and it's in the review loop: InReview,
// or Queued or InProgress with next_stage at address. A passed address leaves next_stage there (stageAfter), so the
// pr-review the same claim runs after it counts too. PBI 494: a CI failure on address's commit sends the run back to
// Green, and the same claim runs green, self-review and open-pr before the PR review. An item at the green, self-review
// or open-pr that address runs again is final-stage too, Queued because its claim ended at a boundary or InProgress,
// with its PR still open. The run having an address attempt is what tells it apart from a first claim's: open-pr
// records pr_number before it passes, and open-pr's or the first pr-review's findings send that claim back to green
// with the PR open, but nobody has reviewed it yet. The attempt needn't have passed: address ends it failed when CI
// fails on a commit it didn't change. Before its PR first opened the run has no pr_number, so an item isn't either.
// PBI 515: the pr-review after address ends its claim while CI on its fix runs, leaving the item Queued at pr-review.
// With an address attempt on the run it stays final-stage, as it was while it waited InProgress; a first claim's
// pr-review after open-pr has none, so it stays outside the group.
const OWN_FINAL_STAGE = `exists (select from run r where r.item_id = i.id and r.ended_at is null and r.pr_number is not null and r.merge_sha is null
         and (i.state = 'InReview'
           or (i.state in ('Queued', 'InProgress') and r.next_stage = 'address')
           or (i.state in ('Queued', 'InProgress') and r.next_stage in ('green', 'self-review', 'open-pr', 'pr-review')
             and exists (select from stage_run s where s.run_id = r.id and s.stage_id = 'address'))))`;
// The factory's live states, among which Move up and Move down find an item's neighbours.
const LIVE = `i.state in ('Eligible', 'NotReady', 'Queued', 'InProgress', 'SignOff', 'NeedsInput', 'InReview')`;
// The states in which an item's dependencies stand: the live ones and, since PBI 407, FeatureChangeRequest, which waits
// on the Product Owner as SignOff does. A Done, Accepted, Failed, Abandoned or Split item lends no one its group or
// priority, and a dependency isn't followed through it.
const LENDS = `(${LIVE} or i.state = 'FeatureChangeRequest')`;
/**
 * PBI 320: every item's claim key, as the CTE `claim_key`: its group and priority, and the item it inherits each from.
 * An item's own priority is the board's, 3 until a poll reads it. A dependency is the board's open one, which the
 * poller copies into `blocked_by` by external id. An item is in the final-stage group when it's final-stage itself, or
 * when a final-stage item depends on it, directly or through other items whose dependencies stand. Its priority is the highest of its own
 * and those of the items in its group that depend on it: in the final-stage group the final-stage dependents, outside
 * it every dependent. `fs_from` names the dependent the group comes from, and `p_from` the one the priority comes from,
 * only when it's higher than the item's own; the higher priority wins, then the lower board rank, then the id.
 * `bug` is the item's own "bug" label (PBI 378), or its being the bug item of a break on main, standing or cleared
 * (#1058), never one of the items it takes its group or priority from.
 * PBI 1080: a wider reach lends Start now and the bug items' place, one that passes through a Failed dependency too,
 * since a Failed item is still an open dependency (`reach_open`). An item that an open item marked Start now depends on,
 * directly or through other open dependencies, counts as Start now (`sn`), and `sn_from` and `sn_from_ext` name each
 * marked item it comes from, in board order. It gets no override of its own, so the reach ends when the marked item's
 * Start now is cleared (the scheduler clears it when the item goes to Failed), when the marked item is finished, or
 * when the board drops the dependency. An item that an unfinished bug item, a Failed one included, depends on the same
 * way is ordered among the bug items (`bug_first`), though `bug` stays its own label. Priority and the final-stage group still stop at a Failed item.
 */
export const CLAIM_KEYS = `with recursive
  own as (
    select i.id, i.source_id, i.external_id, i.blocked_by, i.backlog_rank, ${LENDS} as live, ${LENDS} or i.state = 'Failed' as open,
      coalesce(i.board_priority, 3)::int as p, ${OWN_FINAL_STAGE} as fs, ${BUG} as bug, ${START_NOW} as sn
    from item i
  ),
  reach (root, id) as (
    select o.id, o.id from own o where o.live
    union
    select r.root, d.id from reach r join own a on a.id = r.id and a.live
      join own d on d.source_id = a.source_id and d.external_id = any(a.blocked_by)
  ),
  reach_open (root, id) as (
    select o.id, o.id from own o where o.open and (o.sn or o.bug)
    union
    select r.root, d.id from reach_open r join own a on a.id = r.id and a.open
      join own d on d.source_id = a.source_id and d.external_id = any(a.blocked_by)
  ),
  lent as (
    select r.id, l.id as from_id, l.external_id as from_ext, l.p, l.fs, l.backlog_rank
    from reach r join own l on l.id = r.root where r.root <> r.id
  ),
  lent_open as (
    select r.id, l.id as from_id, l.external_id as from_ext, l.backlog_rank, l.sn, l.bug
    from reach_open r join own l on l.id = r.root where r.root <> r.id
  ),
  reached as (
    select l.id,
      array_agg(l.from_id order by l.backlog_rank nulls last, l.from_id) filter (where l.sn) as sn_from,
      array_agg(l.from_ext order by l.backlog_rank nulls last, l.from_id) filter (where l.sn) as sn_from_ext,
      bool_or(l.bug) as bug_lent
    from lent_open l group by l.id
  ),
  grouped as (
    select o.id, o.p as own_p, o.fs as own_fs, o.bug, o.sn as own_sn, o.fs or coalesce(bool_or(l.fs), false) as fs,
      min(l.p) filter (where l.fs) as fs_p,
      (array_agg(l.from_id order by l.p, l.backlog_rank nulls last, l.from_id) filter (where l.fs))[1] as fs_id,
      (array_agg(l.from_ext order by l.p, l.backlog_rank nulls last, l.from_id) filter (where l.fs))[1] as fs_ext,
      min(l.p) as any_p,
      (array_agg(l.from_id order by l.p, l.backlog_rank nulls last, l.from_id))[1] as any_id,
      (array_agg(l.from_ext order by l.p, l.backlog_rank nulls last, l.from_id))[1] as any_ext
    from own o left join lent l on l.id = o.id group by o.id, o.p, o.fs, o.bug, o.sn
  ),
  claim_key as (
    select g.id, g.own_p, g.fs, g.bug, g.bug or coalesce(x.bug_lent, false) as bug_first, g.own_sn or x.sn_from is not null as sn,
      coalesce(x.sn_from, '{}') as sn_from, coalesce(x.sn_from_ext, '{}') as sn_from_ext,
      case when g.fs and not g.own_fs then g.fs_id end as fs_from, case when g.fs and not g.own_fs then g.fs_ext end as fs_from_ext,
      least(g.own_p, case when g.fs then g.fs_p else g.any_p end) as p,
      case when (case when g.fs then g.fs_p else g.any_p end) < g.own_p then (case when g.fs then g.fs_id else g.any_id end) end as p_from,
      case when (case when g.fs then g.fs_p else g.any_p end) < g.own_p then (case when g.fs then g.fs_ext else g.any_ext end) end as p_from_ext
    from grouped g left join reached x on x.id = g.id
  )`;

/** An item's claim key (PBI 320): its priority from 1 to 5 and whether it's final-stage, each with the item it comes from. */
export type ClaimKey = {
  /** The item's own priority, from the board. */
  own: number;
  /** The priority it's claimed at: its own, or a higher one from an item that depends on it. */
  priority: number;
  priorityFrom: { id: string; externalId: string } | null;
  finalStage: boolean;
  /** The final-stage item that depends on it, when it's in the group only because of that item. */
  finalStageFrom: { id: string; externalId: string } | null;
  /** PBI 378: whether the item itself carries the board's "bug" label, or is a break's bug item (#1058). It never comes from another item. */
  bug: boolean;
  /** PBI 1080: the items marked Start now that depend on it, directly or down a chain, so it counts as Start now too. */
  startNowFrom: { id: string; externalId: string }[];
};

/** The claim keys of the given items, or of every item, by id. */
export async function claimKeys(c: pg.Pool | pg.PoolClient, ids?: string[]): Promise<Map<string, ClaimKey>> {
  const rows = (await c.query<{ id: string; own_p: number; p: number; fs: boolean; bug: boolean; fs_from: string | null; fs_from_ext: string | null; p_from: string | null; p_from_ext: string | null; sn_from: string[]; sn_from_ext: string[] }>(
    `${CLAIM_KEYS} select * from claim_key k where $1::uuid[] is null or k.id = any($1::uuid[])`, [ids ?? null],
  )).rows;
  return new Map(rows.map((r) => [r.id, {
    own: r.own_p, priority: r.p, finalStage: r.fs, bug: r.bug,
    priorityFrom: r.p_from ? { id: r.p_from, externalId: r.p_from_ext! } : null,
    finalStageFrom: r.fs_from ? { id: r.fs_from, externalId: r.fs_from_ext! } : null,
    startNowFrom: r.sn_from.map((id, n) => ({ id, externalId: r.sn_from_ext[n] })),
  }]));
}

// PBI 514: an item that carries the "bug" label itself comes before every item that doesn't, whatever its group or
// priority. PBI 1080: so does an item that an unfinished bug item depends on, which still carries no label of its own.
const BUG_FIRST = `k.bug_first`;
// PBI 265, PBI 1080: an item marked Start now, or one that an item marked Start now depends on, comes first.
const COUNTS_START_NOW = `k.sn`;
// PBI 514: after a standing break's bug item and Start now, the bug items come first. Among them, and among the rest,
// the final-stage group (PBI 320) comes first, then the claim priority, 1 first. Within one bug label, group and
// priority, answered items come first, then the queue key: the oldest issue first, unless a move says otherwise.
const orderBy = (finalStageFirst: boolean) => `order by ${MAIN_BREAK_BUG} desc, ${COUNTS_START_NOW} desc, ${BUG_FIRST} desc,${finalStageFirst ? " k.fs desc," : ""} k.p asc, i.state = 'Queued',
     ${QUEUE_AT} asc nulls last, ${QUEUE_RANK} asc nulls last, ${QUEUE_TIE} asc, i.id`;
const ORDER = orderBy(true);
// PBI 711: the claim order among the items with an open factory PR. Every one of them is in the review loop, so the
// final-stage group doesn't split them: one whose first PR review waits on CI keeps its place among those at address.
const PR_ORDER = orderBy(false);

// The claim order, shared by claimNext and Floor's "Production Line", so the preview can't drift from what's claimed.
// The bug item of a break that still stands comes first, so the factory fixes main before it builds anything else
// (PBI 255). None of the overrides above gets an item past a hold, an open blocker or the readiness gate: they only
// order the items that are claimable anyway.
// $1 is the items passed over while CI on their stage's commit still runs (PBI 515), which the claim's order skips.
// $2 is `bugOnly` (PBI 562): while main is red, only the bug item of a break that still stands is claimable.
// $3 is `only` (PBI 711): null, or the only items that may be claimed, as the scheduler claims a PR item into its kept slot.
// $4 is `startNowOnly` (PBI 712): only an item marked Start now is claimable, for a cell over the WIP limit. Start now
// never gets an item past a hold, a blocker, CI it waits on or a red main.
// $5 is `noOpenPr` (PBI 735): no item whose run resumes at open-pr, for a slot lent at review capacity.
// $6 is `noStartNow` (PBI 735): no item marked Start now, for a lent slot, since a Start now item's cell is never told to
// hand back (PBI 712) and so can't be in a slot whose loan may be recalled.
// $7 is `startNowFromOnly` (PBI 1080): only an item that counts as Start now through another item marked Start now.
const CLAIMABLE = `from item i join claim_key k on k.id = i.id
     where not i.held and cardinality(i.blocked_by) = 0 and not (i.id = any($1::uuid[])) and (not $2 or ${MAIN_BREAK_BUG})
       and ($3::uuid[] is null or i.id = any($3::uuid[]))
       and (not $4 or ${COUNTS_START_NOW}) and (not $6 or not ${COUNTS_START_NOW}) and (not $7 or cardinality(k.sn_from) > 0)
       and (not $5 or not exists (select from run r where r.item_id = i.id and r.ended_at is null and r.next_stage = 'open-pr'))
       and (i.state = 'Queued' or ${ANSWERED})
     ${ORDER}`;

/**
 * Moves an item one place up or down the factory queue (PBI 265) and logs it as a move_up or move_down override with
 * the person and the reason. The queue here is every Queued or answered item in the claim order, held and blocked ones
 * included, so a held item keeps the place it was moved to once it's released. A move stays among the items it's
 * ordered with: those that match it on being a standing break's bug item, Start now, the "bug" label (PBI 514), the
 * final-stage group, the claim priority (PBI 320), and Queued or answered.
 * The item's new queue key, strictly between the two items it lands between even when their issue times and board
 * ranks tie, is kept on the override, so it ends when the override does. Its issue time is absolute, so neither a board
 * reorder nor a newer issue changes the moved order (PBI 514). Its rank is kept as an offset from the item's board rank
 * where it has one, for items with no issue time yet. An item already at that end is logged all the same and stays
 * put. One that isn't in the queue throws.
 */
export async function moveInQueue(
  c: pg.PoolClient, itemId: string, dir: "up" | "down", o: { reason: string; createdBy: string },
): Promise<void> {
  if (!inTx(c)) throw new Error("moveInQueue needs a client inside withTx");
  if (!o.reason.trim()) throw new Error("an override needs a reason");
  // Two moves at once would read the same neighbours, so they take turns.
  await c.query("select pg_advisory_xact_lock(265)");
  const rows = (await c.query<{ id: string; bug: boolean; first: boolean; fs: boolean; p: number; bug_first: boolean; queued: boolean; at: string | null; rank: string | null; tie: string; idnum: string; board: string | null }>(
    `${CLAIM_KEYS} select i.id, ${MAIN_BREAK_BUG} as bug, ${COUNTS_START_NOW} as first, k.fs, k.p, ${BUG_FIRST} as bug_first, i.state = 'Queued' as queued,
       ${QUEUE_AT}::text as at, ${QUEUE_RANK}::text as rank, ${QUEUE_TIE}::text as tie, ${ID_NUM}::text as idnum, i.backlog_rank::text as board
     from item i join claim_key k on k.id = i.id where i.state = 'Queued' or ${ANSWERED} ${ORDER}`,
  )).rows;
  const me = rows.find((r) => r.id === itemId);
  if (!me) throw new Error(`item ${itemId} isn't in the factory queue`);
  const group = rows.filter((r) => r.bug === me.bug && r.first === me.first && r.fs === me.fs && r.p === me.p && r.bug_first === me.bug_first && r.queued === me.queued);
  const at = group.indexOf(me);
  const last = group.length - 1;
  // The two items the move lands between, either of them missing at an end of the queue. An item already at the end
  // it's moved towards keeps its own key.
  const [before, after] = dir === "up" ? [group[at - 2], group[at - 1]] : [group[at + 1], group[at + 2]];
  const stays = dir === "up" ? at === 0 : at === last;
  const key = stays ? { at: me.at, rank: me.rank, tie: me.tie } : keyBetween(before, after, me.idnum);
  // PBI 311: the item it passed, so a later board poll can hold it on its side of that item (keepMovesInPlace).
  // A press that leaves the item where it is keeps the hold its latest move of the same direction already had, so the
  // new override, now its latest move, doesn't drop it back to an offset only.
  const passedRow = stays ? undefined : group[dir === "up" ? at - 1 : at + 1];
  let hold: { passed?: string } = {};
  if (passedRow) {
    hold = { passed: passedRow.id };
  } else {
    const prev = (await c.query<{ kind: string; passed: string | null }>(
      `select o.kind, o.value->>'passed' as passed from override o
       where o.scope = 'item' and o.target_id = $1 and o.kind in ('move_up', 'move_down') and o.cleared_at is null and (o.expires_at is null or o.expires_at > now())
       order by o.created_at desc, o.id desc limit 1`, [itemId],
    )).rows[0];
    if (prev?.passed && prev.kind === (dir === "up" ? "move_up" : "move_down")) {
      hold = { passed: prev.passed };
    }
  }
  const value = { ...storedKey(key, me.board), ...hold };
  await c.query(
    "insert into override (scope, target_id, kind, value, reason, created_by) values ('item', $1, $2, $3, $4, $5)",
    [itemId, dir === "up" ? "move_up" : "move_down", value, o.reason.trim(), o.createdBy],
  );
}

/** A queue key: the issue time, in seconds since 1970, then the rank, each null last, then the tie (PBI 514). */
export type QueueKey = { at: string | null; rank: string | null; tie: string };

/** A queue key as a move stores it: its rank as an offset from the item's board rank where it has one, so a board change that shifts it carries the move. */
function storedKey(key: QueueKey, board: string | null): { at: string | null; offset: string; tie: string } | QueueKey {
  return key.rank !== null && board !== null ? { at: key.at, offset: decAdd(key.rank, `-${board}`.replace(/^--/, "")), tie: key.tie } : key;
}

/** -1, 0 or 1 as `a` comes before, level with or after `b`, a null after every number. */
function nullsLastCmp(a: string | null, b: string | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return decCmp(a, b);
}

/** -1 when `a` comes before `b` in the queue key order, issue time then rank (each nulls last) then tie, 1 when after, 0 when equal. */
export function keyCmp(a: QueueKey, b: QueueKey): number {
  return nullsLastCmp(a.at, b.at) || nullsLastCmp(a.rank, b.rank) || decCmp(a.tie, b.tie);
}

/**
 * Why the board ended a Move up or Move down (PBI 311), as `override.cleared_cause` records it. Since PBI 514 the
 * board's order plays no part in the claim order, so nothing ends a move this way now. Run detail still reads it for
 * moves the board ended before.
 */
export const ENDED_BY_BOARD_ORDER = "board_order";

/**
 * Holds every active Move up and Move down on its side of the item it passed (PBI 311), whatever changes on the board
 * (PBI 514). The poller calls it once the board is read. Each item's latest move is taken in the order the moves were made:
 * - When a board change left the moved item on the wrong side of the passed one, such as a new issue that
 *   landed between them, its key is set again, just ahead of or just behind the passed item. The neighbour it lands
 *   beside is read among every live item, not only the Queued ones, so an item the gate passes later can't come between.
 * - A move that passed no item, or whose passed item has left the factory's live states, is left as it is. Nor is one
 *   whose passed item has a later move that passed this item back: the later move settles the pair.
 */
export async function keepMovesInPlace(c: pg.PoolClient): Promise<void> {
  if (!inTx(c)) throw new Error("keepMovesInPlace needs a client inside withTx");
  await c.query("select pg_advisory_xact_lock(265)");
  const moves = (await c.query<{ id: string; target_id: string; kind: "move_up" | "move_down"; passed: string | null }>(
    `select * from (select distinct on (o.target_id) o.id, o.target_id, o.kind, o.value->>'passed' as passed, o.created_at
       from override o where o.scope = 'item' and o.kind in ('move_up', 'move_down') and o.cleared_at is null and (o.expires_at is null or o.expires_at > now())
       order by o.target_id, o.created_at desc, o.id desc) m
     order by m.created_at, m.id`,
  )).rows;
  for (const m of moves) {
    if (!m.passed) continue;
    // Read afresh for each move, since setting one item's key can change where the next one stands.
    const live = (await c.query<{ id: string; board: string | null; at: string | null; rank: string | null; tie: string; idnum: string }>(
      `select i.id, i.backlog_rank::text as board, ${QUEUE_AT}::text as at, ${QUEUE_RANK}::text as rank, ${QUEUE_TIE}::text as tie,
         ${ID_NUM}::text as idnum
       from item i where ${LIVE} order by ${QUEUE_AT} asc nulls last, ${QUEUE_RANK} asc nulls last, ${QUEUE_TIE} asc, i.id`,
    )).rows;
    const me = live.find((r) => r.id === m.target_id);
    const passed = live.find((r) => r.id === m.passed);
    if (!me || !passed) continue;
    const up = m.kind === "move_up";
    // Two moves that each passed the other: the newer one settles the pair, so the older isn't set again on every poll.
    const back = moves.findIndex((x) => x.target_id === m.passed && x.passed === m.target_id);
    if (back > moves.indexOf(m)) continue;
    const side = keyCmp(me, passed);
    if (up ? side < 0 : side > 0) continue;
    const others = live.filter((r) => r.id !== me.id);
    const at = others.indexOf(passed);
    const key = up ? keyBetween(others[at - 1], passed, me.idnum) : keyBetween(passed, others[at + 1], me.idnum);
    await c.query("update override set value = $2 where id = $1", [m.id, { ...storedKey(key, me.board), passed: passed.id }]);
  }
}

/**
 * A queue key strictly after `lo` and strictly before `hi`, in the order issue time, then rank (each nulls last), then
 * tie. Either may be missing, for an end of the queue. The first part where the two differ goes between them, a second
 * either side of an end, and the parts after it are the moved item's own id number for the tie and no rank, so it can't
 * equal another item's key. Where every part before the tie is equal the tie goes between the two ties.
 */
export function keyBetween(lo: QueueKey | undefined, hi: QueueKey | undefined, ownTie: string): QueueKey {
  if (!lo && !hi) throw new Error("a move needs an item to pass");
  if (!lo) {
    if (hi!.at !== null) return { at: decAdd(hi!.at, "-1"), rank: null, tie: ownTie };
    return { at: null, rank: hi!.rank === null ? "0" : decAdd(hi!.rank, "-1"), tie: ownTie };
  }
  if (!hi) {
    if (lo.at !== null) return { at: decAdd(lo.at, "1"), rank: null, tie: ownTie };
    return lo.rank === null ? { at: null, rank: null, tie: decAdd(lo.tie, "1") } : { at: null, rank: decAdd(lo.rank, "1"), tie: ownTie };
  }
  if (nullsLastCmp(lo.at, hi.at) !== 0) {
    if (lo.at === null) throw new Error("queue keys out of order");
    return { at: hi.at === null ? decAdd(lo.at, "1") : decMid(lo.at, hi.at), rank: null, tie: ownTie };
  }
  if (nullsLastCmp(lo.rank, hi.rank) !== 0) {
    if (lo.rank === null) throw new Error("queue keys out of order");
    return { at: lo.at, rank: hi.rank === null ? decAdd(lo.rank, "1") : decMid(lo.rank, hi.rank), tie: ownTie };
  }
  return { at: lo.at, rank: lo.rank, tie: decMid(lo.tie, hi.tie) };
}

// Exact decimal arithmetic on Postgres numeric text, so halving a gap never runs out of precision as a float would.
function decParse(s: string): { m: bigint; e: number } {
  const neg = s.startsWith("-");
  const [int, frac = ""] = (neg ? s.slice(1) : s).split(".");
  const m = BigInt(int + frac);
  return { m: neg ? -m : m, e: frac.length };
}
function decAlign(a: string, b: string): [bigint, bigint, number] {
  const x = decParse(a), y = decParse(b);
  const e = Math.max(x.e, y.e);
  return [x.m * 10n ** BigInt(e - x.e), y.m * 10n ** BigInt(e - y.e), e];
}
function decFormat(m: bigint, e: number): string {
  const neg = m < 0n;
  let digits = (neg ? -m : m).toString().padStart(e + 1, "0");
  if (e > 0) digits = `${digits.slice(0, -e)}.${digits.slice(-e)}`.replace(/\.?0+$/, "");
  return (neg ? "-" : "") + digits;
}
function decCmp(a: string, b: string): number {
  const [x, y] = decAlign(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}
function decAdd(a: string, b: string): string {
  const [x, y, e] = decAlign(a, b);
  return decFormat(x + y, e);
}
function decMid(a: string, b: string): string {
  const [x, y, e] = decAlign(a, b);
  const sum = x + y;
  return sum % 2n === 0n ? decFormat(sum / 2n, e) : decFormat((sum * 10n) / 2n, e + 1);
}


/** The first `limit` items claimNext would pick with the same filter, in order, without claiming or locking. */
export async function nextUp(
  c: pg.Pool | pg.PoolClient, limit: number, opts: ClaimFilter = {},
): Promise<{ id: string; external_id: string; title: string; state: ItemState }[]> {
  return (await c.query<{ id: string; external_id: string; title: string; state: ItemState }>(`${CLAIM_KEYS} select i.id, i.external_id, i.title, i.state ${CLAIMABLE} limit $8`,
    [...claimParams(opts), limit])).rows;
}

/**
 * Which items a claim may pick: main-red bug-only claims, the items it passes over, the only ones it may pick, Start
 * now claims over the WIP limit (PBI 712), and, for a slot lent at review capacity, no item whose run resumes at
 * open-pr (`noOpenPr`, PBI 735), and, for any lent slot, no Start now item (`noStartNow`, PBI 735). `lentBy` is the PR item whose slot the claim takes on loan, which claimNext records, and
 * `lentDuringReview` whether that PR item waits on a reviewer, not on CI (PBI 897).
 */
export type ClaimFilter = {
  bugOnly?: boolean; skip?: Iterable<string>; only?: Iterable<string>; startNowOnly?: boolean; noOpenPr?: boolean; noStartNow?: boolean; lentBy?: string; lentDuringReview?: boolean;
  /** #725: what the claim's transition records besides, read for the picked item while it is still in its old state. */
  claimDetail?: (c: pg.PoolClient, itemId: string) => Promise<Record<string, unknown>>;
  /** PBI 1080: only an item that counts as Start now through another item marked Start now, for a free slot. */
  startNowFromOnly?: boolean;
};

const claimParams = (o: ClaimFilter) =>
  [[...(o.skip ?? [])], o.bugOnly ?? false, o.only === undefined ? null : [...o.only], o.startNowOnly ?? false, o.noOpenPr ?? false, o.noStartNow ?? false,
    o.startNowFromOnly ?? false];

/**
 * PBI 711: an item with an open factory PR. Its open run records the PR the factory opened for it, which hasn't merged,
 * and the item is still live, not Accepted, Done, Failed or Abandoned. A pull request a person opened is on no run, so
 * it's never one.
 */
export const OPEN_FACTORY_PR = `(i.state in ('Queued', 'InProgress', 'SignOff', 'NeedsInput', 'InReview', 'FeatureChangeRequest')
       and exists (select from run r where r.item_id = i.id and r.ended_at is null and r.pr_number is not null and r.merge_sha is null))`;

/**
 * PBI 711: the PR work, in the claim order with the final-stage group left out, since all of it is in the review loop.
 * That's every item with an open factory PR, whatever its state, which review_capacity counts (`pr`), and every item
 * one of them depends on, which is final-stage through it (PBI 320) and must finish before it can. `keeps` is an item
 * that keeps a WIP slot of its own now: not running, since a running one holds its slot already, and not held. A PR
 * item keeps none while it depends on an item the factory holds, which takes the slot in its place, so neither waits
 * on the other. A dependency keeps one only while it can be claimed. `ready` is an item with work to do now, or
 * once CI on its commit finishes: Queued, or SignOff or NeedsInput with an answer. One that isn't waits on a person.
 * PBI 583: an item waiting off the board keeps no slot, so the slot it held goes to the next claim. Its PR still counts.
 */
export async function prWork(c: pg.Pool | pg.PoolClient): Promise<{ id: string; pr: boolean; keeps: boolean; ready: boolean }[]> {
  return (await c.query<{ id: string; pr: boolean; keeps: boolean; ready: boolean }>(
    `${CLAIM_KEYS} select i.id, ${OPEN_FACTORY_PR} as pr,
       i.state <> 'InProgress' and not i.held and i.off_board_from is null and (case when ${OPEN_FACTORY_PR}
         then not exists (select from item d where d.source_id = i.source_id and d.external_id = any(i.blocked_by)
           and d.state in ('Eligible', 'NotReady', 'Queued', 'InProgress', 'SignOff', 'NeedsInput', 'InReview', 'FeatureChangeRequest'))
         else cardinality(i.blocked_by) = 0 and (i.state = 'Queued' or ${ANSWERED}) end) as keeps,
       (i.state = 'Queued' or ${ANSWERED}) as ready
     from item i join claim_key k on k.id = i.id where ${OPEN_FACTORY_PR} or (k.fs_from is not null and ${LIVE}) ${PR_ORDER}`,
  )).rows;
}

/**
 * PBI 562: a break that drains the factory. It still stands and a merge of the factory's broke main, so it has, or
 * will have, a bug item to fix it. One whose bug item isn't filed yet drains all the same. One recorded with no item
 * charged, where main went red by a push or a PR the factory doesn't hold, gets no bug item, so nothing the factory
 * claims could clear it, and it drains nothing. `b` is the main_break row.
 */
export const DRAINING_BREAK = "b.cleared_at is null and b.item_id is not null";

/**
 * Whether a draining break stands, in any repo (PBI 562). While one does, the scheduler claims only the bug item of a
 * standing break, and every other cell ends its claim at its next stage boundary.
 */
export async function mainIsRed(c: pg.Pool | pg.PoolClient): Promise<boolean> {
  return (await c.query<{ red: boolean }>(`select exists (select from main_break b where ${DRAINING_BREAK}) as red`)).rows[0].red;
}

/**
 * PBI 430: the factory queue in the claim's order, every Queued or answered item, held ones and ones with an open
 * dependency included, as Move up and Move down read it. Floor's "Production Line" lists the claimable items from
 * nextUp first, then the rest of these. `resumes_at` is the stage the item's open run resumes at, or null without one.
 * `decision` is an answered row's last answer, approve, changes or answer, and null for a Queued row.
 */
export async function factoryQueue(c: pg.Pool | pg.PoolClient): Promise<{ id: string; external_id: string; title: string; state: ItemState; held: boolean; blocked_by: string[]; resumes_at: string | null; decision: string | null }[]> {
  return (await c.query<{ id: string; external_id: string; title: string; state: ItemState; held: boolean; blocked_by: string[]; resumes_at: string | null; decision: string | null }>(
    `${CLAIM_KEYS} select i.id, i.external_id, i.title, i.state, i.held, i.blocked_by,
       (select r.next_stage from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) as resumes_at,
       (case when i.state <> 'Queued' then ${LATEST_DECISION} end) as decision
     from item i join claim_key k on k.id = i.id where i.state = 'Queued' or ${ANSWERED} ${ORDER}`,
  )).rows;
}

/**
 * PBI 1080: an open dependency of an item marked Start now. One the factory holds no item for has a null `id`, `title`
 * and `state`, and only its issue number: it starts nothing, and waits for its issue to close.
 */
export type OpenDependency = {
  id: string | null; external_id: string; title: string | null; state: ItemState | null; held: boolean; answered: boolean; waitsOn: string[];
};

/**
 * PBI 1080: the item's open dependencies, down the chain: each item the board says it depends on that isn't Done, then
 * each of theirs, followed through items whose dependencies stand (LENDS) and through a Failed one, as CLAIM_KEYS
 * follows Start now, nearest first, then by board rank. Then each of the item's own blockers the factory holds no item
 * for, by issue number, in the board's order. `waitsOn` is a dependency's own open dependencies, by external id, one
 * outside the factory included, and `answered` whether it's a SignOff or NeedsInput item whose question was answered.
 */
export async function openDependencies(c: pg.Pool | pg.PoolClient, itemId: string): Promise<OpenDependency[]> {
  const held = (await c.query<OpenDependency & { id: string }>(
    `with recursive dep (id, depth, path) as (
       select d.id, 1, array[a.id, d.id] from item a join item d on d.source_id = a.source_id and d.external_id = any(a.blocked_by)
       where a.id = $1 and d.state <> 'Done'
       union all
       select d.id, x.depth + 1, x.path || d.id from dep x join item i on i.id = x.id and (${LENDS} or i.state = 'Failed')
         join item d on d.source_id = i.source_id and d.external_id = any(i.blocked_by)
       where d.state <> 'Done' and not d.id = any(x.path)
     ),
     nearest as (select id, min(depth) as depth from dep group by id)
     select i.id, i.external_id, i.title, i.state, i.held, ${ANSWERED} as answered,
       array(select x from unnest(i.blocked_by) with ordinality as b(x, n)
         where not exists (select from item d where d.source_id = i.source_id and d.external_id = b.x and d.state = 'Done') order by b.n) as "waitsOn"
     from nearest n join item i on i.id = n.id
     order by n.depth, i.backlog_rank nulls last, i.id`,
    [itemId],
  )).rows;
  const outside = (await c.query<{ external_id: string }>(
    `select b.x as external_id from item a, unnest(a.blocked_by) with ordinality as b(x, n)
     where a.id = $1 and not exists (select from item d where d.source_id = a.source_id and d.external_id = b.x)
     order by b.n`,
    [itemId],
  )).rows;
  return [...held, ...outside.map((o) => ({ id: null, external_id: o.external_id, title: null, state: null, held: false, answered: false, waitsOn: [] }))];
}

/**
 * Claims the next item for `owner` and leases it until now + LEASE_EXPIRY_MS. The bug item of a standing break on main
 * comes first (PBI 255), then an item marked Start now, then the items carrying the "bug" label themselves (PBI 514).
 * Among those, and among the rest, the final-stage group comes first, then the claim priority, 1 first (PBI 320, see
 * CLAIM_KEYS), then answered SignOff and NeedsInput items before Queued ones, then the lowest queue key: the latest
 * Move up or Move down's, or else the oldest issue, then the backlog rank for items with no issue time (PBI 265, PBI
 * 514). Held items and
 * items with an open dependency are skipped. SKIP LOCKED means two concurrent claims never get the same item, and a claim never waits.
 * The claim raises the generation by 1 (Run contract 2) and reuses the item's open run, or starts one at understand.
 * With `only`, only those items can be claimed (PBI 711). With `bugOnly`, only the bug item of a standing break is
 * claimed (PBI 562). With `startNowOnly`, only an item marked Start now is claimed (PBI 712). With `noOpenPr`, no item
 * whose run resumes at open-pr is claimed, and `lentBy` records the PR item whose slot the claim takes on loan, for
 * this claim's lease generation alone (PBI 735). Claiming a lender withdraws the recall of a loan it made, since the
 * lender holds a slot again and no longer needs that one back.
 */
export async function claimNext(
  c: pg.PoolClient, owner: string, now: Date, opts: ClaimFilter = {},
): Promise<{ itemId: string; runId: string; generation: number } | null> {
  const pick = await c.query<{ id: string }>(`${CLAIM_KEYS} select i.id ${CLAIMABLE} limit 1 for update of i skip locked`, claimParams(opts));
  if (pick.rowCount === 0) return null;
  const itemId = pick.rows[0].id;
  // The wait the item's last claim ended on, while CI on the commit its stage pushed was still running (PBI 515), read
  // before this claim's own transition becomes the last. #941: a pending-CI question the item was answered on names the
  // wait it ended too, which this claim takes up, from the time of the claim. #964: so does the move to Queued once the
  // poller answered that question itself.
  const last = (await c.query<{ event: string | null; stage_id: string | null; since: string | null; pending_stage: string | null }>(
    `select payload->>'event' as event, payload->>'stageId' as stage_id, payload->>'since' as since,
       payload->'pendingCi'->>'stageId' as pending_stage from event
     where item_id = $1 and kind = 'transition' order by at desc, id desc limit 1`,
    [itemId],
  )).rows[0];
  const ciWait = last?.event === "ci_pending" && last.stage_id && last.since ? { stageId: last.stage_id, since: new Date(last.since) }
    : (last?.event === "blocked" || last?.event === "ci_finished") && last.pending_stage ? { stageId: last.pending_stage, since: now } : null;
  await transitionItem(c, itemId, "claimed", system(owner), opts.claimDetail ? await opts.claimDetail(c, itemId) : {});
  const lease = await c.query<{ lease_generation: number }>(
    `update item set lease_generation = lease_generation + 1, lease_owner = $2, lease_expires = $3,
       lent_by = $4, lent_generation = lease_generation + 1, loan_recalled = false, lent_during_review = $5
     where id = $1 returning lease_generation`,
    [itemId, owner, new Date(now.getTime() + LEASE_EXPIRY_MS), opts.lentBy ?? null, opts.lentBy !== undefined && (opts.lentDuringReview ?? false)],
  );
  // PBI 735: a lender claimed back into a slot no longer needs the loan it recalled, so its borrower carries on.
  await c.query(
    "update item set loan_recalled = false where lent_by = $1 and loan_recalled and state = 'InProgress' and lent_generation = lease_generation",
    [itemId],
  );
  const open = await c.query<{ id: string; next_stage: string | null }>(
    "select id, next_stage from run where item_id = $1 and ended_at is null order by started_at desc limit 1",
    [itemId],
  );
  let runId: string;
  if (open.rowCount === 0) {
    const run = await c.query<{ id: string }>(
      `insert into run (item_id, run_number, next_stage)
       values ($1, (select coalesce(max(run_number), 0) + 1 from run where item_id = $1), 'understand') returning id`,
      [itemId],
    );
    runId = run.rows[0].id;
  } else {
    runId = open.rows[0].id;
    const seen = reviewsSeenAtClaim(open.rows[0].next_stage, now, ciWait);
    if (seen) await c.query("update run set reviews_seen_at = $2 where id = $1", [runId, seen]);
  }
  return { itemId, runId, generation: lease.rows[0].lease_generation };
}

/**
 * The time a claim at `now` of an open run at `nextStage` marks the run's reviews seen up to, or null to leave the mark
 * as it is. The poller sends an InReview item back to address only for a trusted review or comment newer than the mark.
 * Run contract 10: reviews older than the claim that starts an address run have been addressed. `ciWait` is the wait
 * the item's last claim ended on, at `stageId`, while CI on the commit it pushed still ran from `since` (PBI 515), or
 * null when it ended on none. A claim that resumes address from address's own wait goes on with the address run that
 * claim started, so the mark stays at that claim's start: a comment left while CI ran was never in an addresser's
 * brief, and counts as seen only once this claim's address answers it, by resolving its thread (#808).
 */
export function reviewsSeenAtClaim(nextStage: string | null, now: Date, ciWait: { stageId: string; since: Date } | null): Date | null {
  if (nextStage !== "address") return null;
  return ciWait?.stageId === "address" ? null : now;
}

/** Pushes the lease out to now + LEASE_EXPIRY_MS while `generation` is current. An older generation gets "lost" and changes nothing. */
export async function renewLease(c: pg.PoolClient, itemId: string, generation: number, now: Date): Promise<"ok" | "lost"> {
  const r = await c.query(
    "update item set lease_expires = $3 where id = $1 and lease_generation = $2 and state = 'InProgress'",
    [itemId, generation, new Date(now.getTime() + LEASE_EXPIRY_MS)],
  );
  return r.rowCount === 1 ? "ok" : "lost";
}

/** The message on an attempt whose cell's claim ended before it reported the attempt (PBI 239). Migration 012 writes the same text. */
export const LEASE_RAN_OUT = "The cell's lease ran out before it reported this attempt.";

/** True for a message the factory wrote on closing an attempt whose cell's claim ended (PBI 239), with or without how the cell exited (PBI 719). */
export const saysLeaseRanOut = (message: string | null | undefined): boolean => !!message?.startsWith(LEASE_RAN_OUT);

/** How many of a dead cell's last lines its closed attempt's message holds (PBI 719). */
export const DEAD_CELL_LINES = 100;
/** The most of those lines' characters the message holds, the last ones, so one runaway line can't bloat the row. */
export const DEAD_CELL_CHARS = 32_000;

/**
 * PBI 719: the message on an attempt whose cell exited before it reported the attempt. It starts with LEASE_RAN_OUT,
 * gives the cell's exit code and holds the last DEAD_CELL_LINES lines the cell printed, oldest first.
 */
export function deadCellMessage(exit: CellExit): string {
  return `${LEASE_RAN_OUT} ${cellExitDetail(exit)}`;
}

/** How cellExitDetail begins, after the sentence it's appended to, so a reader can cut the detail off a message. */
export const CELL_EXIT_DETAIL = " The cell exited with code ";

/** PBI 719: "The cell exited with code N." and the last DEAD_CELL_LINES lines it printed, oldest first. */
export function cellExitDetail(exit: CellExit): string {
  const lines = exit.output.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const last = lines.slice(-DEAD_CELL_LINES);
  const text = last.join("\n");
  const kept = text.length > DEAD_CELL_CHARS ? `…${text.slice(-DEAD_CELL_CHARS)}` : text;
  const said = last.length === 0
    ? "It printed nothing."
    : `Its last ${last.length === 1 ? "line" : `${last.length} lines`} of output:\n${kept}`;
  return `${CELL_EXIT_DETAIL.trimStart()}${exit.code}. ${said}`;
}

/**
 * Closes every attempt of the item's open run that is still started: it gets the status stopped, ends at `now` and
 * carries LEASE_RAN_OUT (PBI 239). The factory calls it whenever an InProgress item goes back to Queued because its
 * lease ran out or a cell wrapping up for a restart ended its claim, so no attempt is left started for a cell that's gone. Like any
 * stopped attempt, it uses up none of the stage's retries. Given how the item's cell exited, the message also gives
 * its exit code and last lines (PBI 719). PBI 574: transitionItem calls it with ITEM_WITHDRAWN when an InProgress item
 * is withdrawn to Abandoned, so a later claim never finds an attempt of the gone cell still started. A null `now` ends
 * the attempts at the database's clock, as an event with no `at` is timed.
 */
export async function closeStartedAttempts(
  c: pg.PoolClient, itemId: string, now: Date | null, exit?: CellExit | null, message: string = LEASE_RAN_OUT,
): Promise<void> {
  await c.query(
    `update stage_run s set status = 'stopped', ended_at = coalesce($2, clock_timestamp()), message = $3
     from run r where r.id = s.run_id and r.item_id = $1 and r.ended_at is null and s.status = 'started'`,
    [itemId, now, exit ? deadCellMessage(exit) : message],
  );
}

/** The message on an attempt that was still started when its InProgress item was withdrawn to Abandoned (PBI 574). */
export const ITEM_WITHDRAWN = "The item was withdrawn while this attempt ran, so the factory stopped it.";

/**
 * The message on an attempt that was still started when its InProgress item was taken off the board to NeedsInput
 * (PBI 583). Its cell was fenced mid-attempt, so a later claim starts that stage afresh, as after ITEM_WITHDRAWN.
 */
export const ITEM_TAKEN_OFF_BOARD = "The item was taken off the board while this attempt ran, so the factory stopped it.";

/** PBI 549: the number of times in a row an item's cell may die at one stage. The last sends the item to Failed. */
export const CELL_DEATHS_TO_FAIL = 3;

/**
 * Sends every InProgress item whose lease ran out before `now` back to Queued through lease_expired, closing its run's
 * started attempts as stopped (PBI 239). run.next_stage is left alone. `exits` holds how the cell of each item whose
 * cell has exited ended, by item ID, so its attempts' messages say so (PBI 719).
 *
 * PBI 549: a lease that runs out means the item's cell died, so the open run counts its deaths in a row at the stage
 * it died at: the stage of an attempt still started, or the run's next stage when its cell died before it started one.
 * A death at another stage counts from 1 again, and so does a passed or failed attempt, which the cell API resets. A
 * claim a restart or a drain ended goes through endClaimForWrapUp, not here, so it leaves the count as it is. So does
 * a claim whose cell reported it stopped, or released, and kept the claim under a pause, the kill switch or an
 * operator's stop: the run's cell_stopped_generation names that claim, and its cell didn't die. The
 * CELL_DEATHS_TO_FAIL'th death in a row sends the item to Failed through cell_died, whose payload names the stage.
 */
export async function expireLeases(c: pg.PoolClient, now: Date, exits: ReadonlyMap<string, CellExit> = new Map()): Promise<string[]> {
  const r = await c.query<{ id: string }>(
    "select id from item where state = 'InProgress' and lease_expires < $1 order by lease_expires for update skip locked",
    [now],
  );
  for (const { id } of r.rows) {
    const died = await countDeath(c, id);
    await closeStartedAttempts(c, id, now, exits.get(id));
    if (died && died.deaths >= CELL_DEATHS_TO_FAIL) {
      await transitionItem(c, id, "cell_died", system("lease-expiry"), { stageId: died.stage, deaths: died.deaths });
    } else {
      await transitionItem(c, id, "lease_expired", system("lease-expiry"));
    }
  }
  return r.rows.map((row) => row.id);
}

/** Counts a death of the item's cell on its open run (PBI 549), and returns the stage and the deaths in a row there. A claim marked as stopped counts none. */
async function countDeath(c: pg.PoolClient, itemId: string): Promise<{ stage: string; deaths: number } | null> {
  const r = await c.query<{ stage: string; deaths: number }>(
    `update run r set cell_death_stage = d.stage,
       cell_deaths = case when r.cell_death_stage is not distinct from d.stage then r.cell_deaths + 1 else 1 end
     from (select o.id, o.cell_stopped_generation, coalesce(
             (select s.stage_id from stage_run s where s.run_id = o.id and s.status = 'started' order by s.started_at desc, s.attempt desc limit 1),
             o.next_stage) as stage
           from run o where o.item_id = $1 and o.ended_at is null order by o.started_at desc limit 1) d
     where r.id = d.id and d.stage is not null
       and d.cell_stopped_generation is distinct from (select lease_generation from item where id = $1)
     returning r.cell_death_stage as stage, r.cell_deaths as deaths`,
    [itemId],
  );
  return r.rows[0] ?? null;
}

/**
 * Clears the lease while `generation` is current. It leaves the generation as it is (Run contract 2). An InProgress
 * item keeps its lease: without lease_expires, expireLeases would never send it back to Queued.
 */
export async function releaseLease(c: pg.PoolClient, itemId: string, generation: number): Promise<void> {
  await c.query(
    "update item set lease_owner = null, lease_expires = null where id = $1 and lease_generation = $2 and state <> 'InProgress'",
    [itemId, generation],
  );
}

/** `repo` is the `owner/name` of the repo the item's issue is in, or null for a board item in no repo (PBI 137). */
export type NewItem = { sourceId: string; externalId: string; title: string; rank?: number; repo?: string | null; issueCreatedAt?: string | Date | null };

/**
 * Inserts an item as Eligible, or refreshes its title, backlog rank and repo, keyed on (source_id, external_id). It
 * keeps the issue's creation time once known, so an item held from before the column gets it on its next poll (PBI 187).
 */
export async function upsertItem(c: pg.Pool | pg.PoolClient, item: NewItem): Promise<string> {
  const r = await c.query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, backlog_rank, repo, issue_created_at) values ($1, $2, $3, 'Eligible', $4, $5, $6)
     on conflict (source_id, external_id) do update set title = excluded.title, backlog_rank = coalesce(excluded.backlog_rank, item.backlog_rank),
       repo = excluded.repo, issue_created_at = coalesce(excluded.issue_created_at, item.issue_created_at)
     returning id`,
    [item.sourceId, item.externalId, item.title, item.rank ?? null, item.repo ?? null, item.issueCreatedAt ?? null],
  );
  return r.rows[0].id;
}

/**
 * True when an Abandoned item's last move to Abandoned was a withdrawal from Eligible or NotReady, so it never passed
 * the readiness gate. Such an item comes back only through `returned`, to Eligible, never to Queued (PBI 168).
 */
export async function withdrawnBeforeQueue(c: pg.Pool | pg.PoolClient, itemId: string): Promise<boolean> {
  const last = (await c.query<{ from: string; event: string | null }>(
    `select payload->>'from' as from, payload->>'event' as event from event
     where item_id = $1 and kind in ('transition', 'override') and payload->>'to' = 'Abandoned' order by at desc limit 1`,
    [itemId],
  )).rows[0];
  return last?.event === "withdrawn" && (last.from === "Eligible" || last.from === "NotReady");
}
