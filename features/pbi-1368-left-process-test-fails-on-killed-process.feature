@pbi-1368
Feature: The unit tests of sh that ask whether a process is still running can't pass on a process that has been killed
  The unit test "a command ends when its shell exits" in `src/cell/engine.test.ts` shows that sh answers while a
  process the command left running is still running. It reads `/proc` straight after sh answers. A process the system
  has just been told to kill can still show as running in `/proc` for a moment. So code that answers only once it has
  killed that process can pass the test. The same goes for any other test in that file that passes when it finds
  a process "still running".
  With this item, a process that has been killed never counts as still running in those tests, even while `/proc`
  still shows it. A process that is really still running still counts, including one that ignored a SIGTERM.
  A stand-in replaces part of sh in `src/cell/engine.ts`, as each scenario says, and the rest of the code runs as it
  is. Where a scenario says `/proc` still shows a killed process as running, the stand-in makes it so for as long as
  the test reads it. So the scenario's result never depends on how soon the system clears away a killed process, or
  how busy the machine is. A nested run runs the named unit test from `src/cell/engine.test.ts` and reports whether
  it passed.

  Rule: The test "a command ends when its shell exits" fails on code that answers only once it has killed the process the command left running

    @ac-1
    Scenario: The test fails when sh answers only once the left process has been killed, while /proc still shows it running
      Given a stand-in for sh that answers only once the process the command left running has been killed
      And `/proc` still shows that killed process as running when sh answers
      When a nested run runs the unit test "a command ends when its shell exits"
      Then the nested run ran that test
      And the test failed
      And its failure says the process the command left running was no longer running when sh answered

    @ac-1 @regression
    Scenario: The test fails when sh answers only once the left process has been killed and is gone from /proc
      Given a stand-in for sh that answers only once the process the command left running has been killed
      And `/proc` no longer shows that process when sh answers
      When a nested run runs the unit test "a command ends when its shell exits"
      Then the nested run ran that test
      And the test failed

    @ac-2 @regression
    Scenario: The test passes on sh as it is, with the left process still running
      Given sh as it is
      When a nested run runs the unit test "a command ends when its shell exits"
      Then the nested run ran that test
      And the test passed
      And the process the command left running was still running when the test checked it

  Rule: No other test in the engine's unit tests can pass on a killed process that still shows as running

    @ac-3
    Scenario: The SIGTERM grace test fails when sh kills the process at once, while /proc still shows it running
      Given a stand-in for sh that sends SIGKILL in place of SIGTERM when it stops a command at its limit
      And `/proc` still shows the killed process as running when the test asks whether it outlived the SIGTERM
      When a nested run runs the unit test "a process that ignores SIGTERM still gets the SIGKILL after a command is stopped at its limit"
      Then the nested run ran that test
      And the test failed
      And its failure says the process had not outlived the SIGTERM

    @ac-3
    Scenario: Every engine unit test that passes on "still running" fails when the process it asks about was killed and /proc still shows it running
      Given the unit tests in `src/cell/engine.test.ts` that pass when they find a process still running
      And for each of them a stand-in for sh that kills that process before the test asks about it
      And `/proc` still shows the killed process as running when the test asks
      When a nested run runs each of those tests against its stand-in
      Then the nested run ran at least 2 such tests
      And among them were "a command ends when its shell exits" and "a process that ignores SIGTERM still gets the SIGKILL after a command is stopped at its limit"
      And each of them failed

    @ac-3 @regression
    Scenario: The SIGTERM grace test passes on sh as it is, where the process only ignored the SIGTERM
      Given sh as it is
      When a nested run runs the unit test "a process that ignores SIGTERM still gets the SIGKILL after a command is stopped at its limit"
      Then the nested run ran that test
      And the test passed
