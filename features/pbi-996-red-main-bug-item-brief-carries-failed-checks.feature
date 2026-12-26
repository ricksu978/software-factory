@pbi-996
Feature: A red main's bug item brings its failed checks and failing tests into every stage's brief
  When a merge breaks main, the factory files a bug item for it. Under "Failed checks", the item's body lists each
  failed check with its URL and the failing tests the checks' logs name. Today a cell gives each stage's agent only
  the item's title and acceptance criteria. So the agent never sees which checks failed, where their runs are, or
  which tests failed. A criterion such as "every check below passes" then points at checks the brief leaves out.
  With this item, each stage's brief for a red main's bug item holds every failed check's name and URL and every
  failing test's name from the item's body. Any other item's brief holds the same item data as before.
  The scenarios run the cell engine against a fake control plane, a fake agent and a fake repo host, and read the
  briefs the fake agent was given. The repo is "acme/widgets" and its main branch is "main".

  Background:
    Given CI passes on every commit unless a scenario says otherwise

  Rule: Every stage's brief for a red main's bug item holds each failed check's name and URL and each failing test's name

    @ac-1
    Scenario Outline: The <stage> brief for a red main's bug item holds its failed checks and failing tests
      Given item 996 is the bug item the factory filed because commit "m3rg001" broke "main", with these failed checks:
        | check | url                                      | failing tests                      |
        | test  | https://github.com/acme/widgets/runs/901 | parses the config, reads the board |
      And the cell for item 996 runs from <stage>
      When the cell builds the <stage> brief
      Then the <stage> brief holds the check "test" with the URL "https://github.com/acme/widgets/runs/901"
      And the <stage> brief holds the failing test "parses the config"
      And the <stage> brief holds the failing test "reads the board"

      Examples:
        | stage      |
        | understand |
        | specify    |
        | red        |
        | green      |
        | open-pr    |
        | address    |

    @ac-1
    Scenario: Each of two failed checks reaches Green's brief with its own URL and failing tests
      Given item 996 is the bug item the factory filed because commit "m3rg001" broke "main", with these failed checks:
        | check | url                                      | failing tests       |
        | test  | https://github.com/acme/widgets/runs/901 | parses the config   |
        | bdd   | https://github.com/acme/widgets/runs/902 | totals round evenly |
      And the cell for item 996 runs from green
      When the cell builds the green brief
      Then the green brief holds the check "test" with the URL "https://github.com/acme/widgets/runs/901"
      And the green brief holds the check "bdd" with the URL "https://github.com/acme/widgets/runs/902"
      And the green brief holds the failing test "parses the config"
      And the green brief holds the failing test "totals round evenly"

    @ac-1
    Scenario: A failed check whose log names no test still reaches the brief with its name and URL
      Given item 996 is the bug item the factory filed because commit "m3rg001" broke "main", with these failed checks:
        | check | url                                      | failing tests |
        | lint  | https://github.com/acme/widgets/runs/903 |               |
      And the cell for item 996 runs from green
      When the cell builds the green brief
      Then the green brief holds the check "lint" with the URL "https://github.com/acme/widgets/runs/903"

    @ac-1
    Scenario: Every attempt's brief holds the failed checks, not just the first attempt's
      Given item 996 is the bug item the factory filed because commit "m3rg001" broke "main", with these failed checks:
        | check | url                                      | failing tests     |
        | test  | https://github.com/acme/widgets/runs/901 | parses the config |
      And the cell for item 996 runs from green
      And Green's agent fails its first attempt and passes its second
      When the cell runs
      Then the brief of Green's attempt 2 holds the check "test" with the URL "https://github.com/acme/widgets/runs/901"
      And the brief of Green's attempt 2 holds the failing test "parses the config"

    @ac-1
    Scenario: The failed checks in the brief are data to work from, kept apart from the brief's instructions
      Given item 996 is the bug item the factory filed because commit "m3rg001" broke "main", with these failed checks:
        | check | url                                      | failing tests     |
        | test  | https://github.com/acme/widgets/runs/901 | parses the config |
      And the cell for item 996 runs from green
      When the cell builds the green brief
      Then the green brief holds the check "test" with the URL "https://github.com/acme/widgets/runs/901" inside the item's data
      And the green brief holds the failing test "parses the config" inside the item's data

  Rule: A criterion that points at the checks below appears in a brief that holds those checks

    @ac-2
    Scenario Outline: A criterion asking every check below to pass appears in a <stage> brief that holds those checks
      Given item 996 is the bug item the factory filed because commit "m3rg001" broke "main", with these failed checks:
        | check | url                                      | failing tests     |
        | test  | https://github.com/acme/widgets/runs/901 | parses the config |
        | bdd   | https://github.com/acme/widgets/runs/902 |                   |
      And item 996's only acceptance criterion reads "Given what made CI fail on the merge commit m3rg001, when it happens again, then every check below passes."
      And the cell for item 996 runs from <stage>
      When the cell builds the <stage> brief
      Then the <stage> brief holds the criterion "Given what made CI fail on the merge commit m3rg001, when it happens again, then every check below passes."
      And the <stage> brief holds the check "test" with the URL "https://github.com/acme/widgets/runs/901"
      And the <stage> brief holds the check "bdd" with the URL "https://github.com/acme/widgets/runs/902"

      Examples:
        | stage   |
        | specify |
        | green   |

  Rule: Any item that isn't a red main's bug item gets the same item data in its brief as before

    @ac-3 @regression
    Scenario: An ordinary item's brief holds only its title and acceptance criteria as item data
      Given item 482 is an ordinary item titled "Totals round half to even" with the acceptance criterion "Given a total of 2.5, when it is rounded, then it is 2."
      And the cell for item 482 runs from green
      When the cell builds the green brief
      Then the green brief's item data holds exactly the title "Totals round half to even" and the criterion "Given a total of 2.5, when it is rounded, then it is 2." tagged "@ac-1"

    @ac-3 @regression
    Scenario: A bug item a person filed, whose body lists failed checks, keeps the same item data as before
      Given item 483 is a bug item a person filed, titled "The config loader drops comments", with the acceptance criterion "Given a config with a comment, when it is loaded, then the comment is kept."
      And item 483's body has a "Failed checks" section listing the check "test" with the URL "https://github.com/acme/widgets/runs/911"
      And the cell for item 483 runs from green
      When the cell builds the green brief
      Then the green brief's item data holds exactly the title "The config loader drops comments" and the criterion "Given a config with a comment, when it is loaded, then the comment is kept." tagged "@ac-1"
      And the green brief doesn't hold the URL "https://github.com/acme/widgets/runs/911"
