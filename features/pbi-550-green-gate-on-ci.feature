@pbi-550
Feature: Green's gate lets CI run the full suite on its pushed commit, so the cell takes the next item instead of waiting on a long local run
  Today Green's gate runs the repo's `bdd.run`, `commands.test` and `commands.lint` in the cell. This repo's
  full suite takes about 23 minutes there, and the cell holds a WIP slot the whole time. CI then runs the
  same suite on the PR's head.
  With this item, in a repo whose Definition of Done names a CI check on a line, such as `ci: ci`, Green's
  gate pushes Green's commit and runs none of those commands in the cell. While CI runs on that commit, the
  item goes back to Queued at Green. The attempt isn't charged, and the freed WIP slot starts the next item,
  as PBI 515 has it for a stage waiting on CI with an open PR.
  When the check passes, the item's next claim goes straight to the Definition of Done check at that commit.
  Each line of Green's gate passes, with the check's name and URL as its reason. When the check fails, the next
  claim runs Green again. Green's brief names each scenario CI reported failing, read from the run's job log,
  and links the run. CI still running 60 minutes after the push makes the item claimable, and that claim asks
  the pending-CI question of PBI 234. A repo whose Definition of Done names no CI check keeps today's gate in
  the cell.
  An attempt "charged" is one that counts against its stage's retries. Scenarios tagged @db need Postgres,
  which each test starts for itself, so cells and CI both run them. In those, the board, GitHub and the cells
  are fakes. The rest run the cell engine against a fake control plane, a fake agent, a fake repo host and a
  fake clock. Their repo's commands leave a mark in the checkout when they run, so a scenario can tell which
  commands the cell ran. Cells run them all.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's "bdd.run" is "npm run bdd -- --tags \"not @local\""
    And the repo's "commands.test" is "npm test"
    And the repo's "commands.lint" is "npm run lint"
    And CI passes on every commit unless a scenario says otherwise

  Rule: In a repo whose Definition of Done names a CI check, Green's gate pushes its commit and runs none of the gate's commands in the cell

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

    @ac-1
    Scenario: Green's gate pushes Green's commit and runs no gate command in the cell
      Given Green's implementation is at commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when Green's gate reads CI on it
      When the cell runs
      Then Green's gate pushed "c0ffee1" to the item's branch
      And the cell didn't run "npm run bdd -- --tags \"not @local\""
      And the cell didn't run "npm test"
      And the cell didn't run "npm run lint"

    @ac-1
    Scenario: A Definition of Done that names its CI check on a later line still moves Green's gate to CI
      Given the repo's Definition of Done line 1 is "Prose rules hold. `run: npm run lint`"
      And the repo's Definition of Done line 2 is "Tests pass. `run: npm test` `ci: ci`"
      And Green's implementation is at commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when Green's gate reads CI on it
      When the cell runs
      Then Green's gate pushed "c0ffee1" to the item's branch
      And the cell didn't run "npm run bdd -- --tags \"not @local\""
      And the cell didn't run "npm test"

    @ac-1
    Scenario: A second Green, after a CI failure, also pushes its fix and runs no gate command in the cell
      Given Green's implementation is at commit "c0ffee1"
      And Green pushed "c0ffee1" and ended its claim while CI on it was still running
      And CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the scenario "Totals include VAT"
      And Green's fix is the commit "c0ffee2"
      And the check "ci" is still running on "c0ffee2" when Green's gate reads CI on it
      When the next claim's cell runs from green
      Then Green's gate pushed "c0ffee2" to the item's branch
      And in the next claim the cell didn't run "npm run bdd -- --tags \"not @local\""
      And in the next claim the cell didn't run "npm test"
      And in the next claim the cell didn't run "npm run lint"

  Rule: While CI on Green's pushed commit runs, the item is back in Queued at Green, no attempt is charged, and the freed WIP slot starts the next item

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

    @ac-2
    Scenario: Green ends its claim while CI runs, and the item goes back to Queued at Green
      Given Green's implementation is at commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when Green's gate reads CI on it
      When the cell runs
      Then the cell ran these stages, in order:
        | stage |
        | red   |
        | green |
      And the cell ended its claim while CI on "c0ffee1" was still running
      And the item moves to Queued
      And the item's run resumes from "green"

    @ac-2
    Scenario: The Green attempt that ended on running CI isn't charged and asks nothing
      Given Green's implementation is at commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when Green's gate reads CI on it
      When the cell runs
      Then the green attempt doesn't count against the stage's retries
      And the green attempt doesn't end as failed
      And the owner is asked no question
      And the item doesn't move to Failed
      And the item doesn't move to NeedsInput

    @ac-2 @db @regression
    Scenario: The WIP slot Green freed starts the next item
      Given the control plane is running with a fake board
      And the factory has 1 WIP slot
      And item "A" is InProgress at green in a cell, holding the only WIP slot
      And item "B" is Queued and next in line
      When item "A"'s cell ends its claim because CI on Green's commit "c0ffee1" is still running
      And the scheduler ticks once
      Then item "A" is "Queued" at green
      And item "B" is "InProgress"
      And a cell has started for item "B"

    @ac-2 @db @regression
    Scenario: An item at Green whose pushed commit still has CI running is passed over, even first in line
      Given the control plane is running with a fake board
      And an operator "octo" is signed in
      And item "A" is Queued at green with priority 1, waiting on CI for its pushed commit "c0ffee1", with no PR open
      And the check "ci" is still running on "c0ffee1"
      And item "B" is Queued, has priority 5, and is last on the board
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"
      And no cell has started for item "A"

  Rule: When the CI check passes, the next claim goes on to the Definition of Done check at that commit, and the gate's lines pass on the check

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And Green pushed "c0ffee1" and ended its claim while CI on it was still running
      And CI has since reported the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"

    @ac-3
    Scenario: The next claim checks the Definition of Done at the pushed commit without Green's agent running again
      Given the self-reviewer approves in its first round without a new commit
      And the PR reviewer finds nothing on its first review
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 0 times
      And in the next claim Green checked the Definition of Done at "c0ffee1"
      And Definition of Done line 1 passes
      And the item moves to InReview

    @ac-3
    Scenario: Each of the gate's lines passes with the check's name and URL as its reason
      When the next claim's cell runs from green
      Then Green's gate line for "bdd.run" passes, with a reason naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7001"
      And Green's gate line for "commands.test" passes, with a reason naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7001"
      And Green's gate line for "commands.lint" passes, with a reason naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7001"

    @ac-3
    Scenario: The next claim runs no gate command in the cell after CI passed
      When the next claim's cell runs from green
      Then in the next claim the cell didn't run "npm run bdd -- --tags \"not @local\""
      And in the next claim the cell didn't run "npm test"
      And in the next claim the cell didn't run "npm run lint"

  Rule: When the CI check fails, the next claim runs Green again, and Green's brief names each scenario CI reported failing and links the run

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And Green pushed "c0ffee1" and ended its claim while CI on it was still running

    @ac-4
    Scenario: A failed check sends the next claim to Green's agent again, with the failing scenarios from the job log and a link to the run
      Given CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      And the job log of that run reports the scenarios "Totals include VAT" and "Refunds show negative" failing
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 1 time
      And Green's brief names the scenarios "Totals include VAT" and "Refunds show negative"
      And Green's brief links "https://github.com/acme/widgets/actions/runs/7201"
      And in the next claim Green didn't check the Definition of Done at "c0ffee1"

    @ac-4
    Scenario: Green's brief names only the scenarios the job log reports failing
      Given CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      And the job log of that run reports the scenario "Totals include VAT" failing and the scenario "Exports split columns" passing
      When the next claim's cell runs from green
      Then Green's brief names the scenario "Totals include VAT"
      And Green's brief doesn't name the scenario "Exports split columns"

    @ac-4
    Scenario: A failed check whose job log names no failing scenario still links the run in Green's brief
      Given CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      And the job log of that run names no failing scenario
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 1 time
      And Green's brief links "https://github.com/acme/widgets/actions/runs/7201"
      And Green's brief says CI named no failing scenario for the check "ci"

  Rule: CI still running 60 minutes after the push makes the item claimable, and its claim asks the pending-CI question

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

    @ac-5 @db @regression
    Scenario: An item at Green whose CI is still running is passed over at 59 minutes and claimed at 60
      Given the control plane is running with a fake board
      And the factory has 2 WIP slots
      And item "A"'s Green pushed "c0ffee1" at "2026-12-06 09:00" UTC and ended its claim
      And the check "ci" is still running on "c0ffee1"
      And item "A" is Queued at green
      And no other item is Queued
      When the clock reads "2026-12-06 09:59" UTC
      And the scheduler ticks once
      Then item "A" is "Queued"
      And no cell has started for item "A"
      When the clock reads "2026-12-06 10:00" UTC
      And the scheduler ticks once
      Then item "A" is "InProgress"

    @ac-5
    Scenario: The claim made after 60 minutes of running CI asks the pending-CI question without Green's agent running
      Given Green pushed "c0ffee1" and ended its claim while CI on it was still running
      And the check "ci" is still running on "c0ffee1" 60 minutes after Green pushed it
      When the next claim's cell runs from green
      Then the item moves to NeedsInput, with a question that names the check "ci"
      And in the next claim Green's agent ran 0 times
      And in the next claim the cell waited on CI for "c0ffee1" no more than 1 minute
      And in the next claim the cell didn't run "npm test"
      And the item never moved to InReview

  Rule: In a repo whose Definition of Done names no CI check, Green's gate runs in the cell as today

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"

    @ac-6 @regression
    Scenario: Green's gate runs every gate command in the cell and the run goes on in the same claim
      Given Green's implementation is at commit "c0ffee1"
      And the self-reviewer approves in its first round without a new commit
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then the cell ran "npm run bdd -- --tags \"not @local\"" once at "c0ffee1"
      And the cell ran "npm test" once at "c0ffee1"
      And the cell ran "npm run lint" once at "c0ffee1"
      And the item never moved to Queued after Green began
      And the item moves to InReview

    @ac-6 @regression
    Scenario: A failing scenario in the cell's gate run sends Green back to its agent in the same claim
      Given Green's first gate run fails the scenario "Totals include VAT"
      And Green's second gate run passes
      And the self-reviewer approves in its first round without a new commit
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then Green's agent ran 2 times
      And Green's second brief names the scenario "Totals include VAT"
      And the item never moved to Queued after Green began
      And the item moves to InReview
