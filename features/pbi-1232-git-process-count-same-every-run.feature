@pbi-1232
Feature: Counting a scenario's git processes gives the same number every run
  #1136 checks that a scenario whose run resumes at Green, whose Green agent makes one commit, and which goes on to open
  its PR, starts at most 33 git processes between its setup and the cell engine. Today the check counts every git
  process that started between that scenario's first step and the end of its engine, whoever started it. So a git
  process that an earlier scenario left running, and that starts more git while "Green once" runs, lands in "Green
  once"'s count. The count then differs from run to run, and the 33 limit can fail a change that has nothing to do
  with git. When it fails, its message gives only a number, so nobody can see which processes were counted.
  With this item, a scenario's count holds only the git processes its own setup and the cell engine started, the
  count is the same every time the same run is counted, and a count over its limit lists each counted process with
  its arguments.
  To see this, the test runs practice scenarios with the suite's own hooks and #18's run setup, one after another in a
  single cucumber worker, as #1136's test does, and counts the git processes each starts with #1136's check.
  "Left running" means a process a practice scenario starts and doesn't wait for, which goes on starting git
  processes after that scenario has ended.

  Rule: A scenario's count holds only the git processes its own setup and the cell engine started

    @ac-1
    Scenario: Git processes that an earlier scenario left running aren't counted for "Green once"
      Given a practice scenario "Leaves git running" whose signed-off run the cell engine runs, and which then leaves a process running that starts a git process every half second for the next 3 minutes
      And a practice scenario "Green once" whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR
      When the two practice scenarios run one after the other in a single cucumber worker, counting the git processes each starts
      Then the process "Leaves git running" left running started git processes while "Green once"'s setup and the cell engine ran
      And the git processes counted for "Green once" include one that pushes the run's branch to its origin
      And none of the git processes counted for "Green once" is one that "Leaves git running" left running
      And "Green once" is reported as passed

    @ac-1
    Scenario: "Green once" gets the same count whether or not an earlier scenario left git running
      Given a practice run of "Warms up", whose signed-off run the cell engine runs, then "Green once", whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR
      And a practice run of "Leaves git running", whose signed-off run the cell engine runs and which then leaves a process running that starts a git process every half second for the next 3 minutes, then "Green once", whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR
      When each practice run runs in a single cucumber worker of its own, counting the git processes each scenario starts
      Then the process "Leaves git running" left running started git processes while "Green once"'s setup and the cell engine ran
      And "Green once" was counted the same number of git processes in both practice runs

  Rule: A count over its limit fails and lists each counted git process with its arguments

    @ac-2
    Scenario: A run one git process over its limit fails, and its message lists each counted process with its arguments
      Given a practice scenario "Over by one" whose steps start these git processes, one after another, and whose limit is 3 git processes:
        | arguments              |
        | status --short         |
        | rev-parse HEAD         |
        | log --oneline -1       |
        | config --get user.name |
      When the practice scenario runs in a single cucumber worker, counting the git processes it starts
      Then "Over by one" is reported as failed
      And "Over by one"'s failure message says it counted 4 git processes, more than its limit of 3
      And "Over by one"'s failure message lists these git processes, in the order they started:
        | arguments              |
        | status --short         |
        | rev-parse HEAD         |
        | log --oneline -1       |
        | config --get user.name |

    @ac-2
    Scenario: An argument with spaces in it is listed whole in the failure message
      Given a practice scenario "Over with a message" whose steps start these git processes, one after another, and whose limit is 1 git process:
        | arguments                           |
        | status --short                      |
        | commit --allow-empty -m "two words" |
      When the practice scenario runs in a single cucumber worker, counting the git processes it starts
      Then "Over with a message" is reported as failed
      And "Over with a message"'s failure message lists these git processes, in the order they started:
        | arguments                           |
        | status --short                      |
        | commit --allow-empty -m "two words" |

    @ac-2
    Scenario: The failure message doesn't list a git process that another scenario left running
      Given a practice scenario "Leaves git running" whose signed-off run the cell engine runs, and which then leaves a process running that starts a git process every half second for the next 3 minutes
      And a practice scenario "Over by one" whose steps start these git processes, one after another, and whose limit is 1 git process:
        | arguments      |
        | status --short |
        | rev-parse HEAD |
      When the two practice scenarios run one after the other in a single cucumber worker, counting the git processes each starts
      Then the process "Leaves git running" left running started git processes while "Over by one"'s steps ran
      And "Over by one" is reported as failed
      And "Over by one"'s failure message lists these git processes, in the order they started:
        | arguments      |
        | status --short |
        | rev-parse HEAD |

  Rule: The same run of "Green once" counted again gives the same count, never above 33

    @ac-3
    Scenario: The 3 counts stay equal when an earlier scenario leaves git running in one of the runs
      Given a practice scenario "Warms up" whose signed-off run the cell engine runs
      And a practice scenario "Green once" whose run resumes at Green, whose Green agent makes one commit, and which goes on to open its PR
      And in the second of 3 runs, "Warms up" then leaves a process running that starts a git process every half second for the next 3 minutes
      When the two practice scenarios run one after the other in a single cucumber worker 3 times, counting the git processes each starts
      Then the process "Warms up" left running in the second run started git processes while "Green once"'s setup and the cell engine ran
      And "Green once" is reported as passed in each of the 3 runs
      And "Green once"'s 3 counts are equal
      And none of "Green once"'s 3 counts is above 33
