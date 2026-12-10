@pbi-710
Feature: A PBI closed before any of its stages ran gets no Retro, so closing unbuilt work files no new PBIs
  Since #451 every PBI that closes as Done, Not Done or Partially Done gets a Retro, and since #452 that Retro files a
  retro PBI, or comments on one, for each problem it finds. A PBI that passed its readiness checks and was then
  withdrawn from the queue before any stage ran has nothing but readiness checks to look back on. Its Retro still runs
  an agent call, and that call can file new PBIs about work that never happened.
  With this item, a PBI whose run holds readiness checks and no stage attempt still closes at its final stage, but no
  Retro is queued for it. A PBI that ran at least one stage gets its Retro as it does today. A Retro that was queued
  before this change for a PBI that ran no stage is settled by the worker's next sweep: no agent call, recorded as
  done, and nothing filed or commented on. The item page shows such a PBI's Retro as none, not pending.
  Only a split parent closes as Partially Done, and since #451 it gets no Retro of its own. Each of its children that
  ran a stage gets one.
  Every scenario runs the factory against a fake board, fake repos and a fake Retro agent, so it needs no model and no
  network. The fake Retro agent, when it is called, replies with a Retro that has one code improvement, so a call
  that should not have happened would file a retro PBI.

  Background:
    Given the factory's own repo is "acme/factory"
    And "acme/factory" and "acme/shop" each already have a `retro` label
    And the Retro agent replies with a Retro whose improvements are:
      | text                                        | kind    | stage | record                     | about |
      | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
    And an operator "octo" is signed in

  Rule: A PBI that ran no stage keeps its final stage when it closes, and no Retro is queued for it

    @ac-1
    Scenario: A queued PBI the Product Owner withdraws by closing its issue closes as Not Done with no Retro
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When the Product Owner closes issue 130 in "acme/shop"
      Then the final stage of "Dark mode" is Not Done
      And the board shows "Dark mode" with its Not Done status
      And no Retro is queued for "Dark mode"

    @ac-1
    Scenario: A queued PBI the Product Owner withdraws by taking its label off closes as Not Done with no Retro
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When the Product Owner takes the label "factory" off issue 130 in "acme/shop"
      Then the final stage of "Dark mode" is Not Done
      And no Retro is queued for "Dark mode"

    @ac-1
    Scenario: A PBI that failed its readiness checks before it passed and was queued gets no Retro when it closes
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds these readiness checks and no stage attempt:
        | result |
        | failed |
        | failed |
        | passed |
      And "Dark mode" is Queued
      When the Product Owner closes "Dark mode" as Not Done
      Then the final stage of "Dark mode" is Not Done
      And no Retro is queued for "Dark mode"

    @ac-1
    Scenario: A queued PBI an operator overrides to Abandoned closes as Not Done with no Retro
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When an operator overrides "Dark mode" to "Abandoned" from the dashboard with the reason "no longer wanted"
      Then the final stage of "Dark mode" is Not Done
      And no Retro is queued for "Dark mode"

    @ac-1
    Scenario: A PBI that ran no stage files and comments nothing after it closes and the worker sweeps Retros
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When the Product Owner closes "Dark mode" as Not Done
      And the worker sweeps Retros
      Then the Retro agent was not called
      And no retro PBI is filed in "acme/shop"
      And no retro PBI is filed in "acme/factory"
      And no issue gets a comment from the Retro

    @ac-1
    Scenario: A split child withdrawn before any stage ran gets no Retro, while its sibling that ran stages gets one
      Given a split parent "Payments overhaul" with the children "Pay by card" and "Pay by transfer"
      And "Pay by card" has run these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
        | Green   | Green attempt 1 transcript   |
      And "Pay by transfer" has run readiness checks and no stage attempt, and is Queued
      When "Pay by card" closes as Done
      And the Product Owner closes "Pay by transfer" as Not Done
      Then the final stage of "Payments overhaul" is Partially Done
      And the final stage of "Pay by transfer" is Not Done
      And a Retro is queued for "Pay by card"
      And no Retro is queued for "Pay by transfer"
      And no Retro is queued for "Payments overhaul"

    @ac-1 @ac-2
    Scenario: A PBI closed before any stage ran, then reopened and built, gets a Retro only for the close after its stages ran
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When the Product Owner closes "Dark mode" as Not Done
      And the worker sweeps Retros
      And the Product Owner reopens issue 130 in "acme/shop"
      And "Dark mode" runs these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
        | Green   | Green attempt 1 transcript   |
      And "Dark mode" closes as Done
      And the worker sweeps Retros
      Then the Retro agent was called once
      And "Dark mode" has one Retro recorded
      And one retro PBI is filed in "acme/shop"

  Rule: A PBI that ran at least one stage gets its Retro when it closes, as today

    @ac-2 @regression
    Scenario: A PBI that ran its stages and closes as Done gets a Retro
      Given a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
        | stage       | record                       |
        | Specify     | Specify attempt 1 transcript |
        | Green       | Green attempt 1 transcript   |
        | Self Review | Self Review round 1 findings |
      When "Checkout redesign" closes as Done
      Then the final stage of "Checkout redesign" is Done
      And a Retro is queued for "Checkout redesign"

    @ac-2 @regression
    Scenario: A PBI that ran its stages and the Product Owner closes as Not Done gets a Retro
      Given a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
        | Green   | Green attempt 1 transcript   |
      And "Checkout redesign" is at Human Review
      When the Product Owner closes "Checkout redesign" as Not Done
      Then the final stage of "Checkout redesign" is Not Done
      And a Retro is queued for "Checkout redesign"

    @ac-2 @regression
    Scenario: A PBI whose only stage attempt was one failed Specify attempt still gets a Retro when it closes
      Given a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
      And the Specify attempt of "Checkout redesign" failed
      When the Product Owner closes "Checkout redesign" as Not Done
      Then the final stage of "Checkout redesign" is Not Done
      And a Retro is queued for "Checkout redesign"

    @ac-2 @regression
    Scenario: The children of a split parent that closes as Partially Done each get a Retro when they ran stages
      Given a split parent "Payments overhaul" with the children "Pay by card" and "Pay by transfer"
      And "Pay by card" has run these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
        | Green   | Green attempt 1 transcript   |
      And "Pay by transfer" has run these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
      And "Pay by transfer" is at Human Review
      When "Pay by card" closes as Done
      And the Product Owner closes "Pay by transfer" as Not Done
      Then the final stage of "Payments overhaul" is Partially Done
      And a Retro is queued for "Pay by card"
      And a Retro is queued for "Pay by transfer"
      And no Retro is queued for "Payments overhaul"

    @ac-2 @regression
    Scenario: A PBI that ran its stages has its Retro run by the worker's sweep and files what it found
      Given a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
        | Green   | Green attempt 1 transcript   |
      When "Checkout redesign" closes as Done
      And the worker sweeps Retros
      Then the Retro agent was called once
      And "Checkout redesign" has one Retro recorded
      And one retro PBI is filed in "acme/shop"

  Rule: A Retro queued before this change for a PBI that ran no stage is settled without an agent call

    @ac-3
    Scenario: A Retro left queued for a PBI that ran no stage is recorded as done with no agent call
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it
      When the worker sweeps Retros
      Then the Retro agent was not called
      And the Retro on "Dark mode" is recorded as done
      And no Retro on "Dark mode" is waiting to be tried again

    @ac-3
    Scenario: A Retro left queued for a PBI that ran no stage files nothing and comments on nothing
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" with the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it
      When the worker sweeps Retros
      Then no retro PBI is filed in "acme/shop"
      And no retro PBI is filed in "acme/factory"
      And issue 301 in "acme/shop" gets no comment
      And no issue gets a comment from the Retro

    @ac-3
    Scenario: A Retro left waiting to be tried again for a PBI that ran no stage is settled once it is due, with no agent call
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it whose first call failed
      When the time comes to try the Retro again
      Then the Retro agent was not called again
      And the Retro on "Dark mode" is recorded as done
      And no Retro on "Dark mode" is waiting to be tried again

    @ac-3
    Scenario: A settled Retro for a PBI that ran no stage is not run on a later sweep
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it
      When the worker sweeps Retros
      And the worker sweeps Retros a day later
      Then the Retro agent was not called
      And no retro PBI is filed in "acme/shop"

    @ac-3
    Scenario: In one sweep, the Retro of a PBI that ran no stage is settled and the Retro of a PBI that ran stages still runs
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it
      And a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
        | stage   | record                       |
        | Specify | Specify attempt 1 transcript |
        | Green   | Green attempt 1 transcript   |
      And "Checkout redesign" closed as Done, with a Retro queued for it
      When the worker sweeps Retros
      Then the Retro agent was called once
      And the Retro call was for "Checkout redesign"
      And "Checkout redesign" has one Retro recorded
      And the Retro on "Dark mode" is recorded as done
      And one retro PBI is filed in "acme/shop"
      And that retro PBI links back to issue 120 in "acme/shop"

  Rule: The item page of a PBI closed before any stage ran shows its Retro as none

    @ac-4
    Scenario: A PBI closed before any stage ran shows its Retro as none
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When the Product Owner closes "Dark mode" as Not Done
      And the operator opens the item page of "Dark mode"
      Then the item page has a Retro section
      And the Retro section says the item has no Retro
      And the Retro section doesn't say the Retro is pending
      And the Retro section links to no PBI

    @ac-4
    Scenario: A PBI closed before any stage ran still shows its Retro as none after the worker sweeps Retros
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" is Queued
      When the Product Owner closes "Dark mode" as Not Done
      And the worker sweeps Retros
      And the operator opens the item page of "Dark mode"
      Then the Retro section says the item has no Retro
      And the Retro section shows nothing under "What went well" or "What can be improved"

    @ac-4
    Scenario: A PBI whose Retro was queued before this change shows its Retro as none once the worker has settled it
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it
      When the worker sweeps Retros
      And the operator opens the item page of "Dark mode"
      Then the Retro section says the item has no Retro
      And the Retro section doesn't say the Retro is pending
      And the Retro section links to no PBI

    @ac-4
    Scenario: A PBI whose Retro was queued before this change and not yet swept shows its Retro as none, not pending
      Given a PBI "Dark mode", issue 130 in "acme/shop", whose run holds one readiness check that passed and no stage attempt
      And "Dark mode" closed as Not Done before this change, with a Retro queued for it
      When the operator opens the item page of "Dark mode"
      Then the Retro section says the item has no Retro
      And the Retro section doesn't say the Retro is pending
