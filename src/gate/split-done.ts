// A Split parent moves to Done once every child the factory filed for it is Done (PBI 226). The factory comments on the
// parent with each child and the PR that closed it, under this heading, then closes the parent as completed.
// PBI 426: a child whose issue a person closed as completed counts as Done, whatever state the factory holds it in.
// PBI 451: a parent whose children all closed, some of them as Not Done, closes too, as Partially Done or Not Done.
import { parentFinal, type FinalStage } from "../core/final-stage.ts";

/** The first line of the comment that tells a Split parent its children are all done. */
export const SPLIT_DONE_HEADING = "## Every child of this split is done";

/**
 * A closed child of a Split parent, with the PR that closed it, or none when its runs recorded no PR, and its final
 * stage (PBI 451), Done when it isn't given. A child that counts as Done because a person closed its issue as
 * completed, though the factory doesn't hold it in Done, is `byHand` (PBI 426).
 */
export type DoneChild = { title: string; url: string; prNumber: number | null; prUrl: string | null; final?: FinalStage; byHand?: boolean };

/** The first line of the comment that tells a Split parent its children all closed, one or more of them not Done. */
export const SPLIT_CLOSED_HEADING = "## Every child of this split is closed";

/**
 * The parent's one comment once its children have all closed: each child, in filing order, with the PR that closed it,
 * or, for a child a person closed as completed outside the factory, "closed by hand" with no PR link (PBI 426).
 * When every child is Done, it says so and the factory closes the parent as completed (PBI 226). Otherwise each child
 * that isn't Done says it closed as Not Done, and the comment gives the parent's final stage (PBI 451): Partially Done,
 * which the factory closes as completed, or Not Done, which it leaves for the Product Owner to close.
 */
export function splitDoneComment(children: DoneChild[]): string {
  const finals = children.map((c) => c.final ?? "Done");
  const lines = children.map((c, i) => {
    if (finals[i] !== "Done") return `- [${c.title}](${c.url}), closed as ${finals[i]}`;
    if (c.byHand) return `- [${c.title}](${c.url}), closed by hand`;
    const pr = c.prNumber === null ? "with no PR on record" : `closed by [PR #${c.prNumber}](${c.prUrl ?? ""})`;
    return `- [${c.title}](${c.url}), ${pr}`;
  });
  const final = parentFinal(finals);
  if (final === "Done") return `${SPLIT_DONE_HEADING}\n\n${lines.join("\n")}\n\nThe factory closes this item as completed.\n`;
  const end = final === "Partially Done"
    ? "This item is Partially Done, and the factory closes it as completed."
    : "This item is Not Done. The factory leaves it open for the Product Owner to close.";
  return `${SPLIT_CLOSED_HEADING}\n\n${lines.join("\n")}\n\n${end}\n`;
}

/** The comment's dedupe key. A parent is split once, so its id alone keys it. */
export function splitDoneKey(parentExternalId: string): string {
  return `split-done:${parentExternalId}`;
}
