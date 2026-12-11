@pbi-571
Feature: The first-keeps-working fault of #376 holds in CI, so its scenario runs there again
  #376's scenario "The takeover scenario fails when the first worker keeps working without the lock" runs #157's
  takeover scenario 3 times under a fault: the first worker keeps working after it loses its lock connection, because
  the news of the lost lock is kept from it. Every run should then fail. In CI the news still reaches the first worker
  now and then, so a run passes and the scenario fails. That's why the scenario is tagged @local and CI doesn't run it.
  This item makes the fault hold in CI, so each run under it fails, and the scenario runs in CI again.
  When a run under the fault passes all the same, the report says how the first worker heard of its lost lock, so the
  owner can see which way the news got past the fault. The first worker can hear of it in three ways: an error on its
  lock connection, the end of its lock connection, or Postgres no longer listing its lock session as holding the
  worker lock (#435). When a run fails as the fault means it to, its report says the first worker never heard.
  "Lets the news through" is a fault of the test's own: under it, the fault passes one of those three ways on to the
  first worker, so the test can make a run under the fault pass.
  "CI's conditions" are #581's: the BDD suite's worker count left at what CI uses, and the first worker hearing of its
  lost lock 1.2 seconds late.
  Scenarios tagged @db need Postgres, which each test starts for itself. None of these scenarios is tagged @local, so
  cells and CI both run them.

  Rule: Under the first-keeps-working fault, every run of the takeover scenario fails, in CI as well as locally

    @ac-1 @db
    Scenario: The takeover scenario fails on each of 3 runs when the first worker keeps working without the lock
      Given the first worker keeps working after it loses its lock connection
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed
      And the report of each run says the first worker never heard of its lost lock

    @ac-1 @db
    Scenario: The takeover scenario fails on each of 3 runs under the fault in CI's conditions
      Given the runs are made in CI's conditions
      And the first worker keeps working after it loses its lock connection
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed
      And the report of each run says the first worker never heard of its lost lock

  Rule: When a run under the fault passes, its report names how the first worker heard of its lost lock

    @ac-2 @db
    Scenario Outline: A run that passes because the news got through names the way it came
      Given the first worker keeps working after it loses its lock connection
      And the fault lets the news through to the first worker by <way>
      When the owner runs bdd:repeat 2 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script reports that 2 of 2 runs passed
      And the report of each run says the first worker heard of its lost lock by <way>

      Examples:
        | way                                                    |
        | an error on its lock connection                        |
        | the end of its lock connection                         |
        | Postgres no longer listing its lock session as holding |

    @ac-2 @db
    Scenario: Only the run that passed names how the first worker heard
      Given the first worker keeps working after it loses its lock connection
      And the fault lets the news through to the first worker by the end of its lock connection on run 2 only
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1 and 3 as failed
      And the report of run 2 says the first worker heard of its lost lock by the end of its lock connection
      And the reports of runs 1 and 3 say the first worker never heard of its lost lock

  Rule: With the fault fixed, CI runs #376's first-keeps-working scenario and starts its runs ahead with the other faults

    @ac-3
    Scenario: The first-keeps-working scenario is no longer kept out of CI
      When CI picks the BDD scenarios it runs
      Then #376's scenario "The takeover scenario fails when the first worker keeps working without the lock" is among them
      And that scenario is not tagged @local

    @ac-3
    Scenario: The faults whose runs #376's steps start ahead include first-keeps-working
      When the owner reads the faults #376's steps list in `FAULTS`
      Then `FAULTS` lists "never", "late" and "first-keeps-working"
