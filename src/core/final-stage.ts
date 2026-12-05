// PBI 451: the final stage an item closes at. Pure: no I/O.

/** The stages a closed PBI ends in. */
export type FinalStage = "Done" | "Not Done" | "Partially Done";

/** A split parent's final stage from its children's: Done or Not Done when they all agree, Partially Done otherwise. */
export function parentFinal(children: FinalStage[]): FinalStage {
  if (children.every((s) => s === "Done")) return "Done";
  if (children.every((s) => s === "Not Done")) return "Not Done";
  return "Partially Done";
}

/** The states an item is in before the factory has taken it up. One withdrawn from them was never worked on. */
const BEFORE_QUEUE: readonly string[] = ["Eligible", "NotReady"];

/**
 * The final stage a move from `from` to `to` closes the item at, or null when it leaves the item open. A move to Done
 * closes it as Done, or as the `parentFinal` a Split parent's move carries. A move to Abandoned from Queued or later, as
 * the Product Owner's withdrawal of the item from the board or the closing of its PR is, closes it as Not Done. One
 * withdrawn before it was Queued was never worked on, and may come back through the gate, so it stays open.
 */
export function finalOfMove(from: string, to: string, parent?: FinalStage): FinalStage | null {
  if (to === "Done") return from === "Split" && parent ? parent : "Done";
  if (to === "Abandoned" && !BEFORE_QUEUE.includes(from)) return "Not Done";
  return null;
}
