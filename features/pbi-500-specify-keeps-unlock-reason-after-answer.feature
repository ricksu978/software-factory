@pbi-500 @db
Feature: Specify keeps the unlock reason or the /changes text after a question it asks is answered
  After an operator unlocks an item's signed-off scenarios, or the Product Owner replies /changes at sign-off,
  Specify must rewrite the scenarios. Its brief names the operator's reason or the requested changes, and an attempt
  that changes no feature file fails. Today, if Specify then asks a question and the Product Owner answers it, the
  next claim gets only the answer. The reason or the requested changes are lost, and an attempt that changes nothing
  passes. With this item, the next Specify claim's brief carries both, and an attempt that changes no feature file
  still fails. Once the Product Owner sends /approve, Red and the stages after it get no unlock reason and no
  /changes text, as today. A run with neither an unlock nor a /changes still gets the newest answer, as today.
  In each scenario item 500 is in "acme/widgets", its open run works on the branch "factory/pbi-500-r1", "pia" is the
  Product Owner and "octo" is an operator. The board, GitHub, the repo and the cells are fakes. Every scenario needs
  Postgres, which each test starts for itself.

  Background:
    Given the control plane is running with a fake board

  Rule: After an unlock and an answered question from Specify, Specify's brief carries the reason and the answer, and Specify must still change a feature file

    @ac-1
    Scenario: The next Specify brief carries both the operator's reason and the Product Owner's answer
      Given item 500 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      When a cell next claims item 500 and runs the "specify" stage
      Then Specify's brief holds the operator's reason "the refund rule changed"
      And Specify's brief holds the answer "Yes, partial refunds count"

    @ac-1
    Scenario: An attempt that changes no feature file still fails after the question is answered
      Given item 500 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      When a cell next claims item 500 and runs the "specify" stage, whose agent leaves every feature file as it was
      Then Specify's attempt fails with "an operator unlocked the scenarios, and no feature file changed"
      And item 500 doesn't wait for sign-off

    @ac-1
    Scenario: An attempt that rewrites the scenarios after the answer goes to the Product Owner for sign-off
      Given item 500 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      When a cell next claims item 500 and runs the "specify" stage, whose agent changes a feature file and commits it at "aaa111"
      Then Specify's brief holds the operator's reason "the refund rule changed"
      And Specify's attempt passes
      And item 500 waits for sign-off on scenarios at "aaa111"

    @ac-1
    Scenario: After a second question Specify still gets the reason, with the newest answer
      Given item 500 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      And Specify, run for item 500 again, asked the question "Is the limit per order or per customer?"
      And "pia" answers item 500's question with "Per order"
      When a cell next claims item 500 and runs the "specify" stage, whose agent leaves every feature file as it was
      Then Specify's brief holds the operator's reason "the refund rule changed"
      And Specify's brief holds the answer "Per order"
      And Specify's attempt fails with "an operator unlocked the scenarios, and no feature file changed"

  Rule: After /changes and an answered question from Specify, Specify's brief carries the requested changes and the answer, and Specify must still change a feature file

    @ac-2
    Scenario: The next Specify brief carries both the requested changes and the Product Owner's answer
      Given item 500 waits for sign-off on scenarios at "abc123"
      And "pia" comments "/changes Refunds over 500 EUR need a second approval" on item 500
      And Specify, run for item 500, asked the question "Who gives the second approval?"
      And "pia" answers item 500's question with "A finance lead"
      When a cell next claims item 500 and runs the "specify" stage
      Then Specify's brief holds the requested changes "Refunds over 500 EUR need a second approval"
      And Specify's brief holds the answer "A finance lead"

    @ac-2
    Scenario: An attempt that changes no feature file still fails after the question is answered
      Given item 500 waits for sign-off on scenarios at "abc123"
      And "pia" comments "/changes Refunds over 500 EUR need a second approval" on item 500
      And Specify, run for item 500, asked the question "Who gives the second approval?"
      And "pia" answers item 500's question with "A finance lead"
      When a cell next claims item 500 and runs the "specify" stage, whose agent leaves every feature file as it was
      Then Specify's attempt fails with "the owner asked for changes, and no feature file changed"
      And item 500 doesn't wait for sign-off

    @ac-2
    Scenario: An attempt that rewrites the scenarios after the answer goes to the Product Owner for sign-off again
      Given item 500 waits for sign-off on scenarios at "abc123"
      And "pia" comments "/changes Refunds over 500 EUR need a second approval" on item 500
      And Specify, run for item 500, asked the question "Who gives the second approval?"
      And "pia" answers item 500's question with "A finance lead"
      When a cell next claims item 500 and runs the "specify" stage, whose agent changes a feature file and commits it at "aaa111"
      Then Specify's brief holds the requested changes "Refunds over 500 EUR need a second approval"
      And Specify's attempt passes
      And item 500 waits for sign-off on scenarios at "aaa111"

    @ac-2
    Scenario: After a second question Specify still gets the requested changes, with the newest answer
      Given item 500 waits for sign-off on scenarios at "abc123"
      And "pia" comments "/changes Refunds over 500 EUR need a second approval" on item 500
      And Specify, run for item 500, asked the question "Who gives the second approval?"
      And "pia" answers item 500's question with "A finance lead"
      And Specify, run for item 500 again, asked the question "Does the limit include VAT?"
      And "pia" answers item 500's question with "Yes, VAT included"
      When a cell next claims item 500 and runs the "specify" stage, whose agent leaves every feature file as it was
      Then Specify's brief holds the requested changes "Refunds over 500 EUR need a second approval"
      And Specify's brief holds the answer "Yes, VAT included"
      And Specify's attempt fails with "the owner asked for changes, and no feature file changed"

  Rule: Once the Product Owner approves the rewritten scenarios, Red and later stages get no unlock reason and no /changes text

    @ac-3 @regression
    Scenario: Red gets no unlock reason after the rewritten scenarios are approved
      Given item 500 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      And Specify, run for item 500 again, wrote scenarios that wait for sign-off at "aaa111"
      When "pia" comments "/approve" on item 500
      And a cell next claims item 500 and runs the "red" stage
      Then the claim carries no unlock reason and no requested changes
      And Red's brief doesn't hold "the refund rule changed"

    @ac-3 @regression
    Scenario: Red gets no /changes text after the rewritten scenarios are approved
      Given item 500 waits for sign-off on scenarios at "abc123"
      And "pia" comments "/changes Refunds over 500 EUR need a second approval" on item 500
      And Specify, run for item 500, asked the question "Who gives the second approval?"
      And "pia" answers item 500's question with "A finance lead"
      And Specify, run for item 500 again, wrote scenarios that wait for sign-off at "aaa111"
      When "pia" comments "/approve" on item 500
      And a cell next claims item 500 and runs the "red" stage
      Then the claim carries no unlock reason and no requested changes
      And Red's brief doesn't hold "Refunds over 500 EUR need a second approval"

    @ac-3 @regression
    Scenario: A question Green asks after the approval brings only its own answer, with no unlock reason
      Given item 500 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      And Specify, run for item 500 again, wrote scenarios that wait for sign-off at "aaa111"
      And "pia" comments "/approve" on item 500
      And Green, run for item 500, asked the question "Should the refund log keep the order number?"
      And "pia" answers item 500's question with "Keep the order number"
      When a cell next claims item 500
      Then the claim carries the answer "Keep the order number" as the item's newest decision
      And the claim carries no unlock reason and no requested changes

  Rule: A run with no unlock and no /changes gets the newest answer, as today

    @ac-4 @regression
    Scenario: A claim after an answered question gets that answer
      Given item 500 is InProgress at stage "green" and its open run has no unlock and no /changes
      And Green, run for item 500, asked the question "Should the export keep the header row?"
      And "pia" answers item 500's question with "Keep the header row"
      When a cell next claims item 500
      Then the claim carries the answer "Keep the header row" as the item's newest decision
      And the claim carries no unlock reason and no requested changes

    @ac-4 @regression
    Scenario: A claim after two answered questions gets the newer answer
      Given item 500 is InProgress at stage "green" and its open run has no unlock and no /changes
      And Green, run for item 500, asked the question "Should the export keep the header row?"
      And "pia" answers item 500's question with "Keep the header row"
      And Green, run for item 500 again, asked the question "Comma or semicolon?"
      And "pia" answers item 500's question with "Semicolon"
      When a cell next claims item 500
      Then the claim carries the answer "Semicolon" as the item's newest decision

    @ac-4 @regression
    Scenario: Specify, after its own question is answered in a run with no unlock and no /changes, gets the answer and writes its scenarios as usual
      Given item 500 is InProgress at stage "specify" and its open run has no unlock and no /changes
      And Specify, run for item 500, asked the question "Do partial refunds count as refunds?"
      And "pia" answers item 500's question with "Yes, partial refunds count"
      When a cell next claims item 500 and runs the "specify" stage, whose agent writes a new feature file and commits it at "aaa111"
      Then the claim carries the answer "Yes, partial refunds count" as the item's newest decision
      And Specify's attempt passes
      And item 500 waits for sign-off on scenarios at "aaa111"
