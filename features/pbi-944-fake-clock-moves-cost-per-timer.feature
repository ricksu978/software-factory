@pbi-944
Feature: Moving the worker's fake clocks on by minutes costs real time in proportion to the timers that fall due, so a 10-minute step fits its timeout on a loaded CI runner
  The worker lock scenarios run their workers on fake clocks (PBI 396). Today a step that moves those clocks on
  does it in fixed chunks of 250 milliseconds, with a 5-millisecond real pause after each chunk, whether or not any
  timer fell due in it. So 10 minutes on costs 2,400 real pauses, and more when the machine is busy. PBI 377's step
  "the database came back and the worker has held the worker lock for 10 minutes since" ran past the shared
  300-second timeout on loaded CI runners, and was given 600 seconds instead.
  With this item, the real time a move takes grows with the timers that fall due in it, not with the minutes it
  covers. Every timer still fires once for each time it falls due, in order, each at its own time. Work that a
  timer starts outside a timer, such as the first tick after a takeover, is still seen by the step's next check
  before the clocks move further on.
  "The clocks move N minutes on" means a step moves every fake clock of the scenario on together, as PBI 396's and
  PBI 377's steps do. "A real pause" is one wait on the real clock that the move makes so a worker's work can reach
  the database. "The timers that fell due" counts each firing of each timer of the scenario's workers in the time
  the move covers.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. Scenarios
  tagged @local time a run on the owner's machine or run `npm run bdd:repeat`, so the owner runs them and the PR
  records the times.

  Rule: A move of 10 minutes costs real time for the timers that fall due in it, not for the minutes it covers

    @ac-1 @db @local
    Scenario: Moving the clocks 10 minutes on past a worker that holds the worker lock makes far fewer real pauses than fixed chunks would
      Given a fresh factory database with one board
      And a worker on a fake clock, with its default intervals, holds the worker lock
      When a step moves the scenario's fake clocks 10 minutes on
      Then the move made fewer real pauses than the 2,400 that 10 minutes of 250-millisecond chunks make
      And the worker still holds the worker lock
      And the move made no more real pauses than the timers that fell due in it, plus one

    @ac-1 @db
    Scenario: Moving the clocks 10 minutes on past a worker that holds the worker lock pauses only for the timers that fall due
      Given a fresh factory database with one board
      And a worker on a fake clock, with its default intervals, holds the worker lock
      When a step moves the scenario's fake clocks 10 minutes on
      Then the move made no more real pauses than the timers that fell due in it, plus one
      And the worker still holds the worker lock

    @ac-1 @db
    Scenario: Moving the clocks 10 minutes on past a worker whose timers fall due only every 5 minutes pauses only for those timers
      Given a fresh factory database with one board
      And a worker on a fake clock holds the worker lock, with its scheduler tick, outbox loop, board poll and lock check each every 5 minutes
      When a step moves the scenario's fake clocks 10 minutes on
      Then the move made no more than 9 real pauses, one for each of the 8 timers that fell due and one more
      And the worker has run its scheduler tick 2 more times
      And the worker has run its lock check 2 more times
      And the worker still holds the worker lock

    @ac-1 @db
    Scenario: Moving the clocks 10 minutes on when no timer falls due makes at most one real pause
      Given a fresh factory database with one board
      And a worker on a fake clock holds the worker lock, with its scheduler tick, outbox loop, board poll and lock check each every 15 minutes
      When a step moves the scenario's fake clocks 10 minutes on
      Then the move made no more than 1 real pause
      And the worker has run its scheduler tick 0 more times
      And the worker has run its lock check 0 more times
      And the scenario's fake clocks have moved 10 minutes on in all

  Rule: Every timer that falls due in a move still fires once for each time it falls due, in order, as it does today

    @ac-2 @db @regression
    Scenario: Moving the clocks 10 minutes on fires each of the worker's timers once for each time it falls due
      Given a fresh factory database with one board
      And a worker on a fake clock, with its default intervals, holds the worker lock
      When a step moves the scenario's fake clocks 10 minutes on
      Then the worker has run its scheduler tick 40 more times
      And the worker has run its outbox loop 600 more times
      And the worker has run its board poll 2 more times
      And the worker has run its lock check 120 more times
      And each timer fired at its own time on the fake clock, in the order the timers fell due

    @ac-2 @db @regression
    Scenario: On a 3-second tick, moving the clocks 10 minutes on runs 200 more ticks, each at its own time
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And a fake clock that reads "2026-01-01T09:00:00Z"
      And a worker on that clock, with a 3-second tick whose ticks await the database, has started and ticked once
      When a step moves the scenario's fake clocks 10 minutes on
      Then the worker has run its scheduler tick 201 times
      And the ticks after the first started at 3-second steps from "2026-01-01T09:00:03Z" to "2026-01-01T09:10:00Z"
      And the heartbeat shows "2026-01-01T09:10:00Z"

    @ac-2 @db @regression
    Scenario: A timer that falls due 1 millisecond after the move ends doesn't fire in it
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And a worker on a fake clock, with a 3-second tick whose ticks await the database, has started and ticked once
      When a step moves the scenario's fake clocks 9 minutes 59 seconds 999 milliseconds on
      Then the worker has run its scheduler tick 200 times
      When a step moves the scenario's fake clocks 1 millisecond on
      Then the worker has run its scheduler tick 201 times

    @ac-2 @db @regression
    Scenario: A slow tick finishes before the next one fires, so no two ticks overlap in a 10-minute move
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And a worker on a fake clock, with a 3-second tick whose ticks each wait half a real second on the database, has started and ticked once
      When a step moves the scenario's fake clocks 1 minute on
      Then the worker has run its scheduler tick 21 times
      And no tick started before the tick ahead of it had finished

    @ac-2 @db @regression
    Scenario: Two workers' fake clocks move on together and each fires its own timers
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running on a fake clock and holds the worker lock
      And a second worker on a fake clock, with its default intervals, has started beside it and is standing by
      When a step moves the scenario's fake clocks 10 minutes on
      Then the second worker has tried for the worker lock 41 times
      And the second worker is still standing by
      And both workers' fake clocks have moved 10 minutes on

  Rule: Work a timer starts outside a timer is seen by the step's next check before the clocks move further on

    @ac-3 @db @regression
    Scenario: After a takeover in a move, the step's next check sees the standby's first tick
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock, with its default intervals, has started beside it and is standing by
      When the first worker stops
      And item "B" is queued
      And the second worker's fake clock moves at most 30 seconds on until the second worker launches a cell for item "B"
      Then the second worker has launched a cell for item "B"
      And the second worker's fake clock moved less than 16 seconds on, short of its next lock retry at 30 seconds

    @ac-3 @db @regression
    Scenario: The standby takes the lock once the first worker stops and its fake clock moves 15 seconds on
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the first worker is running
      And a second worker on a fake clock, with its default intervals, has started beside it and is standing by
      When the first worker stops
      And the second worker's fake clock moves 15 seconds on
      Then the second worker's log records that it took the lock, with its fake clock moved no further on

    @ac-3 @db @regression
    Scenario: A worker started again after the database comes back takes the lock and polls the board before the clocks move past its first poll
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      And the database went down and the worker has been started again 4 times
      When the database comes back
      Then the worker is started again no later than 5 minutes after the database came back
      And the started worker takes the worker lock
      And the started worker polls the board

  Rule: PBI 377's 10-minute step runs under the shared 300-second timeout and passes every time

    @ac-4
    Scenario: PBI 377's 10-minute step runs under the shared 300-second timeout
      When the step "the database came back and the worker has held the worker lock for 10 minutes since" is read
      Then its timeout is `long`, the shared 300 seconds
      And no step of PBI 377 has a timeout longer than 300 seconds

    @ac-4 @db
    Scenario: PBI 377's scenario at line 144 passes, and its 10-minute step passes under the shared timeout
      When the owner runs the scenario at `features/pbi-377-worker-started-again-after-lost-lock.feature:144`
      Then the scenario passes
      And its step "the database came back and the worker has held the worker lock for 10 minutes since" passed under its `long` timeout, the shared 300 seconds

    @ac-4 @db @local
    Scenario: PBI 377's scenario at line 144 passes 10 runs in a row under bdd:repeat
      When the owner runs `npm run bdd:repeat -- --times 10 --name "A worker that has run steadily for 10 minutes is started again within 30 seconds, not after its longest wait"`
      Then the command exits with code 0
      And each of the 10 runs passed
      And its step "the database came back and the worker has held the worker lock for 10 minutes since" ran under `long` in every run
