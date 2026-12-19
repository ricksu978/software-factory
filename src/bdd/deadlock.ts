// The deadlock behind a parallel `npm run bdd` that now and then stopped producing output and stayed blocked (#649).
//
// DEADLOCK names what the fix found and changed, for the item's scenarios to check:
// - resource: what the shared resource is, in a sentence;
// - resourceNames: the names in the source (functions, files, settings) through which code reaches that resource; the
//   regression test names at least one, and so does a file the fix changed;
// - regressionTest: the repo-relative path of the regression test, a `*.test.ts` file under src/ that `npm test` runs,
//   which drives the resource the way parallel workers did when they deadlocked;
// - fixFiles: the repo-relative paths of the source files the fix changed, each of which is on main. Put back as they
//   were on main, the regression test hangs or fails.
//
// contend(scenario) is what a practice scenario does to contend, across workers, for that resource.
//
// What was found. The suite's worker threads share 2 nested-run slots, features/support/nested-runs.ts's
// inNestedSlot: a step that runs a nested copy of the suite takes one for as long as that run lasts, and waits, with no
// limit and printing nothing, while both are taken. A slot is a directory, and the slots' directory was named for the
// process id alone. A cucumber-js killed while it held a slot left that slot's directory behind: a step's time limit,
// PBI 468's scenarios that kill a run, a cell's command timeout and now the watchdog all kill cucumber-js processes. A
// full run starts tens of thousands of processes, Postgres's backends among them, so process ids come round again,
// within minutes where the kernel's pid_max is 32768. A later cucumber-js that got the id of one that had died holding
// both slots found them taken by a process that was gone. Each of its workers then waited at its first nested run for a
// slot that would never be given back, until none was left running anything else, and the run hung with no output
// until the cell's command timeout killed it. PBI 376's runs started ahead had the same flaw in their directory, which
// held its readers for 90 minutes. Both are now named for the process's id and start time
// (src/bdd/process-identity.ts), which no other process shares.
//
// This comes from reading the code and from the regression test, which hangs against the code as it was on main. No
// stack dump from a cell's hung run was there to match it against; the watchdog now takes one if a run hangs again.
import { inNestedSlot } from "../../features/support/nested-runs.ts";

export type Deadlock = { resource: string; resourceNames: string[]; regressionTest: string; fixFiles: string[] };

export const DEADLOCK: Deadlock = {
  resource:
    "The suite's nested-run slots: the 2 slot directories, under a temp directory once named for the cucumber-js process's id alone, that the worker threads of one cucumber-js take, through inNestedSlot, for each nested run of the suite, and wait for while both are taken.",
  resourceNames: ["inNestedSlot", "NESTED_SLOTS", "bdd-nested-slots"],
  regressionTest: "src/bdd/nested-slots.test.ts",
  fixFiles: ["features/support/nested-runs.ts", "features/steps/pbi-376.steps.ts"],
};

/** Contends for the deadlock's shared resource, as the practice scenario `scenario`: takes a nested-run slot a moment. */
export async function contend(scenario: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await inNestedSlot(() => new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 100))));
  }
  void scenario;
}
