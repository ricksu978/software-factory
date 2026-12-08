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
};
