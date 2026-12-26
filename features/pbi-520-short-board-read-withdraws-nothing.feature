@pbi-520
Feature: A board read that comes back short withdraws nothing, so one bad read can't abandon the queue
  Every poll reads the board once, and every step of the poll takes its items from that read (PBI 470). Today an
  item the factory holds that the read leaves out counts as withdrawn: the poll closes its PR and moves it to
  Abandoned. A Split parent then counts that child as closed. So a read that comes back short, with only the
  board's first page for example, abandons every held item on the later pages, closes their PRs, and can close a
  Split parent whose children were still being worked on.
  Spec §5 names two grounds for withdrawing an item: its issue is closed, or it has lost the opt-in label. Being left
  out of one board read is neither. With this item, an item a read leaves out is looked up by its own issue, and it is
  withdrawn only on one of those two grounds. A Split parent counts a child as closed only when the child's issue
  says so. And a read that holds fewer than 90% of the items the last read held ends the poll with an error that
  names both counts, before anything is withdrawn or closed, so the next poll reads the board again.
  An item that really lost its label or closed is still withdrawn on the next poll, as today.
  These scenarios run the factory's own GitHub board adapter against a stand-in for GitHub that the test controls.
  The stand-in serves the board 100 items a page, can be told to answer a read with fewer pages or fewer items than
  the board holds, and answers a read of one issue from the issue itself. Every scenario needs Postgres, which each
  test starts for itself, so cells and CI both run them. The repo and the readiness judge are fakes.

  Rule: An item a board read leaves out is withdrawn only if its own issue is closed or has lost the opt-in label

    Background:
      Given the board "acme" project 7 holds 30 items, each labelled "factory", so GitHub serves it in 1 page
      And the last poll's board read held all 30 items

    @ac-1
    Scenario Outline: A <state> item that a board read leaves out, its issue open and labelled, stays <state>
      Given the factory holds item "131" in state "<state>" with an open PR
      And issue "131" is open and carries the label "factory"
      And GitHub answers the next board read with every item except "131"
      When the poller runs once
      Then the factory holds item "131" in state "<state>"
      And the item's PR is still open
      And the poll read issue "131" directly

      Examples:
        | state      |
        | Queued     |
        | InProgress |
        | InReview   |
        | NeedsInput |

    @ac-1
    Scenario Outline: A <state> item that a board read leaves out, its issue open and labelled, stays <state> and isn't gated away
      Given the factory holds item "131" in state "<state>"
      And issue "131" is open and carries the label "factory"
      And GitHub answers the next board read with every item except "131"
      When the poller runs once
      Then the factory holds item "131" in a state other than "Abandoned"
      And the item's history shows no move "withdrawn"
      And the poll read issue "131" directly

      Examples:
        | state    |
        | Eligible |
        | NotReady |

    @ac-1
    Scenario: An item a board read leaves out whose issue is closed is withdrawn, and its PR closes
      Given the factory holds item "131" in state "InProgress" with an open PR
      And a person has closed issue "131"
      And GitHub answers the next board read with every item except "131"
      When the poller runs once
      Then the factory holds item "131" in state "Abandoned"
      And the item's PR is closed
      And the poll read issue "131" directly

    @ac-1
    Scenario: An item a board read leaves out whose issue lost the opt-in label is withdrawn, and its PR closes
      Given the factory holds item "131" in state "InReview" with an open PR
      And a person has removed the label "factory" from issue "131"
      And GitHub answers the next board read with every item except "131"
      When the poller runs once
      Then the factory holds item "131" in state "Abandoned"
      And the item's PR is closed
      And the poll read issue "131" directly

    @ac-1
    Scenario: An item a person took off the board, its issue still open and labelled, isn't withdrawn
      Given the factory holds item "131" in state "InProgress" with an open PR
      And a person has removed issue "131" from the board, leaving it open and labelled "factory"
      When the poller runs once
      Then the factory holds item "131" in state "InProgress"
      And the item's PR is still open

    @ac-1
    Scenario: An item a board read leaves out whose issue can't be read stays put, and the next poll looks again
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers the next board read with every item except "131"
      And GitHub fails the next read of issue "131"
      When the poller runs once
      Then the factory holds item "131" in state "InProgress"
      And the item's PR is still open
      And the poll reports that it couldn't read issue "131"

  Rule: A Split parent counts a child as closed only when the child's issue says it's closed

    Background:
      Given the board "acme" project 7 holds 30 items, each labelled "factory", so GitHub serves it in 1 page
      And the last poll's board read held all 30 items
      And the factory holds parent "#40 Checkout redesign" in state "Split", with children "#41 Card payments", "#42 Bank transfers" and "#43 Payment receipts" recorded
      And the factory holds children "#41" and "#42" in state "Done"

    @ac-2
    Scenario: A child a board read leaves out, its issue open, keeps its Split parent open
      Given the factory holds child "#43" in state "InProgress" with an open PR
      And issue "#43" is open and carries the label "factory"
      And GitHub answers the next board read with every item except "#43"
      When the poller runs once
      Then the factory holds parent "#40" in state "Split"
      And issue "#40" is still open
      And issue "#40" has no comment saying every child of its split is closed
      And the factory holds child "#43" in state "InProgress"

    @ac-2
    Scenario: A child left out of several board reads in a row, its issue open, never closes its Split parent
      Given the factory holds child "#43" in state "Queued"
      And issue "#43" is open and carries the label "factory"
      And GitHub answers each of the next 3 board reads with every item except "#43"
      When the poller runs 3 times
      Then the factory holds parent "#40" in state "Split"
      And issue "#40" is still open
      # Since #583, the second read in a row that leaves the child out moves it to NeedsInput, which doesn't close it.
      And the factory holds child "#43" in state "NeedsInput"

    @ac-2
    Scenario: A child a board read leaves out whose issue is closed counts as closed, and its parent closes
      Given the factory holds child "#43" in state "InProgress" with an open PR
      And a person has closed issue "#43"
      And GitHub answers the next board read with every item except "#43"
      When the poller runs once
      Then the factory holds child "#43" in state "Abandoned"
      And the factory holds parent "#40" in state "Done" as Partially Done
      And issue "#40" has a comment saying child "#43 Payment receipts" closed as Not Done
      And the poll read issue "#43" directly

  Rule: A board read with fewer than 90% of the items the last read held ends the poll with an error, and nothing is withdrawn or closed

    Background:
      Given the board "acme" project 7 holds 250 items, each labelled "factory", so GitHub serves it in 3 pages
      And the last poll's board read held all 250 items

    @ac-3
    Scenario: A read holding fewer than 90% of the last read's items ends the poll with an error naming both counts
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers the next board read with 200 of the board's items, leaving out "131"
      When the poller runs once
      Then the poll fails with an error that says the board read held 200 items where the last read held 250
      And the factory holds item "131" in state "InProgress"
      And the item's PR is still open

    @ac-3
    Scenario: A short read withdraws no item and closes no PR or issue, even one that really closed
      Given the factory holds item "131" in state "InReview" with an open PR
      And the factory holds item "132" in state "InProgress" with an open PR
      And a person has closed issue "132"
      And GitHub answers the next board read with 100 of the board's items, leaving out "131" and "132"
      When the poller runs once
      Then the poll fails with an error that says the board read held 100 items where the last read held 250
      And the factory holds item "131" in state "InReview"
      And the factory holds item "132" in state "InProgress"
      And no PR was closed during the poll
      And no issue was closed during the poll

    @ac-3
    Scenario: A short read closes no Split parent
      Given the factory holds parent "#40" in state "Split", with children "#41" and "#42" recorded
      And the factory holds child "#41" in state "Done"
      And the factory holds child "#42" in state "InProgress" with an open PR
      And GitHub answers the next board read with 100 of the board's items, leaving out "#42"
      When the poller runs once
      Then the poll fails with an error that says the board read held 100 items where the last read held 250
      And the factory holds parent "#40" in state "Split"
      And issue "#40" is still open
      And the factory holds child "#42" in state "InProgress"

    @ac-3
    Scenario: The poll after a short read reads the board again and carries on
      Given the factory holds item "131" in state "InReview" with an open PR
      And GitHub answers the next board read with 100 of the board's items, leaving out "131"
      And a person has removed the label "factory" from issue "131"
      When the poller runs once
      And the poller runs once more
      Then the first poll failed with an error that says the board read held 100 items where the last read held 250
      And the second poll read every page of the board
      And the second poll ended without an error
      And the factory holds item "131" in state "Abandoned"

    @ac-3
    Scenario: A read holding exactly 90% of the last read's items isn't short, and the items it leaves out are read directly
      Given the factory holds item "131" in state "InProgress" with an open PR
      And issue "131" is open and carries the label "factory"
      And GitHub answers the next board read with 225 of the board's items, leaving out "131"
      When the poller runs once
      Then the poll ended without an error
      And the factory holds item "131" in state "InProgress"
      And the poll read issue "131" directly

  Rule: An item that really lost its label or closed is still withdrawn on the next poll, as today

    Background:
      Given the board "acme" project 7 holds 150 items, each labelled "factory", so GitHub serves it in 2 pages
      And the last poll's board read held all 150 items

    @ac-4 @regression
    Scenario Outline: A <state> item whose label a person removed is withdrawn on the next poll, and its PR closes
      Given the factory holds item "131" in state "<state>" with an open PR
      When a person removes the "factory" label from issue "131" on the board
      And the poller runs once
      Then the factory holds item "131" in state "Abandoned"
      And the item's PR is closed

      Examples:
        | state      |
        | InProgress |
        | InReview   |

    @ac-4 @regression
    Scenario Outline: A <state> item a person closed is withdrawn on the next poll, and its PR closes
      Given the factory holds item "131" in state "<state>" with an open PR
      When a person closes issue "131" on the board
      And the poller runs once
      Then the factory holds item "131" in state "Abandoned"
      And the item's PR is closed

      Examples:
        | state      |
        | InProgress |
        | InReview   |

    @ac-4 @regression
    Scenario Outline: An <state> item whose label a person removed is withdrawn on the next poll
      Given the factory holds item "131" in state "<state>"
      When a person removes the "factory" label from issue "131" on the board
      And the poller runs once
      Then the factory holds item "131" in state "Abandoned"

      Examples:
        | state    |
        | Eligible |
        | NotReady |

  Rule: A read holding only the board's first page moves no held item on a later page and closes no PR or issue

    @ac-5
    Scenario: A first-page-only read of a 3-page board leaves the InProgress, Queued and Split items on later pages as they were
      Given the board "acme" project 7 holds 250 items, each labelled "factory", so GitHub serves it in 3 pages
      And the last poll's board read held all 250 items
      And the factory holds item "150" on page 2 in state "InProgress" with an open PR
      And the factory holds item "160" on page 2 in state "Queued"
      And the factory holds parent "#240" on page 3 in state "Split", with children "#241" and "#242" on page 3 recorded
      And the factory holds child "#241" in state "Done"
      And the factory holds child "#242" in state "InProgress" with an open PR
      And GitHub answers the next board read with the board's first page alone, as though it had no more
      When the poller runs once
      Then the factory holds item "150" in state "InProgress"
      And the factory holds item "160" in state "Queued"
      And the factory holds parent "#240" in state "Split"
      And the factory holds child "#242" in state "InProgress"
      And no PR was closed during the poll
      And no issue was closed during the poll

    @ac-5
    Scenario: A first-page-only read too large to count as short still moves none of the items on the later page
      Given the board "acme" project 7 holds 105 items, each labelled "factory", so GitHub serves it in 2 pages
      And the last poll's board read held all 105 items
      And the factory holds item "101" on page 2 in state "InProgress" with an open PR
      And the factory holds item "102" on page 2 in state "Queued"
      And the factory holds parent "#103" on page 2 in state "Split", with children "#104" and "#105" on page 2 recorded
      And the factory holds child "#104" in state "Done"
      And the factory holds child "#105" in state "InProgress" with an open PR
      And issues "101", "102", "#103" and "#105" are open and carry the label "factory"
      And GitHub answers the next board read with the board's first page alone, as though it had no more
      When the poller runs once
      Then the factory holds item "101" in state "InProgress"
      And the factory holds item "102" in state "Queued"
      And the factory holds parent "#103" in state "Split"
      And the factory holds child "#105" in state "InProgress"
      And no PR was closed during the poll
      And no issue was closed during the poll
