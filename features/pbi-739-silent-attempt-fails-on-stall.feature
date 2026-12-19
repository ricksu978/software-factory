@pbi-739 @db
Feature: A stage attempt that goes silent is failed for a stall, through the same launch path the stage really uses
  The stall check from #624 was meant to fail an attempt whose cell stops producing anything, so the item doesn't
  wait out its lease. On #582, green attempt 3 went silent and the check never fired: the attempt stayed started
  and kept the item's lease until the lease ran out. A cell that is still alive keeps renewing its lease, so a
  silent attempt could hold the item for as long as its cell lived.
  With this item, the stall check watches every attempt launched through the launch path its stage really uses
  in production, green first. An attempt counts as making progress only when its cell produces output or reports
  progress. A lease renewal is not progress. When the configured stall timeout passes with no progress, the engine
  records the attempt as failed with a stall reason. It does this before the attempt's lease runs out, and it
  releases the item's lease at that moment. A cell whose process exits without reporting a result is failed by
  the next stall check, within the stall timeout. The stage's attempt rules then work as for any failed attempt:
  if the item has attempts left, the next scheduler tick starts a new one.
  The scenarios run on a controlled clock and name every time. Unless a scenario says otherwise, the stall timeout
  is 10 minutes, and a lease lasts 5 minutes from its last renewal.
  "The stages of the §6 stage table" means the table's stages that the factory runs as attempts in a cell. A
  person makes the decision at Sign-off and at Risk approval's approvals, so those launch no attempt to watch.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.

  Rule: A green attempt with no output and no progress report is failed for a stall before its lease runs out

    @ac-1
    Scenario: A silent green attempt whose cell keeps renewing its lease is failed for a stall when the timeout passes
      Given item "A" is running in a cell, with green allowing 3 retries
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      And the attempt's cell renews the item's lease every minute
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed
      And green attempt 1's message gives a stall as the reason, naming the 10-minute stall timeout
      And green attempt 1 ended at "2026-12-18T10:10:00Z", before the item's lease expiry time

    @ac-1
    Scenario: A silent green attempt is failed for a stall even when its lease would run out much later
      Given the stall timeout is 2 minutes
      And item "A" is running in a cell, leased until "2026-12-18T10:05:00Z"
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      When the clock reaches "2026-12-18T10:02:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed with a stall reason
      And green attempt 1 ended at "2026-12-18T10:02:00Z"
      And item "A" is no longer leased until "2026-12-18T10:05:00Z"

    @ac-1
    Scenario: A green attempt that produced output and then went silent is failed a stall timeout after its last output
      Given item "A" is running in a cell
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produced output at "2026-12-18T10:04:00Z" and nothing after it
      And the attempt's cell renews the item's lease every minute
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      And the clock reaches "2026-12-18T10:14:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed with a stall reason
      And green attempt 1 ended at "2026-12-18T10:14:00Z", before the item's lease expiry time

  Rule: A green attempt failed for a stall releases the item's lease at once

    @ac-2
    Scenario: The item's lease is released the moment the stall failure is recorded
      Given item "A" is running in cell "cell-a"
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      And the attempt's cell renews the item's lease every minute
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed with a stall reason
      And at "2026-12-18T10:10:00Z" item "A" has no lease owner and no lease expiry
      And item "A" no longer holds a WIP slot

    @ac-2
    Scenario: The stalled cell's next lease renewal is refused, so it can't take the item back
      Given item "A" is running in cell "cell-a"
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      And cell "cell-a" renews item "A"'s lease at "2026-12-18T10:10:30Z"
      Then the renewal returns "lost"
      And item "A" has no lease owner

  Rule: A green attempt whose cell exited without reporting a result is failed at the next stall check

    @ac-3
    Scenario: A cell that exited without a result is failed at the next stall check, within the stall timeout
      Given the stall timeout is 3 minutes
      And item "A" is running in a cell, leased until "2026-12-18T10:05:00Z"
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produced output at "2026-12-18T10:00:30Z"
      And the attempt's cell process exited at "2026-12-18T10:01:00Z" without reporting a result
      When the clock reaches "2026-12-18T10:02:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed
      And green attempt 1 ended at "2026-12-18T10:02:00Z", within 3 minutes of its last output
      And green attempt 1's message says its cell exited without reporting a result

    @ac-3
    Scenario: A cell that exited without a result isn't left for its lease to run out
      Given item "A" is running in a cell, leased until "2026-12-18T10:05:00Z"
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell process exited at "2026-12-18T10:01:00Z" without reporting a result
      When the clock reaches "2026-12-18T10:02:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed, not stopped
      And item "A" has no lease owner and no lease expiry

  Rule: A green attempt failed for a stall is retried under the stage's existing attempt rules

    @ac-4
    Scenario: The next scheduler tick starts a new green attempt for an item with attempts left
      Given item "A" is running in a cell, with green allowing 3 retries
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      And the scheduler ticks at "2026-12-18T10:10:05Z"
      Then item "A"'s green attempt 1 is recorded as failed with a stall reason
      And green attempt 2 has started for item "A"
      And item "A" is in state "InProgress"

    @ac-4
    Scenario: A stall uses up one of green's attempts, like any other failure
      Given item "A" is running in a cell, with green allowing 3 retries
      And item "A"'s green attempts 1, 2 and 3 failed
      And green attempt 4 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      And the scheduler ticks at "2026-12-18T10:10:05Z"
      Then item "A"'s green attempt 4 is recorded as failed with a stall reason
      And no green attempt 5 has started for item "A"
      And item "A" is handled as an item that used up green's attempts

  Rule: An attempt that keeps reporting real progress is never failed for a stall

    @ac-5
    Scenario: A green attempt reporting progress within the timeout stays started, while a silent one beside it fails
      Given item "A" is running in a cell
      And item "A"'s green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And item "A"'s cell reports progress every 4 minutes
      And item "B" is running in another cell
      And item "B"'s green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And item "B"'s cell produces no output and no progress report
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      Then item "B"'s green attempt 1 is recorded as failed with a stall reason
      And item "A"'s green attempt 1 is still recorded as started
      And item "A" still holds its lease

    @ac-5
    Scenario: The stall timeout counts from the last progress report, not from the start of the attempt
      Given item "A" is running in a cell
      And green attempt 1 was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell reported progress at "2026-12-18T10:08:00Z" and nothing after it
      When the clock reaches "2026-12-18T10:17:59Z" and the stall check runs
      Then item "A"'s green attempt 1 is still recorded as started
      When the clock reaches "2026-12-18T10:18:00Z" and the stall check runs
      Then item "A"'s green attempt 1 is recorded as failed with a stall reason

  Rule: The #582 green attempt 3 situation has a regression test that fails before this fix and passes with it

    @ac-6
    Scenario: The #582 case: a silent green attempt 3 after two failed attempts is failed for a stall
      Given item "A" is running in a cell, with green allowing 3 retries
      And item "A"'s green attempts 1 and 2 failed
      And green attempt 3 was launched through the production green launch path at "2026-12-18T10:00:00Z", as on #582
      And the attempt's cell produces no output and no progress report, and its process stays alive
      And the attempt's cell renews the item's lease every minute
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      Then item "A"'s green attempt 3 is recorded as failed with a stall reason
      And green attempt 3 ended before the item's lease expiry time
      And item "A" has no lease owner

  Rule: Every stage of the §6 stage table that runs as an attempt is failed for a stall through its own launch path

    @ac-7
    Scenario Outline: A silent <stage> attempt is failed for a stall before its lease runs out
      Given item "A" is running in a cell, at stage "<stage>"
      And <stage> attempt 1 was launched through the production <stage> launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      And the attempt's cell renews the item's lease every minute
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      Then item "A"'s <stage> attempt 1 is recorded as failed with a stall reason
      And <stage> attempt 1 ended at "2026-12-18T10:10:00Z", before the item's lease expiry time
      And item "A" has no lease owner

      Examples:
        | stage       |
        | understand  |
        | specify     |
        | red         |
        | green       |
        | self-review |
        | open-pr     |
        | pr-review   |
        | address     |
