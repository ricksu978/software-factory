@pbi-1251
Feature: The tests that check a left-over agent command was stopped don't count a killed process as running, so a busy machine can't fail them
  The two unit tests in `src/agent/own-group.test.ts` start a cell's agent call against a stand-in CLI. The
  stand-in's agent starts a long command, `sleep 300`, and leaves it running. The cell is then interrupted, and
  each test checks that the cell stopped that command.

  Today the tests get two things wrong on a busy machine:
    - They ask the system whether the command's process id still exists. A process that was killed but that no
      parent has reaped yet still has its id, so the tests call a stopped command "still running" and fail.
    - They wait a fixed 2 seconds for the stand-in to start its command before they interrupt the cell. When the
      stand-in is slow to start it, the command's process id has not been written yet, and the tests fail
      without ever checking anything.

  With this item, a killed command counts as gone even while it waits to be reaped, and the tests wait for the
  command to start however slowly the stand-in starts it. A command the cell really leaves running still fails
  the tests, with a message that says the command still runs.

  The scenarios run the tests in `src/agent/own-group.test.ts` in a scratch copy, against the stand-in CLI or
  the cell each scenario describes, and read the test run's outcome and messages. A test that finds the command
  still running gives up only after a wait of 60 seconds or more; where a scenario needs that wait to run out, it
  makes it run out at once in the scratch copy, and any command it leaves running is stopped when it ends.

  Rule: A command that was killed counts as gone, even while it waits to be reaped

    @ac-1
    Scenario: A command that was killed but isn't reaped until the test ends passes the check that it is gone
      Given a stand-in CLI whose agent's command is killed when the cell stops it, but isn't reaped until the test ends
      When the tests in `own-group.test.ts` run against that stand-in CLI
      Then the test "a left command is gone when the call returns, even when its CLI had to be killed (#1173)" passes
      And the test "a command the cell stopped is named, even one the agent sent to the background with & (#1173)" passes
      And the command was still waiting to be reaped when each test checked it

  Rule: The tests wait for the command to start, however slowly the stand-in starts it

    @ac-2
    Scenario: A stand-in CLI that takes 5 seconds to start its command passes the tests
      Given a stand-in CLI that takes 5 seconds to start its agent's command
      When the tests in `own-group.test.ts` run against that stand-in CLI
      Then every test in `own-group.test.ts` passes
      And no test failed for want of the command's process id

    @ac-2
    Scenario: The tests interrupt the cell only once the slow command has started
      Given a stand-in CLI that takes 5 seconds to start its agent's command
      When the tests in `own-group.test.ts` run against that stand-in CLI
      Then in each test the cell was interrupted after the command had started

  Rule: A command the cell really leaves running still fails the tests, saying it still runs

    @ac-3 @regression
    Scenario: A cell that leaves the agent's command running fails the tests, saying the command still runs
      Given a cell that leaves the agent's command running when it is stopped
      And the stand-in CLI that `own-group.test.ts` uses today
      When the tests in `own-group.test.ts` run against that cell
      And each test's wait for the command to be gone runs out
      Then the test "a left command is gone when the call returns, even when its CLI had to be killed (#1173)" fails
      And the test "a command the cell stopped is named, even one the agent sent to the background with & (#1173)" fails
      And each failure message says the command still runs
