import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkRuleChanges, isFactoryRule, judgedRuleNames, judgedRules, namesOtherRule, onlyOutsideRules, parseRuleChanges, placeHolds, placeName, ruleChangeAfters, ruleChangesHash, rulesSection, ruleText, SPEC_PATH, specSections, withoutRulesSection, wordDiff,
} from "./rule-changes.ts";

const section = (s: string) => `Lead.\n\n## Acceptance criteria\n\n- One\n\n${s}\n`;

test("an item with no rules section reads no rule change", () => {
  assert.deepEqual(parseRuleChanges("Lead.\n\n## Acceptance criteria\n\n- One\n"), []);
  assert.equal(rulesSection("Lead."), null);
});

test("a section under another heading isn't read", () => {
  assert.deepEqual(parseRuleChanges(section("## Rule changes\n\n### Spec §6\n**Before**\n> A.\n\n**After**\n> B.")), []);
});

test("each entry gives its place, its Before and its After, in the section's order", () => {
  const body = section([
    "## Changes the factory's rules", "",
    "### Spec §6", "**Before**", "> A lease lasts ten minutes", "> and renews every minute.", "", "**After**", "> A lease lasts five minutes.", "",
    "### `policy/dor.md`", "**Before**", "> The item fits one Sprint.", "", "**After**", "> The item fits one Sprint and has a Size of 8 or less.", "",
    "## Notes", "", "### Spec §5", "**Before**", "> Not read.",
  ].join("\n"));
  assert.deepEqual(parseRuleChanges(body), [
    { place: { kind: "spec", section: "§6" }, before: "A lease lasts ten minutes and renews every minute.", after: "A lease lasts five minutes." },
    { place: { kind: "policy", path: "policy/dor.md" }, before: "The item fits one Sprint.", after: "The item fits one Sprint and has a Size of 8 or less." },
  ]);
});

test("an entry missing a part reads it as null", () => {
  const body = section("## Changes the factory's rules\n\n### Spec § 6\n**After**\n> B.\n");
  assert.deepEqual(parseRuleChanges(body), [{ place: { kind: "spec", section: "§6" }, before: null, after: "B." }]);
});

const spec = `<!doctype html><html><body>
<section id="lifecycle">
  <h2><span class="n">05</span>PBI lifecycle</h2>
  <p>A NotReady item moves to Eligible when a readiness input changes.</p>
</section>
<section id="sop">
  <h2><span class="n">06</span>SOP</h2>
  <ul><li><b>Claiming.</b>

  The scheduler renews it every 60 seconds and the item goes back to <code>Queued</code>,

  branch intact.</li><li>Next&nbsp;rule.</li></ul>
</section>
</body></html>`;

test("a spec section's rule text is its HTML read as prose, inline markup dropped and blocks apart", () => {
  const t = ruleText(spec, { kind: "spec", section: "§6" });
  assert.equal(t, "Claiming. The scheduler renews it every 60 seconds and the item goes back to Queued, branch intact. Next rule.");
  assert.equal(ruleText(spec, { kind: "spec", section: "§9" }), null);
});

test("the spec's sections are each read as ruleText reads it, with their headings (PBI 752)", () => {
  const sections = specSections(spec);
  const six = sections.find((s) => s.section === "§6");
  assert.ok(six);
  assert.equal(six.text, ruleText(spec, { kind: "spec", section: "§6" }));
  assert.equal(specSections("no sections here").length, 0);
});

test("the check holds each Before to main word for word and names the entry that's off", async () => {
  const files: Record<string, string> = { [SPEC_PATH]: spec, "policy/dor.md": "# Definition of Ready\n\n- [ ] The item fits one Sprint.\n" };
  const read = async (path: string) => files[path] ?? null;
  const got = await checkRuleChanges([
    { place: { kind: "spec", section: "§6" }, before: "Claiming. The scheduler renews it every 60 seconds and the item goes back to Queued, branch intact.", after: "X." },
    { place: { kind: "spec", section: "§6" }, before: "Claiming. The scheduler renews it every 90 seconds", after: "X." },
    { place: { kind: "spec", section: "§6" }, before: "renews it every 60 sec", after: "X." },
    { place: { kind: "spec", section: "§6" }, before: "renews it every 60 seconds", after: "X." },
    { place: { kind: "policy", path: "policy/dor.md" }, before: "The item fits one sprint.", after: "X." },
    { place: { kind: "policy", path: "policy/dor.md" }, before: "The item fits one Sprint.", after: null },
    { place: { kind: "spec", section: "§5" }, before: null, after: "X." },
    { place: { kind: "policy", path: "policy/nope.md" }, before: "A.", after: "B." },
  ], read);
  assert.deepEqual(got.map((c) => c.problem ?? null), [
    null,
    "The Before quoted for spec section §6 doesn't match main word for word.",
    "The Before quoted for spec section §6 doesn't match main word for word.",
    null,
    "The Before quoted for policy/dor.md doesn't match main word for word.",
    "The entry for policy/dor.md gives no After.",
    "The entry for spec section §5 gives no Before.",
    "main holds no policy/nope.md, so the Before quoted for it doesn't match main.",
  ]);
});

