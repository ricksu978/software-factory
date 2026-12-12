@pbi-531
Feature: Why CI had to be re-run on 1a0e04f is found and recorded on #514, and the flaky check behind it is fixed
  CI's first run on commit 1a0e04f failed, and a re-run of the same commit passed. This item finds out why. It
  records the cause as a comment on #514 and fixes the check if the check itself is what flakes.
  The comment names the job and the step that failed. It classifies the cause as exactly one of three kinds:
  "real defect", "flaky check" or "infrastructure". It also links the failed run and the re-run. GitHub keeps a
  re-run under the same run as a later attempt, so each link points at its own attempt.
  The scenarios for a flaky check expect this item's comment on #514 to classify the cause that way. If the
  investigation finds a real defect or infrastructure instead, those scenarios don't apply, and the owner decides
  what to do with them before the item merges.
  "The flaky check" means the test that failed in the first run, as the comment names it. "Its test suite" means
  the run of that test that CI does, so 20 runs on CI means 20 back-to-back runs of that suite on one commit of this
  item's branch.
  "The spec" means every file under `docs/superpowers/specs/`. "The factory policy files" means every file under
  `policy/` and `.factory/`.

  Rule: #514 gets a comment that records why CI's first run on 1a0e04f failed

    @ac-1
    Scenario: The comment names the job and the step that failed in the first run
      Given CI's first run on commit 1a0e04f failed and its re-run passed
      When the comments on #514 are read
      Then one comment is about CI's failed first run on commit 1a0e04f
      And that comment names the job that failed in that run
      And that comment names the step of that job that failed

    @ac-1
    Scenario: The comment classifies the cause as exactly one of real defect, flaky check or infrastructure
      Given CI's first run on commit 1a0e04f failed and its re-run passed
      When the comments on #514 are read
      Then the comment about CI's failed first run on commit 1a0e04f classifies the cause as "real defect", "flaky check" or "infrastructure"
      And it gives the cause only one of those three kinds

    @ac-1
    Scenario: The comment links both the failed run and the re-run, each to its own attempt
      Given CI's first run on commit 1a0e04f failed and its re-run passed
      When the comments on #514 are read
      Then the comment about CI's failed first run on commit 1a0e04f links the run attempt that failed
      And it links the re-run attempt that passed
      And the two links lead to different attempts, both on commit 1a0e04f

    @ac-1
    Scenario: The job and step the comment names are the ones that really failed
      Given CI's first run on commit 1a0e04f failed and its re-run passed
      When the comment about that failed run on #514 is compared with the failed run's record on GitHub
      Then the job the comment names is a job that failed in that run
      And the step the comment names is the step of that job that GitHub shows as failed

  Rule: The flaky check's test suite passes 20 runs in a row on one commit in CI

    @ac-2
    Scenario: CI runs the flaky check's test suite 20 times in a row on one commit, and every run passes
      Given this item's branch, with the fix for the flaky check
      When CI's runs of the flaky check's test suite on that branch are read
      Then the comment on #514 classifies the cause as "flaky check"
      And CI ran the flaky check's test suite 20 times in a row on a single commit of this item's branch
      And each of the 20 runs passed
      And no run in the series failed, was cancelled or was left unfinished

    @ac-2
    Scenario: The 20 runs are on a commit that holds the fix
      Given this item's branch, with the fix for the flaky check
      When CI's runs of the flaky check's test suite on that branch are read
      Then a series of 20 passing runs in a row exists on one commit of the branch
      And that commit holds the fix for the flaky check
      And no later commit on the branch changes the flaky test or the code it checks

  Rule: The flaky test is fixed, not skipped and not retried

    @ac-3
    Scenario: The diff adds no skip marker to the fixed test
      Given this item's branch
      When its diff against its merge base with main is read, every commit included
      Then the comment on #514 names the flaky test this item fixes
      And the diff changes that test or the code it checks
      And the diff adds no marker that skips that test or keeps it from running on CI

    @ac-3
    Scenario: The diff adds no automatic retry for the fixed test
      Given this item's branch
      When its diff against its merge base with main is read, every commit included
      Then the comment on #514 names the flaky test this item fixes
      And the diff adds no retry setting that applies to that test, whether in the test, in the test runner's settings or in CI's workflow
      And the diff adds no code that runs that test again when it fails

    @ac-3
    Scenario: The fixed test still runs on CI after the fix
      Given this item's branch, with the fix for the flaky check
      When CI's latest run on the branch is read
      Then the fixed test ran in that run
      And it passed on its first try

  Rule: A test brings about what made the check flaky, failing before the fix and passing after it

    @ac-4
    Scenario: The comment names the condition that made the check flaky, and a test brings it about
      Given this item's branch
      When the comment on #514 and the branch's tests are read
      Then the comment names the condition that made the check flaky
      And a test on the branch brings that condition about on purpose, every time it runs

    @ac-4
    Scenario: The condition's test fails on the code from before the fix
      Given this item's branch
      And the code that the flaky check tests, as it was at the branch's merge base with main
      When the branch's tests are run against that code
      Then the test that brings about the flaky condition ran
      And it failed
      And its failure is the same failure the flaky check gave in CI's first run on commit 1a0e04f

    @ac-4
    Scenario: The condition's test passes on the code with the fix
      Given this item's branch, with the fix for the flaky check
      When the branch's tests are run against the branch's code
      Then the test that brings about the flaky condition ran
      And it passed

  Rule: This item changes neither the spec nor the factory policy files

    # Passes at Red: the criterion asks that the spec and the policy files stay as they are.
    @ac-5 @regression
    Scenario: The item's diff changes no file in the spec
      Given this item's branch
      When its diff against its merge base with main is read, every commit included
      Then it adds, edits, deletes or renames no file under `docs/superpowers/specs/`

    # Passes at Red: the criterion asks that the spec and the policy files stay as they are.
    @ac-5 @regression
    Scenario: The item's diff changes no factory policy file
      Given this item's branch
      When its diff against its merge base with main is read, every commit included
      Then it adds, edits, deletes or renames no file under `policy/`
      And it adds, edits, deletes or renames no file under `.factory/`
