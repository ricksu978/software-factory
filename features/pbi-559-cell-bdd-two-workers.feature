@pbi-559
Feature: Every cell runs its BDD suite in two workers, so a run fits in the cell's memory cap
  `npm run bdd` runs the suite in as many workers as the worker count setting, BDD_WORKERS, says, and in 4 when
  nothing sets it (PBI 390). A cell sets nothing today, so every cell runs the suite in 4 workers, and 4 workers
  together need more memory than the cell's 4 GiB.
  With this item the cell image itself sets the worker count to 2, with an ENV line in `cell/Dockerfile`, so every
  cell runs its suite in 2 workers. A machine that sets no count, such as CI or a person's own, still gets the
  default of 4: this item changes the cell image, not the default.
  The scenarios for how `npm run bdd` turns the setting into cucumber-js's arguments read the arguments it builds,
  without running a suite.

  Rule: The cell image sets the worker count to 2

    @ac-1
    Scenario: The cell image sets the worker count to 2
      Given the cell image's recipe, `cell/Dockerfile`
      When its ENV lines are read
      Then one of them sets BDD_WORKERS to 2
      And no ENV line in it sets BDD_WORKERS to anything other than 2

  Rule: npm run bdd runs the suite in as many workers as the setting says

    @ac-2
    Scenario: In a cell, npm run bdd runs the suite in the 2 workers the cell image sets
      Given the worker count setting is what the cell image's ENV lines set it to
      When `npm run bdd` builds cucumber-js's arguments
      Then they pass `--parallel 2`

    @ac-2 @regression
    Scenario: A worker count setting of 2 runs the suite in 2 workers
      Given the worker count setting is 2
      When `npm run bdd` builds cucumber-js's arguments
      Then they pass `--parallel 2`
      And they pass `--parallel` only once

  Rule: A machine that sets no worker count still runs the suite in 4 workers

    @ac-3 @regression
    Scenario: With no worker count set, npm run bdd runs the suite in 4 workers
      Given the worker count setting is not set
      When `npm run bdd` builds cucumber-js's arguments
      Then they pass `--parallel 4`
      And they pass `--parallel` only once

    @ac-3 @regression
    Scenario: An empty worker count setting counts as not set, and runs the suite in 4 workers
      Given the worker count setting is ""
      When `npm run bdd` builds cucumber-js's arguments
      Then they pass `--parallel 4`
