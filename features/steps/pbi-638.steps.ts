// Step definitions for features/pbi-638-green-and-address-copy-approved-spec-wording.feature.
//
// Every scenario runs the engine through PBI 18's harness ("a run for item 482 whose scenarios were signed off",
// "the cell runs" and runTheCell), with PBI 128's fake repo host, PR reviewer and PR addresser, which "CI passes on
// every commit unless a scenario says otherwise" puts on the run. On top of them:
//
// - "Item 482's body has a <heading> section with these entries" gives the cell's context an `itemBody` (the field
//   src/cell/engine.ts's CellContext names): a lead line, then the section, one `### <heading>` per row with its
//   Before and its After as `**Before**` / `**After**` followed by a `> ` quote line, as an item writes them
//   (src/gate/rule-changes.ts). "Has no ... section" gives a body with only the lead line.
// - "The design spec on the run's branch has section §N reading <text>" writes the design spec, at SPEC_PATH, on the
//   run's branch: one `<section>` per section a step named, in order, each an `<h2><span class="n">NN</span>` heading
//   and the text as one HTML paragraph, its `&`, `<` and `>` escaped. "Written as this HTML" puts the HTML given as the
//   section's body instead. "The file <path> on the run's branch reads <text>" writes that file. Each is committed and
//   pushed on the item's branch, and the claim starts from there.
// - "The run resumes at address with PR 57 open" moves the run to address with PBI 128's PR 57, and "a trusted review
//   comment waits on PR 57" opens a trusted person's thread on it, in the cell's trusted comments as the control plane
//   hands them, which the PR addresser fixes with a commit.
// - "The cell runs from green" is a claim from green with Red passed in an earlier claim, ended by a drain once Green
//   passes. "The cell runs self-review" is PBI 741's claim from self-review. "The Green that follows a CI failure" runs
//   on PBI 550's harness, which this file's Before puts the scenario on, with a Definition of Done line naming the CI
//   check "ci" so Green's gate ends its claim on running CI.
//
// What the Thens read, by the headings src/cell/approved-text.ts names:
// - "Green's brief" is the prompt of Green's agent's last call (not the judge's, nor the Definition of Done check's),
//   and "the PR addresser's brief" the prompt of the PR addresser's last call. "The self-reviewer's brief" is its first
//   call's prompt for what it names, and every call's for what it doesn't.
// - The approved-text block opens at a line that is APPROVED_TEXT_HEADING, the missing-text block at a line that is
//   MISSING_TEXT_HEADING. Each runs to the next heading of level one or two, or the brief's end. An entry in a block
//   opens at a line `### <label>` (backticks aside) and runs to the next `###` line or the block's end.
// - A brief "holds, under the label L, the text T character for character" when its approved-text block's entry L
//   holds T exactly. "Holds no approved-text block" when no line of it is APPROVED_TEXT_HEADING.
// - A brief "names L as missing approved text" when its missing-text block has an entry L, and "names no missing
//   approved text" when it has no missing-text block with an entry. The self-reviewer's brief "holds the text T" when
//   its missing-text block holds T, and "asks for a finding" on L when it names L and a sentence of the block says
//   "finding".
// - Saying is one sentence (or line) of the brief: "owner-approved" with "word for word" and "reword"; "owner-approved"
//   with "report" and "as written"; and, in the missing-text block, "main", "keep", "newer", "sentence" and "approv".
import { Before, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { APPROVED_TEXT_HEADING, MISSING_TEXT_HEADING } from "../../src/cell/approved-text.ts";
import { SPEC_PATH } from "../../src/gate/rule-changes.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { enter550, m389 } from "./pbi-550.steps.ts";
import { selfReviewerFindingRounds } from "./pbi-741.steps.ts";
import { claimFromGreen, isPbi858 } from "./pbi-858.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const REPO = "acme/app";
const PR = 57;
const PERSON = "owner";
const ADDRESSER = "factory-pr-addresser";
const SELF_REVIEWER = "factory-self-reviewer";
const LONG = { timeout: 180_000 };
const GREEN_AFTER_CI = "the next claim's cell runs from green";
const LEAD = "Item 482 asks for it.";

type Mine = { sections: Map<number, string> };

function mine(world: object): Mine {
  const w = world as { pbi638?: Mine };
  w.pbi638 ??= { sections: new Map() };
  return w.pbi638;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

Before({ tags: "@pbi-638" }, function ({ pickle }) {
  // The Green that follows a CI failure runs on PBI 550's harness, with Green's gate reading CI on the check "ci".
  if (pickle.steps.some((s) => s.text === GREEN_AFTER_CI)) {
    enter550(this);
    const p = m389(this);
    p.bddRun = "npm run bdd";
    p.test = "npm test";
    p.lint = "npm run lint";
    p.lines.set(1, "Tests pass. `run: npm test` `ci: ci`");
  }
});

// ---- the item's body ----

function setBody(world: object, body: string): void {
  const c = cell(world);
  c.context = { ...c.context, itemBody: body };
}

function entry(heading: string, before: string | null, after: string): string[] {
  return [`### ${heading}`, ...(before === null ? [] : ["**Before**", `> ${before}`, ""]), "**After**", `> ${after}`, ""];
}

Given("item {int}'s body has a {string} section with these entries:", function (_item: number, heading: string, table: DataTable) {
  const rows = table.hashes();
  setBody(this, [LEAD, "", heading, "", ...rows.flatMap((r) => entry(r.heading!.trim(), r.before!.trim(), r.after!.trim()))].join("\n"));
});

Given("item {int}'s body has no {string} section", function (_item: number, _heading: string) {
  setBody(this, `${LEAD}\n`);
});

Given("item {int}'s body has a {string} section with a {string} heading and the After quote {string}", function (_item: number, section: string, heading: string, after: string) {
  setBody(this, [LEAD, "", section, "", heading, "**After**", `> ${after}`, ""].join("\n"));
});

// ---- the run's branch ----

function commitOnBranch(world: object, path: string, text: string): void {
  const c = cell(world);
  mkdirSync(dirname(join(c.dir, path)), { recursive: true });
  writeFileSync(join(c.dir, path), text);
  git(c.dir, "add", "--", path);
  git(c.dir, "commit", "-q", "-m", `Write ${path}`);
  git(c.dir, "push", "-q", "origin", BRANCH);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
}

function writeSpec(world: object): void {
  const m = mine(world);
  const parts = [...m.sections.entries()].sort(([a], [b]) => a - b).map(([n, html]) =>
    `<section id="s${n}">\n<h2><span class="n">${String(n).padStart(2, "0")}</span> Section ${n}</h2>\n${html}\n</section>`);
  commitOnBranch(world, SPEC_PATH, ["<!doctype html>", "<html><body>", "<h1>Software factory</h1>", ...parts, "</body></html>", ""].join("\n"));
}

Given("the design spec on the run's branch has section §{int} reading {string}", function (n: number, text: string) {
  mine(this).sections.set(n, `<p>${escape(text)}</p>`);
  writeSpec(this);
});

Given("the design spec on the run's branch has section §{int} written as this HTML:", function (n: number, html: string) {
  mine(this).sections.set(n, html);
  writeSpec(this);
});

Given("the file {string} on the run's branch reads {string}", function (path: string, text: string) {
  commitOnBranch(this, path, `# ${path}\n\n${text}\n`);
});

// ---- address ----

Given("the run resumes at address with PR {int} open", function (pr: number) {
  assert.equal(pr, PR, `PBI 128's repo host holds PR ${PR}`);
  const c = cell(this);
  pr128(this);
  c.nextStage = "address";
  c.prNumber = PR;
  c.context = { ...c.context, stageAttempts: { red: 1, green: 1, "self-review": 1, "open-pr": 1, "pr-review": 1 } };
});

Given("a trusted review comment waits on PR {int}", function (pr: number) {
  assert.equal(pr, PR, `PBI 128's repo host holds PR ${PR}`);
  const c = cell(this);
  const p = pr128(this);
  const threadId = `PT-${p.personThreads.length + 1}`;
  const body = "Name the lease length in the README.";
  const key = `${REPO}#${PR}`;
  const list = p.host.reviewComments.get(key) ?? [];
  list.push({ threadId, path: "app.txt", line: 1, author: PERSON, body, submittedAt: new Date(Date.parse("2026-12-20T08:00:00Z")).toISOString() });
  p.host.reviewComments.set(key, list);
  p.personThreads.push({ threadId, body });
  p.fixPersonEachTime.add(body);
  const trustedComments = [...((c.context?.trustedComments as unknown[]) ?? []), { threadId, path: "app.txt", line: 1, author: PERSON, body }];
  c.context = { ...c.context, trustedComments };
});

// ---- green ----

/** Sets a drain once `stageId` passes, so the claim hands the run back at the boundary after it. */
function drainAfter(c: CellCtx, stageId: string): void {
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {} });
      const drain = c.calls.some((x) => x.route === "/stage" && x.body.stageId === stageId && x.body.status === "passed");
      return { stop: false, ...(drain ? { restarting: true } : {}) };
    },
    async release() { c.calls.push({ route: "/release", body: {} }); },
  };
}

