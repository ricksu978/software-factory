@pbi-383 @regression
Feature: Floor lists the final-stage items in the order the claim takes them
  The factory claims the final-stage group by priority from 1 to 5. Within one priority it takes the "bug" items
  first, then answered items, then the rest in the factory queue's order. Floor should show the owner the
  final-stage items in that same order, so the owner can see which one the factory takes next.
  When this item was written, Floor had a "Final stage" list of its own. Since #434, final-stage items appear in
  Floor's "Production Line", which holds the factory's queued work. These scenarios check that Production Line
  shows the final-stage items in the claim's order.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub and the cells are fakes. The factory has one free WIP slot and a review capacity of 3 unless a scenario
  says otherwise. An item has no dependencies and no labels other than the factory's own unless a scenario gives it
  some. Unless a scenario says otherwise, the items' issues were created in the order the scenario names the items,
  and the board holds the items in that order.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  Rule: Within one priority, a final-stage "bug" item is listed before a final-stage item without the label

    @ac-1
    Scenario: A final-stage bug item is listed before a final-stage item of the same priority that the board holds higher
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "B" has an open PR, is Queued to address requested changes, has priority 2, and carries the "bug" label
      And the board orders the items "F", "B"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "F" to claim, in that order
      When the scheduler ticks once
      Then item "B" is "InProgress"
      And item "F" is "Queued"

    @ac-1
    Scenario: A final-stage bug item whose issue is newer is still listed first
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 3
      And item "B" has an open PR, is Queued to address requested changes, has priority 3, and carries the "bug" label
      And the issues of items "F" and "B" were created in that order
      When the poller reads the board
      And the operator opens the SPA's Floor before the scheduler ticks
      Then the SPA's Floor's "Production Line" lists "B", "F" to claim, in that order
      And the SPA's Floor marks item "B" as a bug item

    @ac-1
    Scenario: Only the "bug" label puts a final-stage item first, not another label
      Given item "E" has an open PR, is Queued to address requested changes, has priority 2, and carries the "enhancement" label
      And item "B" has an open PR, is Queued to address requested changes, has priority 2, and carries the "bug" label
      And the board orders the items "E", "B"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "E" to claim, in that order

  Rule: Within one priority and without the "bug" label, an answered final-stage item is listed before a Queued one

    @ac-2
    Scenario: An answered item in the final-stage group is listed before a Queued final-stage item of the same priority
      Given item "A" has an open PR and is InReview, with priority 2
      And item "A" depends on item "D" on the board
      And item "D" is in NeedsInput with its question answered
      And item "Q" has an open PR, is Queued to address requested changes, and has priority 2
      And the board orders the items "Q", "D"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "D", "Q" to claim, in that order
      When the scheduler ticks once
      Then item "D" is "InProgress"
      And item "Q" is "Queued"

    @ac-2
    Scenario: An answered final-stage item is listed first though the Queued one's issue is older
      Given item "Q" has an open PR, is Queued to address requested changes, and has priority 4
      And item "A" has an open PR and is InReview, with priority 4
      And item "A" depends on item "D" on the board
      And item "D" is in SignOff with its sign-off answered
      And the issues of items "Q", "A" and "D" were created in that order
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "D", "Q" to claim, in that order

    @ac-2
    Scenario: A NeedsInput final-stage item whose question isn't answered yet is not listed ahead of the Queued one
      Given item "A" has an open PR and is InReview, with priority 2
      And item "A" depends on item "D" on the board
      And item "D" is in NeedsInput with its question unanswered
      And item "Q" has an open PR, is Queued to address requested changes, and has priority 2
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "Q" to claim first

  Rule: Within one priority, with no "bug" label and none answered, final-stage items are listed in the factory queue's order

    @ac-3
    Scenario: Two final-stage items of one priority are listed in the factory queue's order, not the board's
      Given items "F1" and "F2" have an open PR, are Queued to address requested changes, and have priority 3
      And the issues of items "F2" and "F1" were created in that order
      And the board orders the items "F1", "F2"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F2", "F1" to claim, in that order
      When the scheduler ticks once
      Then item "F2" is "InProgress"
      And item "F1" is "Queued"

    @ac-3
    Scenario: A Move up on a final-stage item changes its place in the list as it does in the claim
      Given items "F1", "F2" and "F3" have an open PR, are Queued to address requested changes, and have priority 3
      And the issues of items "F1", "F2" and "F3" were created in that order
      And the poller has read the board
      When the operator presses "Move up" on item "F3" with the reason "smaller, so it goes first"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F1", "F3", "F2" to claim, in that order
      When the scheduler ticks once
      Then item "F1" is "InProgress"
      And items "F3" and "F2" are "Queued"

  Rule: Among final-stage items that match on the "bug" label, priority still comes before answers and the queue's order

    @ac-4
    Scenario: A priority-1 final-stage item is listed before a priority-2 one
      Given item "F2" has an open PR, is Queued to address requested changes, and has priority 2
      And item "F1" has an open PR, is Queued to address requested changes, and has priority 1
      And the board orders the items "F2", "F1"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F1", "F2" to claim, in that order
      When the scheduler ticks once
      Then item "F1" is "InProgress"
      And item "F2" is "Queued"

    @ac-4
    Scenario: Between two final-stage bug items, the priority-1 one is listed first though its issue is newer
      Given item "B2" has an open PR, is Queued to address requested changes, has priority 2, and carries the "bug" label
      And item "B1" has an open PR, is Queued to address requested changes, has priority 1, and carries the "bug" label
      And the issues of items "B2" and "B1" were created in that order
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B1", "B2" to claim, in that order

    @ac-4
    Scenario: A priority-1 final-stage item is listed before an answered priority-2 final-stage item
      Given item "A" has an open PR and is InReview, with priority 2
      And item "A" depends on item "D" on the board
      And item "D" is in NeedsInput with its question answered
      And item "F1" has an open PR, is Queued to address requested changes, and has priority 1
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F1", "D" to claim, in that order
