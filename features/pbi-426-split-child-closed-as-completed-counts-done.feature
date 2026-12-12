@pbi-426
Feature: A split parent counts a child whose issue was closed as completed as Done
  A Split parent moves to Done once every child the factory filed for it is Done (#226), and since #451 a parent
  whose children have all closed, some as Not Done, closes as Partially Done. Both read only the state the factory
  holds each child in. A child a person finished and closed by hand, as completed, is never Done in the factory: it
  may never have entered the factory, or the factory may hold it in any state. Such a child holds its parent open,
  or makes the parent Partially Done, though its work is finished.
  With this item, a filed child counts as Done when the factory holds it in Done or when its issue is closed as
  completed on GitHub, whatever state the factory holds it in. A child whose issue is closed as not planned or as a
  duplicate doesn't count as Done, and neither does a child whose issue is open, so the parent stays Split. The
  comment the factory posts on the parent lists each child. A child closed by hand with no factory PR is listed as
  closed by hand, with no PR link. A parent whose children are all Done in the factory closes as it does today.
  Each scenario about a parent that stays Split also polls a second Split parent with one child Done in the factory
  and one closed by hand as completed. That second parent must move to Done in the same poll, which shows the poll
  told the two apart.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. The board,
  the repo, the readiness judge and the coding model are fakes. The fake repo records how each issue was closed:
  as completed, as not planned or as a duplicate.

  Background:
    Given a repo "acme/shop" whose board's backlog status is "Backlog" and whose opt-in label is "factory"
    And a parent issue "Checkout redesign" in "acme/shop" on that board, carrying the label "factory"
    And the readiness judge finds the parent issue oversized
    And the coding model proposes a split of the parent issue into "Card payments", "Bank transfers" and "Payment receipts"
    And the factory has polled the backlog twice, filing every child and taking the parent's label off
    And the factory holds the parent issue in state "Split"

  Rule: A child whose issue was closed as completed counts as Done, whatever state the factory holds it in

    @ac-1 @db
    Scenario: A parent whose last child was closed as completed before it entered the factory moves to Done
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed before it entered the factory
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent's final stage is Done, not Partially Done
      And the parent issue is closed as completed
      And the parent's history shows exactly one move from "Split" to "Done"

    @ac-1 @db
    Scenario Outline: A parent whose last child was closed as completed while the factory held it in <state> moves to Done
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed while the factory held it in state "<state>"
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent's final stage is Done, not Partially Done
      And the parent issue is closed as completed
      And the parent's history shows exactly one move from "Split" to "Done"

      Examples:
        | state      |
        | NotReady   |
        | Eligible   |
        | Queued     |
        | InProgress |
        | InReview   |
        | Failed     |
        | Abandoned  |

    @ac-1 @db
    Scenario: A parent whose children were all closed as completed by hand, none Done in the factory, moves to Done
      Given a person closed child "Card payments" as completed before it entered the factory
      And a person closed child "Bank transfers" as completed while the factory held it in state "Queued"
      And a person closed child "Payment receipts" as completed while the factory held it in state "InProgress"
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent's final stage is Done, not Partially Done
      And the parent issue is closed as completed

    @ac-1 @db
    Scenario: A parent with a child closed by hand stays Split while another child is still being worked, and moves to Done once it is Done
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And a person closed child "Bank transfers" as completed before it entered the factory
      And the factory holds child "Payment receipts" in state "InProgress"
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Split"
      And the parent issue is still open
      When the factory now holds child "Payment receipts" in state "Done", closed by PR 63
      And the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent's final stage is Done, not Partially Done

    @ac-1 @db
    Scenario: A sub-issue a person added by hand doesn't hold back a parent whose filed child was closed by hand
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed before it entered the factory
      And a person has added an open issue "Gift cards" to the parent issue as a sub-issue
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent issue is closed as completed

    @ac-1 @db
    Scenario: Later polls leave a parent closed through a hand-closed child Done, with one comment
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed before it entered the factory
      When the factory polls the backlog three more times
      Then the factory holds the parent issue in state "Done"
      And the parent's history shows exactly one move from "Split" to "Done"
      And the parent's history shows no move after its move to "Done"
      And the parent issue has one comment saying its children are done

  Rule: A child whose issue was closed as not planned or as a duplicate doesn't count as Done, and the parent stays Split

    Background:
      Given a second parent issue "Loyalty points" in "acme/shop" on that board, carrying the label "factory"
      And the readiness judge finds the second parent issue oversized
      And the coding model proposes a split of the second parent issue into "Earn points" and "Spend points"
      And the factory has polled the backlog twice more, filing every child of the second parent and taking its label off
      And the factory holds the second parent issue in state "Split"
      And the factory holds child "Earn points" in state "Done", closed by PR 71
      And a person closed child "Spend points" as completed before it entered the factory
      And the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62

    @ac-2 @db
    Scenario Outline: A parent whose child was closed as <reason> stays Split
      Given a person closed child "Payment receipts" as <reason> before it entered the factory
      When the factory polls the backlog once more
      Then the factory holds the second parent issue in state "Done"
      And the factory holds the parent issue in state "Split"
      And the parent issue is still open
      And the parent issue has no comment saying its children are done

      Examples:
        | reason      |
        | not planned |
        | a duplicate |

    @ac-2 @db
    Scenario: A parent stays Split across later polls while its child stays closed as not planned
      Given a person closed child "Payment receipts" as not planned before it entered the factory
      When the factory polls the backlog three more times
      Then the factory holds the second parent issue in state "Done"
      And the factory holds the parent issue in state "Split"
      And the parent's history shows no move after "split_filed"

    @ac-2 @db
    Scenario: A child closed as not planned, then reopened and closed as completed, counts as Done
      Given a person closed child "Payment receipts" as not planned before it entered the factory
      And the factory has polled the backlog once more
      And the factory holds the parent issue in state "Split"
      And a person has reopened child "Payment receipts" and closed it as completed
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent's final stage is Done, not Partially Done

  Rule: A child whose issue is open doesn't count as Done, whatever state the factory holds it in, and the parent stays Split

    Background:
      Given a second parent issue "Loyalty points" in "acme/shop" on that board, carrying the label "factory"
      And the readiness judge finds the second parent issue oversized
      And the coding model proposes a split of the second parent issue into "Earn points" and "Spend points"
      And the factory has polled the backlog twice more, filing every child of the second parent and taking its label off
      And the factory holds the second parent issue in state "Split"
      And the factory holds child "Earn points" in state "Done", closed by PR 71
      And a person closed child "Spend points" as completed before it entered the factory
      And the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62

    @ac-3 @db
    Scenario Outline: A parent whose child's issue is open while the factory holds it in <state> stays Split
      Given the factory holds child "Payment receipts" in state "<state>"
      And child "Payment receipts" is open on GitHub
      When the factory polls the backlog once more
      Then the factory holds the second parent issue in state "Done"
      And the factory holds the parent issue in state "Split"
      And the parent issue is still open
      And the parent issue has no comment saying its children are done

      Examples:
        | state      |
        | NotReady   |
        | Eligible   |
        | Queued     |
        | InProgress |
        | InReview   |
        | Failed     |
        | Abandoned  |

    @ac-3 @db
    Scenario: A parent whose child's issue is open and has never entered the factory stays Split
      Given child "Payment receipts" has never carried the label "factory"
      And child "Payment receipts" is open on GitHub
      When the factory polls the backlog once more
      Then the factory holds the second parent issue in state "Done"
      And the factory holds the parent issue in state "Split"
      And the parent issue is still open
      And the parent issue has no comment saying its children are done

    @ac-3 @db
    Scenario: A child closed as completed and then reopened doesn't count as Done
      Given a person closed child "Payment receipts" as completed before it entered the factory
      And a person has reopened child "Payment receipts"
      When the factory polls the backlog once more
      Then the factory holds the second parent issue in state "Done"
      And the factory holds the parent issue in state "Split"
      And the parent issue is still open
      And the parent issue has no comment saying its children are done

  Rule: The comment on the parent lists each child, and a child closed by hand with no factory PR is listed as closed by hand, with no PR link

    @ac-4 @db
    Scenario: The comment pairs each Done child with its PR and lists a child closed by hand as closed by hand
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed before it entered the factory
      When the factory polls the backlog once more
      Then the parent issue has one comment saying its children are done
      And that comment lists each child with how it closed:
        | child            | closed by      |
        | Card payments    | PR 61          |
        | Bank transfers   | PR 62          |
        | Payment receipts | closed by hand |

    @ac-4 @db
    Scenario: A child closed by hand carries no PR link and isn't called Not Done in the comment
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed while the factory held it in state "InProgress"
      And the factory recorded no PR for child "Payment receipts"
      When the factory polls the backlog once more
      Then the parent issue has one comment saying its children are done
      And that comment lists child "Payment receipts" as closed by hand
      And that comment gives no PR link for child "Payment receipts"
      And that comment doesn't say child "Payment receipts" closed as Not Done
      And that comment doesn't say the parent is Partially Done

    @ac-4 @db
    Scenario: A parent whose children were all closed by hand gets a comment listing each as closed by hand, with no PR link
      Given a person closed child "Card payments" as completed before it entered the factory
      And a person closed child "Bank transfers" as completed before it entered the factory
      And a person closed child "Payment receipts" as completed before it entered the factory
      When the factory polls the backlog once more
      Then the parent issue has one comment saying its children are done
      And that comment lists each child with how it closed:
        | child            | closed by      |
        | Card payments    | closed by hand |
        | Bank transfers   | closed by hand |
        | Payment receipts | closed by hand |
      And that comment gives no PR link

    @ac-4 @db
    Scenario: The factory closes the parent as completed after the comment that lists a child closed by hand
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And a person closed child "Payment receipts" as completed before it entered the factory
      When the factory polls the backlog once more
      Then the parent issue is closed as completed
      And the parent issue was closed after the comment saying its children are done was posted

  Rule: A parent whose children are all Done in the factory closes as it does today

    @ac-5 @regression @db
    Scenario: A parent whose children are all Done in the factory moves to Done and is closed as completed
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And the factory holds child "Payment receipts" in state "Done", closed by PR 63
      When the factory polls the backlog once more
      Then the factory holds the parent issue in state "Done"
      And the parent's history shows exactly one move from "Split" to "Done"
      And the parent issue is closed as completed
      And the parent issue was closed after the comment saying its children are done was posted

    @ac-5 @regression @db
    Scenario: The comment on a parent whose children are all Done in the factory pairs each child with its PR
      Given the factory holds child "Card payments" in state "Done", closed by PR 61
      And the factory holds child "Bank transfers" in state "Done", closed by PR 62
      And the factory holds child "Payment receipts" in state "Done", closed by PR 63
      When the factory polls the backlog once more
      Then the parent issue has one comment saying its children are done
      And that comment pairs each child with the PR that closed it:
        | child            | PR |
        | Card payments    | 61 |
        | Bank transfers   | 62 |
        | Payment receipts | 63 |
