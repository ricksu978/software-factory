@pbi-725 @db
Feature: An item waits in the queue for the address stage until every check on its PR's head commit has finished
  Today the scheduler holds a Queued item back for CI only when its own stage ended its claim because CI on the commit
  it pushed was still running. An item sent to address another way is claimed straight away, even while CI on its PR's
  head commit still runs. Requested changes, an address attempt that ended without finishing, and a new commit pushed
  to the PR are all other ways in. The addresser then works from a PR whose CI hasn't spoken yet, and when CI fails a
  moment later the item is claimed for address a second time. That is what happened on #468.
  With this item, the scheduler doesn't dispatch an address attempt while anything on the PR's head commit is
  unfinished. That covers a check run that is queued or in progress, a commit status that is pending, and a required
  check that hasn't reported yet. Only the PR's head commit counts. Once every check run and commit status on the head
  has reached a final state, passed, failed or otherwise, the item is dispatched on the next scheduler cycle.
  The wait keeps the limit it has today. The repo's pending-CI limit, `ci_pending_minutes` in `.factory/config.yml`
  or 60 minutes when that is unset, still applies, counted from when the item began waiting on that head commit. Once
  the limit has passed with a check on the head commit still unfinished, or a required check that never reported, the
  next tick dispatches the address attempt, and its claim asks the owner about the pending CI as it does now. So
  holding an address attempt never leaves an item stuck with nobody told. A repo host that can't be read for the
  checks on the head commit doesn't hold the item either, as the CI wait does today.
  The board, GitHub, CI and the cells are fakes. Every scenario needs Postgres, which each test starts for itself.

  Background:
    Given the control plane is running with a fake board
    And the factory has current WIP 1 and a review capacity of 4

  Rule: A check run on the head commit that is queued or in progress holds the address attempt

    @ac-1
    Scenario Outline: Requested changes don't dispatch address while a check run on the head commit is <state>
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee1" is <state>
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"
      And item "A" is shown as waiting on CI

      Examples:
        | state       |
        | queued      |
        | in progress |

    @ac-1
    Scenario: One check run still in progress holds address even when the other check runs have passed
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check runs "lint" and "unit" have passed on "c0ffee1"
      And the check run "scenarios" on "c0ffee1" is in progress
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

    @ac-1
    Scenario: One check run already failed while another is still in progress holds address too
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "lint" has failed on "c0ffee1"
      And the check run "scenarios" on "c0ffee1" is in progress
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

    @ac-1
    Scenario: The slot an item waiting on CI doesn't use goes to the next item in line
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee1" is in progress
      And item "N" is new and Queued
      And items "A" and "N" are in that claim order
      When the scheduler ticks once
      Then item "N" is "InProgress"
      And exactly one cell has started, for item "N"
      And item "A" is "Queued"

  Rule: The hold keeps the repo's pending-CI limit, and a repo host that can't be read doesn't hold the item

    @ac-1
    Scenario Outline: Address is held just before the pending-CI limit and dispatched just after it, when <unfinished>
      Given the repo's ".factory/config.yml" <setting>
      And the PR's branch rules require the checks "ci" and "scenarios"
      And item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes, waiting on "c0ffee1" since "2026-12-06 09:00" UTC
      And the check run "ci" has passed on "c0ffee1"
      And <unfinished>
      When the clock reads "<just before>" UTC
      And the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"
      When the clock reads "<just after>" UTC
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And exactly one cell has started, for item "A"
      And that cell resumes item "A" at address
      And that claim moves item "A" to NeedsInput with the pending-CI question about "c0ffee1"

      Examples:
        | unfinished                                                           | setting                             | just before      | just after       |
        | the check run "scenarios" on "c0ffee1" is in progress                | has no `ci_pending_minutes` key     | 2026-12-06 09:59 | 2026-12-06 10:01 |
        | nothing named "scenarios" ever reports on "c0ffee1"                  | sets `ci_pending_minutes` to 90     | 2026-12-06 10:29 | 2026-12-06 10:31 |

    @ac-1
    Scenario: A repo host that can't be read for the checks on the head commit doesn't hold address
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee1" is in progress
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"
      When the repo host can't be read for the checks on "c0ffee1"
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And exactly one cell has started, for item "A"
      And that cell resumes item "A" at address

  Rule: A pending commit status on the head commit holds the address attempt, even when every check run has finished

    @ac-2
    Scenario: A pending commit status holds address when every check run has passed
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And every check run on "c0ffee1" has passed
      And the commit status "deploy/preview" on "c0ffee1" is pending
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

    @ac-2
    Scenario: A pending commit status holds address when a check run has failed and the rest have finished
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And every check run on "c0ffee1" has finished with the check run "ci" failed
      And the commit status "deploy/preview" on "c0ffee1" is pending
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

  Rule: A required check that hasn't reported on the head commit yet holds the address attempt

    @ac-3
    Scenario: A required check run not reported yet holds address while every reported check has passed
      Given the PR's branch rules require the checks "ci" and "scenarios"
      And item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" has passed on "c0ffee1"
      And nothing named "scenarios" has reported on "c0ffee1"
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

    @ac-3
    Scenario: A required commit status not reported yet holds address too
      Given the PR's branch rules require the checks "ci" and "deploy/preview"
      And item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" has passed on "c0ffee1"
      And nothing named "deploy/preview" has reported on "c0ffee1"
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

    @ac-3
    Scenario: A head commit on which no check has reported yet holds address
      Given the PR's branch rules require the check "ci"
      And item "A" has an open factory PR whose head is "c0ffee1", pushed 1 minute ago
      And item "A" is Queued to address requested changes
      And nothing has reported on "c0ffee1"
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

  Rule: An address attempt that ended without finishing isn't dispatched again while CI on the head commit runs

    @ac-4
    Scenario Outline: An address attempt that <ended> waits for CI on the head commit before it is dispatched again
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A"'s address attempt 1 <ended>, and the item is Queued at address with a retry left
      And the check run "ci" on "c0ffee1" is in progress
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"
      When CI on "c0ffee1" finishes with every check run passed
      And the scheduler ticks once
      Then exactly one cell has started, for item "A"
      And that cell resumes item "A" at address

      Examples:
        | ended                     |
        | failed                    |
        | was interrupted           |
        | lost its cell's lease     |

  Rule: Only CI on the PR's head commit counts

    @ac-5
    Scenario: CI that finished on an earlier commit doesn't free address while CI runs on a newer head
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And every check run on "c0ffee1" has passed
      And a new commit "c0ffee2" has been pushed to item "A"'s PR, making it the head
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee2" is in progress
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"
      When CI on "c0ffee2" finishes with every check run passed
      And the scheduler ticks once
      Then exactly one cell has started, for item "A"

    @ac-5
    Scenario: A failure on an earlier commit doesn't free address while CI runs on a newer head
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And every check run on "c0ffee1" has finished with the check run "ci" failed
      And a new commit "c0ffee2" has been pushed to item "A"'s PR, making it the head
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee2" is queued
      When the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"

  Rule: Once everything on the head commit reaches a final state, address is dispatched on the next scheduler cycle

    @ac-6
    Scenario Outline: Address is dispatched on the first tick after the last check on the head commit <ends>
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee1" is in progress
      And the commit status "deploy/preview" on "c0ffee1" is pending
      When the scheduler ticks once
      Then no cell has started for item "A"
      When the check run "ci" on "c0ffee1" <ends>
      And the commit status "deploy/preview" on "c0ffee1" becomes success
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And exactly one cell has started, for item "A"
      And that cell resumes item "A" at address

      Examples:
        | ends              |
        | passes            |
        | fails             |
        | is cancelled      |
        | times out         |

    @ac-6
    Scenario: A commit status that ends in error is final too, so address is dispatched
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And every check run on "c0ffee1" has passed
      And the commit status "deploy/preview" on "c0ffee1" is pending
      When the scheduler ticks once
      Then no cell has started for item "A"
      When the commit status "deploy/preview" on "c0ffee1" becomes error
      And the scheduler ticks once
      Then exactly one cell has started, for item "A"

    @ac-6
    Scenario: The check runs finishing doesn't free address while a commit status on the head is still pending
      Given item "A" has an open factory PR whose head is "c0ffee1"
      And item "A" is Queued to address requested changes
      And the check run "ci" on "c0ffee1" is in progress
      And the commit status "deploy/preview" on "c0ffee1" is pending
      When the check run "ci" on "c0ffee1" passes
      And the scheduler ticks once
      Then no cell has started for item "A"
      And item "A" is "Queued"
      When the commit status "deploy/preview" on "c0ffee1" becomes success
      And the scheduler ticks once
      Then exactly one cell has started, for item "A"

  Rule: Changes requested while CI runs lead to one address claim, made after CI on the head commit finishes

    @ac-7
    Scenario: Replaying #468, changes requested during CI give exactly one address claim, after CI finishes
      Given a replay of the #468 sequence, where item "A" has an open factory PR whose head is "c0ffee1"
      And the check run "ci" on "c0ffee1" is in progress
      And the PR review requests changes on item "A"'s PR, sending it to address
      When the scheduler ticks once
      And the scheduler ticks once
      Then item "A" has had no address claim
      When CI on "c0ffee1" finishes with the check run "ci" failed
      And the address stage on item "A" is processed to completion
      Then item "A" has had exactly one address claim
      And that address claim was made after CI on "c0ffee1" had finished
