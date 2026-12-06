// The outbox (2026-11-07 design, §07 "An outbox in place of hooks"). Each row names its consumer, the event that caused
// it and the item it's for, and is written in the same transaction as that event, so both commit or neither does.
// The worker (src/worker/outbox.ts) handles each row and deletes it once its effect is done.
import type pg from "pg";

/** The consumers an outbox row can name. */
export const CONSUMER = {
  boardMirror: "board_mirror",
  decisionAnnouncement: "decision_announcement",
  commentCommands: "comment_commands",
  /** PBI 439: the comment saying the factory applied the rewrite the owner accepted. */
  rewriteAccepted: "rewrite_accepted",
} as const;

export type Consumer = (typeof CONSUMER)[keyof typeof CONSUMER];

/**
 * The class of the advisory locks that mark an item's comment command rows as being written (PBI 353). It keys the
 * two-number form, whose keys never meet the one-number locks of migrations (7400), transitions (265) or the worker.
 */
export const COMMENT_INTAKE_LOCK = 353;

/**
 * Holds, until the caller's transaction ends, a shared lock for each item saying a comment command row for it is being
 * written (PBI 353). It's taken before the row takes its seq, so while a row is in a transaction still open, its item's
 * lock is held. Deliveries for one item share the lock, so neither waits for the other.
 */
async function holdCommentIntake(c: pg.ClientBase, itemIds: string[]): Promise<void> {
  await c.query(
    "select pg_advisory_xact_lock_shared($1, hashtext(i.id::text)) from unnest($2::uuid[]) as i (id) order by i.id",
    [COMMENT_INTAKE_LOCK, itemIds],
  );
}

/**
 * True while a transaction that wrote a comment command row for the item is still open (PBI 353). It never waits: it
 * takes the item's lock exclusively, if it can, and lets it go at once. A delivery that starts as it looks waits only
 * for that instant.
 */
export async function commentIntakeOpen(c: pg.Pool | pg.ClientBase, itemId: string): Promise<boolean> {
  const r = await c.query<{ free: boolean }>(
    `select case when pg_try_advisory_lock($1, hashtext($2::text)) then pg_advisory_unlock($1, hashtext($2::text)) else false end as free`,
    [COMMENT_INTAKE_LOCK, itemId],
  );
  return !r.rows[0].free;
}

/**
 * Writes one `consumer` row for `eventId` per item in `itemIds`, in that order, on the caller's transaction, so the rows
 * commit or roll back with the event. No items writes no row. Each row's seq is also recorded in `outbox_worker_row`,
 * which sets it apart from a row a pre-219 process writes while old and new revisions overlap
 * (db/migrations/016_outbox_cutover.sql). A comment command row first takes its items' intake locks (PBI 353).
 */
export async function writeOutboxRows(c: pg.ClientBase, consumer: Consumer, eventId: string, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return;
  if (consumer === CONSUMER.commentCommands) await holdCommentIntake(c, itemIds);
  await c.query(
    `with o as (insert into outbox (consumer, event_id, item_id) select $1, $2, i.id from unnest($3::uuid[]) with ordinality as i (id, n) order by i.n returning seq)
     insert into outbox_worker_row (seq) select seq from o`,
    [consumer, eventId, itemIds],
  );
}

/** The effects of the outbox row `seq` that already took place, by the names `recordEffect` was given (PBI 220). */
export async function effectsDone(c: pg.Pool | pg.ClientBase, seq: string): Promise<Set<string>> {
  const r = await c.query<{ effect: string }>("select effect from outbox_effect where seq = $1", [seq]);
  return new Set(r.rows.map((x) => x.effect));
}

/**
 * Records that the effect `effect` of the outbox row `seq` took place, so handling the row again skips it (PBI 220). The
 * record goes when the row does. Recording an effect twice is harmless.
 */
export async function recordEffect(c: pg.Pool | pg.ClientBase, seq: string, effect: string): Promise<void> {
  await c.query("insert into outbox_effect (seq, effect) values ($1, $2) on conflict do nothing", [seq, effect]);
}
