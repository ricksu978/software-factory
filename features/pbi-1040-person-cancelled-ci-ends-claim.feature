@pbi-1040
Feature: A CI run a person cancelled ends the claim as pending CI does, instead of holding the cell for an hour
  When a stage pushes a commit and waits on CI for it, CI still running ends the claim (#515): the attempt
  isn't charged, the item goes back to Queued at the same stage, and the WIP slot is free for other work. A run
  that a later push to the branch cancelled ends the wait too, and the next claim starts from the branch's
  newest commit (#423).
  A run a person cancelled, while the branch still points at the waited commit, is treated differently today.
  The cell waits inside its claim, polling CI, for up to the 60-minute cap, holding the slot and doing
  nothing, and only then asks the owner the cancelled-run question.
  With this item, a person's cancelled run ends the claim as pending CI does: the attempt isn't charged and the
  item goes back to Queued at the same stage. The scheduler doesn't claim it again until CI on the commit is
  re-run and finishes, a person pushes a newer commit to the item's branch, or 60 minutes have passed since the
  cancellation. Its next claim reads CI on the same commit, so a re-run that passed goes on as after any pass. The
  hour counts from the earlier of two times: when the stage began waiting on the commit, and when the run was
  cancelled. Once that hour has passed, the cell asks the owner the cancelled-run question on its first read of CI,
  without waiting inside the claim. A run a later push cancelled ends the wait as it does today.
  An attempt "charged" is one that counts against its stage's retries. These scenarios run the cell engine
  against a fake control plane, a fake agent, a fake repo host and a fake clock, so cells run them all. "Waited
  inside its claim" means the cell paused between reads of CI on the fake clock. The scheduler's scenarios are in
  "pbi-1040-scheduler-holds-item-on-cancelled-run.feature".

  Background:
    Given a run for item 482 whose scenarios were signed off
    And CI passes on every commit unless a scenario says otherwise

  Rule: A run a person cancelled a short while ago ends the claim without charging the attempt, and the item goes back to Queued at the same stage

    @ac-1
    Scenario: open-pr whose head's run a person cancelled 5 minutes ago ends its claim, and the item goes back to Queued at open-pr
      Given open-pr pushes the PR's first head "c0ffee1"
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes before open-pr reads CI on it
      And nothing was pushed to the item's branch after "c0ffee1"
      When the cell runs
      Then the cell ran these stages, in order:
        | stage       |
        | red         |
        | green       |
        | self-review |
        | open-pr     |
      And the item moves to Queued
      And the item's run resumes from "open-pr"
      And the cell didn't wait inside its claim for CI on "c0ffee1"

    @ac-1
    Scenario: The open-pr attempt that ended on a person's cancelled run isn't charged
      Given open-pr pushes the PR's first head "c0ffee1"
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes before open-pr reads CI on it
      And nothing was pushed to the item's branch after "c0ffee1"
      When the cell runs
      Then the open-pr attempt doesn't count against the stage's retries
      And the open-pr attempt doesn't end as failed
      And no attempt in the run says CI failed on "c0ffee1"
      And Green ran 1 time
      And the item doesn't move to Failed
      And the item moves to Queued

    @ac-1
    Scenario: Ending the claim on a run a person cancelled 5 minutes ago asks the owner nothing
      Given open-pr pushes the PR's first head "c0ffee1"
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes before open-pr reads CI on it
      And nothing was pushed to the item's branch after "c0ffee1"
      When the cell runs
      Then the owner is asked no question
      And the item doesn't move to NeedsInput
      And the item moves to Queued

    @ac-1
    Scenario: A cancelled check beside one that passed still ends the claim without going back to Green
      Given open-pr pushes the PR's first head "c0ffee1"
      And these checks report on "c0ffee1" when open-pr reads CI on it, the cancelled one cancelled by a person 5 minutes before:
        | check | status    | url                                               |
        | lint  | passed    | https://github.com/acme/widgets/actions/runs/7200 |
        | ci    | cancelled | https://github.com/acme/widgets/actions/runs/7201 |
      And nothing was pushed to the item's branch after "c0ffee1"
      When the cell runs
      Then the item moves to Queued
      And the item's run resumes from "open-pr"
      And Green ran 1 time
      And the cell didn't wait inside its claim for CI on "c0ffee1"

    @ac-1
    Scenario: address whose pushed commit's run a person cancelled 5 minutes ago goes back to Queued at address
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And the PR addresser answers the person's thread with a reply and no new commit
      And address pushes the commit "m3rge01"
      And a person cancelled the check "ci" on "m3rge01" 5 minutes before address reads CI on it
      And nothing was pushed to the item's branch after "m3rge01"
      When the cell runs
      Then the item moves to Queued
      And the item's run resumes from "address"
      And Green ran 0 times
      And the address attempt doesn't count against the stage's retries
      And the cell didn't wait inside its claim for CI on "m3rge01"

    @ac-1
    Scenario: pr-review whose PR addresser's fix had its run cancelled by a person 5 minutes ago goes back to Queued at pr-review
      Given the PR reviewer finds "Rename this variable." on its first review
      And the PR addresser's fix is the commit "f1x0001"
      And a person cancelled the check "ci" on "f1x0001" 5 minutes before pr-review reads CI on it
      And nothing was pushed to the item's branch after "f1x0001"
      When the cell runs
      Then the item moves to Queued
      And the item's run resumes from "pr-review"
      And the PR reviewer never reviewed the PR addresser's fix
      And the pr-review attempt doesn't count against the stage's retries
      And the cell didn't wait inside its claim for CI on "f1x0001"

  Rule: The next claim reads CI on the same commit, and a re-run that passed goes on as after a pass

    @ac-2
    Scenario: After CI on open-pr's head was re-run and passed, the next claim goes on to PR review
      Given open-pr pushes the PR's first head "c0ffee1"
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes before open-pr reads CI on it
      And nothing was pushed to the item's branch after "c0ffee1"
      And the PR reviewer finds nothing on its first review
      When the cell runs
      And CI on "c0ffee1" is re-run and passes
      And the next claim's cell runs from open-pr
      Then the next claim started on the commit "c0ffee1"
      And in the next claim the factory read CI on "c0ffee1"
      And in the next claim open-pr pushed no commit and opened no new PR
      And the next claim's first stage after open-pr was pr-review
      And the item moves to InReview

    @ac-2
    Scenario: The re-run that passed charges no attempt and sends nothing back to Green
      Given open-pr pushes the PR's first head "c0ffee1"
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes before open-pr reads CI on it
      And nothing was pushed to the item's branch after "c0ffee1"
      And the PR reviewer finds nothing on its first review
      When the cell runs
      And CI on "c0ffee1" is re-run and passes
      And the next claim's cell runs from open-pr
      Then Green ran 1 time
      And no attempt in the run says CI failed on "c0ffee1"
      And the open-pr attempt doesn't count against the stage's retries
      And the owner is asked no question

    @ac-2
    Scenario: After CI on address's commit was re-run and passed, the next claim goes on as after a pass
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And the PR addresser answers the person's thread with a reply and no new commit
      And address pushes the commit "m3rge01"
      And a person cancelled the check "ci" on "m3rge01" 5 minutes before address reads CI on it
      And nothing was pushed to the item's branch after "m3rge01"
      When the cell runs
      And CI on "m3rge01" is re-run and passes
      And the next claim's cell runs from address
      Then in the next claim the factory read CI on "m3rge01"
      And in the next claim the PR addresser ran 0 times
      And Green ran 0 times
      And the item moves to InReview

  Rule: A run a person cancelled longer ago than the cap asks the owner on the first read of CI, without waiting inside the claim

    @ac-3
    Scenario: A run cancelled 2 hours ago moves the item to NeedsInput with the cancelled-run question on the first read
      Given an earlier claim of open-pr pushed the PR's first head "c0ffee1", and its cell died before it read CI on it
      And a person cancelled the check "ci" on "c0ffee1" 2 hours ago
      And nothing was pushed to the item's branch after "c0ffee1"
      When the next claim's cell runs from open-pr
      Then the item moves to NeedsInput, with the cancelled-run question about "c0ffee1"
      And the cell didn't wait inside its claim for CI on "c0ffee1"

    @ac-3
    Scenario: The cancelled-run question isn't the pending-CI question, and no attempt says CI failed
      Given an earlier claim of open-pr pushed the PR's first head "c0ffee1", and its cell died before it read CI on it
      And a person cancelled the check "ci" on "c0ffee1" 2 hours ago
      And nothing was pushed to the item's branch after "c0ffee1"
      When the next claim's cell runs from open-pr
      Then the item moves to NeedsInput, with the cancelled-run question about "c0ffee1"
      And the item's question doesn't say CI on "c0ffee1" stayed pending
      And no attempt in the run says CI failed on "c0ffee1"
      And the cell didn't wait inside its claim for CI on "c0ffee1"

    @ac-3
    Scenario: address whose commit's run a person cancelled 2 hours ago asks the owner at once
      Given a run for item 482 whose PR is in review
      And an earlier claim of address pushed the commit "m3rge01", and its cell died before it read CI on it
      And a person cancelled the check "ci" on "m3rge01" 2 hours ago
      And nothing was pushed to the item's branch after "m3rge01"
      When the next claim's cell runs from address
      Then the item moves to NeedsInput, with the cancelled-run question about "m3rge01"
      And Green ran 0 times
      And the cell didn't wait inside its claim for CI on "m3rge01"

    @ac-3 @regression
    Scenario: The hour counts from when the stage began waiting, when that came before the cancellation
      Given open-pr began waiting on CI for the PR's first head "c0ffee1" 70 minutes ago and ended its claim while CI on it was still running
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes ago
      And nothing was pushed to the item's branch after "c0ffee1"
      When the next claim's cell runs from open-pr
      Then the item moves to NeedsInput, with the cancelled-run question about "c0ffee1"
      And the cell didn't wait inside its claim for CI on "c0ffee1"
      And no attempt in the run says CI failed on "c0ffee1"

    @ac-3
    Scenario: With no re-run and no push, the first claim more than 60 minutes after the cancellation asks the cancelled-run question
      Given open-pr pushes the PR's first head "c0ffee1"
      And a person cancelled the check "ci" on "c0ffee1" 5 minutes before open-pr reads CI on it
      And nothing was pushed to the item's branch after "c0ffee1"
      When the cell runs
      And no one re-runs CI on "c0ffee1" or pushes to the item's branch
      And the next claim's cell runs from open-pr 61 minutes after the run was cancelled
      Then the item's run resumed from "open-pr" after the first claim
      And the owner was asked no question in the first claim
      And in the next claim the item moves to NeedsInput, with the cancelled-run question about "c0ffee1"
      And the cell didn't wait inside its next claim for CI on "c0ffee1"

  Rule: A run a later push to the branch cancelled ends the wait without a charge, and the next claim starts from the branch's newest commit, as today

    @ac-4 @regression
    Scenario: open-pr whose head's run a later push cancelled goes back to Queued at open-pr without a charge
      Given open-pr pushes the PR's first head "c0ffee1"
      And while the factory waits on CI for "c0ffee1", a person pushes the commit "c0ffee2" to the item's branch
      And CI reports the check "ci" was cancelled on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      When the cell runs
      Then the item moves to Queued
      And the item's run resumes from "open-pr"
      And the open-pr attempt doesn't count against the stage's retries
      And no attempt in the run says CI failed on "c0ffee1"
      And the owner is asked no question

    @ac-4 @regression
    Scenario: The next claim after a later push cancelled the run starts from the branch's newest commit
      Given open-pr pushes the PR's first head "c0ffee1"
      And while the factory waits on CI for "c0ffee1", a person pushes the commit "c0ffee2" to the item's branch
      And CI reports the check "ci" was cancelled on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      And the PR reviewer finds nothing on its first review
      When the cell runs
      And the next claim's cell runs from open-pr
      Then the next claim started on the commit "c0ffee2"
      And in the next claim the factory read CI on "c0ffee2"
      And in the next claim the factory read CI on "c0ffee1" 0 times
      And the item moves to InReview

    @ac-4 @regression
    Scenario: address whose commit's run a later push cancelled goes back to Queued at address, and its next claim starts from the newest commit
      Given a run for item 482 whose PR is in review
      And a trusted person's thread "Why not use the tax table?" on line 12 of "src/totals.ts" sent the item back to address
      And the PR addresser answers the person's thread with a reply and no new commit
      And address pushes the commit "m3rge01"
      And while the factory waits on CI for "m3rge01", a person pushes the commit "m3rge02" to the item's branch
      And CI reports the check "ci" was cancelled on "m3rge01" at "https://github.com/acme/widgets/actions/runs/7101"
      When the cell runs
      And the next claim's cell runs from address
      Then the item's run resumed from "address" after the first claim
      And the address attempt doesn't count against the stage's retries
      And the next claim started on the commit "m3rge02"
      And in the next claim the factory read CI on "m3rge01" 0 times
