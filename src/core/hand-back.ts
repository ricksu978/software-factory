// #950: a cell whose request for its context failed on every try hands back its claim (src/cell/context-claim.ts), and
// the cell API records the move with this reason, which Run detail reads to show the cell's message.

/** The `reason` on the move a cell's hand-back makes. */
export const CONTEXT_FAILED = "context_failed";
