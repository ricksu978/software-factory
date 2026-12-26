// PBI 234: the cap on how long the cell waits for CI on any one commit.
import { PENDING_CI_CAP_MS } from "../core/ci-wait.ts";
import { LeaseLost, type CellApi } from "./api-client.ts";

/**
 * How long CI may stay pending on one commit before the cell asks a person, in a repo whose config doesn't set
 * `ci_pending_minutes` (PBI 853). The scheduler reads it too (PBI 515).
 */
export { PENDING_CI_CAP_MS };

/** #1150: the worker prints this as it starts, the live evidence that a CI read GitHub keeps failing counts as CI still running. */
export const FAILED_CI_READ_LINE = "worker: a read of CI that GitHub keeps failing past the cell's tries counts as CI still running, so the attempt ends stopped through ci_pending and spends no retry (#1150)";

/** #858: the worker prints this as it starts, the live evidence that the 400 for a commit the cell just pushed waits on CI. */
export const NOT_ON_BRANCH_YET_LINE = "worker: a 400 saying the run's branch doesn't hold a commit the cell pushed in its own claim, with a push that succeeded, counts as CI still running, so the attempt ends stopped through ci_pending and spends no retry (#858)";

/**
 * Called each time CI answers pending on `sha`, `waitedMs` after the cell began waiting on that commit. Returns null
 * while the cell should go on waiting, and once CI has been pending for `capMs`, the repo's `ci_pending_minutes`
 * (PBI 853) or PENDING_CI_CAP_MS when the repo doesn't set it, the question for
 * NeedsInput, naming each check still pending (from the cell API's `pendingChecks`) and none that already finished.
 * Pending CI isn't failed CI, so the engine moves the item to NeedsInput rather than back to Green. A `pendingChecks`
 * call that fails (an error, a rate limit, a PR that merged in the last poll) still gives the question, so a timeout is
 * a NeedsInput every time, but the question says the factory couldn't read which checks are pending rather than that
 * none is, and the error goes to the cell's log (not the question, which is posted on the item). Only LeaseLost goes
 * through, since a fenced cell must end its run.
 * #1150: `failedRead`, when given, is the last answer of a read of CI on `sha` that failed after all its tries, which the
 * question gives in place of the pending checks.
 */
export async function pendingCiQuestion(api: CellApi, sha: string, waitedMs: number, capMs = PENDING_CI_CAP_MS, failedRead?: string): Promise<string | null> {
  if (waitedMs < capMs) return null;
  const minutes = Math.round(capMs / 60_000);
  // #1150: the last read of CI failed after all its tries, so GitHub is failing behind the cell API, and reading which
  // checks are pending would fail the same way. The question says the read failed and gives its last answer instead.
  if (failedRead !== undefined) {
    return `CI on ${sha} stayed pending for ${minutes} minutes, as far as the factory could tell, so the cell stopped waiting. `
      + `The last read of CI on ${sha} failed: ${failedRead}. `
      + "Look at whether GitHub is answering and at why the check hasn't reported, then rerun it or answer how the run should go on.";
  }
  let pending: string[] | undefined;
  try {
    pending = await api.pendingChecks?.(sha);
  } catch (e) {
    if (e instanceof LeaseLost) throw e;
    console.error(`pendingChecks(${sha}) failed after CI stayed pending past the cap:`, e);
  }
  const which = pending === undefined ? "The factory couldn't read which checks are pending"
    : pending.length === 0 ? "No check named itself as pending"
    : `${pending.length === 1 ? "This check is" : "These checks are"} still pending: ${pending.map((n) => `"${n}"`).join(", ")}`;
  return `CI on ${sha} stayed pending for ${minutes} minutes, so the cell stopped waiting. ${which}. `
    + "Look at why the check hasn't reported, then rerun it or answer how the run should go on.";
}

/**
 * PBI 423: called each time CI answers cancelled on `sha` while the run's branch still points at it, so no later push
 * cancelled the run: a person may have. A cancelled run neither failed nor passed, so the factory waits for a re-run or
 * a push for PENDING_CI_CAP_MS, and then asks a person. Null while it should go on waiting. This wait doesn't follow the
 * repo's `ci_pending_minutes` (PBI 853): that sets how long CI may stay pending, not how long a cancelled run waits.
 * #1040: `waitedMs` counts from the earlier of when the stage began waiting on `sha` and when the run was cancelled,
 * and the cell ends its claim while it waits, so the question doesn't say the cell waited.
 */
export function cancelledCiQuestion(sha: string, waitedMs: number): string | null {
  if (waitedMs < PENDING_CI_CAP_MS) return null;
  return `CI on ${sha} was cancelled, and nothing was pushed to the branch after it, so the factory stopped waiting for a re-run or a push ${Math.round(PENDING_CI_CAP_MS / 60_000)} minutes after the stage began waiting on the commit or the run was cancelled, whichever came first. `
    + "A cancelled run neither failed nor passed. Rerun CI on the commit, or answer how the run should go on.";
}

/**
 * #1040: the worker prints this as it starts, the live evidence that a CI run a person cancelled ends the claim as
 * pending CI does, and the scheduler holds the item back until a re-run, a push or the hour frees it.
 */
export const CANCELLED_CI_LINE = "worker: a CI run a person cancelled ends the claim through ci_pending without charging the attempt, and the scheduler holds the item until CI is re-run and finishes, a newer commit is pushed, or 60 minutes have passed (#1040)";
