// Step definitions for features/pbi-752-retro-writer-gets-current-rules.feature.
//
// The contract these steps read (src/control/retro-filing.ts):
// - The factory, its fake board, fake repos and fake Retro agent are PBI 451's and PBI 452's, with their steps. The
//   factory's rules are read from its own repo through deps.tracker.readFile, as main holds them now: its spec at
//   SPEC_PATH (src/gate/rule-changes.ts) and its policy files, ".factory/dor.md" among them. A scenario sets the spec
//   to an HTML page whose section §N is a <section> whose <h2> opens with <span class="n">0N</span>, holding the rule
//   in a <p>, and ".factory/dor.md" to one "- [ ] " line per criterion. "Main of X holds no P" makes readFile answer null.
// - The request to write a retro PBI gives the writer each file of the factory's rules it carries as one block:
//       <factory-rules path="<path>">
//       <the file's text as main holds it now>
//       </factory-rules>
//   The fake writer reads a block's text as the readiness check reads that file (ruleText); a spec block that isn't
//   HTML with sections it reads as prose already. It quotes a rule as its Before when that text holds the rule word
//   for word, and writes "To be filled in" when the request holds no block for the rule's file, or the block doesn't
//   hold the rule. Its body says the change under "## Changes the factory's rules", as parseRuleChanges reads it: a
//   "### Spec §N" or "### `<path>`" heading, then "**Before**" and "**After**", each followed by a "> " quote line.
// - "The readiness check finds that Before matches ... on main" is checkRuleChanges over the filed retro PBI's body,
//   reading the factory's repo through the fake tracker as it is at that point, and finding no problem with the entry.
// - The Retro's filing failing "with an error naming P" means a line the factory logged while the scenario ran
//   (console.log, console.warn or console.error) names P. A recorded Retro whose filing is neither finished nor given
//   up is "waiting to be tried again" (PBI 451's step).
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { checkRuleChanges, parseRuleChanges, placeKey, ruleText, SPEC_PATH } from "../../src/gate/rule-changes.ts";
import type { RulePlace } from "../../src/store/rule-changes.ts";
import { item } from "./pbi-451.steps.ts";
import { ctx as filingCtx, filedIn, repo, that, tracker } from "./pbi-452.steps.ts";

const PLACEHOLDER = "To be filled in";

type Change = { place: RulePlace; rule: string };
type Ctx = {
  /** Each spec section's rule, as the HTML inside its <p>. */
  sections: Map<number, string>;
  /** The change the fake writer makes, when a scenario names one. */
  change?: Change;
  /** The writer's first reply holds a placeholder however its request reads. */
  placeholderFirst: boolean;
  replies: number;
  logged: string[];
  restore?: () => void;
};

function ctx(world: object): Ctx {
  const w = world as { pbi752?: Ctx };
  w.pbi752 ??= { sections: new Map(), placeholderFirst: false, replies: 0, logged: [] };
  return w.pbi752;
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

function sectionNumber(section: string): number {
  const m = /^§(\d+)$/.exec(section);
  assert.ok(m, `"${section}" isn't a spec section`);
  return Number(m[1]);
}

/** The spec page main holds: a first section, then each section a scenario gave, in order. */
function specHtml(sections: Map<number, string>): string {
  const all = new Map<number, string>([[1, "The factory turns a backlog item into a merged pull request."], ...sections]);
  const body = [...all.entries()].sort(([a], [b]) => a - b).map(([n, html]) =>
    `<section id="s${n}">\n  <h2><span class="n">${String(n).padStart(2, "0")}</span> Section ${n}</h2>\n  <p>${html}</p>\n</section>`);
  return ["<!doctype html>", "<html><body>", ...body, "</body></html>", ""].join("\n");
}

function setSection(world: object, name: string, section: string, html: string): void {
  const c = ctx(world);
  c.sections.set(sectionNumber(section), html);
  repo(world, name).files.set(SPEC_PATH, specHtml(c.sections));
}

function setPolicy(world: object, name: string, path: string, criterion: string): void {
  if (path === ".factory/dor.md") {
    repo(world, name).files.delete(path);
    repo(world, name).dor = [criterion];
  } else {
    repo(world, name).files.set(path, `- [ ] ${criterion}\n`);
  }
}

const pathOf = (p: RulePlace) => (p.kind === "spec" ? SPEC_PATH : p.path);

/** The blocks of the factory's rules a request carries, by path. */
function ruleBlocks(prompt: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of prompt.matchAll(/<factory-rules path="([^"]+)">\n?([\s\S]*?)<\/factory-rules>/g)) out.set(m[1], m[2]);
  return out;
}

