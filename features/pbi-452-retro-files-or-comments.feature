@pbi-452
Feature: A Retro files a retro PBI for each mistake or inefficiency, or comments on an open one
  Since PBI 451 a PBI that closes gets a Retro, which records "What went well" and "What can be improved". Each item
  under "What can be improved" is a mistake or an inefficiency, with the stage it happened in and the record that
  shows it. Today those items stay in the factory's records, and nobody acts on them.
  With this item the Retro turns each one into work. Each improvement also says whether it is about the factory's
  process or about the PBI's own code. A process problem goes to the factory's repo, and a code problem goes to the
  PBI's repo. There the Retro files one PBI for the problem, carrying the factory's opt-in label and a `retro` label,
  written to pass that repo's Definition of Ready and linking back to the PBI it came from.
  When an open `retro` PBI in that repo already covers the problem, the Retro comments on it with the new occurrence
  instead, and files nothing. When the problem's earlier `retro` PBI is closed, the Retro files a new one that links
  to the closed one. A repo without a `retro` label gets one the first time the factory files there.
  Since #547 an open issue without the `retro` label that covers the problem gets the comment too
  (features/pbi-547-retro-comments-on-open-ordinary-pbi.feature), so this file's issues without the label are closed ones.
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

  Rule: Each mistake or inefficiency becomes one retro PBI with both labels, ready to build, linking back to its source

    @ac-1
    Scenario: A Retro with one mistake files one retro PBI carrying the opt-in label and the retro label
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And that retro PBI carries the labels "factory" and "retro"
      And that retro PBI links back to issue 120 in "acme/shop"

    @ac-1
    Scenario: Each mistake and each inefficiency gets its own retro PBI
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   | code    |
        | Specify wrote a scenario that passed at Red   | mistake      | Specify     | Specify attempt 1 transcript | process |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      When "Checkout redesign" closes as Done
      Then 3 retro PBIs are filed in all
      And each of them carries the labels "factory" and "retro"
      And each of them links back to issue 120 in "acme/shop"

    @ac-1
    Scenario: A retro PBI says what went wrong, whether it was a mistake or an inefficiency, its stage and its record
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      When "Checkout redesign" closes as Done
      Then the retro PBI filed in "acme/factory" describes "Self Review re-read files it had already read"
      And that retro PBI says it is an inefficiency in the Self Review stage
      And that retro PBI names the record "Self Review round 1 findings"

    @ac-1
    Scenario: A retro PBI is written against the Definition of Ready of the repo it is filed in
      Given "acme/shop" has a ".factory/dor.md" with the criterion "Names the screen it changes"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then the request to write the retro PBI for "acme/shop" lists the criterion "Names the screen it changes" word for word
      And the retro PBI filed in "acme/shop" has acceptance criteria

    @ac-1
    Scenario: A retro PBI for a repo with no Definition of Ready of its own is written against the factory's default
      Given "acme/shop" has no ".factory/dor.md"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then the request to write the retro PBI for "acme/shop" lists every criterion of the factory's default Definition of Ready
      And the retro PBI filed in "acme/shop" has acceptance criteria

    @ac-1
    Scenario: A Retro on a PBI that closed as Not Done files retro PBIs too
      Given "Checkout redesign" is at Human Review
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When the Product Owner closes "Checkout redesign" as Not Done
      Then one retro PBI is filed in "acme/shop"
      And that retro PBI links back to issue 120 in "acme/shop"

    @ac-1
    Scenario: A Retro that the factory handles a second time files no second retro PBI for the same problem
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the factory handles the Retro of "Checkout redesign" a second time
      Then one retro PBI is filed in "acme/shop"
      And no comment is added to that retro PBI

    @ac-1
    Scenario: A Retro whose filing the repo refuses is tried again, and files each retro PBI once
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   | code    |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      And "acme/factory" refuses the first retro PBI the factory tries to file there
      When "Checkout redesign" closes as Done
      And the time comes to try the Retro's filing again
      Then one retro PBI is filed in "acme/shop"
      And one retro PBI is filed in "acme/factory"
      And the final stage of "Checkout redesign" is Done

  Rule: A process problem is filed in the factory's repo, and a problem in the PBI's own code in the PBI's repo

    @ac-2
    Scenario: A process problem is filed in the factory's repo
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And no retro PBI is filed in "acme/shop"
      And the retro PBI in "acme/factory" links back to issue 120 in "acme/shop"

    @ac-2
    Scenario: A problem in the PBI's own code is filed in the PBI's repo
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And no retro PBI is filed in "acme/factory"

    @ac-2
    Scenario: A Retro with both kinds of problem files each in its own repo
      Given the Retro agent replies with a Retro whose improvements are:
        | text                                          | kind         | stage       | record                       | about   |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   | code    |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings | process |
      When "Checkout redesign" closes as Done
      Then the retro PBI for "Green broke the lint rule it was told about" is filed in "acme/shop"
      And the retro PBI for "Self Review re-read files it had already read" is filed in "acme/factory"

    @ac-2
    Scenario: A code problem in a PBI of the factory's own repo is filed in the factory's repo
      Given a PBI "Floor heartbeat", issue 284 in "acme/factory", whose run has the record "Green attempt 1 transcript"
      And the Retro agent replies with a Retro whose improvements are:
        | text                              | kind    | stage | record                     | about |
        | Green left a worker ticking       | mistake | Green | Green attempt 1 transcript | code  |
      When "Floor heartbeat" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI links back to issue 284 in "acme/factory"

    @ac-2
    Scenario: An improvement that says neither process nor code is filed nowhere, and the Retro is tried again
      Given the Retro agent's first call replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript |       |
      When "Checkout redesign" closes as Done
      Then a Retro on "Checkout redesign" is waiting to be tried again
      And no retro PBI is filed in "acme/shop"
      And no retro PBI is filed in "acme/factory"

  Rule: A problem an open retro PBI in that repo already covers gets a comment on it, and nothing is filed

    @ac-3
    Scenario: An open retro PBI that covers the problem gets a comment with the new occurrence and a link back
      Given "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 300 in "acme/shop" gets one comment
      And that comment describes "Green broke the lint rule it was told about" in the Green stage
      And that comment links back to issue 120 in "acme/shop"
      And no retro PBI is filed in "acme/shop"

    @ac-3
    Scenario: A process problem covered by an open retro PBI in the factory's repo gets a comment there
      Given "acme/factory" has an open issue 77 "Specify writes scenarios that pass at Red" with the label "retro"
      And issue 77 covers the problem "Specify wrote a scenario that passed at Red"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then issue 77 in "acme/factory" gets one comment
      And that comment links back to issue 120 in "acme/shop"
      And no retro PBI is filed in "acme/factory"

    @ac-3
    Scenario: One problem is covered and another isn't, so the Retro comments on one and files the other
      Given "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
        | Green left a failing test skipped           | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 300 in "acme/shop" gets one comment
      And one retro PBI is filed in "acme/shop"
      And the retro PBI filed in "acme/shop" describes "Green left a failing test skipped"

    @ac-3
    Scenario: An open retro PBI in the other repo doesn't cover the problem, so a new one is filed in the right repo
      Given "acme/factory" has an open issue 78 "Green ignores lint rules it was told about" with the label "retro"
      And issue 78 in "acme/factory" covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And issue 78 in "acme/factory" gets no comment

    @ac-3
    Scenario: A closed issue that covers the problem but has no retro label doesn't count, so a retro PBI is filed
      Given "acme/shop" has a closed issue 280 "Green ignores lint rules it was told about" without the label "retro"
      And issue 280 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And issue 280 in "acme/shop" gets no comment

    @ac-3
    Scenario: An open retro PBI about a different problem gets no comment, and a retro PBI is filed
      Given "acme/shop" has an open issue 302 "Self Review misses unused imports" with the label "retro"
      And issue 302 doesn't cover the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/shop"
      And issue 302 in "acme/shop" gets no comment

    @ac-3
    Scenario: A Retro that the factory handles a second time adds no second comment
      Given "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      And the factory handles the Retro of "Checkout redesign" a second time
      Then issue 300 in "acme/shop" gets one comment

  Rule: A problem whose earlier retro PBI is closed gets a new retro PBI that links to the closed one

    @ac-4
    Scenario: A problem whose earlier retro PBI is closed gets a new one linking to it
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

    @ac-4
    Scenario: A process problem whose earlier retro PBI in the factory's repo is closed gets a new one there linking to it
      Given "acme/factory" has a closed issue 60 "Specify writes scenarios that pass at Red" with the label "retro"
      And issue 60 covers the problem "Specify wrote a scenario that passed at Red"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then one retro PBI is filed in "acme/factory"
      And that retro PBI links to issue 60 in "acme/factory"

    @ac-4
    Scenario: A problem with a closed retro PBI and an open one gets a comment on the open one, and nothing is filed
      Given "acme/shop" has a closed issue 250 "Green ignores lint rules it was told about" with the label "retro"
      And issue 250 covers the problem "Green broke the lint rule it was told about"
      And "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 300 in "acme/shop" gets one comment
      And no retro PBI is filed in "acme/shop"

  Rule: A repo gets the retro label the first time the factory files there, if it lacks one

    @ac-5
    Scenario: A repo without a retro label gets one before its first retro PBI, and the PBI carries it
      Given "acme/shop" has no `retro` label
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then "acme/shop" has a `retro` label
      And one retro PBI is filed in "acme/shop"
      And that retro PBI carries the labels "factory" and "retro"

    @ac-5
    Scenario: The factory's repo without a retro label gets one the first time a process problem is filed there
      Given "acme/factory" has no `retro` label
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage   | record                       | about   |
        | Specify wrote a scenario that passed at Red | mistake | Specify | Specify attempt 1 transcript | process |
      When "Checkout redesign" closes as Done
      Then "acme/factory" has a `retro` label
      And the retro PBI filed in "acme/factory" carries the label "retro"

    @ac-5
    Scenario: The retro label is created once, even when the first Retro files several retro PBIs in that repo
      Given "acme/shop" has no `retro` label
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
        | Green left a failing test skipped           | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then the factory created the `retro` label in "acme/shop" once
      And 2 retro PBIs are filed in "acme/shop"
      And each of them carries the label "retro"

    @ac-5
    Scenario: A repo that already has a retro label keeps it as it is
      Given "acme/shop" has a `retro` label with the colour "c5def5" and the description "Found by a Retro"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then the factory created no label in "acme/shop"
      And the `retro` label in "acme/shop" still has the colour "c5def5" and the description "Found by a Retro"
      And the retro PBI filed in "acme/shop" carries the label "retro"

    @ac-5
    Scenario: A repo that only gets a comment gets no new label
      Given "acme/factory" has no `retro` label
      And "acme/shop" has an open issue 300 "Green ignores lint rules it was told about" with the label "retro"
      And issue 300 covers the problem "Green broke the lint rule it was told about"
      And the Retro agent replies with a Retro whose improvements are:
        | text                                        | kind    | stage | record                     | about |
        | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript | code  |
      When "Checkout redesign" closes as Done
      Then issue 300 in "acme/shop" gets one comment
      And the factory created no label in "acme/factory"
