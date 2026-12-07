@pbi-560 @local
Feature: main passes CI again after commit 95b2b13 turned it red
  Commit 95b2b13, the merge of PR #516 for PBI 514 (bug items first, then the final-stage group, then priority,
  then the oldest issue), failed CI on main. Every merge onto main since then waits on it, and the factory claims
  this bug item ahead of the rest of the queue.
  CI on main runs these checks, in order: the type check, the build, the AppHost's type check and lint, the unit
  tests and the BDD scenarios not tagged @local. This item is done when CI, run on GitHub against the commit that
  fixes main, passes every one of them.
  The scenario reads CI's verdict on GitHub for the newest commit of the item's branch, so it is tagged @local: CI
  itself can't wait on its own verdict. CI's verdict is "passed" only when every check above passed.

  Rule: CI passes every check on the commit that fixes main

    @ac-1
    Scenario: CI passes on the commit that fixes main
      Given the newest commit of this item's branch
      When CI has finished its run on that commit
      Then CI's verdict on that commit is "passed"