When("the cell runs from green", LONG, async function () {
  // #858's claim from green follows the earlier claims on PBI 550's harness.
  if (isPbi858(this)) return claimFromGreen(this);
  const c = cell(this);
  pr128(this);
  c.nextStage = "green";
  c.context = { ...c.context, stageAttempts: { red: 1 } };
  // Red ran in an earlier claim, and left its report where the bdd run reads it.
  writeFileSync(join(c.fixtures, "run.ndjson"), "");
  drainAfter(c, "green");
  await runTheCell(this);
});

// ---- self-review ----

Given("the self-reviewer answers {string} on its first round", function (answer: string) {
  assert.equal(answer, "APPROVED", "the scripted self-reviewer answers APPROVED or reports findings");
  selfReviewerFindingRounds(this, 0);
});

Given("the self-reviewer reports a finding on every round", function () {
  selfReviewerFindingRounds(this, 1_000);
});

function selfReviewEnds(c: CellCtx): string[] {
  return c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "self-review" && x.body.status !== "started").map((x) => String(x.body.status));
}

Then("self-review passed", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  const ends = selfReviewEnds(c);
  assert.ok(ends.includes("passed"), `self-review didn't pass: its attempts ended ${JSON.stringify(ends)}`);
});

Then("self-review failed", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  const ends = selfReviewEnds(c);
  assert.ok(ends.length > 0, "no self-review attempt ended");
  assert.ok(!ends.includes("passed"), `self-review passed: its attempts ended ${JSON.stringify(ends)}`);
  assert.ok(ends.includes("failed"), `no self-review attempt failed: its attempts ended ${JSON.stringify(ends)}`);
});

