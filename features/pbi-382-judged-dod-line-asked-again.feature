@pbi-382
Feature: A judged Definition of Done line that fails is asked once more before it fails the stage
  A Definition of Done line with no command and no CI check is judged: the cell asks an agent, the judge, whether
  the branch meets it. Today, one `failed` answer fails the line at once. So does a reply that answers the same
  line twice, once `passed` and once `failed`. A judge that contradicts itself can block an item that meets the line.
  With this item, before a judged line counts as failed, the stage asks the judge once more about that line alone and
  names the earlier answer. The second answer decides the line. A line still failed after the second ask fails the
  stage as today, and the question or finding quotes both answers and says the line was judged, not run. A line
  that names a command (`run:`) or a CI check (`ci:`) fails on that command or check as today, and the judge is
  never asked about it.
  Every scenario runs the cell engine against a fake control plane, judge and repo. The fake judge answers each ask
  with the replies a scenario gives it, in order.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's Definition of Done has these lines:
      | line | text                                                     |
      | 1    | Tests pass. `run: npm test`                              |
      | 2    | CI passes. `run: npm run lint` `ci: ci`                  |
      | 3    | The spec describes any behaviour this change adds.       |
      | 4    | No secret appears in the diff.                           |
    And line 1's command passes in the checkout
    And line 2's command passes in the checkout

  Rule: A judged line answered `failed` is asked about once more, and a `passed` second answer passes it

    @ac-1
    Scenario: A failed judged line that the judge passes on the second ask passes
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then Definition of Done line 3 passes with the reason "section 11 describes the retry"
      And Definition of Done line 4 passes
      And the stage's findings don't name Definition of Done line 3

    @ac-1
    Scenario: The second ask is about the failed line alone
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then the judge was asked twice
      And the second ask names Definition of Done line 3
      And the second ask doesn't name Definition of Done line 4

    @ac-1
    Scenario: The second ask names the judge's earlier answer
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then the second ask quotes the earlier answer for line 3, "failed" with the reason "the spec doesn't mention the retry"

    @ac-1
    Scenario: Two failed judged lines are each asked about once more, alone
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "failed" with the reason "a token appears in config.yml"
      And the judge answers line 3 "passed" with the reason "section 11 describes the retry" when asked about it alone
      And the judge answers line 4 "passed" with the reason "the value is a placeholder, not a token" when asked about it alone
      When the cell checks the Definition of Done at Green
      Then the judge was asked about line 3 alone once
      And the judge was asked about line 4 alone once
      And Definition of Done line 3 passes
      And Definition of Done line 4 passes

    @ac-1
    Scenario: A judged line that passes on the second ask doesn't send Green round for another attempt
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      And every scenario of the item passes
      When the cell runs Green
      Then Green passes on its first attempt

  Rule: A line the judge answers more than once in one reply is asked about once more, not failed on its failed answer

    @ac-2
    Scenario: A line answered both passed and failed is asked about once more, and passes on a passed second answer
      Given the judge's first reply answers line 3 "passed" with the reason "section 11 describes the retry"
      And the judge's first reply also answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then the judge was asked twice
      And the second ask names Definition of Done line 3
      And the second ask doesn't name Definition of Done line 4
      And Definition of Done line 3 passes with the reason "section 11 describes the retry"

    @ac-2
    Scenario: The second ask about a line answered twice quotes both earlier answers
      Given the judge's first reply answers line 3 "passed" with the reason "section 11 describes the retry"
      And the judge's first reply also answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then the second ask quotes the earlier answer for line 3, "passed" with the reason "section 11 describes the retry"
      And the second ask quotes the earlier answer for line 3, "failed" with the reason "the spec doesn't mention the retry"

    @ac-2
    Scenario: A line answered failed twice in one reply is asked about once more before it counts as failed
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply also answers line 3 "failed" with the reason "the plan doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then the judge was asked twice
      And Definition of Done line 3 passes with the reason "section 11 describes the retry"

  Rule: A judged line still failed after the second ask fails the stage as today, quoting both answers and saying it was judged

    @ac-3
    Scenario: A line failed on both asks fails, and is asked about no more than once more
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "failed" with the reason "section 11 still describes one ask"
      When the cell checks the Definition of Done at Green
      Then Definition of Done line 3 fails
      And the judge was asked twice

    @ac-3
    Scenario: The finding for a line failed on both asks quotes both answers and says it was judged, not run
      Given the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "failed" with the reason "section 11 still describes one ask"
      When the cell checks the Definition of Done at Green
      Then the stage's findings say Definition of Done line 3 failed
      And that finding quotes the first answer, "failed" with the reason "the spec doesn't mention the retry"
      And that finding quotes the second answer, "failed" with the reason "section 11 still describes one ask"
      And that finding says the line was judged, not run

    @ac-3
    Scenario: The finding for a line answered twice and then failed quotes every answer with its status
      Given the judge's first reply answers line 3 "passed" with the reason "section 11 describes the retry"
      And the judge's first reply also answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "failed" with the reason "section 11 still describes one ask"
      When the cell checks the Definition of Done at Green
      Then Definition of Done line 3 fails
      And the stage's findings say Definition of Done line 3 failed
      And that finding quotes an earlier answer, "passed" with the reason "section 11 describes the retry"
      And that finding quotes an earlier answer, "failed" with the reason "the spec doesn't mention the retry"
      And that finding quotes the second answer, "failed" with the reason "section 11 still describes one ask"
      And that finding says the line was judged, not run

    @ac-3
    Scenario: When Green has used every attempt on a line failed on both asks, its question quotes both answers
      Given on every ask about line 3 alone the judge answers "failed" with the reason "section 11 still describes one ask"
      And on every ask about lines 3 and 4 the judge answers line 3 "failed" with the reason "the spec doesn't mention the retry" and line 4 "passed"
      And every scenario of the item passes
      When the cell runs Green
      Then Green fails after its attempts
      And the stage asks a question that names Definition of Done line 3
      And the question quotes the answer "failed" with the reason "the spec doesn't mention the retry"
      And the question quotes the answer "failed" with the reason "section 11 still describes one ask"
      And the question says the line was judged, not run

  Rule: A `run:` line or a `ci:` line fails on its command or check as today, and the judge is never asked about it

    @ac-4 @regression
    Scenario: A failing run line fails on its command
      Given line 1's command fails in the checkout with exit code 1
      And the judge's first reply answers line 3 "passed" with the reason "section 11 describes the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      When the cell checks the Definition of Done at Green
      Then Definition of Done line 1 fails with a reason that starts "exit 1"
      And the judge was asked once
      And no ask to the judge names Definition of Done line 1

    @ac-4 @regression
    Scenario: A failed CI check fails its line on the check
      Given the item's PR is open at commit "c0ffee1"
      And CI reports the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7003"
      And the judge's first reply answers line 3 "passed" with the reason "section 11 describes the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      When the cell checks the Definition of Done at "c0ffee1"
      Then Definition of Done line 2 fails
      And line 2's reason names the check "ci" and "https://github.com/acme/widgets/actions/runs/7003"
      And the judge was asked once
      And no ask to the judge names Definition of Done line 2

    @ac-4
    Scenario: Only the judged line is asked about again when a run line and a judged line both fail
      Given line 1's command fails in the checkout with exit code 1
      And the judge's first reply answers line 3 "failed" with the reason "the spec doesn't mention the retry"
      And the judge's first reply answers line 4 "passed" with the reason "no secret in the diff"
      And the judge's second reply answers line 3 "passed" with the reason "section 11 describes the retry"
      When the cell checks the Definition of Done at Green
      Then the judge was asked twice
      And the second ask names Definition of Done line 3
      And no ask to the judge names Definition of Done line 1
      And Definition of Done line 1 fails with a reason that starts "exit 1"
      And Definition of Done line 3 passes
