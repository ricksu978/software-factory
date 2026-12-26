// The PBI state machine (spec §5, plan Task 3). Pure: no I/O, no clock.

export type ItemState =
  | "Eligible" | "NotReady" | "Queued" | "InProgress" | "SignOff" | "NeedsInput"
  | "InReview" | "Accepted" | "Done" | "Failed" | "Abandoned" | "Split"
  // PBI 364: a stage after sign-off asked to change a locked feature file, and the item waits on the owner.
  | "FeatureChangeRequest";

export type ItemEvent =
  | "readiness_failed" | "item_edited" | "ready" | "claimed" | "scenarios_written" | "blocked"
  | "pr_opened" | "changes_requested" | "merged" | "approvals_met" | "dod_verified" | "dod_failed"
  | "retries_exhausted" | "timed_out" | "lease_expired" | "usage_limited" | "policy_changed"
  | "requeued" | "reopened_signoff" | "reopened_question" | "criteria_changed" | "withdrawn"
  | "returned" | "split_filed" | "children_done" | "children_not_done" | "rechecked" | "rule_change_approved" | "rules_edited"
  | "feature_change_requested" | "feature_change_decided" | "ci_superseded" | "requeued_merged"
  | "ci_pending" | "attempt_failed" | "cell_died" | "merged_while_queued" | "stalled" | "ci_finished" | "taken_off_board" | "back_on_board"
  | "rate_limited";

