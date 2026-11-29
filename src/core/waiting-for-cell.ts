// PBI 329: how Floor and the item page read a SignOff or NeedsInput item whose question has been answered, with no newer
// open question. It waits for a cell to claim it, not on a person, so both say so. Its state stays SignOff or
// NeedsInput everywhere else: in the event log, on the board, in GET /v1/floor and in every filter by state.
// Today's dashboard (src/http/views.ts) and the SPA's pages (web/src/pages) both read it from here.

/**
 * "Approved, waiting for a cell, resumes at red" for an approved SignOff item, "Answered, waiting for a cell, resumes at
 * green" for an answered NeedsInput item, without the stage when the item has no resume point, and null for an item
 * still waiting on a person or in any other state.
 */
export function waitingForCell(i: { state: string; answered: boolean; resumesAt: string | null }): string | null {
  if (!i.answered) return null;
  const done = i.state === "SignOff" ? "Approved" : i.state === "NeedsInput" ? "Answered" : null;
  if (!done) return null;
  return `${done}, waiting for a cell${i.resumesAt ? `, resumes at ${i.resumesAt}` : ""}`;
}

/**
 * The State cell of a queued row of Floor's "Production Line". A queued SignOff or NeedsInput row is an answered one,
 * since an item still waiting on a person is in "Waiting on you" instead, so it reads as waiting for a cell.
 */
export function queuedState(r: { state: string; resumes_at?: string | null }): string {
  return waitingForCell({ state: r.state, answered: true, resumesAt: r.resumes_at ?? null }) ?? r.state;
}
