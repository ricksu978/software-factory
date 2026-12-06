@pbi-470
Feature: One board poll reads the board once, however many items the factory holds
  Every five minutes the poller reads the board. Today it pages through the whole board each time it
  needs one item. It reads the board once to list new and changed items, and once more for each item it
  holds, for its PR, its withdrawal, its readiness and its open dependencies. A poll of a board with 300
  items, 40 of them held, pages through all 300 items more than 40 times. That costs minutes and spends
  the token's GitHub rate limit.
  With this item, one poll pages through the board once. Every step of that poll takes each item, its
  fields and its repo from that one read. Reading an item's open dependencies takes the item's repo
  and issue number from the same read, so it asks GitHub only about that issue. A change someone
  makes on the board while a poll runs reaches the item by the end of the next poll, as it does today.
  A board page whose answer holds no project fails the board read with an error that names the board,
  and the next poll tries again.
  These scenarios run the factory's own GitHub board adapter against a stand-in for GitHub that the
  test controls. The stand-in serves the board 100 items a page and counts each page it's asked for.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.

  Rule: One poll pages through the board once, and every step of the poll works from that read

    @ac-1 @db
    Scenario: A poll of a board with many held items asks for each board page once
      Given the board "acme" project 7 holds 250 items, so GitHub serves it in 3 pages
      And the factory holds 40 of those items, spread across the states Eligible, NotReady, Queued, InProgress, InReview and NeedsInput
      When the poller runs once
      Then the poll asked GitHub for each of the board's 3 pages exactly once

    @ac-1 @db
    Scenario: A poll of a one-page board asks for that page once, however many items the factory holds
      Given the board "acme" project 7 holds 30 items, so GitHub serves it in 1 page
      And the factory holds all 30 of those items in state "InReview", each with an open PR
      When the poller runs once
      Then the poll asked GitHub for the board's 1 page exactly once

    @ac-1 @db
    Scenario: Each held item gets its repo, Priority and bug label from the poll's one read
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the board's issue "131" is in the repo "acme/gadgets", has Priority "High" and carries the label "bug"
      And the factory holds item "131" in state "Queued" with no repo, no Priority and no bug label
      When the poller runs once
      Then the factory holds item "131" with the repo "acme/gadgets", Priority "High" and the bug label
      And the poll asked GitHub for each of the board's 2 pages exactly once

    @ac-1 @db
    Scenario: An item's PR is read in the repo the poll's read gave it
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the board's issue "131" is in the repo "acme/gadgets"
      And the factory holds item "131" in state "InReview" with open PR 57
      When a person merges PR 57 in "acme/gadgets"
      And the poller runs once
      Then the factory holds item "131" in state "Accepted"
      And the poll asked GitHub for each of the board's 2 pages exactly once

    @ac-1 @db
    Scenario: An item withdrawn on the board is found withdrawn from the poll's one read
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the factory holds item "131" in state "InReview" with an open PR
      When a person removes the "factory" label from issue "131" on the board
      And the poller runs once
      Then the factory holds item "131" in state "Abandoned"
      And the poll asked GitHub for each of the board's 2 pages exactly once

    @ac-1 @db
    Scenario: An item that's no longer on the board is missed from the poll's one read, not looked for again
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the factory holds item "131" in state "InReview" with an open PR
      And the factory holds item "132" in state "InReview" with an open PR
      When a person removes issue "131" from the board
      And the poller runs once
      Then the factory holds item "131" in state "Abandoned"
      And the poll asked GitHub for each of the board's 2 pages exactly once

  Rule: Reading an item's open dependencies takes its repo and issue number from the poll's read, not from another board read

    @ac-2 @db
    Scenario: The gate reads an item's open dependencies without paging through the board
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the board's issue "131" is in the repo "acme/gadgets" and is blocked by the open issue "90"
      And the factory holds item "131" in state "Eligible"
      And the readiness judge passes every line
      When the poller runs once
      Then the factory holds item "131" in state "Queued", blocked by "90"
      And the poll asked GitHub about the dependencies of issue "131" in the repo "acme/gadgets"
      And the poll asked GitHub for each of the board's 2 pages exactly once

    @ac-2 @db
    Scenario: The dependencies of many held items are read with no board read beyond the poll's one
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the factory holds 10 items in state "Queued", each blocked by an open issue
      When the poller runs once
      Then the poll asked GitHub about the dependencies of each of the 10 items in its own repo
      And the poll asked GitHub for each of the board's 2 pages exactly once

    @ac-2 @db
    Scenario: A closed blocker doesn't count as an open dependency
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And the board's issue "131" is in the repo "acme/gadgets" and is blocked by the closed issue "90" and the open issue "91"
      And the factory holds item "131" in state "Queued", blocked by "90" and "91"
      When the poller runs once
      Then the factory holds item "131" blocked by "91" alone
      And the poll asked GitHub for each of the board's 2 pages exactly once

  Rule: A board change made while a poll runs reaches the item by the end of the next poll, as today

    @ac-3 @db @regression
    Scenario: A new Priority set while a poll runs reaches the item by the end of the next poll
      Given the board's issue "131" has Priority "Low"
      And the factory holds item "131" in state "Queued" with Priority "Low"
      When a person sets issue "131"'s Priority to "High" on the board while the poller runs
      And the poller runs once more
      Then the factory holds item "131" with Priority "High"

    @ac-3 @db @regression
    Scenario: A label removed while a poll runs withdraws the item by the end of the next poll
      Given the factory holds item "131" in state "InReview" with an open PR
      When a person removes the "factory" label from issue "131" on the board while the poller runs
      And the poller runs once more
      Then the factory holds item "131" in state "Abandoned"

  Rule: A board page with no project in GitHub's answer fails the board read with an error that names the board, and the next poll tries again

    @ac-4 @db
    Scenario Outline: A first board page whose answer <answer> fails the poll with an error that names the board
      Given the board "acme" project 7 holds 150 items, so GitHub serves it in 2 pages
      And GitHub answers the board's first page with an answer that <answer>
      When the poller runs once
      Then the poll fails with an error that names the board "acme" project 7
      And the error says GitHub's answer had no project
      And the error is not a TypeError

      Examples:
        | answer                       |
        | names the project as null    |
        | leaves the project out       |

    @ac-4 @db
    Scenario: A later board page with no project fails the poll in the same way
      Given the board "acme" project 7 holds 250 items, so GitHub serves it in 3 pages
      And GitHub answers the board's second page with an answer that names the project as null
      When the poller runs once
      Then the poll fails with an error that names the board "acme" project 7
      And the error says GitHub's answer had no project
      And the error is not a TypeError

    @ac-4 @db @regression
    Scenario: The poll after a board page with no project tries again and takes the board's items in
      Given the board "acme" project 7 holds a new issue "131" labelled "factory" that the factory has never seen
      And GitHub answers the board's first page once with an answer that names the project as null
      When the poller runs once
      And the poller runs once more
      Then the factory holds item "131" in state "Eligible"
