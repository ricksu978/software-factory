@pbi-1320
Feature: A cell whose push GitHub's rate limit refuses waits for the reset and pushes then, so the stage's work isn't lost
  A stage pushes its commit to the run's branch on GitHub. The git credential helper asks the cell API for a GitHub
  token for that push. Once GitHub's rate limit is reached, the cell API refuses that request with a 503 that names
  the reset time (#826). Since #1167, a push still refused this way after all of the cell's tries ends the attempt as
  stopped and sends the item back to Queued at its stage. The stage's agent then runs again from the start on the
  next claim, though its commit was ready and only the push was missing.
  With this item, a cell whose push is refused for the rate limit on every try waits for the reset, keeping its
  lease, and then pushes the same commit again. The stall check doesn't fail an attempt for that wait. The cell waits
  an hour at most, even when the refusal names a later reset. The wait ends at once, with nothing pushed, when the
  owner stops the item or the cell loses its lease. When the push is refused for the rate limit again after the
  reset, the attempt is recorded as stopped, as #1167 does today. A refused call that isn't a push is handled as it
  is today.
  Item 482 is an issue in the repo "acme/widgets". The scenarios run the cell engine against a fake control plane, a
  fake cell API, a fake agent, a fake git remote and a fake clock that the test moves, so waiting minutes or hours
  takes none. The cell's tries of a push take 150 seconds, so with the time at 14:24 its last try is at 14:26:30 and
  its wait for the reset starts then. The cell renews its lease once a minute, and learns from a renewal that the
  owner stopped the item. Unless a scenario says otherwise, the stall timeout is 10 minutes and a lease lasts 5
  minutes from its last renewal. Scenarios tagged @regression check behaviour that already exists, so they pass before this
  item is built.

  Background:
    Given the time is 14:24
    And the stall timeout is 10 minutes

  Rule: A push refused for the rate limit on every try is made again with the same commit once the reset comes

    @ac-1
    Scenario: A green push refused until a reset 6 minutes away is pushed at the reset, and green passes
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits
      Then the run's branch on the git remote holds commit "c0ffee1"
      And the push that put commit "c0ffee1" on the run's branch was made at 14:30 or later
      And the green attempt is recorded as passed
      And green's agent was run once in all

    @ac-1
    Scenario Outline: A <stage> push refused for the rate limit is pushed at the reset with the same commit, and its agent isn't run again
      Given a run for item 482 at <stage>
      And <stage>'s agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits
      Then the run's branch on the git remote holds commit "c0ffee1"
      And the <stage> attempt is recorded as passed
      And <stage>'s agent was run once in all
      And the <stage> attempt is not recorded as stopped

      Examples:
        | stage   |
        | red     |
        | green   |
        | address |

    @ac-1
    Scenario: The stage's attempt doesn't end before the reset while its push waits
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      When the cell has made all its tries of the push and the clock moves on to 14:29
      Then the green attempt has not ended
      And the item is still InProgress
      And the run's branch on the git remote doesn't hold commit "c0ffee1"

  Rule: While it waits for the reset, the cell sends no token request and keeps its lease renewed

    @ac-2
    Scenario: The waiting cell sends no request for a GitHub token before the reset
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits
      Then the cell API got no request for a GitHub token after the push's last refused try and before 14:30
      And the cell API got a request for a GitHub token at 14:30 or later
      And the green attempt is recorded as passed

    @ac-2
    Scenario: The waiting cell keeps renewing its lease, so its lease never runs out during the wait
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits
      Then the cell renewed item 482's lease at least once between 14:27 and 14:30
      And item 482's lease was never past its expiry time while the cell waited
      And item 482's history says nothing about a lease running out
      And the green attempt is recorded as passed

  Rule: A wait for the reset doesn't count as a stall

    @ac-3
    Scenario: A cell that waits 15 minutes for the reset isn't failed as stalled when the stall check runs during the wait
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:39
      And from 14:39 the cell API answers requests for a GitHub token normally
      When the cell has made all its tries of the push and the clock moves on to 14:36
      And the stall check runs
      Then the green attempt is not recorded as failed
      And the green attempt has not ended
      And the green attempt's message doesn't give a stall as the reason
      When the clock moves on to 14:39, with the cell going on
      Then the run's branch on the git remote holds commit "c0ffee1"
      And the green attempt is recorded as passed

    @ac-3
    Scenario: The stall check runs several times during a long wait and never fails the attempt
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:00
      And from 15:00 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits and the stall check running every minute
      Then the green attempt was never recorded as failed
      And the green attempt is recorded as passed
      And green's agent was run once in all

  Rule: The cell waits an hour at most, even when the refusal names a later reset

    @ac-4
    Scenario: A refusal that names a reset two hours away makes the cell push again after an hour
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 16:24
      And from 15:20 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits
      Then the cell API got no request for a GitHub token after the push's last refused try and before 15:20
      And the cell API got a request for a GitHub token before 15:30
      And the cell API got no request for a GitHub token at 16:24 or later
      And the run's branch on the git remote holds commit "c0ffee1"
      And the green attempt is recorded as passed

    @ac-4
    Scenario: A refusal that names a reset half an hour away is waited out to the reset, not to the hour
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:54
      And from 14:54 the cell API answers requests for a GitHub token normally
      When the cell runs, with the clock moving on as the cell waits
      Then the push that put commit "c0ffee1" on the run's branch was made at 14:54 or later
      And the push that put commit "c0ffee1" on the run's branch was made before 15:20
      And the green attempt is recorded as passed

  Rule: The owner stopping the item ends the wait at once, with nothing pushed

    @ac-5
    Scenario: The owner stops the item during the wait, and the cell ends without pushing
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:40
      And from 14:40 the cell API answers requests for a GitHub token normally
      When the cell has made all its tries of the push and the clock moves on to 14:30
      And the owner stops item 482
      Then the cell was still waiting for the reset, with its attempt not ended, when the owner stopped the item
      When the clock moves on to 14:31
      Then the cell's wait has ended
      And the run's branch on the git remote doesn't hold commit "c0ffee1"
      When the clock moves on to 14:50
      Then the cell API got no request for a GitHub token after the owner stopped the item
      And the run's branch on the git remote doesn't hold commit "c0ffee1"
      And the green attempt is not recorded as passed

  Rule: A cell that loses its lease during the wait pushes nothing

    @ac-6
    Scenario: The cell's lease renewal is refused during the wait, and the cell pushes nothing after the reset
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:40
      And from 14:40 the cell API answers requests for a GitHub token normally
      And from 14:30 the control plane refuses the cell's lease renewals because the cell no longer holds item 482's lease
      When the cell runs, with the clock moving on to 14:50 as the cell waits
      Then the cell renewed item 482's lease at least once after the push's last refused try and before 14:30
      And the run's branch on the git remote doesn't hold commit "c0ffee1"
      And the cell API got no request for a GitHub token at 14:30 or later
      And the green attempt is not recorded as passed

    @ac-6
    Scenario: Another cell holds the item's lease when the reset comes, and the waiting cell pushes nothing
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 14:40
      And from 14:40 the cell API answers requests for a GitHub token normally
      And at 14:30 item 482's lease is taken from the cell and given to another cell
      When the cell runs, with the clock moving on to 14:50 as the cell waits
      Then the cell renewed item 482's lease at least once after the push's last refused try and before 14:30
      And the run's branch on the git remote doesn't hold commit "c0ffee1"
      And the cell API got no request for a GitHub token from the cell after 14:30

  Rule: A push refused for the rate limit again after the reset stops the attempt without spending a retry

    @ac-7
    Scenario: A push refused again after the reset is stopped, spends no retry, and the item is Queued at green
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token before 14:30 with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:30
      When the cell runs, with the clock moving on as the cell waits
      Then the cell API got a request for a GitHub token at 14:30 or later
      And the green attempt is recorded as stopped
      And the green attempt doesn't end as failed
      And the green attempt doesn't count against the stage's retries
      And the item moves to Queued
      And the item's run resumes from "green"
      And the run's branch on the git remote doesn't hold commit "c0ffee1"

    @ac-7
    Scenario: A stage with no retries left whose push is refused again after the reset is still Queued, not Failed
      Given a run for item 482 at green
      And green allows 0 retries
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token before 14:30 with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:30
      When the cell runs, with the clock moving on as the cell waits
      Then the cell API got a request for a GitHub token at 14:30 or later
      And the green attempt is recorded as stopped
      And the item moves to Queued
      And the item doesn't move to Failed
      And the item doesn't move to NeedsInput

    @ac-7
    Scenario: The cell waits for the reset only once, and doesn't wait again after a second refusal
      Given a run for item 482 at green
      And green's agent commits its work as commit "c0ffee1" and finishes
      And the cell API refuses every request for a GitHub token before 14:30 with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      And from 14:30 the cell API refuses every request for a GitHub token with 503, saying GitHub's rate limit was reached and that it resets at 15:30
      When the cell runs, with the clock moving on as the cell waits
      Then the green attempt is recorded as stopped
      And the green attempt ended before 15:30
      And the cell API got requests for a GitHub token both before 14:30 and at 14:30 or later

  Rule: A refused call that isn't a push is handled as it is today
    Since #1167, a cell API call still refused for the rate limit after all of the cell's tries stops the attempt at
    once, spends no retry and sends the item to Queued. These scenarios pass before the build and guard that only a
    push waits for the reset.

    @ac-8 @regression
    Scenario: A PR review call refused for the rate limit on every try stops the attempt without waiting for the reset
      Given a run for item 482 at pr-review
      And the cell API answers every try of the call "GET /checks" with 503, saying GitHub's rate limit was reached and that it resets at 14:30
      When the cell runs
      Then the cell made the call "GET /checks" at least 4 times
      And the pr-review attempt is recorded as stopped
      And the pr-review attempt ended before 14:30
      And the pr-review attempt doesn't count against the stage's retries
      And the item moves to Queued
      And the item's run resumes from "pr-review"

    @ac-8 @regression
    Scenario: A call GitHub answers 502 on every try ends the attempt failed and charged, as today
      Given a run for item 482 at pr-review
      And the cell API answers every try of the call "POST /policy-results" with 502
      When the cell runs
      Then the cell made the call "POST /policy-results" at least 4 times
      And the pr-review attempt ends failed
      And the pr-review attempt counts against the stage's retries
