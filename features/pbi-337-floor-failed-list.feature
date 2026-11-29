@pbi-337 @db
Feature: Floor lists Failed items waiting for an operator to re-queue them
  A Failed item stays Failed until an operator re-queues it. Today Floor shows an item that failed on main in
  "Waiting on you", but an item whose stage ran out of retries shows nowhere on Floor, so the operator has to find
  it some other way.
  With this item, Floor has a list headed "Failed" that names every Failed item, whichever way it failed. Like
  Floor's other lists, each row shows the item's issue number and its title, and the title links to the item's Run
  detail. Each row also says when the item failed and why: CI failed on its merge to main (`dod_failed`), or a stage
  ran out of retries (`retries_exhausted`). An item that leaves Failed, through an operator's re-queue or some other
  way, is gone from the list the next time Floor loads. With no Failed item, the list says so, as Floor's other
  lists do when they're empty.
  This item doesn't change "Waiting on you" or "Production Line". "The operator opens Floor" means today's Floor,
  unless a scenario says the SPA's.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub, the cells and the clock are fakes. The time is "2026-11-27 12:00" UTC and the viewer's time zone is "UTC",
  unless a scenario says otherwise. The repo is "acme/widgets".

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: a "Failed" list naming each Failed item, its title linked to Run detail
  # ---------------------------------------------------------------------------------------------------------------

  Rule: Floor has a "Failed" list naming every Failed item by its issue number and title, the title opening its Run detail

    @ac-1
    Scenario: A Failed item shows in the "Failed" list with its issue number and title
      Given item 482 "Export orders" is Failed after the event "retries_exhausted"
      When the operator opens Floor
      Then Floor shows a list headed "Failed"
      And "Failed" lists item 482 as "#482" with the title "Export orders"

    @ac-1
    Scenario: The title of a row in "Failed" opens the item's Run detail
      Given item 482 "Export orders" is Failed after the event "retries_exhausted"
      When the operator opens Floor
      Then the title "Export orders" in item 482's row in "Failed" opens item 482's Run detail

    @ac-1
    Scenario: Items that failed either way are all in "Failed"
      Given item 482 "Export orders" is Failed after the event "retries_exhausted"
      And item 483 "Broke main" is Failed after the event "dod_failed"
      And item 484 "Fix login" is Failed after the event "retries_exhausted"
      When the operator opens Floor
      Then "Failed" lists items 482, 483 and 484, and no others

    @ac-1
    Scenario: Items in any other state are not in "Failed"
      Given item 482 is Failed after the event "retries_exhausted"
      And item 60 is InProgress in stage "green"
      And item 61 is Queued
      And item 41 is in SignOff, waiting on the owner's sign-off
      And item 45 is NotReady, having failed "Has acceptance criteria"
      And item 70 is Done
      And item 71 is Accepted, waiting on main
      And item 72 is Abandoned
      When the operator opens Floor
      Then "Failed" lists item 482, and no others

    @ac-1
    Scenario: The SPA's Floor shows the same "Failed" list
      Given item 482 "Export orders" is Failed after the event "retries_exhausted"
      And item 483 "Broke main" is Failed after the event "dod_failed"
      When the operator opens the SPA's Floor
      Then the SPA's Floor shows a list headed "Failed"
      And "Failed" lists item 482 as "#482" with the title "Export orders"
      And "Failed" lists item 483 as "#483" with the title "Broke main"
      And the title "Export orders" in item 482's row in "Failed" opens item 482's Run detail

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: when and why each item failed
  # ---------------------------------------------------------------------------------------------------------------

  Rule: Each row in "Failed" says when the item failed and why

    @ac-2
    Scenario: An item whose stage ran out of retries says so, and when it failed
      Given item 482 went to Failed after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      When the operator opens Floor
      Then item 482's row in "Failed" says it failed at 2026-11-26 09:00
      And item 482's row in "Failed" says it failed because a stage ran out of retries

    @ac-2
    Scenario: An item whose merge failed CI on main says so, and when it failed
      Given item 483 went to Failed after the event "dod_failed" at "2026-11-25 14:30" UTC
      When the operator opens Floor
      Then item 483's row in "Failed" says it failed at 2026-11-25 14:30
      And item 483's row in "Failed" says it failed because CI failed on its merge to main

    @ac-2
    Scenario: Each row gives its own item's reason, not another's
      Given item 482 went to Failed after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      And item 483 went to Failed after the event "dod_failed" at "2026-11-25 14:30" UTC
      When the operator opens Floor
      Then item 482's row in "Failed" says it failed because a stage ran out of retries
      And item 482's row in "Failed" doesn't say CI failed on its merge to main
      And item 483's row in "Failed" says it failed because CI failed on its merge to main
      And item 483's row in "Failed" doesn't say a stage ran out of retries

    @ac-2
    Scenario: The time an item failed shows in the viewer's time zone
      Given the viewer's time zone is "Europe/Berlin"
      And item 482 went to Failed after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      When the operator opens Floor
      Then item 482's row in "Failed" says it failed at 2026-11-26 10:00

    @ac-2
    Scenario: An item that failed, was re-queued and failed again shows its latest failure
      Given item 482 went to Failed after the event "dod_failed" at "2026-11-20 08:00" UTC
      And an operator re-queued item 482 at "2026-11-21 10:00" UTC
      And item 482 went to Failed again after the event "retries_exhausted" at "2026-11-26 09:00" UTC
      When the operator opens Floor
      Then "Failed" lists item 482 once
      And item 482's row in "Failed" says it failed at 2026-11-26 09:00
      And item 482's row in "Failed" says it failed because a stage ran out of retries
      And item 482's row in "Failed" doesn't say CI failed on its merge to main

  # ---------------------------------------------------------------------------------------------------------------
  # AC-3: an item that leaves Failed leaves the list
  # ---------------------------------------------------------------------------------------------------------------

  Rule: An item that leaves Failed is gone from "Failed" the next time Floor loads, and the other Failed items stay

    @ac-3
    Scenario: A Failed item an operator re-queues leaves the list on the next load
      Given item 482 is Failed after the event "retries_exhausted", and its PR didn't merge
      And item 484 is Failed after the event "retries_exhausted"
      And the operator has opened Floor, and "Failed" lists items 482 and 484
      When an operator re-queues item 482 with the reason "the flaky test is fixed"
      And the operator opens Floor again
      Then "Failed" lists item 484
      And "Failed" doesn't list item 482

    @ac-3
    Scenario: A Failed item whose PR merged leaves the list when an operator's re-queue moves it to Accepted
      Given item 483 is Failed after the event "retries_exhausted", and its PR merged into "main"
      And item 484 is Failed after the event "retries_exhausted"
      And the operator has opened Floor, and "Failed" lists items 483 and 484
      When an operator re-queues item 483 with the reason "its work is already on main"
      And the operator opens Floor again
      Then the factory holds item 483 in state "Accepted"
      And "Failed" lists item 484
      And "Failed" doesn't list item 483

    @ac-3
    Scenario: A Failed item the factory's re-check moves back to Accepted leaves the list on the next load
      Given item 483 is Failed after the event "dod_failed"
      And item 484 is Failed after the event "retries_exhausted"
      And the operator has opened Floor, and "Failed" lists items 483 and 484
      When the factory re-checks item 483 and finds its merge no longer counts as breaking main
      And the operator opens Floor again
      Then "Failed" lists item 484
      And "Failed" doesn't list item 483

    @ac-3
    Scenario: Re-queueing the last Failed item leaves the list empty
      Given item 482 is Failed after the event "retries_exhausted", and its PR didn't merge
      And the operator has opened Floor, and "Failed" lists item 482
      When an operator re-queues item 482 with the reason "the flaky test is fixed"
      And the operator opens Floor again
      Then Floor shows a list headed "Failed" that says no item has failed

  # ---------------------------------------------------------------------------------------------------------------
  # AC-4: an empty list says so
  # ---------------------------------------------------------------------------------------------------------------

  Rule: With no Failed item, the "Failed" list says no item has failed

    @ac-4
    Scenario: With nothing in the factory, "Failed" says no item has failed
      Given the factory holds no items
      When the operator opens Floor
      Then Floor shows a list headed "Failed" that says no item has failed

    @ac-4
    Scenario: With work in the factory but none of it Failed, "Failed" says no item has failed
      Given item 60 is InProgress in stage "green"
      And item 61 is Queued
      And item 72 is Abandoned
      When the operator opens Floor
      Then Floor shows a list headed "Failed" that says no item has failed
      And "Failed" lists no items

    @ac-4
    Scenario: With a Failed item, "Failed" doesn't say no item has failed
      Given item 482 is Failed after the event "retries_exhausted"
      When the operator opens Floor
      Then "Failed" lists item 482
      And the "Failed" list doesn't say no item has failed

    @ac-4
    Scenario: The SPA's Floor says no item has failed when none has
      Given the factory holds no items
      When the operator opens the SPA's Floor
      Then the SPA's Floor shows a list headed "Failed" that says no item has failed
