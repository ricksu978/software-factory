@pbi-486
Feature: A cell reaps the processes its runs leave behind, and a BDD run's Postgres servers stop when the run ends
  A cell runs one program as its first process, the cell's own. When a process in the cell exits before a child
  of its own, that child is handed to the first process. When the child later exits, something has to collect
  its exit, or it stays in the process list as a `<defunct>` entry until the cell ends. The cell's program
  collects nothing it didn't start, so those entries pile up over a cell's life.
  The commonest such child is a test's Postgres server. In a cell, every test that needs a database starts its
  own server from the cell's Postgres binaries (#26), and the server leaves the process that started it
  so it keeps running on its own. A scenario that ends without stopping its server, because it failed, because
  its step forgot, or because the whole run was stopped, leaves that server running for the rest of the cell's
  life, holding memory under the cell's cap.
  With this item, a cell collects every process handed to its first process once it exits, and every Postgres
  server a BDD run started has stopped by the time that run ends, however the run ends. A server the run didn't
  start is left alone.
  In these scenarios a "practice run" is a BDD run of practice scenarios the test writes for itself, run with
  `npm run bdd` and the suite's own support code, in a cell's environment, so its scenarios start Postgres from
  the cell's binaries the way the suite's own scenarios do. The test records each server the practice run
  starts by its data directory, and looks for a server by that directory after the run.
  Scenarios tagged @db need Postgres. Scenarios tagged @local and @serial need the cell image built from this
  checkout and a Docker daemon, so the owner runs them and the PR records the run.

  Rule: A cell collects every process handed to its first process once it exits

    @ac-1
    Scenario: The cell Docker is asked to start runs a first process that collects the processes handed to it
      Given the launcher starts cells through a Docker that records what it is asked to run
      When the launcher starts a cell for item 486
      Then the cell Docker is asked to start runs, as its first process, one that collects every process handed to it
      And that first process runs the cell's own program

    @ac-1 @local @serial
    Scenario: A process that outlives its parent and then exits leaves no defunct entry
      Given a cell started from the cell image built from this checkout
      When a process in the cell starts a child that runs for 2 seconds, and exits at once
      And 5 seconds pass
      Then the cell's process list has no `<defunct>` entry

    @ac-1 @local @serial
    Scenario: A chain of three generations whose parents exit first leaves no defunct entry
      Given a cell started from the cell image built from this checkout
      When a process in the cell starts a child that starts a grandchild, and each parent exits before its own child
      And the grandchild exits 2 seconds later
      And 5 seconds pass
      Then the cell's process list has no `<defunct>` entry

    @ac-1 @local @serial
    Scenario: Twenty processes that outlive their parents and exit at the same moment leave no defunct entry
      Given a cell started from the cell image built from this checkout
      When a process in the cell starts 20 children that each run for 2 seconds, and exits at once
      And 5 seconds pass
      Then the cell's process list has no `<defunct>` entry

    @ac-1 @local @serial @db
    Scenario: A Postgres server stopped after the process that started it exited leaves no defunct entry
      Given a cell started from the cell image built from this checkout
      And a process in the cell started a Postgres server the way a scenario does, and exited
      When the Postgres server is stopped
      And 5 seconds pass
      Then the cell's process list has no `<defunct>` entry
      And no Postgres process is left in the cell's process list

    @ac-1 @local @serial
    Scenario: The cell still runs its own program while it collects processes
      Given a cell started from the cell image built from this checkout
      When a process in the cell starts a child that runs for 2 seconds, and exits at once
      And 5 seconds pass
      Then the cell's process list has no `<defunct>` entry
      And the cell's own program is still running

  Rule: When a BDD run ends, however it ends, no Postgres server that run started is still running

    @ac-2 @db
    Scenario: A scenario that passes without stopping its server leaves no server running after the run
      Given a practice scenario "Starts and forgets" that starts a Postgres server the way a scenario does, and never stops it
      When the practice run ends with every scenario passed
      Then the practice run reports "Starts and forgets" as passed
      And no Postgres server the practice run started is still running

    @ac-2 @db
    Scenario: A scenario that fails after starting its server leaves no server running after the run
      Given a practice scenario "Starts and fails" that starts a Postgres server the way a scenario does, then fails on its next step
      When the practice run ends
      Then the practice run reports "Starts and fails" as failed
      And no Postgres server the practice run started is still running

    @ac-2 @db
    Scenario: A server a scenario started from a separate process that exited without stopping it doesn't outlive the run
      Given a practice scenario "Starts from a child" that runs a separate program, which starts a Postgres server the way a scenario does and exits without stopping it
      When the practice run ends
      Then no Postgres server the practice run started is still running

    @ac-2 @db
    Scenario: Servers started in every one of the run's workers have all stopped after the run
      Given 4 practice scenarios that each start 2 Postgres servers the way a scenario does, and never stop them
      When the practice run runs them in 2 workers and ends
      Then the practice run started 8 Postgres servers
      And no Postgres server the practice run started is still running

    @ac-2 @db
    Scenario Outline: A run stopped from outside while its servers run leaves no server running
      Given a practice scenario "Starts and waits" that starts a Postgres server the way a scenario does, then waits 5 minutes
      When the practice run is <stopped> once its server answers
      And the practice run has ended
      Then no Postgres server the practice run started is still running

      Examples:
        | stopped                                                                                  |
        | interrupted, as Ctrl-C at a terminal does                                                |
        | sent SIGTERM to its whole process group, as a cell does when a command runs out of time  |
        | sent SIGTERM to its whole process group, then SIGKILL after the cell's grace period       |
        | sent SIGKILL to its whole process group at once                                          |

    @ac-2 @db
    Scenario: A run whose worker crashes while its server runs leaves no server running
      Given a practice scenario "Starts and crashes" that starts a Postgres server the way a scenario does, then makes its worker exit at once
      When the practice run ends
      Then the practice run doesn't pass
      And no Postgres server the practice run started is still running

    @ac-2 @db
    Scenario: A server started outside the run keeps running when the run ends
      Given a Postgres server the test started the way a scenario does, outside any BDD run
      And a practice scenario "Starts and forgets" that starts a Postgres server the way a scenario does, and never stops it
      When the practice run ends
      Then no Postgres server the practice run started is still running
      And the Postgres server the test started outside the run still answers

    @ac-2 @db
    Scenario: Ending one run leaves another run's servers in the same cell running
      Given a practice run "First" whose scenario starts a Postgres server the way a scenario does, and never stops it
      And a practice run "Second" whose scenario starts a Postgres server the way a scenario does, then waits 5 minutes
      When both practice runs start in the same cell
      And "First" ends while "Second" is still waiting
      Then no Postgres server "First" started is still running
      And the Postgres server "Second" started still answers

  Rule: A cell's Postgres started the way a scenario does, and never stopped, leaves no postmaster for its data directory once the run ends

    @ac-3 @db
    Scenario Outline: A run that never stops its cell Postgres leaves no postmaster for that data directory
      Given a practice scenario that starts a cell's Postgres the way a scenario does, records its data directory, and never stops it
      And the practice scenario then <ends>
      When the practice run ends
      Then no postmaster is running for the data directory the practice scenario recorded

      Examples:
        | ends                    |
        | passes                  |
        | fails on its next step  |

    @ac-3 @db
    Scenario: Two cell Postgres servers a run never stops leave no postmaster for either data directory
      Given a practice scenario that starts two cell Postgres servers the way a scenario does, records both data directories, and never stops either
      When the practice run ends
      Then no postmaster is running for the first data directory the practice scenario recorded
      And no postmaster is running for the second data directory the practice scenario recorded
