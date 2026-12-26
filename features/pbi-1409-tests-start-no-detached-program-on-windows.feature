@pbi-1409
Feature: Tests that start a detached program open no console windows on Windows, and leave no process running there
  A file can start a program with `detached: true`, so that on Linux one signal stops the program and everything
  it started. On Windows the same setting gives the program a console window of its own, and that signal doesn't
  reach it, so the program is left running.
  With this item, a unit test reads every `.ts`, `.mjs` and `.js` file under `src/` and `features/`, not only the step
  files, and fails on each program started detached whatever the platform. That covers a start inside the text of a
  program that a test writes and runs.
  It names the file and the line that holds `detached: true`. Two ways of starting a program pass: detached on every
  platform but Windows, and `detached: true` with a comment on the same line that says why. A start meant for Windows
  alone passes the second way.
  `sh()` in the cell's engine still stops a command and every process it started on Linux.
  A step file is a file under `features/steps/`. "The detached-start unit test" is the unit test this item adds.
  The scenarios with a scratch repo run that test's check over the scratch repo's files under `src/` and `features/`,
  and over nothing else.

  Rule: A file under `src/` or `features/` that starts a program detached whatever the platform fails the unit test, which names the file and the line

    @ac-1
    Scenario: A step file that starts a program with `detached: true` fails, and the failure names its file and line
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const server = spawn("node", ["server.js"], { detached: true, stdio: "ignore" });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/server.steps.ts | 3    |

    @ac-1
    Scenario: When the start is written over several lines, the failure names the line that holds `detached: true`
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const server = spawn("node", ["server.js"], {
          stdio: "ignore",
          detached: true,
        });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/server.steps.ts | 5    |

    @ac-1
    Scenario: A step file that starts a program detached through the suite's nested-run helper fails too
      Given a scratch repo whose step file "features/steps/nested.steps.ts" reads:
        """
        import { startNestedRun } from "../../src/bdd/nested-runs.ts";

        const run = startNestedRun({ command: "npm", args: ["run", "bdd"], cwd: ".", env: {}, detached: true });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/nested.steps.ts | 3    |

    @ac-1
    Scenario: Every such start is named, in every step file that holds one
      Given a scratch repo whose step file "features/steps/first.steps.ts" reads:
        """
        import { spawn } from "node:child_process";
        const one = spawn("node", ["one.js"], { detached: true });
        const two = spawn("node", ["two.js"], { detached: true });
        """
      And the scratch repo's step file "features/steps/second.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const three = spawn("node", ["three.js"], { detached: true });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/first.steps.ts  | 2    |
        | features/steps/first.steps.ts  | 3    |
        | features/steps/second.steps.ts | 3    |

    @ac-1
    Scenario: A file under `src/` that starts a program with `detached: true` fails
      Given a scratch repo whose file "src/server/start.ts" reads:
        """
        import { spawn } from "node:child_process";

        export const start = () => spawn("node", ["server.js"], { detached: true, stdio: "ignore" });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                | line |
        | src/server/start.ts | 3    |

    @ac-1
    Scenario: A `.mjs` file under `features/fixtures/` that starts a program with `detached: true` fails
      Given a scratch repo whose file "features/fixtures/server/holder.mjs" reads:
        """
        import { spawn } from "node:child_process";

        const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                                | line |
        | features/fixtures/server/holder.mjs | 3    |

    @ac-1
    Scenario: A test file fails when the start is inside the text of a program it writes, and the line is the test file's own
      Given a scratch repo whose file "src/server/start.test.ts" reads:
        """
        import { writeFileSync } from "node:fs";

        writeFileSync("program.mjs", `
        import { spawn } from "node:child_process";
        spawn("sleep", ["600"], { detached: true, stdio: "ignore" }).unref();
        `);
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                     | line |
        | src/server/start.test.ts | 5    |

    @ac-1
    Scenario: This repo's own files under `src/` and `features/` pass
      When the detached-start unit test runs over this repo
      Then the detached-start unit test passes

  Rule: A program started detached on every platform but Windows passes

    @ac-2
    Scenario: A step file that asks for the platform where it starts the program passes
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const server = spawn("node", ["server.js"], { detached: process.platform !== "win32", stdio: "ignore" });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test passes

    @ac-2
    Scenario: A step file that keeps the answer about the platform in a constant passes
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const GROUPS = process.platform !== "win32";
        const server = spawn("node", ["server.js"], { detached: GROUPS, stdio: "ignore" });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test passes

    @ac-2
    Scenario: A start that leaves Windows out doesn't excuse another in the same file that doesn't
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const one = spawn("node", ["one.js"], { detached: process.platform !== "win32" });
        const two = spawn("node", ["two.js"], { detached: true });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/server.steps.ts | 4    |

  Rule: A program started with `detached: true` passes when the same line says why

    @ac-3
    Scenario: A step file that says why on the same line passes
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const server = spawn("sh", ["-c", "sleep 600"], { detached: true }); // runs only in a Linux container
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test passes

    @ac-3
    Scenario: A start written over several lines passes when the line that holds `detached: true` says why
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const server = spawn("sh", ["-c", "sleep 600"], {
          detached: true, // runs only in a Linux container
          stdio: "ignore",
        });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test passes

    @ac-3
    Scenario: A reason on the line above isn't on the same line, so the file fails
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";
        // runs only in a Linux container
        const server = spawn("sh", ["-c", "sleep 600"], { detached: true });
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/server.steps.ts | 3    |

    @ac-3
    Scenario: An empty comment on the same line gives no reason, so the file fails
      Given a scratch repo whose step file "features/steps/server.steps.ts" reads:
        """
        import { spawn } from "node:child_process";

        const server = spawn("sh", ["-c", "sleep 600"], { detached: true }); //
        """
      When the detached-start unit test runs over the scratch repo
      Then the detached-start unit test fails
      And its failure names only these places:
        | file                           | line |
        | features/steps/server.steps.ts | 3    |

  Rule: On Linux, a command the cell's engine stops at its time limit still takes every process it started with it

    @ac-4 @regression
    Scenario: A command past its time limit is stopped with the process it started
      Given a command for `sh()` on Linux that starts another process and waits for it
      When the command's time limit passes once both are running
      Then `sh()` answers that it stopped the command
      And neither the command nor the process it started is left running

    @ac-4 @regression
    Scenario: A process the command left in the background is stopped too, with the process that one started
      Given a command for `sh()` on Linux that starts a process in the background, which starts another of its own
      When the command's time limit passes once all of them are running
      Then `sh()` answers that it stopped the command
      And neither the command nor any process under it is left running

    @ac-4 @regression
    Scenario: A process that ignores the first request to stop is stopped all the same
      Given a command for `sh()` on Linux that starts a process which ignores SIGTERM
      When the command's time limit passes once both are running
      Then `sh()` answers that it stopped the command
      And neither the command nor the process it started is left running
