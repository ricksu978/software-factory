// PBI 234 and PBI 515: how long the factory waits on CI that stays pending on one commit before it asks a person.

/**
 * How long CI may stay pending on a commit a stage pushed before the factory asks a person. Counted from when the
 * stage began waiting on the commit, across claims: a stage that finds CI still running ends its claim (PBI 515), the
 * scheduler passes the item over while that CI runs, and claims it once the cap is up, so its claim asks the question.
 */
export const PENDING_CI_CAP_MS = 60 * 60_000;

/**
 * How long after a push the factory reads "no checks on the commit" as CI not having reported yet, so as pending. Past
 * it, a commit with no checks counts as a repo with no CI.
 */
export const NONE_AFTER_MS = 10 * 60_000;

/**
 * What a claim that opened the PR wrote its body from, carried on its `ciPending` when it ends while CI on its head
 * still runs, so the claim that hands the PR over writes the body with its review rounds and the DoD sha it checked, and
 * records the tier the body shows, without classifying the change again. `scenarios` holds each scenario's name, its
 * red result or null when the run's red report has it, and its green result.
 */
export type CarriedPr = {
  summary: string;
  tier: "Low" | "Medium" | "High";
  reasons: string[];
  selfReviewRounds: number;
  scenarios: [string, string | null, string][];
  /**
   * #1202: true when `summary` is a person's: an edit they made on GitHub that the factory kept, or a new summary the PR
   * addresser wrote on top of one. Every later write keeps a person's summary, even one that matches this record.
   */
  byPerson?: boolean;
};

/**
 * #701: the self-review rounds and scenario results a claim holds when it ends at open-pr on pending CI with no PR
 * written in it, so the claim that writes the PR body lists them. A wait with a `pr` has them there instead.
 */
export type CarriedResults = Pick<CarriedPr, "selfReviewRounds" | "scenarios">;

/**
 * #974: the re-run a stage asked for on the commit it pushed, carried on its `ciPending` when it ends its claim right
 * after asking, as a first CI wait does. `checks` are the checks the repo host took to re-run. `old` is each one's run
 * as CI showed it before the re-run, by its URL and when it finished, so the next claim reads CI again only once each
 * shows a new run. `notes` are what the factory said about the re-run, such as a check GitHub refused and why (PBI
 * 420), which the next claim's pending-CI question or charged failure carries. The next claim asks for no second re-run.
 * #1065: `failingTests` are the tests each re-run check's first run named as failing, for the checks whose log named
 * any, so the next claim names them, and files them as flaky, once the re-run passes. `logUnread` are the re-run
 * checks whose first run's log the factory couldn't read, so the next claim says that rather than that it named none.
 */
export type CarriedRerun = {
  checks: string[];
  old?: { name: string; url?: string; completedAt?: string }[];
  notes?: string[];
  failingTests?: { name: string; tests: string[] }[];
  logUnread?: string[];
};

/**
 * #974: a CI re-run is rare, so the worker prints this line as main() starts, to show the factory it runs ends a
 * re-run's claim through ci_pending. It's the item's live evidence (PBI 960). It isn't printed as a module loads, so a
 * process that only imports one, such as cucumber's dry run, keeps a clean stdout.
 */
export const CI_RERUN_LINE = "worker: a stage that re-runs failed CI checks ends its claim through ci_pending, and its next claim reads the re-run (#974)";

/**
 * #1053: a re-run check the repo host doesn't list yet is just as rare, so the worker prints this line as main() starts
 * too, as that item's live evidence, to show the factory it runs reads such a check as still running, not as passed.
 */
export const CI_RERUN_UNLISTED_LINE = "worker: a re-run CI check the repo host doesn't list yet hasn't finished, so its stage ends its claim through ci_pending instead of passing it (#1053)";

/**
 * #1040: when a person cancelled CI on a commit, as `/ci-checks` reads it: the latest finish of a check named as
 * cancelled. Null when no cancelled check says when it finished.
 */
export function latestCancel(checks: readonly { conclusion: string; completedAt?: string }[]): Date | null {
  const times = checks.filter((c) => c.conclusion === "cancelled" && c.completedAt).map((c) => Date.parse(c.completedAt!)).filter((t) => !Number.isNaN(t));
  return times.length ? new Date(Math.max(...times)) : null;
}

/**
 * #1040: when the hour a person's cancelled run waits ends: PENDING_CI_CAP_MS from the earlier of when the stage began
 * waiting on the commit and when the run was cancelled. The cell asks the cancelled-run question from then, and the
 * scheduler stops holding the item back so its claim can ask it.
 */
export function cancelledWaitEnds(since: Date, cancelledAt: Date | null): Date {
  const from = cancelledAt && cancelledAt.getTime() < since.getTime() ? cancelledAt : since;
  return new Date(from.getTime() + PENDING_CI_CAP_MS);
}
