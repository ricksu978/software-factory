@pbi-339 @db
Feature: The item page shows only the newest readiness check's flags under "Policy results"
  A readiness check judges an item against each line of the repo's `dor.md`, and it can also raise flags about the
  item's text, such as "contains what looks like a password". Under "Policy results" the item page shows the
  newest result for each `dor.md` line. A flag shows as a row whose criterion is "readiness flag", failed, with
  the flag as its reason. Today a flag that an earlier check raised stays on the item page after a newer check
  raises none, so the page says the item still fails a flag that the newest check cleared. When the newest check
  raises two flags, the page shows only one of them.
  With this item, the flags under "Policy results" are the newest readiness check's flags and no others. No flag
  shows when the newest check raised none, and each one shows when it raised several. Each `dor.md` line still
  shows the newest check's result for it.
  "Item page" means the item's Run detail page.

  Unless a scenario says otherwise, the repo is "acme/widgets", and its `.factory/dor.md` has two lines:
  "Every acceptance criterion can be tested" and "The item fits one Sprint". Each readiness check is the poller
  checking the item, with a fake judge that gives the result the scenario names. The board, GitHub, the judge and
  the clock are fakes. Every scenario needs Postgres, which each test starts for itself, so cells and CI both run
  them.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in
    And item 51 "Add search" is on the board for the repo "acme/widgets"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: a newer check that raised no flag clears the flags of earlier checks
  # ---------------------------------------------------------------------------------------------------------------
  Rule: When the newest readiness check raised no flag, the item page lists no flag, and each dor.md line shows the newest check's result

    @ac-1
    Scenario: A flag an earlier check raised is gone once the newest check raises none and passes every line
      Given item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised the flag "contains what looks like a password"
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists no "readiness flag" row
      And "Policy results" on item 51's item page doesn't show "contains what looks like a password"
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "passed"

    @ac-1
    Scenario: Every flag an earlier check raised is gone once the newest check raises none
      Given item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised the flags "contains what looks like a password" and "names a customer"
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists no "readiness flag" row
      And "Policy results" on item 51's item page doesn't show "contains what looks like a password"
      And "Policy results" on item 51's item page doesn't show "names a customer"

    @ac-1
    Scenario: A line that failed beside the flag shows as passed, with no reason, once the newest check passes it
      Given item 51's readiness check at "2026-11-28 09:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised the flag "contains what looks like a password"
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists no "readiness flag" row
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "passed" with no reason
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"

    @ac-1
    Scenario: A line the newest check failed still shows as failed with its reason after the newest check clears the flag
      Given item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised the flag "contains what looks like a password"
      And item 51's readiness check at "2026-11-28 10:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists no "readiness flag" row
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "failed" because "it covers three features"
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"

    @ac-1
    Scenario: A flag raised two checks back stays gone after two checks in a row raise none
      Given item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised the flag "contains what looks like a password"
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      And item 51's readiness check at "2026-11-28 11:00" UTC passed every dor.md line and raised no flag
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists no "readiness flag" row
      And "Policy results" on item 51's item page shows "Every acceptance criterion can be tested" as "passed"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "passed"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: each flag the newest check raised shows as failed with its reason
  # ---------------------------------------------------------------------------------------------------------------
  Rule: When the newest readiness check failed a flag, the item page lists each flag it raised as failed, with its reason

    @ac-2
    Scenario: Both flags the newest check raised show as failed, each with its reason
      Given item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised the flags "contains what looks like a password" and "names a customer"
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists 2 "readiness flag" rows
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text contains what looks like a password"
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text names a customer"

    @ac-2
    Scenario: The newest check's flags show, and the flag only an earlier check raised doesn't
      Given item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised the flag "links a private document"
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised the flags "contains what looks like a password" and "names a customer"
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists 2 "readiness flag" rows
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text contains what looks like a password"
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text names a customer"
      And "Policy results" on item 51's item page doesn't show "links a private document"

    @ac-2
    Scenario: Flags the newest check raises again after a clean check show as failed, each with its reason
      Given item 51's readiness check at "2026-11-28 09:00" UTC passed every dor.md line and raised the flag "links a private document"
      And item 51's readiness check at "2026-11-28 10:00" UTC passed every dor.md line and raised no flag
      And item 51's readiness check at "2026-11-28 11:00" UTC failed "The item fits one Sprint" because "it covers three features" and raised the flags "contains what looks like a password" and "names a customer"
      When the operator opens item 51's item page
      Then "Policy results" on item 51's item page lists 2 "readiness flag" rows
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text contains what looks like a password"
      And "Policy results" on item 51's item page shows a "readiness flag" row as "failed" because "The item text names a customer"
      And "Policy results" on item 51's item page shows "The item fits one Sprint" as "failed" because "it covers three features"
      And "Policy results" on item 51's item page doesn't show "links a private document"
