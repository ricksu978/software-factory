@pbi-420
Feature: A CI re-run that GitHub refuses says GitHub's status and request, so its reason is never empty
  Before a red CI is charged to an attempt, the factory asks GitHub to re-run the failed checks once (PBI 233).
  When GitHub refuses, the check's failure stands, and the stage's note says the check couldn't be re-run and why.
  Today "why" is only the first line of GitHub's error message. GitHub sometimes refuses with an empty message, as
  a 403 for a missing permission can, and then the note gives no reason at all, so nobody can tell what went wrong.
  With this item, the reason for a refused re-run always names the HTTP status GitHub answered. When GitHub's
  message is empty, the reason also names the request GitHub refused. When the message has text, the reason holds
  its first line that has text in it. The stage's note and the question the item shows if it then goes to
  NeedsInput both carry that reason. The cell API also logs one line for each re-run the repo host refused,
  naming the run, the commit, the check and the reason. A re-run GitHub accepts is recorded and reported as today.
  In every scenario, item 482's run is in "acme/widgets", and "c0ffee1" is a commit on the run's own branch.
  "ci" is a GitHub Actions check of workflow run 7201, and "lint-bot" is a check from another app.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. The rest
  run the cell engine against a fake control plane, a fake agent and a fake repo host, so cells run them all.

  Rule: When GitHub refuses a re-run with an empty message, the reason names the HTTP status and the request GitHub refused

    Background:
      Given a cell of item 482's run waiting on CI for "c0ffee1"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"

    @ac-1 @db
    Scenario: GitHub refuses to re-run a workflow's failed jobs with a 403 and no message
      Given GitHub answers 403 with an empty message when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the cell API re-runs no check
      And the reason the cell API gives for "ci" is "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-1 @db
    Scenario: A message of only blank lines and spaces counts as no message
      Given GitHub answers 403 with the message "  \n   \n" when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the reason the cell API gives for "ci" is "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-1 @db
    Scenario: A check from another app that GitHub won't re-request names the re-request in its reason
      Given CI reports the check "lint-bot" failed on "c0ffee1" at "https://github.com/acme/widgets/runs/9100"
      And "lint-bot" is a check from another app, not from GitHub Actions
      And GitHub answers 403 with an empty message when asked to re-request the check "lint-bot"
      And GitHub answers 403 with an empty message when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the checks "ci" and "lint-bot" on "c0ffee1"
      Then the reason the cell API gives for "lint-bot" is "GitHub answered 403 to POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest with no message"
      And the reason the cell API gives for "ci" is "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-1 @db
    Scenario: When one check is re-run and another refused with no message, the refused one's reason names the status and the request
      Given CI reports the check "lint-bot" failed on "c0ffee1" at "https://github.com/acme/widgets/runs/9100"
      And "lint-bot" is a check from another app, not from GitHub Actions
      And GitHub re-requests the check "lint-bot" when asked
      And GitHub answers 403 with an empty message when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the checks "ci" and "lint-bot" on "c0ffee1"
      Then the cell API re-runs the check "lint-bot"
      And the cell API says it couldn't re-run the check "ci"
      And the reason the cell API gives for "ci" is "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-1 @db
    Scenario: GitHub refusing to look up the check's workflow run with no message names that request
      Given GitHub answers 404 with an empty message when asked which workflow run the check "ci" belongs to
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the reason the cell API gives for "ci" is "GitHub answered 404 to GET /repos/{owner}/{repo}/actions/jobs/{job_id} with no message"

  Rule: When GitHub's error has a message, the reason holds its first line with text in it, and the HTTP status

    Background:
      Given a cell of item 482's run waiting on CI for "c0ffee1"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"

    @ac-2 @db
    Scenario: A one-line message is given with the status
      Given GitHub answers 403 with the message "Resource not accessible by integration" when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the reason the cell API gives for "ci" says "Resource not accessible by integration"
      And the reason the cell API gives for "ci" names the HTTP status 403

    @ac-2 @db
    Scenario: A message that starts with blank lines gives its first line with text, and nothing after it
      Given GitHub answers 422 with the message "\n   \nThis workflow run is not completed\nSee the docs for more" when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the reason the cell API gives for "ci" says "This workflow run is not completed"
      And the reason the cell API gives for "ci" names the HTTP status 422
      And the reason the cell API gives for "ci" doesn't say "See the docs for more"

  Rule: The stage's note about a check that couldn't be re-run, and the question the item shows if it then goes to NeedsInput, carry the reason

    Background:
      Given a run for item 482 whose scenarios were signed off
      And CI passes on every commit unless a scenario says otherwise
      And CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"

    @ac-3
    Scenario: The stage's note says the check couldn't be re-run and gives the reason with no message from GitHub
      Given GitHub refuses to re-run the check "ci" on "c0ffee1", answering 403 to "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs" with no message
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then exactly 1 attempt in the run says CI failed on "c0ffee1"
      And that attempt's message says the check "ci" couldn't be re-run on "c0ffee1"
      And that attempt's message says "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-3
    Scenario: The stage's note gives GitHub's message and the status
      Given GitHub refuses to re-run the check "ci" on "c0ffee1", answering 403 with the message "Resource not accessible by integration"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then exactly 1 attempt in the run says CI failed on "c0ffee1"
      And that attempt's message says the check "ci" couldn't be re-run on "c0ffee1"
      And that attempt's message says "Resource not accessible by integration"
      And that attempt's message names the HTTP status 403

    @ac-3
    Scenario: When one check is re-run and another refused, the note gives the refused one's reason
      Given these checks report on the PR's first head "c0ffee1":
        | check | status | url                                               | failing tests      |
        | ci    | failed | https://github.com/acme/widgets/actions/runs/7201 | totals include VAT |
        | e2e   | failed | https://github.com/acme/widgets/actions/runs/7202 | signs in           |
      And the check "ci" passes when it is re-run on "c0ffee1"
      And GitHub refuses to re-run the check "e2e" on "c0ffee1", answering 403 to "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs" with no message
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then the factory re-ran the check "ci" on "c0ffee1" 1 time
      And exactly 1 attempt in the run says CI failed on "c0ffee1"
      And that attempt's message says the check "e2e" couldn't be re-run on "c0ffee1"
      And that attempt's message says "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-3
    Scenario: The question the item shows when it goes to NeedsInput after the refused re-run carries the reason
      Given GitHub refuses to re-run the check "ci" on "c0ffee1", answering 403 to "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs" with no message
      And Green's fix for the CI failure makes no commit
      When the cell runs
      Then the item moves to NeedsInput
      And the owner is asked exactly 1 question
      And the question says the check "ci" couldn't be re-run on "c0ffee1"
      And the question says "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-3
    Scenario: The NeedsInput question carries GitHub's message and the status
      Given GitHub refuses to re-run the check "ci" on "c0ffee1", answering 403 with the message "Resource not accessible by integration"
      And Green's fix for the CI failure makes no commit
      When the cell runs
      Then the item moves to NeedsInput
      And the question says the check "ci" couldn't be re-run on "c0ffee1"
      And the question says "Resource not accessible by integration"
      And the question names the HTTP status 403

  Rule: The cell API logs one line for each re-run the repo host refused, with the run, the commit, the check and the reason

    Background:
      Given a cell of item 482's run waiting on CI for "c0ffee1"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"

    @ac-4 @db
    Scenario: A refused re-run is logged with the run, the commit, the check and the reason
      Given GitHub answers 403 with an empty message when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the cell API logs exactly 1 line about a refused re-run
      And that log line names item 482's run id
      And that log line names the commit "c0ffee1"
      And that log line names the check "ci"
      And that log line says "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message"

    @ac-4 @db
    Scenario: Two refused checks are logged one line each
      Given CI reports the check "lint-bot" failed on "c0ffee1" at "https://github.com/acme/widgets/runs/9100"
      And "lint-bot" is a check from another app, not from GitHub Actions
      And GitHub answers 403 with the message "Resource not accessible by integration" when asked to re-request the check "lint-bot"
      And GitHub answers 403 with an empty message when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the checks "ci" and "lint-bot" on "c0ffee1"
      Then the cell API logs exactly 2 lines about a refused re-run
      And one of those log lines names the check "ci", the commit "c0ffee1" and item 482's run id
      And one of those log lines names the check "lint-bot", the commit "c0ffee1" and item 482's run id
      And the log line naming "lint-bot" says "Resource not accessible by integration"

    @ac-4 @db
    Scenario: When one check is re-run and another refused, only the refused one is logged
      Given CI reports the check "lint-bot" failed on "c0ffee1" at "https://github.com/acme/widgets/runs/9100"
      And "lint-bot" is a check from another app, not from GitHub Actions
      And GitHub re-requests the check "lint-bot" when asked
      And GitHub answers 403 with an empty message when asked to re-run the failed jobs of workflow run 7201
      When the cell asks the cell API to re-run the checks "ci" and "lint-bot" on "c0ffee1"
      Then the cell API logs exactly 1 line about a refused re-run
      And that log line names the check "ci"
      And no log line about a refused re-run names the check "lint-bot"

  Rule: A re-run GitHub accepts is recorded and reported as today

    @ac-5 @regression @db
    Scenario: An accepted re-run is reported as re-run, is recorded so the commit isn't re-run again, and logs no refusal
      Given a cell of item 482's run waiting on CI for "c0ffee1"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      And GitHub re-runs the failed jobs of workflow run 7201 when asked
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1"
      Then the cell API re-runs the check "ci"
      And the cell API refuses no check
      And the cell API logs no line about a refused re-run
      When the cell asks the cell API to re-run the check "ci" on "c0ffee1" again
      Then the cell API refuses the request because the checks on "c0ffee1" were already re-run once

    @ac-5 @regression
    Scenario: A check that passes on an accepted re-run is reported in the stage's message as today
      Given a run for item 482 whose scenarios were signed off
      And CI passes on every commit unless a scenario says otherwise
      And CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "totals include VAT"
      And the check "ci" passes when it is re-run on "c0ffee1"
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then the factory re-ran the check "ci" on "c0ffee1" 1 time
      And no attempt in the run says CI failed on "c0ffee1"
      And the open-pr stage's last attempt's message says the check "ci" was re-run on "c0ffee1"
      And the open-pr stage's last attempt's message says the check "ci" passed on the re-run
      And the item moves to InReview
