// PBI 711: how a tick shares the free WIP slots between the PR work and the rest.

/**
 * The PR work is every item with an open factory PR (`pr`) and every item one of them depends on, in claim order.
 * Each such item that keeps a slot (`keeps`: idle, not held and not blocked) takes one of the `free` slots while any
 * is left, so its slot goes to no other item while its PR waits on a reviewer or on CI. When those items outnumber
 * the free slots, the ones that are `ready` (claimable now, or waiting only on CI) go first, in claim order, and the
 * ones waiting on a person (InReview, FeatureChangeRequest, an unanswered question) take what's left, so a PR that
 * waits on a reviewer never keeps a slot from one with work to do. `kept` is those items, and the tick claims each
 * that can be claimed. Below `capacity` open factory PRs the slots left over take other work as usual. At or over
 * it, `others` is 0: only PR work goes on.
 */
export function shareSlots(
  free: number, work: { id: string; pr: boolean; keeps: boolean; ready: boolean }[], capacity: number,
): { kept: string[]; others: number } {
  if (free <= 0) return { kept: [], others: 0 };
  const keeping = work.filter((w) => w.keeps);
  // Array.prototype.sort is stable, so claim order holds within the ready items and within the rest.
  const kept = keeping.sort((a, b) => Number(b.ready) - Number(a.ready)).slice(0, free).map((w) => w.id);
  return { kept, others: work.filter((w) => w.pr).length >= capacity ? 0 : free - kept.length };
}
