@pbi-618 @db
Feature: The bug item for a red main in review goes back to address when its CI fails the tests main fails
  When a merge breaks main, the factory records the break and files a bug item for it (#255). The break stands
  until CI passes on a later main commit. The poller reads CI on the head of each InReview item's PR, and a failure
  there sends the item back to address (#235). A failure whose failing tests the default branch's head fails too
  is the base's, not the item's, so today it never sends the item back: the item stays In review and the failing
  check holds the merge. For the bug item that's wrong. Its PR is meant to make those very tests pass, so a PR
  that still fails the tests main fails hasn't fixed main, and the bug item sits In review while main stays red.
  With this item, while a break stands, CI on the head of its bug item's PR that fails tests the default branch's
  head fails too sends the bug item back to address. The findings address gets are the failure detail, as for any
  CI failure on an InReview item's head: the commit CI failed on, each failed check with its URL, and the failing
  tests. Every other InReview item keeps today's behaviour: a failure that main's head shares leaves it In review,
  and the failing check holds the merge.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. GitHub, the board
  and CI are fakes. The repo is "acme/widgets" and its main branch is "main". Item 480's merge commit "m3rg001" is
  the one that broke main, and "BUG" is the bug item the factory filed for that break. Nothing else sends an item
  back: each PR merges cleanly with its base and no review asks for changes.

  Background:
    Given item 480 merged into "main" as commit "m3rg001"
    And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
    And the head of "main" is "m3rg001"
    And CI failed the check "test" on "m3rg001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "totals include VAT"

  Rule: While a break stands, a CI failure on its bug item's PR head sends the bug item back to address, even when main's head fails the same tests

    @ac-1
    Scenario: The bug item's PR head fails the test main fails, and the bug item goes back to address
      Given the factory holds item "BUG" in state "InReview" with PR 61 in "acme/widgets"
      And the head of PR 61 is "b0gf1x1"
      And CI reports the check "test" failed on "b0gf1x1" at "https://github.com/acme/widgets/actions/runs/7601", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item "BUG" in state "Queued"
      And item "BUG"'s run resumes from "address"
      And item "BUG"'s "changes_requested" event names CI failing on "b0gf1x1" as its cause

    @ac-1
    Scenario: The bug item's findings name the commit, the failed check, its URL and the failing test
      Given the factory holds item "BUG" in state "InReview" with PR 61 in "acme/widgets"
      And the head of PR 61 is "b0gf1x1"
      And CI reports the check "test" failed on "b0gf1x1" at "https://github.com/acme/widgets/actions/runs/7601", failing the test "totals include VAT"
      When the poller runs once
      Then item "BUG"'s findings say CI failed on "b0gf1x1"
      And item "BUG"'s findings name the check "test" and "https://github.com/acme/widgets/actions/runs/7601"
      And item "BUG"'s findings name the test "totals include VAT"

    @ac-1
    Scenario: Every failed check on the bug item's head is named with its own URL, and a check that passed isn't
      Given the factory holds item "BUG" in state "InReview" with PR 61 in "acme/widgets"
      And the head of PR 61 is "b0gf1x1"
      And these checks report on "m3rg001":
        | check | status | url                                               | failing tests      |
        | lint  | passed | https://github.com/acme/widgets/actions/runs/7000 |                    |
        | test  | failed | https://github.com/acme/widgets/actions/runs/7001 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7002 | signs in           |
      And these checks report on "b0gf1x1":
        | check | status | url                                               | failing tests      |
        | lint  | passed | https://github.com/acme/widgets/actions/runs/7600 |                    |
        | test  | failed | https://github.com/acme/widgets/actions/runs/7601 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7602 | signs in           |
      When the poller runs once
      Then the factory holds item "BUG" in state "Queued"
      And item "BUG"'s findings name the check "test" and "https://github.com/acme/widgets/actions/runs/7601"
      And item "BUG"'s findings name the check "e2e" and "https://github.com/acme/widgets/actions/runs/7602"
      And item "BUG"'s findings name the tests "totals include VAT" and "signs in"
      And item "BUG"'s findings don't name the check "lint"

    @ac-1
    Scenario: The bug item goes back when main's head is a later commit that still fails the same test
      Given commit "n3xt001" lands on "main" after commit "m3rg001"
      And CI failed the check "test" on "n3xt001" at "https://github.com/acme/widgets/actions/runs/7011", failing the test "totals include VAT"
      And the factory holds item "BUG" in state "InReview" with PR 61 in "acme/widgets"
      And the head of PR 61 is "b0gf1x1"
      And CI reports the check "test" failed on "b0gf1x1" at "https://github.com/acme/widgets/actions/runs/7601", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item "BUG" in state "Queued"
      And item "BUG"'s run resumes from "address"
      And item "BUG"'s findings say CI failed on "b0gf1x1"

    @ac-1
    Scenario: Two polls of the same failed head send the bug item back once
      Given the factory holds item "BUG" in state "InReview" with PR 61 in "acme/widgets"
      And the head of PR 61 is "b0gf1x1"
      And CI reports the check "test" failed on "b0gf1x1" at "https://github.com/acme/widgets/actions/runs/7601", failing the test "totals include VAT"
      When the poller runs once
      And the poller runs once
      Then the factory holds item "BUG" in state "Queued"
      And item "BUG" has exactly 1 "changes_requested" event since it came to InReview

    @ac-1
    Scenario: With the bug item and another item both in review and failing main's test, only the bug item goes back
      Given the factory holds item "BUG" in state "InReview" with PR 61 in "acme/widgets"
      And the head of PR 61 is "b0gf1x1"
      And CI reports the check "test" failed on "b0gf1x1" at "https://github.com/acme/widgets/actions/runs/7601", failing the test "totals include VAT"
      And the factory holds item 482 in state "InReview" with PR 57 in "acme/widgets"
      And the head of PR 57 is "c0ffee1"
      And CI reports the check "test" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item "BUG" in state "Queued"
      And item "BUG"'s run resumes from "address"
      And the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview

  Rule: An item that isn't a standing break's bug item stays In review when its PR head fails only tests main's head fails too, and the failing check holds the merge

    @ac-2 @regression
    Scenario: An ordinary item whose PR head fails only main's failing test stays In review, and its PR isn't merged
      Given the factory holds item 482 in state "InReview" with PR 57 in "acme/widgets"
      And the head of PR 57 is "c0ffee1"
      And "octo" is an allowlisted user
      And "octo" has approved PR 57
      And CI reports the check "test" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview
      And the factory hasn't merged PR 57

    @ac-2 @regression
    Scenario: An item with the "bug" label that isn't the break's bug item stays In review when its head fails only main's failing test
      Given the factory holds item 483 in state "InReview" with PR 58 in "acme/widgets", and item 483 carries the "bug" label
      And the head of PR 58 is "beef001"
      And CI reports the check "test" failed on "beef001" at "https://github.com/acme/widgets/actions/runs/7401", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item 483 in state "InReview"
      And item 483 has no "changes_requested" event since it came to InReview

    @ac-2 @regression
    Scenario: An ordinary item whose head fails several checks, each of whose tests main's head fails too, stays In review
      Given the factory holds item 482 in state "InReview" with PR 57 in "acme/widgets"
      And the head of PR 57 is "c0ffee1"
      And these checks report on "m3rg001":
        | check | status | url                                               | failing tests      |
        | test  | failed | https://github.com/acme/widgets/actions/runs/7001 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7002 | signs in           |
      And these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | test  | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7302 | signs in           |
      When the poller runs once
      Then the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview
