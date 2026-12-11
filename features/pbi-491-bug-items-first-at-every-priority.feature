@pbi-491
Feature: A bug item comes first within its priority at priorities 2 to 5 too, not only at priority 1 and in the final-stage group
  Today the scheduler claims a standing break's bug item first, then Start now items, then the final-stage group, then
  every other item, by priority within each group. Within one priority, an item carrying the "bug" label comes before
  the rest only in the final-stage group, or outside it at claim priority 1. At priorities 2 to 5 outside the group, a
  bug item waits behind every item at its priority that is earlier in the factory queue, and behind answered items.
  Floor shows a "bug" badge on a bug item, but nothing on Floor says whether it comes first.
  With this item, outside the final-stage group a bug item comes before the rest of its priority at every priority,
  1 to 5, as it already does in the final-stage group. After the bug items, the order is as today: answered items,
  then the factory queue's order, which is the board's order with Move up and Move down applied. A higher priority,
  the final-stage group and Start now still come before a bug item. Only an item's own label counts: an item that
  takes its priority from an item that depends on it doesn't take that item's label. Floor's "Production Line" shows
  the new order, and marks each bug item that comes first at its priority as coming first as a bug item.
  PBI 514 has since put every bug item before every item without the label, whatever its group or priority, so the
  scenarios here that kept a bug item behind a higher priority or the final-stage group now say so.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub and the cells are fakes. The factory has one free WIP slot and a review capacity of 3 unless a scenario
  says otherwise. An item has no dependencies and no labels other than the factory's own unless a scenario gives it
  some.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  Rule: Outside the final-stage group, at priority 3, a bug item is claimed before the other items of that priority

    @ac-1
    Scenario: At priority 3, a bug item lower in the factory queue is claimed first
      Given items "A" and "B" are Queued, in that board order, with priority 3
      And item "B" carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

    @ac-1
    Scenario: At priority 3, an item moved up past a bug item in the factory queue is still claimed after it
      Given items "B" and "A" are Queued, in that board order, with priority 3
      And item "B" carries the "bug" label
      And the poller has read the board
      When the operator presses "Move up" on item "A" with the reason "smaller, so it goes first"
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

    @ac-1
    Scenario: At priority 3, a Queued bug item is claimed ahead of an answered item without the label
      Given item "N" is in NeedsInput with its question answered and has priority 3
      And item "B" is Queued, has priority 3, and carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "N" is still in NeedsInput with its question answered

    @ac-1
    Scenario: At priority 3, after the bug items come first, answered items and then the queue order decide as today
      Given item "N" is in NeedsInput with its question answered, has priority 3, and carries the "bug" label
      And item "M" is in SignOff with its sign-off answered and has priority 3
      And items "C" and "B" are Queued, with priority 3, and carry the "bug" label
      And item "A" is Queued and has priority 3
      And the board orders the items "A", "M", "C", "B", "N"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "N", "C", "B", "M", "A" to claim, in that order

    @ac-1
    Scenario: At priority 3, only the "bug" label puts an item first, not another label
      Given item "A" is Queued, has priority 3, and carries the "enhancement" label
      And item "B" is Queued, has priority 3, and carries the "bug" label
      And item "C" is Queued and has priority 3
      And the board orders the items "A", "C", "B"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "A", "C" to claim, in that order

  Rule: The same holds at priorities 2, 4 and 5

    @ac-2
    Scenario Outline: At priority <p>, a bug item lower in the factory queue is claimed first
      Given items "A" and "B" are Queued, in that board order, with priority <p>
      And item "B" carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

      Examples:
        | p |
        | 2 |
        | 4 |
        | 5 |

    @ac-2
    Scenario Outline: At priority <p>, the bug items come first and the factory queue orders them among themselves
      Given item "N" is Queued and has priority <p>
      And items "B1" and "B2" are Queued, with priority <p>, and carry the "bug" label
      And the board orders the items "N", "B2", "B1"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B2", "B1", "N" to claim, in that order

      Examples:
        | p |
        | 2 |
        | 4 |
        | 5 |

    @ac-2
    Scenario: With two free WIP slots, bug items at priorities 2 and 4 are each claimed ahead of their own priority
      Given the factory has two free WIP slots
      And items "A" and "B" are Queued, in that board order, with priority 2
      And item "B" carries the "bug" label
      And items "C" and "D" are Queued, in that board order, with priority 4
      And item "D" carries the "bug" label
      And the board orders the items "A", "B", "C", "D"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "D", "A", "C" to claim, in that order
      When the scheduler ticks once
      Then items "B" and "D" are "InProgress"
      And items "A" and "C" are "Queued"

  Rule: Since PBI 514, a bug item comes before every item of a higher priority and the final-stage group, and still after Start now

    @ac-3
    Scenario: A bug item comes before every item of a higher priority without the label, and before the rest of its own
      Given item "A" is Queued and has priority 3
      And item "B" is Queued, has priority 3, and carries the "bug" label
      And item "X" is Queued and has priority 2
      And item "C" is Queued and has priority 1
      And the board orders the items "A", "B", "X", "C"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "C", "X", "A" to claim, in that order
      When the scheduler ticks once
      Then item "B" is "InProgress"
      And item "C" is "Queued"

    @ac-3
    Scenario: A bug item at priority 5 comes before a priority-4 item, and before the other priority-5 items
      Given item "A" is Queued and has priority 5
      And item "B" is Queued, has priority 5, and carries the "bug" label
      And item "X" is Queued and has priority 4
      And the board orders the items "A", "B", "X"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "X", "A" to claim, in that order

    @ac-3
    Scenario: A bug item outside the final-stage group comes before the final-stage items without the label
      Given the factory has 2 WIP slots
      And item "F" has an open PR, is Queued to address requested changes, and has priority 5
      And item "Y" is Queued and has priority 2
      And item "X" is Queued, has priority 2, and carries the "bug" label
      And the board orders the items "Y", "X", "F"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "X", "F", "Y" to claim, in that order
      When the scheduler ticks once
      Then items "X" and "F" are "InProgress"
      And item "Y" is "Queued"

    @ac-3
    Scenario: A bug item comes after a Start now item, even one of a lower priority
      Given item "S" is Queued and has priority 5
      And item "Y" is Queued and has priority 3
      And item "X" is Queued, has priority 3, and carries the "bug" label
      And the board orders the items "Y", "X", "S"
      And the poller has read the board
      When the operator presses "Start now" on item "S" with the reason "customer demo on Friday"
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "S", "X", "Y" to claim, in that order
      When the scheduler ticks once
      Then item "S" is "InProgress"
      And item "X" is "Queued"

  Rule: Only an item's own "bug" label counts, never one from the item it takes its priority from

    @ac-4
    Scenario: An item at priority 3 from a bug item doesn't come first as a bug item
      Given item "H" is Queued, has priority 3, and carries the "bug" label
      And item "H" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      And item "X" is Queued and has priority 3
      And item "Y" is Queued, has priority 3, and carries the "bug" label
      And the board orders the items "D", "X", "Y", "H"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "Y", "D", "X" to claim, in that order

    @ac-4
    Scenario: An item's own "bug" label counts when it takes its priority from an item without it
      Given item "H" is Queued and has priority 2
      And item "H" depends on item "D" on the board
      And item "D" is Queued, has priority 5, and carries the "bug" label
      And item "X" is Queued and has priority 2
      And the board orders the items "X", "D", "H"
      When the poller reads the board
      And the scheduler ticks once
      Then item "D" is "InProgress"
      And item "X" is "Queued"

    @ac-4 @ac-5
    Scenario: Floor marks the bug item as coming first, but not the item that takes its priority from a bug item
      Given item "H" is Queued, has priority 4, and carries the "bug" label
      And item "H" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      And item "Y" is Queued, has priority 4, and carries the "bug" label
      When the poller reads the board
      And the operator opens Floor
      Then Floor marks item "Y" as coming first as a bug item
      And Floor doesn't mark item "D" as coming first as a bug item
      And Floor doesn't mark item "D" as a bug item

  Rule: Floor's "Production Line" shows a bug item first at its priority and marks it as coming first as a bug item

    @ac-5
    Scenario Outline: At priority <p>, Floor lists the bug item first and marks it as coming first as a bug item
      Given items "A" and "B" are Queued, in that board order, with priority <p>
      And item "B" carries the "bug" label
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "A" to claim, in that order
      And Floor marks item "B" as coming first as a bug item
      And Floor doesn't mark item "A" as coming first as a bug item

      Examples:
        | p |
        | 1 |
        | 2 |
        | 3 |
        | 4 |
        | 5 |

    @ac-5
    Scenario Outline: In the final-stage group at priority <p>, Floor marks the bug item as coming first as a bug item
      Given item "A" has an open PR, is Queued to address requested changes, and has priority <p>
      And item "B" has an open PR, is Queued to address requested changes, has priority <p>, and carries the "bug" label
      And the board orders the items "A", "B"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "A" to claim, in that order
      And Floor marks item "B" as coming first as a bug item
      And Floor doesn't mark item "A" as coming first as a bug item

      Examples:
        | p |
        | 2 |
        | 5 |

    @ac-5
    Scenario: Floor's "Production Line" shows bug items first at every priority, and the scheduler claims by it
      Given item "A" has an open PR, is Queued to address requested changes, and has priority 3
      And item "B" has an open PR, is Queued to address requested changes, has priority 3, and carries the "bug" label
      And item "C" is Queued and has priority 1
      And item "D" is Queued, has priority 1, and carries the "bug" label
      And item "E" is Queued and has priority 2
      And item "G" is Queued, has priority 2, and carries the "bug" label
      And item "J" is Queued and has priority 5
      And item "K" is Queued, has priority 5, and carries the "bug" label
      And the board orders the items "A", "B", "C", "D", "E", "G", "J", "K"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "B", "D", "G", "K", "A", "C", "E", "J" to claim, in that order
      And Floor marks items "B", "D", "G" and "K" as coming first as bug items
      When the scheduler ticks once
      Then item "B" is "InProgress"

    @ac-5
    Scenario: Once the "bug" label is removed, Floor puts the item back in queue order and stops marking it
      Given items "A", "B" and "C" are Queued, in that board order, with priority 3
      And items "B" and "C" carry the "bug" label on the board
      And the poller has read the board
      When someone removes the "bug" label from item "B" on the board
      And the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "C", "A", "B" to claim, in that order
      And Floor marks item "C" as coming first as a bug item
      And Floor doesn't mark item "B" as coming first as a bug item
