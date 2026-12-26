@pbi-636
Feature: The Green stage reads the output of test runs it starts in the background
  Green often starts a test run, such as "npm test" or the full BDD suite, as a background process, and then needs
  that run's output to decide whether its work is done and can be committed. Today Green's request to read that
  output is blocked, so Green can't see how its run is going or how it ended, and can stall short of a commit.
  With this item, a Green attempt can read the output of a background process it started itself: the output so far
  while the process runs, and the whole of its stdout and stderr, with its exit code, once it has ended. A request to
  read a background process that a different attempt or cell started is still denied, and every denied request is
  written to the attempt's transcript with the command it was for, so the owner can see what Green was refused.
  The scenarios run the cell engine against a fake control plane, agent and repo. The test runs are stand-ins, and
  each scenario sets what a stand-in prints, on which stream, and how it ends. Time passes on a fake clock, so no
  scenario waits for real minutes.

  Rule: A Green attempt can read the output of a background process it started, while that process is still running

    @ac-1
    Scenario: Green reads the output its running "npm test" has printed so far
      Given Green's agent starts "npm test" as a background process
      And "npm test" prints "2 passing" and then keeps running
      When Green's agent asks for the output of "npm test" while it is still running
      Then the request is not denied
      And Green's agent is given output that includes "2 passing"
      And Green's agent is told that "npm test" is still running

    @ac-1
    Scenario: Green reads again later and gets what its running process has printed since
      Given Green's agent starts "npm test" as a background process
      And "npm test" prints "2 passing" and then keeps running
      And Green's agent has read the output of "npm test" once
      And "npm test" then prints "5 passing" and keeps running
      When Green's agent asks for the output of "npm test" again
      Then the request is not denied
      And Green's agent is given output that includes "5 passing"

    @ac-1
    Scenario: Green reads a running process that has printed nothing yet
      Given Green's agent starts "npm test" as a background process
      And "npm test" has printed nothing yet and keeps running
      When Green's agent asks for the output of "npm test"
      Then the request is not denied
      And Green's agent is told that "npm test" is still running and has printed nothing yet

  Rule: Once its background process has finished, a Green attempt gets the run's complete stdout and stderr

    @ac-2
    Scenario: Green gets the complete stdout and stderr of a finished BDD suite run
      Given Green's agent starts the full BDD suite with "npm run bdd" as a background process
      And "npm run bdd" prints 400 lines to stdout, the last of them "120 scenarios (120 passed)"
      And "npm run bdd" prints "Warning: deprecated step syntax" to stderr
      And "npm run bdd" then exits 0
      When Green's agent asks for the output of "npm run bdd"
      Then the request is not denied
      And Green's agent is given all 400 lines "npm run bdd" printed to stdout, in the order they were printed
      And that output includes "Warning: deprecated step syntax" from stderr

    @ac-2
    Scenario: Green gets the failure details of a finished BDD suite run that failed
      Given Green's agent starts the full BDD suite with "npm run bdd" as a background process
      And "npm run bdd" prints "......F..." to stdout with no line end after it
      And "npm run bdd" prints "AssertionError: expected 3 to equal 4" to stderr
      And "npm run bdd" then exits 1
      When Green's agent asks for the output of "npm run bdd"
      Then the request is not denied
      And Green's agent is given output that includes "......F..."
      And that output includes "AssertionError: expected 3 to equal 4"

  Rule: A Green attempt can read the exit code of a background test process once that process ends

    @ac-3
    Scenario: Green reads the exit code of a background test run that passed
      Given Green's agent starts "npm test" as a background process
      And "npm test" exits 0
      When Green's agent asks for the output of "npm test"
      Then the request is not denied
      And Green's agent is told that "npm test" exited 0

    @ac-3
    Scenario: Green reads the exit code of a background test run that failed
      Given Green's agent starts "npm test" as a background process
      And "npm test" exits 1
      When Green's agent asks for the output of "npm test"
      Then the request is not denied
      And Green's agent is told that "npm test" exited 1

    @ac-3
    Scenario: Green reads the exit code of a background test run the cell stopped at its time limit
      Given Green's agent starts "npm test" as a background process
      And "npm test" runs past the repo's time limit of 15 minutes
      When the cell stops "npm test" at its time limit
      And Green's agent asks for the output of "npm test"
      Then the request is not denied
      And Green's agent is told that "npm test" was stopped at its time limit of 15 minutes
      And Green's agent is told the exit code "npm test" ended with

  Rule: A Green attempt can't read a background process that a different attempt or cell started

    @ac-4
    Scenario: Green can't read a background process an earlier attempt of the same run started
      Given an earlier Green attempt started "npm test" as a background process
      And that "npm test" prints "secret-from-attempt-1"
      And a new Green attempt has begun
      When the new attempt's agent asks for the output of the earlier attempt's "npm test"
      Then the request is denied
      And the new attempt's agent is told it can only read background processes its own attempt started
      And the new attempt's agent is not given "secret-from-attempt-1"

    @ac-4
    Scenario: Green can't read a background process another cell started
      Given another cell, working on item 482, started "npm run bdd" as a background process
      And that "npm run bdd" prints "output-of-item-482"
      When a Green attempt for this item asks for the output of the other cell's "npm run bdd"
      Then the request is denied
      And Green's agent is told it can only read background processes its own attempt started
      And Green's agent is not given "output-of-item-482"

    @ac-4
    Scenario: Green reads its own background process but not another attempt's, in the same attempt
      Given an earlier Green attempt started "npm run bdd" as a background process
      And a new Green attempt starts "npm test" as a background process
      When the new attempt's agent asks for the output of its own "npm test"
      And the new attempt's agent asks for the output of the earlier attempt's "npm run bdd"
      Then the request for "npm test" is not denied
      And the request for "npm run bdd" is denied
      And the new attempt's agent is told it can only read background processes its own attempt started

  Rule: Every denied request to read a background process is written to the attempt's transcript with its command

    @ac-5
    Scenario: A denied read of another attempt's process is named in the transcript with its command
      Given an earlier Green attempt started "npm run bdd" as a background process
      And a new Green attempt has begun
      And the new attempt's agent asks for the output of the earlier attempt's "npm run bdd"
      When the new attempt's transcript is written
      Then the transcript has an entry saying a request to read a background process's output was denied
      And that entry names the command "npm run bdd"
      And that entry says why the request was denied

    @ac-5
    Scenario: Each denied read in an attempt gets its own transcript entry
      Given another cell started "npm test" as a background process
      And an earlier Green attempt started "npm run bdd" as a background process
      And a new Green attempt's agent asks for the output of the other cell's "npm test"
      And the new attempt's agent asks for the output of the earlier attempt's "npm run bdd"
      When the new attempt's transcript is written
      Then the transcript has 2 entries saying a request to read a background process's output was denied
      And one of those entries names the command "npm test"
      And the other names the command "npm run bdd"

    @ac-5
    Scenario: A read that is allowed writes no denial to the transcript
      Given Green's agent starts "npm test" as a background process
      And "npm test" exits 0
      And Green's agent asks for the output of "npm test"
      When the attempt's transcript is written
      Then the transcript shows Green's agent was given the output of "npm test"
      And the transcript has no entry saying a request to read a background process's output was denied

  Rule: Green can run a test suite in the background, read its result and commit, with no permission block

    @ac-6
    Scenario: Green runs the suite in the background, reads that it passed, and commits
      Given a run for an item whose scenarios were signed off
      And Green's agent changes a file in the repo
      And Green's agent starts "npm test" as a background process
      And "npm test" prints "12 passing" and exits 0
      And Green's agent reads the output of "npm test" and commits once it sees the run passed
      When the cell runs Green in the factory
      Then Green's agent is given the output of "npm test", including "12 passing" and exit code 0
      And the attempt's transcript has no entry saying a request was denied
      And Green makes a commit holding its change

    @ac-6
    Scenario: Green reads a failing background run, fixes the code, reruns in the background and commits
      Given a run for an item whose scenarios were signed off
      And Green's agent starts "npm test" as a background process, which prints "1 failing" and exits 1
      And Green's agent reads the output of "npm test" and changes a file to fix the failure
      And Green's agent starts "npm test" again as a background process, which prints "12 passing" and exits 0
      And Green's agent reads the output of the second "npm test" and commits once it sees the run passed
      When the cell runs Green in the factory
      Then Green's agent is given the output of both runs of "npm test"
      And the attempt's transcript has no entry saying a request was denied
      And Green makes a commit holding its fix
