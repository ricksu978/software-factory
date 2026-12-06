@pbi-437
Feature: A stage goes on once a test run its agent started ends, so the agent's wait on the run's log can't hold the WIP slot
  A stage's agent may start a test run in the background and then wait on the run's log for the line that says the
  run is over. When that line never comes, as when the run's last output is the suite's progress dots with no line
  end after them, the agent waits on. The stage never ends and its item holds a WIP slot until someone steps in.
  The cell already stops each command it runs itself at the repo's `command_timeout_minutes` (PBI 399), but a test
  run the agent started has no such limit.
  With this item, the cell watches each test run a stage's agent starts. Once the run has ended, the stage goes on
  within 5 minutes, whatever the run's last line of output was, and it has the run's result in hand: the run's exit
  status and its last lines of output. A run still going at `command_timeout_minutes` is stopped, and the stage gets
  the message the gate's commands get when the cell stops them at their limit.
  The scenarios run the cell engine against a fake control plane, agent and repo. The test runs are stand-ins, and
  each test sets how long a stand-in runs, what it prints and how it ends. Time passes on a fake clock, so no
  scenario waits for real minutes. Unless a scenario says otherwise, the run is for item 482, whose scenarios were
  signed off, the repo's ".factory/config.yml" has no `command_timeout_minutes` key, so its limit is 15 minutes,
  and the agent waits on the test run's log for a line that says "passing" or "failing" at its start.

  Rule: Once a test run a stage's agent started has ended, the stage goes on within 5 minutes, whatever the run's last line was

    @ac-1
    Scenario: Green goes on after its agent's test run ends without the line the agent waits for
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 3 minutes, prints "3 scenarios (3 passed)" as its last line and exits 0
      When the cell runs Green
      Then Green has gone on by 8 minutes after it started
      And Green is no longer waiting on the log of "npm test"

    @ac-1
    Scenario: Red goes on after its agent's test run ends with progress dots as its last output
      Given Red's agent starts "npm run bdd" in the background
      And "npm run bdd" runs for 2 minutes, prints "......F..." with no line end after it and exits 1
      When the cell runs Red
      Then Red has gone on by 7 minutes after it started

    @ac-1
    Scenario: A stage goes on after its agent's test run ends having printed nothing at all
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 1 minute, prints nothing and exits 0
      When the cell runs Green
      Then Green has gone on by 6 minutes after it started

    @ac-1
    Scenario: A stage whose agent's test run is still going waits for it, then goes on within 5 minutes of its end
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 12 minutes, prints "......" with no line end after it and exits 0
      When the cell runs Green
      Then Green has not gone on at 11 minutes after it started
      And Green has gone on by 17 minutes after it started

  Rule: A stage that goes on once its agent's test run has ended has the run's result in hand

    @ac-2
    Scenario: A stage that goes on after a passing run has its exit status and its last lines
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 3 minutes, prints these lines last and exits 0:
        | line                        |
        | Totals add up ✔             |
        | Refunds show negative ✔     |
        | 2 scenarios (2 passed)      |
      When the cell runs Green
      Then Green has gone on by 8 minutes after it started
      And the result Green goes on with says "npm test" exited 0
      And the result Green goes on with ends with the line "2 scenarios (2 passed)"
      And the result Green goes on with includes the line "Refunds show negative ✔"

    @ac-2
    Scenario: A stage that goes on after a failing run has its exit status and its last lines
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 3 minutes, prints these lines last and exits 1:
        | line                                 |
        | Refunds show negative ✖              |
        | AssertionError: expected -5, got 5   |
        | 2 scenarios (1 failed, 1 passed)     |
      When the cell runs Green
      Then Green has gone on by 8 minutes after it started
      And the result Green goes on with says "npm test" exited 1
      And the result Green goes on with includes the line "AssertionError: expected -5, got 5"
      And the result Green goes on with ends with the line "2 scenarios (1 failed, 1 passed)"

    @ac-2
    Scenario: A stage that goes on after a run with a long output has its last lines, not the whole output
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 4 minutes, prints 5000 lines ending with "Run ended: 1 failed" and exits 1
      When the cell runs Green
      Then Green has gone on by 9 minutes after it started
      And the result Green goes on with says "npm test" exited 1
      And the result Green goes on with ends with the line "Run ended: 1 failed"
      And the result Green goes on with does not include the first line "npm test" printed

  Rule: A test run whose last output line is unterminated still gives the stage its exit status

    @ac-3
    Scenario Outline: A run ending on unterminated progress dots gives the stage its exit status <status>
      Given Green's agent starts "npm run bdd" in the background
      And "npm run bdd" runs for 2 minutes, prints "<dots>" with no line end after it and exits <status>
      When the cell runs Green
      Then Green has gone on by 7 minutes after it started
      And the result Green goes on with says "npm run bdd" exited <status>
      And the result Green goes on with ends with "<dots>"

      Examples:
        | dots         | status |
        | ..........   | 0      |
        | .....F...F.. | 1      |

    @ac-3
    Scenario: A run whose whole output is one unterminated line still gives the stage its exit status
      Given Red's agent starts "npm run bdd" in the background
      And "npm run bdd" runs for 1 minute, prints only "..F" with no line end after it and exits 1
      When the cell runs Red
      Then Red has gone on by 6 minutes after it started
      And the result Red goes on with says "npm run bdd" exited 1
      And the result Red goes on with ends with "..F"

  Rule: A test run a stage's agent started that is still running at `command_timeout_minutes` is stopped, with the gate's message

    @ac-4
    Scenario: An agent's test run still going at the default limit of 15 minutes is stopped, with the gate's message
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 20 minutes, printing "Totals add up ✔" and then "....." with no line end after it
      When the cell runs Green
      Then "npm test" is stopped at 15 minutes after it started
      And "npm test" is no longer running
      And Green gets the message a gate command gets when the cell stops it at its time limit of 15 minutes, for "npm test"
      And that message says the cell stopped "npm test" at its time limit of 15 minutes
      And that message carries the last of "npm test"'s output, "....."
      And the result Green goes on with does not say "npm test" exited 0 or exited 1

    @ac-4
    Scenario: A repo's own `command_timeout_minutes` is the limit for its agents' test runs too
      Given the repo's ".factory/config.yml" sets `command_timeout_minutes` to 40
      And Red's agent starts "npm run bdd" in the background
      And "npm run bdd" runs for 50 minutes
      When the cell runs Red
      Then "npm run bdd" is still running at 39 minutes after it started
      And "npm run bdd" is stopped at 40 minutes after it started
      And Red gets the message that says the cell stopped "npm run bdd" at its time limit of 40 minutes

    @ac-4
    Scenario: An agent's test run that ends just within the limit is not stopped and gives its own result
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 14 minutes, prints "......" with no line end after it and exits 0
      When the cell runs Green
      Then "npm test" is not stopped by the cell
      And Green has gone on by 19 minutes after it started
      And the result Green goes on with says "npm test" exited 0
      And Green gets no message that says the cell stopped "npm test" at its time limit

    @ac-4
    Scenario: A stage whose agent's test run was stopped at the limit goes on rather than wait on the run's log
      Given Green's agent starts "npm test" in the background
      And "npm test" runs for 30 minutes, printing only "...." with no line end after it
      When the cell runs Green
      Then "npm test" is stopped at 15 minutes after it started
      And Green has gone on by 20 minutes after it started
      And Green is no longer waiting on the log of "npm test"
