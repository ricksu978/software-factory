@pbi-756
Feature: Every failed stage attempt records why it failed, including an attempt at the address stage
  When a stage attempt fails, the run's records should say why, so the Product Owner, an operator and the Retro can
  read what went wrong without opening a transcript. Today some failed attempts are recorded with no reason at all.
  An address attempt whose agent says it failed, a run whose process dies before it says anything, and an attempt
  stopped at its time limit can each leave a failed record with an empty reason.
  With this item, the engine gives every attempt it records as failed a failure reason, and that reason is never
  empty. The reason is the agent's last message when the agent said it failed, the exit code when the process
  died before it said anything, the time limit when the attempt timed out, and the error's text when the engine
  hit an unexpected error. When none of those exists, the reason is the explicit fallback
  "unknown: no message captured".
  Every scenario runs the cell engine against a fake control plane, a fake agent and a fake repo, so it needs no
  model and no network. Scenarios tagged @db read the run's records back from Postgres, which each test starts for
  itself.

  Background:
    Given a run for item 756 whose PR is open with review comments to address

  Rule: An address attempt whose agent says it failed records the agent's last message as its reason

    @ac-1
    Scenario: The agent's final message of failure becomes the address attempt's reason
      Given the run resumes at the address stage
      And the agent ends its address attempt by saying it failed, with the last message "Could not apply the reviewer's suggestion: the file it names no longer exists"
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is not empty
      And the failure reason of address attempt 1 contains "Could not apply the reviewer's suggestion: the file it names no longer exists"

    @ac-1
    Scenario: Only the agent's last message counts when it said several things before it failed
      Given the run resumes at the address stage
      And the agent's address attempt says, in order:
        | message                                          |
        | Reading the review comments                      |
        | Trying the reviewer's rename                     |
        | Giving up: the rename breaks three callers       |
      And the agent ends that attempt by saying it failed
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 contains "Giving up: the rename breaks three callers"

    @ac-1
    Scenario: A long last message still gives a reason that holds its start
      Given the run resumes at the address stage
      And the agent ends its address attempt by saying it failed, with a last message of 5000 characters that starts "Address failed because the base branch moved"
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 contains "Address failed because the base branch moved"

  Rule: An attempt whose process exits with an error before it says anything records the exit code as its reason

    @ac-2
    Scenario: An address attempt whose agent process exits with code 137 before any message names the code
      Given the run resumes at the address stage
      And the agent's process exits with code 137 before it sends any message
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is not empty
      And the failure reason of address attempt 1 contains "137"

    @ac-2
    Scenario: A Green attempt whose agent process exits with code 1 before any message names the code
      Given the run resumes at the green stage
      And the agent's process exits with code 1 before it sends any message
      When the cell runs
      Then the green attempt 1 is recorded as failed
      And the failure reason of green attempt 1 is not empty
      And the failure reason of green attempt 1 contains "exit code 1"

  Rule: An attempt that runs past its time limit records that it timed out, and the limit, as its reason

    @ac-3
    Scenario: An address attempt stopped at its 30-minute limit says it timed out and names the limit
      Given the run resumes at the address stage
      And the address stage's time limit is 30 minutes
      And the agent is still working on its address attempt when 30 minutes have passed
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 says it timed out
      And the failure reason of address attempt 1 contains "30 minutes"

    @ac-3
    Scenario: A timed-out attempt's reason names the time limit even when the agent had said something before
      Given the run resumes at the address stage
      And the address stage's time limit is 1 minute
      And the agent says "Reading the review comments" and is then still working when 1 minute has passed
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 says it timed out
      And the failure reason of address attempt 1 contains "1 minute"

  Rule: An attempt the engine ends on an unexpected error records the error's text as its reason

    @ac-4
    Scenario: An unexpected error while the address attempt runs gives the attempt that error's text as its reason
      Given the run resumes at the address stage
      And the engine hits the unexpected error "connection reset while reading the review threads" during the address attempt
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is not empty
      And the failure reason of address attempt 1 contains "connection reset while reading the review threads"

    @ac-4
    Scenario: An unexpected error during a Red attempt gives that attempt the error's text as its reason
      Given the run resumes at the red stage
      And the engine hits the unexpected error "feature file could not be parsed" during the red attempt
      When the cell runs
      Then the red attempt 1 is recorded as failed
      And the failure reason of red attempt 1 contains "feature file could not be parsed"

  Rule: An attempt that fails with nothing said and no error detail records an explicit fallback reason

    @ac-5
    Scenario: An address attempt that fails with no message and no error detail gets the fallback reason
      Given the run resumes at the address stage
      And the agent ends its address attempt by saying it failed, with no message at all
      And no exit code, time limit or error detail is known for that attempt
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is "unknown: no message captured"

    @ac-5
    Scenario: An attempt whose agent's last message is only blank space gets the fallback reason
      Given the run resumes at the address stage
      And the agent ends its address attempt by saying it failed, with the last message "   "
      And no exit code, time limit or error detail is known for that attempt
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is "unknown: no message captured"

    @ac-5
    Scenario: An unexpected error with empty text gets the fallback reason
      Given the run resumes at the address stage
      And the engine hits an unexpected error with no text during the address attempt
      When the cell runs
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is "unknown: no message captured"

  Rule: No failed attempt in a run's records has an empty or missing reason

    @ac-6 @db
    Scenario: A run whose attempts failed in each of the ways above holds a reason on every failed attempt
      Given the run's stages fail one attempt each, in this order:
        | stage   | how it fails                                                         |
        | red     | the engine hits the unexpected error "feature file could not be parsed" |
        | green   | the agent's process exits with code 1 before it sends any message    |
        | green   | the agent is still working when its 30-minute time limit passes      |
        | address | the agent says it failed with the last message "Could not rebase"    |
        | address | the agent says it failed with no message at all                      |
      When the cell runs each of those attempts
      And the run's records are read back
      Then the run holds 5 attempts recorded as failed
      And every attempt recorded as failed has a failure reason that is not empty

    @ac-6 @db
    Scenario: A failed attempt the engine records with no reason given is stored with the fallback reason
      Given the run resumes at the address stage
      And the engine records address attempt 1 as failed without giving it a reason
      When the run's records are read back
      Then the address attempt 1 is recorded as failed
      And the failure reason of address attempt 1 is "unknown: no message captured"
