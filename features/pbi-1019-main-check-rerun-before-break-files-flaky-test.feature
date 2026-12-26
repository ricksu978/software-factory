@pbi-1019 @db
Feature: The factory re-runs a failed main check once before it records a break, and files the flaky test when the re-run passes
  When CI on a merge commit on main fails a check that the commit's first parent passed, the factory records a break
  of main, charges the merged item, and files a bug item (#255). A flaky test that fails once and passes when run
  again does the same: one unlucky run turns main red, charges an item that did nothing wrong, stops the queue
  behind a bug item, and the flaky test is never looked into.
  With this item, before the factory records such a break it re-runs each check that failed where the first parent
  passed, once, on the merge commit. While the re-run runs, no break is recorded and no item is charged.
  - If the re-run passes, there is no break and no bug item, and the merged item moves on as it would after a
    passing CI. Each test the first run failed gets an open issue labelled `flaky` that names the test, the check,
    the commit and both runs.
  - If the re-run fails again, the factory records the break, charges the merge and files the bug item, as it does
    today.
  A check is re-run once at most on a merge commit, however many times the factory reads that commit's CI.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. GitHub, the board,
  CI and the clock are fakes. The repo is "acme/widgets" and its main branch is "main". Item 482's PR 57 merged into
  "main" as commit "m3rg001", whose first parent is commit "p4r3nt1", and CI passed every check on "p4r3nt1" unless
  a scenario says otherwise.

  Background:
    Given the factory holds item 482 in state "Accepted" after its PR 57 merged into "main" as commit "m3rg001"
    And commit "m3rg001"'s first parent on "main" is commit "p4r3nt1"
    And CI passed every check on commit "p4r3nt1"

  Rule: A check that fails on the merge commit after the first parent passed it is re-run once, and nothing is charged while the re-run runs

    @ac-1
    Scenario: A failed check the first parent passed is re-run once on the merge commit
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      When the factory reads CI on commit "m3rg001"
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time

    @ac-1
    Scenario: While the re-run runs, no break is recorded, no bug item is filed and the item isn't charged
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the re-run of the check "test" on commit "m3rg001" is still running when the factory reads CI again
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has recorded no break of "main"
      And the factory has filed no bug item
      And the factory holds item 482 in state "Accepted"
      And item 482's history shows no move to "Failed"

    @ac-1
    Scenario: While the re-run runs, the Floor doesn't say main is red
      Given the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the re-run of the check "test" on commit "m3rg001" is still running when the factory reads CI again
      And the factory has read CI on commit "m3rg001" twice
      When "octo" opens the Floor
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the Floor doesn't say "main" is red

    @ac-1
    Scenario: Only the checks that failed are re-run, never one that passed
      Given CI ran these checks on commit "m3rg001":
        | check | result  | url                                               |
        | test  | failure | https://github.com/acme/widgets/actions/runs/901  |
        | bdd   | failure | https://github.com/acme/widgets/actions/runs/902  |
        | lint  | success | https://github.com/acme/widgets/actions/runs/903  |
      When the factory reads CI on commit "m3rg001"
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory re-ran the check "bdd" on commit "m3rg001" 1 time
      And the factory re-ran the check "lint" on commit "m3rg001" 0 times

    @ac-1
    Scenario: A check the first parent failed too isn't re-run, while one the first parent passed is
      Given CI failed the check "lint" on commit "p4r3nt1" and passed the check "test"
      And CI failed the checks "lint" and "test" on commit "m3rg001"
      When the factory reads CI on commit "m3rg001"
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory re-ran the check "lint" on commit "m3rg001" 0 times

  Rule: When the re-run passes, there is no break, no bug item, and the merged item moves on as after a passing CI

    @ac-2
    Scenario: A re-run that passes records no break and files no bug item
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has recorded no break of "main"
      And the factory has filed no bug item

    @ac-2
    Scenario: A re-run that passes moves the merged item to Done, as a passing CI does
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory holds item 482 in state "Done"
      And item 482's history shows no move to "Failed"
      And item 482 has no comment saying it failed its Definition of Done

    @ac-2
    Scenario: A re-run that passes leaves the Floor not saying main is red
      Given the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the factory has read CI on commit "m3rg001" twice
      When "octo" opens the Floor
      Then the factory holds item 482 in state "Done"
      And the Floor doesn't say "main" is red

    @ac-2
    Scenario: When two checks were re-run, one still running keeps the item waiting and records no break
      Given CI ran these checks on commit "m3rg001":
        | check | result  | url                                               |
        | test  | failure | https://github.com/acme/widgets/actions/runs/901  |
        | bdd   | failure | https://github.com/acme/widgets/actions/runs/902  |
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the re-run of the check "bdd" on commit "m3rg001" is still running when the factory reads CI again
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory re-ran the check "bdd" on commit "m3rg001" 1 time
      And the factory has recorded no break of "main"
      And the factory has filed no bug item
      And the factory holds item 482 in state "Accepted"

    @ac-2
    Scenario: When every re-run check passes, the item moves to Done with no break
      Given CI ran these checks on commit "m3rg001":
        | check | result  | url                                               |
        | test  | failure | https://github.com/acme/widgets/actions/runs/901  |
        | bdd   | failure | https://github.com/acme/widgets/actions/runs/902  |
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the check "bdd" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/912"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory has recorded no break of "main"
      And the factory has filed no bug item
      And the factory holds item 482 in state "Done"

  Rule: When the re-run passes, each test the first run failed has an open flaky issue naming it, the check, the commit and both runs

    @ac-3
    Scenario: The factory files a flaky issue naming the test, the check, the commit and both runs
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the log of the check "test" on commit "m3rg001" names the failing test "parses the config"
      And no open issue labelled "flaky" in "acme/widgets" names the test "parses the config"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue is open
      And that flaky issue names the test "parses the config"
      And that flaky issue names the check "test"
      And that flaky issue names the commit "m3rg001"
      And that flaky issue links the first run "https://github.com/acme/widgets/actions/runs/901"
      And that flaky issue links the re-run "https://github.com/acme/widgets/actions/runs/911"

    @ac-3
    Scenario: Each of two tests the first run failed has an open flaky issue naming it
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the log of the check "test" on commit "m3rg001" names the failing tests "parses the config" and "reads the board"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then an open issue labelled "flaky" in "acme/widgets" names the test "parses the config", the check "test" and the commit "m3rg001"
      And an open issue labelled "flaky" in "acme/widgets" names the test "reads the board", the check "test" and the commit "m3rg001"

    @ac-3
    Scenario: Tests from two checks that passed on the re-run are each named with their own check
      Given CI ran these checks on commit "m3rg001":
        | check | result  | url                                               |
        | test  | failure | https://github.com/acme/widgets/actions/runs/901  |
        | bdd   | failure | https://github.com/acme/widgets/actions/runs/902  |
      And the log of the check "test" on commit "m3rg001" names the failing test "parses the config"
      And the log of the check "bdd" on commit "m3rg001" names the failing test "signs in"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the check "bdd" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/912"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then an open issue labelled "flaky" in "acme/widgets" names the test "parses the config" and links the runs "https://github.com/acme/widgets/actions/runs/901" and "https://github.com/acme/widgets/actions/runs/911"
      And an open issue labelled "flaky" in "acme/widgets" names the test "signs in" and links the runs "https://github.com/acme/widgets/actions/runs/902" and "https://github.com/acme/widgets/actions/runs/912"

    @ac-3
    Scenario: A test that already has an open flaky issue gets no second issue, and that issue names this commit and both runs
      Given an open issue #900 labelled "flaky" in "acme/widgets" names the test "parses the config"
      And CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the log of the check "test" on commit "m3rg001" names the failing test "parses the config"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then no issue labelled "flaky" was filed in "acme/widgets"
      And issue #900, with its comments, names the check "test" and the commit "m3rg001"
      And issue #900, with its comments, links the runs "https://github.com/acme/widgets/actions/runs/901" and "https://github.com/acme/widgets/actions/runs/911"

    @ac-3
    Scenario: A closed flaky issue for the test doesn't count, so a new open one is filed
      Given a closed issue #890 labelled "flaky" in "acme/widgets" names the test "parses the config"
      And CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the log of the check "test" on commit "m3rg001" names the failing test "parses the config"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue is open
      And that flaky issue names the test "parses the config"

    @ac-3
    Scenario: Reading the same passed re-run many times files the flaky test once
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the log of the check "test" on commit "m3rg001" names the failing test "parses the config"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001" 4 times
      Then exactly one issue labelled "flaky" was filed in "acme/widgets"
      And that flaky issue names the test "parses the config"

  Rule: When the re-run fails again, the factory records the break, charges the merge and files the bug item as before

    @ac-4
    Scenario: A re-run that fails again records the break, charges the item and files one bug item
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" fails again when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has recorded that commit "m3rg001" broke "main"
      And the factory holds item 482 in state "Failed"
      And the factory has filed exactly one bug item
      And the bug item names the merge commit "m3rg001"
      And the bug item names the failed check "test"

    @ac-4
    Scenario: A re-run that fails again files no flaky issue
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the log of the check "test" on commit "m3rg001" names the failing test "parses the config"
      And the check "test" fails again when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has filed exactly one bug item
      And no issue labelled "flaky" was filed in "acme/widgets"

    @ac-4
    Scenario: When one of two re-run checks passes and the other fails again, the break is recorded for the one that failed
      Given CI ran these checks on commit "m3rg001":
        | check | result  | url                                               |
        | test  | failure | https://github.com/acme/widgets/actions/runs/901  |
        | bdd   | failure | https://github.com/acme/widgets/actions/runs/902  |
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the check "bdd" fails again when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/912"
      When the factory reads CI on commit "m3rg001"
      And the factory reads CI on commit "m3rg001" again
      Then the factory re-ran the check "bdd" on commit "m3rg001" 1 time
      And the factory has recorded that commit "m3rg001" broke "main"
      And the factory holds item 482 in state "Failed"
      And the factory has filed exactly one bug item
      And the bug item names the failed check "bdd"

    @ac-4
    Scenario: A re-run that fails again turns the Floor's notice on, naming the commit and its bug item
      Given the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" fails again when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the factory has read CI on commit "m3rg001" twice
      When "octo" opens the Floor
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the Floor says "main" is red
      And that notice names the commit "m3rg001"
      And that notice names the bug item

  Rule: A check is re-run once at most on a merge commit, however often its CI is read

    @ac-5
    Scenario: A re-run that failed again isn't re-run a second time on later reads
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" fails again when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001" 4 times
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has filed exactly one bug item

    @ac-5
    Scenario: A re-run that passed isn't re-run again on later reads
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" passes when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      When the factory reads CI on commit "m3rg001" 4 times
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time

    @ac-5
    Scenario: A re-run still running isn't started again on later reads
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the re-run of the check "test" on commit "m3rg001" is still running when the factory reads CI again
      When the factory reads CI on commit "m3rg001" 4 times
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has recorded no break of "main"

    @ac-5
    Scenario: After the factory restarts, a check already re-run on the merge commit isn't re-run again
      Given CI failed the check "test" on commit "m3rg001", with the URL "https://github.com/acme/widgets/actions/runs/901"
      And the check "test" fails again when it is re-run on commit "m3rg001", at "https://github.com/acme/widgets/actions/runs/911"
      And the factory has read CI on commit "m3rg001" once
      When the control plane restarts
      And the factory reads CI on commit "m3rg001" 3 times
      Then the factory re-ran the check "test" on commit "m3rg001" 1 time
      And the factory has recorded that commit "m3rg001" broke "main"
      And the factory has filed exactly one bug item
