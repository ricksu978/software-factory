@pbi-784
Feature: A Green claim that ends on running CI with zero earlier tries is recorded, so its cell doesn't crash and hold the WIP slot until its lease runs out
  When CI is still running on Green's pushed commit, Green ends its claim. Its stopped report carries Green's
  retry budget to the next claim, as PBI 550 has it: the tries spent before this one, and the findings this
  try was briefed with. A first try that was briefed with findings, such as a run sent back to Green by PR
  review, has spent no earlier tries. Today the cell API turns down a carry of zero tries with 400, so
  the report is never recorded. The cell then crashes, and the item stays InProgress, holding a WIP slot,
  until its lease runs out.
  With this item, the cell API records a carry of zero tries, and the item goes back to Queued at Green.
  A carry whose tries are negative or not a whole number is still turned down. When the cell API does turn
  down a cell's stage report with 400, the cell no longer holds the item: the item leaves InProgress
  within one scheduler tick.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. In
  those, the board, GitHub and the cells are fakes. The rest run the cell engine against a fake control
  plane, a fake agent, a fake repo host and a fake clock. Cells run them all.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

  Rule: A first Green try, briefed with findings, that ends on running CI is recorded with zero tries carried, and the item goes back to Queued at Green

    @ac-1
    Scenario: The cell reports a first Green try that ends on running CI with zero tries and its findings carried
      Given PR review sent the run back to Green with the finding "Totals omit VAT"
      And Green has spent no tries in this run
      And Green's fix is at commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when Green's gate reads CI on it
      When the cell runs
      Then the cell ended its claim while CI on "c0ffee1" was still running
      And the green attempt's stopped report carries 0 tries and the finding "Totals omit VAT"

    @ac-1 @db
    Scenario: The cell API records the report and the item goes back to Queued at Green
      Given PR review sent the run back to Green with the finding "Totals omit VAT"
      And Green has spent no tries in this run
      And Green's fix is at commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1" when Green's gate reads CI on it
      When the cell runs against the real cell API
      Then the cell API accepted the green attempt's stopped report
      And the green attempt's record carries 0 tries and the finding "Totals omit VAT"
      And the item is "Queued" at green
      And the cell didn't crash

    @ac-1 @db
    Scenario: The cell API records a stopped report on running CI that carries zero tries
      Given the control plane is running with a fake board
      And item "A" is InProgress at green in a cell
      When the cell reports its green attempt 1 stopped while CI on "c0ffee1" runs, carrying 0 tries and the finding "Totals omit VAT"
      Then the cell API answers 200
      And the green attempt's record carries 0 tries and the finding "Totals omit VAT"
      And item "A" is "Queued" at green

    @ac-1 @db
    Scenario: The next claim's Green is briefed with the carried findings and counts its tries from zero
      Given the control plane is running with a fake board
      And item "A" is InProgress at green in a cell
      And the cell reported its green attempt 1 stopped while CI on "c0ffee1" runs, carrying 0 tries and the finding "Totals omit VAT"
      When a cell claims item "A"
      Then the claim resumes the run at green
      And the claim's Green carries 0 tries spent and the finding "Totals omit VAT"

    @ac-1
    Scenario: Reading a carry of zero tries gives it back unchanged
      When the factory reads the retry carry "{ tried: 0, findings: [\"Totals omit VAT\"] }"
      Then it reads 0 tries and the finding "Totals omit VAT"

  Rule: A carry whose tries are negative or not a whole number is still turned down

    @ac-2 @regression
    Scenario Outline: Reading a carry of <tried> tries is refused
      When the factory reads the retry carry "{ tried: <tried>, findings: [] }"
      Then it is refused with "retryCarry must be { tried, findings }"

      Examples:
        | tried |
        | -1    |
        | 1.5   |

    @ac-2 @db @regression
    Scenario Outline: The cell API turns down a stopped report on running CI that carries <tried> tries, and records nothing
      Given the control plane is running with a fake board
      And item "A" is InProgress at green in a cell
      When the cell reports its green attempt 1 stopped while CI on "c0ffee1" runs, carrying <tried> tries and no findings
      Then the cell API answers 400 with "retryCarry must be { tried, findings }"
      And the green attempt has no stopped record

      Examples:
        | tried |
        | -1    |
        | 1.5   |

  Rule: A stage report the cell API turns down with 400 frees the item within one scheduler tick, not at lease expiry

    @ac-3 @db
    Scenario: A stopped report on running CI turned down with 400 frees the item at the next tick
      Given the control plane is running with a fake board
      And the factory has 1 WIP slot
      And item "A" is InProgress at green in a cell, leased until "2026-11-06T10:05:00Z"
      And the cell API turns down the cell's stopped green report with 400
      When the cell ends its claim at "2026-11-06T10:00:00Z" while CI on "c0ffee1" is still running
      And the scheduler ticks once at "2026-11-06T10:00:30Z"
      Then item "A" is not "InProgress"
      And the cell didn't crash

    @ac-3 @db
    Scenario: A failed report turned down with 400 frees the item at the next tick
      Given the control plane is running with a fake board
      And the factory has 1 WIP slot
      And item "A" is InProgress at green in a cell, leased until "2026-11-06T10:05:00Z"
      And the cell API turns down the cell's failed green report with 400
      When Green's attempt fails at "2026-11-06T10:00:00Z"
      And the scheduler ticks once at "2026-11-06T10:00:30Z"
      Then item "A" is not "InProgress"
      And the cell didn't crash

    @ac-3 @db
    Scenario: The WIP slot the turned-down cell freed starts the next item before the lease would have run out
      Given the control plane is running with a fake board
      And the factory has 1 WIP slot
      And item "A" is InProgress at green in a cell, leased until "2026-11-06T10:05:00Z", holding the only WIP slot
      And item "B" is Queued and next in line
      And the cell API turns down the cell's stopped green report with 400
      When the cell ends its claim at "2026-11-06T10:00:00Z" while CI on "c0ffee1" is still running
      And the scheduler ticks once at "2026-11-06T10:00:30Z"
      Then item "A" is not "InProgress"
      And item "B" is "InProgress"
