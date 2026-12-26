@pbi-1317
Feature: main is green again after 971ba9c: a nested-run scenario that grows the test process too far fails, whatever the other workers do meanwhile
  Commit 971ba9c merged #1279, for #1168. On that merge commit #661's scenario "A nested-run scenario that grows the
  test process by more than the threshold fails, naming the threshold and the increase" failed in the `tests (1)`
  machine, so the required `ci` check failed too. #1279 changed nothing the scenario reads, so the scenario can fail
  on a merge that did nothing wrong.
  That scenario runs a practice scenario that starts a nested run and then keeps 512 MiB more in the test process.
  The harness's threshold is 384 MiB. The harness measures how far a nested-run scenario grows the test process's
  resident memory from just before the scenario to just after it. From that it takes away what the other worker
  threads' own memory grew by in that time. Each worker tells the others its size once a second, and a worker the
  harness first hears from after the scenario started counts in full. A practice run uses the cell's two workers.
  cucumber-js starts no scenario until every worker has loaded, but the harness can first hear from a loaded thread,
  the other worker or cucumber-js's main thread, only after the 512 MiB scenario started. Memory those threads already
  held before the scenario started, about 123 MiB when measured, is then taken away as if it grew during the
  scenario. That shrinks the measured increase below the threshold, so the scenario passes.
  The slower the machine, the later the other worker's reports arrive and the more of them land after the start.
  Specify couldn't read the failed run's log, so these scenarios reproduce that condition on purpose. Each one must
  pass however busy the machine is.
  "A practice run" and "a practice scenario" mean what #661's feature says they mean: a run of `npm run bdd` in a
  scratch directory, on scenarios the test writes for itself. It runs with the worker count the cell image sets,
  which is two.
  Before the build, the other worker's memory is taken away from the 512 MiB the scenario kept. The scenario then
  passes, or its message names an increase well under 512 MiB, so each scenario in the first rule fails on a Then.

  Rule: A nested-run scenario that keeps 512 MiB more in the test process fails, naming the threshold and an increase near 512 MiB, whatever the other worker did meanwhile

    @ac-1 @ac-2
    Scenario: The other worker loaded the suite before the scenario started, but the harness first hears its size after the start
      Given a practice scenario that starts a nested run and keeps 512 MiB more in the test process after it ends
      And the harness's threshold is below 512 MiB
      And a second practice scenario running in the other worker at the same time, whose worker took 256 MiB into its own memory before the first scenario started
      And the harness first hears that worker's size only after the first scenario started
      When a practice run with two workers runs those two scenarios
      Then the first practice scenario reports failed
      And its message names the harness's threshold
      And its message names the test process's resident memory increase it measured, at least 400 MiB
      And its message names the first practice scenario
      And the second practice scenario reports passed

    @ac-1 @ac-2
    Scenario: The other worker's last report before the scenario started was out of date by 256 MiB
      Given a practice scenario that starts a nested run and keeps 512 MiB more in the test process after it ends
      And the harness's threshold is below 512 MiB
      And a second practice scenario running in the other worker at the same time, whose worker told its size and then took 256 MiB more into its own memory before the first scenario started
      And the harness hears that worker's new size only after the first scenario started
      When a practice run with two workers runs those two scenarios
      Then the first practice scenario reports failed
      And its message names the harness's threshold
      And its message names the test process's resident memory increase it measured, at least 400 MiB
      And its message names the first practice scenario
      And the second practice scenario reports passed

  Rule: A nested-run scenario that keeps nothing passes, though the other worker takes memory just after it starts

    @ac-1 @ac-2 @regression
    Scenario: The other worker takes 450 MiB just after the nested-run scenario starts, before its next size report
      Given a practice scenario that keeps nothing in the test process, and whose nested run ends only once the other worker holds its 450 MiB and has told its size again
      And the harness's threshold is below 450 MiB
      And a second practice scenario running in the other worker at the same time, which takes 450 MiB into its worker's own memory just after the first scenario starts and holds it until the first scenario is done
      When a practice run with two workers runs those two scenarios
      Then the first practice scenario reports passed
      And the second practice scenario reports passed
