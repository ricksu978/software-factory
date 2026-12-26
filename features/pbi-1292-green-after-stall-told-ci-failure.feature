@pbi-1292
Feature: A Green attempt after a stall is told which CI failure to fix, and one that changes nothing asks the owner instead of crashing
  When CI fails on the factory's own commit, the run goes back to Green, and Green's brief names each failed
  check, its URL and the tests it named (#292). Since #315, an earlier claim's CI failure counts in later
  claims too. Two gaps are left. First, when the stall check fails a Green attempt that was fixing a CI failure,
  the next Green attempt is told only about the stall, so it no longer knows which checks failed or which
  tests to fix. Second, when a new claim's Green leaves a commit an earlier claim recorded CI failing on
  unchanged, the factory tries to ask the owner about it but builds the question from this claim's failures
  only. There are none, so the attempt crashes with "Cannot read properties of undefined" when it should ask.
  With this item, the next Green attempt after a stall is told about the stall and about the CI failure it was
  fixing. A new claim whose Green leaves a failed commit unchanged moves the item to Needs input and asks the
  owner. The question names the commit, each check that failed on it with its URL, and the tests each check
  named, and counts every CI failure Green was sent to fix across the run's claims. The question asked when the
  CI failure was read in the same claim reads as it does today.
  In every scenario, item 482's run has its scenarios signed off and its PR opened by the factory on base
  "main", and CI passes on every commit unless a scenario says otherwise. The scenarios run the cell engine
  against a fake control plane, a fake agent and a fake repo host, so cells run them all.
  One scenario, tagged @db, runs the real code from end to end instead: the real stall check fails a started
  Green attempt in a real database, and the item is claimed again through the real cell API, so a fix that
  passes against the fake control plane can't still lose the CI failure in the real stall check. It runs on a
  controlled clock, with the 10-minute stall timeout. Scenarios tagged @db need Postgres, which each test starts
  for itself, so cells and CI both run them.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And CI passes on every commit unless a scenario says otherwise

  Rule: The Green attempt after a stall is told about the CI failure the stalled attempt was fixing, as well as the stall

    @ac-1
    Scenario: The next Green attempt's brief names the failed check, its URL, its failing tests and the stall
      Given in the first claim CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the tests "totals include VAT" and "rounds to the cent"
      And in the first claim Green's attempt to fix the CI failure produces no output
      And in the next claim Green's fix for the CI failure makes the commit "c0ffee2"
      And CI passes on "c0ffee2"
      And the PR reviewer finds nothing on its first review
      When the first claim's cell runs
      And the stall check fails Green's attempt to fix the CI failure
      And the next claim's cell runs from green
      Then in the next claim Green's first brief says Green's last attempt stalled
      And in the next claim Green's first brief says CI failed on "c0ffee1"
      And in the next claim Green's first brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And in the next claim Green's first brief names the tests "totals include VAT" and "rounds to the cent"

    @ac-1
    Scenario: Every check that failed is named with its own URL and tests, and a check that passed isn't
      Given in the first claim these checks report on the PR's first head "c0ffee1":
        | check | status | url                                               | failing tests      |
        | lint  | passed | https://github.com/acme/widgets/actions/runs/7200 |                    |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7201 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7202 | signs in           |
      And in the first claim Green's attempt to fix the CI failure produces no output
      And in the next claim Green's fix for the CI failure makes the commit "c0ffee2"
      And CI passes on "c0ffee2"
      And the PR reviewer finds nothing on its first review
      When the first claim's cell runs
      And the stall check fails Green's attempt to fix the CI failure
      And the next claim's cell runs from green
      Then in the next claim Green's first brief says Green's last attempt stalled
      And in the next claim Green's first brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And in the next claim Green's first brief names the check "e2e" and "https://github.com/acme/widgets/actions/runs/7202"
      And in the next claim Green's first brief names the tests "totals include VAT" and "signs in"
      And in the next claim Green's first brief doesn't name the check "lint"

    @ac-1
    Scenario: A failed check that named no failing test is still named after the stall, with its URL
      Given in the first claim CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", naming no failing test
      And in the first claim Green's attempt to fix the CI failure produces no output
      And in the next claim Green's fix for the CI failure makes the commit "c0ffee2"
      And CI passes on "c0ffee2"
      And the PR reviewer finds nothing on its first review
      When the first claim's cell runs
      And the stall check fails Green's attempt to fix the CI failure
      And the next claim's cell runs from green
      Then in the next claim Green's first brief says Green's last attempt stalled
      And in the next claim Green's first brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And in the next claim Green's first brief says CI named no failing test for the check "ci"

    @ac-1 @db
    Scenario: The real stall check keeps the CI failure, so the next claim's first Green brief names it through the real cell API
      Given item 482's run recorded CI failing on the PR's head "c0ffee1" with the check "ci" at "https://github.com/acme/widgets/actions/runs/7201", failing the tests "totals include VAT" and "rounds to the cent"
      And item 482's green attempt 1, briefed with that CI failure, was launched through the production green launch path at "2026-12-18T10:00:00Z"
      And the attempt's cell produces no output and no progress report
      When the clock reaches "2026-12-18T10:10:00Z" and the stall check runs
      And item 482 is claimed again through the cell API
      Then item 482's green attempt 1 is recorded as failed with a stall reason
      And in the next claim Green's first brief says Green's last attempt stalled
      And in the next claim Green's first brief says CI failed on "c0ffee1"
      And in the next claim Green's first brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And in the next claim Green's first brief names the tests "totals include VAT" and "rounds to the cent"

  Rule: A new claim whose Green leaves a commit an earlier claim recorded CI failing on unchanged asks the owner, naming the commit, each failed check with its URL, and its tests

    @ac-2
    Scenario: Green leaving the earlier claim's failed commit unchanged after a stall moves the item to Needs input without crashing
      Given in the first claim CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And in the first claim Green's attempt to fix the CI failure produces no output
      And in the next claim Green's fix for the CI failure makes no commit
      When the first claim's cell runs
      And the stall check fails Green's attempt to fix the CI failure
      And the next claim's cell runs from green
      Then the item moves to NeedsInput
      And the item doesn't move to Failed
      And no attempt in the run has a message holding "Cannot read properties of undefined"

    @ac-2
    Scenario: Green leaving a commit an earlier claim recorded CI failing on unchanged asks instead of crashing
      Given an earlier claim of the run recorded CI failing on the commit "c0ffee1" with the check "ci" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And the next claim starts on the commit "c0ffee1"
      And in the next claim Green's fix for the CI failure makes no commit
      When the next claim's cell runs from green
      Then the item moves to NeedsInput
      And the owner is asked exactly 1 question
      And no attempt in the run has a message holding "Cannot read properties of undefined"

    @ac-3
    Scenario: The question names the commit, the failed check, its URL and the tests it named
      Given in the first claim CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the tests "totals include VAT" and "rounds to the cent"
      And in the first claim Green's attempt to fix the CI failure produces no output
      And in the next claim Green's fix for the CI failure makes no commit
      When the first claim's cell runs
      And the stall check fails Green's attempt to fix the CI failure
      And the next claim's cell runs from green
      Then the next claim ended on the question saying the factory gave up fixing CI on "c0ffee1"
      And the question names the commit "c0ffee1"
      And the question names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And the question names the tests "totals include VAT" and "rounds to the cent"

    @ac-3
    Scenario: The question names every check that failed on the commit with its own URL and tests, and no check that passed
      Given an earlier claim of the run recorded these checks on the commit "c0ffee1":
        | check | status | url                                               | failing tests      |
        | lint  | passed | https://github.com/acme/widgets/actions/runs/7200 |                    |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7201 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7202 | signs in           |
      And the next claim starts on the commit "c0ffee1"
      And in the next claim Green's fix for the CI failure makes no commit
      When the next claim's cell runs from green
      Then the item moves to NeedsInput
      And the question names the commit "c0ffee1"
      And the question names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And the question names the check "e2e" and "https://github.com/acme/widgets/actions/runs/7202"
      And the question says the check "ci" named the test "totals include VAT"
      And the question says the check "e2e" named the test "signs in"
      And the question doesn't name the check "lint"

    @ac-3
    Scenario: A failed check that named no failing test is named in the question with its URL
      Given an earlier claim of the run recorded CI failing on the commit "c0ffee1" with the check "ci" at "https://github.com/acme/widgets/actions/runs/7201", naming no failing test
      And the next claim starts on the commit "c0ffee1"
      And in the next claim Green's fix for the CI failure makes no commit
      When the next claim's cell runs from green
      Then the item moves to NeedsInput
      And the question names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And the question says CI named no failing test for the check "ci"

  Rule: The question counts every CI failure Green was sent to fix across the run's claims

    @ac-4
    Scenario: Failures recorded on two commits in earlier claims are both named, and Green tried twice
      Given the run's first claim recorded CI failing on the commit "c0ffee1" with the check "ci" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And the run's second claim recorded CI failing on the commit "c0ffee2" with the check "ci" at "https://github.com/acme/widgets/actions/runs/7202", failing the test "rounds to the cent"
      And the next claim starts on the commit "c0ffee2"
      And in the next claim Green's fix for the CI failure makes no commit
      When the next claim's cell runs from green
      Then the item moves to NeedsInput
      And no attempt in the run has a message holding "Cannot read properties of undefined"
      And the question names the commits "c0ffee1" and "c0ffee2" that CI failed on
      And the question says Green tried to fix the CI failure 2 times
      And the question says Green's last attempt left "c0ffee2" unchanged
      And the question names the check "ci" and "https://github.com/acme/widgets/actions/runs/7202"
      And the question names the test "rounds to the cent"

  Rule: The question asked after a CI failure read in the same claim reads as it does today

    @ac-5 @regression
    Scenario: Green leaving a commit CI failed on in the same claim unchanged asks today's question, word for word
      Given CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And Green's fix for the CI failure makes no commit
      When the cell runs
      Then the item moves to NeedsInput
      And the owner is asked exactly 1 question
      And the question reads:
        """
        CI failed on the factory's own commit c0ffee1, and the factory gave up fixing it.

        Green tried to fix the CI failure 1 time, on the commit c0ffee1 that CI failed on.

        Green's last attempt left c0ffee1 unchanged, so CI has nothing new to judge.

        The checks that failed on c0ffee1:
        - `ci`: https://github.com/acme/widgets/actions/runs/7201. Failing tests: "totals include VAT".

        Fix the cause on the branch, or say what the factory should do, then answer this question, and Green runs again.
        """

    @ac-5 @regression
    Scenario: Two failures in the same claim still say Green tried twice and name both commits
      Given CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And Green's fix makes the commit "c0ffee2"
      And CI reports the check "ci" failed on "c0ffee2" at "https://github.com/acme/widgets/actions/runs/7202", failing the test "totals include VAT"
      And Green's next fix for the CI failure makes no commit
      When the cell runs
      Then the item moves to NeedsInput
      And the question says Green tried to fix the CI failure 2 times
      And the question names the commits "c0ffee1" and "c0ffee2" that CI failed on
      And the question says Green's last attempt left "c0ffee2" unchanged
      And the question names the check "ci" and "https://github.com/acme/widgets/actions/runs/7202"
