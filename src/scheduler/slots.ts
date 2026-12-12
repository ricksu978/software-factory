// PBI 711: how a tick shares the free WIP slots between the PR work and the rest. PBI 735: and which kept slots it lends.

/**
 * The PR work is every item with an open factory PR (`pr`) and every item one of them depends on, in claim order.
 * Each such item that keeps a slot (`keeps`: idle, not held and not blocked) takes one of the `free` slots while any
 * is left, so its slot goes to no other item while its PR waits on a reviewer. When those items outnumber the free
 * slots, the ones with work to do now go first, in claim order, then the PR items waiting on CI, and the ones waiting
 * on a person (InReview, FeatureChangeRequest, an unanswered question) take what's left, so a PR that waits on a
 * reviewer never keeps a slot from one with work to do. `kept` is the items that keep their slot, and the tick claims
 * each that can be claimed.
 * PBI 735: a PR item waiting on CI (`lending`) can't be claimed until CI finishes, so the slot it would keep is lent:
 * `lent` names those PR items, in claim order, and each lent slot takes the next item in claim order, even at or over
 * `capacity`. Below `capacity` open factory PRs the slots left over (`others`) take other work as usual. At or over it,
 * `others` is 0: only PR work and the lent slots go on.
 */
export function shareSlots(
  free: number, work: { id: string; pr: boolean; keeps: boolean; ready: boolean; lending: boolean }[], capacity: number,
): { kept: string[]; others: number; lent: string[] } {
  if (free <= 0) return { kept: [], others: 0, lent: [] };
  const rank = (w: { ready: boolean; lending: boolean }) => (w.lending ? 1 : w.ready ? 0 : 2);
  // Array.prototype.sort is stable, so claim order holds within each group.
  const taken = work.filter((w) => w.keeps).sort((a, b) => rank(a) - rank(b)).slice(0, free);
  const kept = taken.filter((w) => !w.lending).map((w) => w.id);
  const lent = taken.filter((w) => w.lending).map((w) => w.id);
  return { kept, others: work.filter((w) => w.pr).length >= capacity ? 0 : free - taken.length, lent };
}
