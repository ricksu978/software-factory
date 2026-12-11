@pbi-711 @db
Feature: Review capacity caps the factory's own open PRs, and each open PR keeps a WIP slot for its item until it closes
  An open factory PR is a pull request the factory opened for an item's run that hasn't merged or closed yet. A pull
  request a person opened is never one, even in a repo the factory works on.
  Today the scheduler counts toward review_capacity the items waiting on a person: those in InReview or
  FeatureChangeRequest, and those in SignOff or NeedsInput with a question nobody has answered. At that count it
  claims only work already in flight, and it never asks a running cell to stop early. An item whose PR is open
  holds a WIP slot only while a cell works on it. While its PR waits on a reviewer or on CI, its slot goes to the
  next item in line (PBI 515).
  With this item, review_capacity counts open factory PRs. An item in SignOff whose question is unanswered isn't
  counted. Each item with an open factory PR keeps one WIP slot until its PR closes, whether a cell works on it
  right now or not, so the slot goes to no other item while the PR waits on a reviewer or on CI. Once that item
  can be claimed, it takes its slot on the next tick.
  While the open factory PRs are below review_capacity, the slots not kept for PR items take work as usual, new
  items included. While they're at or over review_capacity, only PR items work. A cell working on any other item is
  told, on its lease renewal, to finish its stage and end its claim at the next stage boundary, as under a drain
  (PBI 379). No other item is claimed, whether its run has started or not. With more open factory PRs than slots,
  the slots go to the PR items in claim order. When a PR merges, its slot is free for other work on the next tick.
  These scenarios replace the scenarios of PBI 515 and PBI 320 in which the only free slot goes to the next item
  in line while an item's open PR waits on a reviewer or on CI.
  A "new" item is one whose run has never started. Every scenario needs Postgres, which each test starts for
  itself, so cells and CI both run them. The board, GitHub and the cells are fakes.

  Background:
    Given the control plane is running with a fake board

  Rule: Below review capacity, each item with an open factory PR keeps one slot and the other slots take work as usual

    @ac-2
    Scenario: With one open factory PR waiting on a reviewer, the other three slots start new items
      Given the factory has current WIP 4 and a review capacity of 2
      And item "P" has an open factory PR and is InReview, waiting on a reviewer
      And items "A", "B", "C" and "D" are new and Queued, in that claim order
      When the scheduler ticks once
      Then items "A", "B" and "C" are "InProgress"
      And item "D" is "Queued"
      And exactly three cells have started, one for each of "A", "B" and "C"

    @ac-2
    Scenario: With one open factory PR, items already running carry on and one new item fills the last slot
      Given the factory has current WIP 4 and a review capacity of 2
      And item "P" has an open factory PR and is InReview, waiting on a reviewer
      And item "A" is running in cell "cell-a" with a live lease
      And item "B" is running in cell "cell-b" with a live lease
      And items "C" and "D" are new and Queued, in that claim order
      When the scheduler ticks once
      And cell "cell-a" renews its lease
      And cell "cell-b" renews its lease
      Then item "C" is "InProgress"
      And item "D" is "Queued"
      And both renewals tell the cell to carry on
      And neither renewal tells the cell to end its claim at the next stage boundary

  Rule: At or over review capacity, only items with an open factory PR work: other cells end their claims at their next stage boundary and no other item is claimed

    @ac-1
    Scenario: At capacity, the PR items keep their slots, the other cells are told to hand back, and no new item starts
      Given the factory has current WIP 4 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is Queued to address requested changes
      And item "A" is running in cell "cell-a" with a live lease
      And item "B" is running in cell "cell-b" with a live lease
      And item "C" is new and Queued
      When the scheduler ticks once
      And cell "cell-a" renews its lease
      And cell "cell-b" renews its lease
      Then item "P2" is "InProgress"
      And exactly one cell has started, for item "P2"
      And item "C" is "Queued"
      And both renewals tell the cell to carry on
      And both renewals tell the cell to end its claim at the next stage boundary
      And items "A" and "B" are "InProgress"

    @ac-1
    Scenario: At capacity, the cell of a PR item isn't told to hand back
      Given the factory has current WIP 4 and a review capacity of 2
      And item "P1" has an open factory PR and is running at address in cell "cell-p1" with a live lease
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And item "A" is running in cell "cell-a" with a live lease
      When the scheduler ticks once
      And cell "cell-p1" renews its lease
      And cell "cell-a" renews its lease
      Then cell "cell-p1"'s renewal tells it to carry on
      And cell "cell-p1"'s renewal doesn't tell it to end its claim at the next stage boundary
      And cell "cell-a"'s renewal tells it to end its claim at the next stage boundary

    @ac-1
    Scenario: At capacity, an item whose cell handed back at a stage boundary isn't claimed again
      Given the factory has current WIP 4 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And item "A" is running at green in cell "cell-a" with a live lease
      And item "C" is new and Queued
      When the scheduler ticks once
      And cell "cell-a" renews its lease
      And green passes and cell "cell-a" ends its claim at the stage boundary
      And the scheduler ticks once
      Then item "A" is "Queued"
      And item "A"'s run resumes from "self-review"
      And no cell has started for item "A" or item "C"

    @ac-3
    Scenario: With WIP 2 and two open factory PRs, the claimable PR item takes its slot and the new item doesn't start
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is Queued to address requested changes
      And item "N" is new and Queued, has priority 1, and is first on the board
      When the scheduler ticks once
      Then item "P2" is "InProgress"
      And exactly one cell has started, for item "P2"
      And item "N" is "Queued"
      When the reviewer requests changes on item "P1"'s PR
      And the scheduler ticks once
      Then item "P1" is "InProgress"
      And item "N" is "Queued"

    @ac-3
    Scenario: With WIP 2 and two open factory PRs waiting on reviewers, an item in flight isn't claimed either
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And item "R" is Queued with its run part-way through, resuming from "green"
      And item "N" is new and Queued
      When the scheduler ticks once
      Then no cell has started
      And items "R" and "N" are "Queued"

    @ac-6
    Scenario: With seven open factory PRs and WIP 3, the slots go to PR items in claim order and the other cell hands back
      Given the factory has current WIP 3 and a review capacity of 2
      And items "P1", "P2", "P3", "P4", "P5", "P6" and "P7" each have an open factory PR and are Queued to address requested changes, in that claim order
      And item "Y" is running in cell "cell-y" with a live lease
      And item "R" is Queued with its run part-way through, resuming from "green"
      And item "N" is new and Queued, has priority 1, and is first on the board
      When the scheduler ticks once
      And cell "cell-y" renews its lease
      Then items "P1" and "P2" are "InProgress"
      And items "P3", "P4", "P5", "P6" and "P7" are "Queued"
      And items "R" and "N" are "Queued"
      And cell "cell-y"'s renewal tells it to end its claim at the next stage boundary
      When cell "cell-y" ends its claim at the stage boundary
      And the scheduler ticks once
      Then item "P3" is "InProgress"
      And items "P4", "P5", "P6" and "P7" are "Queued"
      And items "Y", "R" and "N" are "Queued"

    @ac-6
    Scenario: With seven open factory PRs, the PR item first in claim order keeps its slot while CI on its PR runs
      Given the factory has current WIP 3 and a review capacity of 2
      And items "P1", "P2", "P3", "P4", "P5", "P6" and "P7" each have an open factory PR, in that claim order
      And item "P1"'s PR head is "c0ffee1", and item "P1" is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And items "P2", "P3", "P4", "P5", "P6" and "P7" are Queued to address requested changes
      When the scheduler ticks once
      Then items "P2" and "P3" are "InProgress"
      And exactly two cells have started, one for each of "P2" and "P3"
      And items "P1", "P4", "P5", "P6" and "P7" are "Queued"
      When CI on "c0ffee1" finishes with the check "ci" passed
      And the scheduler ticks once
      Then item "P1" is "InProgress"
      And items "P4", "P5", "P6" and "P7" are "Queued"

  Rule: The slot of an item whose claim ended while CI on its PR runs goes to no other item, and the item is claimed on the tick after CI finishes

    @ac-5
    Scenario: The slot freed by a claim that ended on running CI stays with that item
      Given the factory has current WIP 1 and a review capacity of 3
      And item "P" has an open factory PR and is InProgress at pr-review in a cell, holding the only WIP slot
      And item "B" is new and Queued, and next in line
      When item "P"'s cell ends its claim because CI on its PR's head "c0ffee1" is still running
      And the scheduler ticks once
      Then item "P" is "Queued" at pr-review
      And item "B" is "Queued"
      And no cell has started

    @ac-5
    Scenario: While CI on a PR item's head runs, a free slot is still kept for it
      Given the factory has current WIP 2 and a review capacity of 3
      And item "A" is running in cell "cell-a" with a live lease
      And item "P" has an open factory PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And item "B" is new and Queued, has priority 1, and is first on the board
      When the scheduler ticks once
      Then no cell has started
      And items "P" and "B" are "Queued"

    @ac-5
    Scenario Outline: When CI on the PR item's head finishes with the check <result>, the next tick claims that item ahead of the rest
      Given the factory has current WIP 1 and a review capacity of 3
      And item "P" has an open factory PR whose head is "c0ffee1", is Queued at pr-review, and has priority 5
      And the check "ci" is still running on "c0ffee1"
      And item "B" is new and Queued, has priority 1, and is first on the board
      When the scheduler ticks once
      Then no cell has started
      When CI on "c0ffee1" finishes with the check "ci" <result>
      And the scheduler ticks once
      Then item "P" is "InProgress"
      And item "B" is "Queued"

      Examples:
        | result |
        | passed |
        | failed |

  Rule: Only pull requests the factory opened count toward review capacity

    @ac-4
    Scenario: A pull request a person opened isn't counted, so review capacity isn't reached
      Given the factory has current WIP 4 and a review capacity of 2
      And item "P" has an open factory PR and is InReview, waiting on a reviewer
      And a person "dana" has an open pull request she opened herself in the same repo
      And item "A" is running in cell "cell-a" with a live lease
      And item "B" is running in cell "cell-b" with a live lease
      And items "C" and "D" are new and Queued, in that claim order
      When the scheduler ticks once
      And cell "cell-a" renews its lease
      Then item "C" is "InProgress"
      And item "D" is "Queued"
      And cell "cell-a"'s renewal tells it to carry on
      And cell "cell-a"'s renewal doesn't tell it to end its claim at the next stage boundary

  Rule: When an open factory PR merges, its slot takes other work on the next tick

    @ac-7
    Scenario: At capacity, one PR merging lets the next tick start one new item in the freed slot
      Given the factory has current WIP 2 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And items "A" and "B" are new and Queued, in that claim order
      When the scheduler ticks once
      Then no cell has started
      When item "P1"'s PR merges
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And exactly one cell has started, for item "A"
      And item "B" is "Queued"

    @ac-7
    Scenario: An item that handed back at capacity is claimed again once a PR merges
      Given the factory has current WIP 3 and a review capacity of 2
      And item "P1" has an open factory PR and is InReview, waiting on a reviewer
      And item "P2" has an open factory PR and is InReview, waiting on a reviewer
      And item "R" is Queued with its run part-way through, resuming from "self-review"
      When the scheduler ticks once
      Then no cell has started
      And item "R" is "Queued"
      When item "P1"'s PR merges
      And the scheduler ticks once
      Then item "R" is "InProgress"

  Rule: An item in SignOff whose question is unanswered isn't counted toward review capacity

    @ac-8
    Scenario: Two items waiting on unanswered sign-offs don't stop new items starting
      Given the factory has current WIP 4 and a review capacity of 2
      And items "S1" and "S2" are in SignOff with their sign-off questions unanswered
      And items "A" and "B" are new and Queued
      When the scheduler ticks once
      Then items "A" and "B" are "InProgress"

    @ac-8
    Scenario: One open factory PR and one unanswered sign-off leave review capacity short of full
      Given the factory has current WIP 4 and a review capacity of 2
      And item "S" is in SignOff with its sign-off question unanswered
      And item "P" has an open factory PR and is InReview, waiting on a reviewer
      And item "A" is running in cell "cell-a" with a live lease
      And item "B" is new and Queued
      When the scheduler ticks once
      And cell "cell-a" renews its lease
      Then item "B" is "InProgress"
      And cell "cell-a"'s renewal doesn't tell it to end its claim at the next stage boundary
