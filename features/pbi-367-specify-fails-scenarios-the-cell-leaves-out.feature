@pbi-367
Feature: Specify fails a feature whose scenarios the cell's bdd.run filter leaves out, before sign-off locks it
  A repo's bdd.run can leave scenarios out with a tag filter. This repo's runs `npm run bdd -- --tags "not @local"`,
  because a scenario tagged @local needs the owner's machine. Red expects only the scenarios bdd.run selects
  (item 185), and fails an item none of whose scenarios it selects. Specify doesn't check this, so a feature whose
  every new-behaviour scenario is @local, or whose criterion is covered only by @local scenarios, passes Specify,
  gets signed off and locked, and only then fails Red, when the agent can no longer change it.
  With this item, Specify makes the same check before sign-off: it fails its attempt when bdd.run leaves out every
  scenario of the item that isn't @regression, or every scenario of one criterion, and its retry gets those findings.
  This reverses the check item 185 kept for Specify, which counted a @local scenario as covering its criterion.
  Unless a scenario says otherwise, the repo's bdd.run leaves out scenarios tagged @local, the way this repo's does,
  and item 482's scenarios carry "@pbi-482".
  None of these scenarios is tagged @local, since Red for this item runs on the factory as it is before the build.

  Rule: Specify fails when bdd.run leaves out every scenario of the item that isn't @regression

    @ac-1
    Scenario: A feature whose every scenario is @local fails Specify, with the count and reason Red gives
      Given item 482 has 2 acceptance criteria
      And Specify writes these scenarios:
        | scenario                  | tags          |
        | The export opens in Excel | @ac-1 @local  |
        | The export prints cleanly | @ac-2 @local  |
      When Specify judges its attempt for item 482
      Then Specify's attempt fails with the finding "no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 2"
      And the scenarios aren't posted for sign-off

    @ac-1
    Scenario: A @regression scenario the cell runs doesn't save a feature whose new-behaviour scenarios are all @local
      Given item 482 has 2 acceptance criteria
      And Specify writes these scenarios:
        | scenario                   | tags              |
        | Every existing test passes | @ac-1 @regression |
        | The export opens in Excel  | @ac-1 @local      |
        | The export prints cleanly  | @ac-2 @local      |
      When Specify judges its attempt for item 482
      Then Specify's attempt fails with a finding containing "bdd.run's tag filter leaves out all 2"
      And the scenarios aren't posted for sign-off

    @ac-1
    Scenario: Specify follows the repo's own filter, not the @local tag by name
      Given the repo's bdd.run leaves out scenarios tagged @slow instead
      And item 482 has 1 acceptance criterion
      And Specify writes these scenarios:
        | scenario                    | tags        |
        | A year of history exports   | @ac-1 @slow |
        | A decade of history exports | @ac-1 @slow |
      When Specify judges its attempt for item 482
      Then Specify's attempt fails with the finding "no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 2"

  Rule: Specify fails a criterion whose only scenarios bdd.run leaves out, and names it

    @ac-2
    Scenario: A criterion covered only by @local scenarios is named, and one the cell also covers is not
      Given item 482 has 3 acceptance criteria
      And Specify writes these scenarios:
        | scenario                  | tags          |
        | Totals add up             | @ac-1         |
        | Totals add up in Excel    | @ac-1 @local  |
        | Refunds show negative     | @ac-2         |
        | The export opens in Excel | @ac-3 @local  |
        | The export prints cleanly | @ac-3 @local  |
      When Specify judges its attempt for item 482
      Then Specify's attempt fails with a finding naming "@ac-3"
      And Specify reports no finding naming "@ac-1"
      And Specify reports no finding naming "@ac-2"
      And the scenarios aren't posted for sign-off

    @ac-2
    Scenario: A criterion left out under the repo's own filter is named, and a @local one it runs is not
      Given the repo's bdd.run leaves out scenarios tagged @slow instead
      And item 482 has 2 acceptance criteria
      And Specify writes these scenarios:
        | scenario                    | tags         |
        | The export opens in Excel   | @ac-1 @local |
        | A year of history exports   | @ac-2 @slow  |
        | A decade of history exports | @ac-2 @slow  |
      When Specify judges its attempt for item 482
      Then Specify's attempt fails with a finding naming "@ac-2"
      And Specify reports no finding naming "@ac-1"

  Rule: Specify's retry gets the findings, so the agent can move a check out of @local

    @ac-3
    Scenario: The retry is told which criterion the cell can't run, and passes once the agent moves it
      Given item 482 has 2 acceptance criteria
      And Specify's first attempt writes these scenarios:
        | scenario                  | tags          |
        | Totals add up             | @ac-1         |
        | The export opens in Excel | @ac-2 @local  |
      And Specify's retry rewrites them as:
        | scenario                  | tags          |
        | Totals add up             | @ac-1         |
        | The export holds a sheet  | @ac-2         |
        | The export opens in Excel | @ac-2 @local  |
      When Specify runs for item 482
      Then the retry's brief holds a finding naming "@ac-2"
      And Specify passes on its retry
      And the scenarios are posted for sign-off

    @ac-3
    Scenario: The retry is told how many scenarios the cell leaves out
      Given item 482 has 1 acceptance criterion
      And Specify's first attempt writes these scenarios:
        | scenario                  | tags          |
        | The export opens in Excel | @ac-1 @local  |
      And Specify's retry rewrites them as:
        | scenario                  | tags          |
        | The export holds a sheet  | @ac-1         |
      When Specify runs for item 482
      Then the retry's brief holds the finding "no scenario carrying @pbi-482 runs in the cell: bdd.run's tag filter leaves out all 1"
      And Specify passes on its retry

  Rule: A feature the cell can run for every criterion still passes Specify

    @ac-4 @regression
    Scenario: A feature with an in-cell, new-behaviour scenario per criterion passes, @local extras and all
      Given item 482 has 2 acceptance criteria
      And Specify writes these scenarios:
        | scenario                   | tags              |
        | Totals add up              | @ac-1             |
        | Every existing test passes | @ac-1 @regression |
        | Refunds show negative      | @ac-2             |
        | The export opens in Excel  | @ac-2 @local      |
      When Specify judges its attempt for item 482
      Then Specify's attempt passes with no finding
      And the scenarios are posted for sign-off

    @ac-4 @regression
    Scenario: A feature passes when the repo's bdd.run has no tag filter
      Given the repo's bdd.run has no tag filter
      And item 482 has 2 acceptance criteria
      And Specify writes these scenarios:
        | scenario              | tags  |
        | Totals add up         | @ac-1 |
        | Refunds show negative | @ac-2 |
      When Specify judges its attempt for item 482
      Then Specify's attempt passes with no finding
      And the scenarios are posted for sign-off
