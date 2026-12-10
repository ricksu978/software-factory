@pbi-517
Feature: An agent the cell interrupts after its test run ends hears that no one asked it to stop, and carries on with the stage
  When a stage's agent starts a test run in the background and its call is still going 4 minutes after the run has
  ended, the cell interrupts the call so the stage can go on with the run's result (PBI 437). To the agent, that
  interrupt looks like a person stopping it. Its next message is only the run's result, so the agent may take the
  interrupt as a request to stop and end its stage there, rather than do the work the stage is for.
  With this item, the next message an interrupted agent gets says that the cell interrupted it to hand over the run's
  result, that no person asked it to stop, and that it carries on with its stage. This holds whether the interrupt
  lands while the agent is thinking or in the middle of a tool call, as while it reads the run's output file. A call
  that ends on its own, before its test run has ended, gets the run's result as it does today, with no such note.
  The scenarios run the cell engine against a fake control plane, agent and repo. The test runs are stand-ins, and
  each scenario sets how long a stand-in runs, what it prints and how it ends. Time passes on a fake clock, so no
  scenario waits for real minutes. Unless a scenario says otherwise, the run is for item 482, whose scenarios were
  signed off, and the repo's ".factory/config.yml" has no `command_timeout_minutes` key, so its limit is 15 minutes.

  Rule: An agent the cell interrupts because its test run ended is told, in its next message, that no one asked it to stop and that it carries on with its stage

    @ac-1
    Scenario: An agent waiting on its run's log when the cell interrupts it is told no one asked it to stop
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 3 minutes, prints "3 scenarios (3 passed)" as its last line and exits 0
      And Green's agent then waits on the log of "npm test" for a line that never comes
      When the cell runs Green
      Then the cell interrupts Green's agent's call
      And the next message Green's agent gets says the cell interrupted it to hand over the result of "npm test"
      And that message says no person asked the agent to stop
      And that message says the agent carries on with its stage
      And that message says "npm test" exited 0
      And that message includes the line "3 scenarios (3 passed)"

    @ac-1
    Scenario: An agent interrupted after a failing run is told no one asked it to stop, and gets the failure
      Given Red's agent starts "npm run bdd" in the background
      And "npm run bdd" runs for 2 minutes, prints "......F..." with no line end after it and exits 1
      And Red's agent then waits on the log of "npm run bdd" for a line that never comes
      When the cell runs Red
      Then the cell interrupts Red's agent's call
      And the next message Red's agent gets says the cell interrupted it to hand over the result of "npm run bdd"
      And that message says no person asked the agent to stop
      And that message says the agent carries on with its stage
      And that message says "npm run bdd" exited 1

    @ac-1
    Scenario: An agent interrupted after the cell stopped its run at the time limit is told no one asked it to stop
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 20 minutes, printing only "....." with no line end after it
      And Green's agent then waits on the log of "npm test" for a line that never comes
      When the cell runs Green
      Then "npm test" is stopped at 15 minutes after it started
      And the cell interrupts Green's agent's call
      And the next message Green's agent gets says the cell interrupted it to hand over the result of "npm test"
      And that message says no person asked the agent to stop
      And that message says the agent carries on with its stage
      And that message says the cell stopped "npm test" at its time limit of 15 minutes

    @ac-1
    Scenario: An interrupted agent that started two test runs is told once that no one asked it to stop
      Given Green's agent starts "npm test" and then "npm run bdd" in the background
      And "npm test" runs for 2 minutes and exits 0
      And "npm run bdd" runs for 3 minutes and exits 1
      And Green's agent then waits on the log of "npm run bdd" for a line that never comes
      When the cell runs Green
      Then the cell interrupts Green's agent's call
      And the next message Green's agent gets says no person asked the agent to stop exactly once
      And that message says the agent carries on with its stage
      And that message says "npm test" exited 0
      And that message says "npm run bdd" exited 1

  Rule: An interrupt that lands during a tool call gets the same next message

    @ac-2
    Scenario: An agent interrupted while it reads its run's output file is told no one asked it to stop
      Given Green's agent starts "npm test > test-output.txt" in the background
      And "npm test > test-output.txt" runs for 3 minutes, writes its output to "test-output.txt" and exits 0
      And Green's agent is reading "test-output.txt" when the cell interrupts its call
      When the cell runs Green
      Then the cell interrupts Green's agent's call during its read of "test-output.txt"
      And the next message Green's agent gets says the cell interrupted it to hand over the result of "npm test > test-output.txt"
      And that message says no person asked the agent to stop
      And that message says the agent carries on with its stage
      And that message says "npm test > test-output.txt" exited 0

    @ac-2
    Scenario: An agent interrupted during a tool call gets the same note as one interrupted between tool calls
      Given one Green attempt whose agent is interrupted while it waits on the log of "npm test"
      And another Green attempt whose agent is interrupted while it reads the output file of "npm test"
      And in both attempts "npm test" runs for 3 minutes and exits 0
      When the cell runs both attempts
      Then the note on being interrupted in the next message each agent gets is the same in both attempts
      And in both attempts that note says no person asked the agent to stop and that it carries on with its stage

  Rule: A call that ends on its own before its test run ends gets the run's result with no note on being interrupted, as today

    @ac-3 @regression
    Scenario: A call that ends on its own before its passing run ends gets the run's result and no note
      Given Green's agent starts "npm test" in the background
      And Green's agent's call ends on its own 1 minute after Green started
      And "npm test" runs for 3 minutes, prints "3 scenarios (3 passed)" as its last line and exits 0
      When the cell runs Green
      Then the cell does not interrupt Green's agent's call
      And the next message Green's agent gets says "npm test" exited 0
      And that message includes the line "3 scenarios (3 passed)"
      And that message does not say the cell interrupted the agent
      And that message does not say no person asked the agent to stop

    @ac-3 @regression
    Scenario: A call that ends on its own before its failing run ends gets the run's result and no note
      Given Red's agent starts "npm run bdd" in the background
      And Red's agent's call ends on its own 30 seconds after Red started
      And "npm run bdd" runs for 2 minutes, prints "......F..." with no line end after it and exits 1
      When the cell runs Red
      Then the cell does not interrupt Red's agent's call
      And the next message Red's agent gets says "npm run bdd" exited 1
      And that message does not say the cell interrupted the agent
      And that message does not say no person asked the agent to stop
