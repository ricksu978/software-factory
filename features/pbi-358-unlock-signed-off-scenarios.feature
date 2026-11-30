@pbi-358 @db
Feature: An operator unlocks an item's signed-off scenarios, sending it back to Specify and sign-off
  Spec §8 lists an item override for scenarios: unlock signed-off scenarios, which sends the item back to
  Specify and then to the Product Owner again. The dashboard doesn't offer it yet, so once the Product Owner
  signs off, the only way to change a locked scenario is a feature change request from a later stage.
  With this item, an operator finds "Unlock scenarios" among the Controls on an item's page, but only when
  the item's open run has a lock. The control needs a reason. Unlocking clears the run's lock and sets the
  run's next stage back to Specify. The item goes to Queued and keeps its branch and its PR. An open question
  on the item closes, with a note saying the scenarios were unlocked. When a cell next claims the item,
  Specify rewrites the scenarios from the branch as it stands, and the item waits for the Product Owner's
  sign-off again. Red and every later stage wait for a new /approve, and only the Product Owner's counts,
  overrides included. The factory logs the unlock as an item override with who set it, when and the reason,
  and Floor and Run detail show it as an override badge, as they do for Start now or Hold.
  In each scenario item 358 is in "acme/widgets", its open run works on the branch "factory/pbi-358-r1",
  and "pia" is the Product Owner. The board, GitHub, the repo and the cells are fakes. Every scenario needs
  Postgres, which each test starts for itself, so cells and CI both run them.

  Background:
    Given the control plane is running with a fake board
    And an operator "octo" is signed in

  Rule: The item page offers Unlock scenarios, with a box for the reason, only for an item whose open run has a lock

    @ac-1
    Scenario Outline: An item <state> whose open run has a lock offers Unlock scenarios
      Given item 358 is <state>
      And item 358's open run has its scenarios locked at commit "abc123"
      When the operator opens item 358's page
      Then the page's Controls offer "Unlock scenarios", with a box for the reason

      Examples:
        | state                                    |
        | InProgress at stage "green"              |
        | InReview with PR 57 open                 |
        | in NeedsInput with an open question      |
        | in FeatureChangeRequest                  |

    @ac-1
    Scenario: An item waiting for sign-off has no lock yet, so its page offers no Unlock scenarios
      Given item 358 waits for sign-off on scenarios at "abc123"
      And item 359 is InReview and its open run has its scenarios locked at commit "def456"
      When the operator opens item 358's page
      And the operator opens item 359's page
      Then item 359's page offers "Unlock scenarios"
      And item 358's page doesn't offer "Unlock scenarios"

    @ac-1
    Scenario: An item still in Specify has no lock, so its page offers no Unlock scenarios
      Given item 358 is InProgress at stage "specify" and its open run has no lock
      When the operator opens item 358's page
      Then item 358's page doesn't offer "Unlock scenarios"

    @ac-1
    Scenario Outline: An item with no open run offers no Unlock scenarios, even though its last run had a lock
      Given item 358 is <state> and its last run had its scenarios locked at commit "abc123"
      When the operator opens item 358's page
      Then item 358's page doesn't offer "Unlock scenarios"

      Examples:
        | state     |
        | Done      |
        | Failed    |
        | Abandoned |

    @ac-1
    Scenario: The operator unlocks the scenarios from the item page with a reason
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then the dashboard accepts the unlock
      And item 358's open run has no lock

    @ac-1
    Scenario: An unlock with no reason is turned down and changes nothing, and with a reason it goes through
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      When the operator presses "Unlock scenarios" on item 358 with the reason "   "
      Then the dashboard answers 400
      And item 358 is still "InReview"
      And item 358's open run is still locked at commit "abc123"
      And item 358 has no "Unlock scenarios" override
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358's open run has no lock
      And item 358 is "Queued"

    @ac-1
    Scenario: A viewer can't unlock an item's scenarios
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      When "vera", a viewer, opens item 358's page
      Then the page offers no "Unlock scenarios" control
      When "vera" asks the dashboard to unlock item 358's scenarios with the reason "the refund rule changed"
      Then the dashboard answers 403
      And item 358's open run is still locked at commit "abc123"
      And item 358 is still "InReview"

  Rule: Unlocking clears the run's lock, sends the run back to Specify, and queues the item with its branch and PR

    @ac-2
    Scenario Outline: Unlocking an item <state> clears the lock and queues it for Specify
      Given item 358 is <state>
      And item 358's open run has its scenarios locked at commit "abc123"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358's open run has no lock
      And item 358's open run's next stage is "specify"
      And item 358 is "Queued"

      Examples:
        | state                                    |
        | InProgress at stage "green"              |
        | InReview with PR 57 open                 |
        | in NeedsInput with an open question      |
        | in FeatureChangeRequest                  |

    @ac-2
    Scenario: The unlocked item keeps its run, its branch and its PR
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      And the branch "factory/pbi-358-r1" stands at commit "fed987"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358's open run is the same run as before the unlock
      And item 358's open run still works on the branch "factory/pbi-358-r1"
      And the branch "factory/pbi-358-r1" still stands at commit "fed987"
      And item 358's open run still has PR 57
      And PR 57 is still open

    @ac-2
    Scenario: The unlock clears the record of who signed the scenarios off
      Given item 358 is InReview with PR 57 open
      And "pia" signed off item 358's scenarios, which locked them at commit "abc123"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358's open run has no lock
      And item 358's open run records no sign-off

  Rule: Unlocking closes the item's open question with a note saying the scenarios were unlocked

    @ac-3
    Scenario: The question the item waited on closes with a note saying the scenarios were unlocked
      Given item 358 is in NeedsInput with the open question "Address failed: CI failed on the PR"
      And item 358's open run has its scenarios locked at commit "abc123"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358 has no open question
      And the question "Address failed: CI failed on the PR" is closed without an answer
      And the question "Address failed: CI failed on the PR" carries a note that the scenarios were unlocked
      And the item's page asks for no answer

    @ac-3
    Scenario: An item with no open question unlocks without closing any question
      Given item 358 is InReview with PR 57 open
      And item 358 once asked "Which currency?", which "octo" answered "EUR"
      And item 358's open run has its scenarios locked at commit "abc123"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358 is "Queued"
      And the question "Which currency?" still has the answer "EUR"
      And the question "Which currency?" carries no note about an unlock

  Rule: Specify rewrites the scenarios from the branch as it stands, and nothing past Specify runs until the Product Owner's new /approve

    @ac-4
    Scenario: The next cell runs Specify on the branch as it stands, not at the old lock
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      And the branch "factory/pbi-358-r1" stands at commit "fed987", after the green stage's work
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      And the scheduler ticks once
      Then a cell runs the "specify" stage for item 358
      And that cell starts from commit "fed987" of the branch "factory/pbi-358-r1"
      And that cell is told no feature file is locked

    @ac-4
    Scenario: After Specify the item waits for the Product Owner's sign-off again
      Given item 358 was unlocked from InReview with the reason "the refund rule changed"
      When the cell runs the "specify" stage for item 358 and commits new scenarios at "aaa111"
      Then item 358 is in "SignOff"
      And item 358 waits for sign-off on scenarios at "aaa111"
      And item 358's issue gets a comment asking the Product Owner to sign off the scenarios
      And item 358's open run has no lock

    @ac-4
    Scenario: Red doesn't run while the rewritten scenarios wait for sign-off
      Given item 358 was unlocked from InReview with the reason "the refund rule changed"
      And the cell has run the "specify" stage for item 358, which waits for sign-off on scenarios at "aaa111"
      When the scheduler ticks 3 times
      Then no cell runs the "red" stage or any later stage for item 358
      And item 358 is still in "SignOff"

    @ac-4
    Scenario: The Product Owner's new /approve locks the rewritten scenarios and lets Red run
      Given item 358 was unlocked from InReview with the reason "the refund rule changed"
      And the cell has run the "specify" stage for item 358, which waits for sign-off on scenarios at "aaa111"
      When "pia" comments "/approve" on item 358
      Then item 358's open run is locked at commit "aaa111"
      And item 358's open run records the sign-off by "pia"
      And item 358's open run's next stage is "red"
      When the scheduler ticks once
      Then a cell runs the "red" stage for item 358

    @ac-4
    Scenario: A /approve from the operator who unlocked, who isn't the Product Owner, signs nothing off
      Given item 358 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      And the cell has run the "specify" stage for item 358, which waits for sign-off on scenarios at "aaa111"
      When "octo" comments "/approve" on item 358
      Then item 358 is still in "SignOff"
      And item 358's open run has no lock
      And "octo" gets a reply saying only the Product Owner can sign off
      When "pia" comments "/approve" on item 358
      Then item 358's open run is locked at commit "aaa111"

    @ac-4
    Scenario: The sign-off given before the unlock doesn't count for the rewritten scenarios
      Given "pia" signed off item 358's scenarios, which locked them at commit "abc123"
      And item 358 was unlocked from InReview with the reason "the refund rule changed"
      When the cell runs the "specify" stage for item 358 and commits new scenarios at "aaa111"
      And the scheduler ticks once
      Then item 358 is still in "SignOff"
      And no cell runs the "red" stage for item 358

  Rule: The unlock is logged as an item override with who set it, when and why, and shows as an override badge

    @ac-5
    Scenario: The unlock is logged as an override event with the person, the time and the reason
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      And the time is "2026-11-30T10:15:00Z"
      When the operator presses "Unlock scenarios" on item 358 with the reason "the refund rule changed"
      Then item 358 has an "Unlock scenarios" override
      And the override records "octo" as the person who set it
      And the override records it was set at "2026-11-30T10:15:00Z"
      And the override records the reason "the refund rule changed"
      And item 358's history shows an override event for "Unlock scenarios" by "octo"

    @ac-5
    Scenario: Floor shows the unlocked item with an override badge
      Given item 358 was unlocked from InReview with the reason "the refund rule changed"
      When the operator opens Floor
      Then item 358's row in "Production Line" shows the "override" badge

    @ac-5
    Scenario: Run detail shows the unlock as an override badge, with who set it and why
      Given item 358 was unlocked from InReview by "octo" with the reason "the refund rule changed"
      When the operator opens item 358's Run detail
      Then Run detail shows the "override" badge
      And Run detail shows the "Unlock scenarios" override set by "octo" with the reason "the refund rule changed"

    @ac-5
    Scenario: An item whose scenarios were never unlocked shows no unlock override
      Given item 358 is InReview with PR 57 open
      And item 358's open run has its scenarios locked at commit "abc123"
      And item 359 was unlocked from InReview with the reason "the refund rule changed"
      When the operator opens Floor
      Then item 359's row in "Production Line" shows the "override" badge
      And item 358's row shows no "override" badge
      And item 358 has no "Unlock scenarios" override
