@pbi-453
Feature: The item page shows a Retro section with links to the PBIs it filed or commented on
  Since PBI 451 a PBI that closes gets a Retro, which records "What went well" and "What can be improved". Each
  improvement is a mistake or an inefficiency, with the stage it happened in and the record that shows it. Since
  PBI 452 the Retro files a retro PBI for each improvement, or comments on an open retro PBI that already covers it.
  Today none of this shows on the item page, so the operator can't see what the Retro found or where it went.
  With this item the item page has a Retro section. Once the Retro has run, the section shows what went well and
  what can be improved, and links to each PBI the Retro filed or commented on. Before the Retro runs, the section
  says the Retro is pending.
  "Item page" means the item's Run detail page. Every scenario runs the factory against a fake board, fake repos and
  a fake Retro agent, so it needs no model and no network.

  Background:
    Given the factory's own repo is "acme/factory"
    And a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
      | stage       | record                       |
      | Specify     | Specify attempt 1 transcript |
      | Green       | Green attempt 1 transcript   |
      | Self Review | Self Review round 1 findings |
    And "acme/factory" and "acme/shop" each already have a `retro` label
    And an operator "octo" is signed in

  Rule: Once the Retro has run, the item page's Retro section shows what went well and what can be improved

    @ac-1
    Scenario: The Retro section shows both parts of the Retro
      Given the Retro agent replies with a Retro that went well in "Specify wrote every scenario at the first try" and whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   | code    |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the item page has a Retro section
      And the Retro section doesn't say the Retro is pending
      And the Retro section shows "Specify wrote every scenario at the first try" under "What went well"
      And the Retro section shows these under "What can be improved":
        | text                                          | kind         | stage       | record                       |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings |

    @ac-1
    Scenario: A PBI the Product Owner closed as Not Done shows its Retro too
      Given "Checkout redesign" is at Human Review
      And the Retro agent replies with a Retro that went well in "Specify wrote every scenario at the first try" and whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When the Product Owner closes "Checkout redesign" as Not Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section shows "Specify wrote every scenario at the first try" under "What went well"
      And the Retro section shows "Green broke the lint rule it was told about" under "What can be improved"

    @ac-1
    Scenario: A Retro with nothing to improve shows what went well and links to no PBI
      Given the Retro agent replies with a Retro that went well in "Specify wrote every scenario at the first try" and has no improvements
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section shows "Specify wrote every scenario at the first try" under "What went well"
      And the Retro section says there is nothing to improve
      And the Retro section links to no PBI
      And the Retro section doesn't say the Retro is pending

  Rule: The Retro section links to each PBI the Retro filed or commented on

    @ac-1
    Scenario: A retro PBI filed in the PBI's own repo is linked from the Retro section
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to the retro PBI filed in "acme/shop", as filed
      And that link sits beside "Green broke the lint rule it was told about"

    @ac-1
    Scenario: A retro PBI filed in the factory's repo is linked from the Retro section
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to the retro PBI filed in "acme/factory", as filed

    @ac-1
    Scenario: An open retro PBI the Retro commented on is linked from the Retro section
      Given "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to issue 300 in "acme/shop", as commented on
      And that link sits beside "Green broke the lint rule it was told about"
      And the Retro section links to 1 PBI in all

    @ac-1
    Scenario: A Retro that files one PBI and comments on another links to both
      Given "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   | code    |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to issue 300 in "acme/shop", as commented on
      And the Retro section links to the retro PBI filed in "acme/factory", as filed
      And the Retro section links to 2 PBIs in all

    @ac-1
    Scenario: A new retro PBI that follows a closed one links to the new one, not the closed one
      Given "acme/shop" has a closed issue 250 "Green ignores lint rules it was told about" with the label "retro"
      And issue 250 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to the retro PBI filed in "acme/shop", as filed
      And the Retro section doesn't link to issue 250 in "acme/shop"

    @ac-1
    Scenario: A Retro the factory handles a second time still links to each PBI once
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the factory handles the Retro of "Checkout redesign" a second time
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to 1 PBI in all

    @ac-1
    Scenario: An improvement whose filing the repo refused has no link until the filing is tried again
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   | code    |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      And "acme/factory" refuses the first retro PBI the factory tries to file there
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to the retro PBI filed in "acme/shop", as filed
      And the Retro section links to 1 PBI in all
      And the Retro section shows "Self Review re-read files it had already read" under "What can be improved"
      When the time comes to try the Retro's filing again
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section links to the retro PBI filed in "acme/factory", as filed
      And the Retro section links to 2 PBIs in all

  Rule: Before the Retro runs, the Retro section says it is pending

    @ac-1
    Scenario: A closed PBI whose Retro hasn't run yet shows the Retro as pending
      Given the Retro agent hasn't answered yet
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then the item page has a Retro section
      And the Retro section says the Retro is pending
      And the Retro section shows nothing under "What went well" or "What can be improved"
      And the Retro section links to no PBI

    @ac-1
    Scenario: A Retro whose call failed and waits to be tried again shows as pending
      Given the Retro agent's first call fails
      When "Checkout redesign" closes as Done
      And the operator opens the item page of "Checkout redesign"
      Then a Retro on "Checkout redesign" is waiting to be tried again
      And the Retro section says the Retro is pending
      And the Retro section links to no PBI

    @ac-1
    Scenario: A PBI that hasn't closed yet shows its Retro as pending
      Given "Checkout redesign" is in progress at Green
      When the operator opens the item page of "Checkout redesign"
      Then the item page has a Retro section
      And the Retro section says the Retro is pending

    @ac-1
    Scenario: A pending Retro shows its result once it has run
      Given the Retro agent's first call fails
      And the Retro agent's second call replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the time comes to try the Retro again
      And the operator opens the item page of "Checkout redesign"
      Then the Retro section doesn't say the Retro is pending
      And the Retro section shows "Green broke the lint rule it was told about" under "What can be improved"
      And the Retro section links to the retro PBI filed in "acme/shop", as filed
