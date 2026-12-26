// #638: the owner-approved wording an item's "## Changes the factory's rules" section gives (src/gate/rule-changes.ts),
// as the cell's briefs carry it.
//
// - Green's brief and the PR addresser's brief hold an approved-text block: a line that is APPROVED_TEXT_HEADING, then
//   one entry per heading of the section, in its order. An entry is a line `### <label>`, the heading's own text, such
//   as `### Spec §6` or `### .factory/dor.md`, followed by that heading's After text exactly as the item gives it, its
//   quote lines kept with only the `> ` marker taken off. The
//   block runs to the next heading of level one or two, or the brief's end. An item with no such section gets no block.
// - Every Green and PR addresser brief says owner-approved text is used word for word, not reworded, and is reported
//   when it can't be used as written (WORD_FOR_WORD), under WORD_FOR_WORD_HEADING, which also ends the blocks above it.
// - The self-reviewer's brief and the PR addresser's brief hold a missing-text block, a line that is
//   MISSING_TEXT_HEADING followed by entries in the same shape, for each After text the branch's design spec section,
//   or the policy file its heading names, doesn't hold when read as prose. The block asks for a finding on each (or,
//   for the addresser, a fix), and says the branch keeps `main`'s newer words where `main` changed the same sentence
//   after the approval, and adds what the After adds. With nothing missing there is no block. The block only informs: self-review still passes or
//   fails on the reviewer's own answer.
import { isRulesFile, parseRuleChanges, placeHolds, ruleChangeAfters, SPEC_PATH } from "../gate/rule-changes.ts";

/** The line that opens the approved-text block in Green's and the PR addresser's briefs. */
export const APPROVED_TEXT_HEADING = "## Owner-approved text";

/** The line that opens the block naming each After text the branch lacks. */
export const MISSING_TEXT_HEADING = "## Owner-approved text the branch lacks";

/** The heading the word-for-word instruction sits under. */
export const WORD_FOR_WORD_HEADING = "## Using approved wording";

/** The instruction every Green and PR addresser brief carries. */
export const WORD_FOR_WORD =
  "Use owner-approved text, such as the After quotes of an item's `## Changes the factory's rules` section, word for word, never reworded, shortened, split or merged with your own words, and add no sentence of your own inside it. "
  + "If owner-approved text can't be used as written, as when it no longer fits the sentence around it, report it in your last message, naming the text and why, rather than writing your own version.";

/** The word-for-word section of a Green or PR addresser brief. */
export const wordForWordNote = (): string => `${WORD_FOR_WORD_HEADING}\n\n${WORD_FOR_WORD}`;

/** One heading's approved After text: its label, as the item's `###` heading gives it, and the text. */
export type ApprovedText = { label: string; text: string };

type Entry = ApprovedText & { change: ReturnType<typeof parseRuleChanges>[number] };

/** Each entry of the body's rules section that gives an After, with its heading's label, in the section's order. */
function approvedEntries(body: string | undefined): Entry[] {
  if (!body) return [];
  // Both read one entry per `###` heading, in order, so they line up by index. The briefs carry the After as written,
  // its quote lines kept; the comparison, and the approval's hash, use parseRuleChanges' joined form.
  const written = ruleChangeAfters(body);
  const out: Entry[] = [];
  parseRuleChanges(body).forEach((change, i) => {
    const w = written[i];
    if (change.after !== null && w?.heading && w.after !== null) out.push({ label: w.heading, text: w.after, change });
  });
  return out;
}

const entryLines = (texts: ApprovedText[]) => texts.map((t) => `### ${t.label}\n\n${t.text}`).join("\n\n");

/** The approved-text block for an item's body, or "" when it changes no rules. */
export function approvedTextBlock(body: string | undefined): string {
  const entries = approvedEntries(body);
  if (!entries.length) return "";
  return [
    APPROVED_TEXT_HEADING,
    "The owner approved the After text under each heading below, the wording that spec section or policy file holds once this item ships. Put each one in its place exactly as given.",
    entryLines(entries),
  ].join("\n\n");
}

/**
 * The After texts of `body` that the branch doesn't hold, read through `read` (a file of the branch, or null when it
 * isn't there). A heading naming no spec section or policy file of the factory is never read, nor named.
 */
export async function missingApprovedText(body: string | undefined, read: (path: string) => Promise<string | null>): Promise<ApprovedText[]> {
  const files = new Map<string, Promise<string | null>>();
  const file = (path: string) => {
    if (!files.has(path)) files.set(path, read(path).catch(() => null));
    return files.get(path)!;
  };
  const out: ApprovedText[] = [];
  for (const e of approvedEntries(body)) {
    const path = e.change.place.kind === "spec" ? SPEC_PATH : e.change.place.path;
    if (!isRulesFile(path)) continue;
    const source = await file(path);
    if (source === null || !placeHolds(source, e.change.place, e.text)) out.push({ label: e.label, text: e.text });
  }
  return out;
}

/** The missing-text block for `missing`, or "" when nothing is missing: asking the reviewer for a finding, or the addresser for a fix. */
export function missingTextBlock(missing: ApprovedText[], who: "reviewer" | "addresser" = "reviewer"): string {
  if (!missing.length) return "";
  const ask = who === "reviewer"
    ? "Give a finding on each one, quoting its text, so the fix puts it in its place word for word."
    : "Change the branch so each one stands in its place word for word, whether or not a comment asks for it.";
  return [
    MISSING_TEXT_HEADING,
    `The owner approved the After text under each heading below, and the branch doesn't hold it where the heading points: the design spec's section, or the policy file the heading names, read as prose. ${ask}`,
    "Where `main` changed the same sentence after the approval, the branch keeps `main`'s newer words there and adds what the After adds.",
    entryLines(missing),
  ].join("\n\n");
}

// #638: the worker prints this as it starts, the live evidence that the briefs carry the approved wording.
export const APPROVED_TEXT_LINE = "worker: Green's and the PR addresser's briefs carry each owner-approved After text word for word, and the self-reviewer's brief names each the branch lacks (#638)";
