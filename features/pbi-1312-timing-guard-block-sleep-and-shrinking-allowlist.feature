@pbi-1312
Feature: The timing guard also catches a fixed sleep written in a block, and its allowlist can only shrink
  #1209's guard fails a step definition that sleeps for a fixed real time and then asserts that something happened.
  It catches the short forms, such as `await new Promise((r) => setTimeout(r, 200))`, but it misses the same sleep
  written with blocks, `new Promise((resolve) => { setTimeout(() => { resolve(); }, 500); })`. It also reads the
  pause a wait helper takes between two checks as a wait that gives up early, though the helper gives up only at its
  own limit.
  The allowlist holds the number of breaks each file may keep. Today a file may hold fewer breaks than its entry says,
  so a file that drops a break can gain one back later. With this item a file's entry must match the breaks it holds:
  an entry above the count fails the guard and says what number to write, and an entry for a file with no break fails
  the guard and says to remove it.
  "The guard test" runs the guard over a repo. The guard scenarios build a scratch repo and run the guard over it.

  Rule: A fixed sleep written with blocks, followed by an assertion, fails the guard

    @ac-1
    Scenario: A fixed sleep in a block on one line, followed by an assertion, fails the guard
      Given a scratch repo whose step definition file "features/steps/pbi-900.steps.ts" has:
        | line | code                                                                                |
        | 20   | await new Promise((resolve) => { setTimeout(() => { resolve(); }, 500); });         |
        | 21   | assert.equal(world.calls, 1);                                                       |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 20 as a fixed sleep followed by an assertion

    @ac-1
    Scenario: A fixed sleep in a block spread over several lines, followed by an assertion, fails the guard
      Given a scratch repo whose step definition file "features/steps/pbi-900.steps.ts" has:
        | line | code                                            |
        | 20   | Then('the worker has stopped', async function () { |
        | 21   | await new Promise((resolve) => {                |
        | 22   | setTimeout(() => {                              |
        | 23   | resolve();                                      |
        | 24   | }, 500);                                        |
        | 25   | });                                             |
        | 26   | assert.equal(world.calls, 1);                   |
        | 27   | });                                             |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 22 as a fixed sleep followed by an assertion

    @ac-1
    Scenario: A fixed sleep in a block with no assertion after it isn't named, while one followed by an assertion is
      Given a scratch repo whose step definition file "features/steps/pbi-900.steps.ts" has:
        | line | code                                                                        |
        | 10   | When('the worker idles', async function () {                                |
        | 11   | await new Promise((resolve) => { setTimeout(() => { resolve(); }, 500); }); |
        | 12   | });                                                                         |
        | 20   | Then('the worker has stopped', async function () {                          |
        | 21   | await new Promise((resolve) => { setTimeout(() => { resolve(); }, 500); }); |
        | 22   | assert.equal(world.calls, 1);                                               |
        | 23   | });                                                                         |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then it names "features/steps/pbi-900.steps.ts" at line 21 as a fixed sleep followed by an assertion
      And it doesn't name "features/steps/pbi-900.steps.ts" at line 11

  Rule: A wait helper's pause between checks is no wait that gives up, when the helper's limit is imported

    @ac-2
    Scenario Outline: A wait helper with an imported limit and a 50 ms pause between checks passes the guard
      Given a scratch repo whose step definition file "features/steps/pbi-900.steps.ts" has:
        | line | code                                                      |
        | 1    | import { WAIT_LIMIT_MS } from "../support/limits.ts";     |
        | 20   | Then('the worker has stopped', async function () {        |
        | 21   | <wait>                                                    |
        | 22   | assert.equal(world.calls, 1);                             |
        | 23   | });                                                       |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test passes
      And it doesn't name "features/steps/pbi-900.steps.ts" at line 21

      Examples:
        | wait                                                                                    |
        | await waitUntil(() => world.calls === 1, { limitMs: WAIT_LIMIT_MS, intervalMs: 50 });   |
        | await waitUntil(() => world.calls === 1, WAIT_LIMIT_MS, 50);                            |

    @ac-2
    Scenario: A wait helper with an imported limit isn't named, while the same helper given a 10 second limit is
      Given a scratch repo whose step definition file "features/steps/pbi-900.steps.ts" has:
        | line | code                                                                                  |
        | 1    | import { WAIT_LIMIT_MS } from "../support/limits.ts";                                 |
        | 21   | await waitUntil(() => world.calls === 1, { limitMs: WAIT_LIMIT_MS, intervalMs: 50 }); |
        | 31   | await waitUntil(() => world.calls === 2, { limitMs: 10_000, intervalMs: 50 });        |
      And the scratch repo's allowlist is empty
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts" at line 31
      And it doesn't name "features/steps/pbi-900.steps.ts" at line 21

  Rule: A file's allowlist entry can't say more breaks than the file holds, and the finding says the number to write

    @ac-3
    Scenario: A step definition with 1 break whose allowlist entry says 2 fails the guard
      Given a scratch repo whose allowlist lets "features/steps/pbi-900.steps.ts" hold 2 breaks of the rule
      And the scratch repo's step definitions "features/steps/pbi-900.steps.ts" hold 1 short wait, giving up after 10 seconds
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "features/steps/pbi-900.steps.ts"
      And it says to write 1 as the allowlist entry for "features/steps/pbi-900.steps.ts"

    @ac-3
    Scenario: A unit test with 1 break whose allowlist entry says 3 fails the guard
      Given a scratch repo whose allowlist lets "src/worker/pbi-900.test.ts" hold 3 breaks of the rule
      And the scratch repo's unit test "src/worker/pbi-900.test.ts" holds 1 short wait, giving up after 10 seconds
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-900.test.ts"
      And it says to write 1 as the allowlist entry for "src/worker/pbi-900.test.ts"

    @ac-3
    Scenario: A file at its allowlist count isn't named, while a file below its count is
      Given a scratch repo whose allowlist lets "src/worker/pbi-900.test.ts" hold 2 breaks of the rule
      And the scratch repo's allowlist lets "src/worker/pbi-901.test.ts" hold 2 breaks of the rule
      And the scratch repo's unit test "src/worker/pbi-900.test.ts" holds 2 short waits, each giving up after 10 seconds
      And the scratch repo's unit test "src/worker/pbi-901.test.ts" holds 1 short wait, giving up after 10 seconds
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-901.test.ts"
      And it doesn't name "src/worker/pbi-900.test.ts"

  Rule: A file with no break can't stay on the allowlist, and the finding says to remove its entry

    @ac-4
    Scenario Outline: A file with no break that's still on the allowlist fails the guard
      Given a scratch repo whose allowlist lets "<file>" hold 1 break of the rule
      And the scratch repo's <file kind> "<file>" holds no break of the rule
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "<file>"
      And it says to remove the allowlist entry for "<file>"

      Examples:
        | file kind        | file                            |
        | step definitions | features/steps/pbi-900.steps.ts |
        | unit test        | src/worker/pbi-900.test.ts      |
        | feature file     | features/pbi-900-quick.feature  |

    @ac-4
    Scenario: A file that's gone from the repo but still on the allowlist fails the guard
      Given a scratch repo whose allowlist lets "src/worker/pbi-900.test.ts" hold 1 break of the rule
      And the scratch repo holds no file "src/worker/pbi-900.test.ts"
      When the guard test runs over the scratch repo
      Then the guard test fails
      And it names "src/worker/pbi-900.test.ts"
      And it says to remove the allowlist entry for "src/worker/pbi-900.test.ts"

  Rule: This repo passes the guard

    @ac-5 @regression
    Scenario: This repo passes the guard test
      When the guard test runs over this repo
      Then the guard test passes