// ---- the briefs ----

const isGreensOwn = (a: { stage: string; agent?: string; mode: string; prompt: string }) =>
  a.stage === "green" && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done");

function greensBrief(world: object): string {
  const c = cell(world);
  const brief = c.agentCalls.filter(isGreensOwn).at(-1)?.prompt;
  assert.ok(brief !== undefined, `Green's agent never ran${c.error ? `: ${String(c.error)}` : ""}`);
  return brief;
}

function addressersBrief(world: object): string {
  const c = cell(world);
  const own = c.agentCalls.filter((a) => a.agent === ADDRESSER).map((a) => a.prompt);
  const scripted = pr128(world).agentCalls.filter((a) => a.agent === ADDRESSER).map((a) => a.prompt);
  const brief = (scripted.length ? scripted : own).at(-1);
  assert.ok(brief !== undefined, `the PR addresser never ran${c.error ? `: ${String(c.error)}` : ""}`);
  return brief;
}

function selfReviewerBriefs(world: object): string[] {
  const c = cell(world);
  const briefs = c.agentCalls.filter((a) => a.agent === SELF_REVIEWER).map((a) => a.prompt);
  assert.ok(briefs.length > 0, `the self-reviewer never ran${c.error ? `: ${String(c.error)}` : ""}`);
  return briefs;
}

const BRIEF: Record<string, (w: object) => string> = {
  "Green's": greensBrief,
  "the PR addresser's": addressersBrief,
};

/** The block that opens at the line `heading`, up to the next heading of level one or two, or null when there's none. */
function block(prompt: string, heading: string): string[] | null {
  const lines = prompt.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/** A block's entries, by label, each its lines joined. */
function entries(lines: string[] | null): Map<string, string> {
  const out = new Map<string, string>();
  let label: string | null = null;
  let body: string[] = [];
  const flush = () => { if (label !== null) out.set(label, body.join("\n")); };
  for (const l of lines ?? []) {
    const h = /^###\s+(.+?)\s*$/.exec(l);
    if (h) {
      flush();
      label = h[1]!.replace(/`/g, "").trim();
      body = [];
    } else if (label !== null) body.push(l);
  }
  flush();
  return out;
}

function approvedEntry(prompt: string, who: string, label: string): string {
  const block_ = block(prompt, APPROVED_TEXT_HEADING);
  assert.ok(block_, `${who} brief holds no approved-text block (no line "${APPROVED_TEXT_HEADING}"). It reads:\n${prompt}`);
  const all = entries(block_);
  const e = all.get(label);
  assert.ok(e !== undefined, `${who} brief's approved-text block has no entry "### ${label}", only ${JSON.stringify([...all.keys()])}. It reads:\n${prompt}`);
  return e;
}

Then(/^(Green's|the PR addresser's) brief holds, under the label "([^"]+)", the text "(.+)" character for character$/, function (whose: string, label: string, text: string) {
  const prompt = BRIEF[whose]!(this);
  const e = approvedEntry(prompt, whose, label);
  assert.ok(e.includes(text), `${whose} brief doesn't hold, under the label "${label}", the text "${text}" character for character. The entry reads:\n${e}`);
});

Then(/^(Green's|the PR addresser's) brief doesn't hold, under the label "([^"]+)", the text "(.+)"$/, function (whose: string, label: string, text: string) {
  const prompt = BRIEF[whose]!(this);
  const e = approvedEntry(prompt, whose, label);
  assert.ok(!e.includes(text), `${whose} brief holds, under the label "${label}", the text "${text}". The entry reads:\n${e}`);
});

