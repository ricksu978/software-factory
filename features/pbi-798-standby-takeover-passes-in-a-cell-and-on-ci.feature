@pbi-798
Feature: The #157 standby takeover scenario passes every time in a cell and on CI, so a flake stops turning main red
  #157's scenario "When the working worker loses its lock connection, the standby takes over within 30 seconds", at
  `features/pbi-157-worker-lock.feature:162`, still fails now and then on CI after #376, #435 and #581. Each time it
  does, main turns red and the factory fails the item that merged last, which had nothing to do with it. When it
  fails, its message says only that the second worker launched no cell for item "H", so the run can't tell whether
  the worker lock was still held in Postgres or the standby never retried it.
  This item makes that scenario, and #435's scenario "The standby's log has one timed line each for retrying the
  lock, taking it and launching the item's cell", pass every time, both in a factory cell and on CI. When the
  takeover scenario's check that the standby launched item "H"'s cell fails, its message says which of those two
  things happened. The fix lives in the scenarios' own steps and support code: this item changes no file under
  `src/`.
  "A factory cell" is a container started from the cell image built from this checkout's `cell/Dockerfile`, with the
  limits every cell gets (#548): 2 CPUs and 6 GiB of memory, which is 6144 MiB. It runs the suite in the worker count
  the cell image sets (#559). Scenarios tagged @local and @serial need that image and a Docker daemon, so the owner
  runs them and the PR records the run.
  CI runs `npm run bdd -- --tags "not @local"`, and no factory cell may change CI's workflow. So "CI runs it 20 times
  in a row" means a scenario CI already selects, one not tagged @local, runs the takeover scenario 20 times back to
  back with `npm run bdd:repeat` (#376) while the rest of the suite runs beside it, as it does on CI. Unlike #376's
  20-run scenario, it is not tagged @local or @serial.
  "The worker lock is still held in Postgres" means some session other than the standby's still holds the factory's
  worker lock after the first worker's lock connection is ended. "The standby makes no retry" means the standby,
  once standing by, never asks Postgres for the worker lock again. Both are faults the test sets.
  Scenarios tagged @db need Postgres, which each test starts for itself.

  Rule: Both takeover scenarios pass in a factory cell, under the 2 CPUs and 6 GiB a cell gets

    @ac-1 @local @serial @db
    Scenario: Both takeover scenarios pass when they run in a factory cell
      Given a factory cell started from the cell image built from this checkout's `cell/Dockerfile`
      And `docker inspect` on the cell shows a limit of 2 CPUs and 6 GiB of memory
      When the cell runs `npm run bdd` on the scenarios "When the working worker loses its lock connection, the standby takes over within 30 seconds" and "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the command exits 0
      And the run reports both scenarios as passed
      And the run ran in the worker count the cell image sets

    @ac-1 @local @serial @db
    Scenario: The standby takeover scenario passes on each of 20 runs back to back in a factory cell
      Given a factory cell started from the cell image built from this checkout's `cell/Dockerfile`
      And `docker inspect` on the cell shows a limit of 2 CPUs and 6 GiB of memory
      When the cell runs bdd:repeat 20 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with code 0
      And the script reports that 20 of 20 runs passed
      And `docker inspect` on the cell shows it was never stopped for running out of memory

    @ac-1 @local @serial @db
    Scenario: The takeover log scenario passes on each of 20 runs back to back in a factory cell
      Given a factory cell started from the cell image built from this checkout's `cell/Dockerfile`
      And `docker inspect` on the cell shows a limit of 2 CPUs and 6 GiB of memory
      When the cell runs bdd:repeat 20 times on "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the script exits with code 0
      And the script reports that 20 of 20 runs passed
      And `docker inspect` on the cell shows it was never stopped for running out of memory

    @ac-1 @local @serial @db
    Scenario: Both takeover scenarios pass when the whole suite runs in a factory cell beside them
      Given a fresh factory cell started from the cell image built from this checkout's `cell/Dockerfile`, with no reports, databases or files left from earlier runs
      And `docker inspect` on the cell shows a limit of 2 CPUs and 6 GiB of memory
      When the cell runs `npm run bdd -- --tags "not @local"` on this checkout
      Then the run reports "When the working worker loses its lock connection, the standby takes over within 30 seconds" as passed
      And the run reports "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell" as passed
      And `docker inspect` on the cell shows it was never stopped for running out of memory

  Rule: CI runs the standby takeover scenario 20 times in a row, and every run passes

    # Passes at Red: the flake doesn't come on demand, and 20 of 20 runs pass on a quiet machine. The scenario guards it
    # on CI, where the rest of the suite runs beside it.
    @ac-2 @db @regression
    Scenario: The standby takeover scenario passes on each of 20 runs back to back, as CI runs it
      When the owner runs bdd:repeat 20 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with code 0
      And the script reports that 20 of 20 runs passed
      And the script names no run as failed

  Rule: When the standby hasn't launched item "H"'s cell by the limit, the failure says whether the lock was still held in Postgres or the standby made no retry

    @ac-3 @db
    Scenario: The worker lock is still held in Postgres, so the failure says the lock was still held
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker has started beside it
      And the second worker has launched no cell
      And the worker lock stays held in Postgres by another session after the first worker's lock connection ends
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the check that within 30 seconds the second worker launches a cell for item "H" is made
      Then that check fails
      And its message says the worker lock was still held in Postgres when the check gave up
      And its message says the standby retried the worker lock
      And its message doesn't say the standby made no retry

    @ac-3 @db
    Scenario: The standby makes no retry, so the failure says the standby made no retry
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker has started beside it
      And the second worker has launched no cell
      And the standby makes no retry of the worker lock
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the check that within 30 seconds the second worker launches a cell for item "H" is made
      Then that check fails
      And its message says the standby made no retry of the worker lock
      And its message says the worker lock was free in Postgres when the check gave up
      And its message doesn't say the worker lock was still held in Postgres

    @ac-3 @db
    Scenario: The lock is still held and the standby makes no retry, so the failure says both
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker has started beside it
      And the second worker has launched no cell
      And the worker lock stays held in Postgres by another session after the first worker's lock connection ends
      And the standby makes no retry of the worker lock
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the check that within 30 seconds the second worker launches a cell for item "H" is made
      Then that check fails
      And its message says the worker lock was still held in Postgres when the check gave up
      And its message says the standby made no retry of the worker lock

    @ac-3 @db
    Scenario: The standby took the lock but launched no cell, so the failure blames neither a held lock nor a missing retry
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker has started beside it
      And the second worker has launched no cell
      And the second worker's scheduler is kept from claiming item "H"
      When the first worker's lock connection is ended by Postgres
      And item "H" is queued
      And the check that within 30 seconds the second worker launches a cell for item "H" is made
      Then that check fails
      And its message says the standby retried the worker lock and took it
      And its message doesn't say the worker lock was still held in Postgres
      And its message doesn't say the standby made no retry

    @ac-3 @db
    Scenario: A repeated run that fails because the lock was still held shows that reason in the script's report
      Given the worker lock stays held in Postgres by another session after the first worker's lock connection ends, in every run
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed
      And each failed run's reason says the worker lock was still held in Postgres

  Rule: This item changes nothing under src/

    # Passes at Red: the criterion asks that the factory's own code stay as it is.
    @ac-4 @regression
    Scenario: The item's diff changes no file under src/
      Given this item's branch
      When its diff against its merge base with main is read, every commit included
      Then it adds, edits, deletes or renames no file under `src/`
