@pbi-701
Feature: Open-pr checks for pending CI before every attempt, retries included, and its agent session never waits on running CI
  Today open-pr starts its agent session to write the PR summary, and only then pushes the head and reads CI on it.
  When CI on the branch's commit is still queued or running, the session starts anyway, and an agent asked about
  CI waits on it. In #550's run, open-pr's attempt 4 was a retry that started a session while CI was running.
  With this item, before each open-pr attempt starts its agent session, the cell reads CI on the commit the attempt
  works on. That covers a first attempt, a retry, and a claim that resumes the item after an earlier claim's lease
  expired. When CI there is queued or in progress, no session starts. The cell releases its claim with the reason
  "CI pending", and the item goes back to Queued at open-pr. When CI there has finished, the session starts as it
  does today.
  A session that is already running and asks for CI status gets the answer at once. When CI is pending, the answer
  says so, and the session neither waits nor asks again. When that session ends, the cell releases its claim with
  the reason "CI pending", and the item isn't marked as failed.
  Every scenario takes place before the repo's `ci_pending_minutes` cap has passed. This item doesn't change what
  happens once the cap has passed (#853). The scenarios run the cell engine against a fake control plane, a fake
  agent, a fake repo host and a fake clock, so cells and CI both run them.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the run is at open-pr with the item's branch at commit "c0ffee1"
    And the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

  Rule: Before a first open-pr attempt, CI that is still queued or running ends the claim, and no agent session starts

    @ac-1
    Scenario Outline: A first open-pr attempt on a commit whose CI is <ci state> starts no agent session
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "ci" is <ci state> on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And the cell released its claim with the reason "CI pending"
      And the item moves to Queued
      And the item's run resumes from "open-pr"

      Examples:
        | ci state    |
        | queued      |
        | in progress |

    @ac-1
    Scenario: A first open-pr attempt that finds CI pending opens no PR and isn't charged
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "ci" is in progress on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And no PR was opened for the item
      And the open-pr attempt doesn't count against the stage's retries
      And the item doesn't move to Failed

    @ac-1
    Scenario: One check still running holds the first attempt back even when another check has passed
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "lint" has passed on "c0ffee1"
      And the check "ci" is in progress on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And the cell released its claim with the reason "CI pending"

  Rule: A retry attempt at open-pr checks for pending CI before its agent session, just as a first attempt does

    @ac-2
    Scenario Outline: Open-pr's attempt <attempt>, a retry carried from an earlier claim, starts no agent session while CI runs
      Given open-pr's attempts 1 to <earlier> failed in earlier claims of the run
      And this claim's open-pr attempt is open-pr's attempt <attempt>
      And the check "ci" is in progress on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And the cell released its claim with the reason "CI pending"
      And the item moves to Queued
      And the item doesn't move to Failed

      Examples:
        | earlier | attempt |
        | 1       | 2       |
        | 3       | 4       |

    @ac-2
    Scenario: A retry within the same claim starts no second agent session once CI on the commit is running again
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "ci" has passed on "c0ffee1" when the claim begins
      And open-pr's attempt 1 replies with a summary that doesn't start with "## Problem"
      And the check "ci" is re-run and in progress on "c0ffee1" when attempt 1 ends
      When the cell runs
      Then exactly one open-pr agent session started
      And the cell released its claim with the reason "CI pending"
      And the item doesn't move to Failed

  Rule: A claim that takes the item back after an earlier claim's lease expired checks for pending CI before any agent session

    @ac-3
    Scenario: A re-claim after a lease expired during open-pr starts no agent session while CI runs
      Given an earlier claim of the item started open-pr's attempt 1 and its lease expired
      And the item has been claimed again at open-pr
      And the check "ci" is in progress on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And the cell released its claim with the reason "CI pending"
      And the item moves to Queued

    @ac-3
    Scenario: A claim that resumes open-pr after a lease expired with CI still queued starts no agent session
      Given an earlier claim of the item started open-pr's attempt 2 and its lease expired
      And the item has been claimed again and resumes at open-pr
      And the check "ci" is queued on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And the cell released its claim with the reason "CI pending"
      And the item doesn't move to Failed

  Rule: A running open-pr session that asks for CI status gets the answer at once, and pending CI isn't waited on

    Background:
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "ci" has passed on "c0ffee1" when the claim begins

    @ac-4
    Scenario: The CI status tool answers pending at once while CI is in progress
      Given the check "ci" is re-run and in progress on "c0ffee1" once the open-pr session has started
      When the open-pr session asks the CI status tool for CI on "c0ffee1"
      Then the tool answers that CI on "c0ffee1" is pending
      And the fake clock didn't move while the tool answered
      And the tool read CI on "c0ffee1" exactly once

    @ac-4
    Scenario: The CI status tool answers pending at once while CI is queued
      Given the check "ci" is re-run and queued on "c0ffee1" once the open-pr session has started
      When the open-pr session asks the CI status tool for CI on "c0ffee1"
      Then the tool answers that CI on "c0ffee1" is pending
      And the fake clock didn't move while the tool answered
      And the tool read CI on "c0ffee1" exactly once

    @ac-4
    Scenario: Asking the CI status tool again while CI is pending still answers at once each time
      Given the check "ci" is re-run and in progress on "c0ffee1" once the open-pr session has started
      When the open-pr session asks the CI status tool for CI on "c0ffee1" 3 times
      Then each answer says CI on "c0ffee1" is pending
      And the fake clock didn't move while the tool answered
      And the tool read CI on "c0ffee1" exactly 3 times

  Rule: A session told CI is pending ends with the claim released for CI pending, and the item isn't failed

    Background:
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "ci" has passed on "c0ffee1" when the claim begins
      And the check "ci" is re-run and in progress on "c0ffee1" once the open-pr session has started

    @ac-5
    Scenario: The session ends after the CI status tool said pending, and the claim is released for CI pending
      Given the open-pr session asks the CI status tool for CI on "c0ffee1" and is told it is pending
      When the open-pr session ends
      Then the cell released its claim with the reason "CI pending"
      And the item moves to Queued
      And the item's run resumes from "open-pr"
      And the item doesn't move to Failed
      And the open-pr attempt doesn't end as failed

    @ac-5
    Scenario: A session told CI is pending isn't failed even when its reply has no summary
      Given the open-pr session asks the CI status tool for CI on "c0ffee1" and is told it is pending
      And the open-pr session replies with text that doesn't start with "## Problem"
      When the open-pr session ends
      Then the cell released its claim with the reason "CI pending"
      And the open-pr attempt doesn't end as failed
      And the item doesn't move to Failed
      And no PR was opened for the item

  Rule: When CI on the commit has finished, open-pr's agent session starts as it does today

    @ac-6 @regression
    Scenario: A first attempt on a commit whose CI passed starts the agent session and opens the PR
      Given this claim's open-pr attempt is open-pr's attempt 1
      And the check "ci" has passed on "c0ffee1"
      When the cell runs
      Then an open-pr agent session started
      And a PR was opened for the item

    @ac-6 @regression
    Scenario: A retry attempt on a commit whose CI passed starts the agent session
      Given open-pr's attempts 1 to 3 failed in earlier claims of the run
      And this claim's open-pr attempt is open-pr's attempt 4
      And the check "ci" has passed on "c0ffee1"
      When the cell runs
      Then an open-pr agent session started

    @ac-6 @regression
    Scenario: A first attempt on a commit whose CI failed starts the agent session, and the failure goes back to Green as before
      Given this claim's open-pr attempt is open-pr's attempt 1
      And CI on "c0ffee1" has finished with the check "ci" failed
      And CI on "c0ffee1" hasn't failed in an earlier claim of the run
      When the cell runs
      Then an open-pr agent session started
      And the item's run resumes from "green"

  Rule: The suite replays #550's attempt 4, a retry while CI was running, and no agent session starts

    @ac-7
    Scenario: #550's attempt 4 at open-pr, a retry while CI runs, starts no agent session
      Given open-pr's attempts 1 to 3 failed in earlier claims of the run, as in #550's run
      And this claim's open-pr attempt is open-pr's attempt 4
      And the check "ci" is in progress on "c0ffee1"
      When the cell runs
      Then no open-pr agent session started
      And the cell released its claim with the reason "CI pending"
      And the item doesn't move to Failed