/** The fake writer's Before: the rule, when its request gives the rule's text, and a placeholder when it doesn't. */
function quoted(prompt: string, ch: Change): string {
  const block = ruleBlocks(prompt).get(pathOf(ch.place));
  if (block === undefined) return PLACEHOLDER;
  const text = ruleText(block, ch.place) ?? squash(block);
  return text.includes(ch.rule) ? ch.rule : PLACEHOLDER;
}

function reply(world: object, prompt: string): string {
  const c = ctx(world);
  const first = c.replies++ === 0;
  const prose = "The factory keeps making the mistake the Retro found. Change the rule so it doesn't.";
  const ch = c.change;
  const rules = ch
    ? [
      "", "## Changes the factory's rules", "",
      ch.place.kind === "spec" ? `### Spec ${ch.place.section}` : `### \`${ch.place.path}\``, "",
      "**Before**", "", `> ${first && c.placeholderFirst ? PLACEHOLDER : quoted(prompt, ch)}`, "",
      "**After**", "", "> The rule as the factory should hold it from now on.",
    ]
    : [];
  return JSON.stringify({
    title: "Stop the problem the Retro found from happening again",
    body: [prose, ...rules].join("\n"),
    acceptanceCriteria: ["Given the stage runs again on a like PBI, the problem doesn't happen."],
  });
}

