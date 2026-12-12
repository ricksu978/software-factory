@pbi-617 @db
Feature: The cell API asks again before it says a just-pushed commit isn't on the run's branch
  A cell pushes a commit to its run's branch and then asks the cell API, through /checks, for that
  commit's checks. The cell API first makes sure the commit is one of the branch's own commits. Today
  it asks GitHub once, and GitHub can take a few seconds to show a commit that was just pushed. So the
  cell API answers 400, saying the commit isn't on the branch, for a commit that is on its way. A 400
  is never retried, so the cell's attempt ends on a commit that was fine.
  With this item, when GitHub says the commit isn't on the branch, the cell API waits and asks again,
  for up to about 30 seconds. When the commit shows up in that time, the cell API answers with its
  checks. When it never does, the cell API answers 400 naming the commit and the branch, as today.
  A commit that GitHub already shows on the branch is answered at once, with no wait.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them,
  against a fake repo host that stands in for GitHub, on a clock the test moves, so waiting seconds
  takes none.

  Background:
    Given item "617" was claimed, so its run is in progress on branch "factory/pbi-617-r1"
    And the repo host has checks for commit "a1b2c3d4e5f6"

  Rule: A commit the branch gains within a few seconds is answered with its checks

    @ac-1
    Scenario Outline: A commit that reaches the branch <delay> after the cell asks is answered with its checks
      Given commit "a1b2c3d4e5f6" isn't on the branch yet
      And the repo host shows it on the branch <delay> after the cell asks
      When the cell asks /checks for commit "a1b2c3d4e5f6" with its token
      Then the cell API answers 200
      And the answer holds the checks for commit "a1b2c3d4e5f6"
      And the cell API asked the repo host about the commit more than once

      Examples:
        | delay      |
        | 2 seconds  |
        | 10 seconds |

  Rule: A commit that never reaches the branch is refused within about 30 seconds

    @ac-2
    Scenario: A commit that never reaches the branch is refused with 400 naming the commit and the branch
      Given commit "a1b2c3d4e5f6" never reaches the branch
      When the cell asks /checks for commit "a1b2c3d4e5f6" with its token
      Then the cell API answers 400
      And the answer's error names commit "a1b2c3d4e5f6" and branch "factory/pbi-617-r1"
      And the cell API asked the repo host about the commit again before it answered
      And the cell API answered no more than 35 seconds after the cell asked

  Rule: A commit already on the branch is answered without waiting

    @ac-3 @regression
    Scenario: A commit already on the branch is answered at once
      Given commit "a1b2c3d4e5f6" is on the branch
      When the cell asks /checks for commit "a1b2c3d4e5f6" with its token
      Then the cell API answers 200
      And the answer holds the checks for commit "a1b2c3d4e5f6"
      And the cell API answered without the clock moving
