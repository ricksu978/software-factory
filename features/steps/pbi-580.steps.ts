// Step definitions for features/pbi-580-main-green-after-5cf8d7f.feature.
//
// Most of its steps are PBI 376's (running `npm run bdd:repeat` and reading what it says, its practice scenarios and
// its "never" fault), which this file reuses as they are.
//
// "Each query of the second worker reaches the database N milliseconds late, as on a loaded CI runner" hands each run
// of the script PBI580_SLOW_QUERY_MS=N through PBI 376's `env`. In that inner run, the hook below reads it for PBI
// 157's and PBI 435's scenarios, and puts it in PBI 157's `slowQueries` for the second worker. The proxy that worker's
// pool reaches Postgres through then holds back every message the worker sends for N milliseconds before passing it
// on, so each query, the lock's included, reaches the database N milliseconds late. The first worker is left as it is.
import { After, Before, Given } from "@cucumber/cucumber";
import { ctx as p376 } from "./pbi-376.steps.ts";
import { slowQueries } from "./pbi-157.steps.ts";

const SLOW_ENV = "PBI580_SLOW_QUERY_MS";

Given("each query of the second worker reaches the database {int} milliseconds late, as on a loaded CI runner", function (ms: number) {
  const c = p376(this);
  c.env = { ...c.env, [SLOW_ENV]: String(ms) };
});

// ---- Read in the inner run ----

Before({ tags: "@pbi-157 or @pbi-435" }, function () {
  const ms = Number(process.env[SLOW_ENV]);
  if (!(ms > 0)) return;
  // Said in the run's output, so a run of bdd:repeat shows the delay was set.
  process.stderr.write(`PBI580: each query of the second worker reaches the database ${ms} milliseconds late\n`);
  slowQueries.set("second", ms);
});

After({ tags: "@pbi-157 or @pbi-435" }, function () {
  slowQueries.clear();
});
