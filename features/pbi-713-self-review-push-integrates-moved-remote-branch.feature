@pbi-713
Feature: Every self-review push goes through one push step, which takes in a moved remote branch before it pushes
  Self-review takes a while. While it reviews, the run's branch on GitHub can gain a commit from somewhere else.
  Today self-review then pushes once, without force. GitHub rejects the push as non-fast-forward, and the attempt
  fails, as it did in #680's self-review attempt 1 on "factory/pbi-<n>-r1". A retry then reviews the same work
  all over again, at the cost of another review by the model.
  With this item, every push a stage or the cell makes goes through one shared push step. When GitHub rejects a
  push as non-fast-forward, the step fetches the branch, takes the remote's new commits into the local branch
  once, and pushes once more. When the remote's commits clash with the local ones, the step pushes nothing and
  reports a push failure that names the branch, the local commit and the remote commit. It never pushes a third
  time. A self-review whose review passed but whose push failed keeps its review result, so the retry pushes
  without reviewing again.
  A guard test reads the factory's source and fails when any stage or cell code pushes outside the shared step.
  Every scenario runs the cell engine against a fake control plane, a fake agent and a repo host that is a real git
  remote. A quoted short hash such as "aaa1111" is a label for a commit; the steps map it to the commit's real hash.

  Background:
    Given a run for item 713 whose scenarios were signed off
    And the run's branch is "factory/pbi-713-r1"

  Rule: When the remote branch moved on without clashing, self-review's push takes in the remote's commits and succeeds

    @ac-1
    Scenario: The remote gained a commit during the review, and self-review's push still lands both
      Given the run's branch on the repo host is at "aaa1111"
      And the self-reviewer answers APPROVED after one round with one finding on the diff
      And the fix pass adds commit "bbb2222" that changes "src/a.ts"
      And while the self-reviewer reviews, another commit "ccc3333" that changes "src/b.ts" lands on the branch on the repo host
      When the cell runs self-review
      Then self-review's attempt passes
      And the branch on the repo host holds commit "ccc3333"
      And the branch on the repo host holds self-review's fix commit with the message of "bbb2222"
      And the branch on the repo host still holds "aaa1111" unchanged
      And no push to the repo host was forced

    @ac-1
    Scenario: The remote gained several commits during the review, and all of them stay on the branch
      Given the run's branch on the repo host is at "aaa1111"
      And the self-reviewer answers APPROVED after one round with one finding on the diff
      And the fix pass adds commit "bbb2222" that changes "src/a.ts"
      And while the self-reviewer reviews, commits "ccc3333" and "ddd4444" that change "src/b.ts" land on the branch on the repo host
      When the cell runs self-review
      Then self-review's attempt passes
      And the branch on the repo host holds commits "ccc3333" and "ddd4444"
      And the branch on the repo host holds self-review's fix commit with the message of "bbb2222"

    @ac-1
    Scenario: A self-review whose remote branch didn't move pushes once, as before
      Given the run's branch on the repo host is at "aaa1111"
      And the self-reviewer answers APPROVED after one round with one finding on the diff
      And the fix pass adds commit "bbb2222" that changes "src/a.ts"
      And nothing else lands on the branch on the repo host
      When the cell runs self-review
      Then self-review's attempt passes
      And the shared push step pushed exactly once
      And the shared push step made no integration attempt
      And the branch head on the repo host is "bbb2222"

  Rule: A replay of #680's self-review attempt 1 fails the old way and passes with this change

    @ac-2
    Scenario: With the push step's integration turned off, the replay is rejected as non-fast-forward
      Given a replay of #680's self-review attempt 1, in which the remote branch "factory/pbi-680-r1" gained another commit during the review
      And the shared push step's integration is turned off, so it pushes once as the code did for #680
      When the replay's self-review pushes its result
      Then the push is rejected as non-fast-forward
      And self-review's attempt fails with a message saying the push was rejected
      And the branch on the repo host is still at the other commit

    @ac-2
    Scenario: With this change, the replay's push takes in the other commit and succeeds
      Given a replay of #680's self-review attempt 1, in which the remote branch "factory/pbi-680-r1" gained another commit during the review
      And the shared push step's integration is turned on
      When the replay's self-review pushes its result
      Then the push succeeds
      And the branch on the repo host holds the other commit and self-review's commits
      And self-review's attempt passes

  Rule: When the remote's commits clash with self-review's, the push step tries once to take them in, then pushes nothing

    @ac-3
    Scenario: A clashing remote commit fails the push after exactly one integration attempt
      Given the run's branch on the repo host is at "aaa1111"
      And the self-reviewer answers APPROVED after one round with one finding on the diff
      And the fix pass adds commit "bbb2222" that changes line 3 of "src/a.ts"
      And while the self-reviewer reviews, another commit "ccc3333" that changes line 3 of "src/a.ts" differently lands on the branch on the repo host
      When the cell runs self-review
      Then the shared push step made exactly one integration attempt
      And the shared push step pushed nothing after that integration attempt
      And the branch head on the repo host is still "ccc3333"
      And self-review's attempt fails with a push failure
      And the push failure names the branch "factory/pbi-713-r1"
      And the push failure names the local commit "bbb2222"
      And the push failure names the remote commit "ccc3333"

    @ac-3
    Scenario: The clash leaves no half-finished merge or rebase behind in the cell's checkout
      Given the run's branch on the repo host is at "aaa1111"
      And the self-reviewer answers APPROVED after one round with one finding on the diff
      And the fix pass adds commit "bbb2222" that changes line 3 of "src/a.ts"
      And while the self-reviewer reviews, another commit "ccc3333" that changes line 3 of "src/a.ts" differently lands on the branch on the repo host
      When the cell runs self-review
      Then self-review's attempt fails with a push failure
      And the cell's checkout has no merge or rebase in progress
      And the cell's local branch is still at "bbb2222"

  Rule: The push step pushes at most twice

    @ac-4
    Scenario: When the push after integration is also rejected, the step stops and doesn't push a third time
      Given the run's branch on the repo host is at "aaa1111"
      And the local branch adds commit "bbb2222" on top of "aaa1111"
      And another commit "ccc3333" that doesn't clash lands on the branch on the repo host before the first push
      And another commit "ddd4444" that doesn't clash lands on the branch on the repo host after the integration and before the second push
      When the shared push step pushes the local branch
      Then the first push is rejected as non-fast-forward
      And the shared push step made exactly one integration attempt
      And the second push is rejected as non-fast-forward
      And the shared push step pushed exactly twice
      And the shared push step reports a push failure naming the branch "factory/pbi-713-r1"
      And the branch head on the repo host is still "ddd4444"

    @ac-4
    Scenario: A push GitHub rejects for another reason than non-fast-forward is not retried with an integration
      Given the run's branch on the repo host is at "aaa1111"
      And the local branch adds commit "bbb2222" on top of "aaa1111"
      And the repo host declines every push to the branch by a repository rule
      When the shared push step pushes the local branch
      Then the shared push step pushed exactly once
      And the shared push step made no integration attempt
      And the shared push step reports a push failure naming the branch "factory/pbi-713-r1"

  Rule: A self-review whose review passed and whose push failed isn't reviewed again on retry

    @ac-5
    Scenario: The retry reuses the recorded review result and makes no new review call
      Given the self-reviewer answered APPROVED in self-review's attempt 1 on this run, at local commit "bbb2222"
      And self-review's attempt 1 failed on its push
      When self-review is retried on the same run as attempt 2
      Then the self-reviewer is not called in attempt 2
      And attempt 2 uses attempt 1's recorded review result
      And attempt 2 pushes commit "bbb2222" through the shared push step

    @ac-5
    Scenario: The retry carries the recorded review's scenario notes into the run as before
      Given the self-reviewer answered APPROVED in self-review's attempt 1 on this run with the scenario note "the export scenario covers the empty list"
      And self-review's attempt 1 failed on its push
      When self-review is retried on the same run as attempt 2 and its push succeeds
      Then the self-reviewer is not called in attempt 2
      And the run keeps the scenario note "the export scenario covers the empty list" for the PR body

    @ac-5
    Scenario: A self-review whose review didn't pass is reviewed again on retry
      Given self-review's attempt 1 on this run failed before the self-reviewer answered APPROVED
      When self-review is retried on the same run as attempt 2
      Then the self-reviewer is called in attempt 2

  Rule: No stage or cell code pushes outside the shared push step

    @ac-6
    Scenario: The push-path guard passes on the factory's own source
      Given the factory's source tree as this change leaves it
      When the push-path guard test runs
      Then it passes
      And it found the shared push step as the only place in stage or cell code that pushes

    @ac-6
    Scenario Outline: The push-path guard fails on stage or cell code that pushes by <how>
      Given the factory's source tree with a stage file that pushes by <how>, outside the shared push step
      When the push-path guard test runs
      Then it fails
      And its failure names that stage file

      Examples:
        | how                                      |
        | running "git push" directly              |
        | calling the git helper's push            |
        | calling GitHub's API to update a branch ref |