Then(/^(Green's|the PR addresser's) brief holds no approved-text block$/, function (whose: string) {
  const prompt = BRIEF[whose]!(this);
  assert.equal(block(prompt, APPROVED_TEXT_HEADING), null, `${whose} brief holds an approved-text block. It reads:\n${prompt}`);
});

function says(prompt: string, who: string, what: string, ...patterns: RegExp[]): void {
  assert.ok(sentences(prompt).some((s) => patterns.every((p) => p.test(s))), `${who} doesn't say ${what}. It reads:\n${prompt}`);
}

const OWNER_APPROVED = /\bowner-approved\b/i;

Then(/^(Green's|the PR addresser's) brief says owner-approved text must be used word for word, not reworded$/, function (whose: string) {
  says(BRIEF[whose]!(this), `${whose} brief`, "owner-approved text must be used word for word, not reworded", OWNER_APPROVED, /\bword for word\b/i, /\breword/i);
});

Then(/^(Green's|the PR addresser's) brief says to report it when owner-approved text can't be used as written$/, function (whose: string) {
  says(BRIEF[whose]!(this), `${whose} brief`, "to report it when owner-approved text can't be used as written", OWNER_APPROVED, /\breport/i, /\bas written\b/i);
});

// ---- missing approved text ----

function missing(prompt: string): Map<string, string> {
  return entries(block(prompt, MISSING_TEXT_HEADING));
}

function missingBlock(prompt: string, who: string, label: string): string[] {
  const lines = block(prompt, MISSING_TEXT_HEADING);
  const all = entries(lines);
  assert.ok(lines && all.has(label), `${who} doesn't name "${label}" as missing approved text (under "${MISSING_TEXT_HEADING}", an entry "### ${label}"); it names ${JSON.stringify([...all.keys()])}. It reads:\n${prompt}`);
  return lines;
}

const MISSING_BRIEF: Record<string, (w: object) => string[]> = {
  "self-reviewer's": selfReviewerBriefs,
  "PR addresser's": (w) => [addressersBrief(w)],
};

Then(/^the (self-reviewer's|PR addresser's) brief names "([^"]+)" as missing approved text$/, function (whose: string, label: string) {
  missingBlock(MISSING_BRIEF[whose]!(this)[0]!, `the ${whose} brief`, label);
});

Then(/^the (self-reviewer's|PR addresser's) brief doesn't name "([^"]+)" as missing approved text$/, function (whose: string, label: string) {
  for (const b of MISSING_BRIEF[whose]!(this)) {
    assert.ok(!missing(b).has(label), `the ${whose} brief names "${label}" as missing approved text. It reads:\n${b}`);
  }
});

Then("the self-reviewer's brief names no missing approved text", function () {
  for (const b of selfReviewerBriefs(this)) {
    const all = missing(b);
    assert.equal(all.size, 0, `the self-reviewer's brief names ${JSON.stringify([...all.keys()])} as missing approved text. It reads:\n${b}`);
  }
});

Then("the self-reviewer's brief holds the text {string}", function (text: string) {
  const b = selfReviewerBriefs(this)[0]!;
  const lines = block(b, MISSING_TEXT_HEADING);
  assert.ok(lines, `the self-reviewer's brief has no "${MISSING_TEXT_HEADING}" block. It reads:\n${b}`);
  assert.ok(lines.join("\n").includes(text), `the self-reviewer's brief doesn't hold the text "${text}" in its missing approved text. It reads:\n${b}`);
});

Then("the self-reviewer's brief asks for a finding on the missing approved text for {string}", function (label: string) {
  const b = selfReviewerBriefs(this)[0]!;
  const lines = missingBlock(b, "the self-reviewer's brief", label);
  says(lines.join("\n"), "the self-reviewer's brief", `to give a finding on the missing approved text for "${label}"`, /\bfindings?\b/i);
});

Then(/^the (self-reviewer's|PR addresser's) brief says the branch keeps main's newer words where main changed the same sentence after the approval$/, function (whose: string) {
  const b = MISSING_BRIEF[whose]!(this)[0]!;
  const lines = block(b, MISSING_TEXT_HEADING);
  assert.ok(lines, `the ${whose} brief has no "${MISSING_TEXT_HEADING}" block. It reads:\n${b}`);
  says(lines.join("\n"), `the ${whose} brief`, "the branch keeps main's newer words where main changed the same sentence after the approval",
    /\bmain\b/, /\bkeep/i, /\bnewer\b/i, /\bsentence\b/i, /\bapprov/i);
});
