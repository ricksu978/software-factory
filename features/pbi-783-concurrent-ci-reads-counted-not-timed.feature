@pbi-783
Feature: The Floor's concurrent CI reads are shown by a count of reads in flight, not by a stopwatch, and new scenarios don't assert elapsed time
  #728 made the factory read CI for every item waiting on it at the same time, so the Floor loads in about the time
  of one answer. Its scenarios show that with a stopwatch: the fake repo host takes 500 ms to answer each read, and a
  step checks the work finished "in under 1.5 seconds". On a busy test machine that check can fail with nothing
  wrong, and each run of it waits on real timers.
  With this item, #728's scenarios show the same thing with a count instead. The fake repo host holds every read of
  CI open until the scenario releases it, and records how many reads it holds at once. If the Floor reads all N
  waiting items at the same time, the host holds N reads before it releases any. If it reads them one at a time, the
  host never holds more than one. No step waits on a real sleep or timer, and no step checks elapsed time.
  A guard test also stops new scenarios from asserting elapsed time. It reads every `.feature` file and step
  definition. It fails on a step that bounds elapsed time, such as "in under 1.5 seconds", and on a step definition
  that compares a `Date.now()` or `performance.now()` difference to a limit. It names the file and the line, and
  suggests an alternative. Files that already held such checks are on an allowlist, each with the number of checks
  it holds, so none of them can gain another. No file of #728's is on the allowlist.
  "The #728 feature" is `features/pbi-728-floor-reads-ci-at-once.feature`, and #728's step definitions are
  `features/steps/pbi-728.steps.ts`. A nested run runs scenarios with the suite's own hooks and step definitions, and
  reports each scenario's result and the step it failed on. Unless a scenario says otherwise, each item waits on CI on
  its own commit in the repo "acme/shop", and its stage began waiting on that commit 5 minutes ago.

  Rule: With every read of CI held open, the Floor has a read in flight for each commit waiting on CI before any read is released

    @ac-1 @db @regression
    Scenario: Ten items waiting on CI put ten reads in flight at once
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And 10 items wait on CI, each on its own commit
      And the check "ci" is still running on each of those commits
      When "octo" starts opening the Floor
      Then the repo host holds 10 reads of CI at once, before it has released any
      When the repo host releases every read it holds
      Then the Floor's data arrives
      And each of the 10 items' rows in "Production Line" says it is waiting on CI

    @ac-1 @db @regression
    Scenario: Ten items whose CI failed put ten reads of CI in flight, then ten reads of their checks
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And 10 items wait on CI, each on its own commit
      And on each of those commits the check "lint" has failed and the check "ci" is still running
      When "octo" starts opening the Floor
      Then the repo host holds 10 reads of CI at once, before it has released any
      When the repo host releases every read it holds
      Then the repo host holds 10 reads of the checks at once, before it has released any of them
      When the repo host releases every read it holds
      Then the Floor's data arrives
      And each of the 10 items' rows in "Production Line" says it is waiting on CI

    @ac-1 @db @regression
    Scenario: One item waiting on CI puts one read in flight
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And 1 item waits on CI, on its own commit
      And the check "ci" is still running on that commit
      When "octo" starts opening the Floor
      Then the repo host holds 1 read of CI at once, before it has released any
      When the repo host releases every read it holds
      Then the Floor's data arrives
      And that item's row in "Production Line" says it is waiting on CI

    @ac-1 @db @regression
    Scenario: With no item waiting on CI, the Floor loads without any read of CI to release
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And no item waits on CI
      When "octo" starts opening the Floor
      Then the Floor's data arrives
      And the repo host was asked nothing about CI

    @ac-1 @db @regression
    Scenario: Items sharing a commit put one read in flight for that commit, beside one for each other commit
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And items 701, 702 and 703 all wait on CI on the commit "c0ffee1"
      And items 704 to 710 each wait on CI on their own commit
      And the check "ci" is still running on every one of those commits
      When "octo" starts opening the Floor
      Then the repo host holds 8 reads of CI at once, before it has released any
      And the repo host holds 1 read of CI on "c0ffee1"
      When the repo host releases every read it holds
      Then the Floor's data arrives
      And each of items 701 to 710's rows in "Production Line" says it is waiting on CI

  Rule: Each waiting item shows the CI state the fake repo host returned for it, whatever order the reads are released in

    @ac-5 @db @regression
    Scenario: Each item's row follows the CI its commit has
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And these items wait on CI:
        | item | CI on its commit                                      | began waiting  |
        | 701  | the check "ci" is still running                       | 5 minutes ago  |
        | 702  | the check "ci" passed                                 | 5 minutes ago  |
        | 703  | the check "ci" failed and no other check runs         | 5 minutes ago  |
        | 704  | the check "lint" failed and the check "ci" still runs | 5 minutes ago  |
        | 705  | no checks yet                                         | 5 minutes ago  |
        | 706  | no checks yet                                         | 15 minutes ago |
        | 707  | the check "ci" was cancelled                          | 5 minutes ago  |
        | 708  | the check "ci" is still running                       | 61 minutes ago |
      When "octo" starts opening the Floor
      And the repo host releases every read it holds, until it holds none
      Then the Floor's data arrives
      And each of items 701, 704 and 705's rows in "Production Line" says it is waiting on CI
      And none of items 702, 703, 706, 707 and 708's rows in "Production Line" says it is waiting on CI

    @ac-5 @db @regression
    Scenario: Reads released in the reverse of the order they were asked still land on their own items
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And item 701 waits on CI on the commit "c0ffee1"
      And item 702 waits on CI on the commit "c0ffee2"
      And item 703 waits on CI on the commit "c0ffee3"
      And the check "ci" is still running on "c0ffee1"
      And the check "ci" passed on "c0ffee2"
      And the check "ci" is still running on "c0ffee3"
      When "octo" starts opening the Floor
      And the repo host releases the reads it holds in the reverse of the order they were asked
      Then the Floor's data arrives
      And item 701's row in "Production Line" says it is waiting on CI
      And item 702's row in "Production Line" doesn't say it is waiting on CI
      And item 703's row in "Production Line" says it is waiting on CI

    @ac-5 @db @regression
    Scenario: A read that fails when released leaves only its own item not waiting on CI
      Given the control plane is running with a fake board
      And the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host holds every read of CI open until it is released
      And 10 items wait on CI, each on its own commit
      And the check "ci" is still running on each of those commits
      And the repo host fails the read of CI on item 705's commit when it is released
      When "octo" starts opening the Floor
      Then the repo host holds 10 reads of CI at once, before it has released any
      When the repo host releases every read it holds
      Then the Floor's data arrives
      And item 705's row in "Production Line" doesn't say it is waiting on CI
      And each of the 9 other items' rows in "Production Line" says it is waiting on CI

  Rule: #728's scenarios catch a Floor that reads CI one item at a time

    @ac-2 @db
    Scenario: #728's scenario of the Floor loading with ten items waiting on CI fails when the Floor reads one item at a time
      Given the Floor reads CI for one item at a time, waiting for each answer before it asks about the next
      When #728's scenario of the Floor loading with ten items waiting on CI runs in a nested run
      Then that scenario fails
      And it fails on a step that counts the reads of CI in flight
      And its failure says the repo host held at most 1 read of CI at once, not 10

    @ac-2 @db
    Scenario: Every #728 scenario that counts reads in flight fails when the factory reads one item at a time
      Given the Floor reads CI for one item at a time, waiting for each answer before it asks about the next
      When every #728 scenario that counts the reads of CI in flight runs in a nested run
      Then there are at least 3 such scenarios, the Floor loading with ten items waiting on CI among them
      And every one of them fails on a step that counts the reads of CI in flight

    @ac-2 @db
    Scenario: The same #728 scenario passes when the Floor reads every item at the same time
      Given the Floor reads CI for every item waiting on it at the same time
      When #728's scenario of the Floor loading with ten items waiting on CI runs in a nested run
      Then that scenario passes
      And it has a step that counts the reads of CI in flight

  Rule: #728's scenarios pass with no check of elapsed wall-clock time

    @ac-3 @db
    Scenario: Every #728 scenario passes when the factory reads CI for every waiting item at the same time
      Given the Floor reads CI for every item waiting on it at the same time
      When every scenario in the #728 feature runs in a nested run
      Then every one of them passes
      And none of the steps they ran checked how long something took

    @ac-3
    Scenario: No step in the #728 feature bounds elapsed time
      When the #728 feature is read
      Then none of its steps bounds how long something takes, such as "in under 1.5 seconds"
      And none of its steps says how long the repo host takes to answer

    @ac-3
    Scenario: #728's step definitions compare no elapsed time to a limit
      When #728's step definitions are read
      Then none of them compares a difference of two clock readings to a limit

  Rule: #728's scenarios wait on no real sleep or timer

    @ac-4 @db
    Scenario: No step of #728's scenarios waits on a real sleep or timer
      Given the Floor reads CI for every item waiting on it at the same time
      When every scenario in the #728 feature runs in a nested run, with each real sleep and timer its steps start recorded
      Then every one of them passes
      And no step of theirs waited on a real sleep or timer

    @ac-4 @db
    Scenario: The reads in #728's scenarios are answered when the repo host releases them, not after a delay
      Given the Floor reads CI for every item waiting on it at the same time
      When every scenario in the #728 feature runs in a nested run, with each read of CI the repo host answers recorded
      Then every read of CI the repo host answered was answered when the scenario released it
      And no read of CI waited on a delay before it was answered

  Rule: The guard test fails on a scenario or step definition that bounds elapsed time, naming the file, the line and an alternative

    @ac-6
    Scenario Outline: A feature file with a step that bounds elapsed time fails the guard
      Given a scratch repo whose feature file "features/pbi-900-quick.feature" has, on line 12, the step "<step>"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/pbi-900-quick.feature" at line 12
      And it suggests fake timers or a count of the work in flight in place of a time limit

      Examples:
        | step                                          |
        | Then it finishes in under 1.5 seconds         |
        | Then the Floor's data arrives in under 500 ms |
        | Then the tick finishes in less than 2 seconds |

    @ac-6
    Scenario Outline: A step definition that compares a clock difference to a limit fails the guard
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have, on line 40, the code "<code>"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 40
      And it suggests fake timers or a count of the work in flight in place of a time limit

      Examples:
        | code                                                  |
        | assert.ok(performance.now() - from < 1500);           |
        | assert.ok(Date.now() - started <= 2_000, "too slow"); |
        | if (Date.now() - t0 > LIMIT_MS) throw new Error();    |

    @ac-6
    Scenario: A step definition that keeps a clock difference and compares it to a limit later fails the guard
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have:
        | line | code                                  |
        | 30   | const ms = performance.now() - from;  |
        | 31   | assert.ok(ms < 1500, "took too long"); |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 31

    @ac-6
    Scenario: Every elapsed-time check in the scratch repo is named, not only the first
      Given a scratch repo whose feature file "features/pbi-900-quick.feature" has, on line 12, the step "Then it finishes in under 1.5 seconds"
      And the scratch repo's feature file "features/pbi-901-quicker.feature" has, on line 7, the step "Then the tick finishes in under 2 seconds"
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" have, on line 40, the code "assert.ok(performance.now() - from < 1500);"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/pbi-900-quick.feature" at line 12
      And it names "features/pbi-901-quicker.feature" at line 7
      And it names "features/steps/pbi-900.steps.ts" at line 40

    @ac-6
    Scenario: Times that don't bound how long something takes pass the guard
      Given a scratch repo whose feature file "features/pbi-900-quick.feature" has these steps:
        | step                                                              |
        | Given item 701's stage began waiting on CI 5 minutes ago          |
        | And the factory has waited 61 minutes for CI on item 701          |
        | Then the step's time limit is 60 seconds                          |
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" have:
        | line | code                                                  |
        | 10   | const since = new Date(Date.now() - 5 * 60_000);      |
        | 11   | const took = performance.now() - from;                |
        | 12   | console.log(`the read took ${took} ms`);              |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test passes

  Rule: The repo passes the guard, and its allowlist names no file of #728's

    @ac-7
    Scenario: This repo passes the guard test
      When the guard test runs over this repo
      Then the guard test passes

    @ac-7
    Scenario: The guard's allowlist names no file of #728's
      When the guard test's allowlist for this repo is read
      Then it doesn't name "features/pbi-728-floor-reads-ci-at-once.feature"
      And it doesn't name "features/steps/pbi-728.steps.ts"

  Rule: A file on the allowlist can't gain another elapsed-time check

    @ac-8
    Scenario: One more elapsed-time step in an allowlisted feature file fails the guard
      Given a scratch repo whose allowlist lets "features/pbi-900-slow.feature" hold 2 elapsed-time checks
      And the scratch repo's feature file "features/pbi-900-slow.feature" holds 3 steps that bound elapsed time
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/pbi-900-slow.feature"
      And it says the file holds 3 elapsed-time checks where its allowlist lets it hold 2

    @ac-8
    Scenario: One more clock comparison in an allowlisted step definition fails the guard
      Given a scratch repo whose allowlist lets "features/steps/pbi-900.steps.ts" hold 1 elapsed-time check
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" hold 2 comparisons of a clock difference to a limit
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts"

    @ac-8
    Scenario: An allowlisted file holding as many elapsed-time checks as its allowlist lets it passes the guard
      Given a scratch repo whose allowlist lets "features/pbi-900-slow.feature" hold 2 elapsed-time checks
      And the scratch repo's feature file "features/pbi-900-slow.feature" holds 2 steps that bound elapsed time
      When the guard test runs over the scratch repo
      Then the guard test passes

    @ac-8
    Scenario: An allowlist entry for one file doesn't let another file hold an elapsed-time check
      Given a scratch repo whose allowlist lets "features/pbi-900-slow.feature" hold 2 elapsed-time checks
      And the scratch repo's feature file "features/pbi-900-slow.feature" holds 2 steps that bound elapsed time
      And the scratch repo's feature file "features/pbi-901-new.feature" holds 1 step that bounds elapsed time
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/pbi-901-new.feature"
      And it doesn't name "features/pbi-900-slow.feature"
