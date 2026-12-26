@pbi-918
Feature: The merge conflict pass's brief names the repo's own test commands, so the agent never runs the @local scenarios or the full suite
  When a claim merges the item's base into its branch and the two conflict, an agent gets one pass to resolve the
  conflict. Today its brief names the conflicting files and none of the repo's commands, so the agent guesses how to
  check its work. A guess such as a bare `npm run bdd` drops the repo's tag filter and runs the @local scenarios,
  which can't pass in a cell.
  With this item, the brief names the commands the repo's `.factory/config.yml` sets, tells the agent to run only
  single scenarios or single test files, and forbids the full suite. The cell also runs the repo's setup command
  before the pass, so those commands find their tools.
  The scenarios run the cell engine against a scratch repo, a fake control plane and a fake agent, and read the brief
  the fake agent was given. In each of them the item's branch and its base "main" both changed "src/app.ts".

  Background:
    Given a claimed item whose branch conflicts with its base in "src/app.ts"
    And the claimed item's repo sets "bdd.run" to 'npm run bdd -- --tags "not @local"'
    And the claimed item's repo sets "commands.test" to "npm test"
    And the claimed item's repo sets "commands.lint" to "npm run lint"

  Rule: The brief names the repo's bdd.run word for word, tag filter included

    @ac-1
    Scenario: The brief holds the repo's scenario command with its tag filter
      When the cell briefs the merge conflict pass
      Then the merge conflict brief contains 'npm run bdd -- --tags "not @local"' word for word

    @ac-1
    Scenario: A repo with another runner and filter gets its own command, not a default
      Given the claimed item's repo sets "bdd.run" to 'npx cucumber-js --profile ci --tags "not @wip and not @slow"'
      When the cell briefs the merge conflict pass
      Then the merge conflict brief contains 'npx cucumber-js --profile ci --tags "not @wip and not @slow"' word for word
      And the merge conflict brief doesn't contain "not @local"

  Rule: The brief names the repo's test and lint commands word for word

    @ac-2
    Scenario: The brief holds the repo's test and lint commands
      When the cell briefs the merge conflict pass
      Then the merge conflict brief contains "npm test" word for word
      And the merge conflict brief contains "npm run lint" word for word

    @ac-2
    Scenario: Commands with quotes and shell syntax reach the brief unchanged
      Given the claimed item's repo sets "commands.test" to "pnpm vitest run --project unit"
      And the claimed item's repo sets "commands.lint" to "node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')"
      When the cell briefs the merge conflict pass
      Then the merge conflict brief contains "pnpm vitest run --project unit" word for word
      And the merge conflict brief contains "node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')" word for word
      And the merge conflict brief doesn't contain "npm run lint"

  Rule: The brief of a repo with no lint command names none

    @ac-3
    Scenario: A repo that sets no lint command gets a brief with its other commands only
      Given the claimed item's repo sets no "commands.lint"
      When the cell briefs the merge conflict pass
      Then the merge conflict brief contains 'npm run bdd -- --tags "not @local"' word for word
      And the merge conflict brief contains "npm test" word for word
      And the merge conflict brief names no lint command

  Rule: The brief limits the agent to single scenarios and single test files

    @ac-4
    Scenario: The brief says to run only single scenarios or single test files
      When the cell briefs the merge conflict pass
      Then the merge conflict brief tells the agent to run only single scenarios or single test files

    @ac-4
    Scenario: The brief says to pick a single scenario by adding a tag filter to the repo's own command
      When the cell briefs the merge conflict pass
      Then the merge conflict brief tells the agent to run a single scenario with 'npm run bdd -- --tags "not @local"' and a further "--tags" filter

  Rule: The brief forbids the full suite and a bare npm run bdd

    @ac-5
    Scenario: The brief forbids the full suite, whole or in shards
      When the cell briefs the merge conflict pass
      Then the merge conflict brief tells the agent never to run the full suite in one run
      And the merge conflict brief tells the agent never to run the full suite split into shards

    @ac-5
    Scenario: The brief forbids a bare npm run bdd
      When the cell briefs the merge conflict pass
      Then the merge conflict brief tells the agent never to run a bare "npm run bdd"

  Rule: When the base merge conflicts, the cell runs the repo's setup command before the conflict pass starts

    @ac-6
    Scenario Outline: Setup has finished when the conflict pass starts in a claim at <stage>
      Given the claimed item resumes at <stage>
      And the claimed item's repo sets "commands.setup" to a command that installs its tools
      When the cell runs the claim whose base merge conflicts
      Then the setup command had finished before the merge conflict pass started
      And the tools it installs were in the checkout when the merge conflict pass started

      Examples:
        | stage                    |
        | address with its PR open |
        | open-pr with no PR yet   |

    # A conflict in a file setup reads, such as package.json, makes setup fail until the agent has resolved it.
    @ac-6
    Scenario: Setup that fails on a conflicting file doesn't keep the agent from resolving that conflict
      Given the claimed item's repo sets "commands.setup" to a command that fails while "src/app.ts" holds conflict markers
      When the cell runs the claim whose base merge conflicts
      Then the setup command had finished before the merge conflict pass started
      And the merge conflict pass was asked to resolve "src/app.ts"
      And the claim isn't blocked on the setup command

  Rule: A repo with no setup command starts the conflict pass as today

    @ac-7 @regression
    Scenario: The conflict pass starts with no setup run before it
      Given the claimed item's repo sets no "commands.setup"
      When the cell runs the claim whose base merge conflicts
      Then the merge conflict pass was asked to resolve "src/app.ts"
      And no setup command ran before the merge conflict pass started
      And the claim isn't blocked on the setup command

  Rule: The design spec's Stale branches text says what the conflict pass's brief names and forbids

    @ac-8
    Scenario: The spec says the brief names the repo's three commands
      When the owner reads the "Stale branches" text in the design spec's §10
      Then the Stale branches text says the conflict pass's brief names the repo's "bdd.run", "commands.test" and "commands.lint"

    @ac-8
    Scenario: The spec says the brief forbids the full suite and a bare npm run bdd
      When the owner reads the "Stale branches" text in the design spec's §10
      Then the Stale branches text says the conflict pass's brief forbids running the full suite
      And the Stale branches text says the conflict pass's brief forbids running a bare "npm run bdd"
