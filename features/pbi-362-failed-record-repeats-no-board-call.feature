@pbi-362 @db
Feature: A failed record of a board call doesn't repeat that call
  Step 3 of the control plane redesign (2026-11-07 design, §07 "An outbox in place of hooks") continues here.
  PBI 220 records each board call a board mirror row makes, once the call succeeds, so a row handled again skips
  the calls that already took place. Writing that record can itself fail, after the board call it records has
  succeeded. That failure is not a failed board call. The log must say the record failed, not the call, so whoever
  reads it doesn't think the board was left unchanged. A row whose board calls all succeeded has done its work, so
  the worker deletes it even if one of its records couldn't be written, and no board call is made again.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. They run the
  worker against a fake board. "The factory can't record that the board's <call> on item #11 took place" means the
  board call itself succeeds, and only the factory's record of it fails, every time it is written. "The worker works
  through the outbox" means the worker handles every row that is due, once, and then stops. "Time moves on, with the
  worker working through the outbox whenever a row falls due" means the factory's clock moves forward over the stated
  time, and the worker works through the outbox at every moment a row falls due. "The board was set to a status once"
  counts every time the factory set that status on the item, including a repeat of the same status.

  Background:
    Given a fresh factory database with two boards, "main" and "side"
    And the board "main" shows a status for each of "InProgress", "SignOff", "NeedsInput", "Failed" and "Done"
    And the outbox is empty

  Rule: A record that can't be written is logged as a failed record, not as a failed board call

    @ac-1
    Scenario: The status is set but its record fails, and the log says the record failed
      Given item "#11" on board "main" is "InProgress" with a running cell
      And the factory can't record that the board's "setStatus" call on item "#11" took place
      When the cell reports through the cell API that its scenarios are ready for sign-off
      And the worker works through the outbox
      Then the board shows item "#11" with the status for "SignOff"
      And the log says recording the "setStatus" call failed for item "#11"
      And the log has no line saying the "setStatus" call itself failed for item "#11"

    @ac-1
    Scenario: A record that fails beside a board call that fails is logged apart from it
      Given item "#11" on board "main" is "InProgress" with a running cell
      And the factory can't record that the board's "setStatus" call on item "#11" took place
      And the board refuses every comment on item "#11"
      When the cell reports through the cell API that its scenarios are ready for sign-off
      And the worker works through the outbox
      Then the board shows item "#11" with the status for "SignOff"
      And the log says recording the "setStatus" call failed for item "#11"
      And the log says the "comment" call failed for item "#11"
      And the log has no line saying the "setStatus" call itself failed for item "#11"

  Rule: A row whose board calls all succeeded is deleted, even when one of its records fails, and no call is made again

    @ac-2
    Scenario: A move to sign-off whose status record fails is done, and the status is never set again
      Given item "#11" on board "main" is "InProgress" with a running cell
      And the factory can't record that the board's "setStatus" call on item "#11" took place
      When the cell reports through the cell API that its scenarios are ready for sign-off
      And the worker works through the outbox
      Then the outbox holds no board mirror row for item "#11"
      When time moves on for an hour, with the worker working through the outbox whenever a row falls due
      Then the board was set to the status for "SignOff" on item "#11" once
      And item "#11" on the board has exactly one comment saying it waits for sign-off on the scenarios
      And the outbox is empty

    @ac-2
    Scenario: A start of work whose claim record fails is done, and the item is claimed once
      Given item "#11" on board "main" is "Queued"
      And the factory can't record that the board's "claim" call on item "#11" took place
      When the scheduler moves item "#11" on board "main" to "InProgress"
      And the worker works through the outbox
      Then the outbox holds no board mirror row for item "#11"
      When time moves on for an hour, with the worker working through the outbox whenever a row falls due
      Then the board was set to the status for "InProgress" on item "#11" once
      And the board claimed item "#11" once
      And the outbox is empty

    @ac-2
    Scenario: A finished item whose release record fails is done, and each board call is made once
      Given item "#11" on board "main" is "Accepted" with a merged PR
      And the factory can't record that the board's "release" call on item "#11" took place
      When item "#11" on board "main" moves to "Done" on a verified definition of done
      And the worker works through the outbox
      Then the outbox holds no board mirror row for item "#11"
      When time moves on for an hour, with the worker working through the outbox whenever a row falls due
      Then the board was set to the status for "Done" on item "#11" once
      And the board released item "#11" once
      And the board closed item "#11" once
      And the outbox is empty

    @ac-2
    Scenario: A row whose last record fails is done, and no earlier board call is made again
      Given item "#11" on board "main" is "InProgress" with a running cell
      And the factory can't record that the board's "comment" call on item "#11" took place
      When the cell asks "Which currency should totals use?" and item "#11" moves to "NeedsInput"
      And the worker works through the outbox
      Then the outbox holds no board mirror row for item "#11"
      When time moves on for an hour, with the worker working through the outbox whenever a row falls due
      Then the board was set to the status for "NeedsInput" on item "#11" once
      And item "#11" on the board has exactly one comment saying it waits for an answer, quoting "Which currency should totals use?"
      And the outbox is empty

    @ac-2
    Scenario: Another item's row is still mirrored when one item's record fails
      Given item "#11" on board "main" is "Queued"
      And item "#12" on board "main" is "Queued"
      And the factory can't record that the board's "setStatus" call on item "#11" took place
      When the scheduler moves item "#11" and item "#12" on board "main" to "InProgress"
      And the worker works through the outbox
      Then the board shows item "#12" with the status for "InProgress"
      And the outbox holds no board mirror row for item "#11"
      When time moves on for an hour, with the worker working through the outbox whenever a row falls due
      Then the board was set to the status for "InProgress" on item "#11" once
      And the board was set to the status for "InProgress" on item "#12" once
      And the outbox is empty
