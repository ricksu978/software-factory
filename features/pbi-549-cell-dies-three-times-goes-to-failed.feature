@pbi-549
Feature: An item whose cell dies three times in a row at one stage goes to Failed, so a cell that keeps running out of memory can't loop forever
  A cell that dies mid-stage, for example because it hit its memory cap (#519), never reports its attempt. When
  its lease runs out, the factory closes the attempt as stopped, with a message saying the cell's lease ran out
  (#239), and sends the item back to Queued. The scheduler then claims it again at the same stage. A stopped
  attempt uses up none of the stage's retries, so a run that always runs a cell out of memory at one stage loops
  for ever: claim, die, lease runs out, Queued, claim again.
  With this item, when an item's lease runs out for the third time in a row at the same stage, the item goes to
  Failed instead of Queued. Floor's "Failed" list shows it with a message that names the stage and says its cell
  died three times there. A lease that runs out once or twice in a row still sends the item back to Queued, as
  today.
  Only a cell that died counts. A claim that a restart being prepared (#140, #301) or a drain (#379, #393) ended
  records the same move back to Queued, but it doesn't count toward the three, and neither does a lease that ran
  out at a different stage. An attempt that ends any other way, passed or failed, starts the count again.
  "Its cell dies at green" means the item is claimed at green, its cell starts or is about to start a green
  attempt, the cell dies without reporting, and the factory finds the cell's lease has run out.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.

  Background:
    Given a fresh factory database with WIP 1 and a review capacity of 3
    And green allows 2 retries

  Rule: When an item's lease runs out for the third time in a row at the same stage, the item goes to Failed

    @ac-1 @db
    Scenario: The third time in a row its cell dies at green, the item goes to Failed, not back to Queued
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again and is running in cell "cell-c" at green
      When cell "cell-c" dies at green and the factory finds its lease has run out
      Then item "A" is "Failed"
      And item "A"'s run is no longer waiting to be claimed at green
      And cell "cell-c"'s green attempt is recorded as stopped, with a message saying the cell's lease ran out

    @ac-1 @db
    Scenario: A Failed item that died three times isn't claimed again
      Given item "A"'s cell died at green and its lease ran out, 3 times in a row
      When the scheduler ticks
      Then no cell starts for item "A"
      And item "A" is "Failed"

    @ac-1 @db
    Scenario: The third death counts even when that cell died before it started its attempt
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again at green and its cell died before it started a green attempt
      When the factory finds that cell's lease has run out
      Then item "A" is "Failed"

    @ac-1 @db
    Scenario Outline: The third death in a row at <stage> sends the item to Failed at any stage
      Given item "A"'s cell died at <stage> and its lease ran out, 2 times in a row
      And item "A" was claimed again and is running in cell "cell-c" at <stage>
      When cell "cell-c" dies at <stage> and the factory finds its lease has run out
      Then item "A" is "Failed"

      Examples:
        | stage       |
        | red         |
        | self-review |
        | address     |

  Rule: Floor's "Failed" list shows such an item with a message naming the stage and saying its cell died three times there

    @ac-1 @db
    Scenario Outline: Floor's "Failed" list names the stage at which the cell died three times
      Given the control plane is running with a fake board
      And an operator is signed in
      And item 482 "Export orders" went to Failed because its cell died at <stage> and its lease ran out, 3 times in a row
      When the operator opens Floor
      Then "Failed" lists item 482 as "#482" with the title "Export orders"
      And item 482's row in "Failed" names the stage "<stage>"
      And item 482's row in "Failed" says its cell died three times at that stage
      And item 482's row in "Failed" doesn't say a stage ran out of retries

      Examples:
        | stage |
        | green |
        | red   |

    @ac-1 @db
    Scenario: Each Failed row gives its own reason, next to an item whose cell died three times
      Given the control plane is running with a fake board
      And an operator is signed in
      And item 482 "Export orders" went to Failed because its cell died at green and its lease ran out, 3 times in a row
      And item 483 "Fix login" is Failed after the event "retries_exhausted"
      When the operator opens Floor
      Then item 482's row in "Failed" says its cell died three times at the stage "green"
      And item 483's row in "Failed" says it failed because a stage ran out of retries
      And item 483's row in "Failed" doesn't say its cell died three times

    @ac-1 @db
    Scenario: The SPA's Floor shows the same message for an item whose cell died three times
      Given the control plane is running with a fake board
      And an operator is signed in
      And item 482 "Export orders" went to Failed because its cell died at green and its lease ran out, 3 times in a row
      When the operator opens the SPA's Floor
      Then "Failed" lists item 482 as "#482" with the title "Export orders"
      And item 482's row in "Failed" says its cell died three times at the stage "green"

  Rule: A lease that runs out once or twice in a row still sends the item back to Queued, as today

    @ac-2 @db @regression
    Scenario: The first time its cell dies at green, the item goes back to Queued at green
      Given item "A" is running in cell "cell-a" at green, and its cell has never died before
      When cell "cell-a" dies at green and the factory finds its lease has run out
      Then item "A" is "Queued"
      And item "A"'s run waits to be claimed at green
      And cell "cell-a"'s green attempt is recorded as stopped, with a message saying the cell's lease ran out

    @ac-2 @db @regression
    Scenario: The second time in a row its cell dies at green, the item still goes back to Queued and is claimed again
      Given item "A"'s cell died at green and its lease ran out, 1 time
      And item "A" was claimed again and is running in cell "cell-b" at green
      When cell "cell-b" dies at green and the factory finds its lease has run out
      Then item "A" is "Queued"
      And item "A"'s run waits to be claimed at green
      When the scheduler ticks
      Then a cell starts for item "A" at green

  Rule: A claim that a restart or a drain ended doesn't count toward the three, and neither does a lease that ran out at another stage

    @ac-3 @db
    Scenario Outline: A claim that <ending> doesn't count, so the item goes to Failed only on the third death after it
      Given item "A"'s claim at green ended because <ending>
      And item "A" was claimed again at green
      When item "A"'s cell dies at green and its lease runs out
      And item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Failed"

      Examples:
        | ending                                                                     |
        | a restart was being prepared and its cell stopped its green attempt        |
        | a restart was being prepared and its cell ended at the boundary after red  |
        | the factory was draining and its cell ended at the boundary after red      |

    @ac-3 @db
    Scenario Outline: Three claims in a row that <ending> don't send the item to Failed
      Given item "A"'s claim at green ended because <ending>, 3 times in a row
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Failed"

      Examples:
        | ending                                                              |
        | a restart was being prepared and its cell stopped its green attempt |
        | the factory was draining and its cell's green attempt failed        |

    @ac-3 @db
    Scenario: Deaths at red don't count toward the three at green
      Given item "A"'s cell died at red and its lease ran out, 2 times in a row
      And item "A" was claimed again, red passed, and its cell died at green and its lease ran out
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Failed"
      And item "A"'s move to Failed names the stage "green"

  Rule: An attempt that ends any other way, passed or failed, starts the count again

    @ac-4 @db
    Scenario: A green attempt that fails between deaths starts the count again
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again and is running in cell "cell-c" at green
      When cell "cell-c"'s green attempt fails its checks, with retries left
      And cell "cell-c" dies at green during its next green attempt and the factory finds its lease has run out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at green, and its cell dies at green and its lease runs out
      Then item "A" is "Failed"

    @ac-4 @db
    Scenario: An address attempt that passes between deaths starts the count again
      Given item "A"'s cell died at address and its lease ran out, 2 times in a row
      And item "A" was claimed again and its address attempt passed, so its PR is in review
      And the PR's reviewer asked for changes, so item "A" waits to be claimed at address
      When item "A" is claimed again at address, and its cell dies at address and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at address, and its cell dies at address and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at address, and its cell dies at address and its lease runs out
      Then item "A" is "Failed"

    @ac-4 @db
    Scenario: A green attempt that passes, after deaths at green, leaves nothing for the next stage to inherit
      Given item "A"'s cell died at green and its lease ran out, 2 times in a row
      And item "A" was claimed again and its green attempt passed
      When item "A"'s cell dies at self-review and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at self-review, and its cell dies at self-review and its lease runs out
      Then item "A" is "Queued"
      When item "A" is claimed again at self-review, and its cell dies at self-review and its lease runs out
      Then item "A" is "Failed"
      And item "A"'s move to Failed names the stage "self-review"
