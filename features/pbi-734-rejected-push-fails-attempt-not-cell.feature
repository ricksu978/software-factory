@pbi-734
Feature: A push the repo host rejects fails its attempt with git's message, not the cell
  A stage ends by pushing its work to the run's branch on the repo host. When someone else has pushed to that branch
  since the cell cloned it, the host rejects the cell's push as non-fast-forward. Today that rejection escapes the
  stage as an unhandled error: the cell dies on it with a stack trace, instead of ending its claim as it does for
  any other failed attempt.
  With this item, a rejected push fails the stage's attempt, and the attempt's message carries what the repo host
  said. The cell then ends its claim on its own terms, with its outcome line, as a cell whose attempt failed does.
  A push the host accepts goes on as today.
  Every scenario runs the cell engine against a fake control plane, a fake agent and a repo host that is a real git
  remote. A quoted short hash such as "aaa1111" is a label for a commit; the steps map it to the commit's real hash.

  Background:
    Given a run for item 515 whose scenarios were signed off
    And the run's branch on the repo host is at "aaa1111" when the cell clones it

  Rule: A push the repo host rejects as non-fast-forward fails the attempt, and the cell ends on its own terms

    @ac-1
    Scenario: Green's push is rejected because someone else pushed to the branch
      Given the Green agent adds one commit on top of "aaa1111"
      And while Green runs, someone else pushes commit "eee5555" on top of "aaa1111" to the run's branch
      When the cell runs Green
      Then the repo host rejects the stage's push as non-fast-forward
      And the branch head on the repo host is still "eee5555"
      And Green's attempt is reported as failed
      And the attempt's message holds the repo host's message for the rejection, naming it non-fast-forward
      And the cell's run ends with an outcome, not an unhandled error
      And the cell prints its outcome line and exits 0, without a stack trace

    @ac-1
    Scenario Outline: A rejected push in <stage> fails that stage's attempt with the host's message
      Given the <stage> agent adds one commit on top of "aaa1111"
      And while <stage> runs, someone else pushes commit "eee5555" on top of "aaa1111" to the run's branch
      When the cell runs <stage>
      Then <stage>'s attempt is reported as failed
      And the attempt's message holds the repo host's message for the rejection, naming it non-fast-forward
      And the cell's run ends with an outcome, not an unhandled error

      Examples:
        | stage       |
        | Red         |
        | Green       |
        | self-review |

    @ac-1
    Scenario: The failed attempt is reported before the cell ends
      Given the Green agent adds one commit on top of "aaa1111"
      And while Green runs, someone else pushes commit "eee5555" on top of "aaa1111" to the run's branch
      When the cell runs Green
      Then the control plane holds Green's attempt as failed, with the repo host's message, before the cell's run ends
      And no attempt of Green is left reported as started
      And the cell's run ends with an outcome, not an unhandled error

    @ac-1
    Scenario: A rejected push isn't tried again as a network fault would be
      Given the Green agent adds one commit on top of "aaa1111"
      And while Green runs, someone else pushes commit "eee5555" on top of "aaa1111" to the run's branch
      When the cell runs Green
      Then the cell tries the push once
      And Green's attempt is reported as failed with the repo host's message for the rejection
      And the cell's run ends with an outcome, not an unhandled error

  Rule: A push the repo host accepts goes on as today

    @ac-2 @regression
    Scenario: Green's push that only adds commits is accepted and the stage passes
      Given the Green agent adds one commit "bbb2222" on top of "aaa1111"
      And nobody else pushes to the run's branch
      When the cell runs Green
      Then the stage pushes
      And the branch head on the repo host is "bbb2222"
      And Green's attempt doesn't fail

    @ac-2 @regression
    Scenario: A push that hits a network fault once is tried again and accepted
      Given the Green agent adds one commit "bbb2222" on top of "aaa1111"
      And the repo host's network fails the first push
      When the cell runs Green
      Then the cell tries the push again
      And the branch head on the repo host is "bbb2222"
      And Green's attempt doesn't fail
