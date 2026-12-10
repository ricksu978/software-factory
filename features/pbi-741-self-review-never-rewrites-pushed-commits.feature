@pbi-741
Feature: Self-review never asks for, and its fix never makes, a rewrite of commits already pushed
  A repo's CLAUDE.md can set a rule for commit messages, such as "write `#515`, never `PBI 515`". Today the
  self-reviewer can hold a finding against the message of a commit the branch already has on the repo host. The fix
  pass can't meet it without rewriting the branch's history. A rewrite can't be pushed, so the finding stays open,
  and the stage loops round after round on a message nobody can change.
  With this item, the self-reviewer's brief says that the messages of commits already pushed aren't findings. Before
  any stage pushes, the cell checks that the local branch only adds commits to the branch head on the repo host. When
  a fix pass rewrote a pushed commit, the cell doesn't push and fails the attempt with a message that names both
  heads and says the branch's history was rewritten. A fix pass that only adds commits pushes as today.
  So that new commits meet the rule from the start, the briefs for Red, Green and self-review's fix pass name the
  repo's rule for commit messages.
  Every scenario runs the cell engine against a fake control plane, a fake agent and a repo host that is a real git
  remote. A quoted short hash such as "aaa1111" is a label for a commit; the steps map it to the commit's real hash.

  Background:
    Given a run for item 515 whose scenarios were signed off
    And the repo's CLAUDE.md says "In commit messages, write `#N`, never `PBI N`."

  Rule: Messages of commits already pushed are not self-review findings

    @ac-1
    Scenario: The self-reviewer's brief says pushed commits' messages aren't findings
      Given the run's branch on the repo host has 3 commits whose bodies say "PBI 515"
      When the cell runs self-review
      Then the self-reviewer's brief says the messages of commits already pushed aren't findings
      And the self-reviewer's brief names the branch head on the repo host as the last pushed commit

    @ac-1
    Scenario: The stage pushes without rewriting the pushed commits
      Given the run's branch on the repo host has 3 commits whose bodies say "PBI 515"
      And the self-reviewer answers APPROVED after one round with one finding on the diff
      And the fix pass adds one commit that fixes the finding
      When the cell runs self-review
      Then the self-reviewer's brief says the messages of commits already pushed aren't findings
      And the stage pushes
      And the branch on the repo host still holds the 3 earlier commits unchanged, their bodies still saying "PBI 515"
      And the branch head on the repo host is the fix pass's commit

    @ac-1
    Scenario: The brief says so even when the repo sets no rule for commit messages
      Given the repo's CLAUDE.md says nothing about commit messages
      And the run's branch on the repo host has 2 commits
      When the cell runs self-review
      Then the self-reviewer's brief says the messages of commits already pushed aren't findings

  Rule: A stage never pushes a branch whose pushed history was rewritten

    @ac-2
    Scenario: A fix pass that rewords the branch head on the repo host fails the attempt without pushing
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the self-reviewer holds one finding in its first round
      And the fix pass rewords the message of commit "aaa1111", leaving the local branch at "bbb2222"
      When the cell runs self-review
      Then the stage doesn't push
      And the branch head on the repo host is still "aaa1111"
      And the attempt fails
      And the attempt's message names the local HEAD "bbb2222"
      And the attempt's message names the branch head "aaa1111"
      And the attempt's message says the branch's history was rewritten

    @ac-2
    Scenario: A fix pass that rewords an older pushed commit fails the attempt without pushing
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the self-reviewer holds one finding in its first round
      And the fix pass rewords the message of the branch's first commit, leaving the local branch at "ccc3333"
      When the cell runs self-review
      Then the stage doesn't push
      And the branch head on the repo host is still "aaa1111"
      And the attempt fails with a message that names "ccc3333", "aaa1111" and that the branch's history was rewritten

    @ac-2
    Scenario: A fix pass that rewrites a pushed commit and then adds a new one still fails without pushing
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the self-reviewer holds one finding in its first round
      And the fix pass squashes the branch's first two commits and then adds one commit, leaving the local branch at "ddd4444"
      When the cell runs self-review
      Then the stage doesn't push
      And the branch head on the repo host is still "aaa1111"
      And the attempt fails with a message that names "ddd4444", "aaa1111" and that the branch's history was rewritten

    @ac-2
    Scenario: A fix pass that resets the branch back past a pushed commit fails without pushing
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the self-reviewer holds one finding in its first round
      And the fix pass drops the branch's last commit, leaving the local branch at its second commit "eee5555"
      When the cell runs self-review
      Then the stage doesn't push
      And the branch head on the repo host is still "aaa1111"
      And the attempt fails with a message that names "eee5555", "aaa1111" and that the branch's history was rewritten

  Rule: A fix pass that only adds commits pushes as today

    @ac-3 @regression
    Scenario: A fix pass that adds one commit pushes it
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the self-reviewer answers APPROVED after one round with one finding
      And the fix pass adds one commit on top of "aaa1111"
      When the cell runs self-review
      Then the stage pushes
      And the branch head on the repo host is the fix pass's commit
      And the attempt doesn't fail

    @ac-3 @regression
    Scenario: Fix passes in several rounds each push their added commits
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the self-reviewer answers APPROVED after two rounds, each with one finding
      And each fix pass adds one commit
      When the cell runs self-review
      Then the branch on the repo host holds both fix passes' commits on top of "aaa1111"
      And the attempt doesn't fail

    @ac-3 @regression
    Scenario: A fix pass that merges the base adds a merge commit and pushes it
      Given the run's branch on the repo host has 3 commits, the last at "aaa1111"
      And the base has moved on by one commit
      And the self-reviewer answers APPROVED after one round with one finding
      And the fix pass merges the base into the branch
      When the cell runs self-review
      Then the stage pushes
      And the branch head on the repo host is the merge commit, whose parents include "aaa1111"
      And the attempt doesn't fail

  Rule: Briefs for the stages that commit name the repo's rule for commit messages

    @ac-4
    Scenario Outline: The <stage> brief names the repo's rule for commit messages
      When the cell runs <stage> and it commits
      Then the brief the <stage> agent got names the repo's rule to write "#N", never "PBI N", in commit messages

      Examples:
        | stage                   |
        | Red                     |
        | Green                   |
        | self-review's fix pass  |

    @ac-4
    Scenario: A rule written further down CLAUDE.md, under its own heading, is still named
      Given the repo's CLAUDE.md has a "Commits" section below several others that says "Reference issues as `#N` in commit messages."
      When the cell runs Green and it commits
      Then the brief the Green agent got names the repo's rule to reference issues as "#N" in commit messages
