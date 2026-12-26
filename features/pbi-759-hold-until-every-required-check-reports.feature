@pbi-759 @db
Feature: The factory holds an item back until every required check on its commit has reported, so a fast check passing first doesn't start a cell that finds CI running
  Each time the scheduler ticks and each time the Floor loads, the factory works out which Queued items wait on CI.
  It holds back an item while CI on the commit its stage pushed is still running. When that commit has no checks
  yet, it holds the item back for NONE_AFTER_MS (10 minutes) from when the item's stage began waiting, and then
  lets it go.
  Today a fast check that has passed counts as CI on the commit, even while a required check has no check run on it
  yet. In this repo `lint` finishes in seconds, and the `ci` check run appears some time after it. In that gap the
  factory reads the commit as passed and lets the item be claimed. The cell it starts finds CI still running and
  ends its claim again, so a slot and a cell were spent for nothing.
  With this item, a required check with no check run on the commit yet counts as CI not having reported. Within
  NONE_AFTER_MS of when the item began waiting, the item is held back, as for a commit with no checks at all. Past
  NONE_AFTER_MS, it isn't held back, as for a commit with no checks today. A commit where every required check has
  passed, or where a required check is still running, is held back or not as it is today.
  NONE_AFTER_MS lets an item go only when no check on the commit is still running. Since #1098 split CI across four
  machines, the `ci` check run appears only after the jobs "tests (1)" to "tests (4)" have all finished. So for about
  20 minutes after each push `lint` has passed, the tests jobs are running and `ci` has no check run yet. In that time
  the item is held back however long it has waited, because a check on the commit is still running.
  A "required check" is one the repo requires to pass on a commit before it merges. In these scenarios the repo
  requires the check "ci" and doesn't require the check "lint". An item "waits on CI" when it is Queued and its stage
  ended its claim while CI on the commit it pushed was still running. An item the factory holds back is one the
  scheduler passes over and the Floor shows as waiting on CI. Every scenario needs Postgres, which each test starts
  for itself. The board, the repo host, CI and the cells are fakes. Each item waits in the repo "acme/shop".

  Background:
    Given the control plane is running with a fake board
    And the repo "acme/shop" requires the check "ci"

  Rule: Within NONE_AFTER_MS of when the item began waiting, a required check with no check run yet holds the item back, even when another check has passed

    @ac-1
    Scenario: Lint passed and ci has no check run yet, 1 minute into the wait, so the item is held back
      Given item 759 waits on CI on the commit "c0ffee1", and began waiting 1 minute ago
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back exactly item 759

    @ac-1
    Scenario: Lint passed and ci has no check run yet, just inside NONE_AFTER_MS, so the item is still held back
      Given item 759 waits on CI on the commit "c0ffee1", and began waiting 9 minutes ago
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back exactly item 759

    @ac-1
    Scenario: Two items on the same commit are judged each on its own wait
      Given item 701 waits on CI on the commit "c0ffee1", and began waiting 5 minutes ago
      And item 702 waits on CI on the commit "c0ffee1", and began waiting 15 minutes ago
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back exactly item 701

    @ac-1
    Scenario: The scheduler starts no cell for an item whose ci check hasn't reported yet, and claims the next item instead
      Given the factory has 1 WIP slot
      And item "A" waits on CI on the commit "c0ffee1", began waiting 2 minutes ago, and is first in the claim order
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      And item "B" is new and Queued, and comes after item "A"
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"
      And exactly one cell has started, for item "B"

    @ac-1
    Scenario: The Floor shows the item as waiting on CI while its ci check hasn't reported yet
      Given the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And item 759 waits on CI on the commit "c0ffee1", and began waiting 2 minutes ago
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When "octo" opens the Floor
      Then item 759's row in "Production Line" says it is waiting on CI

  Rule: Past NONE_AFTER_MS with the required check still absent, the item isn't held back, as for a commit with no checks today

    @ac-2 @regression
    Scenario: Lint passed and ci still has no check run 11 minutes into the wait, so the item isn't held back
      Given item 759 waits on CI on the commit "c0ffee1", and began waiting 11 minutes ago
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back no item

    @ac-2 @regression
    Scenario: The scheduler claims the item once NONE_AFTER_MS has passed with ci still absent
      Given the factory has 1 WIP slot
      And item "A" waits on CI on the commit "c0ffee1", began waiting 11 minutes ago, and is first in the claim order
      And the check "lint" passed on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When the scheduler ticks once
      Then item "A" is "InProgress"

    @ac-2 @regression
    Scenario: A commit with no checks at all is let go past NONE_AFTER_MS, the same as one where only lint has reported
      Given item 701 waits on CI on the commit "c0ffee1", and began waiting 11 minutes ago
      And "c0ffee1" has no checks yet
      And item 702 waits on CI on the commit "c0ffee2", and began waiting 11 minutes ago
      And the check "lint" passed on "c0ffee2"
      And the repo host lists no check run for "ci" on "c0ffee2"
      When the factory works out which items wait on CI
      Then it holds back no item

  Rule: Once every required check has passed, the item isn't held back

    @ac-3 @regression
    Scenario: Lint and ci have both passed, 1 minute into the wait, so the item isn't held back
      Given item 759 waits on CI on the commit "c0ffee1", and began waiting 1 minute ago
      And the check "lint" passed on "c0ffee1"
      And the check "ci" passed on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back no item

    @ac-3 @regression
    Scenario: The scheduler claims the item once lint and ci have both passed
      Given the factory has 1 WIP slot
      And item "A" waits on CI on the commit "c0ffee1", began waiting 1 minute ago, and is first in the claim order
      And the check "lint" passed on "c0ffee1"
      And the check "ci" passed on "c0ffee1"
      When the scheduler ticks once
      Then item "A" is "InProgress"

  Rule: While a required check is in progress, the item is held back, as today

    @ac-4 @regression
    Scenario: Lint passed and ci is in progress, so the item is held back
      Given item 759 waits on CI on the commit "c0ffee1", and began waiting 1 minute ago
      And the check "lint" passed on "c0ffee1"
      And the check "ci" is still running on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back exactly item 759

    @ac-4 @regression
    Scenario: The scheduler passes over the item while ci is in progress after lint passed
      Given the factory has 1 WIP slot
      And item "A" waits on CI on the commit "c0ffee1", began waiting 1 minute ago, and is first in the claim order
      And the check "lint" passed on "c0ffee1"
      And the check "ci" is still running on "c0ffee1"
      And item "B" is new and Queued, and comes after item "A"
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"
      And exactly one cell has started, for item "B"

    @ac-4 @regression
    Scenario: Lint passed, tests (1) is still running and ci has no check run 15 minutes into the wait, so the item is held back
      Given item 759 waits on CI on the commit "c0ffee1", and began waiting 15 minutes ago
      And the check "lint" passed on "c0ffee1"
      And the check "tests (1)" is still running on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back exactly item 759

    @ac-4 @regression
    Scenario: The scheduler passes over an item whose tests are still running past NONE_AFTER_MS before ci has a check run, and claims the next item
      Given the factory has 1 WIP slot
      And item "A" waits on CI on the commit "c0ffee1", began waiting 15 minutes ago, and is first in the claim order
      And the check "lint" passed on "c0ffee1"
      And the check "tests (1)" is still running on "c0ffee1"
      And the repo host lists no check run for "ci" on "c0ffee1"
      And item "B" is new and Queued, and comes after item "A"
      When the scheduler ticks once
      Then item "A" is "Queued"
      And item "B" is "InProgress"
      And exactly one cell has started, for item "B"
