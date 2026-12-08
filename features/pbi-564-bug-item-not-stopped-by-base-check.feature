@pbi-564
Feature: The bug item for a red main isn't stopped by the base check, since the base's failing tests are what it exists to fix
  When a merge breaks main, the factory records the break and files a bug item for it (#255), and while the break
  stands that bug item is the only item the scheduler claims (#562). Before a stage charges a failure to an item, the
  cell checks the base commit (#215, #292). If the base fails every test the item fails, the stage stops, asks the
  owner one question blaming the base, and doesn't retry. For the bug item that's the wrong answer: the base fails
  those tests because main is red, and making them pass is the bug item's whole job. Today the bug item asks the base
  question on its first try, so main stays red until a person steps in.
  With this item, while a break stands, its bug item skips the base check:
  - When Open PR finds CI failing tests that CI on the base commit fails too, the run goes back to Green with the
    failure counted against Green's retries, as an item's own CI failure is, and no base question is asked.
  - When a Definition of Done `run:` line fails on tests the base fails too, the failure is charged to the item and
    the stage retries, as a failure the base doesn't share is.
  Any other item, including an item with the "bug" label that isn't the break's bug item and the bug item of a break
  that has been cleared, still asks the base question as it does today.
  These scenarios run the cell engine against a fake control plane, a fake agent and a fake repo host, so cells run
  them all. The repo's base branch is "main", and "origin/main" is at commit "b4se001". Commit "m3rg001" is the merge
  that broke main.

  Background:
    Given "origin/main" is at commit "b4se001"
    And CI passes on every commit unless a scenario says otherwise

  Rule: While a break stands, its bug item sends a CI failure the base shares back to Green, counted against its retries, and asks no base question

    @ac-1
    Scenario: The bug item's CI failure that the base shares goes back to Green instead of asking the base question
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then Green ran 2 times
      And the owner is asked no question
      And no question says the base fails in the cell
      And the item moves to InReview

    @ac-1
    Scenario: Green's brief for the bug item names the failing check and the tests the base shares
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the tests "parses the config" and "reads the board"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the tests "parses the config" and "reads the board"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then Green's second brief says CI failed on the PR's first head
      And Green's second brief names the check "ci" and "https://github.com/acme/widgets/actions/runs/7201"
      And Green's second brief names the tests "parses the config" and "reads the board"

    @ac-1
    Scenario: The bug item's CI failure that the base shares is reported as fixing CI and charged as an attempt
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then exactly 1 attempt in the run says CI failed on "c0ffee1"
      And Green's second attempt was reported as fixing CI on "c0ffee1"

    @ac-1
    Scenario: A bug item whose CI keeps failing the tests the base shares spends its Green retries and then fails
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And Green's fix makes a new commit every time
      And CI reports the check "ci" failed on every head the cell pushes, failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      When the cell runs
      Then Green ran 4 times
      And the item moves to Failed
      And the run's last message says Green failed after its attempts
      And no question says the base fails in the cell

    @ac-1
    Scenario: The bug item's CI failure that the base shares goes back to Green even when the base fails more tests
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the tests "parses the config" and "reads the board"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then Green ran 2 times
      And the owner is asked no question
      And the item moves to InReview

  Rule: Any item that isn't a standing break's bug item still asks the base question when Open PR finds CI failing only tests the base fails too

    @ac-2 @regression
    Scenario: With no break standing, an item's CI failure the base shares asks the base question
      Given no break stands on "main"
      And a run for item 482 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      When the cell runs
      Then Green ran 1 time
      And the item moves to NeedsInput
      And the owner is asked exactly 1 question
      And the question says the base fails in the cell
      And the question names the test "parses the config"
      And the question names the base commit "b4se001"

    @ac-2 @regression
    Scenario: While a break stands, an item with the "bug" label that isn't the break's bug item still asks the base question
      Given commit "m3rg001" broke "main" and the break still stands
      And the break's bug item is item 590
      And a run for item 591 on base "main" whose scenarios were signed off
      And item 591 carries the "bug" label
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      When the cell runs
      Then Green ran 1 time
      And the item moves to NeedsInput
      And the question says the base fails in the cell
      And the question names the base commit "b4se001"

    @ac-2 @regression
    Scenario: The bug item of a break that has been cleared asks the base question like any other item
      Given commit "m3rg001" broke "main" and the break has since been cleared
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the test "parses the config"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      When the cell runs
      Then Green ran 1 time
      And the item moves to NeedsInput
      And the question says the base fails in the cell
      And the question names the base commit "b4se001"

    @ac-2 @regression
    Scenario: An item's CI failure on a test the base passes still goes back to Green as its own
      Given no break stands on "main"
      And a run for item 482 on base "main" whose scenarios were signed off
      And CI reports the check "ci" failed on the PR's first head at "https://github.com/acme/widgets/actions/runs/7201", failing the tests "parses the config" and "totals include VAT"
      And CI reports the check "ci" failed on "b4se001" at "https://github.com/acme/widgets/actions/runs/7001", failing the test "parses the config"
      And CI passes after Green's fix
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then Green ran 2 times
      And the owner is asked no question
      And the item moves to InReview

  Rule: While a break stands, its bug item's Definition of Done run: line that fails on tests the base fails too is charged, and the stage retries

    @ac-3
    Scenario: The bug item's Green retries a run: line failure the base shares and goes on once it passes
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config" on the first attempt only
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then Green ran 2 times
      And the owner is asked no question
      And the item moves to InReview

    @ac-3
    Scenario: The bug item's run: line failure the base shares is charged to the attempt
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config" on the first attempt only
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then Green's first attempt failed on the line "Unit tests pass. `run: npm test`"
      And Green's second brief names the test "parses the config"

    @ac-3
    Scenario: The bug item's run: line that keeps failing on tests the base shares spends its retries and the item fails
      Given commit "m3rg001" broke "main" and the break still stands
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config" on every attempt
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then Green ran 4 times
      And the item moves to Failed
      And no question says the base fails in the cell

    @ac-3
    Scenario: The bug item's address retries a run: line failure the base shares instead of asking the base question
      Given commit "m3rg001" broke "main" and the break still stands
      And the break's bug item 590 is in review on base "main" and its run resumes at address
      And a trusted reviewer commented "rename foo to bar" on the PR
      And CI passes on every pushed fix
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config" on the first attempt only
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then address ran 2 times
      And no question says the base fails in the cell

  Rule: Any item that isn't a standing break's bug item still asks the base question when its run: line fails only on tests the base fails too

    @ac-4 @regression
    Scenario: With no break standing, Green asks the base question for a run: line failure the base shares
      Given no break stands on "main"
      And a run for item 482 on base "main" whose scenarios were signed off
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config"
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then Green ran 1 time
      And the item moves to NeedsInput
      And the owner is asked exactly 1 question
      And the question says the base fails in the cell
      And the question names the test "parses the config"
      And the question names the base commit "b4se001"

    @ac-4 @regression
    Scenario: While a break stands, another item's run: line failure the base shares still asks the base question
      Given commit "m3rg001" broke "main" and the break still stands
      And the break's bug item is item 590
      And a run for item 591 on base "main" whose scenarios were signed off
      And item 591 carries the "bug" label
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config"
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then Green ran 1 time
      And the item moves to NeedsInput
      And the question says the base fails in the cell
      And the question names the base commit "b4se001"

    @ac-4 @regression
    Scenario: The bug item of a break that has been cleared asks the base question for a run: line failure the base shares
      Given commit "m3rg001" broke "main" and the break has since been cleared
      And a run for the break's bug item 590 on base "main" whose scenarios were signed off
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config"
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then Green ran 1 time
      And the item moves to NeedsInput
      And the question says the base fails in the cell

    @ac-4 @regression
    Scenario: With no break standing, address asks the base question for a run: line failure the base shares
      Given no break stands on "main"
      And an item 482 in review on base "main" whose run resumes at address
      And a trusted reviewer commented "rename foo to bar" on the PR
      And CI passes on the pushed fix
      And the repo's Definition of Done has the line "Unit tests pass. `run: npm test`"
      And on the item's branch the command fails the test "parses the config"
      And on commit "b4se001" the command fails the test "parses the config"
      When the cell runs
      Then address ran 1 time
      And the item moves to NeedsInput
      And the question says the base fails in the cell
      And the question names the base commit "b4se001"
