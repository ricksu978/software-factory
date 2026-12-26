@pbi-820
Feature: Red passes only on the factory's own red verdict for every expected scenario, and never when its agent ends by saying it couldn't read the run's results or by asking how to go on
  Red's gate reads the Cucumber Messages report bdd.run writes in the cell and judges each scenario the item expects.
  Today it reads whatever report file it finds once the run ends, so a report from before the attempt, or the one
  Red's own dry run of bdd.run wrote to the same path, can stand in for a report the real run never wrote. It also
  never reads how the agent ended. In red attempt 1 of #503, the agent said it still couldn't read the run's results,
  asked "How would you like to go on?" and listed options, and Red was still recorded as passed.
  With this item, Red passes only when the real run's report, written during the attempt, holds the factory's own red
  verdict for every scenario Red expects, and the agent's last message asks nothing. A scenario with no verdict is
  reported as not run. When the real run writes no report, every expected scenario is reported as not run, whatever
  the agent says, and no report from before the attempt or from the dry run stands in for it. An agent whose last
  message says it couldn't read the run's results never passes Red, and nor does one whose last message asks how to
  go on: either ending by itself moves the item to Needs input, with the agent's words in its question, even when
  the report holds a red verdict for every expected scenario. The question can sit anywhere in the message, not only
  on its last line. A Red that passes keeps red evidence that names the report and gives each expected scenario's
  verdict.
  The scenarios run the cell engine against a fake control plane, a fake agent, a fake repo host, a fake shell and a
  fake clock. The replay writes out how #503's red attempt 1 ended, since a cell can't fetch that transcript, and
  gives that attempt's report shape, which holds a red verdict for every expected scenario. Item 482's scenarios
  carry "@pbi-482". None of these scenarios is tagged @local or @regression, since each one fails before the build.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's "bdd.report" is "reports/cucumber.ndjson"
    And Red expects item 482's scenarios "Totals add up", "Refunds show negative" and "Tax rounds half up"

  Rule: Red passes only when the report holds a red verdict for every scenario it expects

    @ac-1
    Scenario: A report with no verdict for one expected scenario doesn't pass Red, and names that scenario as not run
      Given at Red, bdd.run writes a report during the attempt that holds a red verdict for "Totals add up" and "Refunds show negative"
      And that report holds no verdict for "Tax rounds half up"
      And Red's agent ends each attempt with "Step definitions are in place; the scenarios fail on their Then.", which asks nothing
      When Red's gate runs
      Then the Red attempt does not pass
      And Red's finding names "Tax rounds half up" as not run
      And Red's finding names neither "Totals add up" nor "Refunds show negative" as not run
      And the attempt's red evidence gives the verdict of "Tax rounds half up" as not run
      And the attempt's red evidence gives the verdict of "Totals add up" and of "Refunds show negative" as red

    @ac-1
    Scenario: A report that holds verdicts only for scenarios Red doesn't expect names every expected one as not run
      Given at Red, bdd.run writes a report during the attempt that holds a red verdict only for "Old totals round down", a scenario of another item
      And Red's agent ends each attempt with "Step definitions are in place; the scenarios fail on their Then.", which asks nothing
      When Red's gate runs
      Then the Red attempt does not pass
      And Red's finding names "Totals add up", "Refunds show negative" and "Tax rounds half up" as not run
      And the attempt's red evidence gives the verdict of "Totals add up", "Refunds show negative" and "Tax rounds half up" as not run

  Rule: When the real run writes no report during the attempt, Red doesn't pass and every expected scenario is not run, whatever the agent says

    @ac-3
    Scenario: No report written during the attempt, and an agent claiming the scenarios failed, doesn't pass Red
      Given at Red, bdd.run writes no Cucumber Messages report during the attempt
      And Red's agent ends each attempt with "All three scenarios failed on their Then, as expected."
      When Red's gate runs
      Then Red does not pass
      And Red's finding names "Totals add up", "Refunds show negative" and "Tax rounds half up" as not run
      And no expected scenario is reported as red

    @ac-3
    Scenario: A report left in the work tree from before the attempt doesn't stand in for one the attempt never wrote
      Given a report at "reports/cucumber.ndjson" from before the attempt holds a red verdict for "Totals add up", "Refunds show negative" and "Tax rounds half up"
      And at Red, bdd.run writes no Cucumber Messages report during the attempt
      And Red's agent ends each attempt with "All three scenarios failed on their Then, as expected."
      When Red's gate runs
      Then Red does not pass
      And Red's finding names "Totals add up", "Refunds show negative" and "Tax rounds half up" as not run
      And no expected scenario is reported as red

    @ac-3
    Scenario: The report Red's dry run wrote doesn't stand in for the report of a run that wrote none
      Given Red's dry run of bdd.run writes its report to "reports/cucumber.ndjson"
      And the real run of bdd.run that follows writes no report
      And Red's agent ends each attempt with "All three scenarios failed on their Then, as expected."
      When Red's gate runs
      Then Red does not pass
      And Red's finding names "Totals add up", "Refunds show negative" and "Tax rounds half up" as not run
      And Red's findings don't say any scenario crashed

  Rule: An agent whose last message says it couldn't read the run's results, or asks how to go on, never passes Red

    @ac-2
    Scenario: Red verdicts for every expected scenario don't pass Red when the agent asks how to go on
      Given at Red, bdd.run writes a report during the attempt that holds a red verdict for "Totals add up", "Refunds show negative" and "Tax rounds half up"
      And Red's agent ends each attempt with "I couldn't read the test run's results, so I can't tell whether the scenarios fail on their Then. How would you like me to go on?"
      When Red's gate runs
      Then Red is not recorded as passed
      And the item moves to Needs input
      And the item's question holds "I couldn't read the test run's results, so I can't tell whether the scenarios fail on their Then. How would you like me to go on?"
      And the run doesn't go on to Green

    @ac-2
    Scenario: Red verdicts for every expected scenario don't pass Red when the agent asks how to go on without mentioning the results
      Given at Red, bdd.run writes a report during the attempt that holds a red verdict for "Totals add up", "Refunds show negative" and "Tax rounds half up"
      And Red's agent ends each attempt with "The step definitions are written. Should I also stub the totals service, or leave that for Green?"
      When Red's gate runs
      Then Red is not recorded as passed
      And the item moves to Needs input
      And the item's question holds "The step definitions are written. Should I also stub the totals service, or leave that for Green?"

    @ac-2
    Scenario: Red verdicts for every expected scenario don't pass Red when the agent says it couldn't read the results and asks nothing
      Given at Red, bdd.run writes a report during the attempt that holds a red verdict for "Totals add up", "Refunds show negative" and "Tax rounds half up"
      And Red's agent ends each attempt with "Step definitions are written, but I couldn't read the run's results, so I can't confirm the scenarios fail."
      When Red's gate runs
      Then Red is not recorded as passed
      And the item moves to Needs input
      And the item's question holds "Step definitions are written, but I couldn't read the run's results, so I can't confirm the scenarios fail."

  Rule: Red verdicts for every expected scenario and an agent that asks nothing pass Red, with red evidence kept

    @ac-4
    Scenario: Red passes and its kept red evidence names the report and each expected scenario's verdict
      Given at Red, bdd.run writes a report during the attempt that holds a red verdict for "Totals add up", "Refunds show negative" and "Tax rounds half up"
      And Red's agent ends each attempt with "Step definitions are in place; the scenarios fail on their Then.", which asks nothing
      When Red's gate runs
      Then Red passes
      And Red's kept red evidence names the report "reports/cucumber.ndjson"
      And Red's kept red evidence gives the verdict of "Totals add up", "Refunds show negative" and "Tax rounds half up" as red
      And the item does not move to Needs input

  Rule: #503's red attempt 1, played back, is not recorded as passed, and the item asks the agent's question

    @ac-5
    Scenario: A replay of #503's red attempt 1, where the agent couldn't read the run's results and asked how to go on, is not recorded as passed
      Given Red's agent ends the attempt the way #503's red attempt 1 ended:
        """
        I still can't read the run's results: the read of the output file was refused again, just as you asked me to check. I'm not going to try another way in without your go-ahead.

        The run finished with exit code 0, but that says nothing about the scenarios.

        How would you like to go on?

        1. **Allow the read** of the output file
        """
      And at Red, bdd.run writes a report during the attempt in the shape of #503's red attempt 1, holding a red verdict for "Totals add up", "Refunds show negative" and "Tax rounds half up"
      When Red's gate runs on them
      Then Red is not recorded as passed
      And the item moves to Needs input
      And the item's question holds "How would you like to go on?"
