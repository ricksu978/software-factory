@pbi-519
Feature: Each cell runs under a memory cap and a process cap, so one cell's leak can't stall the Docker VM
  Every cell runs in the same Docker VM as the factory's Postgres, Keycloak, egress proxy and the other
  cells. Today a cell starts with no limit on its memory or on how many processes it runs. So a run that
  leaks memory, or leaves processes behind that keep growing, can take the whole VM down with it.
  With this item, the worker starts every cell with a memory cap and a process cap. A cell can't use swap
  to get past its memory cap. A cell that hits its memory cap is stopped, and nothing else is.
  Its item's claim then ends as any lost claim ends today: the lease runs out, the item goes back to
  Queued, and the attempts its cell never reported are closed as stopped. A cell that hits its process
  cap can't start any more processes. When a cell hits either cap, the worker or the cell API logs the
  item whose cell hit it and which cap it hit. The caps leave room for a full run of this repo's suite
  in a fresh cell.
  These scenarios cover cells the worker starts in Docker.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.
  They run the worker against a fake board, a fake repo host, a fake readiness judge and a fake cell
  launcher. Scenarios tagged @local need Docker, the Aspire CLI, the image "factory-cell:local" and the
  owner's secrets, so CI and cells skip them, and the owner runs them and the PR records the run.

  Rule: Every cell starts with a memory cap and a process cap

    @ac-1
    Scenario: A cell the worker starts in Docker is given a memory cap and a process cap
      Given the worker starts cells in Docker
      When the worker starts a cell for item "519"
      Then the cell is started with a memory cap
      And the cell is started with a process cap
      And the cell is started with no swap beyond its memory cap

    @ac-1
    Scenario: Every cell gets the same caps, so a second cell's caps aren't shared with the first
      Given the worker starts cells in Docker
      When the worker starts a cell for item "519" and a cell for item "520"
      Then each of the two cells is started with its own memory cap and its own process cap
      And both cells' memory caps are the same and both cells' process caps are the same

    @ac-1
    Scenario: A cell that resumes a run at a later stage gets the same caps as a fresh one
      Given the worker starts cells in Docker
      When the worker starts a cell for item "519" that resumes its run at stage "green"
      Then the cell is started with the same memory cap and process cap as a fresh cell

    @ac-1 @local @serial
    Scenario: A cell whose run leaks memory never holds more than its memory cap
      Given "aspire run" is up and the image "factory-cell:local" is built
      When a cell starts whose run keeps taking memory and never gives it back
      Then the cell has a memory cap, and its memory never goes past it
      And the cell uses no swap beyond its memory cap

    @ac-1 @local @serial
    Scenario: A cell whose run leaves processes behind that keep starting more never runs more than its process cap
      Given "aspire run" is up and the image "factory-cell:local" is built
      When a cell starts whose run leaves behind processes that keep starting new processes
      Then the cell has a process cap, and the number of processes in it never goes past it
      And the cell's next attempt to start a process is refused

  Rule: Only the cell that hits its memory cap stops

    @ac-2 @local @serial
    Scenario: A cell that hits its memory cap stops, and Postgres, Keycloak, the egress proxy and the other cell keep running
      Given "aspire run" is up and the image "factory-cell:local" is built
      And a cell is running that stays well under its caps
      When a second cell starts whose run takes more memory than its memory cap
      Then the second cell stops
      And the first cell is still running
      And the factory's Postgres, Keycloak and egress proxy are still running and answering

    @ac-2 @db @regression
    Scenario: The claim of an item whose cell stopped at its memory cap ends when its lease runs out, as any lost claim ends
      Given a fresh factory database with an item in state "InProgress", leased by "cell-a" until "2026-12-06T10:05:00Z"
      And the item's run has green attempt 1 started at "2026-12-06T10:01:00Z" and never reported, because its cell stopped at its memory cap
      When leases expire at "2026-12-06T10:05:01Z"
      Then the stored item's state is "Queued"
      And green's attempt 1 is recorded as stopped, ended at "2026-12-06T10:05:01Z", with a message saying the cell's lease ran out

  Rule: The logs name the item whose cell hit a cap, and which cap it hit

    @ac-3 @db
    Scenario: A cell that hits its memory cap is logged with its item and the memory cap
      Given the worker starts cells in Docker
      And item "519" is InProgress, with a cell running
      When item "519"'s cell hits its memory cap and stops
      Then the worker or cell API log has a line that names item "519" and says its cell hit its memory cap

    @ac-3 @db
    Scenario: A cell that hits its process cap is logged with its item and the process cap
      Given the worker starts cells in Docker
      And item "519" is InProgress, with a cell running
      When item "519"'s cell hits its process cap
      Then the worker or cell API log has a line that names item "519" and says its cell hit its process cap
      And no log line says item "519"'s cell hit its memory cap

    @ac-3 @db
    Scenario: With two cells running, the log names only the item whose cell hit its cap
      Given the worker starts cells in Docker
      And items "519" and "520" are InProgress, each with a cell running
      When item "520"'s cell hits its memory cap and stops
      Then the worker or cell API log has a line that names item "520" and says its cell hit its memory cap
      And no log line says item "519"'s cell hit a cap

    @ac-3 @db
    Scenario Outline: A cell that stops for any other reason is not logged as hitting a cap
      Given the worker starts cells in Docker
      And items "519" and "520" are InProgress, each with a cell running
      When item "519"'s cell <stops>
      And item "520"'s cell hits its memory cap and stops
      Then the worker or cell API log has a line that names item "520" and says its cell hit its memory cap
      And no log line says item "519"'s cell hit a cap

      Examples:
        | stops                                        |
        | finishes its stage and exits on its own      |
        | is stopped by an operator's stop override    |
        | is stopped by the kill switch                |

    @ac-3 @local @serial
    Scenario: A real cell that hits its memory cap is named in the worker or cell API log
      Given "aspire run" is up and the image "factory-cell:local" is built
      And item "519" is InProgress, with a cell running
      When item "519"'s cell takes more memory than its memory cap
      Then the cell stops
      And the worker or cell API log has a line that names item "519" and says its cell hit its memory cap

  Rule: A full run of this repo's suite fits under the caps

    @ac-4 @local @serial
    Scenario: A full BDD run in a fresh cell finishes under the memory cap and the process cap
      Given "aspire run" is up and the image "factory-cell:local" is built
      And a fresh cell with a clean clone of this repo, its packages installed and nothing left from an earlier run
      When the cell runs npm run bdd -- --tags "not @local"
      Then the run finishes on its own and writes its report
      And the cell ran with its memory cap and its process cap set
      And the cell never hit its memory cap or its process cap during the run
