@pbi-419
Feature: The PBI 284 Floor heartbeat scenario passes when a heartbeat row is already there, and no earlier scenario's worker keeps ticking
  PBI 284's scenario "The floor includes the Claude token banner and the worker's heartbeat" sets the worker's
  heartbeat with the step "the worker last sent a heartbeat a moment ago", then checks that the API's Floor answer
  gives that same time. The factory keeps one heartbeat row, and a fresh factory database keeps that row, so the
  step has to set the time whether a row is already there or not.
  The suite runs scenarios in parallel cucumber workers (PBI 390), and each cucumber worker runs its scenarios one
  after another. Some scenarios start a factory worker, which writes its heartbeat on every tick. When the end of
  such a scenario gives up waiting for its worker to stop, that worker keeps ticking into the next scenario in the
  same cucumber worker, and it overwrites the heartbeat the next scenario set. The Floor heartbeat scenario then
  fails on a time it never set. With this item, a worker a scenario starts has stopped ticking before the next
  scenario in that cucumber worker starts, however long the worker takes to stop and even when it never stops on
  its own.
  The scenario must stay able to fail: when the API's Floor answer gives a heartbeat time other than the one the
  step set, it still fails.
  To see what one scenario leaves behind for the next, the test runs practice scenarios one after another in a
  single cucumber worker, with the suite's own hooks. A practice scenario that starts a worker starts it the way
  earlier items' scenarios do: in the test's own process, or as a process of its own. The test records every write
  to the heartbeat row, and which worker or step made it.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them. Scenarios
  tagged @regression check behaviour the suite already has, so they pass before this item is built. The scenario
  that runs the whole suite 5 times in 4 workers is tagged @local and @serial, because 5 runs of the whole suite
  would add far too long to every build. The owner runs it once and the PR records the run.

  Rule: The heartbeat step sets the heartbeat to its own time, whether a heartbeat row is already there or not

    @ac-1 @db @regression
    Scenario: A heartbeat row is already there, so the step replaces its time with the step's own
      Given a fresh factory database
      And the factory's heartbeat row says the worker last ticked 10 minutes ago
      When the step "the worker last sent a heartbeat a moment ago" runs
      Then the factory has exactly one heartbeat row
      And the heartbeat row holds the time the step set
      And the time the step set is a few seconds before now

    @ac-1 @db @regression
    Scenario: No heartbeat row is there yet, so the step writes one with its own time
      Given a fresh factory database
      And the factory has no heartbeat row
      When the step "the worker last sent a heartbeat a moment ago" runs
      Then the factory has exactly one heartbeat row
      And the heartbeat row holds the time the step set

    @ac-1 @db @regression
    Scenario: A heartbeat row dated in the future is still replaced by the step's time
      Given a fresh factory database
      And the factory's heartbeat row says the worker last ticked 1 hour from now
      When the step "the worker last sent a heartbeat a moment ago" runs
      Then the factory has exactly one heartbeat row
      And the heartbeat row holds the time the step set

  Rule: A worker a scenario starts has stopped ticking before the next scenario in the same cucumber worker starts

    @ac-2 @db
    Scenario Outline: A worker that takes longer to stop than the end of its scenario used to wait has stopped before the next scenario starts
      Given a practice scenario "Starts a slow worker" that starts a worker <how>, ticking every second
      And that worker takes 15 seconds to stop once it is asked to
      And a practice scenario "Watches the heartbeat" that runs for 20 seconds and does nothing else
      When the two practice scenarios run one after the other in a single cucumber worker
      Then the worker that "Starts a slow worker" started made its last heartbeat write before "Watches the heartbeat" started
      And no write to the heartbeat row happened while "Watches the heartbeat" ran

      Examples:
        | how                         |
        | in the test's own process   |
        | as a process of its own     |

    @ac-2 @db
    Scenario Outline: A worker that never stops when asked has stopped ticking before the next scenario starts
      Given a practice scenario "Starts a stuck worker" that starts a worker <how>, ticking every second
      And that worker never stops on its own when it is asked to
      And a practice scenario "Watches the heartbeat" that runs for 20 seconds and does nothing else
      When the two practice scenarios run one after the other in a single cucumber worker
      Then the worker that "Starts a stuck worker" started made its last heartbeat write before "Watches the heartbeat" started
      And no write to the heartbeat row happened while "Watches the heartbeat" ran

      Examples:
        | how                         |
        | in the test's own process   |
        | as a process of its own     |

    @ac-2 @db
    Scenario: A slow-stopping worker in a scenario that failed has still stopped before the next scenario starts
      Given a practice scenario "Starts a slow worker and fails" that starts a worker ticking every second, then fails on its last step
      And that worker takes 15 seconds to stop once it is asked to
      And a practice scenario "Watches the heartbeat" that runs for 20 seconds and does nothing else
      When the two practice scenarios run one after the other in a single cucumber worker
      Then "Starts a slow worker and fails" is reported as failed
      And the worker that "Starts a slow worker and fails" started made its last heartbeat write before "Watches the heartbeat" started
      And no write to the heartbeat row happened while "Watches the heartbeat" ran

    @ac-2 @db
    Scenario: While the next scenario runs, only its own step and its own worker write the heartbeat
      Given a practice scenario "Starts a slow worker" that starts a worker ticking every second
      And that worker takes 15 seconds to stop once it is asked to
      And a practice scenario "Sets and starts" that sets the heartbeat with "the worker last sent a heartbeat a moment ago", then starts a worker of its own ticking every second for 5 seconds
      When the two practice scenarios run one after the other in a single cucumber worker
      Then every write to the heartbeat row while "Sets and starts" ran came from its heartbeat step or from the worker it started
      And none of those writes came from the worker that "Starts a slow worker" started

    @ac-2 @db
    Scenario: PBI 284's Floor heartbeat scenario passes right after a scenario whose worker was slow to stop
      Given a practice scenario "Starts a slow worker" that starts a worker ticking every second
      And that worker takes 15 seconds to stop once it is asked to
      When "Starts a slow worker" and then PBI 284's "The floor includes the Claude token banner and the worker's heartbeat" run one after the other in a single cucumber worker
      Then PBI 284's "The floor includes the Claude token banner and the worker's heartbeat" passes
      And no write to the heartbeat row came from the worker that "Starts a slow worker" started while PBI 284's scenario ran

  Rule: The Floor heartbeat scenario still fails when the Floor answer gives a heartbeat time other than the one the step set

    @ac-3 @db @regression
    Scenario Outline: The Floor answer gives another heartbeat time, so PBI 284's scenario fails
      Given the API's Floor answer will give the worker's heartbeat as <given>
      When PBI 284's "The floor includes the Claude token banner and the worker's heartbeat" runs
      Then PBI 284's scenario fails on "the floor shows the worker's last heartbeat"
      And the failure gives both the time the step set and the time the Floor answer gave

      Examples:
        | given                                     |
        | 1 minute after the time the step set      |
        | 1 second before the time the step set     |
        | 10 minutes before the time the step set   |

    @ac-3 @db @regression
    Scenario: The Floor answer gives no heartbeat at all, so PBI 284's scenario fails
      Given the API's Floor answer will give no worker heartbeat
      When PBI 284's "The floor includes the Claude token banner and the worker's heartbeat" runs
      Then PBI 284's scenario fails on "the floor shows the worker's last heartbeat"
      And the failure says the Floor answer gave no heartbeat time

  Rule: The whole suite in 4 workers passes PBI 284's feature 5 times in a row

    @ac-4 @db @local @serial
    Scenario: npm run bdd in 4 workers runs 5 times with no failure in PBI 284's feature
      Given the worker count setting is 4
      When the owner runs `npm run bdd` 5 times, one run after another
      Then every scenario in "features/pbi-284-api-bearer-auth-roles.feature" passed in each of the 5 runs
      And each of the 5 runs passed as a whole