const edges: [ItemState, ItemEvent, ItemState][] = [
  ["Eligible", "readiness_failed", "NotReady"],
  ["NotReady", "item_edited", "Eligible"],
  ["NotReady", "policy_changed", "Eligible"],
  ["Eligible", "ready", "Queued"],
  ["Queued", "claimed", "InProgress"],
  ["SignOff", "claimed", "InProgress"],
  ["NeedsInput", "claimed", "InProgress"],
  ["InProgress", "scenarios_written", "SignOff"],
  ["InProgress", "blocked", "NeedsInput"],
  ["InProgress", "pr_opened", "InReview"],
  // A stage after sign-off asks to change a locked feature file, and the item waits on the owner (PBI 364).
  ["InProgress", "feature_change_requested", "FeatureChangeRequest"],
  ["InReview", "changes_requested", "Queued"],
  ["InReview", "merged", "Accepted"],
  ["InProgress", "merged", "Accepted"],
  // A person may merge the PR while the item waits on the owner about a feature change (PBI 364).
  ["FeatureChangeRequest", "merged", "Accepted"],
  // The Product Owner approves or turns down the request, and the run resumes at the stage that asked (PBI 365).
  ["FeatureChangeRequest", "feature_change_decided", "Queued"],
  // A person may merge the PR while the item waits on a question asked after the PR opened (PBI 194).
  ["NeedsInput", "merged", "Accepted"],
  // A person may merge the PR while the item waits Queued at address or pr-review, and the poller or the webhook notices
  // (#596). Its own event, since PBI 7's table of `merged` edges leaves Queued out.
  ["Queued", "merged_while_queued", "Accepted"],
  // PBI 583: a second board read in a row left the item out while its issue stayed open and labelled, so the factory
  // asks the owner whether to withdraw it. Once a read holds it again, an item moved from InReview goes back there; one
  // moved from Queued or InProgress has its question answered, and the scheduler claims it from NeedsInput.
  ...(["Queued", "InProgress", "InReview"] as const).map((s): [ItemState, ItemEvent, ItemState] => [s, "taken_off_board", "NeedsInput"]),
  ["NeedsInput", "back_on_board", "InReview"],
  ["InReview", "approvals_met", "Accepted"], // Phase 1. In Phase 0 a merge is `merged`, a person's or the factory's (PBI 181).
  ["Accepted", "dod_verified", "Done"],
  ["Accepted", "dod_failed", "Failed"],
  ["InProgress", "retries_exhausted", "Failed"],
  ["NeedsInput", "timed_out", "Abandoned"],
  // #964: CI finished on the commit the item's pending-CI question names, so the poller answers the question itself
  // and the item goes back to Queued at the stage that asked.
  ["NeedsInput", "ci_finished", "Queued"],
  ["SignOff", "timed_out", "Abandoned"],
  ["InProgress", "lease_expired", "Queued"],
  // PBI 549: the item's lease ran out for the third time in a row at one stage, so its cell keeps dying there.
  ["InProgress", "cell_died", "Failed"],
  ["InProgress", "usage_limited", "Queued"],
  // PBI 739: the stall check failed the item's attempt, silent past the stall timeout or its cell gone without a result,
  // and the stage has tries left. The item goes back to Queued at once, its lease released, and the next claim retries.
  ["InProgress", "stalled", "Queued"],
  // PBI 423: a stage waiting on CI for its own commit, whose run a later push to the branch cancelled, ends its claim
  // without charging the attempt, and the item goes back to Queued at the same stage.
  ["InProgress", "ci_superseded", "Queued"],
  // PBI 515: a stage that pushed a commit and finds CI on it still running ends its claim without charging the attempt,
  // and the item goes back to Queued at the same stage. The scheduler claims it again once that CI run finishes.
  ["InProgress", "ci_pending", "Queued"],
  // #1167: a stage whose call GitHub's rate limit still refused after all of the cell's tries ends its claim without
  // charging the attempt, and the item goes back to Queued at the same stage. The event names the reset.
  ["InProgress", "rate_limited", "Queued"],
  // PBI 634: a stage attempt that failed on its push ends its claim at once, rather than when its lease runs out, and
  // the item goes back to Queued at the same stage. The event names the failed attempt and carries its message.
  ["InProgress", "attempt_failed", "Queued"],
  ["Failed", "requeued", "Queued"],
  ["Abandoned", "requeued", "Queued"],
  ["Abandoned", "reopened_signoff", "SignOff"],
  ["Abandoned", "reopened_question", "NeedsInput"],
  // Backlog changes (spec §5) reach every state that holds or awaits a run.
  ...(["Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "FeatureChangeRequest"] as const).flatMap(
    (s): [ItemState, ItemEvent, ItemState][] => [[s, "withdrawn", "Abandoned"], [s, "criteria_changed", "Queued"]],
  ),
  // An item that leaves the backlog before it's Queued is withdrawn too, and one withdrawn from either state that gets
  // its label back returns to Eligible, so it meets the readiness gate again (PBI 168). The poller only fires
  // `returned` for such an item: one withdrawn from Queued or later stays gone.
  ["Eligible", "withdrawn", "Abandoned"],
  ["NotReady", "withdrawn", "Abandoned"],
  ["Abandoned", "returned", "Eligible"],
  // A parent whose split is filed as child issues, its opt-in label off, rests in Split (PBI 225). The work goes on in
  // the children, so its label coming back or a policy change never gates it again.
  ["NotReady", "split_filed", "Split"],
  // Split's ways out: every child the factory filed for the parent closed (PBI 226). With one of them Done, the parent
  // goes to Done, as Done or Partially Done (PBI 451). With every one closed as Not Done, it goes to Abandoned.
  ["Split", "children_done", "Done"],
  ["Split", "children_not_done", "Abandoned"],
  // A parent split before PBI 225 lost its label once its split was filed and was withdrawn from NotReady to Abandoned.
  // Its children carrying their split markers, it moves on to Split, once (PBI 228).
  ["Abandoned", "split_filed", "Split"],
  // A Failed item's re-check finds today's post-merge rules no longer say its merge broke main, so it's Accepted again
  // and waits on main or goes to Done as an Accepted item does (PBI 369).
  ["Failed", "rechecked", "Accepted"],
  // A person re-queues a Failed item whose PR merged. Its work is already on main, so it's Accepted again on the same
  // run and waits on main, rather than starting a new run (PBI 440). The factory's own re-check never fires this.
  ["Failed", "requeued_merged", "Accepted"],
  // The owner's approval of an item's change to the factory's own rules is a readiness input that changed, so the item
  // waiting for it goes back through the rest of the readiness check (PBI 395).
  ["NotReady", "rule_change_approved", "Eligible"],
  // A Queued or later item whose "Changes the factory's rules" section no longer reads as the owner approved it meets
  // the readiness check again, which leaves it waiting for a new approval, so nothing built from the edit ships (PBI 395).
  ...(["Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "FeatureChangeRequest"] as const).map(
    (s): [ItemState, ItemEvent, ItemState] => [s, "rules_edited", "Eligible"],
  ),
];

const table = new Map(edges.map(([from, event, to]) => [`${from}:${event}`, to]));

/** The state `event` moves an item in `from` to, or null when the diagram draws no such edge. */
export function next(from: ItemState, event: ItemEvent): ItemState | null {
  return table.get(`${from}:${event}`) ?? null;
}

/** An operator override always succeeds. The caller logs it as an override event. */
export function overrideTo(_from: ItemState, to: ItemState): ItemState {
  return to;
}
