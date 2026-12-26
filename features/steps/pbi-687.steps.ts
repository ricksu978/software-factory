// Step definitions for features/pbi-687-rules-line-passes-scheduling-and-dashboard-items.feature.
//
// The feature runs on PBI 439's item and coding model, and on PBI 395's and PBI 414's judge, readiness check and reading
// of what the check recorded:
// - PBI 439's "item ... titled ... is an issue ... wrote in the repo ..." puts the item, Eligible, on PBI 395's fake board
//   in "acme/widgets", on PBI 4's shared test database, and PBI 348's "the repo has a ... with these lines:" gives its
//   dor.md. Its body is PBI 395's: a lead, an acceptance criteria section and, here, no rules section.
// - The readiness judge is PBI 12's fake judge as PBI 395 and PBI 414 script it, not PBI 439's judge per version of the
//   text, which the Before below takes off. Its last line's `rules` names each factory rule the judge finds the item
//   changes: a spec section as "§7", and a stage in spec §6's stage table as "§6 <stage> stage", such as
//   "§6 address stage".
// - The coding model is PBI 439's: a rewrite request is a prompt that opens "Rewrite this", carries the item's title and
//   lists each failed line as a JSON line with its "criterion" and "reason". It answers with the body the scenario gives.
// - A proposed rewrite is one that stands in proposedRewrites in src/store/rewrites.ts.
//
// The contract these steps set up, which the code reads:
// - A finding "names the <stage> stage in spec section §6" when its reason holds "<stage> stage" and "§6".
// - A readiness comment "asks for a <heading> section" when it holds the heading's words.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { proposedRewrites } from "../../src/store/rewrites.ts";
import { ctx as pollCtx, polled } from "./pbi-12.steps.ts";
import { fresh, item, judge, named, READINESS, ctx as ruleCtx } from "./pbi-395.steps.ts";
import { ctx as ctx439, rewriteRequests } from "./pbi-439.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const RULES_HEADING = "## Changes the factory's rules";
/** What the coding model's rewrite gives criterion 2 when the scenario says it gives it a measure. */
const MEASURED = "The worker renews a lease within thirty seconds of its last renewal";
const LEAD = "The scheduler claims the oldest item first.";

/** How the fake judge names a stage in spec §6's stage table among the rules it finds. */
const stage = (name: string, section: string) => `${section} ${name} stage`;

Before({ tags: "@pbi-687", ...long }, async function () {
  const d = await testDb();
  assert.ok(d, "src/store/test-db.ts doesn't exist");
  await d.pool.query('truncate item, event, backlog_source, repo, "user", override cascade');
  // PBI 439's context brings its coding model and its proposals. Its judge, scripted per version of the item's text,
  // is taken off, so PBI 395's and PBI 414's judge steps script the judge here.
  ctx439(this);
  pollCtx(this).judgeOverride = undefined;
});

// ---- the item ----

Given("item {string} is titled {string}", long, async function (ext: string, title: string) {
  const it = named(this, ext);
  it.title = title;
  await need().pool.query("update item set title = $2 where id = $1", [it.id, title]);
});

// ---- the readiness judge ----

/** Only spec §6 has a stage table, so a stage the judge finds is a named stage under §6. */
const assertStage = (name: string, section: string) => {
  assert.equal(section, "§6", `only spec section §6 has a stage table, not "${section}"`);
  assert.ok(name.trim().length > 0, "the stage has no name");
};

Given("the readiness judge passes every line and finds the item changes what the {string} stage in spec section {string} does", function (name: string, section: string) {
  assertStage(name, section);
  judge(this, [stage(name, section)]);
});

Given("the readiness judge passes every line and finds the item changes spec section {string} and what the {string} stage in spec section {string} does",
  function (a: string, name: string, section: string) {
    assert.match(a, /^§\d+$/, `"${a}" isn't a spec section such as "§7"`);
    assertStage(name, section);
    judge(this, [a, stage(name, section)]);
  });

// ---- the coding model ----

/** A rules section for `section` that quotes a Before and gives an After, as a rewrite that adds one would. */
const rulesSection = (section: string) =>
  `${RULES_HEADING}\n\n### Spec ${section}\n\n**Before**\n> The scheduler claims items in rank order.\n\n**After**\n> The scheduler claims the oldest item first.\n`;

Given("the coding model will rewrite item {string}'s body to give criterion {int} a measure and add a {string} section for spec section {string}",
  function (ext: string, n: number, heading: string, section: string) {
    named(this, ext);
    assert.equal(n, 2, "the measure is criterion 2's");
    assert.equal(heading, RULES_HEADING);
    ctx439(this).reply = { body: `${LEAD}\n\n## Acceptance criteria\n\n- A lease lasts five minutes\n- ${MEASURED}\n\n${rulesSection(section)}` };
  });

Given("the coding model will rewrite item {string}'s body to add a {string} section for spec section {string}", function (ext: string, heading: string, section: string) {
  named(this, ext);
  assert.equal(heading, RULES_HEADING);
  ctx439(this).reply = { body: `${LEAD}\n\n${rulesSection(section)}` };
});

Then("the coding model wasn't asked to rewrite item {string}", function (ext: string) {
  named(this, ext);
  polled(pollCtx(this));
  const n = rewriteRequests(this).length;
  assert.equal(n, 0, `the coding model was asked to rewrite item ${ext} ${n} times`);
});

Then("the rewrite request for item {string} doesn't list the criterion {string}", function (ext: string, criterion: string) {
  named(this, ext);
  polled(pollCtx(this));
  for (const r of rewriteRequests(this)) {
    const listed = r.prompt.split("\n").some((l) => {
      try {
        return (JSON.parse(l) as { criterion?: unknown }).criterion === criterion;
      } catch {
        return false;
      }
    });
    assert.ok(!listed, `the rewrite request lists "${criterion}":\n${r.prompt}`);
  }
});

// ---- the proposal ----

Then("item {string} has no proposed rewrite whose body carries a {string} section", long, async function (ext: string, heading: string) {
  named(this, ext);
  polled(pollCtx(this));
  const ps = await proposedRewrites(need().pool, item(this).id);
  const carrying = ps.filter((p) => p.body.split(/\r?\n/).some((l) => l.trim() === heading));
  assert.equal(carrying.length, 0, `item ${ext} has a proposed rewrite that carries a "${heading}" section:\n${carrying.map((p) => p.body).join("\n---\n")}`);
});

// ---- the finding and the comment ----

Then("that finding names the {string} stage in spec section {string}", function (name: string, section: string) {
  const f = ruleCtx(this).finding;
  assert.ok(f, "no finding was read");
  const reason = f.reason ?? "";
  assert.ok(reason.includes(`${name} stage`) && reason.includes(section), `the finding "${reason}" doesn't name the ${name} stage in spec section ${section}`);
});

Then("the board item's new readiness comment doesn't ask for a {string} section", long, async function (heading: string) {
  const all = (await fresh(this)).filter((b) => READINESS.test(b));
  assert.ok(all.length > 0, "the board item has no new readiness comment");
  for (const b of all) assert.ok(!b.includes(heading), `the readiness comment asks for a "${heading}" section:\n${b}`);
});
