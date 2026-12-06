// Step definitions for features/pbi-445-ci-workflow-and-dotfile-need-no-restart.feature. The scenarios reuse PBI 210's
// fake `main`, fake image builder and Floor, through the steps in pbi-210.steps.ts. The steps here add a worker start,
// a commit that changes a table of files, and checks on what the worker's cell image loop logs.
import { After, Before, Given, Then, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { startCellImage } from "../../src/worker/cell-image.ts";
import { builtFrom, ctx, current, deps, endFactory, gains, git, sha } from "./pbi-210.steps.ts";
import { long } from "./pbi-8.steps.ts";

// PBI 156's "When the worker starts" hands the start to `workerStart` when a scenario sets one. Here the worker's start
// is its cell image start-up: it builds from `main` unless `main` changes code the control plane or the worker runs.
Before({ tags: "@pbi-445" }, function () {
  (this as { workerStart?: () => Promise<void> }).workerStart = async () => {
    const c = ctx(this);
    c.polled = true;
    await startCellImage(deps(c));
  };
});

After({ tags: "@pbi-445", ...long }, async function () {
  await endFactory(this);
});

Given("`main` gains commit {string} that changes these files:", function (name: string, table: DataTable) {
  const files = table.hashes().map((r) => r.file);
  assert.ok(files.length > 0, `commit ${name} has no files to change`);
  gains(this, name, files);
  const c = ctx(this);
  const head = git(c.origin, "rev-parse", "main");
  assert.equal(head, sha(c, name), `main isn't at ${name} after the push`);
  const changed = git(c.origin, "diff", "--name-only", `${head}^`, head).split("\n").filter(Boolean).sort();
  assert.deepEqual(changed, [...files].sort(), `commit ${name} doesn't change exactly the table's files`);
});

Then("the cell image {string} has been built from commit {string}", function (tag: string, name: string) {
  const c = ctx(this);
  assert.ok(c.builds > 0, "the cell image hasn't been built");
  builtFrom(c, current(c, tag), name);
});

/** The worker's log lines that ask for a restart to pick up commit `name`. */
function restartLines(world: object, name: string): string[] {
  const c = ctx(world);
  const want = sha(c, name);
  return c.logs.filter((l) => /restart/i.test(l) && l.includes(want));
}

Then("the worker log says commit {string} needs a restart because of {string}", function (name: string, path: string) {
  const c = ctx(this);
  const lines = restartLines(this, name);
  assert.ok(lines.length > 0, `the worker log doesn't say ${name} needs a restart: ${JSON.stringify(c.logs)}`);
  assert.ok(lines.some((l) => l.includes(path)), `the worker log doesn't name ${path} as the reason for the restart: ${JSON.stringify(lines)}`);
});

Then("the worker log doesn't name {string} as a reason for the restart", function (path: string) {
  const c = ctx(this);
  const lines = c.logs.filter((l) => /restart/i.test(l) && l.includes(path));
  assert.deepEqual(lines, [], `the worker log names ${path} as a reason for the restart`);
});
