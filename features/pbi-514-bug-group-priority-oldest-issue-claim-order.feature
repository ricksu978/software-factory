@pbi-514
Feature: The factory claims bug items first, then the final-stage group, then by priority, then the oldest issue first
  Today the scheduler claims a standing break's bug item first, then Start now items, then the final-stage group, then
  every other item. Within each group it claims by priority, and within one priority it puts bug items first, then
  answered items, then the factory queue's order. That order is the board's order with Move up and Move down applied, so
  dragging a card on the board changes what the factory picks up next.
  With this item, a bug item comes before every item without the "bug" label, whatever its group or priority. Among the
  bug items, and among the rest, the final-stage group comes first, then priority from 1 to 5. Within one bug label,
  group and priority, answered items still come first. After them comes the item whose GitHub issue was created first,
  so the board's order no longer counts. Move up and Move down still move an item one place, but only among the items
  that share its bug label, group and priority. The move holds when the board is reordered or a newer issue joins.
  A standing break's bug item and Start now items still come before every bug item. Only an item's own "bug" label
  counts. An item that takes its group or priority from an item that depends on it doesn't take that item's label.
  Floor's "Production Line" lists the items in the new claim order.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board, GitHub
  and the cells are fakes. The factory has one free WIP slot and a review capacity of 3 unless a scenario says
  otherwise. An item has no dependencies and no labels other than the factory's own unless a scenario gives it some.
  Unless a scenario says otherwise, items' issues were created in the order the scenario names the items, and the
  board holds them in that order.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  Rule: A bug item is claimed before every item without the "bug" label, whatever its priority or group

    @ac-1
    Scenario: A Queued priority-5 bug item is claimed before a Queued priority-1 item without the label
      Given item "A" is Queued and has priority 1
      And item "B" is Queued, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

    @ac-1
    Scenario Outline: A priority-<bug p> bug item is claimed before a priority-<other p> item without the label
      Given item "A" is Queued and has priority <other p>
      And item "B" is Queued, has priority <bug p>, and carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

      Examples:
        | bug p | other p |
        | 2     | 1       |
        | 4     | 3       |
        | 5     | 2       |

    @ac-1
    Scenario: A bug item outside the final-stage group is claimed before a final-stage item without the label
      Given the factory has 2 WIP slots
      And item "F" has an open PR, is Queued to address requested changes, and has priority 1
      And item "B" is Queued, has priority 5, and carries the "bug" label
      And item "N" is Queued and has priority 1
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "F", "N" to claim, in that order
      When the scheduler ticks once
      Then items "B" and "F" are "InProgress"
      And item "N" is "Queued"

    @ac-1
    Scenario: Only the "bug" label puts an item first, not another label
      Given item "E" is Queued, has priority 1, and carries the "enhancement" label
      And item "B" is Queued, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "E" to claim, in that order

    @ac-1
    Scenario: An item that takes its priority from a bug item doesn't come first as a bug item
      Given item "H" is Queued, has priority 1, and carries the "bug" label
      And item "H" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      And item "X" is Queued and has priority 2
      And item "B" is Queued, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "D", "X" to claim, in that order

    @ac-1
    Scenario: Once the "bug" label is removed, the item goes back behind the higher-priority items
      Given item "A" is Queued and has priority 1
      And item "B" is Queued, has priority 5, and carries the "bug" label on the board
      And the poller has read the board
      When the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "A" to claim, in that order
      When someone removes the "bug" label from item "B" on the board
      And the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "A", "B" to claim, in that order

  Rule: Among the bug items, and among the rest, the final-stage group comes first, whatever the priorities

    @ac-2
    Scenario: Among bug items, a final-stage priority-5 bug item is claimed before a priority-1 bug item that isn't final-stage
      Given item "N" has an open PR, is Queued to address requested changes, and has priority 1
      And item "B" is Queued, has priority 1, and carries the "bug" label
      And item "F" has an open PR, is Queued to address requested changes, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F", "B", "N" to claim, in that order
      When the scheduler ticks once
      Then item "F" is "InProgress"
      And items "B" and "N" are "Queued"

    @ac-2
    Scenario: Among items without the label, a final-stage priority-5 item is claimed after the bug items and before a priority-1 item
      Given item "R" is Queued and has priority 1
      And item "G" has an open PR, is Queued to address requested changes, and has priority 5
      And item "Q" is Queued, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "Q", "G", "R" to claim, in that order

    @ac-2
    Scenario: Within the final-stage group and outside it, priority decides next
      Given the factory has current WIP 1 and a review capacity of 5
      And item "F5" has an open PR, is Queued to address requested changes, has priority 5, and carries the "bug" label
      And item "F2" has an open PR, is Queued to address requested changes, has priority 2, and carries the "bug" label
      And item "B4" is Queued, has priority 4, and carries the "bug" label
      And item "B1" is Queued, has priority 1, and carries the "bug" label
      And item "G3" has an open PR, is Queued to address requested changes, and has priority 3
      And item "G1" has an open PR, is Queued to address requested changes, and has priority 1
      And item "N5" is Queued and has priority 5
      And item "N2" is Queued and has priority 2
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F2", "F5", "B1", "B4", "G1", "G3", "N2", "N5" to claim, in that order

  Rule: Within one bug label, group and priority, the item whose issue was created first is claimed first, whatever the board's order

    @ac-3
    Scenario: The older issue is claimed first, though the board holds it lower
      Given items "A" and "B" are Queued, with priority 3
      And the issues of items "B" and "A" were created in that order
      And the board orders the items "A", "B"
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

    @ac-3
    Scenario: Three items of one priority are listed oldest issue first, against the board's order
      Given items "A", "B" and "C" are Queued, with priority 2
      And the issues of items "C", "A" and "B" were created in that order
      And the board orders the items "B", "A", "C"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "C", "A", "B" to claim, in that order

    @ac-3
    Scenario: Bug items of one priority are listed oldest issue first, against the board's order
      Given items "B1" and "B2" are Queued, with priority 4, and carry the "bug" label
      And the issues of items "B2" and "B1" were created in that order
      And the board orders the items "B1", "B2"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B2", "B1" to claim, in that order

    @ac-3
    Scenario: Final-stage items of one priority are listed oldest issue first, against the board's order
      Given items "F1" and "F2" have an open PR, are Queued to address requested changes, and have priority 3
      And the issues of items "F2" and "F1" were created in that order
      And the board orders the items "F1", "F2"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "F2", "F1" to claim, in that order

    @ac-3
    Scenario: An older issue doesn't go ahead of a newer one with a higher priority or the "bug" label
      Given item "X" is Queued, has priority 3, and carries the "bug" label
      And items "A", "B" and "C" are Queued, with priority 2
      And the issues of items "B", "C", "A" and "X" were created in that order
      And the board orders the items "A", "C", "B", "X"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "X", "B", "C", "A" to claim, in that order

  Rule: Reordering items on the board leaves the claim order as it was

    @ac-4
    Scenario: Dragging the cards into a new order on the board changes nothing the factory claims
      Given items "A", "B" and "C" are Queued, with priority 3
      And the issues of items "A", "B" and "C" were created in that order
      And the board orders the items "A", "B", "C"
      And the poller has read the board
      When someone reorders the board to "C", "B", "A"
      And the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "A", "B", "C" to claim, in that order
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And items "B" and "C" are "Queued"

    @ac-4
    Scenario: Moving a newer bug item to the top of the board leaves the older bug item first
      Given items "B1" and "B2" are Queued, with priority 3, and carry the "bug" label
      And the issues of items "B1" and "B2" were created in that order
      And the board orders the items "B1", "B2"
      And the poller has read the board
      When someone reorders the board to "B2", "B1"
      And the poller reads the board
      And the scheduler ticks once
      Then item "B1" is "InProgress"
      And item "B2" is "Queued"

  Rule: A standing break's bug item and Start now items still come before every bug item

    @ac-5
    Scenario: A Start now item without the label is claimed before a bug item
      Given item "S" is Queued and has priority 5
      And item "A" is Queued and has priority 1
      And item "B" is Queued, has priority 5, and carries the "bug" label
      And the poller has read the board
      When the operator presses "Start now" on item "S" with the reason "customer demo on Friday"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "S", "B", "A" to claim, in that order
      When the scheduler ticks once
      Then item "S" is "InProgress"
      And item "B" is "Queued"

    @ac-5
    Scenario: The bug item of a red main is claimed before a final-stage bug item, and Start now comes after it
      Given item "R" is the Queued bug item the factory filed because commit "m3rg001" broke "main"
      And item "F" has an open PR, is Queued to address requested changes, has priority 1, and carries the "bug" label
      And item "S" is Queued and has priority 5
      And item "A" is Queued and has priority 1
      And item "B" is Queued, has priority 5, and carries the "bug" label
      And the poller has read the board
      When the operator presses "Start now" on item "S" with the reason "customer demo on Friday"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "R", "S", "F", "B", "A" to claim, in that order
      When the scheduler ticks once
      Then item "R" is "InProgress"
      And items "S", "F", "B" and "A" are "Queued"

  Rule: Within one bug label, group and priority, an answered item still comes before a Queued one

    @ac-6
    Scenario: An answered bug item comes before a Queued bug item of its priority whose issue is older
      Given item "Q" is Queued, has priority 3, and carries the "bug" label
      And item "N" is in NeedsInput with its question answered, has priority 3, and carries the "bug" label
      And item "A" is Queued and has priority 1
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "N", "Q", "A" to claim, in that order
      When the scheduler ticks once
      Then item "N" is "InProgress"
      And item "Q" is "Queued"

    @ac-6
    Scenario: An answered item without the label comes before a Queued one of its priority whose issue is older
      Given item "Q" is Queued and has priority 4
      And item "M" is in SignOff with its sign-off answered and has priority 4
      And item "B" is Queued, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "M", "Q" to claim, in that order

    @ac-6
    Scenario: An answered item without the label still comes after a Queued bug item
      Given item "N" is in NeedsInput with its question answered and has priority 1
      And item "B" is Queued, has priority 5, and carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "N" is still in NeedsInput with its question answered

  Rule: Move up and Move down move an item one place among the items that share its bug label, group and priority, and the move holds

    @ac-7
    Scenario: Move up puts an item one place earlier among the items of its bug label, group and priority
      Given item "X" is Queued, has priority 3, and carries the "bug" label
      And item "Y" is Queued and has priority 2
      And items "A", "B" and "C" are Queued, with priority 3
      And the issues of items "X", "Y", "A", "B" and "C" were created in that order
      And the board orders the items "C", "B", "A", "Y", "X"
      And the poller has read the board
      When the operator presses "Move up" on item "C" with the reason "smaller, so it goes first"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "X", "Y", "A", "C", "B" to claim, in that order
      And the board still orders the items "C", "B", "A", "Y", "X"

    @ac-7
    Scenario: Move down puts an item one place later among the items of its bug label, group and priority
      Given items "A", "B" and "C" are Queued, with priority 3
      And the issues of items "A", "B" and "C" were created in that order
      And the board orders the items "C", "B", "A"
      And the poller has read the board
      When the operator presses "Move down" on item "A" with the reason "waiting on a design review"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "A", "C" to claim, in that order

    @ac-7
    Scenario: Move up on the first item without the label doesn't take it past a bug item
      Given item "X" is Queued, has priority 5, and carries the "bug" label
      And items "A" and "B" are Queued, with priority 1
      And the issues of items "X", "A" and "B" were created in that order
      And the poller has read the board
      When the operator presses "Move up" on item "A" with the reason "smaller, so it goes first"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "X", "A", "B" to claim, in that order

    @ac-7
    Scenario: Move down on the last bug item doesn't take it past an item without the label
      Given items "A" and "B" are Queued, with priority 5, and carry the "bug" label
      And item "C" is Queued and has priority 1
      And the issues of items "A", "B" and "C" were created in that order
      And the poller has read the board
      When the operator presses "Move down" on item "B" with the reason "waiting on a design review"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "A", "B", "C" to claim, in that order

    @ac-7
    Scenario: A move holds when the board is reordered
      Given items "A", "B" and "C" are Queued, with priority 3
      And the issues of items "A", "B" and "C" were created in that order
      And the board orders the items "C", "B", "A"
      And the poller has read the board
      When the operator presses "Move up" on item "C" with the reason "smaller, so it goes first"
      And someone reorders the board to "B", "A", "C"
      And the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "A", "C", "B" to claim, in that order

    @ac-7
    Scenario: A move holds when a newer issue joins the queue
      Given items "A", "B" and "C" are Queued, with priority 3
      And the issues of items "A", "B" and "C" were created in that order
      And the board orders the items "C", "B", "A"
      And the poller has read the board
      When the operator presses "Move up" on item "C" with the reason "smaller, so it goes first"
      And a new issue "D" is created, at the top of the board, and becomes Queued with priority 3
      And the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "A", "C", "B", "D" to claim, in that order

    @ac-7
    Scenario: The next free slot claims by the moved order
      Given items "A", "B" and "C" are Queued, with priority 3
      And the issues of items "A", "B" and "C" were created in that order
      And the board orders the items "C", "A", "B"
      And the poller has read the board
      When the operator presses "Move up" on item "B" with the reason "smaller, so it goes first"
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And items "A" and "C" are "Queued"

  Rule: Floor's "Production Line" lists the items in the new claim order

    @ac-8
    Scenario: Production Line lists bug items, then the final-stage group, then priority, then the oldest issue first
      Given item "R" is the Queued bug item the factory filed because commit "m3rg001" broke "main"
      And item "S" is Queued and has priority 4
      And item "F" has an open PR, is Queued to address requested changes, has priority 4, and carries the "bug" label
      And items "B1" and "B2" are Queued, with priority 2, and carry the "bug" label
      And item "G" has an open PR, is Queued to address requested changes, and has priority 5
      And item "N" is in NeedsInput with its question answered and has priority 1
      And items "P1" and "P2" are Queued, with priority 1
      And item "Z" is Queued and has priority 3
      And the issues of items "Z", "P2", "B2", "S", "G", "F", "P1", "B1", "N" and "R" were created in that order
      And the board orders the items "P1", "P2", "N", "Z", "G", "B1", "B2", "F", "S", "R"
      And the poller has read the board
      When the operator presses "Start now" on item "S" with the reason "customer demo on Friday"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "R", "S", "F", "B2", "B1", "G", "N", "P2", "P1", "Z" to claim, in that order

    @ac-8
    Scenario: Production Line shows a board reorder as no change
      Given items "A" and "B" are Queued, with priority 3
      And the issues of items "A" and "B" were created in that order
      And the board orders the items "B", "A"
      And the poller has read the board
      When someone reorders the board to "A", "B"
      And the poller reads the board
      And someone reorders the board to "B", "A"
      And the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "A", "B" to claim, in that order
