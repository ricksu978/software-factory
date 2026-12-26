@pbi-1137 @db
Feature: A merge check re-run the worker asks for names the flaky test it proves
  For a PR behind its base, the poller has GitHub run the repo's merge check on the merge of the PR's head and the
  base's tip (#1073). A merge check that fails is re-run once, and if the re-run passes the poller merges the PR. The
  test that failed the first time is forgotten, so a flaky test fails merge checks again and again.
  With this item, a merge check re-run that passes is handled as a stage's re-run is since #1065. If the first run's
  log named a test, and no open issue labelled `flaky` in the item's repo names it, the worker files one, naming the
  test, the check, the merge commit, both runs' URLs and the item, and the PR still merges. If one does, it comments
  there with the new occurrence. A log that named no test files nothing, and the worker logs one line naming the check
  and the merge commit. Each check run is filed or commented on once at most. A re-run that fails again files nothing,
  and the item goes back to Queued as it does today.
  In every scenario the repo is "acme/widgets", the PR's base is "main" and "kim" is an allowlisted user. The repo
  host (GitHub), the board and the clock are fakes. Every scenario needs Postgres, which each test starts for itself,
  so cells and CI both run them.

  Background:
    Given "kim" is an allowlisted user
    And the factory holds item 482 "Retry uploads" in state "InReview" whose open run has PR 57 in "acme/widgets"
    And PR 57's head is commit "c0ffee1"
    And "kim" has approved PR 57
    And every required check on PR 57 has passed
    And PR 57's Definition of Done leaves no line for the person who merges
    And GitHub reports PR 57 as "clean"
    And GitHub would merge PR 57 as commit "abc123"
    And the repo's config names the merge check "merge-check"
    And the tip of "main" is commit "b4se002"
    And PR 57's head doesn't hold commit "b4se002" of "main"
    And the factory has pushed commit "m3rg002", the merge of "c0ffee1" into "b4se002", to the branch "merge-check/pr-57"

  Rule: A merge check re-run that passes files the test the first run failed as one flaky issue, and the PR merges

    @ac-2
    Scenario: The poller files one flaky issue naming the test, the check, the merge commit, both runs and the item
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      And no open issue labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue is open
      And that flaky issue names the test "totals include VAT"
      And that flaky issue names the check "merge-check"
      And that flaky issue names the commit "m3rg002"
      And that flaky issue links the first run "https://github.com/acme/widgets/actions/runs/9101"
      And that flaky issue links the re-run "https://github.com/acme/widgets/actions/runs/9111"
      And that flaky issue names the item as "#482"

    @ac-2
    Scenario: The PR merges on the poll that files the flaky issue
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And the factory has merged PR 57 with a squash merge
      And the factory holds item 482 in state "Accepted"
      And the branch "merge-check/pr-57" no longer exists on GitHub

    @ac-2
    Scenario: A merge check re-run that has passed by a later poll is filed on that poll, and the PR merges then
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub is still running
      When the poller runs once
      Then no issue labelled "flaky" was filed in "acme/widgets"
      And the factory hasn't merged PR 57
      When its one re-run on GitHub passes at "https://github.com/acme/widgets/actions/runs/9111"
      And the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue links the re-run "https://github.com/acme/widgets/actions/runs/9111"
      And the factory has merged PR 57 with a squash merge

    @ac-2
    Scenario: When filing the flaky issue fails, the PR still merges and the worker logs that it couldn't file it
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      And the repo host refuses to file issues in "acme/widgets", answering 403 with the message "Resource not accessible by integration"
      When the poller runs once
      Then the factory has merged PR 57 with a squash merge
      And the factory holds item 482 in state "Accepted"
      And the log says the flaky issue for the test "totals include VAT" couldn't be filed for item 482

  Rule: A test that already has an open flaky issue gets one comment there with the new merge check occurrence, and no new issue

    @ac-3
    Scenario: The poller comments once on the open flaky issue naming the test, files no new issue, and merges the PR
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      When the poller runs once
      Then issue #900 has exactly one new comment
      And no issue labelled "flaky" was filed in "acme/widgets"
      And the factory has merged PR 57 with a squash merge

    @ac-3
    Scenario: The comment names the merge check, the merge commit, both runs and the item
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      When the poller runs once
      Then the new comment on issue #900 names the check "merge-check"
      And the new comment on issue #900 names the commit "m3rg002"
      And the new comment on issue #900 links the first run "https://github.com/acme/widgets/actions/runs/9101"
      And the new comment on issue #900 links the re-run "https://github.com/acme/widgets/actions/runs/9111"
      And the new comment on issue #900 names the item as "#482"

    @ac-3
    Scenario: A closed flaky issue naming the test doesn't count, so a new one is filed
      Given a closed issue #890 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      When the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And issue #890 has no new comment

  Rule: When the merge check's first log named no failing test, nothing is filed and the worker logs one line naming the check and the merge commit

    @ac-4
    Scenario: A merge check re-run that passes after a log naming no test files nothing, logs the check and the commit, and merges the PR
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", naming no failing test
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      When the poller runs once
      Then no issue labelled "flaky" was filed in "acme/widgets"
      And the log says exactly once that a re-run passed for a check whose first run named no failing test
      And that log line names the check "merge-check"
      And that log line names the commit "m3rg002"
      And the factory has merged PR 57 with a squash merge

  Rule: The worker files or comments on each merge check re-run once, however many times it reads the same check and run

    @ac-5
    Scenario: A merge that GitHub refuses once leaves the PR to the next poll, which files no second issue
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      And GitHub refuses the first merge of PR 57, answering 405 with the message "Base branch was modified"
      When the poller runs once
      Then the factory hasn't merged PR 57
      When the poller runs once
      Then the factory has merged PR 57 with a squash merge
      And exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue has no new comment

    @ac-5
    Scenario: A merge that GitHub refuses once leaves the PR to the next poll, which makes no second comment
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9111"
      And GitHub refuses the first merge of PR 57, answering 405 with the message "Base branch was modified"
      When the poller runs once
      And the poller runs once
      Then issue #900 has exactly one new comment
      And no issue labelled "flaky" was filed in "acme/widgets"

  Rule: A merge check re-run that fails again files nothing as flaky, and the item goes back to Queued as it does today

    @ac-6
    Scenario: A merge check that fails again files nothing, and only a later merge check whose re-run passes is filed
      Given the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has failed at "https://github.com/acme/widgets/actions/runs/9111", failing the test "totals include VAT"
      When the poller runs once
      Then the factory hasn't merged PR 57
      And the factory holds item 482 in state "Queued"
      When item 482 comes back to InReview with PR 57's head at commit "c0ffee2"
      And the factory has pushed commit "m3rg003", the merge of "c0ffee2" into "b4se002", to the branch "merge-check/pr-57"
      And the check "merge-check" has failed on commit "m3rg003" at "https://github.com/acme/widgets/actions/runs/9201", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9211"
      And the poller runs once
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the commit "m3rg003"
      And that flaky issue doesn't name the commit "m3rg002"
      And that flaky issue doesn't link "https://github.com/acme/widgets/actions/runs/9111"

    @ac-6
    Scenario: A merge check that fails again makes no comment on the open flaky issue, and a later one whose re-run passes does
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "totals include VAT"
      And the check "merge-check" has failed on commit "m3rg002" at "https://github.com/acme/widgets/actions/runs/9101", failing the test "totals include VAT"
      And its one re-run on GitHub has failed at "https://github.com/acme/widgets/actions/runs/9111", failing the test "totals include VAT"
      When the poller runs once
      Then the factory holds item 482 in state "Queued"
      When item 482 comes back to InReview with PR 57's head at commit "c0ffee2"
      And the factory has pushed commit "m3rg003", the merge of "c0ffee2" into "b4se002", to the branch "merge-check/pr-57"
      And the check "merge-check" has failed on commit "m3rg003" at "https://github.com/acme/widgets/actions/runs/9201", failing the test "totals include VAT"
      And its one re-run on GitHub has passed at "https://github.com/acme/widgets/actions/runs/9211"
      And the poller runs once
      Then issue #900 has exactly one new comment
      And the new comment on issue #900 names the commit "m3rg003"
      And no comment on issue #900 names the commit "m3rg002"
