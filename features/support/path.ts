// PATH in the cucumber worker's process is, once a scenario has ended, as it was before that scenario began, whether it
// passed or failed (#874). A scenario that puts a fake npm first on PATH and never takes it off can't leave it for the
// next scenario in the worker.
//
// The suite loads features/support before features/steps, and cucumber runs Before hooks in the order they were defined
// and After hooks in the reverse. So this file's Before keeps PATH before any step file's hook can change it, and its
// After puts it back after every step file's After hooks.
import { After, Before } from "@cucumber/cucumber";
import { keepPath } from "../../src/bdd/worker-path.ts";

let putBack: (() => void) | undefined;

Before(function () {
  putBack = keepPath(process.env);
});

After(function () {
  putBack?.();
  putBack = undefined;
});
