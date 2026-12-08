@pbi-580
Feature: main passes CI again after commit 5cf8d7f turned it red
  Commit 5cf8d7f, the merge of PR #561 for item #520 (a board read that comes back short withdraws nothing),
  failed the `ci` check on main. The `lint` check passed. Every merge onto main waits on it, and the factory claims
  this bug item ahead of the rest of the queue.
  The `ci` check failed in its BDD step. The bug item names three failing tests from that log:
  - PBI 435's "The standby's log has one timed line each for retrying the lock, taking it and launching the item's
    cell". This is a scenario of the suite itself. It fails only some of the time: when the database is slow, as on
    a loaded CI runner, the standby takes the lock but hasn't launched the item's cell before its 30 seconds run out.
    PBI 560 found the same failure on main after 95b2b13.
  - PBI 157's "When the working worker loses its lock connection, the standby takes over within 30 seconds". This is
    a scenario of the suite too, and PBI 376's and PBI 435's scenarios also run it inside their own runs. Some of
    those inner runs are meant to fail: PBI 376 checks that it fails when the standby never takes over. The output of
    those inner runs is printed into the same log, so the name may come from an inner run that failed on purpose.
  - "Counts to three". This is a practice scenario that PBI 376's scenarios write for one inner run. Some of them make
    it fail on purpose, so its name in the log comes from an inner run too. It is not a scenario of the suite.
  The 5cf8d7f change itself touches the poller and the board read, not the worker lock. So the fix makes the
  takeover scenarios pass every time, even on a slow database, and keeps PBI 520's and PBI 376's scenarios passing.
  A flaky scenario passes on a quiet machine as often as not, so three good runs there prove nothing. Each takeover
  scenario here is run three times back to back with `npm run bdd:repeat` (PBI 376), with every query the second
  worker sends reaching the database 150 milliseconds late, as on the loaded CI runner. Every run must pass.
  These scenarios need Postgres, which each test starts for itself, so they are tagged @db, and cells and CI both run
  them.

  Rule: The standby logs one timed line each for retrying the lock, taking it and launching the item's cell, every time

    @ac-1 @db
    Scenario: The standby's timed takeover log scenario passes on each of 3 runs back to back on a slow database
      Given each query of the second worker reaches the database 150 milliseconds late, as on a loaded CI runner
      When the owner runs `npm run bdd:repeat -- --times 3 --name "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"`
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed

    @ac-1 @db @regression
    Scenario: The standby's timed takeover log scenario still fails on every run when the standby never takes over
      Given the standby is kept from ever taking the worker lock
      When the owner runs bdd:repeat 3 times on "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed

  Rule: The standby launches the item's cell within 30 seconds of the lock loss every time

    @ac-1 @db @regression
    Scenario: PBI 157's takeover scenario passes on each of 3 runs back to back on a slow database
      Given each query of the second worker reaches the database 150 milliseconds late, as on a loaded CI runner
      When the owner runs `npm run bdd:repeat -- --times 3 --name "When the working worker loses its lock connection, the standby takes over within 30 seconds"`
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed

    @ac-1 @db @regression
    Scenario: PBI 157's takeover scenario still fails on every run when the standby never takes over
      Given the standby is kept from ever taking the worker lock
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed
      And each run failed because the second worker launched no cell for item "H" within 30 seconds

  Rule: The fix keeps the scenarios of the item that 5cf8d7f merged, and of bdd:repeat itself, passing

    @ac-1 @regression
    Scenario: bdd:repeat still runs the practice scenario "Counts to three" five times and reports every pass
      Given a practice scenario "Counts to three" that passes on every run
      When the owner runs `npm run bdd:repeat -- --times 5 --name "Counts to three"`
      Then the practice scenario ran 5 times, one run after another
      And the script exits with code 0
      And the script reports that 5 of 5 runs passed

    @ac-1 @regression
    Scenario: bdd:repeat still names each run of "Counts to three" that failed on purpose
      Given a practice scenario "Counts to three" that fails on runs 2 and 4 and passes on the others
      When the owner runs `npm run bdd:repeat -- --times 5 --name "Counts to three"`
      Then the script exits with a non-zero code
      And the script names runs 2 and 4 as failed
      And the script names no other run as failed
      And the script reports that 3 of 5 runs passed

    @ac-1 @db @regression
    Scenario: A short board read still withdraws nothing, as PBI 520 requires
      When the owner runs `npm run bdd:repeat -- --times 1 --name "A read holding fewer than 90% of the last read's items ends the poll with an error naming both counts"`
      Then the script exits with code 0
      And the script reports that 1 of 1 runs passed
