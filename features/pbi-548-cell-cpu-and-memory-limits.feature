@pbi-548
Feature: Each cell gets 2 CPUs and 6 GB of memory, so one cell can't take the Docker VM's CPUs or memory from the others
  Today the factory starts each cell in Docker with no limit on its CPUs or its memory. A cell running a heavy
  test suite can take as much of the Docker VM as it likes, and the cells beside it slow down or run out of
  memory. With this item every cell the factory starts in Docker gets a limit of 2 CPUs and 6 GB of memory,
  which is 6144 MB. `docker inspect` on a running cell shows both limits.
  A cell runs the whole BDD suite, `npm run bdd -- --tags "not @local"`, at Red and Green, so the suite must
  still pass inside those limits. It runs in 4 workers by default. If 4 workers can't pass under the limits,
  the cell sets the worker count setting, `BDD_WORKERS`, to a count that can.
  Unless a scenario is tagged @local, these scenarios start cells with a stand-in for Docker that records
  what the factory asks of it, so cells and CI both run them. The @local scenarios start real cells in the
  owner's Docker, and the owner records their results on the PR.

  Rule: Every cell the factory starts gets a limit of 2 CPUs and 6 GB of memory

    @ac-1
    Scenario: The factory asks Docker for a limit of 2 CPUs and 6 GB of memory when it starts a cell
      When the factory starts a cell for item "A"
      Then Docker is asked to start the cell with a limit of 2 CPUs
      And Docker is asked to start the cell with a limit of 6 GB of memory

    @ac-1
    Scenario: Every cell gets the same limits, not only the first
      When the factory starts cells for items "A", "B" and "C"
      Then Docker is asked to start each of the 3 cells with a limit of 2 CPUs
      And Docker is asked to start each of the 3 cells with a limit of 6 GB of memory

    @ac-1
    Scenario: A cell with limits still starts the way cells start today
      When the factory starts a cell for item "A"
      Then Docker is asked to start the cell with a limit of 2 CPUs and 6 GB of memory
      And the cell is still started on the cells' own network
      And the cell is still removed once it exits
      And the cell still gets the same settings it gets today, and no others

    @ac-1
    Scenario: When Docker refuses the limits, the cell doesn't start, and the factory never starts it without them
      Given Docker refuses to start any container with a limit of 2 CPUs, saying "range of CPUs is from 0.01 to 1.00"
      When the factory starts a cell for item "A"
      Then starting the cell fails with Docker's reason "range of CPUs is from 0.01 to 1.00"
      And no cell was started without a limit of 2 CPUs and 6 GB of memory

    @ac-1 @local
    Scenario: `docker inspect` on a running cell shows a limit of 2 CPUs and 6 GB of memory
      Given the factory runs in the owner's Docker
      When the factory starts a cell for item "A"
      And the cell is running
      Then `docker inspect` on the cell shows a limit of 2 CPUs
      And `docker inspect` on the cell shows a limit of 6 GB of memory

    @ac-1 @local
    Scenario: Two cells running at once each show their own limits
      Given the factory runs in the owner's Docker
      When the factory starts cells for items "A" and "B"
      And both cells are running
      Then `docker inspect` on each of the 2 cells shows a limit of 2 CPUs and 6 GB of memory

    @ac-1 @local
    Scenario: A cell that asks for more than 6 GB of memory can't take it from the cell beside it
      Given the factory runs in the owner's Docker
      And the factory has started cells for items "A" and "B", and both are running
      When a program in the cell for item "A" tries to hold 8 GB of memory
      Then the program in the cell for item "A" never holds more than 6 GB of memory
      And the cell for item "B" is still running

  Rule: The whole BDD suite passes in a cell under its limits

    @ac-2 @local
    Scenario: A full run of the suite in a fresh cell passes under a limit of 2 CPUs and 6 GB of memory
      Given the factory runs in the owner's Docker
      And a fresh cell, with no reports, databases or files left from earlier runs
      When the cell runs `npm run bdd -- --tags "not @local"` on this repo's `main`
      Then the command exits 0
      And every scenario the run selects passed
      And `docker inspect` on the cell shows a limit of 2 CPUs and 6 GB of memory
      And `docker inspect` on the cell shows it was never stopped for running out of memory
      And the suite ran in the number of workers the cell sets, or in 4 when the cell sets none
      And the owner is told how many workers ran, how many scenarios passed, failed and were skipped, and how long the run took

    @ac-2 @local
    Scenario: The suite passes under the limits 3 runs in a row, each in a fresh cell
      Given the factory runs in the owner's Docker
      When a fresh cell runs `npm run bdd -- --tags "not @local"` on this repo's `main`, 3 times in a row
      Then each of the 3 runs exits 0
      And no cell was stopped for running out of memory in any of the 3 runs
      And each of the 3 runs ran in the same number of workers
