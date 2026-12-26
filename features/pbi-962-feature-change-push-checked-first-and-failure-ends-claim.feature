@pbi-962
Feature: A push made while a stage asks to change a locked feature file is checked first, and a failed one ends the claim at once
  Since #364, a stage after sign-off can ask to change a locked feature file. The factory puts the file back as it
  was at the lock commit, pushes the rest of the stage's work and moves the item to FeatureChangeRequest. That push
  skips two things every other push of the stage gets.
  First, since #1074, address and PR review run every Definition of Done line that has a `run:` command and names no
  CI check before they push the PR addresser's commit. A failed line goes back to the PR addresser in the same attempt,
  at most 2 times, and nothing is pushed until a commit passes. A PR addresser's commit that also asks for a feature
  change is pushed without that check, so a commit that breaks the prose lint reaches the branch.
  Second, since #634, a push that fails ends the claim at once through attempt_failed, and the third claim in a row
  of a run to end that way at one stage sends the item to Failed through retries_exhausted. A feature change's push
  that fails ends nothing: the cell exits, and the item stays InProgress until its lease runs out. And since #806, a
  report the cell API turns down blocks the item. When a feature change's push is refused for GitHub's rate limit
  again after the reset (#1320) and the cell API turns down the stopped report that follows, the item isn't blocked
  either.
  With this item, a PR addresser's commit that asks for a feature change is checked against those Definition of Done
  lines before it's pushed, as any other commit of the PR addresser is. Once a commit passes, it's pushed and the item
  moves to FeatureChangeRequest with the change the PR addresser first asked for, even when its later commit's report
  doesn't ask again. A feature change's push that fails ends the claim at once, counts towards the push-failure cap,
  and a turned-down report after it blocks the item.
  Item 482 is an issue in the repo "acme/widgets". Its feature file "features/pbi-482-orders.feature" was locked at
  sign-off, and at the lock commit it holds the step "Then the order is refused". A commit "pushed" is one the item's
  branch on GitHub holds. A Definition of Done line "fails" when its command exits non-zero. Scenarios tagged @db need
  Postgres, which each test starts for itself, so cells and CI both run them. They run the cell against the real cell
  API, with a fake agent and a fake git remote. The rest run the cell engine against a fake control plane, a fake cell
  API, a fake agent, a fake repo host and a fake git remote. Every scenario runs on a fake clock the test moves, so
  waiting minutes takes none. A step that waits for the claim to end doesn't move that clock, so a claim that ends
  there ended on the cell's report, not on its lease running out. Scenarios tagged @regression check behaviour that
  already exists, so they pass before this item is built.

  Rule: A PR addresser's commit that asks for a feature change and fails a Definition of Done line naming no CI check isn't pushed, and the failed line goes back to the PR addresser

    Background:
      Given a run for item 482 whose PR is in review
      And the item's PR 57 is open at commit "c0ffee1"
      And the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And CI passes on every commit unless a scenario says otherwise

    @ac-1
    Scenario Outline: At <stage>, a commit asking for a feature change that fails the prose lint isn't pushed, and the PR addresser gets the failed line
      Given the run resumes from "<stage>" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command fails at "f1x0001" with exit code 1, printing "README.md:3 says \"PBI 376\" where it should say \"#376\""
      And given the failed line, the PR addresser commits "f1x0002" on top of "f1x0001"
      And line 2's command passes at "f1x0002"
      When the next claim's cell runs from <stage>
      Then the cell ran line 2's command at "f1x0001" before <stage> pushed anything
      And the item's branch on GitHub never had "f1x0001" as its head
      And the PR addresser ran 2 times in <stage>'s first attempt
      And the PR addresser's second brief names Definition of Done line 2 as a finding
      And the PR addresser's second brief holds "README.md:3 says \"PBI 376\" where it should say \"#376\""

      Examples:
        | stage     |
        | address   |
        | pr-review |

    @ac-1
    Scenario: The held commit doesn't move the item to FeatureChangeRequest before the PR addresser has committed again
      Given the run resumes from "address" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command fails at "f1x0001" with exit code 1
      And given the failed line, the PR addresser commits "f1x0002" on top of "f1x0001"
      And line 2's command passes at "f1x0002"
      When the next claim's cell runs from address
      Then item 482 moved to FeatureChangeRequest only after the PR addresser's second run ended
      And no address attempt ended before the PR addresser's second run

    @ac-1
    Scenario: The cell runs only the line that names no CI check before it would push the commit asking for a feature change
      Given the run resumes from "address" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command fails at "f1x0001" with exit code 1
      And given the failed line, the PR addresser commits "f1x0002" on top of "f1x0001"
      And line 2's command passes at "f1x0002"
      When the next claim's cell runs from address
      Then the cell ran line 2's command at "f1x0001" before address pushed anything
      And the cell didn't run "npm test" at "f1x0001"

  Rule: Once the PR addresser's next commit passes the line, it's pushed, and the item moves to FeatureChangeRequest with the change first asked for

    Background:
      Given a run for item 482 whose PR is in review
      And the item's PR 57 is open at commit "c0ffee1"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And CI passes on every commit unless a scenario says otherwise
      And the run resumes from "address" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command fails at "f1x0001" with exit code 1
      And given the failed line, the PR addresser commits "f1x0002" on top of "f1x0001"
      And the PR addresser's report for "f1x0002" asks to change no feature file

    @ac-2
    Scenario: The next commit that passes the line is pushed, and the item moves to FeatureChangeRequest with the first request
      Given line 2's command passes at "f1x0002"
      When the next claim's cell runs from address
      Then the item's branch on GitHub holds "f1x0002"
      And the cell ran line 2's command at "f1x0002" before address pushed it
      And item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

    @ac-2
    Scenario: The request shows the version the PR addresser first proposed
      Given line 2's command passes at "f1x0002"
      When the next claim's cell runs from address
      Then the request's proposed version of "features/pbi-482-orders.feature" holds "Then the order is held for review"
      And the request's version of "features/pbi-482-orders.feature" at the lock commit holds "Then the order is refused"
      And the item's branch on GitHub never had "f1x0001" as its head

    @ac-2
    Scenario: The pushed branch keeps the locked feature file as it was at the lock commit
      Given line 2's command passes at "f1x0002"
      When the next claim's cell runs from address
      Then every push of the branch has "features/pbi-482-orders.feature" as it was at the lock commit
      And the item's branch on GitHub never had "f1x0001" as its head
      And item 482 moves from InProgress to FeatureChangeRequest

    @ac-2
    Scenario: A commit that passes after the second hand-back is pushed and still carries the first request
      Given line 2's command fails at "f1x0002" with exit code 1
      And given the failed line again, the PR addresser commits "f1x0003" on top of "f1x0002"
      And the PR addresser's report for "f1x0003" asks to change no feature file
      And line 2's command passes at "f1x0003"
      When the next claim's cell runs from address
      Then the item's branch on GitHub never had "f1x0001" or "f1x0002" as its head
      And the item's branch on GitHub holds "f1x0003"
      And item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

  Rule: A commit asking for a feature change that still fails the line after 2 hand-backs pushes nothing and fails the attempt, with no feature change request

    Background:
      Given a run for item 482 whose PR is in review
      And the item's PR 57 is open at commit "c0ffee1"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And the run resumes from "address" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command fails at "f1x0001" with exit code 1
      And given the failed line, the PR addresser commits "f1x0002" on top of "f1x0001"
      And line 2's command fails at "f1x0002" with exit code 1
      And given the failed line again, the PR addresser commits "f1x0003" on top of "f1x0002"
      And line 2's command fails at "f1x0003" with exit code 1, printing "docs/notes.md:9 uses a closing word before an issue number"

    @ac-3
    Scenario: Nothing is pushed and the attempt fails with the line as its reason
      When the next claim's cell runs from address
      Then the item's branch on GitHub never had "f1x0001", "f1x0002" or "f1x0003" as its head
      And the item's branch on GitHub still has "c0ffee1" as its head
      And the PR addresser ran 3 times in address's first attempt
      And address attempt 1 ended as failed
      And the failure reason of address attempt 1 contains "Prose rules hold"
      And the failure reason of address attempt 1 contains "docs/notes.md:9 uses a closing word before an issue number"

    @ac-3
    Scenario: The item doesn't move to FeatureChangeRequest and holds no feature change request
      When the next claim's cell runs from address
      Then item 482 never moved to FeatureChangeRequest
      And item 482 has no feature change request

    @ac-3
    Scenario: The PR addresser gets the failed line no more than 2 times
      When the next claim's cell runs from address
      Then the PR addresser's second brief names Definition of Done line 2 as a finding
      And the PR addresser's third brief names Definition of Done line 2 as a finding
      And the PR addresser ran no fourth time in address's first attempt

  Rule: A failed push of the rest of the work of a stage asking for a feature change ends the claim at once through attempt_failed

    @ac-4 @db
    Scenario Outline: A <stage> attempt asking for a feature change whose push is rejected ends the claim at once and the item is Queued at <stage>
      Given a run for item 482 at <stage>, claimed by a cell whose lease runs for another 10 minutes
      And the <stage> agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the <stage> agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the cell's git push at <stage> is rejected because the run's branch moved on
      When the cell runs
      Then <stage>'s attempt is recorded as failed, with a message saying the push was rejected
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended through attempt_failed for <stage>'s attempt
      And item 482 is in state "Queued"
      And item 482's run resumes from "<stage>"
      And item 482's history says nothing about a lease running out

      Examples:
        | stage   |
        | red     |
        | green   |
        | address |

    @ac-4 @db
    Scenario: A green attempt asking for a feature change whose push keeps failing on the network ends the claim the same way
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And every git push the cell runs fails because the connection to GitHub is reset
      When the cell runs
      Then green's attempt 1 is recorded as failed, with a message saying the push failed on a network or GitHub error
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended through attempt_failed for green's attempt 1
      And that history entry carries green's attempt 1 message saying the push failed on a network or GitHub error
      And item 482 is in state "Queued"
      And item 482's run resumes from "green"

    @ac-4 @db
    Scenario: A feature change whose push failed isn't put before the owner
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the cell's git push at green is rejected because the run's branch moved on
      When the cell runs
      Then item 482 never moved to FeatureChangeRequest
      And item 482 has no feature change request
      And after green's failed report, no cell holds a lease on item 482, with the clock not moved on since

  Rule: A failed feature-change push counts towards the push-failure cap, so the third claim in a row ending on one sends the item to Failed

    @ac-5 @db
    Scenario: The third claim in a row at green ending on a failed feature-change push sends the item to Failed through retries_exhausted
      Given a run for item 482 at green, whose last 2 claims each ended through attempt_failed on a failed feature-change push at green
      And the run is claimed by a cell whose lease runs for another 10 minutes
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the cell's git push at green is rejected because the run's branch moved on
      When the cell runs
      Then item 482 is in state "Failed"
      And item 482's history says it moved to Failed through retries_exhausted for green
      And item 482's Failed reason says green's push failed on 3 claims in a row
      And item 482's Failed reason carries the message saying the push was rejected

    @ac-5 @db
    Scenario: Three claims run one after another at green, each ending on a failed feature-change push, and only the third sends the item to Failed
      Given a run for item 482 at green
      And on every claim the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And on every claim the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And every git push the cell runs is rejected because the run's branch moved on
      When a cell claims item 482 and runs, 3 times in a row
      Then after the first claim item 482 is in state "Queued"
      And after the second claim item 482 is in state "Queued"
      And after the third claim item 482 is in state "Failed"
      And item 482's history holds 2 attempt_failed entries for green and then 1 retries_exhausted entry for green
      And item 482's history says nothing about a lease running out

  Rule: A turned-down stopped report after a feature-change push the rate limit refuses again blocks the item and ends its claim at once

    Background:
      Given the time is 14:24
      And the stall timeout is 10 minutes

    @ac-6
    Scenario Outline: At <stage>, the cell API turning down the stopped report blocks the item with the reason
      Given a run for item 482 at <stage>
      And the <stage> agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the <stage> agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the cell API refuses every request for a GitHub token before 14:30 with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:30
      And the cell API turns down <stage>'s stopped report with 400 and the reason "rateLimitedUntil must be a time"
      When the cell runs, with the clock moving on as the cell waits
      Then the cell API got a request for a GitHub token at 14:30 or later
      And the item moves to NeedsInput
      And the question names <stage>'s stopped report
      And the question names the status 400
      And the question quotes the reason "rateLimitedUntil must be a time"
      And <stage>'s attempt is reported failed

      Examples:
        | stage   |
        | green   |
        | address |

    @ac-6
    Scenario: The block ends the claim at once, not when the lease runs out
      Given a run for item 482 at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the cell API refuses every request for a GitHub token before 14:30 with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:30
      And the cell API turns down green's stopped report with 400 and the reason "rateLimitedUntil must be a time"
      When the cell runs, with the clock moving on as the cell waits
      Then the cell's run ended with the block, before item 482's lease would have run out
      And the cell sent the block 1 time
      And the cell renewed item 482's lease no more after the block
      And item 482's history says nothing about a lease running out

    @ac-6
    Scenario: Nothing is pushed and no feature change request is made when the stopped report is turned down
      Given a run for item 482 at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the cell API refuses every request for a GitHub token before 14:30 with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:30
      And the cell API turns down green's stopped report with 400 and the reason "rateLimitedUntil must be a time"
      When the cell runs, with the clock moving on as the cell waits
      Then the item moves to NeedsInput
      And the run's branch on the git remote doesn't hold the green agent's commit
      And item 482 never moved to FeatureChangeRequest

  Rule: A stage asking for a feature change whose commit passes every line and whose push succeeds moves the item to FeatureChangeRequest, as today

    @ac-7 @regression
    Scenario: A green stage asking for a feature change whose push succeeds moves the item to FeatureChangeRequest
      Given a run for item 482 that resumes at green
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And line 2's command passes on every commit
      And the green agent edits "features/pbi-482-orders.feature" and "src/orders.ts" in one commit
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"
      And "features/pbi-482-orders.feature" on the pushed branch matches the lock commit
      And the green agent's change to "src/orders.ts" is on the pushed branch

    @ac-7 @regression
    Scenario: An address stage asking for a feature change whose commit passes the line and whose push succeeds moves the item to FeatureChangeRequest
      Given a run for item 482 whose PR is in review
      And the item's PR 57 is open at commit "c0ffee1"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And the run resumes from "address" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command passes at "f1x0001"
      When the next claim's cell runs from address
      Then the item's branch on GitHub holds "f1x0001"
      And item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"
      And the PR addresser ran 1 time

    @ac-7
    Scenario: At address, the commit asking for a feature change is pushed only after the line has run at it
      Given a run for item 482 whose PR is in review
      And the item's PR 57 is open at commit "c0ffee1"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`"
      And the run resumes from "address" with one finding for the PR addresser to fix
      And the PR addresser commits "f1x0001", changing "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the PR addresser's report for "f1x0001" asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And line 2's command passes at "f1x0001"
      When the next claim's cell runs from address
      Then the cell ran line 2's command once at "f1x0001" before address pushed it
      And item 482 moves from InProgress to FeatureChangeRequest
