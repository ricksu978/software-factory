@pbi-680
Feature: A self-review claim that follows a hand-back still tells its reviewer to run no full suite, and where the suite passed
  Since #389 the self-reviewer's brief says where the full suite passed, in Green's gate, and tells the reviewer
  to run no full suite. It may run single scenarios with the repo's tag filter, or single test files.
  The brief only knows about a gate run in the cell's own claim. A run can be handed back at a stage boundary,
  such as under a drain or a Prepare restart, and claimed again later from self-review. In that later claim the
  brief says nothing about the full suite, so the reviewer often runs it again.
  With this item, a self-review claim that follows a hand-back finds where the full suite passed at the commit
  under review. That's either Green's gate in an earlier claim, or the CI check that the Definition of Done's
  `ci:` line names. The brief names it and tells the reviewer to run no full suite.
  When the suite passed in neither place, the brief still tells the reviewer to run no full suite and says the
  Definition of Done check will run it.
  A claim whose own Green gate passed gets the same brief as today.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's "bdd.run" is "npm run bdd -- --tags \"not @local\""
    And the repo's "commands.test" is "npm test"
    And the repo's "commands.lint" is "npm run lint"

  Rule: A later claim's brief names Green's gate run from an earlier claim at the same commit

    @ac-1
    Scenario: After a hand-back, the brief names the earlier gate run's command, counts and commit
      Given Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed in an earlier claim
      And that claim handed the run back before self-review
      And the run's branch is at "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says the full suite passed in Green's gate at "c0ffee1"
      And the self-reviewer's brief names the command "npm run bdd -- --tags \"not @local\""
      And the self-reviewer's brief names 12 scenarios passed and 0 failed
      And the self-reviewer's brief says not to run the full suite

    @ac-1
    Scenario: After a hand-back, the brief still allows single scenarios and single test files
      Given Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed in an earlier claim
      And that claim handed the run back before self-review
      And the run's branch is at "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says a single scenario can be run with "npm run bdd" and a "--tags" filter
      And the self-reviewer's brief says single test files may be run to check a finding

    @ac-1
    Scenario: A run handed back in the middle of self-review gets the earlier gate run in its next claim
      Given Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed in an earlier claim
      And that claim handed the run back after self-review's first round, with no new commit
      And the run's branch is at "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says the full suite passed in Green's gate at "c0ffee1"
      And the self-reviewer's brief says not to run the full suite

    @ac-1
    Scenario: With both an earlier gate run and a passed CI check at the commit, the brief names the gate run
      Given the repo's Definition of Done line 1 is "Tests and scenarios pass. `run: npm test && npm run bdd -- --tags \"not @local\"` `ci: ci`"
      And Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed in an earlier claim
      And that claim handed the run back before self-review
      And the run's branch is at "c0ffee1"
      And CI reports the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says the full suite passed in Green's gate at "c0ffee1"
      And the self-reviewer's brief names 12 scenarios passed and 0 failed
      And the self-reviewer's brief says not to run the full suite

    @ac-1
    Scenario: An earlier gate run at another commit doesn't stand in for the commit under review
      Given Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed in an earlier claim
      And a self-review fix was committed as "beef002" after that gate run
      And that claim handed the run back during self-review
      And the run's branch is at "beef002"
      And no CI check has passed on "beef002"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief doesn't say the full suite passed at "beef002"
      And the self-reviewer's brief doesn't say the full suite passed at "c0ffee1"
      And the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite

    @ac-1
    Scenario: An earlier gate run that failed at the commit doesn't count as the suite passing
      Given Green's gate failed at "c0ffee1" with 11 scenarios passed and 1 failed in an earlier claim
      And that claim handed the run back before self-review
      And the run's branch is at "c0ffee1"
      And no CI check has passed on "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief doesn't say the full suite passed at "c0ffee1"
      And the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite

  Rule: With no gate run at the commit, a passed CI check that the Definition of Done names stands in

    Background:
      Given the repo's Definition of Done line 1 is "Tests and scenarios pass. `run: npm test && npm run bdd -- --tags \"not @local\"` `ci: ci`"

    @ac-2
    Scenario: The brief names the passed CI check and its URL, and says not to run the full suite
      Given no gate run passed at "c0ffee1" in any claim
      And the run's branch is at "c0ffee1"
      And CI reports the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says the full suite passed in the CI check "ci" at "c0ffee1"
      And the self-reviewer's brief names "https://github.com/acme/widgets/actions/runs/7001"
      And the self-reviewer's brief says not to run the full suite

    @ac-2
    Scenario: A CI check that passed only on an earlier commit doesn't stand in
      Given no gate run passed at "beef002" in any claim
      And the run's branch is at "beef002"
      And CI reports the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And CI hasn't reported the check "ci" on "beef002"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief doesn't name "https://github.com/acme/widgets/actions/runs/7001"
      And the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite

    @ac-2
    Scenario Outline: A CI check that <state> on the commit doesn't stand in
      Given no gate run passed at "c0ffee1" in any claim
      And the run's branch is at "c0ffee1"
      And CI reports the check "ci" <state> on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief doesn't say the full suite passed at "c0ffee1"
      And the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite

      Examples:
        | state      |
        | failed     |
        | is pending |
        | cancelled  |

    @ac-2
    Scenario: A passed CI check that the Definition of Done doesn't name doesn't stand in
      Given the repo's Definition of Done line 1 is "Tests and scenarios pass. `run: npm test && npm run bdd -- --tags \"not @local\"`"
      And no gate run passed at "c0ffee1" in any claim
      And the run's branch is at "c0ffee1"
      And CI reports the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief doesn't name "https://github.com/acme/widgets/actions/runs/7001"
      And the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite

  Rule: With no passed suite at the commit, the brief still says not to run it, and says the Definition of Done check will

    @ac-3
    Scenario: With neither a gate run nor a passed CI check, the brief leaves the full suite to the Definition of Done check
      Given the repo's Definition of Done line 1 is "Tests and scenarios pass. `run: npm test && npm run bdd -- --tags \"not @local\"` `ci: ci`"
      And no gate run passed at "c0ffee1" in any claim
      And the run's branch is at "c0ffee1"
      And CI hasn't reported the check "ci" on "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite
      And the self-reviewer's brief doesn't say the full suite passed at "c0ffee1"

    @ac-3
    Scenario: A repo whose Definition of Done names no CI check gets the same note when no gate run passed
      Given the repo's Definition of Done line 1 is "Tests and scenarios pass. `run: npm test && npm run bdd -- --tags \"not @local\"`"
      And no gate run passed at "c0ffee1" in any claim
      And the run's branch is at "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says the Definition of Done check will run the full suite

    @ac-3
    Scenario: The brief still allows single scenarios and single test files when no suite passed
      Given no gate run passed at "c0ffee1" in any claim
      And the run's branch is at "c0ffee1"
      And no CI check has passed on "c0ffee1"
      When the factory claims the run and its cell runs self-review
      Then the self-reviewer's brief says a single scenario can be run with "npm run bdd" and a "--tags" filter
      And the self-reviewer's brief says single test files may be run to check a finding

  Rule: A claim whose own Green gate passed gets the same brief as today

    Background:
      Given Green's implementation is at commit "c0ffee1"
      And Green's gate passed at "c0ffee1" with 12 scenarios passed and none failed

    @ac-4 @regression
    Scenario: The first round's brief gives the gate's command, counts and commit, and says not to run the full suite
      When self-review runs its first round
      Then the self-reviewer's brief says the full suite passed in Green's gate at "c0ffee1"
      And the self-reviewer's brief names the command "npm run bdd -- --tags \"not @local\""
      And the self-reviewer's brief names 12 scenarios passed and 0 failed
      And the self-reviewer's brief says not to run the full suite
      And the self-reviewer's brief says a single scenario can be run with "npm run bdd" and a "--tags" filter
      And the self-reviewer's brief says single test files may be run to check a finding

    @ac-4 @regression
    Scenario: The brief's note on Green's gate reads as it did before this item
      When self-review runs its first round
      Then the self-reviewer's brief's note on Green's gate is the note #389 wrote for the gate run at "c0ffee1"

    @ac-4 @regression
    Scenario: After a fix commit in the same claim, the next round's brief still names Green's commit
      Given the self-reviewer holds a finding open in its first round
      And the fix for that finding is committed as "beef002"
      When self-review runs its second round
      Then the self-reviewer's brief says the full suite passed in Green's gate at "c0ffee1"
      And the self-reviewer's brief doesn't say the full suite passed at "beef002"
