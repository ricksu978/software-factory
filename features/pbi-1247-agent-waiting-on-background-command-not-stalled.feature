@pbi-1247
Feature: An agent that ends its turn to wait for a background command isn't failed as stalled, and a command that never ends is stopped after 30 minutes
  A stage's agent may start a command in the background that isn't a test run, such as a build, and end its turn to
  wait for it. The call doesn't return while that command still runs, and the agent hears when it ends, so its stage
  goes on in the same session. But while the agent waits, the cell reports no progress. Once the stall timeout passes,
  the factory fails the attempt as stalled, although the agent is only waiting for its command. A command that never
  ends, such as a `tail -f` on a log, keeps the call from ever returning.
  With this item, an attempt whose agent has ended its turn while a background command it started still runs isn't
  failed as stalled. When the command ends, the agent hears it ended and the stage goes on in the same session. A
  command still running 30 minutes after the agent's turn ended is stopped by the cell. The agent's next message then
  names the command, says the cell stopped it, and says the stage goes on. A turn that ends with no background command
  running returns at once, and an agent call that is silent with no tool call open and no background command running
  is still failed as stalled once the stall timeout passes, as today.
  This item covers calls the cell didn't interrupt. A background test run is run by the cell itself (PBI 437), and a
  call the cell interrupts goes on past the commands its agent left running (#1173). So no scenario starts a real test
  run. One scenario covers a test run the agent ran in the foreground, which Claude Code moved to the background once
  it passed its 600-second limit for a foreground command, and the agent then ended its turn to wait. The cell doesn't
  run that test run itself, and the scenario's command is a stand-in like the others.
  The scenarios run the cell engine with the cell's own agent call, `runAgent`, against a fake control plane, a fake
  repo and a fake agent process that stands in for the Agent SDK's query. As the real one does, the fake process sends
  its messages, its result message included, keeps its message stream open while a background command the agent
  started still runs, and tells the agent when such a command ends, which starts the agent's next turn in the same
  session. When a scenario says the fake process moves a foreground command to the background, it sends the messages
  the Agent SDK sends when Claude Code does that, taken from the SDK's own types. The background commands are stand-ins, and each scenario sets how long one runs and how it ends. The stall
  check is the factory's, applied to the progress the cell reported. Time passes on one fake clock, which serves as both
  the factory's and the cell's, so no scenario waits for real minutes. When the fake clock has nothing left to run and
  a call still hasn't returned, "the cell runs Green" ends anyway, so a call that never returns fails a scenario on a
  Then, not on a time-out in the When. Unless a scenario says otherwise, the run is for item 482, whose scenarios were
  signed off, the agent's session is "sess-green-1", and the stall timeout is 10 minutes.

  Rule: An attempt whose agent waits for a background command it started isn't failed as stalled

    @ac-1
    Scenario: The stall check 12 minutes after the agent's turn ended doesn't fail the attempt
      Given Green's agent starts "npm run build" in the background, and it runs for 40 minutes
      And Green's agent's turn ends with its result message 1 minute after Green started, while "npm run build" still runs
      When the cell runs Green
      And the stall check runs 12 minutes after Green's agent's turn ended
      Then Green's attempt is not recorded as failed
      And Green's attempt's message does not give a stall as the reason

    @ac-1
    Scenario: The attempt isn't failed as stalled at any stall check while the agent still waits for its command
      Given Green's agent starts "npm run build" in the background, and it runs for 40 minutes
      And Green's agent's turn ends with its result message 1 minute after Green started, while "npm run build" still runs
      When the cell runs Green
      And the stall check runs every minute from Green's start until 29 minutes after Green's agent's turn ended
      Then no stall check recorded Green's attempt as failed

    @ac-1
    Scenario: An agent waiting for two background commands isn't failed as stalled
      Given Green's agent starts "npm run build" in the background, and it runs for 40 minutes
      And Green's agent starts "docker compose up --wait" in the background, and it runs for 40 minutes
      And Green's agent's turn ends with its result message 1 minute after Green started, while both commands still run
      When the cell runs Green
      And the stall check runs 12 minutes after Green's agent's turn ended
      Then Green's attempt is not recorded as failed
      And Green's attempt's message does not give a stall as the reason

  Rule: When the background command ends, the agent hears it ended and the stage goes on in the same session

    @ac-2
    Scenario: A command that ends 14 minutes after the agent's turn ended wakes the agent, and the stage ends with success
      Given Green's agent starts "npm run build" in the background, and it ends with exit 0 14 minutes after Green's agent's turn ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while "npm run build" still runs
      And Green's agent ends its stage with success 2 minutes after it hears that "npm run build" ended
      When the cell runs Green
      And the stall check runs every minute until Green ends
      Then Green's agent hears that "npm run build" ended
      And Green's agent's next turn is in session "sess-green-1"
      And Green's agent's call returns only once its next turn has ended
      And no stall check recorded Green's attempt as failed
      And Green's attempt ends with success

    @ac-2
    Scenario: A command that fails after those 12 minutes still wakes the agent in the same session
      Given Green's agent starts "npm run build" in the background, and it ends with exit 1 13 minutes after Green's agent's turn ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while "npm run build" still runs
      And Green's agent ends its stage with success 2 minutes after it hears that "npm run build" ended
      When the cell runs Green
      And the stall check runs every minute until Green ends
      Then Green's agent hears that "npm run build" ended with exit 1
      And Green's agent's next turn is in session "sess-green-1"
      And no stall check recorded Green's attempt as failed
      And Green's attempt ends with success

    @ac-2
    Scenario: A command that ends just short of 30 minutes isn't stopped, and the agent hears it ended
      Given Green's agent starts "npm run build" in the background, and it ends with exit 0 29 minutes after Green's agent's turn ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while "npm run build" still runs
      And Green's agent ends its stage with success 2 minutes after it hears that "npm run build" ended
      When the cell runs Green
      And the stall check runs every minute until Green ends
      Then the cell didn't stop "npm run build"
      And Green's agent hears that "npm run build" ended
      And Green's agent's next turn is in session "sess-green-1"
      And no stall check recorded Green's attempt as failed
      And Green's attempt ends with success

    @ac-1 @ac-2
    Scenario: A foreground test run that Claude Code moved to the background keeps the attempt alive, and the agent hears it ended
      Given Green's agent runs "npm test" in the foreground, and the fake agent process moves it to the background after 10 minutes, as Claude Code does
      And Green's agent's turn ends with its result message 11 minutes after Green started, while "npm test" still runs
      And "npm test" ends with exit 0 14 minutes after Green's agent's turn ends
      And Green's agent ends its stage with success 2 minutes after it hears that "npm test" ended
      When the cell runs Green
      And the stall check runs every minute until Green ends
      Then Green's agent hears that "npm test" ended
      And Green's agent's next turn is in session "sess-green-1"
      And no stall check recorded Green's attempt as failed
      And Green's attempt ends with success

  Rule: The cell stops a background command still running 30 minutes after the agent's turn ended, and the agent's next message names it and says the stage goes on

    @ac-3
    Scenario: A command that never ends is stopped 30 minutes after the agent's turn ended, and the agent is told
      Given Green's agent starts "tail -f build.log" in the background, and it never ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while "tail -f build.log" still runs
      And Green's agent ends its stage with success 2 minutes after its next message arrives
      When the cell runs Green
      Then the cell stops "tail -f build.log" 30 minutes after Green's agent's turn ended
      And the next message Green's agent gets names "tail -f build.log"
      And that message says the cell stopped "tail -f build.log"
      And that message says the agent's stage goes on
      And Green's agent's next turn is in session "sess-green-1"
      And Green's attempt ends with success

    @ac-3
    Scenario: The cell doesn't stop the command before 30 minutes have passed since the agent's turn ended
      Given Green's agent starts "tail -f build.log" in the background, and it never ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while "tail -f build.log" still runs
      When the cell runs Green
      Then "tail -f build.log" is still running 29 minutes after Green's agent's turn ended
      And the cell stops "tail -f build.log" 30 minutes after Green's agent's turn ended

    @ac-3
    Scenario: The 30 minutes count from the end of the agent's turn, not from the command's start
      Given Green's agent starts "tail -f build.log" in the background 1 minute after Green started, and it never ends
      And Green's agent's turn ends with its result message 21 minutes after Green started, while "tail -f build.log" still runs
      When the cell runs Green
      Then "tail -f build.log" is still running 31 minutes after Green started
      And the cell stops "tail -f build.log" 30 minutes after Green's agent's turn ended

    @ac-3
    Scenario: Each of two commands that never end is stopped and named in the agent's next message
      Given Green's agent starts "tail -f build.log" in the background, and it never ends
      And Green's agent starts "while true; do sleep 10; done" in the background, and it never ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while both commands still run
      When the cell runs Green
      Then the cell stops "tail -f build.log" 30 minutes after Green's agent's turn ended
      And the cell stops "while true; do sleep 10; done" 30 minutes after Green's agent's turn ended
      And the next message Green's agent gets names "tail -f build.log" and "while true; do sleep 10; done"
      And that message says the agent's stage goes on

    @ac-3
    Scenario: Only the command still running at 30 minutes is named as stopped
      Given Green's agent starts "npm run build" in the background, and it runs for 1 minute and exits 0
      And Green's agent starts "tail -f build.log" in the background, and it never ends
      And Green's agent's turn ends with its result message 2 minutes after Green started, while "tail -f build.log" still runs
      When the cell runs Green
      Then the cell stops "tail -f build.log" 30 minutes after Green's agent's turn ended
      And the cell didn't stop "npm run build"
      And the message that tells Green's agent the cell stopped a command names "tail -f build.log"
      And that message does not name "npm run build"

    @ac-3
    Scenario: The attempt whose command never ends isn't failed as stalled while the cell waits out the 30 minutes
      Given Green's agent starts "tail -f build.log" in the background, and it never ends
      And Green's agent's turn ends with its result message 1 minute after Green started, while "tail -f build.log" still runs
      And Green's agent ends its stage with success 2 minutes after its next message arrives
      When the cell runs Green
      And the stall check runs every minute until Green ends
      Then no stall check recorded Green's attempt as failed
      And Green's attempt ends with success

  Rule: A turn that ends with no background command running returns at once, as today

    @ac-4 @regression
    Scenario: A call whose agent started no background command returns as its result arrives
      Given Green's agent starts no command in the background
      And Green's agent's turn ends with its result message 2 minutes after Green started
      When the cell runs Green
      Then Green's agent's call returns 2 minutes after Green started
      And the cell stops no command

    @ac-4 @regression
    Scenario: A call whose background command ended before the turn ended returns as its result arrives
      Given Green's agent starts "npm run build" in the background, and it runs for 1 minute and exits 0
      And Green's agent's turn ends with its result message 3 minutes after Green started
      When the cell runs Green
      Then Green's agent's call returns 3 minutes after Green started
      And the cell stops no command

  Rule: An agent call that is silent with no tool call open and no background command running is failed as stalled after 10 minutes, as today

    @ac-5 @regression
    Scenario: A silent call with nothing running is failed as stalled when 10 minutes pass
      Given Green's agent starts no command in the background
      And Green's agent goes silent 1 minute after Green started, with no tool call open, and sends nothing more
      When the cell runs Green
      And the stall check runs 11 minutes after Green started
      Then Green's attempt is recorded as failed
      And Green's attempt's message gives a stall as the reason, naming the 10-minute stall timeout

    @ac-5 @regression
    Scenario: A silent call with nothing running isn't failed before the 10 minutes have passed
      Given Green's agent starts no command in the background
      And Green's agent goes silent 1 minute after Green started, with no tool call open, and sends nothing more
      When the cell runs Green
      And the stall check runs 9 minutes after Green started
      Then Green's attempt is not recorded as failed
