@pbi-712 @db
Feature: A Start now item starts at once, over the WIP limit if every slot is taken, and the factory then comes back down to the cap
  Start now (PBI 265) puts an item ahead of every other item, but today it still waits for a free slot under
  current WIP, and it waits behind the cap that holds new work back while the factory's open PRs are at
  review_capacity (PBI 711). An operator who presses Start now wants the item running now, not after the next cell
  ends. With this item, the scheduler claims a claimable Start now item on its next tick even when every WIP slot is
  taken, in a cell over the limit, and it stops no running cell to make room. Review capacity doesn't hold it back
  either, and a lease renewal at review capacity doesn't tell its cell to hand back. Current WIP itself doesn't change. The Start now item counts among the items in flight,
  so once the factory is over the cap, no item without Start now is claimed until fewer items are in flight
  than current WIP.
  Start now still gets an item past nothing else. The scheduler claims no Start now item while the factory
  drains, is paused, has its kill switch on or is paused for usage. While main is red it claims only the
  break's bug item (PBI 562). While CI on the item's PR head is still running it waits, as PBI 515 has it, and
  is claimed on the tick after CI finishes. A hold, an open blocker or the readiness gate still keeps it out
  (PBI 265).
  The scheduler already claims nothing while the factory drains, is paused, has its kill switch on or is paused
  for usage. So the one scenario that checks only that, with a slot free, is tagged @regression and passes
  before the build.
  An item "in flight" is one whose cell holds its claim, so the item is "InProgress". An item "marked Start now"
  has an active Start now override that an operator set with a reason. Every scenario needs Postgres, which
  each test starts for itself, so cells and CI both run them. The board, GitHub, CI and the cells are fakes.
  Items have the same priority, no labels other than the factory's own, no dependencies and no open PR, and
  no item waits on a person, unless a scenario says otherwise. The review capacity is 3.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in
    And the review capacity is 3

  Rule: A claimable Start now item is claimed on the next tick even when every WIP slot is taken, and no running cell stops for it

    @ac-1
    Scenario: With both slots taken, the Start now item is claimed in a third cell and the other two keep running
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      When the scheduler ticks
      Then a cell starts for item "C"
      And items "A", "B" and "C" are "InProgress"
      And 3 items are in flight
      And cells "cell-a" and "cell-b" are not stopped
      And current WIP is still 2

    @ac-1
    Scenario: The slot over the limit is for the Start now item alone, so the item behind it stays Queued
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      And item "D" is Queued without Start now, first on the board
      When the scheduler ticks
      Then item "C" is "InProgress"
      And item "D" is "Queued"
      And 3 items are in flight

    @ac-1
    Scenario: A Start now item claimed over the limit is claimed once, however many times the scheduler ticks
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      When the scheduler ticks
      And the scheduler ticks again
      Then exactly one cell started for item "C"
      And 3 items are in flight

    @ac-1
    Scenario: An operator presses Start now on a Queued item while every slot is taken, and the next tick claims it
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued
      When the scheduler ticks
      Then item "C" is "Queued"
      When the operator presses "Start now" on item "C" with the reason "customer demo on Friday"
      And the scheduler ticks
      Then item "C" is "InProgress"
      And 3 items are in flight

    @ac-1
    Scenario: A held Start now item isn't claimed over the limit until its hold is released
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      And item "C" is on Hold
      When the scheduler ticks
      Then item "C" is "Queued" and still on Hold
      And 2 items are in flight
      When the operator releases the hold on item "C"
      And the scheduler ticks
      Then item "C" is "InProgress"
      And 3 items are in flight

  Rule: Once the factory is over the cap, an item without Start now is claimed only when fewer items are in flight than current WIP

    @ac-2
    Scenario: When a claim ends over the cap, the next item without Start now isn't claimed and the rest run on at the cap
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      And item "D" is Queued without Start now
      When the scheduler ticks
      Then items "A", "B" and "C" are "InProgress"
      When item "A" is done and its cell ends its claim
      And the scheduler ticks
      Then item "D" is "Queued"
      And no cell started for item "D"
      And items "B" and "C" are "InProgress"
      And 2 items are in flight

    @ac-2
    Scenario: The item without Start now waits through further ticks while the factory runs at the cap
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      And item "D" is Queued without Start now
      When the scheduler ticks
      Then item "C" is "InProgress"
      When item "A" is done and its cell ends its claim
      And the scheduler ticks
      And the scheduler ticks again
      And the scheduler ticks again
      Then item "D" is "Queued"
      And 2 items are in flight

    @ac-4
    Scenario Outline: With 3 in flight at WIP 2, the claim of <ended> ending claims no item without Start now
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "S" is Queued and marked Start now
      And item "D" is Queued without Start now
      When the scheduler ticks
      Then 3 items are in flight
      When item "<ended>" is done and its cell ends its claim
      And the scheduler ticks
      Then item "D" is "Queued"
      And 2 items are in flight

      Examples:
        | ended |
        | A     |
        | S     |

    @ac-4
    Scenario: Once the items in flight fall below current WIP, the next item without Start now is claimed
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "S" is Queued and marked Start now
      And item "D" is Queued without Start now
      When the scheduler ticks
      Then 3 items are in flight
      When item "A" is done and its cell ends its claim
      And the scheduler ticks
      Then item "D" is "Queued"
      When item "B" is done and its cell ends its claim
      And the scheduler ticks
      Then item "D" is "InProgress"
      And items "S" and "D" are the 2 items in flight

    @ac-4
    Scenario: A claim that ends far over the cap still frees no slot for an item without Start now
      Given current WIP is 1
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "S" is Queued and marked Start now
      And item "T" is Queued and marked Start now
      And item "D" is Queued without Start now
      When the scheduler ticks
      And the scheduler ticks again
      Then items "A", "S" and "T" are "InProgress"
      When item "A" is done and its cell ends its claim
      And the scheduler ticks
      Then item "D" is "Queued"
      And 2 items are in flight

  Rule: Every new Start now item gets its own cell over the limit, even when another Start now item already runs over it

    @ac-3
    Scenario: An item given Start now while another Start now item fills the cap is claimed in a third cell on the next tick
      Given current WIP is 2
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is running in cell "cell-c" with a live lease, and marked Start now
      And item "E" is Queued
      When the operator presses "Start now" on item "E" with the reason "unblocks the release"
      And the scheduler ticks
      Then a cell starts for item "E"
      And items "B", "C" and "E" are "InProgress"
      And 3 items are in flight
      And cells "cell-b" and "cell-c" are not stopped
      And current WIP is still 2

    @ac-3
    Scenario: The new Start now item is claimed ahead of an item without Start now that waits for a slot
      Given current WIP is 2
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is running in cell "cell-c" with a live lease, and marked Start now
      And item "F" is Queued without Start now, first on the board
      And item "E" is Queued
      When the operator presses "Start now" on item "E" with the reason "unblocks the release"
      And the scheduler ticks
      Then item "E" is "InProgress"
      And item "F" is "Queued"
      And 3 items are in flight

  Rule: A Start now item that waited for CI on its PR head is claimed on the tick after CI finishes, even with every slot taken

    @ac-5
    Scenario: A Start now item whose claim ended on running CI is claimed over the limit once CI passes
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "S" is InProgress at open-pr in cell "cell-s", and marked Start now
      When item "S"'s cell ends its claim because CI on its PR's head "c0ffee1" is still running
      And the scheduler ticks
      Then item "S" is "Queued" at open-pr
      And 2 items are in flight
      When CI on "c0ffee1" passes
      And the scheduler ticks
      Then a cell starts for item "S"
      And item "S" is "InProgress" at open-pr
      And 3 items are in flight
      And current WIP is still 2

    @ac-5
    Scenario: A Start now item whose claim ended on running CI is claimed over the limit once CI fails, to go back to Green
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "S" is InProgress at open-pr in cell "cell-s", and marked Start now
      When item "S"'s cell ends its claim because CI on its PR's head "c0ffee1" is still running
      And the scheduler ticks
      Then item "S" is "Queued" at open-pr
      When CI on "c0ffee1" fails
      And the scheduler ticks
      Then a cell starts for item "S"
      And 3 items are in flight

    @ac-5
    Scenario: While CI still runs, the Start now item isn't claimed, and it is claimed on the first tick after CI finishes
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "S" has an open PR whose head is "c0ffee1", is Queued at address, and is marked Start now
      And the check "ci" is still running on "c0ffee1"
      When the scheduler ticks
      And the scheduler ticks again
      Then item "S" is "Queued"
      And no cell started for item "S"
      When CI on "c0ffee1" passes
      And the scheduler ticks
      Then item "S" is "InProgress"
      And 3 items are in flight

  Rule: Drain, Pause, the kill switch and a usage pause keep a Start now item from being claimed

    @ac-6
    Scenario Outline: While <stop>, the Start now item isn't claimed, and once it ends the item is claimed over the limit
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item "C" is Queued and marked Start now
      And <stop on>
      When the scheduler ticks
      And the scheduler ticks again
      Then item "C" is "Queued"
      And no cell started for item "C"
      When <stop off>
      And the scheduler ticks
      Then item "C" is "InProgress"
      And 3 items are in flight

      Examples:
        | stop                            | stop on                                                           | stop off                                                         |
        | the factory drains              | an operator drains the factory with the reason "upgrading Docker" | the operator clears the drain                                    |
        | the factory is paused           | an operator pauses the factory with the reason "quiet hour"       | the operator resumes the factory                                 |
        | the factory is paused for usage | the factory is paused for usage until an hour from now            | "octo" clears the usage pause, giving the reason "limit raised"  |

    @ac-6
    Scenario: While the kill switch is on, the Start now item isn't claimed, and once it's off the item is claimed past review capacity
      Given current WIP is 2
      And 3 items have open factory PRs, waiting on a reviewer
      And item "C" is Queued and marked Start now
      And an operator turns on the kill switch
      When the scheduler ticks
      And the scheduler ticks again
      Then no cell starts
      And item "C" is "Queued"
      When the operator turns off the kill switch
      And the scheduler ticks
      Then item "C" is "InProgress"

    @ac-6 @regression
    Scenario Outline: While <stop>, a Start now item isn't claimed even with a slot free
      Given current WIP is 2
      And item "C" is Queued and marked Start now
      And <stop on>
      When the scheduler ticks
      Then no cell started for item "C"
      And item "C" is "Queued"

      Examples:
        | stop                            | stop on                                                           |
        | the factory drains              | an operator drains the factory with the reason "upgrading Docker" |
        | the factory is paused           | an operator pauses the factory with the reason "quiet hour"       |
        | the kill switch is on           | an operator turns on the kill switch                              |
        | the factory is paused for usage | the factory is paused for usage until an hour from now            |

  Rule: While main is red, a Start now item without the bug label isn't claimed, and only the break's bug item is

    @ac-7
    Scenario: With main red, the break's bug item is claimed and the Start now item waits until main passes, then goes over the limit
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And item 480 merged into "main" as commit "m3rg001"
      And commit "m3rg001" broke "main" and the factory filed bug item "BUG" for it
      And item "BUG" is Queued
      And item "S" is Queued, marked Start now, and has no "bug" label
      When the scheduler ticks
      And the scheduler ticks again
      Then item "BUG" is "InProgress"
      And item "S" is "Queued"
      And no cell started for item "S"
      When CI passes on a later "main" commit and the break is cleared
      And the scheduler ticks
      Then item "S" is "InProgress"
      And items "A", "B", "BUG" and "S" are in flight

  Rule: Review capacity doesn't hold a Start now item back

    @ac-8
    Scenario Outline: With <open> open factory PRs waiting on a reviewer, a Start now item is claimed and new work without it isn't
      Given current WIP is 2
      And <open> items have open factory PRs, waiting on a reviewer
      And item "B" is Queued without Start now, first on the board
      And item "S" is Queued and marked Start now
      When the scheduler ticks
      Then a cell starts for item "S"
      And item "S" is "InProgress"
      And item "B" is "Queued"

      Examples:
        | open |
        | 3    |
        | 4    |

    @ac-8
    Scenario: With the open factory PRs at review capacity and every slot taken, a Start now item is claimed in a slot over the limit
      Given current WIP is 2
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      And item "B" is running in cell "cell-b" with a live lease, without Start now
      And 3 items have open factory PRs, waiting on a reviewer
      And item "S" is Queued and marked Start now
      When the scheduler ticks
      Then a cell starts for item "S"
      And 3 items are in flight
      And current WIP is still 2

    @ac-8
    Scenario: At review capacity, a Start now item's cell isn't told to hand back, and a cell without it is
      Given current WIP is 2
      And 3 items have open factory PRs, waiting on a reviewer
      And item "S" is running in cell "cell-s" with a live lease, and marked Start now
      And item "A" is running in cell "cell-a" with a live lease, without Start now
      When cell "cell-s" renews its lease
      And cell "cell-a" renews its lease
      Then cell "cell-s"'s renewal tells it to carry on
      And cell "cell-s"'s renewal doesn't tell it to end its claim at the next stage boundary
      And cell "cell-a"'s renewal tells it to end its claim at the next stage boundary

    @ac-8
    Scenario: An item given Start now while review capacity holds new work back is claimed on the next tick
      Given current WIP is 2
      And 3 items have open factory PRs, waiting on a reviewer
      And item "S" is Queued
      When the scheduler ticks
      Then item "S" is "Queued"
      When the operator presses "Start now" on item "S" with the reason "customer demo on Friday"
      And the scheduler ticks
      Then item "S" is "InProgress"
