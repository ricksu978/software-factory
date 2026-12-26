@pbi-661
Feature: The full BDD suite stays under 4 GiB in one cell, because nested suite runs run in separate, memory-bounded child processes
  Some scenarios start a nested suite or factory run of their own. #376's and #798's scenarios run `npm run bdd:repeat`,
  and #157's standby-takeover scenarios start two workers. Today #157's workers run inside the test process itself, and
  no nested run has a heap cap. So the memory those nested runs take adds up in the test process, and the full suite
  can outgrow a cell limited to 2 CPUs and 4 GiB of memory.
  With this item every nested suite or factory run runs in a child process of its own. That process starts with an
  explicit heap cap below 4 GiB, and it has exited by the time its scenario finishes. The test harness measures the test
  process's resident memory just before and just after each nested-run scenario. A scenario that grows it by more than
  the threshold the harness documents fails. `npm run bdd` records the peak resident memory of the test process and its
  child processes together, and the scenario or scenarios running at that peak. A run whose peak reaches the suite's
  memory budget fails. The budget is a constant in the harness, and it's below 4 GiB.
  "A practice run" is `npm run bdd`, run the way a cell runs it, which a scenario starts on a few named scenarios or on
  practice scenarios the harness keeps for these tests. The full suite takes too long to run inside one of its own
  scenarios, so a practice run stands in for it. "The run's memory record" is what `npm run bdd` records about the run's
  memory: the peak, which processes it counted, the budget and the scenarios running at the peak. "The scenarios that
  start a nested run" are the ones the harness lists as starting a nested suite or factory run.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. The ones
  tagged @local need Docker and a cell image built from this checkout's `cell/Dockerfile`, which the owner starts with
  a limit of 2 CPUs and 4 GiB of memory. CI and cells skip those, so the owner runs them and the PR records the run.
  The practice run of every scenario that starts a nested run is tagged @local too, since it took one of CI's test
  jobs over 10 minutes. CI runs a sample of them together in its place (#1285).

  Rule: The suite's nested runs, run together as a cell runs them, all report a result without an out-of-memory kill

    @ac-1 @local @serial @db
    Scenario: Every scenario that starts a nested run reports a result when they all run together in a cell's 2 workers
      Given the worker count setting is 2, as the cell image sets it
      When a practice run runs every scenario that starts a nested run, except this one
      Then every one of those scenarios reports a result
      And the run's memory record shows no process of the run was killed for running out of memory
      And the run's memory record shows a peak for the test process and its child processes together below 4 GiB

    @ac-1
    Scenario: A nested run killed the way the out-of-memory killer kills a process fails only its own scenario
      Given a practice scenario whose nested run is killed the way the out-of-memory killer kills a process
      And two practice scenarios that start no nested run
      When a practice run runs those three scenarios
      Then the scenario whose nested run was killed fails, saying its nested run was killed
      And the two other scenarios report passed
      And the test process was not killed

    @ac-1 @local @serial @db
    Scenario: The full suite runs to the end in a cell limited to 2 CPUs and 4 GiB without an out-of-memory kill
      Given a fresh cell started from the cell image built from this checkout's `cell/Dockerfile`, with a limit of 2 CPUs and 4 GiB of memory
      When the cell runs `npm run bdd -- --tags "not @local"` on this checkout
      Then the run ends with every scenario it selected reporting a result
      And `docker inspect` on the cell shows it was never stopped for running out of memory

  Rule: A nested suite or factory run runs in a separate child process, which has exited by the time its scenario finishes

    @ac-2 @db
    Scenario: #157's standby takeover runs its workers in a child process that has exited when the scenario finishes
      When a practice run runs the scenario "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the scenario reports passed
      And the harness recorded that the scenario's workers ran in a process other than the test process
      And that process had exited when the scenario finished

    @ac-2 @db
    Scenario: A nested bdd:repeat run runs in a child process that has exited when the scenario finishes
      When a practice run runs the scenario "The takeover scenario passes on each of 3 runs back to back"
      Then the scenario reports passed
      And the harness recorded that the scenario's nested run ran in a process other than the test process
      And that process had exited when the scenario finished

    @ac-2
    Scenario: A nested run that fails has still exited when its scenario finishes
      Given a practice scenario whose nested run fails
      When a practice run runs that scenario
      Then the scenario reports failed
      And the harness recorded that its nested run ran in a process other than the test process
      And that process had exited when the scenario finished

    @ac-2
    Scenario: A nested run still running when its scenario finishes is stopped, and the scenario fails naming it
      Given a practice scenario whose nested run never exits on its own
      When a practice run runs that scenario
      Then the scenario reports failed
      And its message says its nested run was still running when the scenario finished, and names that process
      And that process is no longer running when the practice run ends

  Rule: A nested run's child process starts with an explicit heap cap below the cell's 4 GiB

    @ac-3 @db
    Scenario: The child process of #157's standby takeover starts with a heap cap below 4 GiB
      When a practice run runs the scenario "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the harness recorded that the scenario's nested run started with a heap cap of its own
      And that heap cap is below 4 GiB

    @ac-3
    Scenario: A nested run gets its heap cap even when the test process was started with a larger one
      Given the test process's environment asks Node for a heap cap of 8 GiB
      And a practice scenario that starts a nested run
      When a practice run runs that scenario
      Then the harness recorded that the nested run started with a heap cap below 4 GiB
      And the nested run didn't start with the test process's 8 GiB heap cap

    @ac-3
    Scenario: A nested run that needs more heap than its cap fails its own scenario, and the test process keeps running
      Given a practice scenario whose nested run keeps taking heap memory until it hits its heap cap
      And a practice scenario that starts no nested run
      When a practice run runs those two scenarios
      Then the scenario whose nested run hit its heap cap fails, saying its nested run ran out of heap
      And the other scenario reports passed
      And the run's memory record shows the test process stayed below 4 GiB

  Rule: A nested-run scenario grows the test process's resident memory by no more than the harness's documented threshold

    @ac-4
    Scenario: The harness sets the threshold for a nested-run scenario's growth, and documents it
      When the test harness is read
      Then it sets a threshold, in MiB, for how much a nested-run scenario may grow the test process's resident memory
      And its documentation states that threshold's value and what it measures

    @ac-4 @db
    Scenario: #157's standby takeover grows the test process's resident memory by no more than the threshold
      When a practice run runs the scenario "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the scenario reports passed
      And the harness recorded the test process's resident memory just before the scenario and just after it
      And the increase between the two is at most the harness's threshold

    @ac-4
    Scenario: A nested-run scenario that grows the test process by more than the threshold fails, naming the threshold and the increase
      Given a practice scenario that starts a nested run and keeps 512 MiB more in the test process after it ends
      And the harness's threshold is below 512 MiB
      When a practice run runs that scenario
      Then the scenario reports failed
      And its message names the harness's threshold
      And its message names the test process's resident memory increase it measured
      And its message names the scenario

  Rule: A run whose peak reaches the suite's memory budget fails, naming the budget, the peak and the scenario at the peak

    @ac-5
    Scenario: With the budget set below what the run uses, the run fails, naming the budget, the peak and the scenario at the peak
      Given the suite's memory budget is set to 64 MiB
      And a practice scenario that holds 256 MiB while it runs
      And two practice scenarios that hold almost nothing
      When a practice run runs those three scenarios
      Then the run exits non-zero
      And its message names the budget of 64 MiB
      And its message names the peak resident memory it measured, above 64 MiB
      And its message names the scenario that holds 256 MiB as the one running at the peak

    @ac-5
    Scenario: The run fails on its budget even when every scenario passes
      Given the suite's memory budget is set to 64 MiB
      And a practice scenario that holds 256 MiB while it runs
      When a practice run runs that scenario
      Then the scenario reports passed
      And the run exits non-zero
      And its message says the run's peak went over its memory budget of 64 MiB

    @ac-5
    Scenario: When two scenarios run at the peak, the message names both
      Given the suite's memory budget is set to 64 MiB
      And the worker count setting is 2
      And two practice scenarios that each hold 256 MiB while they wait for each other to start
      When a practice run runs those two scenarios
      Then the run exits non-zero
      And its message names both scenarios as running at the peak

    @ac-5
    Scenario: A run that stays under its budget passes, and records its peak and the budget
      Given the suite's memory budget is set to 2 GiB
      And two practice scenarios that hold almost nothing
      When a practice run runs those two scenarios
      Then the run exits 0
      And the run's memory record names the budget of 2 GiB and a peak below it
      And its output says nothing about going over the memory budget

  Rule: The run's recorded peak counts the test process and its child processes together, and stays below a budget below 4 GiB

    @ac-6
    Scenario: The suite's memory budget is below 4 GiB
      When the test harness is read
      Then it sets the suite's memory budget as one constant
      And that budget is below 4 GiB

    @ac-6
    Scenario: The recorded peak counts a nested run's child process with the test process
      Given a practice scenario whose nested run holds 256 MiB in its child process while the scenario runs
      When a practice run runs that scenario
      Then the run's memory record says it counted the test process and its child processes together
      And the run's memory record shows a peak at least 256 MiB above the test process's own resident memory at the start

    @ac-6 @local @serial @db
    Scenario: The full suite's recorded peak in a 4 GiB cell is below the budget
      Given a fresh cell started from the cell image built from this checkout's `cell/Dockerfile`, with a limit of 2 CPUs and 4 GiB of memory
      When the cell runs `npm run bdd -- --tags "not @local"` on this checkout
      Then the command exits 0
      And the run's memory record shows a peak for the test process and its child processes together below the suite's memory budget
      And the suite's memory budget is below 4 GiB
