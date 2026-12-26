@pbi-993
Feature: The #649 unit tests wait for a killed process to be gone, so a loaded runner doesn't turn main red
  Two unit tests in `src/bdd/run.test.ts` check that a process is gone once a run ends or is stopped. They
  ask straight after the kill is sent, but a process the system has been told to kill can take a moment to
  go, longer still on a loaded runner. So the tests fail now and then and turn main red.
  This item gives those tests a liveness check that waits: it asks again and again whether the process is
  still running, passes as soon as it is gone, and fails only if it is still running when a deadline of a
  few seconds passes. A process that was never killed still fails, so the tests still prove the kill
  happens.

  Rule: The liveness check waits a few seconds for the process to be gone, and passes as soon as it is

    @ac-1
    Scenario: A process that goes a moment after the check starts passes the check
      Given a process that is running now and ends by itself 1 second from now
      When the liveness check waits for that process to be gone
      Then the check passes
      And the check asked at most once more whether the process was running after it ended

    @ac-1
    Scenario: A process that is already gone passes the check straight away
      Given a process that has already ended
      When the liveness check waits for that process to be gone
      Then the check passes
      And the check asked once whether the process was running

    @ac-1
    Scenario: A process still running when the deadline passes fails the check, and only once the deadline has passed
      Given a process that keeps running and is never killed
      When the liveness check waits for that process to be gone
      Then the check fails
      And the check failed no sooner than 2 seconds after it started
      And the check's failure says the process was still running when its deadline passed

    @ac-1
    Scenario: Both liveness checks in the #649 unit tests use the waiting check
      Given the unit tests in `src/bdd/run.test.ts`
      Then the test "a process a run's scenario started and left running is gone once the run ends" checks its process with the waiting liveness check
      And the test "a run that goes quiet for the idle window is stopped, with every process under it, and exits non-zero" checks its process with the waiting liveness check
      And neither test asks only once whether its process is running

  Rule: A process that was never killed still fails the check, so the tests still prove the kill happens

    @ac-2
    Scenario: A process nobody kills fails the check
      Given a process that keeps running and is never killed
      When the liveness check waits for that process to be gone
      Then the check fails
      And the process is still running after the check has failed

    @ac-2
    Scenario: The failure names the process that is still running
      Given a process that keeps running and is never killed
      When the liveness check waits for that process to be gone
      Then the check fails
      And the failure message names that process's id as still running
