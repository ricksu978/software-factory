@pbi-509
Feature: A test run wrapped in `bash -c` or `sh -c` is still a test run, so sending it to the background can't escape the limit
  Since #437 the cell watches each test run a stage's agent starts. It takes a test run the agent starts with
  `run_in_background: true` and runs it within the repo's `command_timeout_minutes`. It refuses one the agent sends to
  the background in its own shell with `&` or `nohup`, and tells the agent how to start it again. The cell knows a test
  run by the program the command runs, such as `npm test` or `npm run bdd`. When the agent wraps the run in a shell,
  as in `bash -c "npm run bdd > /tmp/bdd.log 2>&1" &`, the program the cell reads is `bash`, not the suite. So
  the run escapes both the refusal and the limit, and the agent can wait on its log with no limit at all.
  With this item, the cell reads the quoted command of a `bash -c`, `sh -c` or `zsh -c` call for its program, and
  handles a wrapped test run the way it handles the same run unwrapped. A wrapped command that runs no test suite,
  such as a `tail -f` on a log or the agent's own wait loop on one, stays with the agent as it does today.
  The scenarios run the cell engine against a fake control plane, agent and repo, as #437's do. The test runs are
  stand-ins, and each test sets how long a stand-in runs, what it prints and how it ends. Time passes on a fake
  clock, so no scenario waits for real minutes. Unless a scenario says otherwise, the run is for item 482, whose
  scenarios were signed off, and the repo's ".factory/config.yml" has no `command_timeout_minutes` key, so its limit
  is 15 minutes. Commands are written between backticks.

  Rule: A test suite run inside `bash -c`, `sh -c` or `zsh -c` counts as a test run, as the same suite unwrapped does

    @ac-1
    Scenario Outline: The cell takes a background test run wrapped in <shell> -c, as it takes the run unwrapped
      Given the stand-in for "<suite>" runs for 3 minutes, prints "2 scenarios (2 passed)" as its last line and exits 0
      When Green's agent calls Bash with `run_in_background: true` and the command `<command>`
      Then the cell runs the test run "<suite>" itself
      And the agent's own shell does not run `<command>`
      And the agent hears that the cell runs `<command>` for it, in the words an unwrapped background test run gets

      Examples:
        | shell | suite       | command                                       |
        | bash  | npm run bdd | bash -c "npm run bdd > /tmp/bdd.log 2>&1"     |
        | sh    | npm test    | sh -c "npm test > /tmp/test.log 2>&1"         |
        | zsh   | npx vitest  | zsh -c "npx vitest run > /tmp/unit.log 2>&1"  |

    @ac-1
    Scenario Outline: The cell finds the suite in a quoted command however the shell is written
      Given the stand-in for "<suite>" runs for 3 minutes, prints "2 scenarios (2 passed)" as its last line and exits 0
      When Green's agent calls Bash with `run_in_background: true` and the command `<command>`
      Then the cell runs the test run "<suite>" itself
      And the agent's own shell does not run `<command>`

      Examples:
        | case                                  | suite       | command                                          |
        | single quotes                         | npm run bdd | bash -c 'npm run bdd > /tmp/bdd.log 2>&1'        |
        | the shell named by its path           | npm test    | /bin/sh -c "npm test"                            |
        | a login shell, as in bash -lc         | npm run bdd | bash -lc "npm run bdd"                           |
        | a change of folder first              | npm test    | bash -c "cd web && npm test"                     |
        | a time limit of the agent's own first | npm run bdd | bash -c "timeout 900 npm run bdd > /tmp/bdd.log" |
        | a suite run by its own runner         | pytest      | sh -c "pytest -q > /tmp/py.log 2>&1"             |

    @ac-1
    Scenario: A wrapped test run sent to the background with `&` is refused, as the same run unwrapped is
      When Green's agent calls Bash with the command `bash -c "npm run bdd > /tmp/bdd.log 2>&1" &`
      Then the cell refuses the call
      And "npm run bdd" does not run

  Rule: The cell refuses a wrapped test run sent to the background with `&` or `nohup`, with the message an unwrapped one gets

    @ac-2
    Scenario Outline: A wrapped test run sent to the background with <how> is refused, with the unwrapped run's message
      When Green's agent calls Bash with `run_in_background: <in background>` and the command `<command>`
      Then the cell refuses the call
      And "<suite>" does not run, in the agent's shell or by the cell
      And the agent hears the message a test run sent to the background with "&" or "nohup" gets, for `<command>`
      And that message tells the agent to call Bash again with `run_in_background: true` and no "&" or "nohup"

      Examples:
        | how                               | in background | suite       | command                                                  |
        | & after the shell                 | false         | npm run bdd | bash -c "npm run bdd > /tmp/bdd.log 2>&1" &              |
        | & after the shell                 | true          | npm run bdd | bash -c "npm run bdd > /tmp/bdd.log 2>&1" &              |
        | nohup before the shell            | false         | npm test    | nohup sh -c "npm test" > /tmp/test.log 2>&1 &            |
        | nohup before the shell            | true          | npm test    | nohup sh -c "npm test" > /tmp/test.log 2>&1 &            |
        | & inside the quoted command       | false         | npm run bdd | bash -c "npm run bdd > /tmp/bdd.log 2>&1 &"              |
        | & inside the quoted command       | true          | npm run bdd | bash -c "npm run bdd > /tmp/bdd.log 2>&1 &"              |
        | nohup inside the quoted command   | false         | npm test    | zsh -c "nohup npm test > /tmp/test.log 2>&1 &"           |
        | nohup inside the quoted command   | true          | npm test    | zsh -c "nohup npm test > /tmp/test.log 2>&1 &"           |

    @ac-2
    Scenario: The message a refused wrapped run gets is word for word the one the same run unwrapped gets
      Given Green's agent called Bash with the command `npm run bdd > /tmp/bdd.log 2>&1 &` and heard the cell's refusal
      When Green's agent calls Bash with the command `bash -c "npm run bdd > /tmp/bdd.log 2>&1" &`
      Then the cell refuses the call
      And the refusal it hears says the same as the first, with only the command changed

    @ac-2
    Scenario: A stage whose wrapped background test run was refused goes on with no run left behind
      When Red's agent calls Bash with the command `sh -c "npm run bdd > /tmp/bdd.log 2>&1" &`
      And the cell refuses the call
      Then no "npm run bdd" is running
      And Red is not waiting on the log of "npm run bdd"

  Rule: A wrapped test run made with `run_in_background: true` and no `&` runs within `command_timeout_minutes`, as an unwrapped one does

    @ac-3
    Scenario: A wrapped background test run that ends gives the stage its result, as an unwrapped one does
      Given the stand-in for "npm run bdd" runs for 3 minutes, prints these lines last and exits 1:
        | line                                 |
        | Refunds show negative ✖              |
        | AssertionError: expected -5, got 5   |
        | 2 scenarios (1 failed, 1 passed)     |
      When Green's agent calls Bash with `run_in_background: true` and the command `bash -c "npm run bdd"`
      And the cell runs Green
      Then Green has gone on by 8 minutes after it started
      And the result Green goes on with says `bash -c "npm run bdd"` exited 1
      And the result Green goes on with includes the line "AssertionError: expected -5, got 5"
      And the result Green goes on with ends with the line "2 scenarios (1 failed, 1 passed)"

    @ac-3
    Scenario: A wrapped background test run still going at the default limit of 15 minutes is stopped, with the gate's message
      Given the stand-in for "npm test" runs for 20 minutes, printing only "....." with no line end after it
      When Green's agent calls Bash with `run_in_background: true` and the command `sh -c "npm test > /tmp/test.log 2>&1"`
      And the cell runs Green
      Then the run is stopped at 15 minutes after it started
      And no "npm test" is running
      And Green gets the message a gate command gets when the cell stops it at its time limit of 15 minutes
      And Green has gone on by 20 minutes after it started

    @ac-3
    Scenario: A repo's own `command_timeout_minutes` is the limit for a wrapped background test run too
      Given the repo's ".factory/config.yml" sets `command_timeout_minutes` to 40
      And the stand-in for "npm run bdd" runs for 50 minutes
      When Red's agent calls Bash with `run_in_background: true` and the command `zsh -c "npm run bdd"`
      And the cell runs Red
      Then the run is still running at 39 minutes after it started
      And the run is stopped at 40 minutes after it started
      And Red gets the message that says the cell stopped the run at its time limit of 40 minutes

    @ac-3
    Scenario: A wrapped background test run that ends just within the limit is not stopped
      Given the stand-in for "npm test" runs for 14 minutes, prints "......" with no line end after it and exits 0
      When Green's agent calls Bash with `run_in_background: true` and the command `bash -c 'npm test'`
      And the cell runs Green
      Then the run is not stopped by the cell
      And the result Green goes on with says `bash -c 'npm test'` exited 0
      And Green gets no message that says the cell stopped the run at its time limit

  Rule: A shell command whose quoted string runs no test suite stays with the agent

    @ac-4 @regression
    Scenario Outline: A wrapped command that runs no test suite, started in the background, stays with the agent
      When Green's agent calls Bash with `run_in_background: true` and the command `<command>`
      Then the cell does not run `<command>` itself
      And the agent's own shell runs `<command>` in the background
      And the agent hears no message from the cell about `<command>`

      Examples:
        | case                                   | command                                                              |
        | a follow of a test log                 | bash -c "tail -f /tmp/bdd.log"                                       |
        | the agent's own wait loop on a log     | bash -c "until grep -q 'scenarios' /tmp/bdd.log; do sleep 10; done"  |
        | a wait loop written with while         | sh -c 'while ! grep -q passing /tmp/test.log; do sleep 5; done'      |
        | a dev server, not a test suite         | zsh -c "npm run dev"                                                 |

    @ac-4 @regression
    Scenario Outline: A wrapped command that runs no test suite, sent to the background with <how>, is not refused
      When Green's agent calls Bash with the command `<command>`
      Then the cell does not refuse the call
      And the agent's own shell runs `<command>`

      Examples:
        | how   | command                                                                     |
        | &     | bash -c "tail -f /tmp/bdd.log" &                                            |
        | &     | sh -c "until grep -q 'scenarios' /tmp/bdd.log; do sleep 10; done" &         |
        | nohup | nohup bash -c "tail -f /tmp/test.log" > /dev/null 2>&1 &                    |
