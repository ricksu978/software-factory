@pbi-567
Feature: The factory names only the outer cucumber run's failed scenarios as failing tests, not those of runs nested inside it
  Some of the factory's own scenarios run cucumber inside a scenario, and some of those inner runs fail on
  purpose. The practice scenario "Counts to three", for one, fails on chosen runs to prove that bdd:repeat names
  the runs that failed. Each inner run prints its own "Failed scenarios:" block into the log, before the outer
  run prints its own at the end. Today the factory's one failing-test reader names every scenario under every
  such block. So when main's run at 95b2b13 failed, the bug item for the red main named "Counts to three" as a
  failing test, though the outer run never failed it.
  With this item, when a log holds cucumber runs nested inside an outer run, the reader names only the
  scenarios the outer run lists as failed, ambiguous, undefined or pending. A log with a single cucumber run,
  and node's test runner failures, are named as today.
  The logs below are what the check or command printed. Each cucumber run, nested or outer, ends its summary
  with its "N scenarios (...)" line, and the outer run's comes last. GitHub's timestamps and the lines between
  the blocks are shown only where a scenario needs them. GitHub, CI and the base commit are fakes.

  Rule: When nested cucumber runs list scenarios before the outer run does, only the outer run's scenarios are named

    @ac-1
    Scenario: The outer run's one failed scenario is named, and the nested runs' failed scenarios are not
      Given a log that reads:
        """
        Failed scenarios:
          1) A refund is refused after 30 days # features/refunds.feature:19

        1 scenario (1 failed)
        Failed scenarios:
          1) Two steps match the total # features/orders.feature:20

        2 scenarios (1 failed, 1 passed)
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12

        40 scenarios (1 failed, 39 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                   |
        | An empty order is refused  |

    @ac-1
    Scenario: A nested run's ambiguous, undefined and pending scenarios are not named either
      Given a log that reads:
        """
        Ambiguous scenarios:
          1) Two steps match the refund # features/refunds.feature:31
        Undefined scenarios:
          1) A refund needs the order's number # features/refunds.feature:8
        Pending scenarios:
          1) A discount is shown on the invoice # features/invoices.feature:15

        3 scenarios (1 ambiguous, 1 undefined, 1 pending)
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12

        40 scenarios (1 failed, 39 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                   |
        | An empty order is refused  |

    @ac-1
    Scenario: Every scenario the outer run lists, under any of its four blocks, is named, and none of the nested run's
      Given a log that reads:
        """
        Failed scenarios:
          1) A refund is refused after 30 days # features/refunds.feature:19

        1 scenario (1 failed)
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12
        Undefined scenarios:
          1) A refund needs the order's number # features/refunds.feature:8

        40 scenarios (1 failed, 1 undefined, 38 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                           |
        | An empty order is refused          |
        | A refund needs the order's number  |

    @ac-1
    Scenario: When the outer run lists no scenario, the nested runs' failed scenarios are not named
      Given a log that reads:
        """
        Failed scenarios:
          1) A refund is refused after 30 days # features/refunds.feature:19

        1 scenario (1 failed)

        40 scenarios (40 passed)
        """
      When the factory's failing-test reader reads the log
      Then it names no failing test

    @ac-1
    Scenario: GitHub's timestamps in front of each line don't make a nested run's scenario look like the outer run's
      Given a log that reads:
        """
        2026-12-01T09:00:01.0000001Z Failed scenarios:
        2026-12-01T09:00:01.0000002Z   1) A refund is refused after 30 days # features/refunds.feature:19
        2026-12-01T09:00:01.0000003Z
        2026-12-01T09:00:01.0000004Z 1 scenario (1 failed)
        2026-12-01T09:04:12.0000001Z Failed scenarios:
        2026-12-01T09:04:12.0000002Z   1) An empty order is refused # features/orders.feature:12
        2026-12-01T09:04:12.0000003Z
        2026-12-01T09:04:12.0000004Z 40 scenarios (1 failed, 39 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                   |
        | An empty order is refused  |

  Rule: A log like main's at 95b2b13 names only the outer run's scenario, never "Counts to three"

    @ac-2
    Scenario: The nested runs' "Counts to three" is not named, and the outer run's other scenario is
      Given a log that reads:
        """
        Failed scenarios:
          1) Counts to three # features/practice/counting.feature:3

        1 scenario (1 failed)
        Failed scenarios:
          1) Counts to three # features/practice/counting.feature:3

        1 scenario (1 failed)
        Failed scenarios:
          1) When the working worker loses its lock connection, the standby takes over within 30 seconds # features/pbi-157-worker-lock.feature:40

        412 scenarios (1 failed, 411 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                                                                                      |
        | When the working worker loses its lock connection, the standby takes over within 30 seconds |

    @ac-2
    Scenario: The cell's CI finding, the base-failure check and a red main's bug item each leave out "Counts to three"
      Given a log that reads:
        """
        Failed scenarios:
          1) Counts to three # features/practice/counting.feature:3

        1 scenario (1 failed)
        Failed scenarios:
          1) Counts to three # features/practice/counting.feature:3

        1 scenario (1 failed)
        Failed scenarios:
          1) When the working worker loses its lock connection, the standby takes over within 30 seconds # features/pbi-157-worker-lock.feature:40

        412 scenarios (1 failed, 411 passed)
        """
      When the factory reads that log for the cell's CI finding, for the base-failure check and for a red main's bug item
      Then all three name the same failing tests
      And the failing tests include the scenario "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      And none of the three names the scenario "Counts to three"

  Rule: A log with a single cucumber run names every scenario it lists as failed, ambiguous, undefined or pending, as today

    @ac-3 @regression
    Scenario: A single run's scenarios under all four blocks are each named, in the order the log lists them
      Given a log that reads:
        """
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12
        Ambiguous scenarios:
          1) Two steps match the total # features/orders.feature:20
        Undefined scenarios:
          1) A refund needs the order's number # features/refunds.feature:8
        Pending scenarios:
          1) A discount is shown on the invoice # features/invoices.feature:15

        12 scenarios (1 failed, 1 ambiguous, 1 undefined, 1 pending, 8 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                           |
        | An empty order is refused          |
        | Two steps match the total          |
        | A refund needs the order's number  |
        | A discount is shown on the invoice |

    @ac-3 @regression
    Scenario: A single run that lists several failed scenarios has each one named
      Given a log that reads:
        """
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12
          2) A refund is refused after 30 days # features/refunds.feature:19

        9 scenarios (2 failed, 7 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                           |
        | An empty order is refused          |
        | A refund is refused after 30 days  |

    @ac-3 @regression
    Scenario: A single run whose step and error lines sit under its failed scenario has only the scenario named
      Given a log that reads:
        """
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12
             ✖ Then the order is refused
                 AssertionError: expected "accepted" to equal "refused"

        3 scenarios (1 failed, 2 passed)
        """
      When the factory's failing-test reader reads the log
      Then it gives back exactly these scenarios, in order:
        | scenario                   |
        | An empty order is refused  |

  Rule: Node's test runner failures are still named when a log also holds a nested cucumber run

    @ac-4 @regression
    Scenario: A failing node test is still named beside a nested cucumber run
      Given a log that reads:
        """
        ✖ failing tests:

        test at src/config.test.ts:4:1
        ✖ parses the config (1.2ms)

        Failed scenarios:
          1) A refund is refused after 30 days # features/refunds.feature:19

        1 scenario (1 failed)
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12

        40 scenarios (1 failed, 39 passed)
        """
      When the factory's failing-test reader reads the log
      Then it names the test "parses the config"

    @ac-4
    Scenario: A node failure and the outer run's scenario are named, and the nested run's scenario is not
      Given a log that reads:
        """
        ✖ failing tests:

        test at src/config.test.ts:4:1
        ✖ parses the config (1.2ms)

        Failed scenarios:
          1) A refund is refused after 30 days # features/refunds.feature:19

        1 scenario (1 failed)
        Failed scenarios:
          1) An empty order is refused # features/orders.feature:12

        40 scenarios (1 failed, 39 passed)
        """
      When the factory's failing-test reader reads the log
      Then it names exactly these failing tests, in order:
        | test                       |
        | parses the config          |
        | An empty order is refused  |

    @ac-4 @regression
    Scenario: A failing node test printed as a TAP "not ok" line is still named beside a nested cucumber run
      Given a log that reads:
        """
        not ok 1 - parses the config
        ok 2 - writes the summary
        Failed scenarios:
          1) A refund is refused after 30 days # features/refunds.feature:19

        1 scenario (1 failed)

        40 scenarios (40 passed)
        """
      When the factory's failing-test reader reads the log
      Then it names the test "parses the config"
      And it doesn't name the test "writes the summary"
