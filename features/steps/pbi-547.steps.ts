// Step definitions for features/pbi-547-retro-comments-on-open-ordinary-pbi.feature.
//
// The contract these steps read (src/control/retro-filing.ts):
// - The factory, its fake repos, fake board and fake Retro agent are PBI 451's and PBI 452's, with their steps; the
//   steps here add the issues PBI 547's scenarios seed and what they check of them.
// - The fake issue host's openIssues answers every open issue in a repo, whatever its labels, and issuesWithLabel the
//   issues carrying a label, open and closed. deps.covering answers, of the candidates it's given, the issues a
//   scenario says cover the improvement's text, whatever their labels or state.
// - "<repo> has no `retro` label" after the factory acted checks the repo has none; before, it removes it.
import { BeforeStep, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { issue, seedIssue, that } from "./pbi-452.steps.ts";
import { issueUrl } from "../../src/core/links.ts";

// Which kind of step runs, so a step whose words read as both a Given and a Then knows which it is.
BeforeStep({ tags: "@pbi-547" }, function ({ pickleStep }) {
  (this as { stepType?: string }).stepType = String(pickleStep.type);
});

Given("{string} has an open issue {int} {string} with no labels", function (name: string, n: number, title: string) {
  seedIssue(this, name, n, title, true, []);
});

Given("{string} has an open issue {int} {string} with the labels {string} and {string}",
  function (name: string, n: number, title: string, a: string, b: string) {
    seedIssue(this, name, n, title, true, [a, b]);
  });

Given("{string} has a closed issue {int} {string} without the label {string}", function (name: string, n: number, title: string, label: string) {
  seedIssue(this, name, n, title, false, ["bug"].filter((l) => l !== label));
});

Then("issue {int} in {string} carries only the labels {string} and {string}", function (n: number, name: string, a: string, b: string) {
  assert.deepEqual([...issue(this, name, n).labels].sort(), [a, b].sort(), `issue ${n} in ${name}'s labels changed`);
});

Then("issue {int} in {string} stays open", function (n: number, name: string) {
  assert.equal(issue(this, name, n).open, true, `issue ${n} in ${name} was closed`);
});

Then("that retro PBI doesn't link to issue {int} in {string}", function (n: number, name: string) {
  const i = that(this);
  for (const l of [issueUrl(name, String(n))!, `${name}#${n}`]) {
    assert.ok(!new RegExp(`${l.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?!\\d)`).test(i.body), `${i.repo}#${i.number} links to issue ${n} in ${name}:\n${i.body}`);
  }
});
