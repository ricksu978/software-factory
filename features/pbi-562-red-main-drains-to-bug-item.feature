@pbi-562 @db
Feature: A red main gets its bug item a slot over the WIP limit, stops new claims, and drains the running cells until main passes
  When a merge breaks main, the factory records the break and files a bug item for it (PBI 255). The break stands
  until CI passes on a later main commit. Today the scheduler claims that bug item before the rest of the queue,
  but only when a WIP slot is free, so with every slot taken the fix for main waits behind work that will only
  merge onto a red main. Meanwhile the scheduler goes on claiming other items into free slots, and every running
  cell goes on through its stages.
  With this item, while a break stands:
  - The bug item gets a slot even when the running count is at current WIP.
  - The scheduler claims no item other than the bug item.
  - A cell other than the bug item's that is in Specify carries on. Once Specify passes it ends its claim at that
    stage boundary, and the item waits in Queued at its next stage.
  - A cell other than the bug item's that is in Open PR when the break is recorded is told to stop. It pushes its
    work in progress, and on its next claim the item resumes Open PR from that commit.
  - The bug item's own cell carries on and keeps its claim across stage boundaries.
  Once CI passes on a later main commit, the break is cleared and the scheduler claims items under the WIP limit
  again.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. GitHub, the board,
  CI and the cells are fakes. The repo is "acme/widgets" and its main branch is "main". Item 480's merge commit
  "m3rg001" is the one that breaks main, and "BUG" is the bug item the factory files for that break. Items have the
  same priority, no labels other than the factory's own, and no dependencies unless a scenario says otherwise.

  Background:
    Given the control plane is running with a fake board
    And item 480 merged into "main" as commit "m3rg001"

  Rule: While a break stands, its bug item is claimed even when the running count is at current WIP

    @ac-1
    Scenario: With every slot taken, the bug item is claimed into a slot over the WIP limit
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease
      And item "B" is running in cell "cell-b" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      When the scheduler ticks
      Then a cell starts for item "BUG"
      And item "BUG" is "InProgress"
      And 3 items are "InProgress"
      And current WIP is still 2

    @ac-1
    Scenario: The slot over the limit is for the bug item alone, so the item behind it stays Queued
      Given current WIP is 1
      And item "A" is running in cell "cell-a" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      And item "C" is Queued
      When the scheduler ticks
      Then item "BUG" is "InProgress"
      And item "C" is "Queued"

    @ac-1
    Scenario: A bug item claimed over the limit is claimed once, however many times the scheduler ticks
      Given current WIP is 1
      And item "A" is running in cell "cell-a" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      When the scheduler ticks
      And the scheduler ticks again
      Then exactly one cell started for item "BUG"
      And 2 items are "InProgress"

    @ac-1
    Scenario: An item with the "bug" label that isn't the break's bug item gets no slot over the limit
      Given current WIP is 1
      And item "A" is running in cell "cell-a" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      And item "L" is Queued and carries the "bug" label
      When the scheduler ticks
      Then item "BUG" is "InProgress"
      And item "L" is "Queued"
      And 2 items are "InProgress"

  Rule: While a break stands, the scheduler claims no item other than the bug item, however many slots are free

    @ac-2
    Scenario: With slots free, only the bug item is claimed
      Given current WIP is 3
      And no item is running
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      And item "C" is Queued
      And item "D" is Queued
      When the scheduler ticks
      Then item "BUG" is "InProgress"
      And item "C" is "Queued"
      And item "D" is "Queued"

    @ac-2
    Scenario: With the bug item already running and slots free, nothing more is claimed
      Given current WIP is 3
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is running in cell "cell-bug" with a live lease
      And item "C" is Queued
      When the scheduler ticks
      And the scheduler ticks again
      Then no cell starts
      And item "C" is "Queued"

    @ac-2
    Scenario: A break whose bug item isn't filed yet lets nothing be claimed
      Given current WIP is 3
      And no item is running
      And commit "m3rg001" broke "main" and filing its bug item has failed so far
      And item "C" is Queued
      When the scheduler ticks
      Then no cell starts
      And item "C" is "Queued"

    @ac-2
    Scenario Outline: While a break stands, <item> isn't claimed
      Given current WIP is 3
      And no item is running
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is running in cell "cell-bug" with a live lease
      And <item> is Queued
      When the scheduler ticks
      Then no cell starts
      And item "E" is "Queued"

      Examples:
