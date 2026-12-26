@pbi-950
Feature: A cell that GitHub fails before its first attempt hands back its claim, so a rate limit charges no death
  The first thing a cell does after it is claimed is ask the cell API for its context: the repo, the branch, the
  base and the pinned config. The cell API reads some of that from GitHub, so while GitHub is failing or the
  factory is holding back for GitHub's rate limit (#826), the cell API answers the cell with a 5xx. The cell tries
  again, as it does for any call (#259), and when its tries run out it ends without reporting anything. Its lease
  then runs out, and the factory counts that as the cell dying (#549). Three such claims in a row send the item to
  Failed, though nothing was wrong with the item or its cell: GitHub just wasn't answering.
  With this item, a cell whose request for its context fails on every try hands its claim back to the factory
  before it ends. The item goes back to Queued at the stage it was claimed at, and the number of times in a row its
  cell has died there stays as it was, neither going up nor starting again from 0. A cell that stops renewing its
  lease without reporting anything still counts as a death, and the third in a row at one stage still sends the
  item to Failed through cell_died, as today.
  "Its tries run out" means the cell has asked for its context as many times as it asks for any call before it
  gives up. The cell waits between tries on a clock the test controls, so no scenario waits real minutes.
  "Its cell dies at green" means the item is claimed at green, its cell stops renewing its lease without reporting
  anything, and the factory finds that the lease has run out.
  The cell API, GitHub and the clock are fakes the test controls. Scenarios tagged @db need Postgres, which each test
  starts for itself, so cells and CI both run them.

  Background:
    Given a fresh factory database with WIP 1 and a review capacity of 3

  Rule: A cell whose request for its context fails on every try hands back its claim, and the item goes back to Queued at the same stage

    @ac-1 @db
    Scenario Outline: A cell whose context request gets <answer> on every try hands back its claim
      Given item "A" is claimed at green and its cell "cell-a" is starting
      And the cell API answers <answer> to every request for cell "cell-a"'s context
      When cell "cell-a"'s tries at its context run out
      Then cell "cell-a" handed its claim back to the factory
      And item "A" is "Queued"
      And item "A"'s run waits to be claimed at green
      And no green attempt was recorded for item "A"

      Examples:
        | answer                                    |
        | 500                                       |
        | 502                                       |
        | 503                                       |
        | 503 naming GitHub's rate-limit reset time |

    @ac-1 @db
    Scenario Outline: A claim handed back at <stage> goes back to Queued at <stage>
      Given item "A" is claimed at <stage> and its cell "cell-a" is starting
      And the cell API answers 502 to every request for cell "cell-a"'s context
      When cell "cell-a"'s tries at its context run out
      Then cell "cell-a" handed its claim back to the factory
      And item "A" is "Queued"
      And item "A"'s run waits to be claimed at <stage>

      Examples:
        | stage       |
        | red         |
        | self-review |
        | address     |

  Rule: The cell hands back its claim with a message naming the call and the cell API's error, and the owner sees it on the item's Run detail

    @ac-1 @db
    Scenario: After a rate limit, Run detail shows that the request for the cell's context failed, with GitHub's reset time
      Given item "A" is claimed at green and its cell "cell-a" is starting
      And the cell API answers 503 naming GitHub's rate-limit reset time "2026-12-26T14:05:00Z" to every request for cell "cell-a"'s context
      When cell "cell-a"'s tries at its context run out
      And the owner reads the answer item "A"'s Run detail is built from
      Then that answer shows a message for item "A" that names the request for the cell's context
      And that message names the cell API's answer 503
      And that message names the reset time "2026-12-26T14:05:00Z"

    @ac-1 @db
    Scenario: After a 502, Run detail shows that the request for the cell's context failed, with the cell API's error
      Given item "A" is claimed at green and its cell "cell-a" is starting
      And the cell API answers 502 with the error "Bad Gateway: GitHub did not answer" to every request for cell "cell-a"'s context
      When cell "cell-a"'s tries at its context run out
      And the owner reads the answer item "A"'s Run detail is built from
      Then that answer shows a message for item "A" that names the request for the cell's context
      And that message names the cell API's answer 502
      And that message names the error "Bad Gateway: GitHub did not answer"
      And that message names no rate-limit reset time

  Rule: A claim handed back because the context request failed leaves the count of deaths in a row as it was

    @ac-1 @db
    Scenario: An item with no deaths still has none after its cell hands back its claim
      Given item "A" is claimed at green and its cell "cell-a" is starting, and its cell has never died before
      And the cell API answers 502 to every request for cell "cell-a"'s context
      When cell "cell-a"'s tries at its context run out
      Then item "A"'s cell has died 0 times in a row at green

    @ac-1 @db
    Scenario: An item whose cell died once still counts one death after its cell hands back its claim
      Given item "A"'s cell died at green and its lease ran out, 1 time
      And item "A" was claimed again at green and its cell "cell-b" is starting
      And the cell API answers 503 naming GitHub's rate-limit reset time to every request for cell "cell-b"'s context
      When cell "cell-b"'s tries at its context run out
      Then item "A"'s cell has died 1 time in a row at green

    @ac-1 @db
    Scenario: The lease time passing after a claim was handed back counts no death
      Given item "A" is claimed at green and its cell "cell-a" is starting, and its cell has never died before
      And the cell API answers 502 to every request for cell "cell-a"'s context
      And cell "cell-a"'s tries at its context ran out
      When the clock passes the end of cell "cell-a"'s lease and the factory checks for leases that ran out
      Then item "A" is "Queued"
      And item "A"'s cell has died 0 times in a row at green

    @ac-1 @db
    Scenario: After two deaths, a handed-back claim keeps the item Queued, and the next death is the third
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again at green and its cell "cell-c" is starting
      And the cell API answers 502 to every request for cell "cell-c"'s context
      When cell "cell-c"'s tries at its context run out
      Then item "A" is "Queued"
      And item "A"'s cell has died 2 times in a row at green
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Failed"

  Rule: Claims that end because the context request failed never send the item to Failed, however many come in a row

    @ac-2 @db
    Scenario: Three claims in a row that GitHub fails at the context request leave the item Queued, not Failed
      Given item "A" is Queued at green, and its cell has never died before
      And the cell API answers 503 naming GitHub's rate-limit reset time to every request for a cell's context
      When item "A" is claimed at green and its cell's tries at its context run out, 3 times in a row
      Then item "A" is "Queued"
      And item "A" is not "Failed"
      And item "A"'s run waits to be claimed at green

    @ac-2 @db
    Scenario: Five claims in a row that GitHub fails at the context request still leave the item Queued
      Given item "A" is Queued at green, and its cell has never died before
      And the cell API answers 502 to every request for a cell's context
      When item "A" is claimed at green and its cell's tries at its context run out, 5 times in a row
      Then item "A" is "Queued"
      And item "A"'s cell has died 0 times in a row at green

    @ac-2 @db
    Scenario: Once GitHub answers again, the item is claimed and its cell carries on to its attempt
      Given item "A" is Queued at green, and its cell has never died before
      And the cell API answers 502 to every request for a cell's context
      And item "A" was claimed at green and its cell's tries at its context ran out, 3 times in a row
      When the cell API answers requests for a cell's context normally again
      And the scheduler ticks
      Then a cell starts for item "A" at green
      And that cell starts a green attempt

  Rule: A cell that stops renewing its lease without reporting still counts as a death, and the third in a row at one stage sends the item to Failed through cell_died

    @ac-3 @db @regression
    Scenario: The third time in a row its cell dies at green, the item goes to Failed through cell_died
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again and is running in cell "cell-c" at green
      When cell "cell-c" dies at green and the factory finds its lease has run out
      Then item "A" is "Failed"
      And item "A"'s move to Failed is recorded as the event "cell_died"
      And item "A"'s move to Failed names the stage "green"

    @ac-3 @db @regression
    Scenario: A cell that read its context and then died before its attempt still counts as a death
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again at green and its cell read its context, then died before it started a green attempt
      When the factory finds that cell's lease has run out
      Then item "A" is "Failed"
      And item "A"'s move to Failed is recorded as the event "cell_died"

    @ac-3 @db @regression
    Scenario: The first and second deaths in a row still send the item back to Queued
      Given item "A" is running in cell "cell-a" at green, and its cell has never died before
      When cell "cell-a" dies at green and the factory finds its lease has run out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Failed"
      And item "A"'s move to Failed is recorded as the event "cell_died"
