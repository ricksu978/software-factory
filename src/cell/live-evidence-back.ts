// #1322: what the cell and the control plane pass each other when Open PR sends an item back to Green because only a
// change to the branch can meet the "Live evidence" line. These are the shapes and words alone: nothing reads them yet.

/**
 * The field of the Definition of Done judge's JSON answer that says what could meet a failed "Live evidence" line, which
 * the judge's prompt names in quotes: "branch" when only a change to the branch can, "body" when a new PR body on the
 * same commit could pass. An answer without it doesn't say.
 */
export const NEEDS_FIELD = "needs";
export type Needs = "branch" | "body";

/**
 * How Green's reply names a line the branch already prints, when it was sent back and commits nothing: a line of its
 * own that starts with this, then the log line in backticks.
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
 * the run, so the run is sent back once. `pending` is true until a Green attempt passes after the send-back.
 */
export type CarriedEvidenceBack = EvidenceBack & { pending: boolean };
