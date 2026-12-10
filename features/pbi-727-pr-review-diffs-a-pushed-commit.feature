@pbi-727
Feature: The PR review reads the diff of a commit GitHub has, so a base merge the cell hasn't pushed doesn't fail every attempt
  Every claim starts by merging the item's base into its branch. When the base has moved on since the
  branch last took it, that merge makes a new commit, and it exists only in the cell until the cell
  pushes it. A claim that resumes at the PR review pushes nothing before the review. Today the PR
  review then asks GitHub for the PR's diff at that unpushed merge commit, and posts its findings at
  it. GitHub doesn't have the commit, so it answers 404 "Not Found", and the attempt fails with a
  message that names neither the commit nor the reason. The next claim merges the base again and
  fails the same way, so every attempt fails until the item runs out of retries.
  With this item, the PR review reads the diff of, and posts its findings at, a commit that is the
  head of the PR's branch on GitHub. And when the factory does ask GitHub for the diff of a commit
  GitHub doesn't have, the failure names the commit and says GitHub doesn't have it.
  The scenarios tagged @engine run the cell engine against a fake control plane, a fake agent and a
  fake repo host. The fake repo host acts as GitHub does: the PR's branch on it holds only the commits
  the cell pushed, and asking it for the diff of a commit it doesn't have fails. The scenarios
  tagged @adapter run the factory's own GitHub adapter against a stand-in for GitHub that the test controls.
  Cells run them all. In every scenario the item's base is "main", and its run has open PR 57.

  Rule: The PR review posts its findings at a commit that is the head of the PR's branch on the repo host

    @ac-1 @engine
    Scenario: A claim that resumes at the PR review after the base moved posts its findings on the PR
      Given item 727's run resumes at the PR review, with open PR 57
      And "main" gained a commit since the branch last merged it, so the claim's base merge makes a new commit
      And the base merge doesn't conflict
      And the PR reviewer reports a finding "This misses the VAT." on line 12 of "src/totals.ts"
      When the cell runs the claim
      Then the factory posted a review with that finding on PR 57
      And the commit that review is at is the head of PR 57's branch on the repo host
      And the PR reviewer was asked to review that same commit
      And the PR review attempt didn't fail

    @ac-1 @engine
    Scenario: The review is at the head of the PR's branch on the repo host when the merge agent resolved a conflict
      Given item 727's run resumes at the PR review, with open PR 57
      And "main" gained a commit since the branch last merged it, which conflicts with the branch in "src/app.ts"
      And the merge agent resolves the conflict in "src/app.ts" and commits the merge
      And the PR reviewer reports a finding "Rename this variable." on line 40 of "src/totals.ts"
      When the cell runs the claim
      Then the factory posted a review with that finding on PR 57
      And the commit that review is at is the head of PR 57's branch on the repo host
      And the PR review attempt didn't fail

    @ac-1 @engine
    Scenario: The factory reads the PR's diff at the commit it posts the review at
      Given item 727's run resumes at the PR review, with open PR 57
      And "main" gained a commit since the branch last merged it, so the claim's base merge makes a new commit
      And the PR reviewer reports a finding "This misses the VAT." on line 12 of "src/totals.ts"
      When the cell runs the claim
      Then before posting its review the factory read PR 57's diff at the head of PR 57's branch on the repo host
      And it never asked the repo host for the diff of a commit the repo host doesn't have

    @ac-1 @engine
    Scenario: A review with no findings after the base moved still lands, and the PR is handed over
      Given item 727's run resumes at the PR review, with open PR 57
      And "main" gained a commit since the branch last merged it, so the claim's base merge makes a new commit
      And the PR reviewer reports no finding
      When the cell runs the claim
      Then the factory posted a review on PR 57
      And the commit that review is at is the head of PR 57's branch on the repo host
      And the item moves to InReview

  Rule: Asking the repo host for the diff of a commit it doesn't have fails with a message that names the commit and says the host doesn't have it

    @ac-2 @adapter
    Scenario: GitHub's 404 for the diff of a commit it doesn't have names the commit
      Given GitHub doesn't have commit "c0ffee1", so it answers 404 "Not Found" to a compare of "main...c0ffee1"
      When the factory asks GitHub for PR 57's diff at commit "c0ffee1"
      Then the question fails
      And the failure's message names commit "c0ffee1"
      And the failure's message says GitHub doesn't have that commit

    @ac-2 @engine
    Scenario: A PR review attempt that asks for the diff of a commit the repo host doesn't have says so
      Given item 727's run resumes at the PR review, with open PR 57
      And "main" hasn't moved since the branch last merged it
      And the repo host has lost the commit at the head of PR 57's branch, so it can't give that commit's diff
      And the PR reviewer reports a finding "This misses the VAT." on line 12 of "src/totals.ts"
      When the cell runs the claim
      Then the PR review attempt fails
      And the attempt's message names the commit whose diff the factory asked for
      And the attempt's message says the repo host doesn't have that commit
      And the factory posted no review on PR 57

  Rule: The fake repo host the factory's tests use fails the same way for a commit it doesn't know

    @ac-3
    Scenario: The fake repo host refuses the diff of a commit it doesn't know, with that message
      Given the fake repo host holds PR 57, whose branch has no commit "c0ffee1"
      When a test asks the fake repo host for PR 57's diff at commit "c0ffee1"
      Then the question fails
      And the failure's message names commit "c0ffee1"
      And the failure's message says the repo host doesn't have that commit

    @ac-3
    Scenario: The factory's unit tests drive diffLines with a commit the fake repo host doesn't know
      Given the factory's unit tests
      When they run
      Then one of them asks the fake repo host for a PR's diff at a commit the fake doesn't know
      And that test checks the failure's message names the commit and says the repo host doesn't have it
      And that test passes
