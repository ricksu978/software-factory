// PBI 711: how a tick shares the free WIP slots between the PR work and the rest.

/**
 * The PR work is every item with an open factory PR (`pr`) and every item one of them depends on, in claim order.
 * Each such item that keeps a slot (`keeps`: idle, not held and not blocked) takes one of the `free` slots in that
 * order while any is left, so its slot goes to no other item while its PR waits on a reviewer or on CI. `kept` is
 * those items, and the tick claims each that can be claimed. Below `capacity` open factory PRs the slots left over
 * take other work as usual. At or over it, `others` is 0: only PR work goes on.
 */
export function shareSlots(free: number, work: { id: string; pr: boolean; keeps: boolean }[], capacity: number): { kept: string[]; others: number } {
  if (free <= 0) return { kept: [], others: 0 };
  const kept = work.filter((w) => w.keeps).slice(0, free).map((w) => w.id);
  return { kept, others: work.filter((w) => w.pr).length >= capacity ? 0 : free - kept.length };
}
