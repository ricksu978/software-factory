@pbi-515
Feature: The factory claims an item with an open PR only once CI on its head has finished, so no cell sits idle waiting on CI
  Today, when Open PR, PR review or address pushes a commit, the cell waits inside its claim for CI on that
  commit to finish. CI can take many minutes, and up to the 60-minute cap of PBI 234. All that time the cell
  holds a WIP slot and does nothing, while other Queued items wait for a slot.
  With this item, a stage that pushes a commit and finds CI on it still running ends its claim. The attempt
  isn't charged, the item goes back to Queued at that stage, and the freed WIP slot starts the next item.
  While CI on the head of a Queued item's open PR is still running, the factory doesn't claim that item, and
  claims the next item in line instead. Once that CI run finishes, the item can be claimed again in its own
  place in the claim order. The new claim goes on from where the stage stopped: it reads the CI result and
  acts on it as the stage does today. A pass moves on, and a failure goes back to Green. The stage's agent
  doesn't run its work again.
  The 60-minute pending-CI cap still holds. CI still running 60 minutes after the stage began waiting on the
  commit makes the item claimable, and that claim asks the pending-CI question of PBI 234. A later push that
  cancels the CI run still sends the item back through `ci_superseded`, as PBI 423 has it. Floor shows an item
  the factory skips for running CI as waiting on CI.
  An attempt "charged" is one that counts against its stage's retries. Scenarios tagged @db need Postgres,
  which each test starts for itself, so cells and CI both run them. In those, the board, GitHub and the cells
  are fakes, and the factory has one free WIP slot unless a scenario says otherwise. The rest run the cell
  engine against a fake control plane, a fake agent, a fake repo host and a fake clock, so cells run them all.

  Rule: A stage that pushes a commit while CI on it is still running ends its claim without charging the attempt, and the item goes back to Queued at that stage

    Background:
      Given a run for item 482 whose scenarios were signed off
      And CI passes on every commit unless a scenario says otherwise

    @ac-1
    Scenario: open-pr whose head still has CI running ends its claim, and the item goes back to Queued at open-pr
      Given open-pr pushes the PR's first head "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when open-pr reads CI on it
      When the cell runs
      Then the cell ran these stages, in order:
        | stage       |
        | red         |
        | green       |
        | self-review |
        | open-pr     |
      And the cell ended its claim while CI on "c0ffee1" was still running
      And the item moves to Queued
      And the item's run resumes from "open-pr"
      And no reviewers were asked to look at the PR

    @ac-1
    Scenario: The open-pr attempt that ended on running CI isn't charged
      Given open-pr pushes the PR's first head "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when open-pr reads CI on it
      When the cell runs
      Then the open-pr attempt doesn't count against the stage's retries
      And the open-pr attempt doesn't end as failed
      And no attempt in the run says CI failed on "c0ffee1"
      And the item doesn't move to Failed

    @ac-1
    Scenario: Ending the claim on running CI asks the owner nothing
      Given open-pr pushes the PR's first head "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when open-pr reads CI on it
      When the cell runs
      Then the owner is asked no question
      And the item doesn't move to NeedsInput
      And the item moves to Queued

    @ac-1
    Scenario: pr-review whose PR addresser's fix still has CI running ends its claim, and the item goes back to Queued at pr-review
      Given the PR reviewer finds "Rename this variable." on its first review
      And the PR addresser's fix is the commit "f1x0001"
      And the check "ci" is still running on "f1x0001" when pr-review reads CI on it
      When the cell runs
      Then the cell ended its claim while CI on "f1x0001" was still running
      And the item moves to Queued
      And the item's run resumes from "pr-review"
      And the PR reviewer never reviewed the PR addresser's fix
      And the pr-review attempt doesn't count against the stage's retries

    @ac-1
    Scenario: address whose pushed commit still has CI running ends its claim, and the item goes back to Queued at address
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And the PR addresser answers the person's thread with a reply and no new commit
      And address pushes the commit "m3rge01"
      And the check "ci" is still running on "m3rge01" when address reads CI on it
      When the cell runs
      Then the cell ran these stages, in order:
        | stage   |
        | address |
      And the cell ended its claim while CI on "m3rge01" was still running
      And the item moves to Queued
      And the item's run resumes from "address"
      And Green ran 0 times
      And the address attempt doesn't count against the stage's retries

    @ac-1
    Scenario: A check still running beside one that passed still ends the claim
      Given open-pr pushes the PR's first head "c0ffee1"
      And these checks report on "c0ffee1" when open-pr reads CI on it:
        | check | status  | url                                               |
        | lint  | passed  | https://github.com/acme/widgets/actions/runs/7200 |
        | ci    | running | https://github.com/acme/widgets/actions/runs/7201 |
      When the cell runs
      Then the cell ended its claim while CI on "c0ffee1" was still running
      And the item moves to Queued
      And the item's run resumes from "open-pr"

    @ac-1 @db
    Scenario: The WIP slot freed by a claim that ended on running CI starts the next item
      Given the control plane is running with a fake board
      And the factory has 1 WIP slot
      And item "A" is InProgress at open-pr in a cell, holding the only WIP slot
      And item "B" is Queued and next in line
      When item "A"'s cell ends its claim because CI on its PR's head "c0ffee1" is still running
      And the scheduler ticks once
      Then item "A" is "Queued" at open-pr
      And item "B" is "InProgress"
      And a cell has started for item "B"

  Rule: The factory doesn't claim a Queued item with an open PR while CI on the PR's head is running, and claims the next item in line instead

    Background:
      Given the control plane is running with a fake board
      And an operator "octo" is signed in

    @ac-2 @db
    Scenario: An item whose PR head still has CI running is passed over for the next item in line
      Given item "A" has an open PR whose head is "c0ffee1", and is Queued at open-pr
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued and comes after item "A" in the claim order
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"
      And no cell has started for item "A"

    @ac-2 @db
    Scenario: An item with running CI is passed over even when it is first in the claim order with the highest priority
      Given item "A" has an open PR whose head is "c0ffee1", is Queued at address, and has priority 1
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued, has priority 5, and is last on the board
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"

    @ac-2 @db
    Scenario: With only items waiting on running CI in line, nothing is claimed
      Given item "A" has an open PR whose head is "c0ffee1", and is Queued at pr-review
      And the check "ci" is still running on "c0ffee1"
      And no other item is Queued
      When the scheduler ticks once
      Then item "A" is "Queued"
      And no cell has started

    @ac-2 @db
    Scenario: The next item in line is the next one by today's claim order
      Given item "A" has an open PR whose head is "c0ffee1", is Queued at address, and has priority 1
      And the check "ci" is still running on "c0ffee1"
      And item "B" has an open PR, is Queued to address requested changes, and has priority 3
      And item "C" is Queued, has priority 1, and is first on the board
      And the factory has 1 WIP slot
      When the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"
      And item "C" is "Queued"

  Rule: Once the CI run finishes, the item is claimed again in its place in the claim order, and its claim goes on from where the stage stopped without the stage's agent running again

    @ac-3 @db
    Scenario: An item whose CI has finished takes its own place in the claim order again
      Given the control plane is running with a fake board
      And the factory has 1 WIP slot
      And item "A" has an open PR whose head is "c0ffee1", is Queued at open-pr, and has priority 2
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued and has priority 3
      And item "C" is Queued and has priority 4
      When the scheduler ticks once
      Then item "B" is "InProgress"
      And item "A" is "Queued"
      When item "B" finishes and frees its WIP slot
      And CI on "c0ffee1" finishes with the check "ci" passed
      And the scheduler ticks once
      Then item "A" is "InProgress"
      And item "C" is "Queued"

    @ac-3
    Scenario: open-pr's next claim, after CI passed on its head, goes on to PR review without open-pr's work running again
      Given a run for item 482 whose scenarios were signed off
      And open-pr pushed the PR's first head "c0ffee1" and ended its claim while CI on it was still running
      And CI has since passed on "c0ffee1"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then in the next claim the open-pr agent ran 0 times
      And in the next claim open-pr pushed no commit and opened no new PR
      And in the next claim the factory read CI on "c0ffee1"
      And the cell ran these stages, in order:
        | stage     |
        | open-pr   |
        | pr-review |
      And the item moves to InReview

    @ac-3
    Scenario: open-pr's next claim, after CI failed on its head, goes back to Green with the failure, as it does today
      Given a run for item 482 whose scenarios were signed off
      And open-pr pushed the PR's first head "c0ffee1" and ended its claim while CI on it was still running
      And CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And the check "ci" fails again when it is re-run on "c0ffee1"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then in the next claim the open-pr agent ran 0 times before Green
      And the cell ran these stages, in order:
        | stage       |
        | open-pr     |
        | green       |
        | self-review |
        | open-pr     |
        | pr-review   |
      And Green's brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And Green's brief names the test "totals include VAT"
      And the item moves to InReview

    @ac-3
    Scenario: pr-review's next claim, after CI passed on the PR addresser's fix, reviews the fix without the PR addresser running again
      Given a run for item 482 whose scenarios were signed off
      And the PR reviewer found "Rename this variable." on its first review
      And the PR addresser's fix "f1x0001" was pushed and pr-review ended its claim while CI on it was still running
      And CI has since passed on "f1x0001"
      And the PR reviewer finds nothing on its next review
      When the next claim's cell runs from pr-review
      Then in the next claim the PR addresser ran 0 times
      And in the next claim the factory read CI on "f1x0001" before the PR reviewer ran
      And in the next claim the PR reviewer reviewed "f1x0001"
      And the item moves to InReview

    @ac-3
    Scenario: pr-review's next claim, after CI failed on the PR addresser's fix, goes back to Green without the PR addresser running again
      Given a run for item 482 whose scenarios were signed off
      And the PR reviewer found "Rename this variable." on its first review
      And the PR addresser's fix "f1x0001" was pushed and pr-review ended its claim while CI on it was still running
      And CI has since reported the check "ci" failed on "f1x0001" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "parses the config"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its next review
      When the next claim's cell runs from pr-review
      Then in the next claim the PR reviewer ran 0 times before Green
      And in the next claim the PR addresser ran 0 times before Green
      And the next claim's first stages, in order, were:
        | stage     |
        | pr-review |
        | green     |
      And Green's brief says CI failed on "f1x0001"

    @ac-3
    Scenario: address's next claim, after CI passed on its commit, goes on without the PR addresser running again
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And address pushed the commit "m3rge01" and ended its claim while CI on it was still running
      And CI has since passed on "m3rge01"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from address
      Then in the next claim the PR addresser ran 0 times
      And in the next claim address pushed no commit
      And in the next claim the factory read CI on "m3rge01"
      And the item moves to InReview

    @ac-3
    Scenario: address's next claim, after CI failed on its commit, goes back to Green without the PR addresser running again
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And address pushed the commit "m3rge01" and ended its claim while CI on it was still running
      And CI has since reported the check "ci" failed on "m3rge01" at "https://github.com/acme/widgets/actions/runs/7101", failing the test "parses the config"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from address
      Then in the next claim the PR addresser ran 0 times
      And the next claim's first stages, in order, were:
        | stage   |
        | address |
        | green   |
      And Green's brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7101"
      And Green's brief names the test "parses the config"

  Rule: CI still running 60 minutes after the stage began waiting on the commit makes the item claimable, and its claim asks the pending-CI question

    @ac-4 @db
    Scenario: An item whose CI is still running is passed over at 59 minutes and claimed at 60
      Given the control plane is running with a fake board
      And the factory has 2 WIP slots
      And item "A"'s open-pr stage began waiting on CI for its PR's head "c0ffee1" at "2026-12-06 09:00" UTC and ended its claim
      And the check "ci" is still running on "c0ffee1"
      And item "A" is Queued at open-pr
      And no other item is Queued
      When the clock reads "2026-12-06 09:59" UTC
      And the scheduler ticks once
      Then item "A" is "Queued"
      And no cell has started for item "A"
      When the clock reads "2026-12-06 10:00" UTC
      And the scheduler ticks once
      Then item "A" is "InProgress"

    @ac-4 @db
    Scenario: At 59 minutes the next item in line takes the slot instead
      Given the control plane is running with a fake board
      And item "A"'s open-pr stage began waiting on CI for its PR's head "c0ffee1" at "2026-12-06 09:00" UTC and ended its claim
      And the check "ci" is still running on "c0ffee1"
      And item "A" is Queued at open-pr
      And item "B" is Queued and comes after item "A" in the claim order
      And the clock reads "2026-12-06 09:59" UTC
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"

    @ac-4
    Scenario: The claim made after 60 minutes of running CI asks the pending-CI question, naming the checks still running
      Given a run for item 482 whose scenarios were signed off
      And open-pr began waiting on CI for the PR's first head "c0ffee1" and ended its claim while CI on it was still running
      And these checks report on "c0ffee1" 60 minutes after open-pr began waiting on it:
        | check | status  |
        | lint  | passed  |
        | ci    | running |
        | e2e   | running |
      When the next claim's cell runs from open-pr
      Then the item moves to NeedsInput, with a question that names the checks "ci" and "e2e"
      And the question doesn't name the check "lint"
      And in the next claim the cell waited on CI for "c0ffee1" no more than 1 minute
      And in the next claim the open-pr agent ran 0 times
      And Green ran 0 times after the next claim began
      And the item never moved to InReview

    @ac-4
    Scenario: The 60 minutes run from when the stage began waiting, not from the next claim
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And address began waiting on CI for the commit "m3rge01" and ended its claim while CI on it was still running
      And the check "ci" is still running on "m3rge01" 60 minutes after address began waiting on it
      When the next claim's cell runs from address
      Then the item moves to NeedsInput, with a question that names the check "ci"
      And in the next claim the cell waited on CI for "m3rge01" no more than 1 minute
      And in the next claim the PR addresser ran 0 times

  Rule: A later push that cancels the CI run still sends the item back through ci_superseded

    Background:
      Given a run for item 482 whose scenarios were signed off
      And CI passes on every commit unless a scenario says otherwise

    @ac-5
    Scenario: A push that cancels the run the item was skipped for sends it back through ci_superseded, from the newest commit
      Given open-pr pushes the PR's first head "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when open-pr reads CI on it
      And the PR reviewer finds nothing on its first review
      When the cell runs
      And a person pushes the commit "c0ffee2" to the item's branch
      And CI reports the check "ci" was cancelled on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      And the next claim's cell runs from open-pr
      Then the cell ended its first claim while CI on "c0ffee1" was still running
      And the item's event log holds a "ci_superseded" transition for "c0ffee1"
      And no attempt in the run says CI failed on "c0ffee1"
      And Green ran 1 time
      And the item's latest claim started on the commit "c0ffee2"

    @ac-5
    Scenario: A cancelled run after address ended its claim on running CI sends the item back through ci_superseded at address
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And the PR addresser answers the person's thread with a reply and no new commit
      And address pushes the commit "m3rge01"
      And the check "ci" is still running on "m3rge01" when address reads CI on it
      When the cell runs
      And a person pushes the commit "m3rge02" to the item's branch
      And CI reports the check "ci" was cancelled on "m3rge01" at "https://github.com/acme/widgets/actions/runs/7101"
      And the next claim's cell runs from address
      Then the cell ended its first claim while CI on "m3rge01" was still running
      And the item's event log holds a "ci_superseded" transition for "m3rge01"
      And the item's run resumes from "address"
      And Green ran 0 times
      And no address attempt counts against the stage's retries

    @ac-5 @regression
    Scenario: A run already cancelled when the stage first reads CI still sends the item back through ci_superseded
      Given open-pr pushes the PR's first head "c0ffee1"
      And before open-pr reads CI on "c0ffee1", a person pushes the commit "c0ffee2" to the item's branch
      And CI reports the check "ci" was cancelled on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      When the cell runs
      Then the item moves to Queued
      And the item's event log holds a "ci_superseded" transition for "c0ffee1"
      And the item's run resumes from "open-pr"
      And the open-pr attempt doesn't count against the stage's retries

  Rule: Floor shows an item the factory skips for running CI as waiting on CI

    Background:
      Given the factory runs locally for "octo"
      And "octo" is signed in to the dashboard

    @ac-6 @db
    Scenario: Floor shows a Queued item whose PR head still has CI running as waiting on CI
      Given item 482 has an open PR whose head is "c0ffee1", and is Queued at open-pr
      And the check "ci" is still running on "c0ffee1"
      When "octo" opens the Floor
      Then item 482's row in "Production Line" says it is waiting on CI
      And item 482's row in "Production Line" doesn't read "Queued"

    @ac-6 @db
    Scenario: Floor shows an item waiting on CI at address or pr-review as waiting on CI too
      Given item 482 has an open PR whose head is "m3rge01", and is Queued at address
      And item 483 has an open PR whose head is "f1x0001", and is Queued at pr-review
      And the check "ci" is still running on "m3rge01" and on "f1x0001"
      When "octo" opens the Floor
      Then item 482's row in "Production Line" says it is waiting on CI
      And item 483's row in "Production Line" says it is waiting on CI

    @ac-6 @db
    Scenario: Only the item skipped for running CI is shown as waiting on CI
      Given item 482 has an open PR whose head is "c0ffee1", and is Queued at open-pr
      And the check "ci" is still running on "c0ffee1"
      And item 483 has an open PR whose head is "c0ffee3", and is Queued at address
      And CI has passed on "c0ffee3"
      And item 484 is Queued and never started
      When "octo" opens the Floor
      Then item 482's row in "Production Line" says it is waiting on CI
      And item 483's row in "Production Line" doesn't say it is waiting on CI
      And item 484's row in "Production Line" doesn't say it is waiting on CI

    @ac-6 @db
    Scenario: Floor stops showing the item as waiting on CI once the CI run finishes
      Given item 482 has an open PR whose head is "c0ffee1", and is Queued at open-pr
      And the check "ci" is still running on "c0ffee1"
      When "octo" opens the Floor
      Then item 482's row in "Production Line" says it is waiting on CI
      When CI on "c0ffee1" finishes with the check "ci" passed
      And "octo" opens the Floor
      Then item 482's row in "Production Line" doesn't say it is waiting on CI
