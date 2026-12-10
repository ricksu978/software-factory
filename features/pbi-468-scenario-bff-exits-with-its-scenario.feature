@pbi-468
Feature: A scenario's BFF exits when the scenario ends, so a cell's BDD runs leave no server holding a port
  Several items' scenarios start the BFF as a process of its own, and each holds a port while it runs. Today a BFF is
  stopped only by the end-of-scenario cleanup of the item whose scenario started it, and only when that cleanup runs
  and finishes. A BFF can outlive its scenario: when the scenario carries another item's tag, when a step fails or
  times out before the cleanup knows of the BFF, when the BFF doesn't exit when asked, or when the whole run is
  stopped. A BFF left running keeps its port, so later runs in the same cell find that port taken.
  With this item, a BFF a scenario starts has exited before the next scenario in the same cucumber worker begins,
  whether the scenario passed or failed, and no BFF a BDD run started is still running once that run ends, however
  it ends.
  To see what one scenario leaves behind, the test runs practice scenarios with the suite's own hooks, one after
  another in a single cucumber worker, or as a whole BDD run. A practice scenario starts a BFF the way earlier items'
  scenarios do, through the shared BFF start step. The test records each BFF's process and port, and when each
  practice scenario began and ended.
  "Gone" means no process with that BFF's process id is running. "Free" means the test can open a server of its own
  on that port.

  Rule: A BFF a scenario starts has exited before the next scenario in the same cucumber worker begins

    @ac-1
    Scenario: A scenario that started a BFF passes, and its BFF has exited before the next scenario begins
      Given a practice scenario "Starts a BFF" tagged with no BFF item's tag that starts a BFF and then passes
      And a practice scenario "Comes next" that does nothing but record the running processes when it begins
      When the two practice scenarios run one after the other in a single cucumber worker
      Then "Starts a BFF" is reported as passed
      And the BFF that "Starts a BFF" started had exited before "Comes next" began
      And no process "Comes next" recorded is the BFF that "Starts a BFF" started

    @ac-1
    Scenario: A scenario that started a BFF fails, and its BFF has exited before the next scenario begins
      Given a practice scenario "Starts a BFF and fails" tagged with no BFF item's tag that starts a BFF and then fails on its last step
      And a practice scenario "Comes next" that does nothing but record the running processes when it begins
      When the two practice scenarios run one after the other in a single cucumber worker
      Then "Starts a BFF and fails" is reported as failed
      And the BFF that "Starts a BFF and fails" started had exited before "Comes next" began
      And no process "Comes next" recorded is the BFF that "Starts a BFF and fails" started

    @ac-1
    Scenario: A BFF that ignores being asked to stop has still exited before the next scenario begins
      Given a practice scenario "Starts a stubborn BFF" tagged with no BFF item's tag that starts a BFF which keeps running when it is asked to stop
      And a practice scenario "Comes next" that does nothing but record the running processes when it begins
      When the two practice scenarios run one after the other in a single cucumber worker
      Then the BFF that "Starts a stubborn BFF" started had exited before "Comes next" began
      And no process "Comes next" recorded is the BFF that "Starts a stubborn BFF" started

    @ac-1
    Scenario: A scenario whose step times out while its BFF runs still leaves no BFF for the next scenario
      Given a practice scenario "Starts a BFF and hangs" tagged with no BFF item's tag that starts a BFF, then runs a step that never finishes and times out
      And a practice scenario "Comes next" that does nothing but record the running processes when it begins
      When the two practice scenarios run one after the other in a single cucumber worker
      Then "Starts a BFF and hangs" is reported as failed
      And the BFF that "Starts a BFF and hangs" started had exited before "Comes next" began

    @ac-1
    Scenario: A scenario that fails while its BFF is still starting leaves no BFF for the next scenario
      Given a practice scenario "Fails during BFF start" tagged with no BFF item's tag whose BFF start step fails after the BFF's process has started but before it answers on its port
      And a practice scenario "Comes next" that does nothing but record the running processes when it begins
      When the two practice scenarios run one after the other in a single cucumber worker
      Then "Fails during BFF start" is reported as failed
      And the BFF process that "Fails during BFF start" started had exited before "Comes next" began

    @ac-1
    Scenario: A scenario that starts two BFFs leaves neither for the next scenario
      Given a practice scenario "Starts two BFFs" tagged with no BFF item's tag that starts a BFF, stops it, and starts another on a new port
      And a practice scenario "Comes next" that does nothing but record the running processes when it begins
      When the two practice scenarios run one after the other in a single cucumber worker
      Then both BFFs that "Starts two BFFs" started had exited before "Comes next" began

  Rule: No BFF a BDD run started is still running once the run ends, however the run ends

    @ac-2
    Scenario Outline: A BDD run ends, and none of the BFFs it started is still running
      Given a BDD run of practice scenarios in 2 cucumber workers, none tagged with a BFF item's tag, each of which starts a BFF
      And <how>
      When the BDD run ends
      Then the run's exit code says it <outcome>
      And no BFF process the run started is still running
      And every port a BFF in the run listened on is free

      Examples:
        | how                                                                | outcome     |
        | every practice scenario passes                                     | passed      |
        | one practice scenario fails on its last step                       | failed      |
        | one practice scenario's BFF keeps running when it is asked to stop | passed      |
        | one practice scenario runs a step that times out                   | failed      |

    @ac-2
    Scenario Outline: A BDD run stopped from outside leaves no BFF running
      Given a BDD run of practice scenarios in 2 cucumber workers, none tagged with a BFF item's tag, each of which starts a BFF and then waits
      And every practice scenario's BFF answers on its port
      When the run is sent <signal>
      And the run ends
      Then the run's exit code says it did not pass
      And no BFF process the run started is still running
      And every port a BFF in the run listened on is free

      Examples:
        | signal  |
        | SIGINT  |
        | SIGTERM |

    @ac-2
    Scenario: A BDD run whose cucumber worker dies leaves no BFF running
      Given a BDD run of practice scenarios in 2 cucumber workers, none tagged with a BFF item's tag, each of which starts a BFF and then waits
      And every practice scenario's BFF answers on its port
      When one cucumber worker's process is killed outright
      And the run ends
      Then the run's exit code says it did not pass
      And no BFF process the run started is still running
      And every port a BFF in the run listened on is free

    @ac-2
    Scenario: A BFF started outside the BDD run is left running when the run ends
      Given a BFF the test started itself, outside any BDD run, answering on its port
      And a BDD run of practice scenarios in 2 cucumber workers, none tagged with a BFF item's tag, each of which starts a BFF
      When the BDD run ends
      Then no BFF process the run started is still running
      And the BFF the test started itself is still running and answering on its port

  Rule: A test can see that a scenario's BFF is gone and its port free once the scenario ends

    @ac-3
    Scenario: A test starts a BFF in a scenario, ends the scenario, and finds the BFF gone and its port free
      Given a practice scenario "Starts a BFF" tagged with no BFF item's tag that starts a BFF and records its process and port
      When "Starts a BFF" runs in a single cucumber worker and ends
      Then the BFF answered on its recorded port while "Starts a BFF" ran
      And no process with the BFF's recorded process id is running
      And the test can open a server of its own on the BFF's recorded port

    @ac-3
    Scenario: A test starts a stubborn BFF in a failing scenario, and still finds it gone and its port free
      Given a practice scenario "Starts a stubborn BFF and fails" tagged with no BFF item's tag that starts a BFF which keeps running when it is asked to stop, records its process and port, then fails on its last step
      When "Starts a stubborn BFF and fails" runs in a single cucumber worker and ends
      Then "Starts a stubborn BFF and fails" is reported as failed
      And no process with the BFF's recorded process id is running
      And the test can open a server of its own on the BFF's recorded port
