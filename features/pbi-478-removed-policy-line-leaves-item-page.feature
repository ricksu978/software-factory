@pbi-478 @db
Feature: The item page stops showing a result for a policy line the policy file no longer has
  A readiness check judges an item against each line of the repo's `dor.md`. Under "Policy results" the item page
  shows the newest result for each line. Today it keeps a line's result by the line's place in the file, so once a
  line leaves `dor.md`, the result an earlier check gave it stays on the item page. The page then says the item
  fails a line the repo no longer asks for. When a line in the middle of the file goes, the line that took its
  place shows beside the old result of the last place, which no line holds any more.
  With this item, once a newer check has judged the file's current lines, the item page shows no result for a line
  the file no longer has. A check that judged no `dor.md` line, such as one that only raised a flag, still leaves
  each line's newest result on the page as today.
  "Item page" means the item's Run detail page.

  Unless a scenario says otherwise, the repo is "acme/widgets". Each readiness check is the poller checking the
  item against the repo's `.factory/dor.md` as it is at that moment, with a fake judge that gives the result the
  scenario names. The board, GitHub, the judge and the clock are fakes. Every scenario needs Postgres, which each
  test starts for itself, so cells and CI both run them.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in
    And item 51 "Add search" is on the board for the repo "acme/widgets"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: a line the policy file no longer has leaves the item page once a newer check judged the current lines
  # ---------------------------------------------------------------------------------------------------------------
  Rule: Once a newer readiness check has judged the dor.md lines the file has now, the item page lists no result for a line the file no longer has

    @ac-1
    Scenario: The last line of dor.md is removed, and its failed result leaves the item page
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
        | The item names its owner                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item names its owner" because "no owner is named" and raised no flag
      And the repo's dor.md now has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page doesn't show "The item names its owner"
      And "Policy results" on item 51's item page doesn't show "no owner is named"
      And "Policy results" on item 51's item page lists 2 rows
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "passed"

    @ac-1
    Scenario: A removed line that passed leaves the item page too
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
        | The item names its owner                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised no flag
      And the repo's dor.md now has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page doesn't show "The item names its owner"
      And "Policy results" on item 51's item page lists 2 rows

    @ac-1
    Scenario: A line removed from the middle of dor.md leaves the item page, and the lines after it show their newest results
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item names its owner                 |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised no flag
      And the repo's dor.md now has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page doesn't show "The item names its owner"
      And "Policy results" on item 51's item page doesn't show "it covers three features"
      And "Policy results" on item 51's item page lists 2 rows
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "passed" with no reason

    @ac-1
    Scenario: Two removed lines both leave the item page
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
        | The item names its owner                 |
        | The item links its design                |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item links its design" because "no design is linked" and raised no flag
      And the repo's dor.md now has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page doesn't show "The item names its owner"
      And "Policy results" on item 51's item page doesn't show "The item links its design"
      And "Policy results" on item 51's item page doesn't show "no design is linked"
      And "Policy results" on item 51's item page lists 2 rows

    @ac-1
    Scenario: A line the newest check failed still shows as failed after another line is removed
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
        | The item names its owner                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item names its owner" because "no owner is named" and raised no flag
      And the repo's dor.md now has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 10:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page doesn't show "The item names its owner"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "failed" because "it covers three features"
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page lists 2 rows

    @ac-1
    Scenario: A removed line stays off the item page when the newest check after it judged no dor.md line
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
        | The item names its owner                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item names its owner" because "no owner is named" and raised no flag
      And the repo's dor.md now has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      And item 51's readiness check at "2026-11-28 11:00" UTC raised the flag "contains what looks like a password" and judged no dor.md line
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page doesn't show "The item names its owner"
      And "Policy results" on item 51's item page doesn't show "no owner is named"
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "passed"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: a newest check that judged no dor.md line leaves each line's newest result on the page, as today
  # ---------------------------------------------------------------------------------------------------------------
  Rule: When the newest readiness check judged no dor.md line, the item page still shows each line's newest result

    @ac-2 @regression
    Scenario: Each line keeps its newest result when the newest check only raised a flag
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised no flag
      And item 51's readiness check at "2026-11-28 10:00" UTC raised the flag "contains what looks like a password" and judged no dor.md line
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "failed" because "it covers three features"
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text contains what looks like a password"

    @ac-2 @regression
    Scenario: Each line keeps its newest result when the newest check judged no line because the factory doesn't know the item's repo
      Given the repo's dor.md has these lines:
        | Every acceptance criterion can be tested |
        | The item fits one Sprint                 |
      And item 51's readiness check at "2026-11-28 09:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised no flag
      And item 51's readiness check at "2026-11-28 10:00" UTC judged no dor.md line because the factory doesn't know the item's repo
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page shows an "engine rule" row as "failed" because "The factory doesn't know this item's repo"
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "failed" because "it covers three features"
