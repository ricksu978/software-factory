// Step definitions for features/pbi-441-safety-states-readiness-flag-rule.feature.
//
// The scenarios read the repo's own design spec. §6 is the text from <span class="n">06</span> to the next section's
// number, and §9 the text from <span class="n">09</span> to <span class="n">10</span>, with tags stripped, entities
// decoded and whitespace collapsed. The "Untrusted item text" bullet is the <li> that starts with
// <b>Untrusted item text.</b>, up to its </li>.
//
// The text is read sentence by sentence, and a claim counts when it sits in one sentence or two in a row, so the spec
// can phrase it its own way. The flag rule counts when the window says the check or gate flags, names credentials, CI
// changes and access outside the repo, and says it means what building the item needs. §9 points to §6 for the stand-in
// rule when a window that names §6 is about the readiness flag or stand-ins.
//
// The @ac-3 scenario runs the repo's own scripts/prose-lint.mjs on the spec, as CI does.
import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";

type Ctx = {
  /** What the owner read, by name, as plain text. */
  read: Map<string, string>;
  lint?: { status: number | null; stdout: string; stderr: string };
};
const ctx = (world: object): Ctx => ((world as { pbi441?: Ctx }).pbi441 ??= { read: new Map() });

const spec = () => readFileSync(join(process.cwd(), SPEC), "utf8");
const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&sect;/g, "§")
    .replace(/&rsquo;|&#8217;/g, "’")
    .replace(/&amp;/g, "&")
    .replace(/’/g, "'")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:)])/g, "$1")
    .trim();

/** The HTML of section `n` of the spec, from its number to the next one's. */
function section(n: number): string {
  const html = spec();
  const tag = (k: number) => `<span class="n">${String(k).padStart(2, "0")}</span>`;
  const start = html.indexOf(tag(n));
  assert.ok(start >= 0, `the spec has no §${n}`);
  const end = html.indexOf(tag(n + 1), start);
  return html.slice(start, end < 0 ? undefined : end);
}

function untrustedBullet(): string {
  const s = section(9);
  const m = /<li>\s*<b>Untrusted item text\.<\/b>([\s\S]*?)<\/li>/.exec(s);
  assert.ok(m, `§9 has no "Untrusted item text" bullet`);
  return plain(m[1]);
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z`(§"])/).map((s) => s.trim()).filter(Boolean);
}

/** Each sentence, and each pair of sentences in a row. */
function windows(text: string): string[] {
  const s = sentences(text);
  return [...s, ...s.slice(1).map((x, i) => `${s[i]} ${x}`)];
}

const FLAGS = /\bflag(s|ged)?\b/i;
const CHECK = /\breadiness (gate|check)\b/i;
const CREDENTIALS = /\bcredentials?\b/i;
const CI = /\bCI changes?\b/i;
const OUTSIDE = /\baccess outside the (item's )?repo\b/i;
const BUILD_NEEDS = /\bbuilding (the|an|that) item needs\b|\b(needs?|needed) (them |it )?to build (or test )?the item\b|\bonly when building the item needs\b/i;
const ONCE_IT_RUNS = /\bonce it runs\b/i;
const OTHER_REPOS = /\bother repos\b/i;
const NOT_FLAGGED = /\b(isn't|is not|aren't|are not|not|never) flagged\b|\bno flag\b|\bisn't a flag\b|\bnot a flag\b/i;
const STAND_INS = /\bstand-ins?\b/i;
const POINTS_TO_6 = /§\s?6\b/;

const all = (s: string, ...p: RegExp[]) => p.every((r) => r.test(s));
const statesRule = (s: string) => all(s, FLAGS, CHECK, CREDENTIALS, CI, OUTSIDE, BUILD_NEEDS);

function read(world: object, name: string): string {
  const t = ctx(world).read.get(name);
  assert.ok(t !== undefined, `the owner didn't read ${name}`);
  return t;
}

When("the owner reads the {string} bullet of the spec's §9, Safety", function (name: string) {
  assert.equal(name, "Untrusted item text", `this file reads only the "Untrusted item text" bullet, not "${name}"`);
  ctx(this).read.set("bullet", untrustedBullet());
});

When("the owner reads the readiness flag rule in the spec's §9, Safety, and in the spec's §6, SOP", function () {
  const c = ctx(this);
  c.read.set("§9", plain(section(9)));
  c.read.set("§6", plain(section(6)));
});

When("the owner reads the spec's §9, Safety", function () {
  ctx(this).read.set("§9", plain(section(9)));
});

Then("the bullet says the readiness gate flags credentials, CI changes or access outside the repo that building the item needs", function () {
  const text = read(this, "bullet");
  assert.ok(windows(text).some(statesRule),
    `the "Untrusted item text" bullet doesn't say the readiness gate flags credentials, CI changes or access outside the repo that building the item needs:\n${text}`);
});

Then("the bullet doesn't say the readiness gate flags items that ask for credentials, CI changes or access outside the repo without saying it means what building the item needs", function () {
  const text = read(this, "bullet");
  const s = sentences(text);
  // A sentence that has the gate or check flag credentials is loose when neither it nor the next sentence says it means
  // what building the item needs. One that says something isn't flagged makes no such claim.
  const loose = s.filter((x, i) =>
    CHECK.test(x) && FLAGS.test(x) && !NOT_FLAGGED.test(x) && CREDENTIALS.test(x) && !BUILD_NEEDS.test(x) && !BUILD_NEEDS.test(s[i + 1] ?? ""));
  assert.deepEqual(loose, [], "the bullet still says the readiness gate flags credentials, CI changes or outside access without saying it means what building the item needs");
});

Then("both say the readiness check flags credentials, CI changes or access outside the repo only when building the item needs them", function () {
  for (const name of ["§6", "§9"]) {
    const text = read(this, name);
    assert.ok(windows(text).some(statesRule),
      `${name} doesn't say the readiness check flags credentials, CI changes or access outside the repo only when building the item needs them`);
  }
});

Then("§9 either says a feature the item builds that handles credentials or other repos once it runs isn't flagged when the item's tests use stand-ins, or points to §6 for that rule", function () {
  const text = read(this, "§9");
  const w = windows(text);
  const says = w.some((s) => all(s, ONCE_IT_RUNS, CREDENTIALS, OTHER_REPOS, NOT_FLAGGED, STAND_INS));
  const points = w.some((s) => POINTS_TO_6.test(s) && (STAND_INS.test(s) || (FLAGS.test(s) && CHECK.test(s))));
  assert.ok(says || points,
    "§9 neither says a feature that handles credentials or other repos once it runs isn't flagged when the item's tests use stand-ins, nor points to §6 for that rule");
});

When("I run {string} on the spec", function (command: string) {
  assert.equal(command, "node scripts/prose-lint.mjs", `this file runs only the prose lint, not "${command}"`);
  const r = spawnSync(process.execPath, ["scripts/prose-lint.mjs", SPEC], { cwd: process.cwd(), encoding: "utf8" });
  ctx(this).lint = { status: r.status, stdout: r.stdout, stderr: r.stderr };
});

Then("the lint passes with no findings", function () {
  const lint = ctx(this).lint;
  assert.ok(lint, "the lint didn't run");
  assert.equal(lint.status, 0, `the prose lint failed on the spec:\n${lint.stderr}${lint.stdout}`);
  assert.equal(lint.stderr.trim(), "", `the prose lint reported findings:\n${lint.stderr}`);
});
