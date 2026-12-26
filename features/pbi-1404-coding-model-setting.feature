@pbi-1404
Feature: The coding model is a setting on the Configuration page beside the effort, so changing it needs no code change or restart
  Today the model every coding call names comes from the SOP's `models.coding`, so changing it means editing the SOP
  and restarting the factory. This item makes the coding model a runtime setting on the Configuration page, beside
  the effort. While no coding model is set, the factory uses the SOP's `models.coding`, and the page shows that as the
  one in use. An operator can set a model ID with a reason, or clear it with a reason to fall back to the SOP. A model
  ID starts with "claude-" and holds only lowercase letters, digits and hyphens. Each change is logged as a setting
  event with who made it, the old value, the new value and the reason.
  A cell reads the coding model once, when it starts, and names it on every agent call of every stage until it ends,
  so a change affects only cells that start after it. The control plane's split, rewrite and Retro calls read the
  current coding model each time they run. The readiness judge keeps the SOP's `models.triage`.
  Every scenario runs the factory with an SOP whose coding model is "claude-opus-5-5" and whose triage model is
  "claude-haiku-5-5". Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run
  them.

  Background:
    Given the factory runs locally for "octo" with an SOP whose coding model is "claude-opus-5-5" and whose triage model is "claude-haiku-5-5"
    And "octo" is signed in to the dashboard
    And "octo" is an operator

  Rule: The Configuration page lists the coding model, and shows the SOP's model while none is set

    @ac-1 @db
    Scenario: With no coding model set, the page shows the SOP's coding model as the one in use
      Given a fresh factory database
      When "octo" opens the Configuration page
      Then the runtime settings list "coding model" with the value "claude-opus-5-5"
      And the runtime settings say the coding model comes from the SOP

    @ac-1 @db
    Scenario: The coding model is listed beside the effort
      Given a fresh factory database
      When "octo" opens the Configuration page
      Then the runtime settings list "coding model" next to "effort"

    @ac-1 @db
    Scenario: A viewer sees the coding model but no way to change it
      Given "vera" is a viewer
      And "vera" is signed in to the dashboard
      When "vera" opens the Configuration page
      Then the runtime settings list "coding model" with the value "claude-opus-5-5"
      And the page has no field, form or button to change a setting

  Rule: An operator sets the coding model with a reason, and every change is logged

    @ac-2 @db
    Scenario: An operator sets the coding model with a reason
      When "octo" changes coding model to "claude-opus-5-6" on the Configuration page, giving the reason "The new model writes better tests."
      Then the page says "coding model changed"
      And the runtime settings list "coding model" with the value "claude-opus-5-6"
      And the runtime settings no longer say the coding model comes from the SOP
      And the factory logged one setting event
      And that event says it was made by "octo"
      And that event says coding model went from "claude-opus-5-5" to "claude-opus-5-6"
      And that event gives the reason "The new model writes better tests."
      And the Activity page shows that "octo" changed coding model from "claude-opus-5-5" to "claude-opus-5-6" because "The new model writes better tests."

    @ac-2 @db
    Scenario: An operator changes a set coding model to another one
      Given the coding model is set to "claude-opus-5-6"
      When "octo" changes coding model to "claude-sonnet-5-5" on the Configuration page, giving the reason "Trying a cheaper model."
      Then the runtime settings list "coding model" with the value "claude-sonnet-5-5"
      And the Activity page shows that "octo" changed coding model from "claude-opus-5-6" to "claude-sonnet-5-5" because "Trying a cheaper model."

    @ac-2 @db
    Scenario: The page shows a set coding model after it's reopened
      Given the coding model is set to "claude-opus-5-6"
      When "octo" opens the Configuration page
      Then the runtime settings list "coding model" with the value "claude-opus-5-6"

  Rule: A value that isn't a model ID, or a change with no reason, is turned down and the setting keeps its value

    @ac-3 @db
    Scenario Outline: A coding model of "<value>" is turned down with the rule it broke
      When "octo" changes coding model to "<value>" on the Configuration page, giving the reason "Trying a new model."
      Then the change is turned down with the message "A model ID starts with claude- and holds only lowercase letters, digits and hyphens."
      And the runtime settings list "coding model" with the value "claude-opus-5-5"
      And the Activity page shows no change to coding model

      Examples:
        | value             |
        | gpt-5             |
        | Claude-opus-5-6   |
        | claude-Opus-5-6   |
        | claude_opus_5_6   |
        | claude-opus 5.6   |
        | claude-opus-5.6   |
        | opus              |

    @ac-3 @db
    Scenario: A bad value is turned down while a coding model is set, and the set model stays
      Given the coding model is set to "claude-opus-5-6"
      When "octo" changes coding model to "opus-5-7" on the Configuration page, giving the reason "Newer model."
      Then the change is turned down with the message "A model ID starts with claude- and holds only lowercase letters, digits and hyphens."
      And the runtime settings list "coding model" with the value "claude-opus-5-6"

    @ac-3 @db
    Scenario: A change to the coding model with no reason is turned down and the setting keeps its value
      When "octo" changes coding model to "claude-opus-5-6" on the Configuration page, without giving a reason
      Then the change is turned down with the message "Give a reason for the change."
      And the runtime settings list "coding model" with the value "claude-opus-5-5"
      And the Activity page shows no change to coding model

    @ac-3 @db
    Scenario: Clearing the coding model with no reason is turned down and the set model stays
      Given the coding model is set to "claude-opus-5-6"
      When "octo" clears the coding model on the Configuration page, without giving a reason
      Then the change is turned down with the message "Give a reason for the change."
      And the runtime settings list "coding model" with the value "claude-opus-5-6"

    @ac-3 @db
    Scenario: A viewer who sends a coding model change anyway is refused and nothing changes
      Given "vera" is a viewer
      When "vera" sends a change of coding model to "claude-opus-5-6" with the reason "Let me in." to the Configuration page
      Then the response is 403
      And the runtime settings list "coding model" with the value "claude-opus-5-5"
      And the Activity page shows no change to coding model

  Rule: A cell that starts after a change names the new model on every call, and records it on each attempt

    @ac-4 @db
    Scenario: Every agent call of a new cell names the new coding model
      Given the coding model is set to "claude-opus-5-6"
      And an item is queued
      When a cell starts for that item and runs every stage to the end
      Then every agent call the cell made named the model "claude-opus-5-6"

    @ac-4 @db
    Scenario Outline: The <stage> stage of a new cell names the new coding model and records it
      Given the coding model is set to "claude-opus-5-6"
      And an item is queued with a cell that runs every stage
      When the cell runs the <stage> stage
      Then the <stage> stage's agent call names the model "claude-opus-5-6"
      And the <stage> attempt's record holds the model "claude-opus-5-6"

      Examples:
        | stage       |
        | specify     |
        | red         |
        | green       |
        | dod         |
        | self-review |
        | pr-review   |
        | address     |

    @ac-4 @db
    Scenario: The coding model takes effect without a restart
      Given the factory has started
      When "octo" changes coding model to "claude-opus-5-6" on the Configuration page, giving the reason "No restart needed."
      And a cell starts for a queued item and runs its specify stage, with the factory not restarted
      Then the specify stage's agent call names the model "claude-opus-5-6"

  Rule: A running cell keeps the coding model it started with

    @ac-5 @db
    Scenario: A running cell's next stage names the model it started with, and a new cell takes the new one
      Given item "A" is running in cell "cell-a", which started on model "claude-opus-5-5" and has finished its red stage
      And item "B" is queued
      When "octo" changes coding model to "claude-opus-5-6" on the Configuration page, giving the reason "New model."
      And cell "cell-a" runs its green stage
      And a cell "cell-b" starts for item "B" and runs its specify stage
      Then cell "cell-a"'s green call names the model "claude-opus-5-5"
      And cell "cell-a"'s green attempt's record holds the model "claude-opus-5-5"
      And cell "cell-b"'s specify call names the model "claude-opus-5-6"

    @ac-5 @db
    Scenario: A retried stage attempt in a running cell names the model the cell started with
      Given the coding model is set to "claude-opus-5-6"
      And a cell has started for an item
      And its green attempt 1 failed
      When "octo" changes coding model to "claude-sonnet-5-5" on the Configuration page, giving the reason "Cheaper."
      And the cell runs green attempt 2
      Then green attempt 2's agent call names the model "claude-opus-5-6"

    @ac-5 @db
    Scenario: A running cell keeps its model when the coding model is cleared
      Given the coding model is set to "claude-opus-5-6"
      And item "A" is running in cell "cell-a", which started on model "claude-opus-5-6" and has finished its specify stage
      When "octo" clears the coding model on the Configuration page, giving the reason "Back to the SOP."
      And cell "cell-a" runs every remaining stage to the end
      Then every agent call cell "cell-a" made after the change named the model "claude-opus-5-6"

  Rule: The control plane's split, rewrite and Retro calls use the current coding model, and the readiness judge keeps the triage model

    @ac-6 @db
    Scenario Outline: The <call> call names the coding model current when it runs
      Given the coding model is set to "claude-opus-5-6"
      When the control plane asks for a <call>
      Then the <call> call names the model "claude-opus-5-6"

      Examples:
        | call    |
        | split   |
        | rewrite |
        | Retro   |

    @ac-6 @db
    Scenario: A split call after a second change names the newest coding model
      Given the coding model is set to "claude-opus-5-6"
      And the control plane has asked for a split on model "claude-opus-5-6"
      When "octo" changes coding model to "claude-sonnet-5-5" on the Configuration page, giving the reason "Cheaper splits."
      And the control plane asks for a split
      Then the split call names the model "claude-sonnet-5-5"

    @ac-6 @db @regression
    Scenario: The readiness judge still names the SOP's triage model after the coding model changes
      Given the coding model is set to "claude-opus-5-6"
      And a new item on the board that the readiness judge checks
      When the readiness judge runs on that item
      Then the judge call names the model "claude-haiku-5-5"

  Rule: Clearing the coding model with a reason returns new cells to the SOP's coding model

    @ac-7 @db
    Scenario: An operator clears the coding model, and a cell that starts after uses the SOP's model
      Given the coding model is set to "claude-opus-5-6"
      And an item is queued
      When "octo" clears the coding model on the Configuration page, giving the reason "Back to the SOP's model."
      And a cell starts for that item and runs every stage to the end
      Then every agent call the cell made named the model "claude-opus-5-5"

    @ac-7 @db
    Scenario: Clearing the coding model is shown on the page and logged
      Given the coding model is set to "claude-opus-5-6"
      When "octo" clears the coding model on the Configuration page, giving the reason "Back to the SOP's model."
      Then the runtime settings list "coding model" with the value "claude-opus-5-5"
      And the runtime settings say the coding model comes from the SOP
      And the Activity page shows that "octo" cleared coding model from "claude-opus-5-6" because "Back to the SOP's model."
