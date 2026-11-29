// Step definitions for features/pbi-335-closing-spaced-fence-docs.feature.
//
// The @ac-1 and @ac-2 scenarios read the repo's own spec and Phase 0 plan:
// - Spec row 7 is the <tr> of §6's table (the <section> whose <h2> starts with <span class="n">06</span>) whose first
//   cell is <td class="num">7</td>, with its tags stripped and its whitespace collapsed.
// - The plan's open-pr row is the "| open-pr |" line of Task 14's stage table, and the "PR body chatter" entry is the
//   "- **PR body chatter" bullet of Task 14's test list, up to the next bullet at the same depth.
// The text is read sentence by sentence, and a claim counts when it sits in one sentence or two in a row, so the
// docs can phrase it their own way.
//
// The @ac-3 scenarios are PBI 216's, PBI 152's and PBI 18's steps, plus the finding check below, which reads the
// open-pr attempt's report the fake control plane recorded, as PBI 291's checks do.
import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";

const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
const PLAN = "docs/superpowers/plans/2026-11-05-phase-0-walking-skeleton.md";

type Ctx = { name?: string; read?: string };
const ctx = (world: object): Ctx => ((world as { pbi335?: Ctx }).pbi335 ??= {});

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

function specRow7(): string {
  const html = read(SPEC);
  const start = html.indexOf('<span class="n">06</span>');
  assert.ok(start >= 0, "the spec has no §6");
  const end = html.indexOf('<span class="n">07</span>', start);
  const section = html.slice(start, end < 0 ? undefined : end);
  const row = /<tr>\s*<td class="num">7<\/td>([\s\S]*?)<\/tr>/.exec(section);
  assert.ok(row, "§6's table has no row 7");
  return collapse(row[1].replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
}

function task14(): string {
  const text = read(PLAN);
  const start = text.indexOf("### Task 14:");
  assert.ok(start >= 0, "the plan has no Task 14");
  const next = text.indexOf("\n### Task ", start + 1);
  return text.slice(start, next < 0 ? undefined : next);
}

function planOpenPrRow(): string {
  const row = task14().split("\n").find((l) => l.startsWith("| open-pr |"));
  assert.ok(row, "Task 14's stage table has no open-pr row");
  return collapse(row);
}

function chatterEntry(): string {
  const lines = task14().split("\n");
  const at = lines.findIndex((l) => /^\s*- \*\*PR body chatter\b/.test(l));
  assert.ok(at >= 0, `Task 14's test list has no "PR body chatter" entry`);
  const depth = lines[at].indexOf("-");
  const out = [lines[at]];
  for (const l of lines.slice(at + 1)) {
    const d = l.search(/\S/);
    if (d >= 0 && d <= depth) break;
    out.push(l);
  }
  return collapse(out.join("\n"));
}

/** Each sentence, and each pair of sentences in a row. */
function windows(text: string): string[] {
  const s = text.split(/(?<=[.!?])\s+(?=[A-Z`(])/);
  return [...s, ...s.slice(1).map((x, i) => `${s[i]} ${x}`)];
}

/** A fence-only line spaced as a closing fence: text right before it and a blank line, or nothing, after it. */
const CLOSING = /spaced as a closing fence|text right before it and a blank line(?:,? or nothing,?)? after it/i;
/** A fence spaced as an opening fence: a blank line, or nothing, before it and text right after it. */
const OPENING = /spaced as an opening fence|blank line(?:,? or nothing,?)? before it and text right after it/i;
/** The line closes the wrapper only when its bare block ends at an opening-spaced fence, in one sentence. */
const ONLY_WHEN =
  /\b(?:only (?:when|if)|unless)\b[^.]*\bbare (?:code )?block\b[^.]*\bends?\b[^.]*(?:spaced as an opening fence|blank line(?:,? or nothing,?)? before it and text right after it)/i;
const CLOSES = /\bclos(?:es|ing) the wrapper\b/i;
const NO_HEADING = /\b(?:no|without an?)\b[^.]*\bheading\b/i;
/** The bare block's end is a fence spaced some other way than as an opening fence. */
const OTHER =
  /\bspaced (?:any )?other(?:wise| ways?)\b|\bany other (?:way|spacing)\b|\b(?:not|isn't|is not) spaced as an opening fence\b|\bany other spacing\b/i;
const NOT_CLEAR = /not clear where the PR body ends|can't tell where the (?:PR )?body ends|doesn't show where the (?:PR )?body ends/i;

const text = (world: object, what: string): string => {
  const c = ctx(world);
  assert.ok(c.read !== undefined, `nothing was read before checking ${what}`);
  return c.read;
};

When("the owner reads row 7, the Open PR stage, of the design spec's §6 table", function () {
  const c = ctx(this);
  c.name = "spec §6 row 7";
  c.read = specRow7();
});

When("the owner reads the open-pr row of the Phase 0 plan's Task 14 stage table", function () {
  const c = ctx(this);
  c.name = "the plan's open-pr row";
  c.read = planOpenPrRow();
});

When("the owner reads the {string} entry of the Phase 0 plan's Task 14 test list", function (entry: string) {
  assert.equal(entry, "PR body chatter");
  const c = ctx(this);
  c.name = "the plan's \"PR body chatter\" entry";
  c.read = chatterEntry();
});

Then(
  "the row says that, with no {string} heading after it, a fence-only line spaced as a closing fence closes the wrapper only when the bare code block it would open ends at a fence spaced as an opening fence",
  function (heading: string) {
    assert.equal(heading, "## ");
    const t = text(this, "the row");
    const hit = windows(t).some((w) => CLOSING.test(w) && CLOSES.test(w) && ONLY_WHEN.test(w) && NO_HEADING.test(w));
    assert.ok(
      hit,
      `${ctx(this).name} doesn't say that, with no "## " heading after it, a closing-spaced fence-only line closes the wrapper only when its bare block ends at a fence spaced as an opening fence:\n${t}`,
    );
  },
);

Then(
  "the row says that a fence-only line spaced as a closing fence, whose bare code block ends at a fence spaced any other way, gives the finding that it's not clear where the PR body ends",
  function () {
    const t = text(this, "the row");
    const hit = windows(t).some((w) => CLOSING.test(w) && OTHER.test(w) && NOT_CLEAR.test(w));
    assert.ok(
      hit,
      `${ctx(this).name} doesn't say that a closing-spaced fence-only line whose bare block ends at a fence spaced any other way gives the "not clear where the PR body ends" finding:\n${t}`,
    );
  },
);

Then(
  "the row doesn't say that a fence-only line spaced as a closing fence closes the wrapper whatever its bare code block ends at",
  function () {
    const t = text(this, "the row");
    // The closing-spaced line is what closes the wrapper, and nothing after that in the sentence sets a condition.
    const always =
      /(?:spaced as a closing fence|text right before it and a blank line(?:,? or nothing,?)? after it),?\s+(?:always\s+)?closes the wrapper\b(?![^.]*\b(?:only (?:when|if)|unless)\b)/i;
    const bad = t.split(/(?<=[.!?])\s+(?=[A-Z`(])/).filter((x) => always.test(x));
    assert.deepEqual(bad, [], `${ctx(this).name} still says a closing-spaced fence-only line closes the wrapper, with no condition on where its bare block ends`);
  },
);

Then(
  "the entry says a fence-only line spaced as a closing fence, with no {string} heading after it, whose bare code block ends at a fence not spaced as an opening fence, gives the finding that it's not clear where the PR body ends",
  function (heading: string) {
    assert.equal(heading, "## ");
    const t = text(this, "the entry");
    const hit = windows(t).some(
      (w) => CLOSING.test(w) && NO_HEADING.test(w) && /\bbare (?:code )?block\b[^.]*\bends?\b/i.test(w) && OTHER.test(w) && NOT_CLEAR.test(w),
    );
    assert.ok(
      hit,
      `${ctx(this).name} doesn't name the case of a closing-spaced fence-only line, with no "## " heading after it, whose bare block ends at a fence not spaced as an opening fence:\n${t}`,
    );
  },
);

// ---- @ac-3: the reply ----

function ran(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  assert.equal(w.pbi18.error, null, `the cell failed: ${w.pbi18.error instanceof Error ? w.pbi18.error.stack : String(w.pbi18.error)}`);
  return w.pbi18;
}

Then("that attempt's finding says it's not clear where the PR body ends", function () {
  const r = ran(this)
    .calls.filter((x) => x.route === "/stage" && x.body.stageId === "open-pr")
    .map((x) => x.body as Record<string, unknown>)
    .filter((s) => s.attempt === 1 && s.status !== "started")
    .at(-1);
  assert.ok(r, "open-pr attempt 1 never ended");
  const message = String(r.message ?? "");
  assert.match(message, /not clear where the PR body ends/i, `open-pr's first attempt's message doesn't say it's not clear where the PR body ends: ${message}`);
});
