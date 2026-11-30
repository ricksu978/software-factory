@pbi-353 @db
Feature: The worker runs one item's comment commands in the order their rows were written, even when they commit out of order
  PBI 219 made the worker run each comment command from its outbox row, and PBI 221 made one item's rows run in
  the order they were written. That order is each row's place in the outbox, which a row takes as it is written.
  A row only shows up for the worker once its delivery's transaction commits, though. Webhook intake takes no lock
  on the item, so two deliveries for the same item can be open at once. The one that took the later place can
  commit first. The worker then sees only the later row, finds nothing ahead of it, and runs it. When the earlier
  row commits, the worker runs that one second.
  For a product owner who comments "/changes" and then "/approve", the order matters. Run in order, the scenarios
  go back for changes and the "/approve" that follows finds nothing waiting for sign-off. Run out of order, the
  scenarios are signed off and the "/changes" is lost.
  This item makes the worker run one item's comment commands in the order of their places in the outbox. A row
  whose earlier row for the same item is still in an open delivery waits until that delivery ends. That wait holds
  back only the item the open delivery is for. Another item's comment commands run as usual.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. They run GitHub's
  webhook and the worker against a fake board. "The worker works through the outbox" means the worker handles every
  row that is due, once, and then stops. A delivery "held open" has written its rows but not yet committed, until
  the scenario commits it or rolls it back.

  Background:
    Given a fresh factory database with two boards, "main" and "side"
    And the outbox is empty
    And "Pat" is a product owner with the GitHub login "pat"

  Rule: One item's comment commands run in the order of their places in the outbox, whatever order their deliveries commit in

    @ac-1
    Scenario: A later "/approve" that commits first waits for the earlier "/changes", which runs first
      Given item "#11" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And GitHub delivers a comment "/changes Cover refunds too" by "pat" on issue "#11", and that delivery is held open
      And GitHub then delivers a comment "/approve" by "pat" on issue "#11", whose row takes a later place in the outbox and commits
      When the worker works through the outbox
      Then the comment "/approve" on item "#11" has not been acted on
      And item "#11" is still waiting in "SignOff" with its scenarios not signed off
      When the delivery of "/changes Cover refunds too" commits
      And the worker works through the outbox
      Then the worker acted on "/changes Cover refunds too" before "/approve" for item "#11"
      And the scenarios of item "#11" were sent back for changes, and are not signed off
      And item "#11" on the board has exactly one comment saying the scenarios were sent back for changes, quoting "Cover refunds too"
      And item "#11" on the board has no comment saying the scenarios were signed off
      And the outbox is empty

    @ac-1
    Scenario: Three comment commands that commit in reverse order still run in the order they were written
      Given item "#11" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And GitHub delivers a comment "/changes Cover refunds too" by "pat" on issue "#11", and that delivery is held open
      And GitHub then delivers a comment "/changes Cover partial refunds" by "pat" on issue "#11", and that delivery is held open
      And GitHub then delivers a comment "/approve" by "pat" on issue "#11", whose row takes the latest place in the outbox and commits
      When the delivery of "/changes Cover partial refunds" commits
      And the worker works through the outbox
      Then no comment command on item "#11" has been acted on
      When the delivery of "/changes Cover refunds too" commits
      And the worker works through the outbox
      Then the worker acted on the comments on item "#11" in this order:
        | comment                        |
        | /changes Cover refunds too     |
        | /changes Cover partial refunds |
        | /approve                       |
      And item "#11" on the board has exactly one comment saying the scenarios were sent back for changes, quoting "Cover refunds too"
      And item "#11" on the board has no comment saying the scenarios were signed off
      And the outbox is empty

    @ac-1
    Scenario: A later comment command waits for an earlier delivery only until that delivery rolls back
      Given item "#11" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And GitHub delivers a comment "/changes Cover refunds too" by "pat" on issue "#11", and that delivery is held open
      And GitHub then delivers a comment "/approve" by "pat" on issue "#11", whose row takes a later place in the outbox and commits
      When the worker works through the outbox
      Then the comment "/approve" on item "#11" has not been acted on
      When the delivery of "/changes Cover refunds too" fails and rolls back, leaving nothing in the outbox
      And the worker works through the outbox
      Then the scenarios of item "#11" are signed off by "Pat" and its run resumes at Red
      And item "#11" on the board has exactly one comment saying the scenarios were signed off
      And item "#11" on the board has no comment saying the scenarios were sent back for changes
      And the outbox is empty

  Rule: An open delivery holds back only its own item's comment commands

    @ac-2
    Scenario: Another item's comment command runs while one item waits on its open delivery
      Given item "#11" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And item "#12" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And GitHub delivers a comment "/changes Cover refunds too" by "pat" on issue "#11", and that delivery is held open
      And GitHub then delivers a comment "/approve" by "pat" on issue "#11", whose row takes a later place in the outbox and commits
      And GitHub then delivers a comment "/approve" by "pat" on issue "#12", and that delivery commits
      When the worker works through the outbox
      Then the delivery of "/changes Cover refunds too" on item "#11" is still open
      And the scenarios of item "#12" are signed off by "Pat" and its run resumes at Red
      And item "#12" on the board has exactly one comment saying the scenarios were signed off
      And the comment "/approve" on item "#11" has not been acted on
      When the delivery of "/changes Cover refunds too" commits
      And the worker works through the outbox
      Then the scenarios of item "#11" were sent back for changes, and are not signed off
      And the outbox is empty

    @ac-2 @regression
    Scenario: An item with an open delivery and no comment command waiting does not hold back another item
      Given item "#11" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And item "#12" on board "main" is waiting in "SignOff" for its scenarios to be signed off
      And GitHub delivers a comment "/changes Cover refunds too" by "pat" on issue "#11", and that delivery is held open
      And GitHub then delivers a comment "/approve" by "pat" on issue "#12", and that delivery commits
      When the worker works through the outbox
      Then the delivery of "/changes Cover refunds too" on item "#11" is still open
      And the scenarios of item "#12" are signed off by "Pat" and its run resumes at Red
      And item "#12" on the board has exactly one comment saying the scenarios were signed off
      When the delivery of "/changes Cover refunds too" commits
      And the worker works through the outbox
      Then the scenarios of item "#11" were sent back for changes, and are not signed off
      And the outbox is empty
