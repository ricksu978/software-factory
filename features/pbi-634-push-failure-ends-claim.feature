@pbi-634
Feature: A stage attempt that fails on its push ends its claim at once, not when its lease runs out
  A stage pushes its work to the run's branch on GitHub. When that push fails, because GitHub rejects it or because
  the network still fails after the retries PBI 259 gives it, the cell records the attempt as failed with the push's
  error as its message. Then it exits on the error without ending its claim. The item stays InProgress, Floor counts
  it as running, and no other cell can take it until the cell's lease runs out and the expiry sweep sends it back
  as lease_expired. The history then says the lease ran out, not that the push failed.
  With this item, a cell whose attempt fails on its push ends its claim on reporting the failed attempt,
  with no wait for its lease. The item's history records that the claim ended on that failed attempt, with the attempt's
  message, and says nothing about a lease running out. A cell that stops answering is still cleaned up by the
  expiry sweep, as it is today.
  Item 482 is an issue in the repo "acme/widgets". Scenarios tagged @db need Postgres, which each test starts for
  itself, so cells and CI both run them. They run the cell against the real cell API, with a fake agent and a fake
  git remote, on a clock the test moves, so waiting minutes takes none. A step that waits for the claim to end doesn't move that
  clock, so a claim that ends there ended on the failed report, not on the lease running out (#1210).
  Scenarios tagged @regression check behaviour that already exists, so they pass before this item is built.

  Rule: An attempt whose push GitHub rejects ends the item's claim at once, with the attempt's failure

    @ac-1 @db
    Scenario: A green attempt whose push is rejected ends the claim at once
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And the cell's git push is rejected because the run's branch moved on
      When the cell runs
      Then green's attempt 1 is recorded as failed, with a message saying the push was rejected
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended because green's attempt 1 failed
      And that history entry carries green's attempt 1 message saying the push was rejected
      And item 482's history says nothing about a lease running out

    @ac-1 @db
    Scenario Outline: A <stage> attempt whose push is rejected ends the claim the same way
      Given a run for item 482 at <stage>, claimed by a cell whose lease runs for another 10 minutes
      And the cell's git push at <stage> is rejected because the run's branch moved on
      When the cell runs
      Then <stage>'s attempt is recorded as failed, with a message saying the push was rejected
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended because <stage>'s attempt failed
      And item 482's history says nothing about a lease running out

      Examples:
        | stage   |
        | red     |
        | green   |
        | address |

    @ac-1 @db
    Scenario: A push a repository rule on GitHub declines ends the claim the same way
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And the cell's git push is declined by a rule on GitHub's side of the repo
      When the cell runs
      Then green's attempt 1 is recorded as failed, with a message saying the push was declined
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended because green's attempt 1 failed
      And item 482's history says nothing about a lease running out

    @ac-1 @db
    Scenario: Once the claim has ended on the rejected push, the lease running out later changes nothing
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And the cell's git push is rejected because the run's branch moved on
      And the cell has run, and item 482's claim ended on green's failed attempt 1
      When 15 minutes pass and the expiry sweep runs
      Then item 482's history holds exactly one entry ending that claim, the one for green's failed attempt 1
      And item 482's history says nothing about a lease running out
      And green's attempt 1 is still recorded as failed, with its message saying the push was rejected

    @ac-1 @db
    Scenario: The cell that ended its claim on a rejected push holds no lease afterwards
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And the cell's git push is rejected because the run's branch moved on
      When the cell runs
      Then after green's failed report, no cell holds a lease on item 482, with the clock not moved on since
      And Floor doesn't count item 482 as running

  Rule: An attempt whose push still fails on the network after its retries ends the item's claim the same way

    @ac-2 @db
    Scenario Outline: A green attempt whose push keeps failing because <fault> ends the claim at once
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 10 minutes
      And every git push the cell runs fails because <fault>
      When the cell runs
      Then the cell ran git push at least 4 times before green's attempt 1 ended
      And green's attempt 1 is recorded as failed, with a message saying the push failed on a network or GitHub error
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended because green's attempt 1 failed
      And that history entry carries green's attempt 1 message saying the push failed on a network or GitHub error
      And item 482's history says nothing about a lease running out

      Examples:
        | fault                                    |
        | GitHub's host name can't be resolved     |
        | the connection to GitHub is reset        |
        | the proxy answers 503                    |
        | the push doesn't finish within its limit |

    @ac-2 @db
    Scenario: A push whose network retries outlast part of the lease still ends the claim on the failure, not the lease
      Given a run for item 482 at red, claimed by a cell whose lease runs for another 3 minutes
      And every git push the cell runs fails because the connection to GitHub is reset
      And the cell renews its lease while it retries the push
      When the cell runs
      Then red's attempt 1 is recorded as failed, with a message saying the push failed on a network or GitHub error
      And after that failed report, item 482 is no longer InProgress, with the clock not moved on since
      And item 482's history says its claim ended because red's attempt 1 failed
      And item 482's history says nothing about a lease running out

  Rule: A cell that stops answering is still cleaned up by the expiry sweep when its lease runs out

    @ac-3 @db @regression
    Scenario: A cell that stops answering mid-stage has its claim ended by the expiry sweep
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 2 minutes
      And green's attempt 1 is started and the cell never reports again
      When 3 minutes pass and the expiry sweep runs
      Then item 482 is in state "Queued"
      And item 482's history says its claim ended because the cell's lease ran out
      And green's attempt 1 is recorded as stopped, with a message saying the cell's lease ran out

    @ac-3 @db @regression
    Scenario: A cell that stops answering keeps its claim until its lease runs out
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 2 minutes
      And green's attempt 1 is started and the cell never reports again
      When 1 minute passes and the expiry sweep runs
      Then item 482 is still InProgress
      And green's attempt 1 is still recorded as started

    @ac-3 @db @regression
    Scenario: A cell whose push failed but that can't reach the cell API to say so is cleaned up by the expiry sweep
      Given a run for item 482 at green, claimed by a cell whose lease runs for another 2 minutes
      And the cell's git push is rejected because the run's branch moved on
      And the cell API stops answering the cell before it reports green's attempt 1
      When the cell runs, and 3 minutes pass and the expiry sweep runs
      Then item 482 is in state "Queued"
      And item 482's history says its claim ended because the cell's lease ran out