// What the factory logs while a scenario runs, so a filing's error can be read.
Before({ tags: "@pbi-752" }, function () {
  const c = ctx(this);
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const keep = (orig: (...a: unknown[]) => void) => (...a: unknown[]) => {
    c.logged.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack ?? ""}` : String(x))).join(" "));
    orig(...a);
  };
  console.log = keep(saved.log);
  console.warn = keep(saved.warn);
  console.error = keep(saved.error);
  c.restore = () => Object.assign(console, saved);
});

After({ tags: "@pbi-752" }, function () {
  ctx(this).restore?.();
});

// ---- main of the factory's repo ----

Given("on main of {string}, spec section {string} holds the rule {string}", function (name: string, section: string, rule: string) {
  setSection(this, name, section, escapeHtml(rule));
});

Given("on main of {string}, spec section {string} holds the rule written as {string}", function (name: string, section: string, html: string) {
  setSection(this, name, section, html);
});

Given("on main of {string}, {string} holds the criterion {string}", function (name: string, path: string, criterion: string) {
  setPolicy(this, name, path, criterion);
});

Given("spec section {string} on main of {string} changed after {string} started, to the rule {string}",
  function (section: string, name: string, title: string, rule: string) {
    item(this, title);
    setSection(this, name, section, escapeHtml(rule));
  });

Given("{string} on main of {string} changed after {string} started, to hold the criterion {string}",
  function (path: string, name: string, title: string, criterion: string) {
    item(this, title);
    setPolicy(this, name, path, criterion);
  });

Given("main of {string} holds no {string}", function (name: string, path: string) {
  repo(this, name).files.set(path, null);
});

When("spec section {string} on main of {string} holds the rule {string} again", function (section: string, name: string, rule: string) {
  setSection(this, name, section, escapeHtml(rule));
});

// ---- the PBI writer ----

Given("the PBI writer quotes each Before from the rule's text its request gives it, and writes {string} where its request gives none",
  function (placeholder: string) {
    assert.equal(placeholder, PLACEHOLDER);
    filingCtx(this).write = (prompt) => reply(this, prompt);
  });

Given("the PBI writer changes the rule {string} in spec section {string}", function (rule: string, section: string) {
  ctx(this).change = { place: { kind: "spec", section: `§${sectionNumber(section)}` }, rule };
});

Given("the PBI writer changes the rule {string} in {string}", function (rule: string, path: string) {
  ctx(this).change = { place: { kind: "policy", path }, rule };
});

Given("the PBI writer's first reply has a body that holds {string} where a Before belongs", function (placeholder: string) {
  assert.equal(placeholder, PLACEHOLDER);
  const c = ctx(this);
  const rule = c.sections.get(6);
  assert.ok(rule, "main holds no spec section §6");
  c.change = { place: { kind: "spec", section: "§6" }, rule };
  c.placeholderFirst = true;
});

// ---- the retro PBI filed ----

function only(world: object, name: string) {
  const filed = filedIn(world, name);
  assert.equal(filed.length, 1, `${filed.length} retro PBIs are filed in ${name}`);
  filingCtx(world).thatPbi = filed[0];
  return filed[0];
}

function assertBefore(body: string, place: RulePlace, before: string): void {
  const entries = parseRuleChanges(body);
  const entry = entries.find((e) => placeKey(e.place) === placeKey(place));
  assert.ok(entry, `the retro PBI says no change to ${placeKey(place)} under "## Changes the factory's rules":\n${body}`);
  assert.equal(entry.before, before, `the retro PBI's Before for ${placeKey(place)} isn't the rule on main:\n${body}`);
}

const specPlace = (section: string): RulePlace => ({ kind: "spec", section: `§${sectionNumber(section)}` });

Then("that retro PBI changes spec section {string} with the Before {string}", function (section: string, before: string) {
  assertBefore(that(this).body, specPlace(section), before);
});

Then("that retro PBI changes {string} with the Before {string}", function (path: string, before: string) {
  assertBefore(that(this).body, { kind: "policy", path }, before);
});

Then("the retro PBI filed in {string} changes spec section {string} with the Before {string}", function (name: string, section: string, before: string) {
  assertBefore(only(this, name).body, specPlace(section), before);
});

Then("the retro PBI filed in {string} changes {string} with the Before {string}", function (name: string, path: string, before: string) {
  assertBefore(only(this, name).body, { kind: "policy", path }, before);
});

async function assertMatchesMain(world: object, place: RulePlace): Promise<void> {
  const body = that(world).body;
  const entry = parseRuleChanges(body).find((e) => placeKey(e.place) === placeKey(place));
  assert.ok(entry, `the retro PBI says no change to ${placeKey(place)}:\n${body}`);
  const factory = filingCtx(world).factoryRepo;
  const t = tracker(world);
  const [read] = await checkRuleChanges([entry], (path) => t.readFile(factory, path));
  assert.equal(read.problem, undefined, `the readiness check found: ${read.problem}\n${body}`);
}

Then("the readiness check finds that Before matches spec section {string} on main word for word", async function (section: string) {
  await assertMatchesMain(this, specPlace(section));
});

Then("the readiness check finds that Before matches {string} on main word for word", async function (path: string) {
  await assertMatchesMain(this, { kind: "policy", path });
});

Then("that retro PBI's body holds no {string} placeholder", function (placeholder: string) {
  const i = that(this);
  assert.ok(!i.body.includes(placeholder), `${i.repo}#${i.number} holds "${placeholder}":\n${i.body}`);
});

// ---- the filing's error ----

Then("the Retro's filing fails with an error naming {string}", function (path: string) {
  const logged = ctx(this).logged;
  assert.ok(logged.some((l) => l.includes(path)), `no error the factory logged names ${path}; it logged:\n${logged.join("\n") || "(nothing)"}`);
});
