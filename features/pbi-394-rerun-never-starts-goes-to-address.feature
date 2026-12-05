@pbi-394 @db
Feature: An InReview item whose CI re-run never starts goes to address after a deadline
  When CI fails on the head of an InReview item's PR, the poller re-runs the failed checks once before it
  sends the item back to address (PBI 233, PBI 235). It then waits until GitHub shows a new run of each
  re-run check. Sometimes GitHub accepts the re-run and never starts it, so the check goes on showing the
  old failed run. Today the poller waits for that new run with no end, and the item sits in InReview with
  a red PR until a person notices.
  With this item, the wait for a re-run has a deadline, counted from when the factory asked GitHub for the
  re-run. When GitHub still shows no new run of a re-run check once the deadline has passed, the next poll
  moves the item to Queued, and its run resumes at address. The findings address gets are the failure
  detail, as PBI 235 gives it: the commit, each failed check with its URL, and the failing tests. The log
  says the re-run never showed, naming the item, the commit and each check that never showed a re-run.
  A re-run that GitHub shows before the deadline is waited for as it is today. If it finishes green, the
  item stays in InReview. If it fails, the item goes back to address with the re-run's failure.
  This item doesn't set how long the deadline is. "The re-run deadline" in these scenarios is whatever
  length the build chooses.
  In every scenario, item 482's open run has PR 57 in "acme/widgets", and nothing else sends the item back.
  Its PR merges cleanly with its base, no review asks for changes, and the base commit passes CI. GitHub,
  the board, the repo host and the clock are fakes. The clock moves only when a scenario moves it, so no
  scenario waits for the deadline. Every scenario needs Postgres, which each test starts for itself, so
  cells and CI both run them.

  Background:
    Given the factory holds item 482 in state "InReview" with PR 57 in "acme/widgets"
    And the head of PR 57 is "c0ffee1"
    And PR 57 merges cleanly with its base
    And nobody has asked for changes on PR 57

  Rule: When GitHub shows no new run of a re-run check once the deadline has passed, the next poll sends the item back to address with the failure detail

    @ac-1
    Scenario: A re-run that never starts sends the item back to address once the deadline has passed
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      Then the factory re-ran the check "ci" on "c0ffee1" 1 time
      And the factory holds item 482 in state "InReview"
      When the re-run deadline passes
      And the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's run resumes from "address"

    @ac-1
    Scenario: The findings name the commit, the check that never re-ran, its URL and the failing test
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's findings say CI failed on "c0ffee1"
      And the item's findings name the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"
      And the item's findings name the test "totals include VAT"
      And the item's "changes_requested" event names CI failing on "c0ffee1" as its cause

    @ac-1
    Scenario: Before the deadline a re-run that hasn't shown is still waited for, and the poll after the deadline sends the item back
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      And the clock moves to 1 minute before the re-run deadline
      And the poller runs once
      Then the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview
      When the re-run deadline passes
      And the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's run resumes from "address"

    @ac-1
    Scenario: The factory doesn't ask for a second re-run when the first never started
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the factory re-ran the check "ci" on "c0ffee1" 1 time
      And the factory holds item 482 in state "Queued"

    @ac-1
    Scenario: Every failed check whose re-run never started is named with its own URL, and a check that passed isn't
      Given these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | lint  | passed | https://github.com/acme/widgets/actions/runs/7300 |                    |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7302 | signs in           |
      And GitHub accepts a re-run of the checks "ci" and "e2e" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's findings name the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"
      And the item's findings name the check "e2e" and "https://github.com/acme/widgets/actions/runs/7302"
      And the item's findings name the tests "totals include VAT" and "signs in"
      And the item's findings don't name the check "lint"

    @ac-1
    Scenario: When one check's re-run passed and the other's never started, only the one that never re-ran goes to address
      Given these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7302 | signs in           |
      And the check "ci" passes when it is re-run on "c0ffee1"
      And GitHub accepts a re-run of the check "e2e" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's run resumes from "address"
      And the item's findings name the check "e2e" and "https://github.com/acme/widgets/actions/runs/7302"
      And the item's findings name the test "signs in"
      And the item's findings don't name the check "ci"

    @ac-1
    Scenario: Two polls after the deadline send the item back once
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      And the poller runs once
      Then the factory holds item 482 in state "Queued"
      And item 482 has exactly 1 "changes_requested" event since it came to InReview

    @ac-1
    Scenario: The deadline counts from the re-run a cell already asked for on the head
      Given the open-pr stage of item 482's run re-ran the check "ci" on "c0ffee1"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub never started the re-run of the check "ci" on "c0ffee1"
      When the re-run deadline passes
      And the poller runs once
      Then the factory re-ran the check "ci" on "c0ffee1" 1 time
      And the factory holds item 482 in state "Queued"
      And the item's run resumes from "address"
      And the item's findings name the check "ci" and "https://github.com/acme/widgets/actions/runs/7301"

  Rule: A re-run that finishes green before the deadline leaves the item in review, as today

    @ac-2 @regression
    Scenario: A re-run that finishes green before the deadline leaves the item in review
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when it is re-run on "c0ffee1"
      When the poller runs once
      And the clock moves to 1 minute before the re-run deadline
      And the poller runs once
      Then the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview

    @ac-2 @regression
    Scenario: A re-run that finished green before the deadline still leaves the item in review once the deadline has passed
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" is still running on its first 2 reads after it is re-run on "c0ffee1", then passes
      When the poller runs once
      And the poller runs once
      And the poller runs once
      And the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the factory re-ran the check "ci" on "c0ffee1" 1 time
      And the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview

    @ac-2 @regression
    Scenario: Every re-run check finishing green before the deadline leaves the item in review
      Given these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | lint  | passed | https://github.com/acme/widgets/actions/runs/7300 |                    |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7302 | signs in           |
      And the checks "ci" and "e2e" pass when they are re-run on "c0ffee1"
      When the poller runs once
      And the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview

  Rule: When the deadline passes, the log names the item, the commit and each check that never showed a re-run

    @ac-3
    Scenario: The log names the item, the commit and the check whose re-run never showed
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the log says a re-run never showed for item 482
      And that log line names the commit "c0ffee1"
      And that log line names the check "ci"

    @ac-3
    Scenario: The log names every check whose re-run never showed, and none whose re-run did
      Given these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7302 | signs in           |
        | unit  | failed | https://github.com/acme/widgets/actions/runs/7303 | reads the board    |
      And the check "unit" passes when it is re-run on "c0ffee1"
      And GitHub accepts a re-run of the checks "ci" and "e2e" on "c0ffee1" but never starts it
      When the poller runs once
      And the re-run deadline passes
      And the poller runs once
      Then the log says a re-run never showed for item 482
      And that log line names the commit "c0ffee1"
      And that log line names the checks "ci" and "e2e"
      And that log line doesn't name the check "unit"

    @ac-3
    Scenario: The log says nothing of a re-run that never showed until the deadline passes, and then says it once
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And GitHub accepts a re-run of the check "ci" on "c0ffee1" but never starts it
      When the poller runs once
      And the clock moves to 1 minute before the re-run deadline
      And the poller runs once
      Then the log doesn't say a re-run never showed for item 482
      When the re-run deadline passes
      And the poller runs once
      And the poller runs once
      Then the log says exactly once that a re-run never showed for item 482
