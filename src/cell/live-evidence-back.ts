// #1322: what the cell and the control plane pass each other when Open PR sends an item back to Green because only a
// change to the branch can meet the "Live evidence" line, and what the judge and each agent are told about it.
import { fenced } from "../core/fence.ts";

/**
 * The field of the Definition of Done judge's JSON answer that says what could meet a failed "Live evidence" line, which
 * the judge's prompt names in quotes: "branch" when only a change to the branch can, "body" when a new PR body on the
 * same commit could pass. An answer without it doesn't say.
 */
export const NEEDS_FIELD = "needs";
export type Needs = "branch" | "body";

/**
 * How Green's reply, when it was sent back, names the line the branch prints that shows the change is live, one it added
 * or one it found: a line of its own that starts with this, then the log line in backticks.
 */
export const EVIDENCE_LINE_MARK = "LIVE EVIDENCE LINE:";

/** Why Open PR sent the item back to Green for its live evidence: all Green's brief says about it. */
export type EvidenceBack = {
  /** The Definition of Done line that failed, as dod.md words it. */
  criterion: string;
  /** The commit the failed attempt checked. */
  sha: string;
  /** The body's "Live evidence" section, in full. */
  section: string;
  /** The log line the factory looked for and no code file on the branch prints, or absent when the judge failed the line. */
  lookedFor?: string;
  /** The judge's answer, or absent when the factory's own check failed the line. */
  answer?: string;
};

/**
 * What the next claim's context holds once the run has been sent back for its live evidence. It stays for the rest of
 * the run, so the run is sent back once. `pending` is true until a Green attempt passes after the send-back. `judged` is
 * true once an Open PR attempt's body has been checked after that, so the findings Open PR holds are newer than Green's work.
 */
export type CarriedEvidenceBack = EvidenceBack & { pending: boolean; judged: boolean };

/** For the judge, at Open PR: what to add to a failed answer about the "Live evidence" line `index`. */
export const needsNote = (index: number): string =>
  `When you answer "failed" for line ${index}, about the "Live evidence" section, add what could meet it to that line's JSON: `
  + `"${NEEDS_FIELD}":"branch" when only a change to the branch can, since the branch prints no line and has no route that would prove the change, `
  + `or "${NEEDS_FIELD}":"body" when a new PR body on the same commit could pass, as by naming another line or route the branch has. Leave it out when you can't tell.`;

/** What the judge says could meet the line, from its answers about it: null when they don't say, or don't agree. */
export function needsOf(answers: Record<string, unknown>[]): Needs | null {
  const said = new Set(answers.filter((a) => a.status !== "passed" && a.status !== "person").map((a) => a[NEEDS_FIELD]));
  const [needs] = said;
  return said.size === 1 && (needs === "branch" || needs === "body") ? needs : null;
}

/** The finding that sends the item back to Green, the same whichever claim gives it. */
export const evidenceFinding = (b: EvidenceBack): string =>
  `Only a change to the branch can meet this Definition of Done line, which failed at ${b.sha.slice(0, 7)}: ${b.criterion}`;

/** The section of Green's brief that says why it was sent back, and how to fix it. */
export const evidenceBackNote = (b: EvidenceBack): string => [
  "## Open PR sent the item back to you for its live evidence",
  `This line of the team's Definition of Done failed on the PR body, and no body written on the commit Open PR checked, \`${b.sha}\`, can meet it:`,
  b.criterion,
  b.lookedFor !== undefined
    ? `The factory looked for the log line \`${b.lookedFor}\`, which the body names, and no code file on the branch prints it.`
    : `The line's judge says only a change to the branch can meet it. Its answer:\n\n${fenced(b.answer ?? "")}`,
  `The body's "Live evidence" section:\n\n${fenced(b.section, "markdown")}`,
  "Code that prints a line as the worker starts fixes it: add one that names this change, the way the repo adds such lines, and commit it. The factory reads only the worker's own output, so a line another process prints, such as the cell API or a cell, doesn't count, nor does one the worker prints only on a rare event. If the worker already prints a line that shows the change is live, make no commit and name that line instead.",
  `Either way, end your reply with the line Open PR should name, on a line of its own:\n\n${EVIDENCE_LINE_MARK} \`<the line, as the worker prints it>\``,
].join("\n\n");

/** The log line Green's reply names after EVIDENCE_LINE_MARK, the last when it names several, or null. */
export function evidenceLineIn(reply: string): string | null {
  const named = [...reply.matchAll(/^[\s*_-]*LIVE EVIDENCE LINE:[\s*_]*`([^`\n]+)`/gim)].at(-1)?.[1]?.trim();
  return named || null;
}

/**
 * The section of Open PR's brief that says what Green did since the send-back: the commits on the branch since, each
 * as `<sha> <subject>` (null when git can't tell), and the line it named, with whether a code file on the branch prints it.
 * Once a body has been checked since Green passed (`judged`), the note gives those facts alone, so it never speaks
 * against a finding about that body, such as one that turned down the line Green named.
 */
export function sinceEvidenceBackNote(b: CarriedEvidenceBack, commits: string[] | null, named: { line: string; printed: boolean } | null): string {
  return [
    "## What Green did about the live evidence",
    `Open PR sent the item back to Green, since only a change to the branch could meet the "Live evidence" line at \`${b.sha.slice(0, 7)}\`. ${b.judged
      ? "A PR body has been checked since Green finished, so a finding above about the live evidence stands, whatever Green said."
      : "A finding about the live evidence at that commit may no longer hold. Any other finding still does."}`,
    commits === null ? "" : commits.length ? `The commits on the branch since:\n\n${fenced(commits.join("\n"))}` : "Green made no commit.",
    named === null ? "Green named no log line."
      : named.printed ? `The branch already prints the log line \`${named.line}\`, which Green named as the one that shows the change is live.${b.judged ? "" : ' Name it in the "Live evidence" section, in backticks on a line of its own, if the worker prints it. The factory reads only the worker\'s own output, so if only another process prints it, name a line the worker prints instead.'}`
        : `Green named the log line \`${named.line}\`, but no code file on the branch prints it.`,
  ].filter(Boolean).join("\n\n");
}
