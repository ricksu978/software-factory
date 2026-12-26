@pbi-583 @db
Feature: An item taken off the board with its issue still open and labelled goes to NeedsInput after two polls, frees its slot and asks the owner whether to withdraw it
  Since #520, an item that a board read leaves out is looked up by its own issue, and it is withdrawn only when that
  issue is closed or has lost the opt-in label. An item a person took off the board while its issue stays open and
  labelled is therefore never withdrawn. It keeps its state for ever: an InProgress item keeps its cell and its WIP
  slot, and nobody is asked what should happen to it.
  With this item, a poll whose board read passes the 90% guard and leaves out an item whose issue is open and labelled
  records a first miss for that item. If the next such poll leaves it out again, the item moves to NeedsInput: its cell
  stops, its WIP slot is freed for the next claim, and its PR stays open. Its question shows on Floor and as a comment on
  its issue, naming both ways out: put the item back on the board to carry on, or close the issue or remove the opt-in
  label to withdraw it. A read that holds the item again clears its miss. An item moved to NeedsInput this way goes back
  to work once a read holds it again, and is withdrawn on the next poll once its issue is closed or loses its label.

  These scenarios run the factory's own GitHub board adapter against a stand-in for GitHub that the test controls, as
  #520's do. The stand-in serves the board 100 items a page and answers a read of one issue from the issue itself. The
  cells, the repo, the readiness judge and the clock are fakes. Every scenario needs Postgres, which each test starts
  for itself, so cells and CI both run them.

  Background:
    Given the board "acme" project 7 holds 30 items, each labelled "factory", so GitHub serves it in 1 page
    And the last poll's board read held all 30 items
    And issue "131" is open and carries the label "factory"

  Rule: A poll that leaves out an item whose issue is open and labelled records a first miss, and moves nothing

    @ac-1
    Scenario: An InProgress item left out of one board read stays InProgress, with its first miss recorded
      Given the factory holds item "131" in state "InProgress" with an open PR
      And item "131"'s cell is running stage "green"
      And GitHub answers the next board read with every item except "131"
      When the poller runs once
      Then the factory holds item "131" in state "InProgress"
      And the poll has recorded a first miss for item "131"
      And item "131"'s cell is still running
      And the item's PR is still open
      And item "131" has no open question

    @ac-1
    Scenario: A board read that fails the 90% guard records no miss, so the next read that leaves the item out is only its first
      Given the board "acme" project 7 holds 250 items, each labelled "factory", so GitHub serves it in 3 pages
      And the last poll's board read held all 250 items
      And the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers the next board read with 200 of the board's items, leaving out "131"
      And GitHub answers the board read after that with every item except "131"
      When the poller runs once
      And the poller runs once more
      Then the first poll failed with an error that says the board read held 200 items where the last read held 250
      And the poll has recorded a first miss for item "131"
      And the factory holds item "131" in state "InProgress"

    @ac-1
    Scenario: A poll that can't read the item's issue records no miss, so the next read that leaves the item out is only its first
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers each of the next 2 board reads with every item except "131"
      And GitHub fails the next read of issue "131"
      When the poller runs once
      And the poller runs once more
      Then the poll has recorded a first miss for item "131"
      And the factory holds item "131" in state "InProgress"

  Rule: An InProgress item left out on two polls in a row moves to NeedsInput, its cell stops and its slot is freed, and its PR stays open

    @ac-2
    Scenario: The second poll that leaves out an InProgress item moves it to NeedsInput and stops its cell
      Given the factory holds item "131" in state "InProgress" with an open PR
      And item "131"'s cell is running stage "green"
      And GitHub answers each of the next 2 board reads with every item except "131"
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      And item "131"'s cell has stopped
      And the item's PR is still open
      And item "131" isn't withdrawn

    @ac-2
    Scenario: The slot the item held goes to the next item in the queue
      Given the factory has 1 WIP slot
      And the factory holds item "131" in state "InProgress" with an open PR
      And item "131"'s cell is running stage "green"
      And the factory holds item "132" in state "Queued"
      And GitHub answers each of the next 2 board reads with every item except "131"
      When the poller runs twice
      And the scheduler ticks once
      Then the factory holds item "131" in state "NeedsInput"
      And the scheduler has claimed item "132"
      And the factory holds item "132" in state "InProgress"

    @ac-2
    Scenario: A third poll that leaves the item out again keeps it in NeedsInput and doesn't withdraw it
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers each of the next 3 board reads with every item except "131"
      When the poller runs 3 times
      Then the factory holds item "131" in state "NeedsInput"
      And the item's PR is still open
      And item "131" isn't withdrawn

  Rule: A read that holds the item again clears its recorded miss, and the item stays where it was

    @ac-3
    Scenario Outline: A <state> item held again after one miss has its miss cleared, so a later miss is only a first one
      Given the factory holds item "131" in state "<state>"
      And GitHub answers the next board read with every item except "131"
      And GitHub answers the board read after that with every item
      And GitHub answers the board read after that with every item except "131"
      When the poller runs once
      Then the poll has recorded a first miss for item "131"
      When the poller runs once more
      Then item "131" has no recorded miss
      And the factory holds item "131" in state "<state>"
      When the poller runs once more
      Then the poll has recorded a first miss for item "131"
      And the factory holds item "131" in state "<state>"

      Examples:
        | state      |
        | Queued     |
        | InProgress |
        | InReview   |

  Rule: An InReview or Queued item left out on two polls in a row moves to NeedsInput too

    @ac-4
    Scenario Outline: A <state> item left out on two polls in a row moves to NeedsInput on the second
      Given the factory holds item "131" in state "<state>"
      And GitHub answers each of the next 2 board reads with every item except "131"
      When the poller runs once
      Then the factory holds item "131" in state "<state>"
      And the poll has recorded a first miss for item "131"
      When the poller runs once more
      Then the factory holds item "131" in state "NeedsInput"
      And item "131" isn't withdrawn

      Examples:
        | state    |
        | Queued   |
        | InReview |

    @ac-4
    Scenario: An InReview item moved to NeedsInput this way keeps its PR open
      Given the factory holds item "131" in state "InReview" with an open PR
      And GitHub answers each of the next 2 board reads with every item except "131"
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      And the item's PR is still open

  Rule: The item's question shows on Floor and as a comment on its issue, and names both ways out

    Background:
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers each of the next 2 board reads with every item except "131"
      And the poller runs twice

    @ac-5
    Scenario: Floor's "Waiting on you" lists the item with its question
      When the operator opens Floor
      Then "Waiting on you" lists item "131"
      And item "131"'s question on Floor says the item was taken off the board while its issue is still open and labelled "factory"

    @ac-5
    Scenario: The question names both ways out, on Floor and in a comment on the issue
      When the operator opens Floor
      Then item "131"'s question on Floor says that putting the item back on the board carries on its run
      And item "131"'s question on Floor says that closing issue "131" or removing its label "factory" withdraws the item
      And issue "131" has a comment that says putting the item back on the board carries on its run
      And issue "131"'s comment says that closing the issue or removing its label "factory" withdraws the item

    @ac-5
    Scenario: A further poll that leaves the item out asks no second question
      Given GitHub answers the next board read with every item except "131"
      When the poller runs once more
      Then issue "131" has exactly one comment asking whether to withdraw the item
      And item "131" has exactly one open question

  Rule: Closing the issue or removing its opt-in label withdraws the item on the next poll, and closes its PR

    @ac-6
    Scenario Outline: An item moved to NeedsInput from <state> is withdrawn when a person <change>
      Given the factory holds item "131" in state "<state>" with an open PR
      And GitHub answers each of the next 3 board reads with every item except "131"
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When a person <change>
      And the poller runs once more
      Then the factory holds item "131" in state "Abandoned"
      And the item's PR is closed

      Examples:
        | state      | change                                       |
        | InProgress | closes issue "131"                           |
        | InProgress | removes the label "factory" from issue "131" |
        | InReview   | closes issue "131"                           |
        | InReview   | removes the label "factory" from issue "131" |

    @ac-6
    Scenario: An item whose issue a person closes is withdrawn, even when the same poll's read holds it again
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers each of the next 2 board reads with every item except "131"
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When a person closes issue "131"
      And GitHub answers the next board read with every item
      And the poller runs once more
      Then the factory holds item "131" in state "Abandoned"
      And the item's PR is closed

  Rule: An item moved to NeedsInput from InProgress goes back to work once a read holds it again

    @ac-7
    Scenario: A read that holds the item again answers its question, and the scheduler claims it at the stage its run resumes at
      Given the factory has 1 WIP slot
      And the factory holds item "131" in state "InProgress" with an open PR
      And item "131"'s cell is running stage "green"
      And GitHub answers each of the next 2 board reads with every item except "131"
      And GitHub answers the board read after that with every item
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When the poller runs once more
      Then item "131"'s question has been answered by the factory, saying the item is back on the board
      And item "131" has no open question
      When the scheduler ticks once
      Then the scheduler has claimed item "131" to resume its run at "green"
      And the factory holds item "131" in state "InProgress"

    @ac-7
    Scenario: The item put back on the board has no recorded miss, so a later miss is only its first
      Given the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers each of the next 2 board reads with every item except "131"
      And GitHub answers the board read after that with every item
      And GitHub answers the board read after that with every item except "131"
      When the poller runs 3 times
      And the scheduler ticks once
      Then the factory holds item "131" in state "InProgress"
      When the poller runs once more
      Then the poll has recorded a first miss for item "131"
      And the factory holds item "131" in state "InProgress"

  Rule: An item moved to NeedsInput from InReview goes back to InReview once a read holds it again, and merges as before

    @ac-8
    Scenario: A read that holds the item again moves it back to InReview
      Given the factory holds item "131" in state "InReview" with an open PR
      And GitHub answers each of the next 2 board reads with every item except "131"
      And GitHub answers the board read after that with every item
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When the poller runs once more
      Then the factory holds item "131" in state "InReview"
      And the item's PR is still open

    @ac-8
    Scenario: Once back in InReview, the poller merges the item's PR under stage 10's rules
      Given "octo" is an allowlisted user
      And the factory holds item "131" in state "InReview" whose open run has PR 57 in "acme/widgets"
      And GitHub answers each of the next 2 board reads with every item except "131"
      And GitHub answers every board read after that with every item
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When the poller runs once more
      Then the factory holds item "131" in state "InReview"
      When "octo" approves PR 57
      And every required check on PR 57 passes
      And PR 57's Definition of Done leaves no line for the person who merges
      And GitHub reports PR 57 as "clean"
      And the poller runs once more
      Then the factory has merged PR 57 with a squash merge
      And the factory holds item "131" in state "Accepted"

    @ac-8
    Scenario: Once back in InReview, a PR that isn't approved isn't merged
      Given the factory holds item "131" in state "InReview" whose open run has PR 57 in "acme/widgets"
      And GitHub answers each of the next 2 board reads with every item except "131"
      And GitHub answers every board read after that with every item
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When the poller runs once more
      Then the factory holds item "131" in state "InReview"
      When GitHub reports PR 57 as "clean", with no approval from an allowlisted user
      And the poller runs once more
      Then the factory hasn't merged PR 57
      And the factory holds item "131" in state "InReview"

  Rule: An answer to the question doesn't send the item back to work while it is still off the board

    @ac-9
    Scenario: The owner answers while the item is still off the board, and the scheduler doesn't claim it
      Given the factory has 1 WIP slot
      And the factory holds item "131" in state "InProgress" with an open PR
      And GitHub answers every board read from now on with every item except "131"
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When the owner answers item "131"'s question with "Carry on"
      And the poller runs once more
      And the scheduler ticks once
      Then the scheduler hasn't claimed item "131"
      And the factory holds item "131" in state "NeedsInput"

    @ac-9
    Scenario: An answered item still off the board doesn't hold back the next item in the queue
      Given the factory has 1 WIP slot
      And the factory holds item "131" in state "InProgress" with an open PR
      And the factory holds item "132" in state "Queued"
      And GitHub answers every board read from now on with every item except "131"
      When the poller runs twice
      Then the factory holds item "131" in state "NeedsInput"
      When the owner answers item "131"'s question with "Carry on"
      And the scheduler ticks once
      Then the scheduler hasn't claimed item "131"
      And the scheduler has claimed item "132"
