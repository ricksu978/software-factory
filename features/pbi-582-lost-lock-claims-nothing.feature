@pbi-582
Feature: A worker that has lost the worker lock claims no item, so the new holder's first tick finds every queued item free
  A worker works only while it holds the factory's worker lock, a session-level Postgres advisory lock on a
  connection of its own (PBI 157). Before each scheduler tick, the holder asks Postgres whether its session still
  holds the lock (PBI 435). That check comes before the tick claims anything, so a lock session that Postgres ends
  after the check, partway through the tick, doesn't stop the claim. The worker that lost the lock can then still
  claim an item and launch its cell. While its claim transaction is open, it also keeps the item's row locked, so the
  new holder's first tick skips that item.
  With this item, a worker whose lock session has ended claims nothing, launches no cell and leaves no item locked.
  An item that was Queued before a takeover is free for the new holder's first tick.
  "Postgres ends the lock session" means Postgres ends the worker's lock connection, as on an administrator's order,
  while the worker's other connections stay open. The scenarios pick the moment: after the tick's lock check and
  before it claims, or while its claim transaction holds an item's row lock. "The first tick" of a new holder is the
  first scheduler tick it runs after it takes the lock.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. Each worker
  gets its own fake board, fake cell launcher and fake readiness judge, so a scenario can tell which worker did the
  work.

  Rule: A tick whose worker loses the lock after the lock check claims nothing

    @ac-1 @db
    Scenario: The lock session ends between the lock check and the claim, so the tick claims nothing
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "A" is queued
      And the worker is running
      And the worker's next tick will pause after its lock check and before it claims
      When the worker's tick passes its lock check
      And Postgres ends the worker's lock session
      And the worker's tick goes on
      Then the worker launched no cell for item "A"
      And item "A" is "Queued"
      And item "A"'s lease generation is unchanged
      And no session holds a row lock on item "A"

    @ac-1 @db
    Scenario: With several items queued, the tick that lost the lock locks none of them
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And items "A", "B" and "C" are queued
      And the worker is running
      And the worker's next tick will pause after its lock check and before it claims
      When the worker's tick passes its lock check
      And Postgres ends the worker's lock session
      And the worker's tick goes on
      Then the worker launched no cell
      And items "A", "B" and "C" are each "Queued"
      And no session holds a row lock on any of items "A", "B" and "C"

    @ac-1 @db
    Scenario: The worker that lost the lock between check and claim still exits saying it lost the lock
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "A" is queued
      And the worker is running
      And the worker's next tick will pause after its lock check and before it claims
      When the worker's tick passes its lock check
      And Postgres ends the worker's lock session
      And the worker's tick goes on
      Then the worker exits with an error saying it lost the worker lock
      And the worker launched no cell for item "A"

  Rule: A claim in progress when the lock session ends doesn't commit, and its item is Queued again

    @ac-2 @db
    Scenario: The lock session ends while the claim holds the item's row lock, so the claim doesn't commit
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "H" is queued
      And the worker is running
      And the worker's next claim will pause while it holds item "H"'s row lock
      When the worker's tick reaches that pause
      And Postgres ends the worker's lock session
      And the worker's claim goes on
      Then the worker's claim of item "H" did not commit
      And item "H" is "Queued"
      And item "H"'s lease generation is unchanged
      And item "H" has no run the claim started
      And the worker launched no cell for item "H"

    @ac-2 @db
    Scenario: Once the claim that lost the lock has ended, item "H" is no longer row locked
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "H" is queued
      And the worker is running
      And the worker's next claim will pause while it holds item "H"'s row lock
      When the worker's tick reaches that pause
      And Postgres ends the worker's lock session
      And the worker's claim goes on
      And the worker's claim transaction has ended
      Then no session holds a row lock on item "H"
      And item "H" is "Queued"

    @ac-2 @db
    Scenario: An item whose open run is back from an earlier stage keeps that run when the claim fails to commit
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "H" is queued with an open run whose next stage is "implement"
      And the worker is running
      And the worker's next claim will pause while it holds item "H"'s row lock
      When the worker's tick reaches that pause
      And Postgres ends the worker's lock session
      And the worker's claim goes on
      Then item "H" is "Queued"
      And item "H"'s open run still has the next stage "implement"
      And item "H"'s lease generation is unchanged
      And the worker launched no cell for item "H"

  Rule: The new holder's first tick claims every item that was Queued before the takeover

    @ac-3 @db
    Scenario: The new holder's first tick claims an item the old holder was partway through claiming
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "H" is queued
      And the first worker is running
      And a second worker has started beside it and is standing by
      And the first worker's next claim will pause while it holds item "H"'s row lock
      When the first worker's tick reaches that pause
      And Postgres ends the first worker's lock session
      And the second worker takes the lock
      And the second worker runs its first tick
      Then the second worker launched a cell for item "H" in its first tick
      And item "H" is "InProgress"
      And the first worker launched no cell for item "H"
      And exactly one cell starts for item "H"

    @ac-3 @db
    Scenario: The new holder's first tick claims an item the old holder's tick had passed its lock check for
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "A" is queued
      And the first worker is running
      And a second worker has started beside it and is standing by
      And the first worker's next tick will pause after its lock check and before it claims
      When the first worker's tick passes its lock check
      And Postgres ends the first worker's lock session
      And the first worker's tick goes on
      And the second worker takes the lock
      And the second worker runs its first tick
      Then the second worker launched a cell for item "A" in its first tick
      And the first worker launched no cell for item "A"
      And exactly one cell starts for item "A"

    @ac-3 @db
    Scenario: The new holder's first tick claims both queued items, up to WIP, when the old holder was partway through claiming one
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And items "H" and "J" are queued, "H" first in claim order
      And the first worker is running
      And a second worker has started beside it and is standing by
      And the first worker's next claim will pause while it holds item "H"'s row lock
      When the first worker's tick reaches that pause
      And Postgres ends the first worker's lock session
      And the second worker takes the lock
      And the second worker runs its first tick
      Then the second worker launched cells for items "H" and "J" in its first tick
      And items "H" and "J" are each "InProgress"
      And the first worker launched no cell

    @ac-3 @db
    Scenario: The new holder's first tick claims the old holder's item even while the old holder's claim connection stays open
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And item "H" is queued
      And the first worker is running
      And a second worker has started beside it and is standing by
      And the first worker's next claim will pause while it holds item "H"'s row lock
      And the first worker's claim stays paused until the test lets it go
      When the first worker's tick reaches that pause
      And Postgres ends the first worker's lock session
      And the second worker takes the lock
      And the second worker runs its first tick
      Then the second worker launched a cell for item "H" in its first tick
      When the test lets the first worker's claim go on
      Then the first worker launched no cell for item "H"
      And exactly one cell starts for item "H"

  Rule: A worker that keeps the lock claims and launches as it does today

    @ac-4 @db @regression
    Scenario: A worker holding the lock launches a queued item's cell in its next tick
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the worker is running and has ticked once
      When item "A" is queued
      And the worker ticks once more
      Then the worker launched a cell for item "A" in that tick
      And item "A" is "InProgress"
      And the worker is still running

    @ac-4 @db @regression
    Scenario: A worker holding the lock fills WIP in a single tick
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the worker is running and has ticked once
      When items "A", "B" and "C" are queued
      And the worker ticks once more
      Then the worker launched cells for 2 items in that tick
      And exactly 2 of items "A", "B" and "C" are "InProgress"
      And the worker is still running
