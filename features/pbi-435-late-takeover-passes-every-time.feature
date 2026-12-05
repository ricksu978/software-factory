@pbi-435
Feature: The PBI 157 standby takeover scenario passes every time, so a late takeover stops failing CI after #386
  PBI 157's scenario "When the working worker loses its lock connection, the standby takes over within 30 seconds"
  still fails now and then on CI after #386 (PBI 376). When it fails, nothing says how far the standby got, so the
  cause can't be read from the run. This item makes the takeover hold within 30 seconds even when the first worker
  hears of its lost lock late, and makes the standby log each step of the takeover, with the time, so a failed run
  shows where it stopped.
  The 30 seconds are counted on the clock the test controls (PBI 396): the second worker's fake clock, from the
  moment the first worker's lock connection is ended. "Moves at most 30 seconds on" means the test moves that clock
  on no further than 30 seconds past the lock loss before it checks.
  "The first worker hears of its lost lock N seconds late" means the closed lock connection reaches the first worker
  only after N seconds have passed on the real clock, while Postgres has already released the lock. #386 found that a
  1.2-second delay reproduced the CI failure it fixed.
  PBI 376's "never" and "late" faults keep the lock from the standby on purpose, and PBI 376 requires the takeover
  scenario to fail under them, so here they appear only where the standby hasn't launched the cell in 30 seconds.
  The steps of a takeover are: the standby retried the worker lock, it took the lock, and it launched the item's
  cell. Each step's log line shows the time on the standby's own clock when the step happened.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. Each worker
  gets its own fake board, fake cell launcher and fake readiness judge, so a scenario can tell which worker did the
  work.

  Rule: The standby launches a queued item's cell within 30 seconds of the lock loss, even when the first worker hears of the loss late

    @ac-1 @db
    Scenario Outline: The standby takes over within 30 seconds when the first worker hears of its lost lock <late> seconds late
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock has started beside it and is standing by
      And the first worker will hear of its lost lock <late> seconds late
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      Then the second worker has launched a cell for item "H"
      And exactly one cell starts for item "H"
      And the first worker launched no cell for item "H"
      And the first worker exits with an error saying it lost the worker lock

      Examples:
        | late |
        | 1.2  |
        | 3    |
        | 5    |
        | 10   |

    @ac-1 @db
    Scenario: The standby takes over within 30 seconds when the item was queued before the first worker heard of the loss
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock has started beside it and is standing by
      And the first worker will hear of its lost lock 5 seconds late
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued before the first worker hears of its lost lock
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      Then the second worker has launched a cell for item "H"
      And exactly one cell starts for item "H"

    @ac-1 @db @regression
    Scenario: The takeover passes on each of 3 runs back to back when the first worker hears of its lost lock late
      Given the first worker hears of its lost lock 1.2 seconds late in every run
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed

  Rule: A standby that takes over logs each step of the takeover, with its time

    @ac-2 @db
    Scenario: The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      Then the second worker has launched a cell for item "H"
      And the second worker's log has exactly one line saying it retried the worker lock and found it free
      And the second worker's log has exactly one line saying it took the worker lock
      And the second worker's log has exactly one line saying it launched the cell for item "H"
      And those three lines come in that order
      And each of those lines shows the time on the second worker's clock when that step happened

    @ac-2 @db
    Scenario: The takeover lines show the time even when the first worker hears of its lost lock late
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the first worker will hear of its lost lock 5 seconds late
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      Then the second worker's log has exactly one line saying it retried the worker lock and found it free
      And the second worker's log has exactly one line saying it took the worker lock
      And the second worker's log has exactly one line saying it launched the cell for item "H"
      And each of those lines shows the time on the second worker's clock when that step happened

  Rule: A standby that hasn't launched the item's cell 30 seconds after the lock loss logs the last takeover step it reached

    @ac-3 @db
    Scenario: A standby kept from the lock logs that it last reached retrying the lock
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the standby is kept from ever taking the worker lock
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves 30 seconds on from the lock loss
      Then the second worker launched no cell
      And the second worker's log says it hasn't launched the cell 30 seconds after the lock loss
      And that line says the last step it reached was retrying the worker lock
      And that line shows the time on the second worker's clock

    @ac-3 @db
    Scenario: A standby that took the lock but can't launch the cell logs that it last reached taking the lock
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And every scheduler tick of the second worker fails
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves 30 seconds on from the lock loss
      Then the second worker's log has exactly one line saying it took the worker lock
      And the second worker's log says it hasn't launched the cell 30 seconds after the lock loss
      And that line says the last step it reached was taking the worker lock

    @ac-3 @db
    Scenario: A standby that takes the lock only after 30 seconds logs the step it had reached at 30 seconds
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the standby takes the worker lock only 45 seconds after the first worker loses it
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves 30 seconds on from the lock loss
      Then the second worker launched no cell
      And the second worker's log says it hasn't launched the cell 30 seconds after the lock loss
      And that line says the last step it reached was retrying the worker lock
