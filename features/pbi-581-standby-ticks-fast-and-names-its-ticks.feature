@pbi-581
Feature: The standby's takeover log scenario of #435 claims item H within 30 seconds on every run, and names each tick it ran when it doesn't
  #435's scenario "The standby's log has one timed line each for retrying the lock, taking it and launching the item's
  cell" still fails now and then. A failed run can't tell which of two paths happened: the standby never took the
  worker lock, or it took the lock but its scheduler didn't claim item H in time. The second worker in #435's steps
  ticks its scheduler every 15 seconds on its fake clock, so a takeover late in the 30 seconds leaves it no tick, or
  only one, to claim H.
  This item makes the second worker in #435's steps tick its scheduler at most 1 second apart. When the check that it
  launched a cell for item H fails, the failure message lists each scheduler tick the second worker ran after it took
  the lock, with the time on its fake clock and what that tick claimed. With that list, a failed run shows which path
  happened.
  The 30 seconds and the tick times are counted on the second worker's fake clock (#396), from the moment the first
  worker's lock connection is ended, as in #435.
  "CI's conditions" means the runs are made as CI makes them: the BDD suite's worker count left at what CI uses, and
  the first worker hearing of its lost lock 1.2 seconds late, the delay #386 found reproduces the CI failure.
  As in #376, the 20-run scenario is tagged @local and @serial, because 20 takeover runs would add many minutes to
  every build. The owner runs it once and the PR records the run. The 3-run scenario runs in cells and CI.
  Scenarios tagged @db need Postgres, which each test starts for itself.
  "The standby never takes the lock" and "the standby takes the lock 45 seconds late" are #376's faults.
  "The second worker's scheduler is kept from claiming item H" is a new fault: the second worker takes the lock and
  ticks as usual, but none of its ticks claims H.

  Rule: The second worker in #435's steps ticks its scheduler at most 1 second apart on its clock

    @ac-1 @db
    Scenario: After taking the lock, the second worker's scheduler ticks at most 1 second apart
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves 30 seconds on from the lock loss
      Then the second worker took the worker lock
      And the second worker's first scheduler tick after it took the lock came at most 1 second after it took the lock, on its clock
      And each of the second worker's scheduler ticks after it took the lock came at most 1 second after the one before, on its clock

    @ac-1 @db
    Scenario: The second worker ticks at most 1 second apart even when the first worker hears of its lost lock late
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the first worker will hear of its lost lock 5 seconds late
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves 30 seconds on from the lock loss
      Then the second worker took the worker lock
      And each of the second worker's scheduler ticks after it took the lock came at most 1 second after the one before, on its clock

  Rule: #435's takeover log scenario passes every time it is repeated in CI's conditions

    @ac-2 @db
    Scenario: The takeover log scenario passes on each of 3 runs back to back in CI's conditions
      Given the runs are made in CI's conditions
      When the owner runs bdd:repeat 3 times on "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed

    @ac-2 @db @local @serial
    Scenario: The takeover log scenario passes on each of 20 runs back to back in CI's conditions
      Given the runs are made in CI's conditions
      When the owner runs bdd:repeat 20 times on "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the script exits with code 0
      And the script reports that 20 of 20 runs passed

  Rule: When the second worker hasn't launched item H's cell, the failure names each tick it ran after taking the lock, with its clock's time and what it claimed

    @ac-3 @db
    Scenario: The standby took the lock but its scheduler never claimed H, so the failure lists each tick with its time and that it claimed nothing
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the second worker's scheduler is kept from claiming item "H"
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      And the check that the second worker has launched a cell for item "H" is made
      Then that check fails
      And its message says the second worker took the worker lock
      And its message names each scheduler tick the second worker ran after it took the lock, and no other tick
      And each tick it names shows the time on the second worker's clock when that tick ran
      And each tick it names says it claimed nothing

    @ac-3 @db
    Scenario: A tick that claimed another item is named with that item
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the second worker's scheduler is kept from claiming item "H"
      When the first worker's lock connection is ended by Postgres
      And item "G" is queued
      And item "H" is queued
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      And the check that the second worker has launched a cell for item "H" is made
      Then that check fails
      And its message names each scheduler tick the second worker ran after it took the lock, and no other tick
      And the tick that claimed item "G" is named with item "G"
      And each other tick it names says it claimed nothing

    @ac-3 @db
    Scenario: The standby never took the lock, so the failure says it ran no tick after taking it
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock that reads "2026-01-01T09:00:00Z" has started beside it and is standing by
      And the standby is kept from ever taking the worker lock
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the second worker's fake clock moves at most 30 seconds on from the lock loss
      And the check that the second worker has launched a cell for item "H" is made
      Then that check fails
      And its message says the second worker never took the worker lock
      And its message says the second worker ran no scheduler tick after taking the lock

  Rule: #435's takeover log scenario still fails when the standby doesn't claim H in 30 seconds

    @ac-4 @db @regression
    Scenario: The takeover log scenario fails on every run when the standby never takes the lock
      Given the standby is kept from ever taking the worker lock
      When the owner runs bdd:repeat 3 times on "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed
      And each run failed because the second worker launched no cell for item "H" within 30 seconds

    @ac-4 @db @regression
    Scenario: The takeover log scenario fails on every run when the standby takes the lock but its scheduler never claims H
      Given the second worker's scheduler is kept from claiming item "H" in every run
      When the owner runs bdd:repeat 3 times on "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed
      And each run failed because the second worker launched no cell for item "H" within 30 seconds
