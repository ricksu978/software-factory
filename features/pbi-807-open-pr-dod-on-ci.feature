@pbi-807
Feature: Open PR lets CI run the suite on the head it pushes, so the cell doesn't run it before every PR
  Every claim merges the newest `main` into the item's branch before its stage runs. When that merge brings in
  new commits at Open PR, the branch's head is a commit Green's gate never ran at. The Definition of Done check
  then runs line 1's `run:` command in the cell. In this repo that command is the full suite, which takes about
  40 minutes there, and the cell holds a WIP slot the whole time. CI then runs the same suite again on the head
  Open PR pushes.
  With this item, Open PR pushes the head before it checks the Definition of Done. A line that names a CI check,
  such as `ci: ci`, is judged by that check on the pushed commit, and the cell doesn't run the line's command.
  This holds whether the item's PR is already open or not. While CI on that commit still runs, the cell ends its
  claim, and the item goes back to Queued at Open PR with no attempt charged, as PBI 515 has it for a stage
  waiting on CI. When the check fails, the line fails with the check's name and URL, as it does at Green.
  A line with a `run:` command and no `ci:` check still runs its command in the cell.
  An attempt "charged" is one that counts against its stage's retries. These scenarios run the cell engine against
  a fake control plane, a fake agent, a fake repo host and a fake clock. The repo's commands leave a mark in the
  checkout when they run, so a scenario can tell which commands the cell ran, and at which commit.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's "bdd.run" is "npm run bdd -- --tags \"not @local\""
    And the repo's "commands.test" is "npm test"
    And the repo's "commands.lint" is "npm run lint"
    And Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed
    And the self-reviewer approved "c0ffee1"
    And the run resumes from "open-pr" in a new claim
    And "main" has moved on since "c0ffee1" was made
    And the claim's merge of "main" into the item's branch makes the commit "beef002"

  Rule: Open PR pushes the merged head before it checks the Definition of Done, and a line naming a CI check is judged by that check on the pushed commit

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

    @ac-1
    Scenario: With no PR yet, Open PR pushes the merged head before it checks the Definition of Done
      Given no PR exists for the item
      And the check "ci" is still running on "beef002" when Open PR reads CI on it
      When the next claim's cell runs from open-pr
      Then Open PR pushed "beef002" to the item's branch
      And Open PR pushed "beef002" before it checked the Definition of Done
      And the factory read CI on "beef002"

    @ac-1
    Scenario: With no PR yet, line 1 passes on the "ci" check on the pushed head, and the cell runs no npm test
      Given no PR exists for the item
      And CI reports the check "ci" passed on "beef002" at "https://github.com/acme/widgets/actions/runs/7301"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then Open PR checked the Definition of Done at "beef002"
      And Definition of Done line 1 passes
      And line 1's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"
      And the cell didn't run "npm test"
      And the cell didn't run line 1's command
      And the PR body shows Definition of Done line 1 passed at "beef002"
      And the item moves to InReview

    @ac-1
    Scenario: With the PR already open, Open PR pushes the merged head and judges line 1 by the "ci" check on it
      Given the item's PR 57 is open at commit "c0ffee1"
      And CI reports the check "ci" passed on "beef002" at "https://github.com/acme/widgets/actions/runs/7301"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then Open PR pushed "beef002" to the item's branch
      And Open PR pushed "beef002" before it checked the Definition of Done
      And Open PR checked the Definition of Done at "beef002"
      And Definition of Done line 1 passes
      And line 1's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"
      And the cell didn't run "npm test"
      And the cell didn't run line 1's command

    @ac-1
    Scenario: A passed check on an earlier commit doesn't stand in for the merged head
      Given the item's PR 57 is open at commit "c0ffee1"
      And CI reports the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And CI reports the check "ci" passed on "beef002" at "https://github.com/acme/widgets/actions/runs/7301"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then line 1's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"
      And line 1's reason doesn't name "https://github.com/acme/widgets/actions/runs/7001"
      And the cell didn't run "npm test"

    @ac-1
    Scenario: The "ci" check on the pushed head stands in even when the line's command would fail in the cell
      Given no PR exists for the item
      And line 1's command fails in the checkout with exit code 1
      And CI reports the check "ci" passed on "beef002" at "https://github.com/acme/widgets/actions/runs/7301"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then Definition of Done line 1 passes
      And the cell didn't run "npm test"
      And the item moves to InReview

    @ac-1
    Scenario: This repo's own line 1 is judged by the "ci" check, and the cell runs none of its commands at the merged head
      Given the repo's Definition of Done line 1 is "Typecheck, unit tests and scenarios pass, and the AppHost compiles and lints. `run: npm run typecheck && npm test && npm run bdd -- --tags \"not @local\"` `ci: ci`"
      And no PR exists for the item
      And CI reports the check "ci" passed on "beef002" at "https://github.com/acme/widgets/actions/runs/7301"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then Definition of Done line 1 passes
      And line 1's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"
      And the cell didn't run "npm test" at "beef002"
      And the cell didn't run "npm run bdd -- --tags \"not @local\"" at "beef002"
      And the cell didn't run "npm run typecheck" at "beef002"

  Rule: While CI on the pushed head still runs, the cell ends its claim and the item goes back to Queued at Open PR, with no attempt charged

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And the check "ci" is still running on "beef002" when Open PR reads CI on it

    @ac-2
    Scenario: With no PR yet, the cell ends its claim while CI runs, and the item goes back to Queued at Open PR
      Given no PR exists for the item
      When the next claim's cell runs from open-pr
      Then the cell ended its claim while CI on "beef002" was still running
      And the item moves to Queued
      And the item's run resumes from "open-pr"
      And the cell didn't run "npm test"

    @ac-2
    Scenario: With the PR already open, the cell ends its claim while CI runs, and the item goes back to Queued at Open PR
      Given the item's PR 57 is open at commit "c0ffee1"
      When the next claim's cell runs from open-pr
      Then the cell ended its claim while CI on "beef002" was still running
      And the item moves to Queued
      And the item's run resumes from "open-pr"
      And the cell didn't run "npm test"

    @ac-2
    Scenario: The Open PR attempt that ended on running CI isn't charged and asks nothing
      Given no PR exists for the item
      When the next claim's cell runs from open-pr
      Then the open-pr attempt doesn't count against the stage's retries
      And the open-pr attempt doesn't end as failed
      And the owner is asked no question
      And the item doesn't move to Failed
      And the item doesn't move to NeedsInput
      And the cell didn't run "npm test"

  Rule: When the "ci" check on the pushed head failed, Open PR's next claim fails the line with the check's name and URL, as Green does

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And an earlier claim's Open PR pushed "beef002", the head its merge of "main" made, and ended its claim while CI on it was still running
      And "main" hasn't moved since that claim
      And CI has since reported the check "ci" failed on "beef002" at "https://github.com/acme/widgets/actions/runs/7401"
      And the check "ci" fails again when it is re-run on "beef002"

    @ac-3
    Scenario: With no PR yet, line 1 fails with the check's name and URL when Open PR resumes
      Given no PR exists for the item
      When the next claim's cell runs from open-pr
      Then Definition of Done line 1 fails
      And line 1's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7401"
      And the cell didn't run "npm test"

    @ac-3
    Scenario: With the PR already open, line 1 fails with the check's name and URL when Open PR resumes
      Given the item's PR 57 is open at commit "c0ffee1"
      When the next claim's cell runs from open-pr
      Then Definition of Done line 1 fails
      And line 1's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7401"
      And the cell didn't run "npm test"

    @ac-3
    Scenario: The stage's findings name the failed check and its URL
      Given no PR exists for the item
      When the next claim's cell runs from open-pr
      Then the stage's findings say Definition of Done line 1 failed, naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7401"
      And the stored Definition of Done results for "beef002" show line 1 failed

    @ac-3
    Scenario: A failed check fails the line even when the line's command would pass in the cell
      Given no PR exists for the item
      And line 1's command passes in the checkout
      When the next claim's cell runs from open-pr
      Then Definition of Done line 1 fails
      And the cell didn't run line 1's command
      And the item never moved to InReview

  Rule: A Definition of Done line with a run: command and no ci: check still runs its command in the cell at Open PR

    @ac-4 @regression
    Scenario: A line with only a run: command runs it at the merged head and passes on its exit code
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And no PR exists for the item
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then the cell ran "npm test" once at "beef002"
      And Definition of Done line 1 passes with the reason "exit 0"

    @ac-4 @regression
    Scenario: A line with only a run: command whose command fails fails the line on its exit code
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And no PR exists for the item
      And line 1's command fails in the checkout with exit code 1
      When the next claim's cell runs from open-pr
      Then the cell ran line 1's command at "beef002"
      And Definition of Done line 1 fails with a reason that starts "exit 1"
      And the stage's findings say Definition of Done line 1 failed

    @ac-4 @regression
    Scenario: Beside a line that names a CI check, a line with only a run: command still runs its command
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And no PR exists for the item
      And CI reports the check "ci" passed on "beef002" at "https://github.com/acme/widgets/actions/runs/7301"
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from open-pr
      Then the cell ran line 2's command at "beef002"
      And Definition of Done line 2 passes with the reason "exit 0"
