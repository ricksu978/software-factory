// PBI 358: an operator unlocks an item's signed-off scenarios (spec §8's item override "unlock signed-off scenarios").
// The unlock clears the open run's lock, the files it locked and its record of who signed the scenarios off, and sets
// the run's next stage back to Specify. The item goes to Queued on the same run, keeping its branch and its PR. When a cell next claims it,
// Specify rewrites the scenarios from the branch as it stands and asks the Product Owner for sign-off again, so Red and
// every later stage wait for a new /approve. An open question on the item closes, with a note saying the scenarios
// were unlocked. The unlock is an item override of kind unlock_scenarios, and the move to Queued an override event
// that names it.
import type pg from "pg";
import { overrideItem } from "../store/items.ts";
import { setOverride } from "../store/overrides.ts";

export const UNLOCK_KIND = "unlock_scenarios";
/** The note an open question gets when an unlock closes it. */
export const UNLOCKED_NOTE = "Closed when an operator unlocked the scenarios, which go back to Specify and sign-off.";
/** The message a started attempt gets when an unlock stops it. */
export const UNLOCK_STOPPED = "Stopped when an operator unlocked the scenarios.";

/**
 * The states from which an item's scenarios can be unlocked. A Done, Failed, Abandoned or Split item has no open run,
 * and an Accepted one's work is merged already, so there's nothing left for Specify to rewrite.
 */
const OPEN_STATES = ["Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "FeatureChangeRequest"];

/** The open run of the item whose scenarios are locked, or null when it has none. */
export async function lockedRun(c: pg.Pool | pg.PoolClient, itemId: string, lock = false): Promise<string | null> {
  const r = await c.query<{ id: string }>(
    `select r.id from run r join item i on i.id = r.item_id
     where r.item_id = $1 and r.ended_at is null and r.features_lock_sha is not null and i.state = any($2)
     order by r.started_at desc limit 1${lock ? " for update of r" : ""}`,
    [itemId, OPEN_STATES],
  );
  return r.rows[0]?.id ?? null;
}

/** Whether the item offers Unlock scenarios: its open run has a lock. */
export async function unlockable(c: pg.Pool | pg.PoolClient, itemId: string): Promise<boolean> {
  return (await lockedRun(c, itemId)) !== null;
}

/**
 * Unlocks the item's scenarios on the caller's withTx transaction, logging the override as `userId` set it at `at` for
 * `reason`. Returns "no_lock", having written nothing, when the item's open run has no lock. An InProgress item's
 * started attempt is stopped, and its cell fenced by the move out of InProgress.
 */
export async function unlockScenarios(
  c: pg.PoolClient, u: { itemId: string; userId: string; reason: string; at: Date },
): Promise<"unlocked" | "no_lock"> {
  // Lock the item before its run, in the order transitionItem, decide and the merge handlers take them, so an unlock
  // racing a merge waits instead of deadlocking, and the state lockedRun reads can't move under it.
  await c.query("select from item where id = $1 for update", [u.itemId]);
  const runId = await lockedRun(c, u.itemId, true);
  if (!runId) return "no_lock";
  await setOverride(c, { scope: "item", targetId: u.itemId, kind: UNLOCK_KIND, reason: u.reason, createdBy: u.userId, expiresAt: null, createdAt: u.at });
  await c.query(
    `update run set features_lock_sha = null, locked_files = null, signed_off_by = null, signed_off_at = null, next_stage = 'specify' where id = $1`,
    [runId],
  );
  await c.query("update stage_run set status = 'stopped', ended_at = $2, message = $3 where run_id = $1 and status = 'started'", [runId, u.at, UNLOCK_STOPPED]);
  await c.query(
    "update question set closed_at = $2, closed_note = $3 where item_id = $1 and answer is null and closed_at is null",
    [u.itemId, u.at, UNLOCKED_NOTE],
  );
  await overrideItem(c, u.itemId, "Queued", { actor: "human", actorId: u.userId }, u.reason, { kind: UNLOCK_KIND, at: u.at });
  return "unlocked";
}
