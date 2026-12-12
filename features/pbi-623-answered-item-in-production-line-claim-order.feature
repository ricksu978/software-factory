@pbi-623 @db @regression
Feature: Floor's Production Line shows an item whose sign-off was answered, at its place in the claim order
  Once the owner approves an item's scenarios, or sends them back, or answers an item's question, the item stays in
  SignOff or NeedsInput until a cell claims it and takes the run up again. The factory claims it after the
  final-stage group and ahead of every Queued item of lower priority. Floor's "Production Line" is meant to list the
  queued items in the order the factory will claim them, so the answered item belongs right after the final-stage
  items there, and it stays listed until a cell claims it.
  With this item, "Production Line" lists an answered item at the place the claim takes it: after every final-stage
  item and ahead of every Queued item of lower priority. It keeps that place on every Floor load until a cell claims
  it, and from then on it shows once, as an item in progress.
  "The operator opens Floor" means today's Floor on 7400. "Answered" means the owner approved the scenarios, sent
  them back with changes, or answered the question, and the factory has asked the item nothing newer since.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board,
  GitHub, the cells and the clock are fakes. No cell is free to claim work unless a scenario says otherwise, so an
  answered item stays where it is while the scenario reads it. The factory's review capacity is 10, so the waiting
  brake stays off, unless a scenario says otherwise. An item has no dependencies and no labels unless a scenario
  gives it some, and the board orders the items as the scenario lists them.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in
    And a product owner "Pat" is signed in

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: the answered item sits right after the final-stage item, ahead of lower-priority Queued items
  # ---------------------------------------------------------------------------------------------------------------

  Rule: Production Line lists an answered item right after the final-stage items, ahead of every Queued item of lower priority

    @ac-1
    Scenario: An item whose sign-off was approved is listed right after the final-stage item
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "L" is Queued and has priority 4
      And item "M" is Queued and has priority 5
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, and has priority 3
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists "F", "S", "L", "M", in that order
      And "Waiting on you" doesn't list item "S"

    @ac-1
    Scenario Outline: An item answered by <answer> is listed right after the final-stage item
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "L" is Queued and has priority 4
      And item "S" is in <state>, waiting on the owner, and has priority 3
      And "Pat" <answer> item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists "F", "S", "L", in that order

      Examples:
        | state      | answer                                          |
        | SignOff    | approves the scenarios of                       |
        | SignOff    | sends back the scenarios with changes for       |
        | NeedsInput | answers the question of                         |

    @ac-1
    Scenario: The answered item comes ahead of lower-priority Queued items whose issues are older and that the board ranks first
      Given item "L" is Queued, has priority 4, and its issue was opened on "2026-10-01"
      And item "M" is Queued, has priority 5, and its issue was opened on "2026-10-02"
      And item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, has priority 3, and its issue was opened on "2026-11-20"
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists "F", "S", "L", "M", in that order

    @ac-1
    Scenario: The answered item comes right after a final-stage item even when that item has a lower priority
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 5
      And item "L" is Queued and has priority 4
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, and has priority 1
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists "F", "S", "L", in that order

    @ac-1
    Scenario: The answered item comes after every final-stage item when there are several
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "G" has an open PR, its address claim ended after green passed, and it waits in Queued with priority 3
      And item "L" is Queued and has priority 4
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, and has priority 3
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists "F", "G", "S", "L", in that order

    @ac-1
    Scenario: A Queued item of higher priority stays ahead of the answered item
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "H" is Queued and has priority 1
      And item "L" is Queued and has priority 4
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, and has priority 3
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists "F", "H", "S", "L", in that order

    @ac-1
    Scenario: The answered item keeps its place when more items are queued than Production Line has rows for
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And 12 other items are Queued, each with priority 4
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, and has priority 3
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" shows 10 rows
      And the first two rows of "Production Line" are "F", then "S"
      And under "Production Line" Floor shows a line saying 4 more items are queued

    @ac-1
    Scenario: The SPA's Floor and GET /v1/floor list the answered item at the same place as today's Floor
      Given item "F" has an open PR, is Queued to address requested changes, and has priority 2
      And item "L" is Queued and has priority 4
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios, and has priority 3
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens the SPA's Floor before the scheduler ticks
      And the operator asks the API for GET /v1/floor
      Then the SPA's "Production Line" lists "F", "S", "L", in that order
      And the answer's "Production Line" lists "F", "S", "L", in that order

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: the answered item stays in Production Line until it's claimed
  # ---------------------------------------------------------------------------------------------------------------

  Rule: An answered item shows in Production Line on every Floor load until a cell claims it, then it shows once, as in progress

    @ac-2
    Scenario: The answered item is still listed after polls and scheduler ticks that claim nothing
      Given every cell is busy with another item
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the scheduler ticks once
      And an hour passes
      And the poller reads the board
      And the scheduler ticks once
      And the operator opens Floor
      Then "Production Line" lists item "S"
      And item "S"'s row in "Production Line" reads "Approved, waiting for a cell, resumes at red"
      And "Waiting on you" doesn't list item "S"

    @ac-2
    Scenario: The answered item is listed on each of several Floor loads while it waits
      Given every cell is busy with another item
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios
      And "Pat" approves the scenarios of item "S"
      When the operator opens Floor
      Then "Production Line" lists item "S"
      When 10 minutes pass and the poller reads the board
      And the operator opens Floor again
      Then "Production Line" lists item "S"

    @ac-2
    Scenario: The answered item is still listed while the waiting brake is on
      Given the factory's review capacity is 1
      And item "R" has an open PR and is InReview
      And item "Q" is Queued with no stage behind it
      And item "S" is in SignOff, waiting on the owner's sign-off of its scenarios
      And "Pat" approves the scenarios of item "S"
      When the poller reads the board
      And the operator opens Floor before the scheduler ticks
      Then "Production Line" lists item "S"
      And "Waiting on you" doesn't list item "S"

    @ac-2
    Scenario: Once a cell claims the answered item, it shows once, as in progress
      Given item "S" is in SignOff, waiting on the owner's sign-off of its scenarios
      And "Pat" approves the scenarios of item "S"
      And the operator has opened Floor and seen item "S" in "Production Line"
      When a cell is free and claims work
      And the operator opens Floor again
      Then item "S" is InProgress
      And "Production Line" lists item "S" once, as in progress at stage "red"
      And item "S"'s row in "Production Line" doesn't read "Approved, waiting for a cell"

    @ac-2
    Scenario: An answered item that the factory asks something new leaves Production Line for Waiting on you
      Given every cell is busy with another item
      And item "S" is in NeedsInput, waiting on the owner's answer to a question
      And "Pat" answers the question of item "S"
      And the operator has opened Floor and seen item "S" in "Production Line"
      When the factory asks item "S" a new question
      And the operator opens Floor again
      Then "Waiting on you" lists item "S"
      And "Production Line" doesn't list item "S"
