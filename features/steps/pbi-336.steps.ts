// Step definitions for features/pbi-336-split-child-not-in-factory-reasons.feature.
//
// The first rule reads files, with no database. A feature file's narrative is the text under its "Feature:" line, up to
// its first Background, Rule, Scenario, Examples or tag line. Spec §8 is the text of the design spec from its "08"
// heading to the next <h2>, with its tags taken out. A reason is "given" when one sentence of the narrative holds the
// reason's key words, so the wording may differ from the spec's. "Its last version before this item" is PBI 227's
// feature file at the commit before the one that added this item's feature file.
//
// The second rule is PBI 227's: its Background, its real poller over Postgres, its Run detail and Floor, set up by its
// setUp with children filed as the factory files them since PBI 237, labelled unless the parent is itself a child the
// factory filed. The SPA scenario is PBI 279's react-dom/server rendering of Run detail from fixture data.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { ItemState } from "../../src/core/states.ts";
import { open as openSpa, section, splitIn, itemRoot, splitParent } from "./pbi-279.steps.ts";
import { ctx as ctx144, replaceItem } from "./pbi-144.steps.ts";
import {
  childIn, detailChildren, floorRow, hasWord, issueNo, main, named, setUp, stateOf, tearDown,
} from "./pbi-227.steps.ts";
import { long } from "./pbi-8.steps.ts";

const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
const THIS_FEATURE = "features/pbi-336-split-child-not-in-factory-reasons.feature";
const NOT_IN = "Not in the factory";

type Ctx = {
  /** The narrative last read, whitespace collapsed. */
  narrative?: string;
  /** The reasons spec §8 gives, as it words them. */
  specReasons?: string[];
  /** The feature file now, and as it was before this item. */
  now?: string;
  before?: string;
};

function ctx(world: object): Ctx {
  const w = world as { pbi336?: Ctx };
  w.pbi336 ??= {};
  return w.pbi336;
}

Before({ tags: "@pbi-336 and @db", ...long }, async function () {
  await setUp(this, { asFiled: true });
});

After({ tags: "@pbi-336", ...long }, async function () {
  await tearDown(this);
});

// ---- reading the narrative and the spec ----

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** A feature file's narrative: the lines under its "Feature:" line, up to its first keyword or tag line. */
function narrativeOf(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*Feature:/.test(l));
  assert.ok(at >= 0, "the file has no Feature: line");
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^\s*(Background:|Rule:|Scenario|Example|@)/.test(l)) break;
    out.push(l);
  }
  return squash(out.join(" "));
}

/** The feature file without its narrative: its tag line, and everything from its first keyword or tag line on. */
function restOf(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*Feature:/.test(l));
  const body = lines.slice(at + 1);
  const from = body.findIndex((l) => /^\s*(Background:|Rule:|Scenario|Example|@)/.test(l));
  return [...lines.slice(0, at), ...(from >= 0 ? body.slice(from) : [])].join("\n").trim();
}

const sentences = (text: string) => text.split(/(?<=[.:;])\s+/).map((s) => s.toLowerCase());

/** The reasons a child shows "Not in the factory", each as the key words a sentence giving it holds. */
const REASONS: { name: string; words: RegExp[] }[] = [
  { name: "no poll has listed it yet", words: [/\bno poll\b/, /\blisted\b/] },
  { name: "it's without the opt-in label because the owner took it off", words: [/\bopt-in label\b|\blabel\b/, /\bowner\b/, /\btook\b[^.]*\boff\b|\btaken\b[^.]*\boff\b|\bremoved\b/] },
  { name: "it's without the opt-in label because a split of a factory-filed item filed it unlabelled", words: [/\bsplit\b/, /\bfactory-filed\b/, /\bunlabelled\b|\bwithout the (opt-in )?label\b/] },
];

function gives(text: string, reason: { words: RegExp[] }): boolean {
  return sentences(text).some((s) => reason.words.every((w) => w.test(s)));
}

/** Reasons the narrative gave before this item, which spec §8 doesn't give. */
const STALE: { name: string; re: RegExp }[] = [
  { name: "nobody has put the opt-in label on it yet", re: /\b(nobody|no one|no-one)\b[^.]*\b(put|add|added)\b[^.]*\blabel\b/i },
  { name: "it waits for somebody to add the opt-in label", re: /\bwait(s|ing)?\b[^.]*\b(somebody|someone|the owner|a person|anyone)\b[^.]*\b(add|put|label)\b|\buntil (somebody|someone|the owner|a person)\b[^.]*\b(adds|puts)\b[^.]*\blabel\b/i },
];

function narrative(world: object): string {
  const n = ctx(world).narrative;
  assert.ok(n !== undefined, "no narrative was read");
  return n;
}

When("a reader reads the narrative of {string}", function (path: string) {
  ctx(this).narrative = narrativeOf(readFileSync(path, "utf8"));
});

