@pbi-474 @db
Feature: Floor's Failed list leaves out an item whose issue is closed
  Today Floor's "Failed" list names every Failed item, and "Waiting on you" shows "Failed on main" for every item
  that failed on main. An item stays there even after a person closes its issue, so the owner keeps seeing work
  they've already let go of, and the list never empties.
  With this item, a Failed item whose issue is closed, as completed or as not planned, is gone from "Failed" by the
  end of the next poll. An item that failed on main whose issue is closed no longer shows "Failed on main" under
  "Waiting on you" either. Reopening the issue brings the item back to "Failed" by the end of the next poll, with
  when it last went to Failed and why, as today. A Failed item whose issue is open stays listed as today, and with
  no Failed item whose issue is open, the list says "No item has failed".
  "The operator opens Floor" means today's Floor, unless a scenario says the SPA's.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub, the cells and the clock are fakes. The time is "2026-11-27 12:00" UTC and the viewer's time zone is "UTC",
  unless a scenario says otherwise. The repo is "acme/widgets".

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: a Failed item whose issue is closed leaves "Failed" by the end of the next poll
  # ---------------------------------------------------------------------------------------------------------------

  Rule: A Failed item whose issue is closed, as completed or as not planned, isn't listed under "Failed" after the next poll

    @ac-1
    Scenario Outline: A Failed item whose issue is closed as <closed as> leaves "Failed" after the next poll
      Given item 482 "Export orders" is Failed after the event "<event>"
      And item 484 "Fix login" is Failed after the event "retries_exhausted"
      When a person closes item 482's issue as <closed as>
      And the poller runs once
      And the operator opens Floor
      Then "Failed" doesn't list item 482
      And "Failed" lists item 484

      Examples:
        | closed as   | event             |
        | completed   | retries_exhausted |
        | not planned | retries_exhausted |
        | completed   | dod_failed        |
        | not planned | dod_failed        |

    @ac-1
    Scenario: Only the item whose issue was closed leaves "Failed"
      Given item 482 is Failed after the event "retries_exhausted"
      And item 483 is Failed after the event "dod_failed"
      And item 484 is Failed after the event "retries_exhausted"
      When a person closes item 483's issue as not planned
      And the poller runs once
      And the operator opens Floor
      Then "Failed" lists items 482 and 484, and no others

    @ac-1
    Scenario: A Failed item whose issue is closed stays out of "Failed" over later polls
      Given item 482 is Failed after the event "retries_exhausted"
      And item 484 is Failed after the event "retries_exhausted"
      When a person closes item 482's issue as completed
      And the poller runs once
      And the poller runs once
      And the poller runs once
      And the operator opens Floor
      Then "Failed" doesn't list item 482
      And "Failed" lists item 484

    @ac-1
    Scenario: The SPA's Floor leaves out a Failed item whose issue is closed
      Given item 482 "Export orders" is Failed after the event "retries_exhausted"
      And item 484 "Fix login" is Failed after the event "retries_exhausted"
      When a person closes item 482's issue as completed
      And the poller runs once
      And the operator opens the SPA's Floor
      Then "Failed" doesn't list item 482
      And "Failed" lists item 484 as "#484" with the title "Fix login"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: an item that failed on main whose issue is closed doesn't show "Failed on main" in "Waiting on you"
  # ---------------------------------------------------------------------------------------------------------------

  Rule: An item that failed on main whose issue is closed doesn't show "Failed on main" under "Waiting on you"

    @ac-2
    Scenario Outline: An item that failed on main whose issue is closed as <closed as> leaves "Waiting on you"
      Given item 52 "Broke main" is Failed after the event "dod_failed"
      And item 53 "Also broke main" is Failed after the event "dod_failed"
      When a person closes item 52's issue as <closed as>
      And the poller runs once
      And the operator opens Floor
      Then "Waiting on you" doesn't list item 52
      And no row in "Waiting on you" shows "Failed on main" for item 52
      And item 53's row in "Waiting on you" shows "Failed on main"

      Examples:
        | closed as   |
        | completed   |
        | not planned |

    @ac-2
    Scenario: With the only item that failed on main closed, "Waiting on you" shows no "Failed on main" row
      Given item 52 "Broke main" is Failed after the event "dod_failed"
      And item 41 is in SignOff, waiting on the owner's sign-off
      When a person closes item 52's issue as completed
      And the poller runs once
      And the operator opens Floor
      Then "Waiting on you" lists item 41
      And no row in "Waiting on you" shows "Failed on main"

    @ac-2
    Scenario: The SPA's Floor shows no "Failed on main" for an item whose issue is closed
      Given item 52 "Broke main" is Failed after the event "dod_failed"
      When a person closes item 52's issue as not planned
      And the poller runs once
      And the operator opens the SPA's Floor
      Then "Waiting on you" doesn't list item 52
      And no row in "Waiting on you" shows "Failed on main"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-3: reopening the issue brings the item back to "Failed" with when and why it failed
  # ---------------------------------------------------------------------------------------------------------------

  Rule: Reopening the issue lists the item under "Failed" again after the next poll, with when it last went to Failed and why

    @ac-3
    Scenario: A Failed item whose stage ran out of retries is back in "Failed" once its issue is reopened
      Given item 482 "Export orders" went to Failed after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      When a person closes item 482's issue as completed
      And the poller runs once
      And the operator opens Floor
      Then "Failed" doesn't list item 482
      When a person reopens item 482's issue
      And the poller runs once
      And the operator opens Floor again
      Then "Failed" lists item 482 as "#482" with the title "Export orders"
      And item 482's row in "Failed" says it failed at 2026-11-26 09:00
      And item 482's row in "Failed" says it failed because a stage ran out of retries

    @ac-3
    Scenario: An item that failed on main is back in "Failed" once its issue is reopened
      Given item 483 "Broke main" went to Failed after the event "dod_failed" at "2026-11-25 14:30" UTC
      When a person closes item 483's issue as not planned
      And the poller runs once
      And the operator opens Floor
      Then "Failed" doesn't list item 483
      When a person reopens item 483's issue
      And the poller runs once
      And the operator opens Floor again
      Then "Failed" lists item 483 as "#483" with the title "Broke main"
      And item 483's row in "Failed" says it failed at 2026-11-25 14:30
      And item 483's row in "Failed" says it failed because CI failed on its merge to main

    @ac-3
    Scenario: A reopened item shows when it last went to Failed, not an earlier failure
      Given item 482 went to Failed after the event "dod_failed" at "2026-11-20 08:00" UTC
      And an operator re-queued item 482 at "2026-11-21 10:00" UTC
      And item 482 went to Failed again after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      When a person closes item 482's issue as completed
      And the poller runs once
      And the operator opens Floor
      Then "Failed" doesn't list item 482
      When a person reopens item 482's issue
      And the poller runs once
      And the operator opens Floor again
      Then "Failed" lists item 482 once
      And item 482's row in "Failed" says it failed at 2026-11-26 09:00
      And item 482's row in "Failed" says it failed because a stage ran out of retries
      And item 482's row in "Failed" doesn't say CI failed on its merge to main

  # ---------------------------------------------------------------------------------------------------------------
  # AC-4: a Failed item whose issue is open stays listed; with no open Failed item the list says so
  # ---------------------------------------------------------------------------------------------------------------

  Rule: A Failed item whose issue is open stays listed as today, and with no open Failed item the list says "No item has failed"

    @ac-4 @regression
    Scenario: A Failed item whose issue is open stays in "Failed" over a poll, with when and why it failed
      Given item 482 "Export orders" went to Failed after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      And item 482's issue is open
      When the poller runs once
      And the operator opens Floor
      Then "Failed" lists item 482 as "#482" with the title "Export orders"
      And item 482's row in "Failed" says it failed at 2026-11-26 09:00
      And item 482's row in "Failed" says it failed because a stage ran out of retries

    @ac-4 @regression
    Scenario: An item that failed on main whose issue is open still shows "Failed on main" in "Waiting on you"
      Given item 52 "Broke main" is Failed after the event "dod_failed"
      And item 52's issue is open
      When the poller runs once
      And the operator opens Floor
      Then "Failed" lists item 52
      And item 52's row in "Waiting on you" shows "Failed on main"

    @ac-4 @regression
    Scenario: With no Failed item at all, "Failed" says "No item has failed"
      Given item 60 is InProgress in stage "green"
      And item 61 is Queued
      When the poller runs once
      And the operator opens Floor
      Then Floor shows a list headed "Failed" that says no item has failed

    @ac-4
    Scenario: With every Failed item's issue closed, "Failed" says "No item has failed"
      Given item 482 is Failed after the event "retries_exhausted"
      And item 483 is Failed after the event "dod_failed"
      When a person closes item 482's issue as completed
      And a person closes item 483's issue as not planned
      And the poller runs once
      And the operator opens Floor
      Then Floor shows a list headed "Failed" that says no item has failed
      And "Failed" lists no items

    @ac-4
    Scenario: The SPA's Floor says "No item has failed" when every Failed item's issue is closed
      Given item 482 is Failed after the event "retries_exhausted"
      When a person closes item 482's issue as not planned
      And the poller runs once
      And the operator opens the SPA's Floor
      Then the SPA's Floor shows a list headed "Failed" that says no item has failed
