@pbi-1137 @db
Feature: A CI re-run the worker asks for on a PR in review names the flaky test it proves
  Since #1065, when a CI re-run a stage asked for passes, the factory files the test the first run failed as a
  flaky-test issue in the item's repo, or comments on the open one. But the worker also re-runs failed checks itself:
  on the head of an InReview item's PR (#235) and on a merge check (#1073). When one of those re-runs passes, the
  item carries on as if CI had passed, and the test that failed the first time is forgotten.
  With this item, a re-run the worker asked for on the head of an InReview item's PR is handled as a stage's is. If
  the first run's log named a test, and no open issue labelled `flaky` in the item's repo names it, the worker files
  one, naming the test, the check, the commit, both runs' URLs and the item. If one does, it comments there with the
  new occurrence. A log that named no test files nothing, and the worker logs one line naming the check and the
  commit. Each check run is filed or commented on once at most, however many times the worker reads it. A re-run that
  fails again is a real failure: nothing is filed, and the item goes back to address as it does today.
  In every scenario, item 482's open run has PR 57 in "acme/widgets", and nothing else sends the item back: its PR
  merges cleanly with its base and no review asks for changes. GitHub, the board, the repo host, the webhook
  deliveries and the clock are fakes. Every scenario needs Postgres, which each test starts for itself, so cells and
  CI both run them.

  Background:
    Given the factory holds item 482 in state "InReview" with PR 57 in "acme/widgets"
    And the head of PR 57 is "c0ffee1"
    And PR 57 merges cleanly with its base
    And nobody has asked for changes on PR 57

  Rule: A worker re-run on a PR in review that passes files the test the first run failed as one flaky issue in the item's repo

    @ac-1
    Scenario: The poller files one flaky issue naming the test, the check, the commit, both runs and the item
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      And no open issue labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue is open
      And that flaky issue names the test "totals include VAT"
      And that flaky issue names the check "ci"
      And that flaky issue names the commit "c0ffee1"
      And that flaky issue links the first run "https://github.com/acme/widgets/actions/runs/7301"
      And that flaky issue links the re-run "https://github.com/acme/widgets/actions/runs/7311"
      And that flaky issue names the item as "#482"

    @ac-1
    Scenario: The item stays in review after its re-run passes and the flaky issue is filed
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview

    @ac-1
    Scenario: A re-run that has passed by a later poll is filed on that poll
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the worker's re-run of the check "ci" on "c0ffee1" is still running
      When the poller runs once
      Then no issue labelled "flaky" was filed in "acme/widgets"
      When the worker's re-run of the check "ci" on "c0ffee1" passes at "https://github.com/acme/widgets/actions/runs/7311"
      And the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue links the re-run "https://github.com/acme/widgets/actions/runs/7311"

    @ac-1
    Scenario: GitHub's delivery that the re-run's check suite completed files the flaky issue, with no poll
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the worker's re-run of the check "ci" on "c0ffee1" is still running
      And the poller has run once
      When the worker's re-run of the check "ci" on "c0ffee1" passes at "https://github.com/acme/widgets/actions/runs/7311"
      And GitHub delivers that a check suite completed on "c0ffee1" in "acme/widgets"
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the test "totals include VAT"
      And that flaky issue links the re-run "https://github.com/acme/widgets/actions/runs/7311"

    @ac-1
    Scenario: The flaky issue goes to the item's repo when the item lives in another repo
      Given the factory holds item 77 in state "InReview" with PR 12 in "acme/gadgets"
      And the head of PR 12 is "beef001"
      And PR 12 merges cleanly with its base
      And CI reports the check "ci" failed on "beef001" at "https://github.com/acme/gadgets/actions/runs/8201", failing the test "lists gadgets"
      And the check "ci" passes when the worker re-runs it on "beef001", at "https://github.com/acme/gadgets/actions/runs/8211"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/gadgets"
      And that flaky issue names the test "lists gadgets"
      And that flaky issue names the item as "#77"
      And no issue labelled "flaky" was filed in "acme/widgets"

    @ac-1
    Scenario: A closed flaky issue naming the test doesn't count, so a new one is filed
      Given a closed issue #890 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the test "totals include VAT"
      And issue #890 has no new comment

    @ac-1
    Scenario: When filing the flaky issue fails, the item stays in review and the worker logs that it couldn't file it
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      And the repo host refuses to file issues in "acme/widgets", answering 403 with the message "Resource not accessible by integration"
      When the poller runs once
      Then the factory holds item 482 in state "InReview"
      And item 482 has no "changes_requested" event since it came to InReview
      And the log says the flaky issue for the test "totals include VAT" couldn't be filed for item 482

  Rule: A test that already has an open flaky issue gets one comment there with the new occurrence, and no new issue

    @ac-3
    Scenario: The poller comments once on the open flaky issue naming the test, and files no new issue
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      Then issue #900 has exactly one new comment
      And no issue labelled "flaky" was filed in "acme/widgets"

    @ac-3
    Scenario: The comment names the check, the commit, both runs and the item
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      Then the new comment on issue #900 names the check "ci"
      And the new comment on issue #900 names the commit "c0ffee1"
      And the new comment on issue #900 links the first run "https://github.com/acme/widgets/actions/runs/7301"
      And the new comment on issue #900 links the re-run "https://github.com/acme/widgets/actions/runs/7311"
      And the new comment on issue #900 names the item as "#482"

    @ac-3
    Scenario: Of two tests the first run failed, the one with an open flaky issue gets a comment and the other gets a new issue
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the tests "totals include VAT" and "rounds to cents"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      Then issue #900 has exactly one new comment
      And exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the test "rounds to cents"
      And that flaky issue doesn't name the test "totals include VAT"

    @ac-3
    Scenario: An open issue naming the test without the flaky label doesn't count, so a flaky issue is filed
      Given an open issue #895 labelled "bug" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And issue #895 has no new comment

  Rule: When the first run's log named no failing test, nothing is filed and the worker logs one line naming the check and the commit

    @ac-4
    Scenario: A re-run that passes for a check whose log named no test files nothing and logs the check and the commit
      Given CI reports the check "build" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7304", naming no failing test
      And the check "build" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7314"
      When the poller runs once
      Then no issue labelled "flaky" was filed in "acme/widgets"
      And the log says exactly once that a re-run passed for a check whose first run named no failing test
      And that log line names the check "build"
      And that log line names the commit "c0ffee1"

    @ac-4
    Scenario: A log that named no test leaves an open flaky issue alone
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "build" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7304", naming no failing test
      And the check "build" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7314"
      When the poller runs once
      Then issue #900 has no new comment
      And no issue labelled "flaky" was filed in "acme/widgets"
      And the log says exactly once that a re-run passed for a check whose first run named no failing test

    @ac-4
    Scenario: Of two checks that pass on the re-run, only the one whose log named a test is filed, and the other is logged
      Given these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | build | failed | https://github.com/acme/widgets/actions/runs/7304 |                    |
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      And the check "build" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7314"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the check "ci"
      And that flaky issue doesn't name the check "build"
      And the log says exactly once that a re-run passed for a check whose first run named no failing test
      And that log line names the check "build"
      And that log line doesn't name the check "ci"

  Rule: The worker files or comments on each re-run once, however many times it reads the same check and run

    @ac-5
    Scenario: Two polls that read the same passed re-run file one issue
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      And the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue has no new comment

    @ac-5
    Scenario: Two polls that read the same passed re-run make one comment on the open flaky issue
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      And the poller runs once
      Then issue #900 has exactly one new comment
      And no issue labelled "flaky" was filed in "acme/widgets"

    @ac-5
    Scenario: A poll and a webhook delivery that read the same passed re-run file one issue
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      And GitHub delivers that a check suite completed on "c0ffee1" in "acme/widgets"
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue has no new comment

    @ac-5
    Scenario: A passed re-run read again after its flaky issue was closed files nothing new
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      When the poller runs once
      And that flaky issue is closed
      And the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"

  Rule: A worker re-run that fails again files nothing as flaky, and the item goes back to address as it does today

    @ac-6
    Scenario: A re-run that fails again sends the item back and files nothing, and only a later head's re-run that passes is filed
      Given CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" fails again when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's run resumes from "address"
      And the item's findings say CI failed on "c0ffee1"
      When item 482 comes back to InReview with the head of PR 57 at "c0ffee2"
      And CI reports the check "ci" failed on "c0ffee2" at "https://github.com/acme/widgets/actions/runs/7401", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee2", at "https://github.com/acme/widgets/actions/runs/7411"
      And the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the commit "c0ffee2"
      And that flaky issue doesn't name the commit "c0ffee1"
      And that flaky issue doesn't link "https://github.com/acme/widgets/actions/runs/7311"

    @ac-6
    Scenario: A re-run that fails again makes no comment on the open flaky issue, and a later head's re-run that passes does
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7301", failing the test "totals include VAT"
      And the check "ci" fails again when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item 482 in state "Queued"
      When item 482 comes back to InReview with the head of PR 57 at "c0ffee2"
      And CI reports the check "ci" failed on "c0ffee2" at "https://github.com/acme/widgets/actions/runs/7401", failing the test "totals include VAT"
      And the check "ci" passes when the worker re-runs it on "c0ffee2", at "https://github.com/acme/widgets/actions/runs/7411"
      And the poller runs once
      Then issue #900 has exactly one new comment
      And the new comment on issue #900 names the commit "c0ffee2"
      And no comment on issue #900 names the commit "c0ffee1"

    @ac-6
    Scenario: When one check passes on the re-run and another fails again, the item goes back and only the one that passed is filed
      Given these checks report on "c0ffee1":
        | check | status | url                                               | failing tests      |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7301 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7302 | signs in           |
      And the check "ci" passes when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7311"
      And the check "e2e" fails again when the worker re-runs it on "c0ffee1", at "https://github.com/acme/widgets/actions/runs/7312", failing the test "signs in"
      When the poller runs once
      Then the factory holds item 482 in state "Queued"
      And the item's run resumes from "address"
      And exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the test "totals include VAT"
      And no issue labelled "flaky" in "acme/widgets" names the test "signs in"

  Rule: The worker says at startup that it files flaky-test issues for the re-runs it asks for on a PR in review and on a merge check

    @ac-7
    Scenario: The worker prints one start line saying it files flaky-test issues for its own re-runs in review and on a merge check
      Given the worker's environment sets every setting it needs
      When the worker starts
      Then the worker's output since it started has exactly one line saying it files flaky-test issues for the re-runs it asks for on a PR in review and on a merge check
