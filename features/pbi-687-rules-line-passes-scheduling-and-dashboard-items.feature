@pbi-687
Feature: Readiness passes the rules line for an item that changes only scheduling under spec §7 or the dashboard under spec §8
  The repo's dor.md has a line about items that change the factory's own rules. It says such an item carries a
  "Changes the factory's rules" section, and it lists the rules it means: the state machine in spec §5, the engine
  mechanics spec §6 lists, what a stage in the §6 stage table does, and the policy file format. It also says WIP and
  scheduling in spec §7 and the dashboard in spec §8 aren't among them, so an item that touches only those needs no
  such section. Today readiness fails that line for an item with no section whenever the judge names any spec
  section, §7 and §8 included. Readiness then proposes a rewrite that adds a section the line says the item doesn't
  need.
  With this item, an item with no section that changes only §7 or §8 passes the rules line. An item that changes what
  a §6 stage does still fails the line without a section, and the failure names the stage. An item that passes the
  rules line gets no proposed rewrite that adds a rules section.
  Unless a scenario says otherwise, item "687" is an issue a person, "dana", wrote in the repo "acme/widgets", and its
  body has no "## Changes the factory's rules" section. The board, the repo, the readiness judge and the coding model
  are fakes.

  Background:
    Given item "687" titled "Claim the oldest item first" is an issue "dana" wrote in the repo "acme/widgets"
    And the repo has a ".factory/dor.md" with these lines:
      | text                                                                                                                          |
      | Every acceptance criterion can be tested                                                                                      |
      | An item that changes the factory's own rules says so in its section; WIP and scheduling in §7 and the dashboard in §8 need none |
    And item "687"'s body has no "## Changes the factory's rules" section

  Rule: An item that changes only when the scheduler claims an item, under spec §7, passes the rules line with no section

    @ac-1
    Scenario: An item the judge finds changes only spec §7 passes the rules line
      Given the readiness judge passes every line and finds the item changes spec section "§7"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And the factory holds item "687" in state "Queued"
      And item "687" isn't waiting for the owner's approval

    @ac-1
    Scenario: An item the judge fails on the rules line for having no section, while it finds only spec §7, passes the line
      Given the readiness judge passes line 1, fails line 2 because "The item has no rules section." and finds the item changes spec section "§7"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And that line's reason doesn't say "The item has no rules section."
      And the factory holds item "687" in state "Queued"

    @ac-1
    Scenario: An item that changes only spec §7 and fails another line fails for that line alone
      Given the readiness judge fails line 1 because "Criterion 2 says soon with no measure." and finds the item changes spec section "§7"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And the readiness check failed item "687" on line 1 because "Criterion 2 says soon with no measure."
      And the board item's new readiness comment doesn't ask for a "Changes the factory's rules" section

  Rule: An item that changes only a dashboard page, under spec §8, passes the rules line with no section

    @ac-2
    Scenario: An item the judge finds changes only spec §8 passes the rules line
      Given item "687" is titled "Show the claim order on the board page"
      And the readiness judge passes every line and finds the item changes spec section "§8"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And the factory holds item "687" in state "Queued"
      And item "687" isn't waiting for the owner's approval

    @ac-2
    Scenario: An item the judge fails on the rules line for having no section, while it finds only spec §8, passes the line
      Given item "687" is titled "Show the claim order on the board page"
      And the readiness judge passes line 1, fails line 2 because "The item has no rules section." and finds the item changes spec section "§8"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And the factory holds item "687" in state "Queued"

    @ac-2
    Scenario: An item that changes only spec §7 and spec §8 together passes the rules line
      Given the readiness judge passes every line and finds the item changes spec sections "§7" and "§8"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And the factory holds item "687" in state "Queued"

  Rule: An item that changes what a §6 stage does still fails the rules line with no section, and the failure names the stage

    @ac-3
    Scenario: An item that changes what the address stage does fails the rules line, naming the address stage
      Given item "687" is titled "Address replies to every review comment"
      And the readiness judge passes every line and finds the item changes what the "address" stage in spec section "§6" does
      When the readiness check checks item "687"
      Then the readiness check failed item "687" on line 2
      And that finding names the "address" stage in spec section "§6"
      And the factory holds item "687" in state "NotReady"
      And item "687" isn't waiting for the owner's approval

    @ac-3
    Scenario: An item that changes what the Specify stage does fails the rules line, naming the Specify stage
      Given item "687" is titled "Specify writes one feature file per rule"
      And the readiness judge passes every line and finds the item changes what the "Specify" stage in spec section "§6" does
      When the readiness check checks item "687"
      Then the readiness check failed item "687" on line 2
      And that finding names the "Specify" stage in spec section "§6"
      And the factory holds item "687" in state "NotReady"

    @ac-3
    Scenario: An item that changes a §6 stage and scheduling under §7 fails for the stage alone
      Given the readiness judge passes every line and finds the item changes spec section "§7" and what the "address" stage in spec section "§6" does
      When the readiness check checks item "687"
      Then the readiness check failed item "687" on line 2
      And that finding names the "address" stage in spec section "§6"
      And that finding doesn't name spec section "§7" as one to cover
      And the factory holds item "687" in state "NotReady"

  Rule: An item that passes the rules line gets no proposed rewrite that adds a rules section

    @ac-4
    Scenario: A spec §7 item that fails another line gets no proposed rewrite that adds a rules section
      Given the readiness judge fails line 1 because "Criterion 2 says soon with no measure." and finds the item changes spec section "§7"
      And the coding model will rewrite item "687"'s body to give criterion 2 a measure and add a "## Changes the factory's rules" section for spec section "§7"
      When the readiness check checks item "687"
      Then the readiness check recorded line 2 as passed for item "687"
      And item "687" has no proposed rewrite whose body carries a "## Changes the factory's rules" section

    @ac-4
    Scenario: A spec §7 item the judge failed on the rules line isn't sent for a rewrite on that line
      Given the readiness judge fails line 1 because "Criterion 2 says soon with no measure.", fails line 2 because "The item has no rules section." and finds the item changes spec section "§7"
      And the coding model will rewrite item "687"'s body to give criterion 2 a measure and add a "## Changes the factory's rules" section for spec section "§7"
      When the readiness check checks item "687"
      Then the rewrite request for item "687" doesn't list the criterion "An item that changes the factory's own rules says so in its section; WIP and scheduling in §7 and the dashboard in §8 need none"
      And item "687" has no proposed rewrite whose body carries a "## Changes the factory's rules" section

    @ac-4
    Scenario: A spec §8 item that fails only the rules line gets no proposed rewrite at all
      Given item "687" is titled "Show the claim order on the board page"
      And the readiness judge passes line 1, fails line 2 because "The item has no rules section." and finds the item changes spec section "§8"
      And the coding model will rewrite item "687"'s body to add a "## Changes the factory's rules" section for spec section "§8"
      When the readiness check checks item "687"
      Then the coding model wasn't asked to rewrite item "687"
      And item "687" has no proposed rewrite
