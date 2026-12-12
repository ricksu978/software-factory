// Step definitions for features/pbi-367-specify-fails-scenarios-the-cell-leaves-out.feature. Each scenario runs the real
// cell engine from Specify, with PBI 185's harness: a temporary git repo cloned from a bare origin, a recording cell API,
// a scripted agent that writes the item's feature file, and a fake BDD runner that honours `--tags` and `--dry-run` as
// cucumber-js does. The repo's bdd.run carries the tag filter a scenario sets, `not @local` unless it says otherwise.
//
// PBI 185's steps for the item's criteria, its scenarios and the repo's filter set the state these steps read, so the
// two features share one context. Specify's verdict is read from what the engine sent: each attempt's /stage report,
// the findings it blocked with, the brief its retry was given, and whether it posted the scenarios for sign-off.
import { After, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { mine, runCell, scenariosFrom, type Ctx } from "./pbi-185.steps.ts";

const long = { timeout: 60_000 };

After({ tags: "@pbi-367" }, function () {
  const c = (this as { pbi185?: Ctx }).pbi185;
  if (c?.root && existsSync(c.root)) rmSync(c.root, { recursive: true, force: true });
});

function ran(c: Ctx) {
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
}

/** How each Specify attempt ended, in order. */
function specifyEnds(c: Ctx): string[] {
  return c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "specify" && x.body.status !== "started").map((x) => String(x.body.status));
}

/** The findings Specify blocked with once its retries ran out: the "- " lines of its question. */
function blockedFindings(c: Ctx): string[] {
  const blocked = c.calls.filter((x) => x.route === "/transition" && x.body.event === "blocked").at(-1);
  return String(blocked?.body.question?.body ?? "").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
}

/** The findings a Specify retry's brief holds under "Your last attempt failed", one list per retry. */
function retryFindings(c: Ctx): string[][] {
  return c.prompts.filter((p) => p.stage === "specify").slice(1).map((p) => {
    const at = p.prompt.indexOf("## Your last attempt failed");
    if (at < 0) return [];
    const section = p.prompt.slice(at).split("\n").slice(1);
    const end = section.findIndex((l) => l.startsWith("## "));
    return (end < 0 ? section : section.slice(0, end)).filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  });
}

/** Every finding Specify reported: the ones each retry was told, and the ones it blocked with. */
function allFindings(c: Ctx): string[] {
  return [...retryFindings(c).flat(), ...blockedFindings(c)];
}

/** A finding names `@ac-N` when it holds that tag on its own, not as the start of a longer one such as @ac-10. */
const names = (finding: string, tag: string) => new RegExp(`${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(finding);

function failed(c: Ctx): string[] {
  ran(c);
  const ends = specifyEnds(c);
  assert.ok(ends.length > 0, "Specify never ended an attempt");
  assert.ok(!ends.includes("passed"), `Specify passed: its attempts ended ${JSON.stringify(ends)}`);
  return blockedFindings(c);
}

function signedOffPosts(c: Ctx) {
  return c.calls.filter((x) => x.route === "/transition" && x.body.event === "scenarios_written");
}

// ---- Given ----

Given("item {int} has {int} acceptance criterion", function (item: number, n: number) {
  const c = mine(this);
  c.item = item;
  c.criteria = n;
});

Given("Specify's first attempt writes these scenarios:", function (table: DataTable) {
  const c = mine(this);
  c.scenarios = scenariosFrom(c.item, table);
});

Given("Specify's retry rewrites them as:", function (table: DataTable) {
  const c = mine(this);
  c.rewrites = [scenariosFrom(c.item, table)];
});

// ---- When ----

When("Specify judges its attempt for item {int}", long, async function (item: number) {
  const c = mine(this);
  assert.equal(c.item, item);
  await runCell(c, "specify", null);
});

When("Specify runs for item {int}", long, async function (item: number) {
  const c = mine(this);
  assert.equal(c.item, item);
  await runCell(c, "specify", null);
});

// ---- Then ----

Then("Specify's attempt fails with the finding {string}", function (finding: string) {
  const findings = failed(mine(this));
  assert.ok(findings.includes(finding), `Specify's findings don't include "${finding}": ${JSON.stringify(findings)}`);
});

Then("Specify's attempt fails with a finding containing {string}", function (text: string) {
  const findings = failed(mine(this));
  assert.ok(findings.some((f) => f.includes(text)), `no finding of Specify's contains "${text}": ${JSON.stringify(findings)}`);
});

Then("Specify's attempt fails with a finding naming {string}", function (tag: string) {
  const findings = failed(mine(this));
  assert.ok(findings.some((f) => names(f, tag)), `no finding of Specify's names ${tag}: ${JSON.stringify(findings)}`);
});

Then("Specify reports no finding naming {string}", function (tag: string) {
  const c = mine(this);
  ran(c);
  const naming = allFindings(c).filter((f) => names(f, tag));
  assert.deepEqual(naming, [], `Specify reported findings naming ${tag}`);
});

Then("the scenarios aren't posted for sign-off", function () {
  const c = mine(this);
  ran(c);
  assert.deepEqual(signedOffPosts(c).map((x) => x.body.event), [], "Specify posted the scenarios for sign-off");
});

Then("the scenarios are posted for sign-off", function () {
  const c = mine(this);
  ran(c);
  assert.equal(signedOffPosts(c).length, 1, `Specify didn't post the scenarios for sign-off: ${JSON.stringify(c.calls.filter((x) => x.route === "/transition").map((x) => x.body))}`);
});

Then("Specify's attempt passes with no finding", function () {
  const c = mine(this);
  ran(c);
  assert.deepEqual(specifyEnds(c), ["passed"], "Specify's first attempt didn't pass");
  assert.deepEqual(allFindings(c), [], "Specify reported findings");
});

Then("the retry's brief holds a finding naming {string}", function (tag: string) {
  const c = mine(this);
  ran(c);
  const retries = retryFindings(c);
  assert.ok(retries.length > 0, `Specify never retried: its attempts ended ${JSON.stringify(specifyEnds(c))}`);
  assert.ok(retries[0]!.some((f) => names(f, tag)), `the retry's brief names no finding about ${tag}: ${JSON.stringify(retries[0])}`);
});

Then("the retry's brief holds the finding {string}", function (finding: string) {
  const c = mine(this);
  ran(c);
  const retries = retryFindings(c);
  assert.ok(retries.length > 0, `Specify never retried: its attempts ended ${JSON.stringify(specifyEnds(c))}`);
  assert.ok(retries[0]!.includes(finding), `the retry's brief doesn't hold "${finding}": ${JSON.stringify(retries[0])}`);
});

Then("Specify passes on its retry", function () {
  const c = mine(this);
  ran(c);
  assert.deepEqual(specifyEnds(c), ["failed", "passed"], "Specify didn't fail its first attempt and pass its retry");
});