| item                                                             |
        | item "E", which an operator marked Start now,                    |
        | item "E", which has an open PR and changes requested to address, |
        | item "E", which carries the "bug" label,                         |
        | item "E", whose question a person has answered,                  |

  Rule: While a break stands, a cell other than the bug item's in Specify carries on, then ends its claim once Specify passes

    @ac-3
    Scenario: A cell in Specify is told to carry on, and once Specify passes the item waits in Queued at its next stage
      Given current WIP is 2
      And item "A" is at specify in cell "cell-a" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      When cell "cell-a" renews its lease
      Then the renewal tells the cell to carry on
      When cell "cell-a" runs specify to the end and specify passes
      Then item "A" is "Queued"
      And item "A" holds no lease
      And item "A"'s run's next stage is "sign-off", the stage after specify
      And item "A"'s specify attempt is recorded as passed
      And no attempt of item "A"'s run is recorded as stopped

    @ac-3
    Scenario: A cell in Specify isn't cut short by a break recorded in the middle of the stage
      Given current WIP is 2
      And item "A" is at specify in cell "cell-a" with a live lease
      And cell "cell-a" has renewed its lease once while specify's agent works
      When commit "m3rg001" breaks "main" and the factory files bug item "BUG" for it
      And cell "cell-a" renews its lease twice more while specify's agent works
      And cell "cell-a" runs specify to the end and specify passes
      Then every renewal told the cell to carry on
      And the agent's work at specify was not cut short
      And item "A" is "Queued"
      And the run's branch holds no commit "work in progress, stopped"

    @ac-3
    Scenario: An item that ended its claim after Specify stays Queued while the break stands
      Given current WIP is 2
      And item "A" is at specify in cell "cell-a" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is running in cell "cell-bug" with a live lease
      And cell "cell-a" ran specify to the end and specify passed
      When the scheduler ticks
      Then no cell starts
      And item "A" is "Queued"
      And item "A"'s run's next stage is "sign-off", the stage after specify

  Rule: A break recorded while a cell other than the bug item's is in Open PR stops that cell, which pushes its work in progress and resumes Open PR from that commit

    @ac-4
    Scenario: The renewal after the break tells a cell in Open PR to stop
      Given current WIP is 2
      And item "A" is at open-pr in cell "cell-a" with a live lease
      And cell "cell-a" has renewed its lease and been told to carry on
      When commit "m3rg001" breaks "main" and the factory files bug item "BUG" for it
      And cell "cell-a" renews its lease
      Then the renewal tells the cell to stop

    @ac-4
    Scenario: A cell in Open PR stopped by the break pushes its work in progress and the item waits for its next claim
      Given current WIP is 2
      And item "A" is at open-pr in cell "cell-a" with a live lease
      And the open-pr agent has changed files it hasn't committed
      When commit "m3rg001" breaks "main" and the factory files bug item "BUG" for it
      And cell "cell-a" renews its lease
      Then cell "cell-a" commits and pushes "work in progress, stopped" to the run's branch
      And item "A"'s open-pr attempt is recorded as stopped
      And item "A" holds no lease
      And item "A" is "Queued"
      And item "A"'s run resumes at open-pr

    @ac-4
    Scenario: On its next claim, the item resumes Open PR from the commit the stopped cell pushed
      Given current WIP is 2
      And item "A" is at open-pr in cell "cell-a" with a live lease
      When commit "m3rg001" breaks "main" and the factory files bug item "BUG" for it
      And cell "cell-a" renews its lease
      And commit "f1x0001" lands on "main" after commit "m3rg001"
      And CI passes every check on commit "f1x0001"
      And the poller runs once
      And the scheduler ticks
      Then a cell starts for item "A"
      And item "A"'s run resumes at open-pr
      And the new cell's checkout of the run's branch is at the work-in-progress commit the stopped cell pushed
      And open-pr's brief tells the agent its earlier work is already on the branch and to carry on from it

  Rule: While a break stands, the bug item's own cell carries on and keeps its claim across stage boundaries

    @ac-5
    Scenario: The bug item's cell goes on to its next stage when one ends, while another cell ends its claim
      Given current WIP is 2
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is at green in cell "cell-bug" with a live lease
      And item "A" is at specify in cell "cell-a" with a live lease
      When cell "cell-bug" runs green to the end and green passes
      And cell "cell-a" runs specify to the end and specify passes
      Then cell "cell-bug" starts self-review's first attempt
      And item "BUG" is "InProgress"
      And item "BUG" still holds its lease
      And item "A" is "Queued"

    @ac-5
    Scenario: The bug item's cell in Open PR is told to carry on, while another cell in Open PR is told to stop
      Given current WIP is 2
      And item "BUG" is at open-pr in cell "cell-bug" with a live lease
      And item "A" is at open-pr in cell "cell-a" with a live lease
      When commit "m3rg001" breaks "main" and the factory files bug item "BUG" for it
      And cell "cell-bug" renews its lease
      And cell "cell-a" renews its lease
      Then cell "cell-bug"'s renewal tells it to carry on
      And cell "cell-a"'s renewal tells it to stop
      And the run's branch for item "BUG" holds no commit "work in progress, stopped"

  Rule: Once CI passes on a later main commit, the scheduler claims items under the WIP limit again

    @ac-6
    Scenario: Items wait while main is red, and are claimed into free slots once CI passes on a later main commit
      Given current WIP is 3
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is running in cell "cell-bug" with a live lease
      And item "C" is Queued
      And item "D" is Queued
      When the scheduler ticks
      Then item "C" is "Queued"
      And item "D" is "Queued"
      When commit "f1x0001" lands on "main" after commit "m3rg001"
      And CI passes every check on commit "f1x0001"
      And the poller runs once
      And the scheduler ticks
      Then item "C" is "InProgress"
      And item "D" is "InProgress"

    @ac-6
    Scenario: A later main commit that is still red claims nothing more
      Given current WIP is 3
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is running in cell "cell-bug" with a live lease
      And item "C" is Queued
      And commit "n3xt001" lands on "main" after commit "m3rg001"
      And CI failed the check "test" on commit "n3xt001"
      When the poller runs once
      And the scheduler ticks
      Then no cell starts
      And item "C" is "Queued"

    @ac-6
    Scenario: Once main passes, the WIP limit counts again, so the bug item claimed over the limit still takes a slot
      Given current WIP is 1
      And item "A" is running in cell "cell-a" with a live lease
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      And item "C" is Queued
      When the scheduler ticks
      Then item "BUG" is "InProgress" in cell "cell-bug"
      And item "C" is "Queued"
      When commit "f1x0001" lands on "main" after commit "m3rg001"
      And CI passes every check on commit "f1x0001"
      And the poller runs once
      And the scheduler ticks
      Then no cell starts
      And item "C" is "Queued"
      When cell "cell-a" ends its claim
      And the scheduler ticks
      Then no cell starts
      And item "C" is "Queued"
      When cell "cell-bug" ends its claim
      And the scheduler ticks
      Then item "C" is "InProgress"