Given("a reader has read the reasons spec §8 gives for showing a child as {string}", function (label: string) {
  const html = readFileSync(SPEC, "utf8");
  const start = html.search(/<h2><span class="n">08<\/span>/);
  assert.ok(start >= 0, "the spec has no §8");
  const end = html.indexOf("<h2", start + 1);
  const text = squash(html.slice(start, end < 0 ? undefined : end).replace(/<[^>]*>/g, " ").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'"));
  const at = text.indexOf(`"${label}" for a child the factory doesn't hold:`);
  assert.ok(at >= 0, `spec §8 gives no reasons for "${label}"`);
  const after = text.slice(at).replace(/^[^:]*:\s*/, "");
  const sentence = after.slice(0, after.indexOf("."));
  // "no poll has listed it yet, or it's without the opt-in label, because the owner took it off or a split of ... filed it unlabelled"
  const reasons = sentence.split(/,?\s+or\s+|,\s+because\s+/).map((s) => s.trim()).filter((s) => s && !/^it's without the opt-in label$/.test(s));
  for (const r of REASONS) assert.ok(gives(sentence, r), `spec §8 doesn't give "${r.name}": ${sentence}`);
  assert.equal(reasons.length, REASONS.length, `spec §8 gives other reasons than these: ${JSON.stringify(reasons)}`);
  ctx(this).specReasons = reasons;
});

Then("the narrative says a child shows {string} when no poll has listed it yet", function (_label: string) {
  assert.ok(gives(narrative(this), REASONS[0]), `the narrative doesn't give "${REASONS[0].name}": ${narrative(this)}`);
});

Then("the narrative says a child shows {string} when it's without the opt-in label because the owner took it off", function (_label: string) {
  assert.ok(gives(narrative(this), REASONS[1]), `the narrative doesn't give "${REASONS[1].name}": ${narrative(this)}`);
});

Then("the narrative says a child shows {string} when it's without the opt-in label because a split of a factory-filed item filed it unlabelled", function (_label: string) {
  assert.ok(gives(narrative(this), REASONS[2]), `the narrative doesn't give "${REASONS[2].name}": ${narrative(this)}`);
});

Then("the narrative gives each of those reasons", function () {
  assert.ok(ctx(this).specReasons, "spec §8's reasons weren't read");
  const missing = REASONS.filter((r) => !gives(narrative(this), r)).map((r) => r.name);
  assert.deepEqual(missing, [], `the narrative doesn't give: ${missing.join("; ")}: ${narrative(this)}`);
});

Then("the narrative gives no reason for {string} that spec §8 doesn't give", function (_label: string) {
  const found = STALE.filter((s) => s.re.test(narrative(this))).map((s) => s.name);
  assert.deepEqual(found, [], `the narrative gives reasons spec §8 doesn't: ${found.join("; ")}`);
});

Then("the narrative doesn't say a child is {string} because nobody has put the opt-in label on it yet", function (_label: string) {
  assert.ok(!STALE[0].re.test(narrative(this)), `the narrative says a child waits for nobody to put the label on it: ${narrative(this)}`);
});

Then("the narrative doesn't say a child waits for somebody to add the opt-in label", function () {
  const n = narrative(this);
  assert.ok(!STALE[1].re.test(n) && !STALE[0].re.test(n), `the narrative says a child waits for somebody to add the label: ${n}`);
});

Then("the narrative still says a child the factory holds shows its factory state", function () {
  assert.ok(/a child the factory holds shows its factory state/i.test(narrative(this)), `the narrative no longer says so: ${narrative(this)}`);
});

// ---- comparing PBI 227's feature file with its version before this item ----

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function gitError(e: unknown): string {
  const stderr = (e as { stderr?: string | Buffer }).stderr;
  return String(stderr ?? (e as Error).message ?? e).trim();
}

// CI's checkout is a depth-1 clone: its one commit looks as if it added every file, and it has no
// parent. Fetch the full history before looking for the commit that added this item's feature file.
function ensureFullHistory(): void {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "true") return;
  try {
    git("fetch", "--unshallow", "--quiet");
  } catch (e) {
    assert.fail(`this clone is shallow and git couldn't fetch the history this comparison needs: ${gitError(e)}`);
  }
}

function commitBeforeThisItem(): string {
  ensureFullHistory();
  const added = git("log", "--diff-filter=A", "--format=%H", "--", THIS_FEATURE).trim().split("\n").filter(Boolean).at(-1);
  assert.ok(added, `git has no commit that added ${THIS_FEATURE}`);
  try {
    return git("rev-parse", "--verify", "--quiet", `${added}^`).trim();
  } catch {
    assert.fail(`git has no parent of ${added}, the commit that added ${THIS_FEATURE}, so there's no version before this item to compare with`);
  }
}

When("a reader compares {string} with its last version before this item", function (path: string) {
  const parent = commitBeforeThisItem();
  const k = ctx(this);
  k.before = git("show", `${parent}:${path}`);
  k.now = readFileSync(path, "utf8");
});

function compared(world: object): { now: string; before: string } {
  const k = ctx(world);
  assert.ok(k.now !== undefined && k.before !== undefined, "the file wasn't compared");
  return { now: k.now, before: k.before };
}

Then("its narrative differs from that version", function () {
  const { now, before } = compared(this);
  assert.notEqual(narrativeOf(now), narrativeOf(before), "the narrative is as it was before this item");
});

Then("its tag, Background, rules and scenarios are as they were in that version", function () {
  const { now, before } = compared(this);
  assert.equal(restOf(now), restOf(before), "more than the narrative changed");
  const title = (t: string) => t.split("\n").find((l) => /^\s*Feature:/.test(l));
  assert.equal(title(now), title(before), "the Feature: line changed");
});

// ---- Run detail and Floor over the real poller (PBI 227's) ----

Given("no poll has listed the children {string}, {string} and {string} since the factory filed them", long, async function (a: string, b: string, d: string) {
  const m = main(this);
  for (const child of [a, b, d]) {
    const n = issueNo(child);
    assert.ok(await m.c.fake.adapter.getItem(n), `child ${child} was never filed`);
    assert.equal(await stateOf(m.sourceId, n), null, `a poll has listed child ${child}`);
  }
});

Given("the owner has taken the label {string} off child {string} before any poll listed it", long, async function (label: string, child: string) {
  const m = main(this);
  const n = issueNo(child);
  assert.ok(await m.c.fake.adapter.getItem(n), `child ${child} was never filed`);
  assert.equal(await stateOf(m.sourceId, n), null, `a poll has already listed child ${child}`);
  await replaceItem(m.c, n, (fi) => ({ labels: fi.labels.filter((l) => l !== label) }));
});

Given("the parent issue is itself a child the factory filed for an earlier split", long, async function () {
  const c = ctx144(this);
  assert.ok(c.parentId, "the parent issue wasn't seeded");
  // The token a child's body carries when the factory filed it for a split (src/gate/file-split.ts's splitMarker).
  await replaceItem(c, c.parentId, (fi) => ({ body: `<!-- factory-split-0123456789abcdef-1 -->\n\n${fi.body}` }));
});

// Since PBI 153 the factory labels the children of a factory-filed item too, so a child filed unlabelled is one an
// earlier factory filed. The step leaves each child as such a filing left it: without the label, before any poll.
Given("children {string}, {string} and {string} were filed without the label {string}", long, async function (a: string, b: string, d: string, label: string) {
  const m = main(this);
  for (const child of [a, b, d]) {
    const n = issueNo(child);
    assert.ok(await m.c.fake.adapter.getItem(n), `child ${child} was never filed`);
    assert.equal(await stateOf(m.sourceId, n), null, `a poll has already listed child ${child}`);
    await replaceItem(m.c, n, (fi) => ({ labels: fi.labels.filter((l) => l !== label) }));
  }
});

Then("under {string}, children {string}, {string} and {string} each show {string}", function (_label: string, a: string, b: string, d: string, text: string) {
  const kids = detailChildren(this);
  for (const child of [a, b, d]) {
    const kid = childIn(kids, child);
    assert.ok(kid.text.replace(child, "").includes(text), `child ${child} doesn't show "${text}": ${kid.text}`);
  }
});

const STATES: ItemState[] = [
  "Eligible", "NotReady", "Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "Accepted", "Done", "Failed", "Abandoned", "Split", "FeatureChangeRequest",
];

Then("under {string}, child {string} shows a factory state, not {string}", function (_label: string, child: string, text: string) {
  const kid = childIn(detailChildren(this), child);
  const rest = kid.text.replace(child, "");
  assert.ok(!rest.includes(text), `child ${child} shows "${text}": ${kid.text}`);
  assert.ok(STATES.some((s) => hasWord(rest, s)), `child ${child} shows no factory state: ${kid.text}`);
});

Then("Floor shows {string} as {string}", function (child: string, part: string) {
  const { title } = named(child);
  const r = floorRow(this, title);
  assert.ok(r, `Floor doesn't show ${child}`);
  assert.ok(r.text.replace(/\s+/g, " ").includes(part), `${child} on Floor doesn't show "${part}": ${r.text}`);
});

// ---- the SPA's Run detail (PBI 279's) ----

Given("item {string} was split into {string}, which is Queued, and {string}, which the factory doesn't hold", function (label: string, a: string, b: string) {
  splitParent(this, label, [[a, "Queued"], [b, null]]);
});

When("a viewer opens its Run detail in the SPA", long, async function () {
  await openSpa(this, "item");
});

Then("under {string} Run detail lists {string} as {string} and {string} as {string}", function (where: string, a: string, as: string, b: string, bs: string) {
  splitIn(section(itemRoot(this), where), [[a, as], [b, bs]]);
});
