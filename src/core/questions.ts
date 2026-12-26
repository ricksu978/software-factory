// Questions the factory itself asks and later reads back, so the cell and the poller name them the same way.

/**
 * The question an address run asks when it finds no trusted review text and no conflict to resolve (Issue #28 AC-3).
 * The poller answers it once the PR conflicts with its base or a newer trusted review asks for changes (PBI 305).
 */
export const NO_REVIEW_TEXT = "no trusted review text to address";

/**
 * Whether a question is the older "Address failed" one, asked before #292 sent a CI failure back to Green, and every
 * finding it names, one per line as "- <text>", is a CI failure: "CI failed on <commit>", perhaps followed by what the
 * commit was. The poller answers such a question itself (PBI 317). A question naming anything else waits for a person.
 */
export function onlyCiFailures(body: string): boolean {
  const [head, ...lines] = body.replace(/\r\n/g, "\n").trim().split("\n");
  if (head.trim() !== "Address failed:" || !lines.length) return false;
  return lines.every((l) => /^\s*- CI failed on [0-9A-Za-z]+(?=[,:.\s]|$)/.test(l));
}

/**
 * When #292 (PR #309) shipped and a CI failure began going back to Green. Address still asks the same "Address failed"
 * question when CI fails on its own fix on every retry, and that one must reach a person: the run's thread replies
 * were never posted, so only a rerun of address posts them. So the poller answers only a question asked before this
 * (PBI 317).
 */
export const CI_TO_GREEN_SINCE = new Date("2026-11-15T05:50:19Z");

/** Whether the poller answers this question itself, for Green: an older "Address failed" one naming only CI failures (PBI 317). */
export function olderCiFailedQuestion(body: string, askedAt: Date): boolean {
  return askedAt.getTime() < CI_TO_GREEN_SINCE.getTime() && onlyCiFailures(body);
}

/**
 * The factory's answer to an older "Address failed" question that names only CI failures (PBI 317). The cell reads it
 * back as its decision: a claim at green that carries it reads CI on the PR's head, and Green's findings are its failed checks.
 */
export const CI_BACK_TO_GREEN = "Address failed only on CI. Since #292 a CI failure goes back to Green, so the factory sends the item back to Green to fix the CI failure on the PR's head, merging the base first.";

/** PBI 260's answer to a question saying the base fails in the cell, once CI passes on a newer commit of the base. */
export function basePassedAnswer(green: string, base: string, failed: string): string {
  return `CI passed on ${green}, a newer commit of the base ${base} than ${failed}, where the cell failed. The factory picks the item up again at its stage and merges the base first.`;
}

/**
 * PBI 583: the question an item waits on in NeedsInput once two board reads in a row left it out while its issue stayed
 * open and carried the opt-in `label`. It names both ways out, and the poller posts it on the issue too.
 */
export function offBoardQuestion(label: string): string {
  return `This item was taken off the board while its issue is still open and labelled "${label}". `
    + `Put it back on the board to carry on its run. Close the issue or remove its label "${label}" to withdraw it.`;
}

/** PBI 583: the factory's answer to the off-board question once a board read holds the item again. */
export const BACK_ON_BOARD = "The item is back on the board, so the factory carries on its run.";

/**
 * #964: the factory's answer to the pending-CI question of #234 about `sha`, once CI on that commit has `outcome`d.
 * It names the commit and how CI ended there, and the claim after it goes on as after a pass, or back to Green with the
 * commit's failed checks, as after a person's answer since #941.
 */
export function pendingCiAnswer(sha: string, outcome: "passed" | "failed"): string {
  return outcome === "passed"
    ? `CI passed on ${sha}, the commit this question waited on. The factory picks the item up again at the stage that asked and goes on as after a pass.`
    : `CI failed on ${sha}, the commit this question waited on. The factory sends the item back to Green with that commit's failed checks as its findings.`;
}

/**
 * #964: the commit a pending-CI question of #234 names, read from its body, or null when the body isn't that question.
 * A question asked since #941 also names it in `pending_ci`. One asked before that, under the flat 60-minute cap or a
 * repo's `ci_pending_minutes`, names it in its body alone.
 */
export function pendingCiShaOf(body: string): string | null {
  return /^CI on ([0-9A-Za-z]+) stayed pending for \d+ minutes, so the cell stopped waiting\./.exec(body.trim())?.[1] ?? null;
}

/**
 * #725: whether a pending-CI question's body names `name` among the checks still pending, as pendingCiQuestion quotes
 * them. What follows the list, such as a note on a re-run, may quote other checks, so it isn't read.
 */
export function pendingCiNames(body: string, name: string): boolean {
  if (pendingCiShaOf(body) === null) return false;
  const from = body.indexOf(" still pending: ");
  if (from < 0) return false;
  const to = body.indexOf(". Look at why the check hasn't reported", from);
  return body.slice(from, to < 0 ? undefined : to).includes(`"${name}"`);
}
