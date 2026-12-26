@pbi-1322
Feature: Open PR sends an item back to Green when only a change to the branch can meet its Live evidence line
  This repo's Definition of Done asks each PR body for a "Live evidence" section, which names something the running
  factory shows once the change is merged, such as a log line. When a body fails that line, Open PR writes the body
  again on the same commit (#1075). That can't help when the branch prints no line worth naming: every new body
  fails too, and the item ends up asking the owner a question that only new code can answer.
  With this item, such a failure sends the item back to Green, once in a run. Open PR knows that only a change to the
  branch can meet the line in two cases: the body names a log line no code file on the branch prints, or the judge
  fails the line and says only a change to the branch can meet it. Green's brief says what was looked for and how to
  fix it. Any other failure of a line about the PR body stays at Open PR, as today.
  A "start line" is a line the worker prints as it starts. "Sent back to Green for its live evidence" means sent back
  for either of the two cases above. Every scenario but the last runs the cell engine against a fake control plane, a
  fake agent, a fake repo, a fake repo host and a fake CI, so it needs no model and no network. Unless a scenario says
  otherwise, the judge passes every Definition of Done line and CI passes on every commit.

  Background:
    Given a run for item 1322 that has passed Green and Self-review
    And the repo's Definition of Done has a line requiring the PR body's "Live evidence" section
    And every Definition of Done line about the branch passes on every commit
    And Open PR has 1 retry

  Rule: A body that names a log line no code file on the branch prints sends the item back to Green

    @ac-1
    Scenario: The item goes back to Green straight after the attempt
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches"
      When the cell runs
      Then the first attempt after Open PR attempt 1 is a Green attempt
      And the owner is asked no question before that Green attempt

    @ac-1
    Scenario Outline: A line held only by <a file that doesn't run> counts as one no code file prints
      Given the only file on the branch that holds the line "orders: saved in batches" is <a file that doesn't run>
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches"
      When the cell runs
      Then the first attempt after Open PR attempt 1 is a Green attempt
      And the owner is asked no question before that Green attempt

      Examples:
        | a file that doesn't run |
        | a unit test             |
        | a Markdown page         |

    @ac-1
    Scenario: The item goes back to Green, not to the owner, when Open PR's retry is already spent
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body with no Live evidence section on attempt 1
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches" on attempt 2
      When the cell runs
      Then the first attempt after Open PR attempt 2 is a Green attempt
      And the owner is asked no question before that Green attempt

  Rule: When the judge fails the line, the item goes back to Green only if the judge says only a change to the branch can meet it

    Background:
      Given a file on the branch prints the line "orders: worker is ready"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: worker is ready"

    @ac-2
    Scenario: The item goes back to Green straight after the attempt
      Given the judge fails the Live evidence line with the reason "the line was printed before this change" and says only a change to the branch can meet it
      When the cell runs
      Then the first attempt after Open PR attempt 1 is a Green attempt
      And the owner is asked no question before that Green attempt

    @ac-3 @regression
    Scenario: The body is written again when the judge says a new body on the same commit could pass
      Given the judge fails the Live evidence line with the reason "another line proves the change" and says a new body on the same commit could pass
      When the cell runs
      Then the first attempt after Open PR attempt 1 is Open PR attempt 2
      And Open PR attempt 2 writes the body again on the commit attempt 1 checked
      And no Green attempt runs

    @ac-3 @regression
    Scenario: The body is written again when the judge doesn't say what could meet the line
      Given the judge fails the Live evidence line with the reason "the line proves nothing" and doesn't say what could meet it
      When the cell runs
      Then the first attempt after Open PR attempt 1 is Open PR attempt 2
      And Open PR attempt 2 writes the body again on the commit attempt 1 checked
      And no Green attempt runs

  Rule: Green's brief says what failed, where, and how to fix it

    @ac-4
    Scenario: The brief after a log line no code file prints
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence section is:
        """
        Batches are rare, so look for this line in the worker's log:

        `orders: saved in batches`
        """
      When the cell runs
      Then Green's brief names the Definition of Done's Live evidence line
      And Green's brief says the factory looked for the log line "orders: saved in batches"
      And Green's brief names the commit Open PR attempt 1 checked
      And Green's brief holds that Live evidence section in full
      And Green's brief says that code printing a line as the worker starts fixes it

    @ac-4
    Scenario: The brief after the judge says only a change to the branch can meet the line
      Given a file on the branch prints the line "orders: worker is ready"
      And Open PR's agent writes a body whose Live evidence section is:
        """
        The worker is up once its log holds this line:

        `orders: worker is ready`
        """
      And the judge fails the Live evidence line with the reason "the line was printed before this change" and says only a change to the branch can meet it
      When the cell runs
      Then Green's brief names the Definition of Done's Live evidence line
      And Green's brief holds the judge's answer "the line was printed before this change"
      And Green's brief names the commit Open PR attempt 1 checked
      And Green's brief holds that Live evidence section in full
      And Green's brief says that code printing a line as the worker starts fixes it

    @ac-4
    Scenario: The brief holds the same when a new cell takes the item before Green runs
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence section is:
        """
        Batches are rare, so look for this line in the worker's log:

        `orders: saved in batches`
        """
      And the cell stops for a restart as Open PR attempt 1 ends
      When a new cell takes the item and runs
      Then Green's brief names the Definition of Done's Live evidence line
      And Green's brief says the factory looked for the log line "orders: saved in batches"
      And Green's brief names the commit Open PR attempt 1 checked
      And Green's brief holds that Live evidence section in full
      And Green's brief says that code printing a line as the worker starts fixes it

  Rule: A start line that prints the named line lets the PR open

    @ac-5
    Scenario: The PR opens at Green's new commit
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches"
      And Green's agent commits a start line that prints "orders: saved in batches" when it is sent back
      When the cell runs
      Then the Live evidence line failed at the commit Open PR attempt 1 checked
      And the Live evidence line passed at Green's new commit
      And the PR opens at Green's new commit
      And the PR's Live evidence names the log line "orders: saved in batches"

  Rule: When the branch already prints a line that will do, Green can name it and commit nothing

    @ac-6
    Scenario: Open PR's next brief names the line Green gave
      Given a file on the branch prints the line "orders: batch size is 50"
      And no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches"
      And Green's agent makes no commit when it is sent back and names the line "orders: batch size is 50"
      When the cell runs
      Then Open PR's first brief after Green names the line "orders: batch size is 50" as one the branch already prints

    @ac-6
    Scenario: Open PR's next brief names the line when a new cell takes the item after Green
      Given a file on the branch prints the line "orders: batch size is 50"
      And no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches"
      And Green's agent makes no commit when it is sent back and names the line "orders: batch size is 50"
      And the cell stops for a restart before Open PR runs again
      When a new cell takes the item and runs
      Then Open PR's first brief after Green names the line "orders: batch size is 50" as one the branch already prints

  Rule: An item is sent back to Green for its live evidence at most once in a run

    @ac-7
    Scenario: The same failure after Green stays at Open PR
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches" every time
      And Green's agent commits a change that prints no new line when it is sent back
      When the cell runs
      Then the item is sent back to Green for its live evidence exactly once
      And the first attempt after Open PR's first failure since Green is at Open PR
      And that attempt writes the body again on the same commit as the failed one

    @ac-7
    Scenario: The judge saying so again after Green stays at Open PR
      Given a file on the branch prints the line "orders: worker is ready"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: worker is ready" every time
      And the judge fails the Live evidence line every time and says only a change to the branch can meet it
      And Green's agent commits a change that prints no new line when it is sent back
      When the cell runs
      Then the item is sent back to Green for its live evidence exactly once
      And the first attempt after Open PR's first failure since Green is at Open PR
      And that attempt writes the body again on the same commit as the failed one

    @ac-7
    Scenario: A new cell in the same run still counts the earlier send-back
      Given no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches" every time
      And Green's agent commits a change that prints no new line when it is sent back
      And the cell stops for a restart before Open PR runs again
      When a new cell takes the item and runs
      Then the item is sent back to Green for its live evidence exactly once
      And the first attempt after Open PR's first failure since Green is at Open PR
      And that attempt writes the body again on the same commit as the failed one

    @ac-1 @ac-7
    Scenario: An earlier send-back for another reason doesn't count
      Given the run was sent back to Green once before, on a failed line about the branch, and has passed Green and Self-review again
      And no file on the branch prints the line "orders: saved in batches"
      And Open PR's agent writes a body whose Live evidence names the log line "orders: saved in batches"
      When the cell runs
      Then the item is sent back to Green for its live evidence exactly once

  Rule: A body that fails for another reason is written again at Open PR, as today

    @ac-8 @regression
    Scenario: A body with no Live evidence section
      Given Open PR's agent writes a body with no Live evidence section
      When the cell runs
      Then the first attempt after Open PR attempt 1 is Open PR attempt 2
      And Open PR attempt 2 writes the body again on the commit attempt 1 checked
      And no Green attempt runs

    @ac-8 @regression
    Scenario: A route that holds a placeholder
      Given Open PR's agent writes a body whose Live evidence section is:
        """
        `GET /v1/items/<id>` answers with a body that holds `startNowFrom`.
        """
      When the cell runs
      Then the first attempt after Open PR attempt 1 is Open PR attempt 2
      And Open PR attempt 2 writes the body again on the commit attempt 1 checked
      And no Green attempt runs

    @ac-8 @regression
    Scenario: Code in the section's prose that reads as the log line
      Given a file on the branch calls `main()`, so the text "main()" is in the branch's files
      And a file on the branch prints the line "orders: worker is ready"
      And Open PR's agent writes a body whose Live evidence section is:
        """
        The worker prints a line once as `main()` starts. Check that its log holds `orders: worker is ready`.
        """
      When the cell runs
      Then the first attempt after Open PR attempt 1 is Open PR attempt 2
      And Open PR attempt 2 writes the body again on the commit attempt 1 checked
      And no Green attempt runs

  Rule: The worker says at startup that such an item goes back to Green once

    @ac-9
    Scenario: One of the worker's start lines says so
      When the worker starts
      Then exactly one line it prints as it starts says that Live evidence only a change to the branch can meet sends the item back to Green once
