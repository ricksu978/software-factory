@pbi-535
Feature: Green fails when it leaves uncommitted changes in the working tree
  Today Green's gate checks the scenarios, the unit suite, lint and the lock, and reads only the commit at HEAD.
  When Green's agent leaves work it never committed, such as an edited source file, a staged file or a new file,
  the gate can pass on the tree as it stands while the commit the factory pushes lacks that work. Self-review and
  the PR then judge a commit that isn't what passed.
  With this item, Green passes only when its working tree is clean once the attempt ends. A modified tracked file,
  a staged file or an untracked file that git doesn't ignore fails the attempt, and the failure reason lists every
  uncommitted path. The engine leaves those changes where they are: it neither commits nor stashes them. Files git
  ignores, such as build output, don't count. Spec §6's Green row says so.
  In these scenarios the cell engine runs against a fake control plane, a fake agent, a fake repo host and a fake
  clock, in a real git checkout. The repo's Definition of Done names no CI check, so Green's gate runs in the cell,
  and the repo's commands pass unless a scenario says otherwise.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's Definition of Done names no CI check
    And the repo's ".gitignore" ignores "dist/" and "coverage/"
    And Green's agent commits its implementation as commit "c0ffee1"
    And every scenario and the full unit suite pass at "c0ffee1"

  Rule: Green passes only with a clean working tree

    @ac-1
    Scenario: A modified tracked file left uncommitted fails a Green whose scenarios and tests pass
      Given Green's agent then edits the tracked file "src/totals.ts" and doesn't commit the edit
      When the cell runs green once
      Then the green attempt ends as failed
      And the green attempt doesn't end as passed

    @ac-1
    Scenario: A Green that commits nothing but leaves a tracked file modified fails
      Given Green's agent makes no commit
      And Green's agent edits the tracked file "src/totals.ts" and doesn't commit the edit
      When the cell runs green once
      Then the green attempt ends as failed

    @ac-2
    Scenario: A staged but uncommitted file fails Green
      Given Green's agent then edits the tracked file "src/vat.ts" and stages it without committing
      When the cell runs green once
      Then the green attempt ends as failed

    @ac-2
    Scenario: A new file that is staged but uncommitted fails Green
      Given Green's agent then creates the file "src/rounding.ts" and stages it without committing
      When the cell runs green once
      Then the green attempt ends as failed

    @ac-3
    Scenario: An untracked file that git doesn't ignore fails Green
      Given Green's agent then creates the file "src/scratch.ts" and neither stages nor commits it
      When the cell runs green once
      Then the green attempt ends as failed

    @ac-3
    Scenario: An untracked file inside a new folder fails Green
      Given Green's agent then creates the file "notes/todo.md" in a new folder and neither stages nor commits it
      When the cell runs green once
      Then the green attempt ends as failed

  Rule: The failure reason lists every uncommitted path

    @ac-4
    Scenario: The reason names the one uncommitted path
      Given Green's agent then edits the tracked file "src/totals.ts" and doesn't commit the edit
      When the cell runs green once
      Then the green attempt ends as failed
      And the green attempt's failure reason names "src/totals.ts"
      And the green attempt's failure reason says the working tree has uncommitted changes

    @ac-4
    Scenario: The reason lists every uncommitted path, whatever kind of change each one is
      Given Green's agent then edits the tracked file "src/totals.ts" and doesn't commit the edit
      And Green's agent edits the tracked file "src/vat.ts" and stages it without committing
      And Green's agent creates the file "src/scratch.ts" and neither stages nor commits it
      And Green's agent creates the file "notes/todo.md" in a new folder and neither stages nor commits it
      When the cell runs green once
      Then the green attempt ends as failed
      And the green attempt's failure reason names each of these paths:
        | path           |
        | src/totals.ts  |
        | src/vat.ts     |
        | src/scratch.ts |
        | notes/todo.md  |

    @ac-4
    Scenario: The reason names no git-ignored path beside the uncommitted ones
      Given Green's agent then edits the tracked file "src/totals.ts" and doesn't commit the edit
      And Green's agent writes the ignored file "dist/totals.js"
      When the cell runs green once
      Then the green attempt ends as failed
      And the green attempt's failure reason names "src/totals.ts"
      And the green attempt's failure reason doesn't name "dist/totals.js"

  Rule: A Green that failed on uncommitted changes goes no further than Green

    @ac-5
    Scenario: Neither self-review nor open-pr runs after Green fails on uncommitted changes
      Given Green's agent leaves the tracked file "src/totals.ts" modified and uncommitted on every attempt
      When the cell runs
      Then every green attempt ends as failed
      And the self-review stage didn't run for item 482
      And the open-pr stage didn't run for item 482
      And no PR was opened for item 482

    @ac-5
    Scenario: The item's run doesn't advance past Green after one failed attempt
      Given Green's agent then edits the tracked file "src/totals.ts" and doesn't commit the edit
      When the cell runs green once
      Then the green attempt ends as failed
      And the item's run doesn't resume from "self-review"
      And the item's run doesn't resume from "open-pr"

  Rule: The engine leaves the uncommitted changes in the worktree untouched

    @ac-6
    Scenario: A modified file stays modified, uncommitted and unstashed after the failure
      Given Green's agent then writes "export const total = 42;" to the tracked file "src/totals.ts" and doesn't commit it
      When the cell runs green once
      Then the green attempt ends as failed
      And the worktree's "src/totals.ts" reads "export const total = 42;"
      And "src/totals.ts" is still modified and uncommitted in the worktree
      And the branch's head is still "c0ffee1"
      And the worktree has no stash entries

    @ac-6
    Scenario: Staged and untracked files keep their state after the failure
      Given Green's agent then edits the tracked file "src/vat.ts" and stages it without committing
      And Green's agent creates the file "src/scratch.ts" with the text "draft" and neither stages nor commits it
      When the cell runs green once
      Then the green attempt ends as failed
      And "src/vat.ts" is still staged and uncommitted in the worktree, with Green's edit
      And "src/scratch.ts" is still untracked in the worktree and reads "draft"
      And the branch's head is still "c0ffee1"
      And the worktree has no stash entries
      And the branch on the repo host doesn't hold "src/scratch.ts"

  Rule: A clean Green passes as before

    @ac-7 @regression
    Scenario: A Green that commits all its work passes and advances to self-review
      Given Green's agent leaves no uncommitted change
      And the self-reviewer approves in its first round without a new commit
      When the cell runs
      Then the green attempt ends as passed
      And the cell ran these stages, in order:
        | stage       |
        | red         |
        | green       |
        | self-review |

  Rule: Files git ignores don't fail the clean-tree check

    @ac-8 @regression
    Scenario: Ignored build output alone doesn't fail Green
      Given Green's agent then writes the ignored files "dist/totals.js" and "coverage/lcov.info"
      And Green's agent leaves no other uncommitted change
      When the cell runs green once
      Then the green attempt ends as passed

    @ac-8 @regression
    Scenario: A rewrite of an ignored file that was already there doesn't fail Green
      Given the worktree already holds the ignored file "dist/totals.js" before Green starts
      And Green's agent then rewrites the ignored file "dist/totals.js"
      And Green's agent leaves no other uncommitted change
      When the cell runs green once
      Then the green attempt ends as passed

  Rule: Spec §6 states the clean-tree rule for Green

    @ac-9
    Scenario: The Green row of spec §6's stage table says Green passes only with a clean working tree
      When a reader reads the stage table in spec §6 of the design spec
      Then the table's Green row says Green passes only when its working tree is clean
