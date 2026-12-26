// PBI 255: what the factory reads from CI when a merge commit fails on main. It compares the commit's checks with its
// first parent's, to tell a merge that broke main from one merged onto a main already red, and writes the bug item it
// files for a break. The failing tests a failed check's log names are read with core's failingTests (PBI 321).
import type { CheckRun } from "../adapters/types.ts";

/** A failed check as a break records it in main_break.failed_checks: its name, its page and the tests its log names. */
export type FailedCheck = { name: string; url: string; tests: string[] };

/**
 * What CI on a red merge commit says against its first parent. `broke`: at least one check failed that the first parent
 * passed or never ran. `already red`: the first parent failed every check that failed. `undecided`: a failed check is
 * still running on the first parent. `cancelled`: no check run failed and at least one was cancelled, as when a later
 * push to the branch cancelled it, so nothing failed to charge. `no checks`: no check run failed or was cancelled, so
 * there is nothing to compare, as with a CI that reports only commit statuses. A check cancelled on the first parent
 * counts as one that never ran there. The jobs of one matrix, such as `tests (1)` and `tests (2)`, count as one check,
 * which failed when any of them did: a test can move from one to another between commits.
 */
export type Comparison = { verdict: "broke" | "already red" | "undecided" | "cancelled" | "no checks"; failed: CheckRun[] };

/** A check's name without the matrix values GitHub puts after it. */
const checkOf = (name: string) => name.replace(/ \([^()]*\)$/, "");

export function compareWithParent(merge: CheckRun[], parent: CheckRun[]): Comparison {
  const failed = merge.filter((r) => r.status === "failure");
  if (failed.length === 0) return { verdict: merge.some((r) => r.status === "cancelled") ? "cancelled" : "no checks", failed };
  const onParent = (name: string) => {
    const runs = parent.filter((r) => checkOf(r.name) === checkOf(name)).map((r) => r.status);
    return runs.includes("failure") ? "failure" : runs.includes("pending") ? "pending" : "success";
  };
  if (failed.some((r) => onParent(r.name) === "success")) return { verdict: "broke", failed };
  if (failed.some((r) => onParent(r.name) === "pending")) return { verdict: "undecided", failed };
  return { verdict: "already red", failed };
}

/**
 * #1019: the failed runs of a red merge commit whose check the first parent passed, never ran or still runs: the ones the
 * factory re-runs once on the merge commit before it records a break. A check the first parent failed too is left out.
 */
export function failedOnlyOnMerge(merge: CheckRun[], parent: CheckRun[]): CheckRun[] {
  return merge.filter((r) => r.status === "failure" &&
    !parent.some((p) => checkOf(p.name) === checkOf(r.name) && p.status === "failure"));
}

/**
 * #1058: the live evidence for a break on main that clears with no change of its bug item merged, a rare event. The
 * worker prints it once as it starts.
 */
export const CAUSE_STANDS_LINE = "worker: a break on main that clears with no fix merged leaves its bug item queued, ordered as any bug item, and comments that the cause still stands (#1058)";

/** At most this many failing tests are listed for each check, so a log full of failures can't swamp the item. */
export const TESTS_PER_CHECK = 20;

