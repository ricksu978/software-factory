// PBI 234 and PBI 515: how long the factory waits on CI that stays pending on one commit before it asks a person.

/**
 * How long CI may stay pending on a commit a stage pushed before the factory asks a person. Counted from when the
 * stage began waiting on the commit, across claims: a stage that finds CI still running ends its claim (PBI 515), the
 * scheduler passes the item over while that CI runs, and claims it once the cap is up, so its claim asks the question.
 */
export const PENDING_CI_CAP_MS = 60 * 60_000;

/** Whether an item that began waiting on CI at `since` is still within the cap at `now`. */
export function withinCiCap(since: Date, now: Date): boolean {
  return now.getTime() < since.getTime() + PENDING_CI_CAP_MS;
}
