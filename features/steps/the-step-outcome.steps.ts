// The one definition each of `the step passes` and `the step fails`, which more than one item's locked features use.
// `the step passes`: #1155's, for a page step it ran itself, #1190's, for a stand-in step of its separate run, and
// #1198's, for a server start step under its port clash test.
// `the step fails`: #1155's, for a page step it ran itself, #1207's, for the walking-skeleton step it ran, and
// #1198's, for a server start step under its port clash test.
// Cucumber fails a step that two definitions match, so each item registers a check here instead of a definition of
// its own. A check returns false when the scenario isn't one of its item's, and asserts on the step's outcome
// otherwise.
import { Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";

type Check = (world: object) => boolean;

const passes: Check[] = [];
const fails: Check[] = [];

/** Adds `check` to the ones `the step passes` asks, in turn, until one says the scenario is its item's. */
export function onTheStepPasses(check: Check): void {
  passes.push(check);
}

/** Adds `check` to the ones `the step fails` asks, in turn, until one says the scenario is its item's. */
export function onTheStepFails(check: Check): void {
  fails.push(check);
}

Then("the step passes", function () {
  for (const check of passes) if (check(this)) return;
  assert.fail("no item's scenario ran a step for `the step passes` to read");
});

Then("the step fails", function () {
  for (const check of fails) if (check(this)) return;
  assert.fail("no item's scenario ran a step for `the step fails` to read");
});
