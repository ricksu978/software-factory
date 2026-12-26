@pbi-1285
Feature: CI runs a named sample of the nested-run scenarios together, and the run of all of them is left to the owner
  #661 added a scenario that runs every scenario that starts a nested run together, in a practice run, to show they
  all report a result without an out-of-memory kill. CI runs it, and it takes one test job over 10 minutes.
  With this item the harness keeps a named list of nested-run scenarios, four at most: "the sample list". The practice
  run of nested-run scenarios that CI runs holds exactly the scenarios on that list. The unit tests check that each name
  on the list is a scenario of the suite. The practice run of every scenario that starts a nested run
  is tagged @local, so CI and cells skip it and the owner runs it.
  "The scenarios CI runs" are the ones `npm run bdd -- --tags "not @local"` selects, as CI's test jobs run it.
  "A practice run" is `npm run bdd`, run the way a cell runs it, which a scenario starts on a few named scenarios, as
  #661 uses the term. "The scenarios that start a nested run" are the ones the harness lists as starting a nested
  suite or factory run.

  Rule: The practice run of nested-run scenarios that CI runs holds exactly the scenarios on the sample list, four at most

    @ac-1
    Scenario: The sample list names at least one and at most four scenarios that start a nested run
      When the harness's sample list is read
      Then it names at least one scenario
      And it names at most four scenarios
      And every scenario it names is one the harness lists as starting a nested run

    @ac-1
    Scenario: The practice run of nested-run scenarios among the scenarios CI runs holds exactly the scenarios on the sample list
      When the scenarios CI runs are listed
      Then exactly one of them is a practice run of nested-run scenarios
      And the scenarios that practice run holds are exactly the scenarios on the sample list

    @ac-1
    Scenario: CI runs no practice run of every scenario that starts a nested run
      When the scenarios CI runs are listed
      Then none of them is a practice run of every scenario that starts a nested run
      And no practice run among them holds more than four scenarios that start a nested run

  Rule: The unit tests fail on a name on the sample list that matches no scenario in the suite, and give that name

    @ac-2
    Scenario: The unit tests pass with the sample list as it stands
      Given a scratch copy of this checkout
      When the unit tests that check the sample list run in that copy
      Then they ran a check of the sample list
      And they pass

    @ac-2
    Scenario: A name on the sample list that matches no scenario fails the unit tests, which give the name
      Given a scratch copy of this checkout
      And the copy's sample list also names "A scenario no feature file holds"
      When the unit tests that check the sample list run in that copy
      Then they fail
      And their output gives the name "A scenario no feature file holds"

    @ac-2
    Scenario: A name on the sample list that differs from a scenario's name by one word fails the unit tests, which give the name
      Given a scratch copy of this checkout
      And the copy's sample list has its first name changed by one word to a name no scenario has
      When the unit tests that check the sample list run in that copy
      Then they fail
      And their output gives the changed name

  Rule: A practice run of the sample list in 2 workers ends with every scenario reporting a result, no out-of-memory kill and a peak below 4 GiB

    @ac-3 @serial @db
    Scenario: The scenarios on the sample list all report a result when they run together in a cell's 2 workers
      Given the worker count setting is 2, as the cell image sets it
      When a practice run runs the scenarios on the sample list
      Then each scenario on the sample list reports a result
      And the run's memory record shows no process of the run was killed for running out of memory
      And the run's memory record shows a peak for the test process and its child processes together below 4 GiB

  Rule: One of the scenarios tagged @local runs every scenario that starts a nested run

    @ac-4
    Scenario: One scenario tagged @local is a practice run of every scenario that starts a nested run
      When the scenarios tagged @local are listed
      Then one of them is a practice run of every scenario that starts a nested run
