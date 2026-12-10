@pbi-547
Feature: A Retro checks every open issue in the repo before it files, so a problem an ordinary PBI already covers gets a comment there
  Since #452 a Retro files a retro PBI for each mistake or inefficiency, in the factory's repo for a process problem
  and in the PBI's own repo for a code problem. Before it files, it looks only at issues with the `retro` label. An
  open `retro` issue that covers the problem gets a comment in place of a new PBI. A closed one is linked from the
  new retro PBI. An open ordinary PBI that already covers the problem is ignored, so the Retro files a duplicate of it.
  With this item the Retro checks every open issue in that repo, whatever its labels. When an open ordinary PBI covers
  the problem, the Retro comments on it with the new occurrence and a link back to the PBI the Retro was on, and files
  nothing. A closed ordinary PBI still never counts, and `retro` issues, open or closed, count as they do today. A
  repo where the Retro only comments on an ordinary PBI gets no `retro` label.
  Every scenario runs the factory against a fake board, fake repos and a fake Retro agent, so it needs no model and
  no network.

  Background:
    Given the factory's own repo is "acme/factory"
    And the factory's opt-in label is "factory"
    And a PBI "Checkout redesign", issue 120 in "acme/shop", whose run has these records:
      | stage       | record                       |
      | Specify     | Specify attempt 1 transcript |
      | Green       | Green attempt 1 transcript   |
      | Self Review | Self Review round 1 findings |
    And "acme/factory" and "acme/shop" each already have a `retro` label

  Rule: An open ordinary PBI that covers the problem gets a comment with the new occurrence, and nothing is filed

    @ac-1
    Scenario: An open issue without the retro label that covers the problem gets a comment with the occurrence and a link back
      Given "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 301 in "acme/shop" gets one comment
      And that comment describes "Green broke the lint rule it was told about" in the Green stage
      And that comment links back to issue 120 in "acme/shop"
      And no retro PBI is filed in "acme/shop"

    @ac-1
    Scenario: An open issue with no labels at all counts when it covers the problem
      Given "acme/shop" has an open issue 303 "Lint rules aren't followed" with no labels
      And issue 303 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 303 in "acme/shop" gets one comment
      And no retro PBI is filed in "acme/shop"

    @ac-1
    Scenario: A process problem covered by an open ordinary PBI in the factory's repo gets a comment there
      Given "acme/factory" has an open issue 90 "Specify should prove each scenario fails first" with the labels "factory" and "enhancement"
      And issue 90 covers the problem "Specify wrote a scenario that passed at Red"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then issue 90 in "acme/factory" gets one comment
      And that comment links back to issue 120 in "acme/shop"
      And no retro PBI is filed in "acme/factory"

    @ac-1
    Scenario: The ordinary PBI that gets the comment keeps its own labels and stays open
      Given "acme/factory" has an open issue 90 "Specify should prove each scenario fails first" with the labels "factory" and "enhancement"
      And issue 90 covers the problem "Specify wrote a scenario that passed at Red"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then issue 90 in "acme/factory" gets one comment
      And issue 90 in "acme/factory" carries only the labels "factory" and "enhancement"
      And issue 90 in "acme/factory" stays open

    @ac-1
    Scenario: One problem is covered by an ordinary PBI and another by nothing, so the Retro comments on one and files the other
      Given "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And "acme/shop" has an open issue 302 "Self Review misses unused imports" without the label "retro"
      And issue 302 doesn't cover the problem "Green left a failing test skipped"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
        | Green left a failing test skipped           | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 301 in "acme/shop" gets one comment
      And issue 302 in "acme/shop" gets no comment
      And one retro PBI is filed in "acme/shop"
      And the retro PBI filed in "acme/shop" describes "Green left a failing test skipped"

    @ac-1
    Scenario: Only an open ordinary PBI in the repo the problem belongs to counts
      Given "acme/shop" has an open issue 304 "Specify should prove each scenario fails first" without the label "retro"
      And issue 304 in "acme/shop" covers the problem "Specify wrote a scenario that passed at Red"
      And "acme/factory" has an open issue 90 "Specify should prove each scenario fails first" with the labels "factory" and "enhancement"
      And issue 90 in "acme/factory" covers the problem "Specify wrote a scenario that passed at Red"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then issue 90 in "acme/factory" gets one comment
      And issue 304 in "acme/shop" gets no comment
      And no retro PBI is filed in "acme/factory"

    @ac-1
    Scenario: An open ordinary PBI covers a problem whose earlier retro PBI is closed, so it gets the comment and nothing is filed
      Given "acme/shop" has a closed issue 250 "Green ignores lint rules it was told about" with the label "retro"
      And issue 250 covers the problem "Green broke the lint rule it was told about"
      And "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 301 in "acme/shop" gets one comment
      And no retro PBI is filed in "acme/shop"
      And issue 250 in "acme/shop" gets no comment
      And issue 250 in "acme/shop" stays closed

    @ac-1
    Scenario: A Retro that the factory handles a second time adds no second comment to the ordinary PBI
      Given "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the factory handles the Retro of "Checkout redesign" a second time
      Then issue 301 in "acme/shop" gets one comment
      And no retro PBI is filed in "acme/shop"

  Rule: A closed ordinary PBI never counts as covering a problem

    @ac-2 @regression
    Scenario: A closed issue without the retro label that covers the problem doesn't count, so a retro PBI is filed
      Given "acme/shop" has a closed issue 280 "Green ignores lint rules it was told about" without the label "retro"
      And issue 280 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And that retro PBI doesn't link to issue 280 in "acme/shop"
      And issue 280 in "acme/shop" gets no comment
      And issue 280 in "acme/shop" stays closed

    @ac-2 @regression
    Scenario: A closed ordinary PBI and a closed retro PBI both cover the problem, so the new retro PBI links only to the retro one
      Given "acme/shop" has a closed issue 280 "Green ignores lint rules it was told about" without the label "retro"
      And issue 280 covers the problem "Green broke the lint rule it was told about"
      And "acme/shop" has a closed issue 250 "Green ignores lint rules it was told about" with the label "retro"
      And issue 250 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And that retro PBI links to issue 250 in "acme/shop"
      And that retro PBI doesn't link to issue 280 in "acme/shop"

    @ac-2
    Scenario: A closed ordinary PBI and an open one both cover the problem, so only the open one gets the comment
      Given "acme/shop" has a closed issue 280 "Green ignores lint rules it was told about" without the label "retro"
      And issue 280 covers the problem "Green broke the lint rule it was told about"
      And "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 301 in "acme/shop" gets one comment
      And issue 280 in "acme/shop" gets no comment
      And issue 280 in "acme/shop" stays closed
      And no retro PBI is filed in "acme/shop"

  Rule: Retro issues, open or closed, count as they do today

    @ac-3 @regression
    Scenario: An open retro PBI that covers the problem still gets a comment, and nothing is filed
      Given "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 300 in "acme/shop" gets one comment
      And that comment links back to issue 120 in "acme/shop"
      And no retro PBI is filed in "acme/shop"

    @ac-3 @regression
    Scenario: A closed retro PBI that covers the problem is linked from the new retro PBI and stays closed
      Given "acme/shop" has a closed issue 250 "Green ignores lint rules it was told about" with the label "retro"
      And issue 250 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And that retro PBI links to issue 250 in "acme/shop"
      And that retro PBI links back to issue 120 in "acme/shop"
      And issue 250 in "acme/shop" gets no comment
      And issue 250 in "acme/shop" stays closed

    @ac-3 @regression
    Scenario: A closed retro PBI covers the problem and an open ordinary PBI covers something else, so a new retro PBI links to the closed one
      Given "acme/shop" has a closed issue 250 "Green ignores lint rules it was told about" with the label "retro"
      And issue 250 covers the problem "Green broke the lint rule it was told about"
      And "acme/shop" has an open issue 302 "Self Review misses unused imports" without the label "retro"
      And issue 302 doesn't cover the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And that retro PBI links to issue 250 in "acme/shop"
      And issue 302 in "acme/shop" gets no comment
      And issue 250 in "acme/shop" stays closed

  Rule: A repo where the Retro only comments on an ordinary PBI gets no retro label

    @ac-4
    Scenario: A repo without a retro label that only gets a comment on an ordinary PBI gets no retro label
      Given "acme/shop" has no `retro` label
      And "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 301 in "acme/shop" gets one comment
      And the factory created no label in "acme/shop"
      And "acme/shop" has no `retro` label

    @ac-4
    Scenario: The factory's repo without a retro label that only gets a comment on an ordinary PBI gets no retro label
      Given "acme/factory" has no `retro` label
      And "acme/factory" has an open issue 90 "Specify should prove each scenario fails first" with the labels "factory" and "enhancement"
      And issue 90 covers the problem "Specify wrote a scenario that passed at Red"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then issue 90 in "acme/factory" gets one comment
      And the factory created no label in "acme/factory"

    @ac-4
    Scenario: A repo that gets a comment on an ordinary PBI and a filed retro PBI gets the retro label once
      Given "acme/shop" has no `retro` label
      And "acme/shop" has an open issue 301 "Green ignores lint rules it was told about" without the label "retro"
      And issue 301 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
        | Green left a failing test skipped           | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 301 in "acme/shop" gets one comment
      And one retro PBI is filed in "acme/shop"
      And the factory created the `retro` label in "acme/shop" once
      And that retro PBI carries the labels "factory" and "retro"
