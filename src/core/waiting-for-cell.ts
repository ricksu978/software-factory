// PBI 329: how Floor and the item page read a SignOff or NeedsInput item whose question has been answered, with no newer
// open question. It waits for a cell to claim it, not on a person, so both say so. Its state stays SignOff or
// NeedsInput everywhere else: in the event log, on the board, in GET /v1/floor and in every filter by state.
// The SPA's pages (web/src/pages) read it from here.

/**
 * "Approved, waiting for a cell, resumes at red" for a SignOff item whose scenarios were approved, "Sent back for
 * changes, waiting for a cell, resumes at specify" for one whose scenarios were sent back, "Answered, waiting for a
 * cell, resumes at green" for an answered NeedsInput item, without the stage when the item has no resume point, and
 * null for an item still waiting on a person or in any other state. `decision` is the last answered question's:
 * approve, changes or answer. Without one, the state words it, as an approval for SignOff.
 */
export function waitingForCell(i: { state: string; answered: boolean; decision?: string | null; resumesAt: string | null }): string | null {
  if (!i.answered) return null;
  if (i.state !== "SignOff" && i.state !== "NeedsInput") return null;
  const done = i.decision === "changes" ? "Sent back for changes"
    : i.decision === "approve" ? "Approved"
    : i.decision === "answer" ? "Answered"
    : i.state === "SignOff" ? "Approved" : "Answered";
  return `${done}, waiting for a cell${i.resumesAt ? `, resumes at ${i.resumesAt}` : ""}`;
}

/**
 * The State cell of a queued row of Floor's "Production Line". A queued SignOff or NeedsInput row is an answered one,
 * since an item still waiting on a person is in "Waiting on you" instead, so it reads as waiting for a cell, worded by
 * its decision. A Queued row passed over while CI on its stage's commit still runs reads as waiting on CI (PBI 515).
 */
export function queuedState(r: { state: string; resumes_at?: string | null; decision?: string | null; waiting_on_ci?: boolean }): string {
  // PBI 515: a Queued item the factory passes over while CI on its stage's commit still runs waits on CI, not a cell.
  if (r.waiting_on_ci) return `Waiting on CI${r.resumes_at ? `, resumes at ${r.resumes_at}` : ""}`;
  return waitingForCell({ state: r.state, answered: true, decision: r.decision ?? null, resumesAt: r.resumes_at ?? null }) ?? r.state;
}
