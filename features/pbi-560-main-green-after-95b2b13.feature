@pbi-560
Feature: main passes CI again after commit 95b2b13 turned it red
  Commit 95b2b13, the merge of PR #516 for PBI 514 (bug items first, then the final-stage group, then priority,
  then the oldest issue), failed CI on main. Every merge onto main since then waits on it, and the factory claims
  this bug item ahead of the rest of the queue.
  CI on 95b2b13 failed these scenarios, across two runs, and PR #561's CI on the same base failed the third:
  - PBI 376's "The takeover scenario fails when the first worker keeps working without the lock": the takeover
    script exited 0 when it should have failed. Issue #546 explains why: the fault that keeps the first worker
    working without the lock reaches the worker's lock check only some of the time.
  - PBI 435's "The standby takes over within 30 seconds when the first worker hears of its lost lock 5 seconds
    late": the second worker took the lock at 00:00:15 but launched no cell for item H within 30 seconds.
  - PBI 435's "The standby's log has one timed line each for retrying the lock, taking it and launching the item's
    cell".
  Each of them fails only some of the time, so one passing run proves nothing. Each scenario here runs one of them
  several times back to back with `npm run bdd:repeat` (PBI 376) and expects every run to pass, the way PBI 376's
  own scenarios do. They need Postgres, which each test starts for itself, so they are tagged @db, and cells and CI
  both run them.

  Rule: PBI 376's scenario for a first worker that keeps working without the lock fails its takeover runs every time

    @ac-1 @db
    Scenario: The scenario for a first worker that keeps working without the lock passes on each of 3 runs back to back
      When the owner runs `npm run bdd:repeat -- --times 3 --name "The takeover scenario fails when the first worker keeps working without the lock"`
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed

  Rule: The standby launches the item's cell within 30 seconds every time, when the first worker hears of its lost lock 5 seconds late

    @ac-1 @db
    Scenario: The 5-seconds-late takeover scenario passes on each of 3 runs back to back
      When the owner runs `npm run bdd:repeat -- --times 3 --name "The standby takes over within 30 seconds when the first worker hears of its lost lock 5 seconds late"`
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed

  Rule: The standby logs one timed line each for retrying the lock, taking it and launching the item's cell, every time

    @ac-1 @db
    Scenario: The standby's timed takeover log scenario passes on each of 3 runs back to back
      When the owner runs `npm run bdd:repeat -- --times 3 --name "The standby's log has one timed line each for retrying the lock, taking it and launching the item's cell"`
      Then the script exits with code 0
      And the script reports that 3 of 3 runs passed