/** The failing tests of a check, quoted: the first TESTS_PER_CHECK by name and a count of the rest. */
function listed(tests: string[]): string {
  const named = tests.slice(0, TESTS_PER_CHECK).map((t) => `"${t}"`);
  const rest = tests.length - named.length;
  if (rest > 0) return `${named.join(", ")}, and ${rest} more`;
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}` : named[0];
}

/**
 * The bug item the factory files when `sha` broke `branch`: it names the commit, the PR and item it came from, each
 * failed check with its URL on one line, and the failing tests the logs name. It says on a line of its own that it
 * implements the design spec's §10 "Red main" rule, so it meets the Definition of Ready's need for a spec section (PBI
 * 354). Each failed check gets one acceptance criterion, written as Given/When/Then so a test can check it (#1185): it
 * asks that, given what made the check fail on the merge commit, when it happens again, the check passes, so a lucky
 * re-run doesn't meet it. It names the check in backticks, the merge commit and, when the check's log names failing
 * tests, the first TESTS_PER_CHECK of them and how many more failed. No criterion asks for anything to pass "on every
 * run", which no one test run can check. A line of prose under them, not a criterion, says a CI run that passes on a re-run doesn't meet them,
 * so the same cause can't break the branch again (#1058): a flaky test turns the branch green on a re-run with nothing
 * fixed. The readiness gate passes the item without the judge while its body is still this one (filedAsIs).
 */
export function bugItem(p: { sha: string; branch: string; prNumber: number | null; prUrl: string | null; itemExternalId: string; checks: FailedCheck[] }): { title: string; body: string } {
  const pr = p.prNumber === null ? "a PR" : `PR #${p.prNumber}${p.prUrl ? ` (${p.prUrl})` : ""}`;
  const tests = p.checks.flatMap((c) => [...c.tests.slice(0, TESTS_PER_CHECK), ...(c.tests.length > TESTS_PER_CHECK ? [`and ${c.tests.length - TESTS_PER_CHECK} more in ${c.name}`] : [])]);
  const criteria = p.checks.map((c) => c.tests.length
    ? `- Given what made ${c.tests.length > 1 ? "these tests" : "this test"} fail in the check \`${c.name}\` on the merge commit ${p.sha}, when it happens again, then ${c.tests.length > 1 ? "they pass" : "it passes"}: ${listed(c.tests)}.`
    : `- Given what made the check \`${c.name}\` fail on the merge commit ${p.sha}, when it happens again, then the check passes.`);
  const body = [
    `CI failed on \`${p.branch}\` for the merge commit ${p.sha}, the merge of ${pr} for item #${p.itemExternalId}. At least one of the checks below passed on the commit's first parent, so this merge broke \`${p.branch}\`. While \`${p.branch}\` is red, the factory fixes it before it builds anything else.`,
    "",
    'Implements: the design spec\'s §10 Failure and recovery, the "Red main" rule.',
    "",
    "## Acceptance criteria",
    "",
    ...(criteria.length ? criteria : [`- Given what made CI fail on the merge commit ${p.sha}, when it happens again, then every check passes.`]),
    "",
    `A CI run that passes on a re-run doesn't meet these criteria: a change of this item fixes what made the checks fail, so the same cause can't break \`${p.branch}\` again.`,
    "",
    "## Failed checks",
    "",
    ...p.checks.map((c) => `- ${c.name}: ${c.url}`),
    "",
    ...(tests.length ? ["Failing tests the checks' logs name:", ...tests.map((t) => `- ${t}`)] : ["No check's log names a failing test."]),
  ].join("\n");
  return { title: `${p.branch} is red: commit ${p.sha.slice(0, 7)} broke it`, body };
}

/**
 * #1185: whether an item's body is still the one the factory filed for a red main, `filed`, so the readiness gate
 * passes it without the judge. Line endings and trailing space don't count, since GitHub may change them, nor does the
 * GitHub adapter's dedupe marker line above the body; any other edit does. Null `filed`, as for a bug item filed before
 * #1185, never holds.
 */
export function filedAsIs(filed: string | null, body: string): boolean {
  if (filed === null) return false;
  // The GitHub adapter's fileItem puts its dedupe marker on a line above the body it was given.
  const norm = (s: string) => s.replace(/\r\n?/g, "\n").replace(/^<!-- factory:main-break:\S+ -->\n/, "").split("\n").map((l) => l.trimEnd()).join("\n").trim();
  return norm(filed) === norm(body);
}

/** #1185: the live evidence for a red main's bug item passing readiness as filed, a rare event. The worker prints it once as it starts. */
export const FILED_AS_IS_LINE = "readiness: a red main's bug item whose body is still the one the factory filed passes readiness without the judge (#1185)";

/**
 * #1058: the comment on a bug item's issue when its break cleared with no change of the item merged, as when a re-run of
 * the broken commit, or CI on a later commit, passed. It names the commit the branch is green at and says the cause
 * still stands, so the item stays open. It doesn't say "queued", since the item may be in progress, waiting or failed.
 */
export function causeStandsComment(p: { branch: string; greenSha: string; mergeSha: string }): string {
  return `\`${p.branch}\` is green at commit \`${p.greenSha}\`, so the factory cleared the break that the merge commit ${p.mergeSha} made. No change of this item has merged, so the cause that broke \`${p.branch}\` still stands: a CI run that passed on a re-run or on a later commit fixes nothing. The item stays open until its own change makes the failed checks pass on every run.`;
}
