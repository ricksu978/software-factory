@pbi-1040
Feature: The scheduler holds back an item that went back to Queued on a run a person cancelled, until a re-run, a push or the hour frees it
  With this item, a stage whose CI run a person cancelled, while the branch still points at the waited commit,
  ends its claim and the item goes back to Queued at the same stage. Today the scheduler holds back a Queued item
  only while CI on its commit is running, and frees it once the run was cancelled. Such an item would be claimed
  again on the next tick, end its claim again, and go on like that for up to an hour, starting a new cell each time.
  With this item, the scheduler doesn't claim that item again until one of three things happens: CI on the commit
  is re-run and finishes, a person pushes a newer commit to the item's branch, or 60 minutes have passed since the
  cancellation. While it holds the item back, the next item in line gets the slot.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. In these,
  the board, GitHub and the cells are fakes, and the clock is a fake clock that moves only when a step says so.

  Background:
    Given the control plane is running with a fake board
    And the factory has 2 WIP slots

  Rule: An item that went back to Queued on a person's cancelled run isn't claimed while nothing has changed, and the next item in line gets the slot

    @ac-1 @db
    Scenario: With nothing changed since the cancellation, the scheduler's next ticks pass item 482 over and claim item 483
      Given item 482 went back to Queued at open-pr on its PR's head "c0ffee1", whose check "ci" a person cancelled at "2026-12-06 09:00" UTC
      And nothing was pushed to item 482's branch after "c0ffee1"
      And item 483 is Queued and comes after item 482 in the claim order
      When the clock reads "2026-12-06 09:05" UTC
      And the scheduler ticks once
      Then item 482 is "Queued"
      And no cell has started for item 482
      And item 483 is "InProgress"

    @ac-1 @db
    Scenario: Later ticks within the hour still pass item 482 over while nothing has changed
      Given item 482 went back to Queued at address on the commit "m3rge01", whose check "ci" a person cancelled at "2026-12-06 09:00" UTC
      And nothing was pushed to item 482's branch after "m3rge01"
      And no other item is Queued
      When the clock reads "2026-12-06 09:05" UTC
      And the scheduler ticks once
      And the clock reads "2026-12-06 09:30" UTC
      And the scheduler ticks once
      And the clock reads "2026-12-06 09:59" UTC
      And the scheduler ticks once
      Then item 482 is "Queued"
      And no cell has started for item 482
      And the owner is asked no question about item 482

  Rule: A re-run of CI on the commit holds the item while it runs, and frees it once it passes, claimed at the same stage

    @ac-1 @db
    Scenario: A re-run still running keeps item 482 held, and the tick after it passes claims it at the same stage
      Given item 482 went back to Queued at open-pr on its PR's head "c0ffee1", whose check "ci" a person cancelled at "2026-12-06 09:00" UTC
      And nothing was pushed to item 482's branch after "c0ffee1"
      And no other item is Queued
      When the clock reads "2026-12-06 09:05" UTC
      And the scheduler ticks once
      Then item 482 is "Queued"
      When a person re-runs the check "ci" on "c0ffee1", and it is still running
      And the clock reads "2026-12-06 09:10" UTC
      And the scheduler ticks once
      Then item 482 is "Queued"
      And no cell has started for item 482
      When the re-run of the check "ci" on "c0ffee1" passes
      And the clock reads "2026-12-06 09:15" UTC
      And the scheduler ticks once
      Then item 482 is "InProgress"
      And item 482's claim resumes its run from "open-pr"

  Rule: A newer commit pushed to the item's branch frees the item

    @ac-1 @db
    Scenario: After a person pushes a newer commit to item 482's branch, the next tick claims it
      Given item 482 went back to Queued at open-pr on its PR's head "c0ffee1", whose check "ci" a person cancelled at "2026-12-06 09:00" UTC
      And nothing was pushed to item 482's branch after "c0ffee1"
      And no other item is Queued
      When the clock reads "2026-12-06 09:05" UTC
      And the scheduler ticks once
      Then item 482 is "Queued"
      When a person pushes the commit "c0ffee2" to item 482's branch
      And the clock reads "2026-12-06 09:10" UTC
      And the scheduler ticks once
      Then item 482 is "InProgress"

  Rule: 60 minutes after the cancellation, with no re-run and no push, the item is claimed so its cell can ask the cancelled-run question

    @ac-1 @db
    Scenario: Item 482 is passed over at 59 minutes after the cancellation and claimed at 60
      Given item 482 went back to Queued at open-pr on its PR's head "c0ffee1", whose check "ci" a person cancelled at "2026-12-06 09:00" UTC
      And nothing was pushed to item 482's branch after "c0ffee1"
      And no one re-runs CI on "c0ffee1"
      And no other item is Queued
      When the clock reads "2026-12-06 09:59" UTC
      And the scheduler ticks once
      Then item 482 is "Queued"
      And no cell has started for item 482
      When the clock reads "2026-12-06 10:00" UTC
      And the scheduler ticks once
      Then item 482 is "InProgress"
