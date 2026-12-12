@pbi-377
Feature: Under aspire run, a worker that exits after losing the worker lock is started again
  A worker whose lock connection closes stops ticking and exits with a non-zero code, so it never works without
  the worker lock (PBI 157). PBI 157 left starting it again to the platform. Under `aspire run` nothing starts it
  again: the dashboard shows the worker as exited, and the factory claims, polls and launches nothing until the
  owner restarts it by hand. One database timeout long enough to end the lock connection is enough to stop the
  factory.
  With this item, under `aspire run`, a worker that exits with a non-zero code is started again within 30 seconds.
  Once started, it takes the worker lock as soon as the lock is free, or stands by for another worker that holds it,
  as PBI 157 says. A worker that keeps exiting waits longer before each new start, so a database that stays down
  doesn't start it over and over in a tight loop. The wait never grows beyond 5 minutes, so the factory comes back
  on its own once the database does. A worker that has run steadily for 10 minutes since its last start counts as
  well again, so its next exit is started again within 30 seconds. A worker that exits cleanly, with code 0, as it
  does when `aspire run` ends, isn't started again.
  Each start, each exit and each wait is recorded in the worker's log in the Aspire dashboard, so the owner can see
  why the worker was started again, or why it wasn't.
  Unless a scenario is tagged @local, these scenarios start the worker the way the AppHost's worker resource starts
  it under `aspire run`, against a Postgres each test starts for itself, so cells and CI both run them. Scenarios
  that count waits over several minutes run on a fake clock. Scenarios tagged @db need that Postgres. The scenarios
  tagged @local run the real `aspire run`, which needs Docker Desktop, the Aspire CLI and the owner's secrets, so the
  owner runs them and the PR records the run.

  Rule: A worker that exits after losing the worker lock is started again within 30 seconds and takes the lock again once it's free

    @ac-1 @db
    Scenario: A worker whose lock connection is ended is started again within 30 seconds and works again
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker's lock connection is ended by Postgres
      Then the worker exits with an error saying it lost the worker lock
      And within 30 seconds of that exit, the worker is started again
      And the started worker takes the worker lock
      When item "A" is queued
      Then within one scheduler tick a cell starts for item "A"
      And item "A" is "InProgress"

    @ac-1 @db
    Scenario: A database timeout that ends the lock connection doesn't stop the factory
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and has polled the board once
      When the database stops answering for longer than the worker's lock check allows
      Then the worker exits with an error saying it lost the worker lock
      When the database answers again
      Then within 30 seconds of the worker's exit, the worker is started again
      And the started worker takes the worker lock
      And the started worker polls the board

    @ac-1 @db
    Scenario: The started worker stands by while another worker holds the lock, and takes it once it's free
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the worker resource is running under `aspire run` and holds the worker lock
      And a second worker is running beside it as a standby
      When the worker's lock connection is ended by Postgres
      Then the second worker takes the worker lock
      And within 30 seconds of the worker's exit, the worker is started again
      And the started worker's log records that another worker holds the lock and it is standing by
      When the second worker stops
      Then within 30 seconds of the second worker stopping, the started worker takes the worker lock
      When item "B" is queued
      Then the started worker launches a cell for item "B"
      And exactly one cell starts for item "B"

    @ac-1 @db
    Scenario: A worker that loses its lock connection to a network drop is started again, and no worker works in between
      Given a fresh factory database with WIP 2 and a review capacity of 3
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker's lock connection is closed by a lost network connection
      Then the worker exits with an error saying it lost the worker lock
      And no worker launched a cell between the exit and the next start
      And within 30 seconds of that exit, the worker is started again

    @ac-1 @db
    Scenario: The worker's log says why it was started again
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker's lock connection is ended by Postgres
      Then within 30 seconds of that exit, the worker is started again
      And the worker's log records that it exited with a non-zero code and is being started again
      And the worker's log records how long it waited before starting again

    @ac-1 @db
    Scenario: A worker that loses the lock a second time, long after the first, is started again within 30 seconds both times
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker's lock connection is ended by Postgres
      Then within 30 seconds of that exit, the worker is started again
      When the started worker has run with the worker lock for 10 minutes
      And the worker's lock connection is ended by Postgres again
      Then within 30 seconds of that second exit, the worker is started again
      And the started worker takes the worker lock

    @ac-1 @local @serial
    Scenario: Under the real aspire run, the worker comes back after its lock connection is ended
      Given the owner has started the factory with `aspire run`
      And the dashboard shows the worker as running
      When the worker's lock connection is ended by Postgres
      Then the dashboard shows the worker's exit with a non-zero code
      And within 30 seconds the dashboard shows the worker as running again
      And the worker's log records that it took the worker lock

  Rule: A worker that keeps exiting waits longer before each new start, up to 5 minutes

    @ac-2 @db
    Scenario: While the database stays down, each wait before a new start is longer than the one before, until the cap
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the database goes down and stays down
      And 20 minutes pass
      Then the worker was started again more than once
      And each wait before a new start was at least as long as the wait before it
      And the last wait before a new start was longer than the first
      And no wait before a new start was longer than 5 minutes

    @ac-2 @db
    Scenario: A database that stays down for 10 minutes doesn't start the worker in a tight loop
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the database goes down and stays down
      And 10 minutes pass
      Then the worker was started fewer than 10 times in those 10 minutes
      And no two starts of the worker were less than 1 second apart

    @ac-2 @db
    Scenario: A worker that can't even start keeps backing off too
      Given a fresh factory database with one board
      And the database refuses every connection
      When the worker resource starts under `aspire run`
      Then the worker exits with a non-zero code
      When 10 minutes pass
      Then the worker was started fewer than 10 times in those 10 minutes
      And each wait before a new start was at least as long as the wait before it

    @ac-2 @db
    Scenario: Once the database is back, the waiting worker starts again within its current wait and takes the lock
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      And the database went down and the worker has been started again 4 times
      When the database comes back
      Then the worker is started again no later than 5 minutes after the database came back
      And the started worker takes the worker lock
      And the started worker polls the board

    @ac-2 @db
    Scenario: A worker that has run steadily for 10 minutes is started again within 30 seconds, not after its longest wait
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      And the database went down and the worker has been started again 4 times
      And the database came back and the worker has held the worker lock for 10 minutes since
      When the worker's lock connection is ended by Postgres
      Then within 30 seconds of that exit, the worker is started again

    @ac-2 @db
    Scenario: A worker that exits again soon after a start waits longer than it did before that start
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker's lock connection is ended by Postgres
      Then within 30 seconds of that exit, the worker is started again
      When the started worker's lock connection is ended by Postgres within 1 minute of its start
      Then the wait before the next start is longer than the wait before the last one
      And the worker's log records the longer wait

  Rule: A worker that exits cleanly isn't started again

    @ac-3 @db
    Scenario: A worker that exits with code 0 isn't started again, and its log says so
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker stops cleanly and exits with code 0
      And 10 minutes pass
      Then the worker was not started again
      And the worker's log records that it exited cleanly and won't be started again

    @ac-3 @db
    Scenario: When aspire run ends, the worker stops and is never started again
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      When the worker's lock connection is ended by Postgres
      Then within 30 seconds of that exit, the worker is started again
      When `aspire run` ends
      Then the worker exits with code 0
      And the worker's log records that it exited cleanly and won't be started again
      And no worker is started after `aspire run` ended
      And no worker process is left running
      And the worker lock is free

    @ac-3 @db
    Scenario: When aspire run ends while the worker is waiting to start again, it isn't started
      Given a fresh factory database with one board
      And the worker resource is running under `aspire run` and holds the worker lock
      And the database went down and the worker is waiting to be started again
      When `aspire run` ends
      Then no worker is started after `aspire run` ended
      And no worker process is left running
      And the worker's log records that `aspire run` ended and the worker won't be started again

    @ac-3 @local @serial
    Scenario: Under the real aspire run, stopping the factory leaves no worker running and starts none
      Given the owner has started the factory with `aspire run`
      When the worker's lock connection is ended by Postgres
      Then within 30 seconds the dashboard shows the worker as running again
      When the owner stops `aspire run`
      Then no worker process is left running on the machine
      And the worker lock is free
      And no worker starts in the 2 minutes after `aspire run` ended