test("a heading that isn't a spec section or a policy file is never read", async () => {
  const asked: string[] = [];
  const read = async (path: string) => (asked.push(path), "secret");
  const paths = ["aspire-apphost/keycloak/factory-realm.json", "policy/../.env", "policy/sub/dor.md", ".factory/sub/dor.md", "factory/dor.md", "policy/dor.md.bak"];
  const got = await checkRuleChanges(paths.map((path) => ({ place: { kind: "policy" as const, path }, before: "secret", after: "X." })), read);
  assert.deepEqual(asked, []);
  assert.deepEqual(got.map((c) => c.problem), paths.map((p) => `${p} isn't a spec section or a policy file of the factory.`));
});

test("without the factory's repo, an entry's Before can't be checked and fails", async () => {
  const [c] = await checkRuleChanges([{ place: { kind: "spec", section: "§6" }, before: "A.", after: "B." }], undefined);
  assert.match(c.problem ?? "", /couldn't read main/);
});

test("the hash covers each rule's place, Before and After, and nothing else", () => {
  const a = [{ place: { kind: "spec" as const, section: "§6" }, before: "A.", after: "B." }];
  assert.equal(ruleChangesHash(a), ruleChangesHash([{ ...a[0], problem: "x" } as never]));
  assert.notEqual(ruleChangesHash(a), ruleChangesHash([{ ...a[0], after: "C." }]));
});

test("the judge's rules are read as spec sections and policy paths", () => {
  assert.deepEqual(judgedRules(["§6", "spec § 5", "Spec §7.2", " policy/dor.md ", 3, ""]), ["§6", "§5", "§7", "policy/dor.md"]);
  assert.deepEqual(judgedRules(undefined), []);
  // PBI 687: a stage in spec §6's stage table keeps its name, and §7 and §8 aren't the factory's rules.
  assert.deepEqual(judgedRuleNames(["§6 address stage", "§6", "the Specify stage in §6"]), [
    { key: "§6", name: "the address stage in spec section §6", rule: true }, { key: "§6", name: "spec section §6", rule: true }, { key: "§6", name: "the Specify stage in spec section §6", rule: true },
  ]);
  // A §7 entry that says more than §7 alone, and names no other place the engine reads, needs cover like any rule.
  assert.deepEqual(judgedRuleNames(["§7", "§7 and the state machine", "§7 and §6 address stage", "policy/dor.md, on WIP in §7"]).map((r) => [r.key, r.rule]), [
    ["§7", false], ["§7", true], ["§6", true], ["policy/dor.md", true],
  ]);
  assert.deepEqual(["§5", "§6", "§7", "§8", "policy/dor.md"].map(isFactoryRule), [true, true, false, false, true]);
  // Every place an entry names is its own rule, and words naming a §5 or §6 rule are kept in its name.
  assert.deepEqual(judgedRules(["§§7, 6", "§7/§5", "policy/dor.md, on WIP in §7", ".factory/config.yml WIP limits (§7)"]), ["§7", "§6", "§5", "policy/dor.md", ".factory/config.yml"]);
  assert.deepEqual(judgedRuleNames(["§5 NotReady state", "the leases in §6", "Spec §7.2"]).map((r) => r.name), [
    "spec section §5 (NotReady state)", "spec section §6 (leases)", "spec section §7",
  ]);
  // Only a "§" or a "§§" list makes a number a section, and only a policy path or a Markdown file name is a path.
  assert.deepEqual(judgedRules(["§6 leases/claims", "§6 leases, e.g. renewal", "§6 and 10-minute leases", "docs/superpowers/specs/2026-11-05-software-factory-design.html §6", "§7, 6", "dor.md §5"]), ["§6", "§7", "§5", "dor.md"]);
  assert.equal(placeName({ kind: "spec", section: "§6" }), "spec section §6");
});

test("PBI 687: an entry counts as outside the factory's rules only when it names §7 or §8 and nothing else", () => {
  for (const r of [["§7"], ["Spec §7.2"], ["§7 and §8"], ["§8 dashboard", "§7 WIP limits"]]) assert.equal(onlyOutsideRules(r), true, r.join());
  for (const r of [[], ["§7 and §6 address stage"], ["§7/§6"], ["§§7, 6"], ["§7, §5"], ["policy/dor.md, on WIP in §7"], [".factory/config.yml WIP limits (§7)"], [".factory/config.yml", "§7"], ["section 7"], ["§78"], ["§7 and the state machine"], ["§7 leases"], ["§7 and the scenario lock"], ["§7, 6"]]) {
    assert.equal(onlyOutsideRules(r), false, r.join());
  }
  assert.equal(namesOtherRule("The item has no rules section."), false);
  assert.equal(namesOtherRule("It changes the scheduler in spec §7."), false);
  assert.equal(namesOtherRule("The item states it implements spec §7 and has no rules section."), false);
  for (const t of ["It changes the address stage.", "It changes spec §6.", "It changes section 5.", "It edits policy/dor.md.", "It edits .factory/config.yml.", "It edits dor.md.", "The item changes the state machine.", "It changes when a lease ends.", "It changes approval counting.", "It changes the scenario lock.", "It changes red proof.", "It changes the path floors.", "It changes the NotReady state.", "It adds a state.", "It changes a state transition."]) assert.equal(namesOtherRule(t), true, t);
});

test("the word diff marks only the words that change on each side", () => {
  const d = wordDiff("A lease lasts ten minutes and the worker renews it every minute.", "A lease lasts five minutes and the worker renews it every thirty seconds.");
  assert.deepEqual(d.before.filter((w) => w.changed).map((w) => w.text), ["ten", "minute."]);
  assert.deepEqual(d.after.filter((w) => w.changed).map((w) => w.text), ["five", "thirty", "seconds."]);
  assert.equal(d.before.map((w) => w.text).join(" "), "A lease lasts ten minutes and the worker renews it every minute.");
});

test("a .factory/ policy heading is read by its first word, so a description may follow it", async () => {
  const body = ["## Changes the factory's rules", "", "### `.factory/dor.md` line 8, the rules criterion", "**Before**", "> The item fits one Sprint.", "**After**", "> The item fits one Sprint or less.", ""].join("\n");
  const [ch] = parseRuleChanges(body);
  assert.deepEqual(ch.place, { kind: "policy", path: ".factory/dor.md" });
  const [c] = await checkRuleChanges([ch], async (p) => (p === ".factory/dor.md" ? "- [ ] The item fits one Sprint.\n" : null));
  assert.equal(c.problem, undefined);
});

test("#638: a policy file holding an emphasised After as written holds it, as does one without the emphasis", () => {
  const place = { kind: "policy" as const, path: ".factory/dor.md" };
  const after = "A lease lasts *five* minutes.";
  assert.equal(placeHolds("- [ ] A lease lasts *five* minutes.\n", place, after), true);
  assert.equal(placeHolds("- [ ] A lease lasts five minutes.\n", place, after), true);
  assert.equal(placeHolds("* A lease lasts *five* minutes.\n* Another rule.\n", place, "A lease lasts five minutes."), true);
  assert.equal(placeHolds("- [ ] A lease lasts *ten* minutes.\n", place, after), false);
});

test("#638: a spec After with two globs holds where the spec holds it as written", () => {
  const html = '<section><h2><span class="n">06</span> S</h2><p>The guard reads <code>src/*.ts</code> and <code>test/*.ts</code> files.</p></section>';
  assert.equal(placeHolds(html, { kind: "spec", section: "§6" }, "The guard reads `src/*.ts` and `test/*.ts` files."), true);
  assert.equal(placeHolds(html, { kind: "spec", section: "§6" }, "The guard reads `src/*.ts` and `lib/*.ts` files."), false);
});

test("#638: each line of a policy After that opens a list item has to open a line of the file", () => {
  const place = { kind: "policy" as const, path: ".factory/dor.md" };
  const after = "- [ ] The item fits one Sprint.\n- [ ] The item names its owner.";
  assert.equal(placeHolds("# DoR\n\n- [ ] The item fits one Sprint.\n- [ ] The item names its owner.\n", place, after), true);
  assert.equal(placeHolds("# DoR\n\n- [ ] The item fits one Sprint. - [ ] The item names its owner.\n", place, after), false);
  // A wrapped sentence, its second line opening no block, holds however the file breaks it.
  assert.equal(placeHolds("- [ ] The item fits one Sprint and\n  names its owner.\n", place, "- [ ] The item fits one Sprint\nand names its owner."), true);
});

test("#638: ruleChangeAfters keeps each After's quote lines as written, and parseRuleChanges still joins them", () => {
  const body = ["## Changes the factory's rules", "", "### `.factory/dor.md`", "**Before**", "> - [ ] One.", "", "**After**", ">", "> - [ ] One.", "> - [ ] Two.  ", ">", "", "### Spec §6", "**Before**", "> a", ""].join("\n");
  assert.deepEqual(ruleChangeAfters(body), [{ heading: ".factory/dor.md", after: "- [ ] One.\n- [ ] Two." }, { heading: "Spec §6", after: null }]);
  assert.equal(parseRuleChanges(body)[0]!.after, "- [ ] One. - [ ] Two.");
});

test("a body without its rules section loses the section's entries too (PBI 687)", () => {
  const body = section("## Changes the factory's rules\n\n### Spec §7\n\n**Before**\n> a\n\n**After**\n> b\n\n## Notes\n\n- kept");
  assert.equal(withoutRulesSection(body), "Lead.\n\n## Acceptance criteria\n\n- One\n\n## Notes\n\n- kept");
  assert.equal(withoutRulesSection("Lead.\n"), "Lead.\n");
});
