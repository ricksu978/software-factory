@pbi-735 @db
Feature: A slot kept for a PR is lent to other work while CI on the PR runs, and taken back at the next stage boundary
  Under #711 each item with an open factory PR keeps one WIP slot until its PR closes, whether a cell works on it
  right now or not. While CI on that PR runs, the slot sits empty, because the item can't be claimed until CI
  finishes. At or over review_capacity, only PR items work, and any other cell is told to end its claim at its next
  stage boundary.
  With this item, a PR item's kept slot is lent while CI on its PR runs and the item isn't claimed. A PR item waits on
  CI when it's Queued at pr-review, or its claim ended there, while a check on its PR's head still runs. The lent slot
  takes the next item in claim order, as a free slot would, even at or over review_capacity. At or over
  review_capacity, a lent slot never takes an item whose next stage is open-pr, and an item working in a lent slot
  hands back its claim rather than open a PR, so no new PR opens.
  When CI on the lender's PR finishes and no slot is free, the item in the lent slot is told on its lease renewal to
  end its claim at its next stage boundary, as under a drain (PBI 379). Once it does, the PR item is claimed on the
  next tick. A PR item that can be claimed comes before every other Queued item when a slot frees, unless a standing
  break on main has a bug item waiting, which comes first (PBI 562).
  A slot kept for a PR item waiting on a reviewer isn't lent. At or over review_capacity, an item in a slot not kept
  for a PR still ends its claim at its next stage boundary, as under #711.
  These scenarios replace the scenarios of #711 in which a slot kept for a PR item stays empty while CI on its PR
  runs: the first two scenarios of its rule for a claim that ended on running CI, the first tick of its outline under
  that rule, and its scenario in which the PR item first in claim order keeps its slot while CI on its PR runs.
  A "new" item is one whose run has never started. Every scenario needs Postgres, which each test starts for itself,
  so cells and CI both run them. The board, GitHub, CI and the cells are fakes.

  Background:
    Given the control plane is running with a fake board

  Rule: While CI on an open factory PR runs, the slot kept for its item is lent to the next item in claim order

    @ac-1
    Scenario: With two open factory PRs both waiting on CI, both slots take the next items in claim order
      Given the factory has current WIP 2 and a review capacity of 4
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And item "P2" has an open factory PR whose head is "c0ffee2", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And items "A", "B" and "C" are new and Queued, in that claim order
      When the scheduler ticks once
      Then items "A" and "B" are "InProgress"
      And exactly two cells have started, one for each of "A" and "B"
      And items "P1", "P2" and "C" are "Queued"

    @ac-1
    Scenario: The lent slots go by claim order, so an item part-way through its run comes before a new item behind it
      Given the factory has current WIP 2 and a review capacity of 4
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And item "P2" has an open factory PR whose head is "c0ffee2", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And item "R" is Queued with its run part-way through, resuming from "green"
      And items "N1" and "N2" are new and Queued
      And items "R", "N1" and "N2" are in that claim order
      When the scheduler ticks once
      Then items "R" and "N1" are "InProgress"
      And item "N2" is "Queued"

    @ac-1
    Scenario: A slot kept for a PR waiting on a reviewer isn't lent, so only the PR waiting on CI lends its slot
      Given the factory has current WIP 2 and a review capacity of 4
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And items "A" and "B" are new and Queued, in that claim order
      When the scheduler ticks once
      Then item "A" is "InProgress"
      And exactly one cell has started, for item "A"
      And item "B" is "Queued"

    @ac-2
    Scenario: The slot freed by a claim that ended on running CI goes to the next item in claim order
      Given the factory has current WIP 1 and a review capacity of 3
      And item "P" has an open factory PR and is InProgress at pr-review in a cell, holding the only WIP slot
      And item "B" is new and Queued, and next in line
      When item "P"'s cell ends its claim because CI on its PR's head "c0ffee1" is still running
      And the scheduler ticks once
      Then item "P" is "Queued" at pr-review
      And item "B" is "InProgress"
      And exactly one cell has started, for item "B"

    @ac-2
    Scenario: While CI on the lender's PR still runs, the item in the lent slot carries on across ticks
      Given the factory has current WIP 1 and a review capacity of 3
      And item "P" has an open factory PR and is InProgress at pr-review in a cell, holding the only WIP slot
      And item "B" is new and Queued, and next in line
      When item "P"'s cell ends its claim because CI on its PR's head "c0ffee1" is still running
      And the scheduler ticks once
      And the scheduler ticks once
      And the cell started for item "B" renews its lease
      Then item "B" is "InProgress"
      And item "P" is "Queued" at pr-review
      And that renewal tells the cell to carry on
      And that renewal doesn't tell the cell to end its claim at the next stage boundary

  Rule: When CI on the lender's PR finishes and no slot is free, the item in the lent slot hands back at its next stage boundary and the PR item is claimed

    @ac-3
    Scenario Outline: CI finishing with the check <result> takes the lent slot back at the borrower's next stage boundary
      Given the factory has current WIP 1 and a review capacity of 3
      And item "A" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued with its run part-way through, resuming from "green"
      When the scheduler ticks once
      Then item "B" is "InProgress"
      When CI on "c0ffee1" finishes with the check "ci" <result>
      And the scheduler ticks once
      And the cell started for item "B" renews its lease
      Then that renewal tells the cell to carry on
      And that renewal tells the cell to end its claim at the next stage boundary
      And item "B" is "InProgress"
      And item "A" is "Queued"
      When green passes and the cell started for item "B" ends its claim at the stage boundary
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And item "B" is "Queued"
      And item "B"'s run resumes from "self-review"

      Examples:
        | result |
        | passed |
        | failed |

    @ac-3 @regression
    Scenario: When CI finishes and a slot is free, the PR item takes the free slot and the item in the lent slot isn't told to hand back
      Given the factory has current WIP 2 and a review capacity of 3
      And item "A" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And item "B" is new and Queued, and the only other Queued item
      When the scheduler ticks once
      Then item "B" is "InProgress"
      When CI on "c0ffee1" finishes with the check "ci" passed
      And the scheduler ticks once
      And the cell started for item "B" renews its lease
      Then item "A" is "InProgress"
      And that renewal tells the cell to carry on
      And that renewal doesn't tell the cell to end its claim at the next stage boundary

  Rule: When a slot frees, a PR item that can be claimed comes first, unless a standing break on main has a bug item waiting

    @ac-4
    Scenario: The slot handed back from a loan goes to the PR item ahead of a higher-priority item first on the board
      Given the factory has current WIP 1 and a review capacity of 3
      And item "A" has an open factory PR whose head is "c0ffee1", is Queued at pr-review, and has priority 5
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued with its run part-way through, resuming from "green", and next in line
      And item "N" is new and Queued, has priority 1, and is next in line after "B"
      When the scheduler ticks once
      Then item "B" is "InProgress"
      When CI on "c0ffee1" finishes with the check "ci" passed
      And the scheduler ticks once
      And green passes and the cell started for item "B" ends its claim at the stage boundary
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And items "B" and "N" are "Queued"

    @ac-4
    Scenario: With a standing break on main, its bug item is claimed ahead of the PR item when the lent slot frees
      Given the factory has current WIP 1 and a review capacity of 3
      And item 480 merged into "main" as commit "m3rg001"
      And item "A" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued with its run part-way through, resuming from "green"
      When the scheduler ticks once
      Then item "B" is "InProgress"
      When CI on "c0ffee1" finishes with the check "ci" passed
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      And green passes and the cell started for item "B" ends its claim at the stage boundary
      And the scheduler ticks once
      Then item "BUG" is "InProgress"
      And item "A" is "Queued"
      And item "B" is "Queued"

  Rule: At or over review capacity, a lent slot takes work, but never an item whose next stage is open-pr, and no PR opens from it

    @ac-5
    Scenario: At capacity, the two lent slots take the new item and the Green item, and the open-pr item isn't claimed
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And item "P2" has an open factory PR whose head is "c0ffee2", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And item "O" is Queued with its run part-way through, resuming from "open-pr"
      And item "N" is new and Queued
      And item "G" is Queued with its run part-way through, resuming from "green"
      And items "O", "N" and "G" are in that claim order
      When the scheduler ticks once
      Then items "N" and "G" are "InProgress"
      And exactly two cells have started, one for each of "N" and "G"
      And item "O" is "Queued"

    @ac-5
    Scenario: At capacity with one lent slot, an open-pr item first in claim order is passed over for the item behind it
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And item "O" is Queued with its run part-way through, resuming from "open-pr"
      And item "G" is Queued with its run part-way through, resuming from "green"
      And items "O" and "G" are in that claim order
      When the scheduler ticks once
      Then item "G" is "InProgress"
      And exactly one cell has started, for item "G"
      And item "O" is "Queued"

    @ac-5
    Scenario: At capacity, the item in a lent slot carries on while CI on the lender's PR still runs
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And item "P2" has an open factory PR whose head is "c0ffee2", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And item "G" is Queued with its run part-way through, resuming from "green"
      When the scheduler ticks once
      And the cell started for item "G" renews its lease
      Then item "G" is "InProgress"
      And that renewal tells the cell to carry on
      And that renewal doesn't tell the cell to end its claim at the next stage boundary

    @ac-6
    Scenario: At capacity, an item in a lent slot whose self-review passes hands back its claim and opens no PR
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And item "P2" has an open factory PR whose head is "c0ffee2", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And item "R" is Queued with its run part-way through, resuming from "self-review"
      When the scheduler ticks once
      Then item "R" is "InProgress"
      When self-review passes in the cell started for item "R"
      Then that cell ends its claim at the stage boundary
      And item "R" is "Queued"
      And item "R"'s run resumes from "open-pr"
      And no PR has opened for item "R"
      And the factory has 2 open factory PRs

    @ac-6
    Scenario: After the item in a lent slot hands back before open-pr, the slot goes on to the next item while CI still runs
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And item "P2" has an open factory PR whose head is "c0ffee2", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And item "R" is Queued with its run part-way through, resuming from "self-review"
      And items "N" and "M" are new and Queued
      And items "R", "N" and "M" are in that claim order
      When the scheduler ticks once
      Then items "R" and "N" are "InProgress"
      And item "M" is "Queued"
      When self-review passes in the cell started for item "R"
      And the scheduler ticks once
      Then item "M" is "InProgress"
      And item "R" is "Queued"
      And item "R"'s run resumes from "open-pr"
      And no PR has opened for item "R"

  Rule: At or over review capacity, an item in a slot not kept for a PR still hands back its claim at its next stage boundary

    @ac-7 @regression
    Scenario: At capacity, the cell in the slot not kept for a PR is told to end its claim at its next stage boundary
      Given the factory has current WIP 3 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And item "A" is running in cell "cell-a" with a live lease
      And item "C" is new and Queued
      When the scheduler ticks once
      And cell "cell-a" renews its lease
      Then cell "cell-a"'s renewal tells it to carry on
      And cell "cell-a"'s renewal tells it to end its claim at the next stage boundary
      And item "A" is "InProgress"
      And item "C" is "Queued"
      And no cell has started
