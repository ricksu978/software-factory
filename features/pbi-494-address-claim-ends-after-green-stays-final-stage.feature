@pbi-494
Feature: An item whose address claim ends after green stays final-stage while its PR is open
  Today an item is final-stage while its PR is open and it's in the review loop: InReview, Queued to address
  requested changes, in address, or in the PR review that follows address. The final-stage group is claimed after
  Start now and before every other item. When CI fails on a commit address pushed, the run goes back to Green, and
  the same claim runs green, self-review and open-pr before the PR review. If that claim ends at a stage boundary,
  for instance because the factory drains or a restart is being prepared, the item waits in Queued at the stage
  after the one that passed. It still has its PR open, but it is no longer final-stage, so new work with a higher
  priority or a higher board place is claimed ahead of it, and Floor and Run detail no longer show it as final-stage.
  With this item, an item whose PR is open and whose address claim ended after green, self-review or open-pr passed
  is final-stage while it waits in Queued. The scheduler claims it with the final-stage group, ahead of every item
  outside the group, and Floor and Run detail show it as final-stage. An item at red, green, self-review or open-pr
  before its PR first opened is still not final-stage.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub and the cells are fakes. The factory has one free WIP slot and a review capacity of 3 unless a scenario
  says otherwise. An item has no dependencies and no labels other than the factory's own unless a scenario gives
  it some.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  Rule: An item whose PR is open and whose address claim ended after green passed is final-stage while it waits in Queued, and is claimed before every item outside the group

    @ac-1
    Scenario: It is claimed ahead of new work with a higher priority and a higher board place
      Given item "B" is Queued, has priority 1, and is first on the board
      And item "A" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 5
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And item "B" is "Queued"

    @ac-1
    Scenario: It is claimed ahead of an answered item with a higher priority
      Given item "N" is in NeedsInput with its question answered, has priority 1, and is first on the board
      And item "A" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 5
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And item "N" is still in NeedsInput with its question answered

    @ac-1
    # PBI 514 puts every bug item before every item without the label, so "A" carries it too.
    Scenario: Carrying the "bug" label, it is claimed ahead of a bug item with a higher priority
      Given item "G" is Queued, has priority 1, carries the "bug" label, and is first on the board
      And item "A" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 5
      And item "A" carries the "bug" label
      When the poller reads the board
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And item "G" is "Queued"

    @ac-1
    # PBI 514 puts every bug item, "G" here, before every item without the label.
    Scenario: Floor's Production Line lists it before every item outside the group without the "bug" label
      Given item "G" is Queued, has priority 1, and carries the "bug" label
      And item "N" is in NeedsInput with its question answered and has priority 1
      And item "C" is Queued and has priority 2
      And item "A" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 5
      And the board orders the items "C", "N", "G", "A"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "G", "A", "N", "C" to claim, in that order

    @ac-1
    Scenario: Within the final-stage group it is ordered by priority with the other final-stage items
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 3
      And item "A" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 2
      And the board orders the items "F", "A"
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And item "F" is "Queued"

    @ac-1
    Scenario: The item it depends on joins the final-stage group and is claimed ahead of other work
      Given item "A" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 2
      And item "A" depends on item "D" on the board
      And item "X" is Queued and has priority 1
      And item "D" is Queued and has priority 5
      And the board orders the items "X", "D", "A"
      When the poller reads the board
      And the scheduler ticks once
      Then item "D" is "InProgress"
      And item "X" is "Queued"

  Rule: The same holds when the address claim ended after self-review passed, and after open-pr passed

    @ac-2
    Scenario Outline: An item whose address claim ended after <stage> passed is claimed ahead of new work with a higher priority
      Given item "B" is Queued, has priority 1, and is first on the board
      And item "A" has an open PR, its address claim ended after <stage> passed, and it waits in Queued with priority 5
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And item "B" is "Queued"

      Examples:
        | stage       |
        | self-review |
        | open-pr     |

    @ac-2
    Scenario Outline: An item whose address claim ended after <stage> passed is listed before every item outside the group without the "bug" label
      Given item "G" is Queued, has priority 1, and carries the "bug" label
      And item "N" is in NeedsInput with its question answered and has priority 1
      And item "C" is Queued and has priority 2
      And item "A" has an open PR, its address claim ended after <stage> passed, and it waits in Queued with priority 5
      And the board orders the items "C", "N", "G", "A"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then Floor's "Production Line" lists "G", "A", "N", "C" to claim, in that order

      Examples:
        | stage       |
        | self-review |
        | open-pr     |

    @ac-2
    Scenario Outline: An item whose address claim ended after <stage> passed is ordered by priority within the final-stage group
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 3
      And item "A" has an open PR, its address claim ended after <stage> passed, and it waits in Queued with priority 2
      And the board orders the items "F", "A"
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And item "F" is "Queued"

      Examples:
        | stage       |
        | self-review |
        | open-pr     |

  Rule: An item at red, green, self-review or open-pr before its PR first opened is not final-stage

    @ac-3
    Scenario Outline: An item Queued at <stage> before its PR first opened is not final-stage, while one with its PR open is
      Given item "A" is Queued at <stage> before its PR first opened, has priority 1, and is first on the board
      And item "B" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 5
      When the operator opens Floor before the scheduler ticks
      Then Floor shows item "B" as final-stage
      And Floor doesn't show item "A" as final-stage
      And item "A"'s Run detail doesn't show it as final-stage
      And Floor's "Production Line" lists "B", "A" to claim, in that order

      Examples:
        | stage       |
        | red         |
        | green       |
        | self-review |
        | open-pr     |

    @ac-3
    Scenario Outline: An item Queued at <stage> before its PR first opened is claimed after the final-stage item
      Given item "A" is Queued at <stage> before its PR first opened, has priority 1, and is first on the board
      And item "B" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 5
      When the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"

      Examples:
        | stage       |
        | red         |
        | green       |
        | self-review |
        | open-pr     |

    @ac-3
    Scenario Outline: An item InProgress at <stage> before its PR first opened is not final-stage
      Given item "A" is InProgress at <stage> before its PR first opened
      And item "B" has an open PR, its address claim ended after green passed, and it waits in Queued
      When the operator opens Floor
      Then Floor shows item "B" as final-stage
      And Floor doesn't show item "A" as final-stage
      And item "A"'s Run detail doesn't show it as final-stage

      Examples:
        | stage       |
        | red         |
        | green       |
        | self-review |
        | open-pr     |

  Rule: Floor and Run detail show an item whose PR is open and whose address claim ended after green, self-review or open-pr passed as final-stage

    @ac-4
    Scenario Outline: Floor and Run detail show an item whose address claim ended after <stage> passed as final-stage
      Given item "A" has an open PR, its address claim ended after <stage> passed, and it waits in Queued with priority 3
      When the operator opens Floor
      Then Floor shows item "A" as final-stage
      And item "A"'s row in "Production Line" shows the "final-stage" badge
      When the operator opens item "A"'s Run detail
      Then Run detail shows item "A" is final-stage

      Examples:
        | stage       |
        | green       |
        | self-review |
        | open-pr     |

    @ac-4
    Scenario Outline: Floor shows the item's final-stage mark alongside other items, and not on items outside the group
      Given item "A" has an open PR, its address claim ended after <stage> passed, and it waits in Queued with priority 2
      And items "B" and "C" are Queued, with priorities 4 and 1
      When the operator opens Floor
      Then Floor shows these items:
        | item | priority | final-stage |
        | A    | 2        | yes         |
        | B    | 4        | no          |
        | C    | 1        | no          |

      Examples:
        | stage       |
        | green       |
        | self-review |
        | open-pr     |

    @ac-4
    Scenario: The item it depends on shows as final-stage because of it on Floor and Run detail
      Given item "A" has an open PR, its address claim ended after self-review passed, and it waits in Queued with priority 1
      And item "A" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      When the poller reads the board
      And the operator opens Floor
      Then Floor shows item "D" as final-stage because of item "A"
      When the operator opens item "D"'s Run detail
      Then Run detail shows item "D" is final-stage because item "A" depends on it
