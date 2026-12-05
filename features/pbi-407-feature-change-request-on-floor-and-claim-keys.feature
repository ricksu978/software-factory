@pbi-407
Feature: Floor shows an item in FeatureChangeRequest, and it lends the final-stage group and priority to the items it depends on
  Since PBI 364, a stage after sign-off can ask to change a locked feature file. The item then moves from
  InProgress to FeatureChangeRequest and waits on the Product Owner, as an item in SignOff waits on its sign-off.
  PBI 366 and PBI 430 already put such an item on Floor: "Waiting on you" lists it beside the SignOff and
  NeedsInput items, oldest first, with how long it has waited, and says it waits on the Product Owner's decision on
  its feature change request. "Production Line", which holds what was Floor's In flight list, leaves it out, as it
  leaves out a SignOff item still waiting on its sign-off. The scenarios for the first two criteria keep that
  working, so they pass before this item is built and carry @regression.
  What this item adds is the claim order (PBI 320). An item that a final-stage item depends on joins the
  final-stage group with that item's priority, and so does every item it depends on in turn, while each item on the
  way is live. An item in SignOff is live, so the group and priority pass through it. An item in FeatureChangeRequest
  isn't live today, so they stop at it: it takes them itself, but the items it depends on don't. With this item, an
  item in FeatureChangeRequest passes them on as an item in SignOff does.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub and the cells are fakes. The factory has one free WIP slot and a review capacity of 3 unless a scenario
  says otherwise, and an item has no dependencies unless a scenario gives it some. "The operator opens Floor" means
  the SPA's Floor.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  Rule: "Waiting on you" lists an item in FeatureChangeRequest beside the SignOff and NeedsInput items, with how long it has waited, and says it waits on a feature change request

    @ac-1 @regression
    Scenario: An item in FeatureChangeRequest takes its place among the sign-offs and questions by how long each has waited
      Given item 41 "Add search" is in SignOff, waiting on the owner's sign-off since 5 hours ago
      And item 48 "Hold empty orders" moved to FeatureChangeRequest 3 hours ago
      And item 42 "Export CSV" is in NeedsInput, waiting on a question asked 1 hour ago
      When the operator opens Floor
      Then "Waiting on you" lists items 41, 48 and 42, in that order
      And item 48's row in "Waiting on you" shows it has waited "3 h"
      And item 48's row in "Waiting on you" says it waits on the Product Owner's decision on its feature change request

    @ac-1 @regression
    Scenario: An item that has waited longest in FeatureChangeRequest comes first
      Given item 48 "Hold empty orders" moved to FeatureChangeRequest 2 days ago
      And item 41 "Add search" is in SignOff, waiting on the owner's sign-off since 5 hours ago
      When the operator opens Floor
      Then "Waiting on you" lists items 48 and 41, in that order
      And item 48's row in "Waiting on you" shows it has waited "2 d"

    @ac-1 @regression
    Scenario: Only the item in FeatureChangeRequest says it waits on a feature change request
      Given item 48 "Hold empty orders" moved to FeatureChangeRequest 3 hours ago
      And item 41 "Add search" is in SignOff, waiting on the owner's sign-off since 5 hours ago
      When the operator opens Floor
      Then item 48's row in "Waiting on you" says it waits on the Product Owner's decision on its feature change request
      And item 41's row in "Waiting on you" says it waits on the owner's sign-off
      And item 41's row in "Waiting on you" doesn't mention a feature change request

    @ac-1 @regression
    Scenario: An item whose feature change request the owner has decided leaves "Waiting on you"
      Given item 48 "Hold empty orders" moved to FeatureChangeRequest 3 hours ago, then the Product Owner approved the change and it is Queued
      When the operator opens Floor
      Then "Waiting on you" doesn't list item 48

  Rule: "Production Line" shows an item in FeatureChangeRequest as it shows a SignOff item waiting on its sign-off

    @ac-2 @regression
    Scenario: Neither an item in FeatureChangeRequest nor one waiting on its sign-off shows on "Production Line"
      Given item 50 "Build the cart" is InProgress in Green
      And item 41 "Add search" is in SignOff, waiting on the owner's sign-off
      And item 48 "Hold empty orders" moved to FeatureChangeRequest 3 hours ago
      When the operator opens Floor
      Then "Production Line" lists item 50
      And "Production Line" doesn't list item 41
      And "Production Line" doesn't list item 48

    @ac-2 @regression
    Scenario: An item in FeatureChangeRequest shows on Floor once, under "Waiting on you"
      Given item 48 "Hold empty orders" moved to FeatureChangeRequest 3 hours ago
      When the operator opens Floor
      Then item 48 shows on Floor once, under "Waiting on you"

  Rule: An item in FeatureChangeRequest passes the final-stage group and priority on to the items it depends on, as an item in SignOff does

    @ac-3
    Scenario: The item that an item in FeatureChangeRequest depends on is claimed ahead of other work
      Given item "A" has an open PR and is InReview, with priority 2
      And item "A" depends on item "B" on the board
      And item "B" moved to FeatureChangeRequest 1 hour ago
      And item "B" depends on item "D" on the board
      And item "X" is Queued and has priority 1
      And item "D" is Queued and has priority 5
      And the board orders the items "X", "D"
      When the poller reads the board
      And the scheduler ticks once
      Then item "D" is "InProgress"
      And item "X" is "Queued"
      And item "B" is "FeatureChangeRequest"

    @ac-3
    Scenario: The item that an item in FeatureChangeRequest depends on takes the final-stage item's priority within the group
      Given item "A" has an open PR and is InReview, with priority 1
      And item "A" depends on item "B" on the board
      And item "B" moved to FeatureChangeRequest 1 hour ago
      And item "B" depends on item "D" on the board
      And item "C" has an open PR, is Queued to address requested changes, and has priority 3
      And item "D" is Queued and has priority 5
      And the board orders the items "C", "D"
      When the poller reads the board
      And the scheduler ticks once
      Then item "D" is "InProgress"
      And item "C" is "Queued"

    @ac-3
    Scenario: Floor and the item pages name the final-stage item that the group and priority come from, through an item in FeatureChangeRequest
      Given item "A" has an open PR and is InReview, with priority 1
      And item "A" depends on item "B" on the board
      And item "B" moved to FeatureChangeRequest 1 hour ago and has priority 4
      And item "B" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      When the poller reads the board
      And the operator opens Floor
      Then Floor shows item "B" as final-stage because of item "A"
      And Floor shows item "B"'s priority as 1, from item "A"
      And Floor shows item "D" as final-stage because of item "A"
      And Floor shows item "D"'s priority as 1, from item "A"
      When the operator opens item "D"'s page
      Then the page shows item "D" is final-stage because item "A" depends on it
      And the page shows priority 1, from item "A"

    @ac-3
    Scenario: The group passes through an item in FeatureChangeRequest to every item further along the dependencies
      Given item "A" has an open PR and is InReview, with priority 2
      And item "A" depends on item "B" on the board
      And item "B" moved to FeatureChangeRequest 1 hour ago
      And item "B" depends on item "E" on the board
      And item "E" depends on item "D" on the board
      And item "X" is Queued and has priority 1
      And items "X", "E" and "D" are Queued, in that board order
      When the poller reads the board
      And the scheduler ticks once
      Then item "D" is "InProgress"
      And items "X" and "E" are "Queued"
      When the operator opens Floor
      Then Floor shows item "E" as final-stage because of item "A"

    @ac-3
    Scenario: Once the Product Owner decides, the item the request held goes on passing the group on from Queued
      Given item "A" has an open PR and is InReview, with priority 1
      And item "A" depends on item "B" on the board
      And item "B" moved to FeatureChangeRequest 1 hour ago
      And item "B" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      When the poller reads the board
      And the operator opens Floor
      Then Floor shows item "D" as final-stage because of item "A"
      When the Product Owner approves item "B"'s feature change request
      And the poller reads the board
      And the operator opens Floor
      Then item "B" is "Queued"
      And Floor shows item "D" as final-stage because of item "A"
      And Floor shows item "D"'s priority as 1, from item "A"

    @ac-3
    Scenario: Once the final-stage item no longer depends on the item in FeatureChangeRequest, the item further along goes back to its own group and priority
      Given item "A" has an open PR and is InReview, with priority 1
      And item "A" depends on item "B" on the board
      And item "B" moved to FeatureChangeRequest 1 hour ago and has priority 5
      And item "B" depends on item "D" on the board
      And item "D" is Queued and has priority 5
      When the poller reads the board
      And the operator opens Floor
      Then Floor shows item "D" as final-stage because of item "A"
      When someone removes item "A"'s dependency on item "B" on the board
      And the poller reads the board
      And the operator opens Floor
      Then Floor doesn't show item "D" as final-stage
      And Floor shows item "D"'s priority as 5
