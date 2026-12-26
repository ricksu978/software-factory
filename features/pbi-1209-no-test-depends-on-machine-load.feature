@pbi-1209
Feature: No test's result depends on how busy the machine is: the rule, the agents' briefs and a guard that stops new timing tests
  A test whose result depends on how busy the machine is fails on a slow CI runner with nothing wrong, and turns
  main red. #783's guard stops a feature file step or a step definition from bounding elapsed time. It doesn't
  read unit tests, and it lets through two other kinds of timing test: a wait that gives up after a few seconds,
  and a step definition that sleeps for a fixed time and then asserts that something happened.
  With this item the rule is: no test's result depends on how busy the machine is. The guard enforces it over every
  feature file, every step definition and every unit test, and it fails on each of these breaks of the rule:
  - a feature file step that bounds how long something takes, such as "within 5 seconds", as today
  - a step definition or unit test that compares a `Date.now()` or `performance.now()` difference with an upper limit
  - a step definition or unit test that waits for something and gives up after less than 60 real seconds
  - a step definition that sleeps for a fixed real time and then asserts that something has happened
  Each finding names the file and the line. These pass the guard: a wait that gives up after 60 seconds or more, a
  wait on a fake clock, and a check that something took at least a given time. Files that already break the rule are
  on the guard's allowlist with the number of breaks each holds, so none of them can gain another.
  The briefs of Specify, Red and Green hold the rule and what to use in place of a time check. The briefs of
  self-review and PR review make a test whose result depends on how busy the machine is a finding.
  A unit test is a `*.test.ts` file under `src/` or `web/src/`. A step definition is a file under `features/steps/`.
  "The guard test" runs the guard over a repo. The guard scenarios build a scratch repo and run the guard over it.
  The brief scenarios run the cell engine against a fake control plane, a fake agent and a fake repo host, and read
  the brief the fake agent was given.

  Rule: A step that bounds how long something takes, or a unit test that compares a clock difference with an upper limit, fails the guard

    @ac-1
    Scenario Outline: A unit test that compares a clock difference with an upper limit fails the guard
      Given a scratch repo whose unit test "src/worker/pbi-900.test.ts" has, on line 40, the code "<code>"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-900.test.ts" at line 40

      Examples:
        | code                                                  |
        | assert.ok(Date.now() - started < 2_000);              |
        | assert.ok(performance.now() - from <= 1500, 'slow');  |
        | if (Date.now() - t0 > LIMIT_MS) throw new Error();    |

    @ac-1
    Scenario: A unit test that keeps a clock difference and compares it with an upper limit later fails the guard
      Given a scratch repo whose unit test "src/worker/pbi-900.test.ts" has:
        | line | code                                   |
        | 30   | const ms = performance.now() - from;   |
        | 31   | assert.ok(ms < 1500, 'took too long'); |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-900.test.ts" at line 31

    @ac-1
    Scenario: A unit test of the web app that compares a clock difference with an upper limit fails the guard
      Given a scratch repo whose unit test "web/src/pbi-900.test.ts" has, on line 12, the code "assert.ok(Date.now() - started < 300);"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "web/src/pbi-900.test.ts" at line 12

    @ac-1
    Scenario: A step that ends "within 5 seconds" and a unit test with an upper limit are both named
      Given a scratch repo whose feature file "features/pbi-900-quick.feature" has, on line 12, the step "Then the worker is up within 5 seconds"
      And the scratch repo's unit test "src/worker/pbi-900.test.ts" has, on line 40, the code "assert.ok(Date.now() - started < 5_000);"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/pbi-900-quick.feature" at line 12
      And it names "src/worker/pbi-900.test.ts" at line 40

  Rule: A step definition or unit test that gives up waiting after less than 60 real seconds fails the guard, and the finding says what to use in its place

    @ac-2
    Scenario Outline: A step definition that gives up waiting after less than 60 seconds fails the guard
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have, on line 40, the code "<code>"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 40
      And it says to give up after 60 seconds or more, or to wait on a fake clock, in place of the short wait

      Examples:
        | code                                                                |
        | const deadline = Date.now() + 10_000;                               |
        | setTimeout(() => reject(new Error('timed out')), 5_000);            |
        | await once(child, 'exit', { signal: AbortSignal.timeout(30_000) }); |
        | const deadline = Date.now() + 59_999;                               |

    @ac-2
    Scenario Outline: A unit test that gives up waiting after less than 60 seconds fails the guard
      Given a scratch repo whose unit test "src/worker/pbi-900.test.ts" has, on line 40, the code "<code>"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-900.test.ts" at line 40
      And it says to give up after 60 seconds or more, or to wait on a fake clock, in place of the short wait

      Examples:
        | code                                                     |
        | const deadline = Date.now() + 2_000;                     |
        | setTimeout(() => reject(new Error('timed out')), 500);   |
        | await once(child, 'exit', { signal: AbortSignal.timeout(5 * 1000) }); |

    @ac-2
    Scenario: Every short wait is named, not only the first
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have, on line 40, the code "const deadline = Date.now() + 10_000;"
      And the scratch repo's unit test "src/worker/pbi-900.test.ts" has, on line 22, the code "setTimeout(() => reject(new Error('timed out')), 5_000);"
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 40
      And it names "src/worker/pbi-900.test.ts" at line 22

  Rule: A step definition that sleeps for a fixed time and then asserts that something has happened fails the guard

    @ac-3
    Scenario Outline: A fixed sleep followed by an assertion fails the guard
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have:
        | line | code     |
        | 20   | <sleep>  |
        | 21   | <assert> |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 20

      Examples:
        | sleep                                         | assert                                |
        | await sleep(500);                             | assert.equal(world.calls, 1);         |
        | await new Promise((r) => setTimeout(r, 200)); | assert.ok(world.done, 'not done yet'); |
        | await setTimeout(1_000);                      | expect(world.rows).toHaveLength(3);   |

    @ac-3
    Scenario: A fixed sleep and an assertion a few lines below it in the same step fail the guard
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have:
        | line | code                                              |
        | 20   | Then('the worker has stopped', async function () { |
        | 21   | await sleep(2_000);                               |
        | 22   | const rows = await readRows(world);               |
        | 23   | assert.equal(rows.length, 0);                     |
        | 24   | });                                               |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 21

  Rule: A wait that gives up after 60 seconds or more, a wait on a fake clock, and a check that something took at least a given time pass the guard

    @ac-4
    Scenario: A check in a step definition that something took at least a given time passes the guard
      Given a scratch repo whose step definitions "features/steps/pbi-900.steps.ts" have:
        | line | code                                                |
        | 30   | const t0 = Date.now();                              |
        | 31   | await retry();                                      |
        | 32   | assert.ok(Date.now() - t0 >= 500, 'retried too soon'); |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test passes

    @ac-4
    Scenario Outline: A wait that gives up after 60 seconds or more isn't named, while a shorter wait beside it is
      Given a scratch repo whose <file kind> "<file>" has:
        | line | code                                   |
        | 30   | <long wait>                            |
        | 40   | const deadline = Date.now() + 10_000;  |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then it names "<file>" at line 40
      And it doesn't name "<file>" at line 30

      Examples:
        | file kind             | file                            | long wait                                                           |
        | step definition file  | features/steps/pbi-900.steps.ts | const until = Date.now() + 60_000;                                  |
        | step definition file  | features/steps/pbi-900.steps.ts | setTimeout(() => reject(new Error('timed out')), 120_000);          |
        | unit test             | src/worker/pbi-900.test.ts      | await once(child, 'exit', { signal: AbortSignal.timeout(60_000) }); |
        | unit test             | src/worker/pbi-900.test.ts      | const until = Date.now() + 5 * 60_000;                              |

    @ac-4
    Scenario Outline: A wait on a fake clock followed by an assertion isn't named, while a real short wait beside it is
      Given a scratch repo whose <file kind> "<file>" has:
        | line | code                                   |
        | 30   | <fake wait>                            |
        | 31   | assert.equal(world.calls, 1);          |
        | 40   | const deadline = Date.now() + 10_000;  |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then it names "<file>" at line 40
      And it doesn't name "<file>" at line 30
      And it doesn't name "<file>" at line 31

      Examples:
        | file kind             | file                            | fake wait                       |
        | step definition file  | features/steps/pbi-900.steps.ts | await clock.tickAsync(5_000);   |
        | unit test             | src/worker/pbi-900.test.ts      | t.mock.timers.tick(5_000);      |

    @ac-4
    Scenario: A check in a unit test that something took at least a given time isn't named, while an upper limit beside it is
      Given a scratch repo whose unit test "src/worker/pbi-900.test.ts" has:
        | line | code                                                   |
        | 30   | assert.ok(Date.now() - t0 >= 500, 'retried too soon'); |
        | 40   | assert.ok(Date.now() - t1 < 2_000);                    |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then it names "src/worker/pbi-900.test.ts" at line 40
      And it doesn't name "src/worker/pbi-900.test.ts" at line 30

  Rule: A file on the allowlist can't gain one more break of the rule, of any kind

    @ac-5
    Scenario: One more short wait in an allowlisted step definition fails the guard
      Given a scratch repo whose allowlist lets "features/steps/pbi-900.steps.ts" hold 2 breaks of the rule
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" hold 3 short waits, each giving up after 10 seconds
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts"
      And it says the file holds 3 breaks of the rule where its allowlist lets it hold 2

    @ac-5
    Scenario: A fixed sleep and assertion added to an allowlisted step definition fails the guard
      Given a scratch repo whose allowlist lets "features/steps/pbi-900.steps.ts" hold 2 breaks of the rule
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" hold 2 short waits, each giving up after 10 seconds
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" also hold 1 fixed sleep followed by an assertion
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts"

    @ac-5
    Scenario: One more upper limit on a clock difference in an allowlisted unit test fails the guard
      Given a scratch repo whose allowlist lets "src/worker/pbi-900.test.ts" hold 1 break of the rule
      And the scratch repo's unit test "src/worker/pbi-900.test.ts" holds 2 comparisons of a clock difference with an upper limit
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-900.test.ts"

    @ac-5
    Scenario: An allowlisted file at its count isn't named, while a file past its count is
      Given a scratch repo whose allowlist lets "src/worker/pbi-900.test.ts" hold 2 breaks of the rule
      And the scratch repo's allowlist lets "src/worker/pbi-901.test.ts" hold 1 break of the rule
      And the scratch repo's unit test "src/worker/pbi-900.test.ts" holds 2 short waits, each giving up after 10 seconds
      And the scratch repo's unit test "src/worker/pbi-901.test.ts" holds 2 short waits, each giving up after 10 seconds
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-901.test.ts"
      And it doesn't name "src/worker/pbi-900.test.ts"

  Rule: The briefs of Specify, Red and Green hold the rule and what to use in place of a time check

    @ac-6
    Scenario: Specify's brief holds the rule and what to use in place of a time check
      Given a run for item 482 that starts at specify
      When the cell runs the "specify" stage
      Then Specify's brief says no test's result may depend on how busy the machine is
      And Specify's brief says to use a fake clock, or a count of the work in flight, in place of a time check

    @ac-6
    Scenario: The Specify brief after the owner asks for changes at sign-off still holds the rule
      Given item 482 waits for sign-off on scenarios at "abc123"
      And the owner replied "/changes Cover partial refunds" to the sign-off
      When a cell next claims item 482 and runs the "specify" stage
      Then Specify's brief says no test's result may depend on how busy the machine is
      And Specify's brief says to use a fake clock, or a count of the work in flight, in place of a time check

    @ac-6
    Scenario: Red's brief holds the rule and what to use in place of a time check
      Given a run for item 482 that resumes at red
      When the cell runs the "red" stage
      Then Red's brief says no test's result may depend on how busy the machine is
      And Red's brief says to use a fake clock, or a count of the work in flight, in place of a time check

    @ac-6
    Scenario: Green's brief holds the rule and what to use in place of a time check
      Given a run for item 482 that resumes at green
      When the cell runs the "green" stage
      Then Green's brief says no test's result may depend on how busy the machine is
      And Green's brief says to use a fake clock, or a count of the work in flight, in place of a time check

    @ac-6
    Scenario: The Green that follows a CI failure is also given the rule
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And Green pushed "c0ffee1" and ended its claim while CI on it was still running
      And CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201", failing the scenario "Totals include VAT"
      When the next claim's cell runs from green
      Then Green's brief says no test's result may depend on how busy the machine is
      And Green's brief says to use a fake clock, or a count of the work in flight, in place of a time check

  Rule: The briefs of self-review and PR review make a test whose result depends on how busy the machine is a finding

    @ac-7
    Scenario: Self-review's brief makes a test whose result depends on how busy the machine is a finding
      Given a run for item 482 that resumes at self-review
      When the cell runs the "self-review" stage
      Then the self-reviewer's brief says a test whose result depends on how busy the machine is is a finding

    @ac-7
    Scenario: Self-review's brief in a later round still makes it a finding
      Given a run for item 482 that resumes at self-review
      And the self-reviewer holds one finding open in its first round and approves in its second
      When the cell runs the "self-review" stage
      Then the self-reviewer's brief in each round says a test whose result depends on how busy the machine is is a finding

    @ac-7
    Scenario: PR review's brief makes a test whose result depends on how busy the machine is a finding
      Given item 482 has an open PR at head "c0ffee1"
      When a cell runs the "pr-review" stage for item 482
      Then the PR reviewer's brief says a test whose result depends on how busy the machine is is a finding

    @ac-7
    Scenario: PR review after an address pass still makes it a finding
      Given item 482 has an open PR at head "c0ffee1"
      And an address pass pushed "d00d2e3" to item 482's PR
      When a cell runs the "pr-review" stage for item 482 at head "d00d2e3"
      Then the PR reviewer's brief says a test whose result depends on how busy the machine is is a finding
