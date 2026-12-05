@pbi-451
Feature: A Retro runs after each PBI closes and records what went well and what can be improved
  Today a PBI that closes leaves behind its stage attempts, transcripts, findings and questions, and nobody looks back
  over them. With this item, when a PBI closes as Done, Not Done or Partially Done, the factory runs a Retro on it: an
  agent call that reads the PBI's records and writes down "What went well" and "What can be improved". Each item under
  "What can be improved" says whether it was a mistake or an inefficiency, which stage it happened in, and which record
  shows it.
  The Retro runs after the close and never holds it up. The PBI reaches its final stage, and its board status follows,
  whether or not the Retro has run. A Retro that fails, or can't run because of a usage limit, is tried again later,
  and it never changes the PBI's final stage.
  A split parent gets no Retro of its own, because each of its children gets one.
  Each Retro call records its model, effort, tokens and cost, as a readiness check does today.
  Every scenario runs the factory against a fake board and a fake Retro agent. The fake agent answers each Retro call
  with the reply a scenario gives it, in order.

  Background:
    Given the effort is set to "high"
    And the Retro agent runs on the model "claude-opus-5-5"
    And an item "Checkout redesign" whose run has these records:
      | stage       | record                       |
      | Specify     | Specify attempt 1 transcript |
      | Green       | Green attempt 1 transcript   |
      | Green       | Green attempt 2 transcript   |
      | Self Review | Self Review round 1 findings |
      | Submit      | Submit attempt 1 CI run      |

  Rule: A PBI that closes gets a Retro, and its close doesn't wait for it

    @ac-1
    Scenario: A PBI that closes as Done gets a Retro
      Given the Retro agent replies with a readable Retro
      When "Checkout redesign" closes as Done
      Then a Retro runs on "Checkout redesign"
      And "Checkout redesign" has one Retro recorded

    @ac-1
    Scenario: A PBI the Product Owner closes as Not Done gets a Retro
      Given "Checkout redesign" is at Human Review
      And the Retro agent replies with a readable Retro
      When the Product Owner closes "Checkout redesign" as Not Done
      Then a Retro runs on "Checkout redesign"
      And "Checkout redesign" has one Retro recorded

    @ac-1
    Scenario: A Done PBI reaches its final stage and board status while its Retro hasn't run yet
      Given the Retro agent hasn't replied yet
      When "Checkout redesign" closes as Done
      Then the final stage of "Checkout redesign" is Done
      And the board shows "Checkout redesign" with its Done status
      And a Retro on "Checkout redesign" is waiting to finish

    @ac-1
    Scenario: A Not Done PBI reaches its final stage and board status while its Retro hasn't run yet
      Given "Checkout redesign" is at Human Review
      And the Retro agent hasn't replied yet
      When the Product Owner closes "Checkout redesign" as Not Done
      Then the final stage of "Checkout redesign" is Not Done
      And the board shows "Checkout redesign" with its Not Done status
      And a Retro on "Checkout redesign" is waiting to finish

    @ac-1
    Scenario: A close that the factory sees twice gets one Retro, not two
      Given the Retro agent replies with a readable Retro
      When "Checkout redesign" closes as Done
      And the factory handles the close of "Checkout redesign" a second time
      Then "Checkout redesign" has one Retro recorded
      And the Retro agent was called once

  Rule: A Retro that fails or meets a usage limit is tried again later and never changes the final stage

    @ac-2
    Scenario: A Retro whose call fails is tried again later and recorded once it succeeds
      Given the Retro agent's first call ends in an API error
      And the Retro agent's second call replies with a readable Retro
      When "Checkout redesign" closes as Done
      And the time comes to try the Retro again
      Then the Retro agent was called twice
      And "Checkout redesign" has one Retro recorded

    @ac-2
    Scenario: A Retro whose reply can't be read is tried again later
      Given the Retro agent's first call replies "I am not sure" with neither section
      And the Retro agent's second call replies with a readable Retro
      When "Checkout redesign" closes as Done
      And the time comes to try the Retro again
      Then the Retro agent was called twice
      And "Checkout redesign" has one Retro recorded

    @ac-2
    Scenario: A Retro stopped by a usage limit is tried again after the limit resets
      Given the Retro agent's first call hits a usage limit that resets at "2026-12-05T14:00:00Z"
      And the Retro agent's second call replies with a readable Retro
      When "Checkout redesign" closes as Done at "2026-12-05T12:00:00Z"
      Then a Retro on "Checkout redesign" is waiting to be tried again at "2026-12-05T14:00:00Z"
      And the Retro is not tried again before "2026-12-05T14:00:00Z"
      When the time is "2026-12-05T14:00:00Z"
      Then the Retro agent was called twice
      And "Checkout redesign" has one Retro recorded

    @ac-2
    Scenario: A failed Retro leaves a Done PBI's final stage and board status as they were
      Given the Retro agent's first call ends in an API error
      When "Checkout redesign" closes as Done
      Then a Retro on "Checkout redesign" is waiting to be tried again
      And the final stage of "Checkout redesign" is Done
      And the board shows "Checkout redesign" with its Done status

    @ac-2
    Scenario: A Retro stopped by a usage limit leaves a Not Done PBI's final stage as it was
      Given "Checkout redesign" is at Human Review
      And the Retro agent's first call hits a usage limit that resets at "2026-12-05T14:00:00Z"
      When the Product Owner closes "Checkout redesign" as Not Done
      Then a Retro on "Checkout redesign" is waiting to be tried again at "2026-12-05T14:00:00Z"
      And the final stage of "Checkout redesign" is Not Done
      And the board shows "Checkout redesign" with its Not Done status

    @ac-2
    Scenario: A Retro that keeps failing never changes the final stage
      Given every call to the Retro agent ends in an API error
      When "Checkout redesign" closes as Done
      And the time comes to try the Retro again
      And the time comes to try the Retro again
      Then the Retro agent was called 3 times
      And "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again
      And the final stage of "Checkout redesign" is Done

  Rule: A split parent gets no Retro of its own, and each of its children gets one

    @ac-3
    Scenario: A split parent whose children all close as Done gets no Retro, and each child gets one
      Given a split parent "Payments overhaul" with the children "Pay by card" and "Pay by transfer"
      And the Retro agent replies with a readable Retro on every call
      When "Pay by card" closes as Done
      And "Pay by transfer" closes as Done
      Then the final stage of "Payments overhaul" is Done
      And "Pay by card" has one Retro recorded
      And "Pay by transfer" has one Retro recorded
      And "Payments overhaul" has no Retro recorded
      And the Retro agent was called twice

    @ac-3
    Scenario: A split parent that closes as Partially Done gets no Retro, and each child gets one
      Given a split parent "Payments overhaul" with the children "Pay by card" and "Pay by transfer"
      And the Retro agent replies with a readable Retro on every call
      When "Pay by card" closes as Done
      And the Product Owner closes "Pay by transfer" as Not Done
      Then the final stage of "Payments overhaul" is Partially Done
      And "Pay by card" has one Retro recorded
      And "Pay by transfer" has one Retro recorded
      And "Payments overhaul" has no Retro recorded
      And the Retro agent was called twice

    @ac-3
    Scenario: A split parent whose children all close as Not Done gets no Retro, and each child gets one
      Given a split parent "Payments overhaul" with the children "Pay by card" and "Pay by transfer"
      And the Retro agent replies with a readable Retro on every call
      When the Product Owner closes "Pay by card" as Not Done
      And the Product Owner closes "Pay by transfer" as Not Done
      Then the final stage of "Payments overhaul" is Not Done
      And "Pay by card" has one Retro recorded
      And "Pay by transfer" has one Retro recorded
      And "Payments overhaul" has no Retro recorded

    @ac-3
    Scenario: A child that is itself a split parent gets no Retro, and its own children each get one
      Given a split parent "Payments overhaul" with the children "Pay by card" and "Wallets"
      And "Wallets" is a split parent with the children "Apple Pay" and "Google Pay"
      And the Retro agent replies with a readable Retro on every call
      When "Pay by card" closes as Done
      And "Apple Pay" closes as Done
      And "Google Pay" closes as Done
      Then "Pay by card" has one Retro recorded
      And "Apple Pay" has one Retro recorded
      And "Google Pay" has one Retro recorded
      And "Wallets" has no Retro recorded
      And "Payments overhaul" has no Retro recorded

  Rule: A Retro records what went well and what can be improved, each improvement with its kind, stage and record

    @ac-4
    Scenario: A Retro records both sections
      Given the Retro agent replies with this Retro:
        | section              | text                                          | kind         | stage       | record                       |
        | What went well       | Specify covered every criterion first time    |              |             |                              |
        | What can be improved | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   |
        | What can be improved | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings |
      When "Checkout redesign" closes as Done
      Then the Retro of "Checkout redesign" lists under "What went well":
        | text                                       |
        | Specify covered every criterion first time |
      And the Retro of "Checkout redesign" lists under "What can be improved":
        | text                                          | kind         | stage       | record                       |
        | Green broke the lint rule it was told about   | mistake      | Green       | Green attempt 1 transcript   |
        | Self Review re-read files it had already read | inefficiency | Self Review | Self Review round 1 findings |

    @ac-4
    Scenario: The Retro agent is given the PBI's records to cite
      Given the Retro agent replies with a readable Retro
      When "Checkout redesign" closes as Done
      Then the Retro call names each of these records of "Checkout redesign":
        | stage       | record                       |
        | Specify     | Specify attempt 1 transcript |
        | Green       | Green attempt 1 transcript   |
        | Green       | Green attempt 2 transcript   |
        | Self Review | Self Review round 1 findings |
        | Submit      | Submit attempt 1 CI run      |
      And the Retro call asks for "What went well" and "What can be improved"
      And the Retro call asks that each item under "What can be improved" say whether it is a mistake or an inefficiency, its stage and its record

    @ac-4
    Scenario: An improvement that doesn't say whether it is a mistake or an inefficiency isn't recorded, and the Retro is tried again
      Given the Retro agent's first call replies with this Retro:
        | section              | text                                        | kind | stage | record                     |
        | What went well       | Specify covered every criterion first time  |      |       |                            |
        | What can be improved | Green broke the lint rule it was told about |      | Green | Green attempt 1 transcript |
      When "Checkout redesign" closes as Done
      Then "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again

    @ac-4
    Scenario: An improvement whose kind is neither a mistake nor an inefficiency isn't recorded, and the Retro is tried again
      Given the Retro agent's first call replies with this Retro:
        | section              | text                                        | kind     | stage | record                     |
        | What went well       | Specify covered every criterion first time  |          |       |                            |
        | What can be improved | Green broke the lint rule it was told about | bad luck | Green | Green attempt 1 transcript |
      When "Checkout redesign" closes as Done
      Then "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again

    @ac-4
    Scenario: An improvement that names no stage isn't recorded, and the Retro is tried again
      Given the Retro agent's first call replies with this Retro:
        | section              | text                                        | kind    | stage | record                     |
        | What went well       | Specify covered every criterion first time  |         |       |                            |
        | What can be improved | Green broke the lint rule it was told about | mistake |       | Green attempt 1 transcript |
      When "Checkout redesign" closes as Done
      Then "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again

    @ac-4
    Scenario: An improvement that names no record isn't recorded, and the Retro is tried again
      Given the Retro agent's first call replies with this Retro:
        | section              | text                                        | kind    | stage | record |
        | What went well       | Specify covered every criterion first time  |         |       |        |
        | What can be improved | Green broke the lint rule it was told about | mistake | Green |        |
      When "Checkout redesign" closes as Done
      Then "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again

    @ac-4
    Scenario: A reply with no "What went well" section isn't recorded, and the Retro is tried again
      Given the Retro agent's first call replies with this Retro:
        | section              | text                                        | kind    | stage | record                     |
        | What can be improved | Green broke the lint rule it was told about | mistake | Green | Green attempt 1 transcript |
      When "Checkout redesign" closes as Done
      Then "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again

    @ac-4
    Scenario: A reply with no "What can be improved" section isn't recorded, and the Retro is tried again
      Given the Retro agent's first call replies with this Retro:
        | section        | text                                       | kind | stage | record |
        | What went well | Specify covered every criterion first time |      |       |        |
      When "Checkout redesign" closes as Done
      Then "Checkout redesign" has no Retro recorded
      And a Retro on "Checkout redesign" is waiting to be tried again

  Rule: Each Retro call records its model, effort, tokens and cost, as a readiness check does

    @ac-5
    Scenario: A Retro call that succeeds records its model, effort, tokens, cost and time
      Given the Retro agent replies with a readable Retro, using 5400 tokens in and 620 out at a cost of $0.0870
      And the time is "2026-12-05T12:00:00Z"
      When "Checkout redesign" closes as Done
      Then one Retro call is recorded for "Checkout redesign"
      And that Retro call records the model "claude-opus-5-5"
      And that Retro call records the effort "high"
      And that Retro call records 5400 tokens in and 620 tokens out
      And that Retro call records a cost of $0.0870
      And that Retro call records that it ran at "2026-12-05T12:00:00Z"

    @ac-5
    Scenario: A Retro call that fails still records what it spent
      Given the Retro agent's first call ends in an API error after using 3100 tokens in and 0 out at a cost of $0.0310
      When "Checkout redesign" closes as Done
      Then one Retro call is recorded for "Checkout redesign"
      And that Retro call records the model "claude-opus-5-5"
      And that Retro call records the effort "high"
      And that Retro call records 3100 tokens in and 0 tokens out
      And that Retro call records a cost of $0.0310

    @ac-5
    Scenario: A Retro call stopped by a usage limit still records what it spent
      Given the Retro agent's first call hits a usage limit after using 900 tokens in and 0 out at a cost of $0.0090
      When "Checkout redesign" closes as Done
      Then one Retro call is recorded for "Checkout redesign"
      And that Retro call records 900 tokens in and 0 tokens out
      And that Retro call records a cost of $0.0090

    @ac-5
    Scenario: Each try of a Retro records its own call
      Given the Retro agent's first call ends in an API error after spending $0.0310
      And the Retro agent's second call replies with a readable Retro at a cost of $0.0870
      When "Checkout redesign" closes as Done
      And the time comes to try the Retro again
      Then two Retro calls are recorded for "Checkout redesign"
      And the Retro calls for "Checkout redesign" cost $0.1180 in all

    @ac-5
    Scenario: A Retro call that fails before spending anything records a cost of nothing
      Given the Retro agent's first call ends in an API error before using any tokens
      When "Checkout redesign" closes as Done
      Then one Retro call is recorded for "Checkout redesign" with a cost of $0.0000
      And that Retro call records the model "claude-opus-5-5"
      And that Retro call records the effort "high"
