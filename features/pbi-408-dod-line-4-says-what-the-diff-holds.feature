@pbi-408
Feature: Line 4 of this repo's Definition of Done says what the diff holds, so its judge stops failing it against its own reason
  Line 4 of this repo's Definition of Done reads "No secret, token or connection string appears in the diff."
  It has no command and no CI check, so the cell asks the judge about it.
  A diff that adds a test with a placeholder token or a local connection string has such a string in it,
  so the judge fails the line even when its own reason says the value is a placeholder, not a real secret.
  With this item, line 4 says what the diff holds instead:
  "The diff holds no real credential: any secret, token or connection string in it is a test placeholder."
  Every other line of the file stays as it is on `main`.
  The line is still judged, so the cell's Definition of Done check sends the new text to the judge as before.

  Rule: Line 4 reads the new text, and every other line of the file is as it is on main

    @ac-1
    Scenario: Line 4 of this repo's Definition of Done reads the new text
      When the factory reads this repo's ".factory/dod.md"
      Then Definition of Done line 4 reads "The diff holds no real credential: any secret, token or connection string in it is a test placeholder."

    @ac-1
    Scenario: The old wording of line 4 is gone from this repo's Definition of Done
      When the factory reads this repo's ".factory/dod.md"
      Then no Definition of Done line reads "No secret, token or connection string appears in the diff."

    @ac-1
    Scenario: Line 4 is the only line of the file that differs from main
      When this repo's ".factory/dod.md" is compared with its copy on `main`
      Then exactly one line of the file differs
      And the line that differs is Definition of Done line 4

  Rule: The Definition of Done still loads with four lines, and line 4 is still judged

    @ac-2 @regression
    Scenario: This repo's Definition of Done still loads with four lines, and lines 1 and 2 keep their commands
      When the factory reads this repo's ".factory/dod.md"
      Then the Definition of Done has 4 lines
      And Definition of Done line 1 still has the command "npm run typecheck && npm test && npm run bdd -- --tags \"not @local\""
      And Definition of Done line 1 names the CI check "ci"
      And Definition of Done line 2 still has the command "node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')"

    @ac-2
    Scenario: The new line 4 loads with no command and no CI check
      When the factory reads this repo's ".factory/dod.md"
      Then the Definition of Done has 4 lines
      And Definition of Done line 4 reads "The diff holds no real credential: any secret, token or connection string in it is a test placeholder."
      And Definition of Done line 4 has no command
      And Definition of Done line 4 names no CI check

    @ac-2
    Scenario: The cell's Definition of Done check sends line 4's new text to the judge
      Given a run for item 408 whose scenarios were signed off
      And the repo's Definition of Done is this repo's ".factory/dod.md"
      And every Definition of Done line's command passes in the checkout
      And the judge answers every line it is asked about "passed" with the reason "holds"
      When the cell checks the Definition of Done at Green
      Then the ask to the judge names Definition of Done line 4 with the text "The diff holds no real credential: any secret, token or connection string in it is a test placeholder."
      And the cell ran no command for Definition of Done line 4
      And Definition of Done line 4 passes with the reason "holds"

    @ac-2
    Scenario: A judge that fails the new line 4 still fails the stage as before
      Given a run for item 408 whose scenarios were signed off
      And the repo's Definition of Done is this repo's ".factory/dod.md"
      And every Definition of Done line's command passes in the checkout
      And the judge's first reply answers line 4 "failed" with the reason "a real API key appears in config.yml"
      And on every ask about line 4 alone the judge answers "failed" with the reason "a real API key appears in config.yml"
      When the cell checks the Definition of Done at Green
      Then the ask to the judge names Definition of Done line 4 with the text "The diff holds no real credential: any secret, token or connection string in it is a test placeholder."
      And Definition of Done line 4 fails
