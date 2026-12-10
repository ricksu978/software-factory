@pbi-752
Feature: The retro PBI writer gets the current spec and policy text, so a rule change's Before quotes main word for word
  Since #452 a Retro files a retro PBI for each mistake or inefficiency. A process problem goes to the factory's repo,
  and the PBI that fixes it often changes one of the factory's own rules: a section of the spec, or a policy file such
  as `.factory/dor.md`. Since #395 such a PBI says so under "## Changes the factory's rules", and each change's Before
  must match the rule on `main` word for word, or the readiness check holds the PBI back.
  Today the writer of a retro PBI is given the Definition of Ready to pass and nothing else of the factory's rules, so
  it can't quote a rule it has never seen. It writes "To be filled in" where the Before belongs, and the PBI fails
  readiness until a person copies the text in by hand.
  With this item the request to write a retro PBI carries the spec and the factory's policy text as they read on `main`
  now. A Before the writer quotes from it matches `main` as the readiness check compares them, and no retro PBI is filed
  with a "To be filled in" placeholder. When the spec can't be read from `main`, the filing fails with an error naming
  the spec's path, as it already does when no Definition of Ready can be read, and is tried again later.
  Every scenario runs the factory against a fake board, fake repos and a fake Retro agent. The fake PBI writer quotes a
  Before only from a rule's text that its request gives it, and writes "To be filled in" where the request gives none.
  So no scenario needs a model or the network.

  Background:
    Given the factory's own repo is "acme/factory"
    And the factory's opt-in label is "factory"
    And a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
      | stage       | record                       |
      | Specify     | Specify attempt 1 transcript |
      | Green       | Green attempt 1 transcript   |
      | Self Review | Self Review round 1 findings |
    And "acme/factory" and "acme/shop" each already have a `retro` label
    And on main of "acme/factory", spec section "§6" holds the rule "A lease lasts ten minutes and the worker renews it every minute."
    And on main of "acme/factory", ".factory/dor.md" holds the criterion "Every acceptance criterion can be tested."
    And the PBI writer quotes each Before from the rule's text its request gives it, and writes "To be filled in" where its request gives none

  Rule: A retro PBI that changes a spec section quotes that section's text on main as its Before

    @ac-1
    Scenario: A retro PBI that changes spec section §6 quotes §6 on main word for word
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      And the PBI writer changes the rule "A lease lasts ten minutes and the worker renews it every minute." in spec section "§6"
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI changes spec section "§6" with the Before "A lease lasts ten minutes and the worker renews it every minute."
      And the readiness check finds that Before matches spec section "§6" on main word for word

    @ac-1
    Scenario: The writer is given the spec section as it reads on main now, not an earlier copy
      Given spec section "§6" on main of "acme/factory" changed after "Checkout redesign" started, to the rule "A lease lasts five minutes and the worker renews it every thirty seconds."
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      And the PBI writer changes the rule "A lease lasts five minutes and the worker renews it every thirty seconds." in spec section "§6"
      When "Checkout redesign" closes as Done
      Then the retro PBI filed in "acme/factory" changes spec section "§6" with the Before "A lease lasts five minutes and the worker renews it every thirty seconds."
      And the readiness check finds that Before matches spec section "§6" on main word for word

    @ac-1
    Scenario: A spec rule written with markup and entities in the spec is quoted as the readiness check reads it
      Given on main of "acme/factory", spec section "§6" holds the rule written as "A lease lasts <em>ten</em> minutes &amp; the worker renews it every minute."
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      And the PBI writer changes the rule "A lease lasts ten minutes & the worker renews it every minute." in spec section "§6"
      When "Checkout redesign" closes as Done
      Then the retro PBI filed in "acme/factory" changes spec section "§6" with the Before "A lease lasts ten minutes & the worker renews it every minute."
      And the readiness check finds that Before matches spec section "§6" on main word for word

  Rule: A retro PBI that changes the Definition of Ready quotes `.factory/dor.md` on main as its Before

    @ac-2
    Scenario: A retro PBI that changes the Definition of Ready quotes `.factory/dor.md` on main word for word
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                                    | kind    | stage   | record                       | about   |
        | Specify was handed a PBI whose criteria couldn't be met | mistake | Specify | Specify attempt 1 transcript | process |
      And the PBI writer changes the rule "Every acceptance criterion can be tested." in ".factory/dor.md"
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI changes ".factory/dor.md" with the Before "Every acceptance criterion can be tested."
      And the readiness check finds that Before matches ".factory/dor.md" on main word for word

    @ac-2
    Scenario: The writer is given `.factory/dor.md` as it reads on main now, not an earlier copy
      Given ".factory/dor.md" on main of "acme/factory" changed after "Checkout redesign" started, to hold the criterion "Every acceptance criterion can be tested by a scenario."
      And the Retro agent replies with a Retro whose improvements are:
        | text                                                    | kind    | stage   | record                       | about   |
        | Specify was handed a PBI whose criteria couldn't be met | mistake | Specify | Specify attempt 1 transcript | process |
      And the PBI writer changes the rule "Every acceptance criterion can be tested by a scenario." in ".factory/dor.md"
      When "Checkout redesign" closes as Done
      Then the retro PBI filed in "acme/factory" changes ".factory/dor.md" with the Before "Every acceptance criterion can be tested by a scenario."
      And the readiness check finds that Before matches ".factory/dor.md" on main word for word

  Rule: No retro PBI is filed with a "To be filled in" placeholder

    @ac-3
    Scenario: A retro PBI that changes a spec section holds no placeholder
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      And the PBI writer changes the rule "A lease lasts ten minutes and the worker renews it every minute." in spec section "§6"
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI's body holds no "To be filled in" placeholder

    @ac-3
    Scenario: A retro PBI that changes the Definition of Ready holds no placeholder
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                                    | kind    | stage   | record                       | about   |
        | Specify was handed a PBI whose criteria couldn't be met | mistake | Specify | Specify attempt 1 transcript | process |
      And the PBI writer changes the rule "Every acceptance criterion can be tested." in ".factory/dor.md"
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI's body holds no "To be filled in" placeholder

    @ac-3
    Scenario: A writer reply that still holds a placeholder isn't filed, and the Retro's filing is tried again
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      And the PBI writer's first reply has a body that holds "To be filled in" where a Before belongs
      When "Checkout redesign" closes as Done
      Then no retro PBI is filed in "acme/factory"
      And a Retro on "Checkout redesign" is waiting to be tried again

  Rule: When the spec can't be read from main, the filing fails with an error naming the spec's path

    @ac-4
    Scenario: A spec missing from main fails the filing with an error naming its path, and nothing is filed
      Given main of "acme/factory" holds no "docs/superpowers/specs/2026-11-05-software-factory-design.html"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then the Retro's filing fails with an error naming "docs/superpowers/specs/2026-11-05-software-factory-design.html"
      And no retro PBI is filed in "acme/factory"
      And a Retro on "Checkout redesign" is waiting to be tried again

    @ac-4
    Scenario: Once the spec can be read from main again, the retried filing files the retro PBI once
      Given main of "acme/factory" holds no "docs/superpowers/specs/2026-11-05-software-factory-design.html"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about   |
        | Green lost its lease during a long test run | mistake | Green | Green attempt 1 transcript | process |
      And the PBI writer changes the rule "A lease lasts ten minutes and the worker renews it every minute." in spec section "§6"
      When "Checkout redesign" closes as Done
      And spec section "§6" on main of "acme/factory" holds the rule "A lease lasts ten minutes and the worker renews it every minute." again
      And the time comes to try the Retro's filing again
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI changes spec section "§6" with the Before "A lease lasts ten minutes and the worker renews it every minute."
