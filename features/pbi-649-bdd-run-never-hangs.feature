@pbi-649
Feature: A parallel BDD run never hangs: the deadlock is fixed, and a run that goes quiet is stopped with a diagnostic
  Now and then `npm run bdd`, running scenarios in parallel workers, stops producing output and stays blocked
  until the cell's command timeout kills it many minutes later, with nothing to say what it was waiting on.
  This item finds the deadlock behind that and fixes it, and adds a regression test that drives the shared
  resource the deadlock came from, so it can't come back unseen.
  It also adds a watchdog to the runner. The runner has an idle window: if no worker produces output and no
  scenario finishes for longer than that, the runner stops every worker and exits with a non-zero status. Before
  it exits, it says, for each blocked worker, which scenario it was running and what it was waiting on. A run
  whose workers keep producing output or finishing scenarios is never stopped by it. The idle window comes from
  one setting with a default, and at its start the runner says the idle window it watches for.
  "The worker count the Green stage uses" means the worker count a cell's Green stage runs `bdd.run` with.
  The scenarios for the watchdog run `npm run bdd` against practice suites, whose steps the test sets to pass,
  fail, print or block, with a short idle window, so cells and CI both run them. The scenario that runs the whole
  suite 50 times carries the tag @local, because 50 runs of the whole suite would add hours to every build. The
  owner runs it once and the PR states what it reports. In cells and CI, a practice suite whose scenarios contend
  for the shared resource the deadlock came from is run 50 times in its place.

  Rule: The parallel run finishes every time, with the worker count the Green stage uses

    @ac-1
    Scenario: A practice suite that contends for the deadlock's shared resource finishes on each of 50 runs in a row
      Given a practice suite whose scenarios contend, across workers, for the shared resource the deadlock came from
      And the practice suite also holds scenarios tagged @serial
      And the worker count setting is the one the Green stage uses
      And the idle window setting is 10 seconds
      When the practice suite runs 50 times in a row
      Then each of the 50 runs ended with an exit status of its own
      And each of the 50 runs said at its start that it watches for an idle window of 10 seconds
      And the watchdog stopped none of the 50 runs
      And every practice scenario passed in each of the 50 runs

    @ac-1 @db @local
    Scenario: The whole suite finishes on each of 50 runs in a row
      When the owner runs `npm run bdd -- --tags "not @local"` 50 times in a row with the worker count the Green stage uses
      Then each of the 50 runs ended with an exit status of its own
      And the watchdog stopped none of the 50 runs
      And the owner is told, for each run, its exit status and how many scenarios passed, failed and were skipped

  Rule: A regression test drives the shared resource the deadlock came from, and fails without the fix

    @ac-2
    Scenario: The deadlock's regression test passes on the fixed code, each of 5 times in a row
      When the deadlock's regression test runs 5 times in a row, with the worker count the Green stage uses
      Then the regression test was found, and it drives the shared resource the deadlock came from
      And each of the 5 runs passed
      And each of the 5 runs ended by itself, without being stopped

    @ac-2
    Scenario: The deadlock's regression test hangs or fails once the fix is taken out
      Given a scratch copy of the code in which the source files this item's fix changed are put back as they were on main, and the regression test is kept
      When the deadlock's regression test runs against the scratch copy, stopped after 2 minutes if it hasn't ended
      Then the regression test was found in the scratch copy
      And the regression test did not pass against the scratch copy
      And it either was stopped while still blocked or ended with a failure

    @ac-2 @local
    Scenario: The regression test hangs or fails on main before this item, and passes on this item's branch
      When the owner runs the regression test against main as it was before this item, and then against this item's branch
      Then against main before this item it hangs or fails
      And against this item's branch it passes
      And the owner is told both results

  Rule: A run in which every worker goes quiet past the idle window is stopped, and exits non-zero

    @ac-3
    Scenario: Every worker blocks with no output, so the runner stops them all once the idle window elapses
      Given a practice suite of 3 scenarios that each block forever, printing nothing
      And the worker count setting is 3
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the command ends by itself, stopped by its own watchdog
      And the command exits with a non-zero code
      And the output says the run was stopped because no worker produced output and no scenario finished for 3 seconds
      And no worker process of the run is still running

    @ac-3
    Scenario: Workers that finish their scenarios and then all block are stopped once they go quiet
      Given a practice suite with these scenarios:
        | scenario        | ends                    |
        | Counts to one   | with every step passed  |
        | Counts to two   | with every step passed  |
        | Holds the desk  | blocked forever, silent |
        | Holds the door  | blocked forever, silent |
      And the worker count setting is 2
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the command ends by itself, stopped by its own watchdog
      And the command exits with a non-zero code
      And the output says the run was stopped because no worker produced output and no scenario finished for 3 seconds
      And no worker process of the run is still running

    @ac-3
    Scenario: Scenarios that passed before the watchdog stopped the run don't make it exit 0
      Given a practice suite with these scenarios:
        | scenario        | ends                    |
        | Counts to one   | with every step passed  |
        | Counts to two   | with every step passed  |
        | Counts to three | with every step passed  |
        | Holds the desk  | blocked forever, silent |
      And the worker count setting is 1
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the command ends by itself, stopped by its own watchdog
      And the command exits with a non-zero code
      And the output says the run was stopped because no worker produced output and no scenario finished for 3 seconds

    @ac-3
    Scenario: A run with no idle window set still has one, and says so at its start
      Given a practice suite of 2 scenarios that each pass
      And the idle window setting is not set
      When `npm run bdd` runs the practice suite
      Then the output says at its start the idle window the run watches for, in seconds
      And that idle window is longer than any one practice scenario takes
      And the command exits 0

  Rule: A stopped run names each blocked worker, its scenario, and what it was waiting on

    @ac-4
    Scenario: The output names each blocked worker, its scenario, and a dump of what it was waiting on
      Given a practice suite with these scenarios:
        | scenario        | ends                                       |
        | Holds the desk  | blocked forever, waiting for the desk key  |
        | Holds the door  | blocked forever, waiting for the door key  |
        | Holds the gate  | blocked forever, waiting for the gate key  |
      And the worker count setting is 3
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output names 3 blocked workers
      And for the worker running "Holds the desk", the output names that scenario and shows a dump in which it waits for the desk key
      And for the worker running "Holds the door", the output names that scenario and shows a dump in which it waits for the door key
      And for the worker running "Holds the gate", the output names that scenario and shows a dump in which it waits for the gate key

    @ac-4
    Scenario: A worker that had finished its scenarios is not named as blocked
      Given a practice suite with these scenarios:
        | scenario        | ends                                       |
        | Counts to one   | with every step passed                     |
        | Holds the desk  | blocked forever, waiting for the desk key  |
      And the worker count setting is 2
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output names 1 blocked worker
      And for the worker running "Holds the desk", the output names that scenario and shows a dump in which it waits for the desk key
      And the output names "Counts to one" as no blocked worker's scenario

    @ac-4
    Scenario: The output names the step a blocked worker was in
      Given a practice suite with these scenarios:
        | scenario        | ends                                                         |
        | Holds the desk  | blocked forever in its second step, waiting for the desk key |
      And the worker count setting is 1
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output names 1 blocked worker
      And for the worker running "Holds the desk", the output names the step it was blocked in as its second step
      And the dump for that worker shows it waits for the desk key

  Rule: A run whose workers keep producing output or finishing scenarios is never stopped by the watchdog

    @ac-5
    Scenario: A scenario that runs past the idle window while printing as it goes is not stopped
      Given a practice scenario "Counts slowly" that runs for 8 seconds and prints a line every second
      And the worker count setting is 1
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output says at its start that the run watches for an idle window of 3 seconds
      And the command exits 0
      And "Counts slowly" passed
      And the output doesn't say the watchdog stopped the run

    @ac-5
    Scenario: A silent scenario that runs past the idle window is not stopped while other workers finish scenarios
      Given a practice scenario "Thinks quietly" that runs for 8 seconds and prints nothing
      And 8 practice scenarios that each take 1 second, print nothing and pass
      And the worker count setting is 2
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output says at its start that the run watches for an idle window of 3 seconds
      And the command exits 0
      And all 9 practice scenarios passed
      And the output doesn't say the watchdog stopped the run

    @ac-5
    Scenario: A run with a failing scenario that is never quiet for long exits non-zero for the failure alone
      Given a practice suite with these scenarios:
        | scenario        | ends                   |
        | Counts to one   | with every step passed |
        | Counts to two   | failed on its Then     |
        | Counts to three | with every step passed |
      And the worker count setting is 2
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output says at its start that the run watches for an idle window of 3 seconds
      And the command exits with the code cucumber-js gives a run with a failed scenario
      And the output doesn't say the watchdog stopped the run
      And the report names "Counts to two" as failed and the other 2 as passed

    @ac-5
    Scenario: A run whose scenarios all pass, none quiet for long, exits 0
      Given a practice suite of 6 scenarios that each pass
      And the worker count setting is 3
      And the idle window setting is 3 seconds
      When `npm run bdd` runs the practice suite
      Then the output says at its start that the run watches for an idle window of 3 seconds
      And the command exits 0
      And the output doesn't say the watchdog stopped the run
      And all 6 practice scenarios passed
