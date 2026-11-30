@pbi-335
Feature: Spec and plan say when a fence spaced as a closing fence closes the PR body's wrapper
  Open-pr cleans the agent's reply before it writes the PR body (PBI 216). When the reply wraps the body in a
  "markdown", "md" or bare fenced block, a line that holds only a fence could close that wrapper or open a bare
  code block inside it (PBI 297). With no "## " heading after such a line, its spacing decides. A line "spaced as a
  closing fence" has text right before it and a blank line, or nothing, after it. A line "spaced as an opening
  fence" has a blank line, or nothing, before it and text right after it.
  Spec §6 row 7, the Open PR stage, and the Phase 0 plan's open-pr row both say that a line spaced as a closing
  fence always closes the wrapper. The code checks one thing more. It reads the line as opening a bare block and
  finds the fence where that block would end. Only when that fence is spaced as an opening fence, as a note's code
  block would open, does the line close the wrapper. Spaced any other way, the reply gives the finding that says
  it's not clear where the PR body ends.
  With this item, the spec and the plan say what the code does, and the plan's test list names the case.
  The scenarios for the spec and the plan read the repo's own files. The scenarios for the reply run against a
  fake control plane, a fake agent and a fake repo host, as PBI 297's do. So cells and CI run them all.

  Rule: Spec §6 row 7 says a closing-spaced fence with no heading after it closes the wrapper only when its bare block ends at an opening-spaced fence

    @ac-1
    Scenario: The Open PR row says when a fence spaced as a closing fence closes the wrapper
      When the owner reads row 7, the Open PR stage, of the design spec's §6 table
      Then the row says that, with no "## " heading after it, a fence-only line spaced as a closing fence closes the wrapper only when the bare code block it would open ends at a fence spaced as an opening fence
      And the row says that a fence-only line spaced as a closing fence, whose bare code block ends at a fence spaced any other way, gives the finding that it's not clear where the PR body ends

    @ac-1
    Scenario: The Open PR row no longer says a fence spaced as a closing fence always closes the wrapper
      When the owner reads row 7, the Open PR stage, of the design spec's §6 table
      Then the row doesn't say that a fence-only line spaced as a closing fence closes the wrapper whatever its bare code block ends at

  Rule: The Phase 0 plan's open-pr row says the same, and its test list names the case

    @ac-2
    Scenario: The plan's open-pr row says when a fence spaced as a closing fence closes the wrapper
      When the owner reads the open-pr row of the Phase 0 plan's Task 14 stage table
      Then the row says that, with no "## " heading after it, a fence-only line spaced as a closing fence closes the wrapper only when the bare code block it would open ends at a fence spaced as an opening fence
      And the row says that a fence-only line spaced as a closing fence, whose bare code block ends at a fence spaced any other way, gives the finding that it's not clear where the PR body ends

    @ac-2
    Scenario: The plan's open-pr row no longer says a fence spaced as a closing fence always closes the wrapper
      When the owner reads the open-pr row of the Phase 0 plan's Task 14 stage table
      Then the row doesn't say that a fence-only line spaced as a closing fence closes the wrapper whatever its bare code block ends at

    @ac-2
    Scenario: The plan's test list names the case of a closing-spaced fence whose bare block ends at a fence not spaced as an opening fence
      When the owner reads the "PR body chatter" entry of the Phase 0 plan's Task 14 test list
      Then the entry says a fence-only line spaced as a closing fence, with no "## " heading after it, whose bare code block ends at a fence not spaced as an opening fence, gives the finding that it's not clear where the PR body ends

  Rule: A reply whose closing-spaced fence opens a bare block that ends at a fence not spaced as an opening fence gives the finding

    Background:
      Given a run for item 482 that resumes at open-pr
      And CI passes on every commit

    @ac-3 @regression
    Scenario: A closing-spaced fence whose bare block ends at a fence with text right after it gives the finding
      Given the open-pr agent replies with this summary:
        """
        ```markdown
        ## Problem

        Orders over 100 items time out.

        Run:
        ```

        npm test
        ```
        Then merge.
        ```
        """
      When the cell runs
      Then the open-pr stage's first attempt ends failed
      And that attempt's finding says it's not clear where the PR body ends
      And the open-pr agent's second brief tells it to reply with the PR body alone, with nothing before or after it

    @ac-3 @regression
    Scenario: A closing-spaced fence whose bare block ends at a fence spaced as a closing fence gives the finding
      Given the open-pr agent replies with this summary:
        """
        ```markdown
        ## Problem

        Orders over 100 items time out.

        ## What changes

        Run:
        ```

        npm test
        ```

        Done.
        ```
        """
      When the cell runs
      Then the open-pr stage's first attempt ends failed
      And that attempt's finding says it's not clear where the PR body ends
      And the open-pr agent's second brief tells it to reply with the PR body alone, with nothing before or after it

    @ac-3 @regression
    Scenario: The reply from the item's report gives the finding
      Given the open-pr agent replies with this summary:
        """
        ```markdown
        ## Problem

        X.

        See:
        ```

        npm test

        ```

        ok
        ```
        """
      When the cell runs
      Then the open-pr stage's first attempt ends failed
      And that attempt's finding says it's not clear where the PR body ends
      And the open-pr agent's second brief tells it to reply with the PR body alone, with nothing before or after it
