/**
 * #1202: the key of the reply file's line that gives the PR addresser's new summary for the PR's description,
 * `{"prSummary":"## Problem\n\n..."}`. The cell checks it as it checks Open PR's summary before it goes on the PR.
 */
export const NEW_SUMMARY_KEY = "prSummary";

/**
 * #1202: the key of the new summary's line that names the threads it answers, `{"prSummary":"...","threadIds":["PT-1"]}`.
 * Only those threads count as fixed by the summary alone, with no commit.
 */
export const SUMMARY_THREADS_KEY = "threadIds";

/** Whether `body` has a Markdown heading named `section`, at any level. */
export function hasSection(body: string, section: string): boolean {
  const want = section.trim().toLowerCase();
  return body.split(/\r?\n/).some((l) => {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(l.trim());
    return m !== null && m[1]!.trim().toLowerCase() === want;
  });
}

/** #1202: the line the factory's own parts of a PR's description start with. */
const REFS_LINE = /^Refs #\d+[ \t]*$/m;

/** #1202: a `Refs` line as a person may leave it, naming one item or more: `Refs #482`, `Refs #482, #490`. */
const ANY_REFS = /^Refs #\d+(?:[ \t]*,?[ \t]*(?:and[ \t]+)?#\d+)*[ \t]*$/;

/** #1202: the line prBody always writes right under its `Refs` line. */
const REVIEWED = /^Reviewed against .*$/;

/** #1202: the headings of the sections the factory writes itself, below the `Refs` line. */
const FACTORY_HEADINGS = /^## (Scenarios|Scenario notes for the person who merges|Definition of Done|Shadow risk tier)[ \t]*$/m;

/**
 * #1202: the line of `lines` the factory's own parts start at. It's the `Refs` line right above the last `Reviewed
 * against` line, which prBody writes next, so a `Refs` line inside the summary doesn't count. A person may have made
 * that line name more items, or deleted it, and then the `Reviewed against` line is where they start. Without a
 * `Reviewed against` line it's the last `Refs` line. -1 when there's none of these.
 */
function factoryStart(lines: string[]): number {
  const reviewed = lines.findLastIndex((l) => REVIEWED.test(l.trim()));
  if (reviewed < 0) return lines.findLastIndex((l) => ANY_REFS.test(l.trim()));
  let above = reviewed - 1;
  while (above >= 0 && lines[above]!.trim() === "") above--;
  return above >= 0 && ANY_REFS.test(lines[above]!.trim()) ? above : reviewed;
}

/**
 * #1202: the summary part of a PR's description: what comes before the factory's own parts (see factoryStart),
 * trimmed. Every description the factory writes has a `Refs` line and a `Reviewed against` line, so one with text and
 * neither is a person's, written over whole, and all of it is their summary. Null when the description is empty.
 */
export function summaryPart(body: string): string | null {
  const lines = body.split(/\r?\n/);
  const at = factoryStart(lines);
  if (at >= 0) return lines.slice(0, at).join("\n").trim();
  const whole = body.trim();
  return whole === "" ? null : whole;
}

/**
 * #1202: the line that ends the factory's own parts of a PR's description. GitHub doesn't show an HTML comment, and
 * whatever a person adds after it, an image with no heading or a `###` section included, is theirs.
 */
export const FACTORY_END = "<!-- factory:end -->";

/**
 * #1202: what a person added below the factory's own parts, which the factory writes again above it and keeps, in
 * order. That's each `## ` section after the factory's `Refs` line whose heading isn't one the factory writes, up to
 * the FACTORY_END line, and everything after that line as it is. A description written before the marker has no such
 * line, so only the `## ` sections count there. Empty when there are none, or no `Refs` line to find.
 */
export function personSections(body: string): string {
  const lines = body.split(/\r?\n/);
  const at = factoryStart(lines);
  if (at < 0) return "";
  const end = lines.findLastIndex((l, i) => i > at && l.trim() === FACTORY_END);
  const kept: string[] = [];
  let keep = false;
  for (const line of lines.slice(at + 1, end < 0 ? undefined : end)) {
    if (/^## /.test(line)) keep = !FACTORY_HEADINGS.test(line.trimEnd());
    if (keep) kept.push(line);
  }
  const between = kept.join("\n").trim();
  const after = end < 0 ? "" : lines.slice(end + 1).join("\n").trim();
  return [between, after].filter(Boolean).join("\n\n");
}

/**
 * #1202: a new summary with any of the factory's own parts cut off: everything from its first `Refs #<n>` line, or
 * from the first heading of a section the factory writes itself, whichever comes first. Those parts are always the
 * factory's, so a summary can't replace them.
 */
export function factoryPartsOut(summary: string): string {
  const cuts = [summary.search(REFS_LINE), summary.search(FACTORY_HEADINGS)].filter((i) => i >= 0);
  return (cuts.length ? summary.slice(0, Math.min(...cuts)) : summary).trim();
}

/** #1202: the new summary the reply file's lines give: the last `{"prSummary":"..."}` line's, or null when none does. */
export function newSummaryIn(lines: Record<string, unknown>[]): string | null {
  const last = lines.findLast((l) => typeof l[NEW_SUMMARY_KEY] === "string");
  return last ? (last[NEW_SUMMARY_KEY] as string) : null;
}

/**
 * #1202: the threads the new summary answers: the string ids in the `threadIds` of the last `{"prSummary":"..."}` line.
 * Empty when no line gives a summary or that line names none.
 */
export function summaryThreadsIn(lines: Record<string, unknown>[]): string[] {
  const last = lines.findLast((l) => typeof l[NEW_SUMMARY_KEY] === "string");
  const ids = last?.[SUMMARY_THREADS_KEY];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/**
 * #1202: what fails a new summary from the PR addresser, the factory's own parts already cut off: it must start with a
 * `## Problem` heading, close every code block it opens, and hold each section a Definition of Done line requires of
 * the PR body. `required` gives each such section with its line. Empty when the summary passes.
 */
export function newSummaryFindings(summary: string, required: { section: string; criterion: string }[]): string[] {
  const findings: string[] = [];
  const text = summary.trim();
  if (!/^## Problem[ \t]*(\n|$)/.test(text)) {
    const first = text.split("\n", 1)[0]!.slice(0, 80);
    findings.push(`The new summary must start with a \`## Problem\` heading, and it ${first ? `starts with ${JSON.stringify(first)}` : "is empty"}.`);
  }
  const open = blocksOf(text.split("\n")).find((b) => b.to === null);
  if (open) findings.push(`The new summary leaves a code block open: the fence on its line ${open.from + 1} never closes.`);
  for (const r of required) {
    if (!hasSection(text, r.section)) findings.push(`The new summary lacks the \`## ${r.section}\` section that this Definition of Done line requires: ${r.criterion}`);
  }
  return findings;
}

const ALONE = "Reply with the PR body alone, with nothing before or after it: no note to the reader and no fenced block around it.";

/**
 * The open-pr agent call's result, cleaned as cleanSummary does. A failed call wrote no PR body, so its finding says the
 * call failed, with the first line of what it reported, instead of blaming the body it never wrote.
 */
export function summaryOf(reply: { ok: boolean; text: string }): { body: string } | { finding: string } {
  if (reply.ok) return cleanSummary(reply.text);
  const said = reply.text.trim().split("\n", 1)[0]!.slice(0, 200);
  return { finding: `The open-pr agent call failed${said ? ` (${JSON.stringify(said)})` : ""}, so it wrote no PR body. ${ALONE}` };
}

/**
 * PBI 216: the open-pr agent's reply, cleaned into the summary part of the PR body. A reply that already starts with a
 * `## Problem` heading is the body as it is. Otherwise, a reply that wraps the body in a fenced block keeps only the
 * fence's contents, and the text before the first `## ` heading is dropped. A reply that still doesn't start with a
 * `## Problem` heading gives a finding instead, which fails the open-pr attempt and goes into its retry's brief. So does
 * a body that leaves a code block open (PBI 291), since its stray fence would swallow the rest of the PR body, and a
 * wrapper whose closing fence can't be told from a bare code block's opening fence (PBI 297), since either guess could
 * drop part of the body or let a note in.
 */
export function cleanSummary(reply: string): { body: string } | { finding: string } {
  const PROBLEM = /^## Problem[ \t]*(\n|$)/;
  const trimmed = reply.trim();
  if (PROBLEM.test(trimmed)) return balanced(trimmed);
  const text = unwrap(trimmed);
  if (typeof text !== "string") return text;
  const at = text.search(/^## /m);
  const body = at < 0 ? "" : text.slice(at).trim();
  if (PROBLEM.test(body)) return balanced(body);
  const first = (body || trimmed).split("\n", 1)[0]!.slice(0, 80);
  return {
    finding: `The PR body must start with a \`## Problem\` heading, and this reply ${body ? "starts with" : "has no `## ` heading, and starts with"} ${JSON.stringify(first)}. ${ALONE}`,
  };
}

/** The body, or a finding when one of its code blocks never closes. */
function balanced(body: string): { body: string } | { finding: string } {
  const open = blocksOf(body.split("\n")).find((b) => b.to === null);
  if (!open) return { body };
  return { finding: `The PR body leaves a code block open: the fence on its line ${open.from + 1} never closes. ${ALONE}` };
}

const OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** A fence line that can open a block. A backtick fence's info string can't hold a backtick (CommonMark 4.5). */
function opening(line: string): { char: string; len: number; info: string } | null {
  const m = OPENING.exec(line);
  if (!m || (m[1]![0] === "`" && m[2]!.includes("`"))) return null;
  return { char: m[1]![0]!, len: m[1]!.length, info: m[2]!.trim() };
}

/** The fenced blocks in the lines, by first and last line. A block that never closes has `to: null`. */
function blocksOf(lines: string[]): { from: number; to: number | null }[] {
  const blocks: { from: number; to: number | null }[] = [];
  let open: { char: string; len: number; from: number } | null = null;
  lines.forEach((line, i) => {
    if (!open) {
      const o = opening(line);
      if (o) open = { char: o.char, len: o.len, from: i };
      return;
    }
    if (closes(line, open)) {
      blocks.push({ from: open.from, to: i });
      open = null;
    }
  });
  if (open) blocks.push({ from: (open as { from: number }).from, to: null });
  return blocks;
}

/**
 * The body inside the reply's wrapper fence, when every `## ` heading in the reply sits inside it. Else the reply. A
 * wrapper whose first fence line has a `markdown` or `md` info string, or none, runs to its own closing fence (see
 * wrapperEnd), so code blocks inside it are kept (PBI 291) and a note after it, code blocks and all, is left out (PBI
 * 297). A wrapper that never closes that way runs to the reply's last line that holds only a fence, so a code block it
 * leaves open still gives balanced's finding. Any other reply with one fenced block keeps that block.
 */
function unwrap(text: string): string | { finding: string } {
  const lines = text.split("\n");
  const inside = (from: number, to: number) => {
    const outside = hasHeading(lines.slice(0, from)) || hasHeading(lines.slice(to + 1));
    return outside ? null : lines.slice(from + 1, to).join("\n");
  };
  const from = lines.findIndex((l) => opening(l) !== null);
  if (from >= 0) {
    const o = opening(lines[from]!)!;
    if (["", "markdown", "md"].includes(o.info.toLowerCase())) {
      let to = wrapperEnd(lines, from, o);
      if (typeof to !== "number") {
        return {
          finding: `The fence-only line ${to.ambiguous + 1} of the reply could close the PR body's wrapper or open a code block inside it, and the reply reads either way, so it's not clear where the PR body ends. ${ALONE}`,
        };
      }
      if (to < 0) to = lines.findLastIndex((l) => closes(l, o));
      const body = to > from ? inside(from, to) : null;
      if (body !== null) return body;
    }
  }
  const blocks = blocksOf(lines);
  if (blocks.length !== 1) return text;
  return inside(blocks[0]!.from, blocks[0]!.to ?? lines.length) ?? text;
}

/** Whether the lines hold a `## ` heading outside their code blocks. A `## ` line inside a code block is code, not a heading. */
function hasHeading(lines: string[]): boolean {
  const blocks = blocksOf(lines);
  return lines.some((l, i) => l.startsWith("## ") && !blocks.some((b) => i >= b.from && i <= (b.to ?? lines.length)));
}

/** Whether the line holds only a fence that closes a block its opening fence `o` opened. */
function closes(line: string, o: { char: string; len: number }): boolean {
  const m = CLOSING.exec(line);
  return m !== null && m[1]![0] === o.char && m[1]!.length >= o.len;
}

/**
 * PBI 297: the line that closes the wrapper opened on line `from`, or -1. It's the first fence-only line that leaves no
 * code block inside the wrapper open. Such a line could open a bare code block inside the body instead, so it's taken as
 * one when the body shows it: a `## ` heading outside a code block follows it, read as if it closed the wrapper (so
 * unwrap would find that heading outside the wrapper), or the block it would open closes just before another fence-only
 * line that would close the wrapper, or it sits right under a `## ` heading, whose section closing there would leave
 * empty. A `## ` line inside a note's code block is code, so it doesn't count.
 *
 * Otherwise, when the line opening a block still leaves a balanced body that a later fence-only line closes, both
 * readings fit, and the spacing decides (see spacing). A line spaced as a closing fence closes the wrapper, so a note
 * after it is left out. A line spaced as an opening fence, whose block's own closing fence is spaced as one too, opens a
 * bare block inside the body, so the body reaches the PR whole as PBI 291 made it. When a `## ` heading outside a code
 * block follows only in the second reading, a line spaced as a closing fence is returned as `ambiguous`: a bare block
 * that starts with a blank line is spaced just like a wrapper's end before a note whose code block holds a `## ` line,
 * and closing the wrapper there would silently drop the sections after that block. So is one whose block, read as a
 * bare block, closes at a fence not spaced as an opening fence: a bare block that starts with a blank line, with text
 * after it in the body's last section, reads like that, while a note's code block opens at a fence with a blank line
 * before it and its code right after it. Spaced any other way, it opens a
 * bare block: agents often leave the language off a code block, and a bare block before more sections is far likelier
 * than such a note. Any other line
 * that both readings fit is returned as `ambiguous`, which gives a finding, since either guess could drop part of the
 * body or let a note in. A line that can't open a block that closes balanced closes the wrapper.
 */
function wrapperEnd(lines: string[], from: number, wrapper: { char: string; len: number }): number | { ambiguous: number } {
  let inner: { char: string; len: number } | null = null;
  for (let i = from + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (inner) {
      if (closes(line, inner)) inner = null;
      continue;
    }
    if (closes(line, wrapper) && !opensBareBlock(lines, from, i, wrapper)) {
      const heading = hasHeading(lines.slice(i));
      if (!closesLater(lines, i, wrapper)) return heading ? { ambiguous: i } : i;
      const look = spacing(lines, i);
      const own = opening(line)!;
      const end = lines.findIndex((l, j) => j > i && closes(l, own));
      if (look === "closing") return heading || spacing(lines, end) !== "opening" ? { ambiguous: i } : i;
      if (!heading && (look !== "opening" || spacing(lines, end) !== "closing")) return { ambiguous: i };
    }
    const o = opening(line);
    if (o) inner = o;
  }
  return -1;
}

/**
 * Whether the fence-only line `i` surely opens a bare code block inside the wrapper, as wrapperEnd describes. The
 * heading check reads the tail as if line `i` closed the wrapper, so code blocks start fresh after it. A line right
 * under a `## ` heading, with only blank lines between, opens a block too: closing the wrapper there would leave that
 * section empty and drop what follows it. Line `i` is outside the wrapper's code blocks, so the heading is too.
 */
function opensBareBlock(lines: string[], from: number, i: number, wrapper: { char: string; len: number }): boolean {
  if (hasHeading(lines.slice(i + 1))) return true;
  const last = lines.slice(from + 1, i).findLast((l) => l.trim() !== "");
  if (last?.startsWith("## ")) return true;
  const own = opening(lines[i]!)!;
  const end = lines.findIndex((l, j) => j > i && closes(l, own));
  if (end < 0) return false;
  const next = lines.slice(end + 1).find((l) => l.trim() !== "");
  return next !== undefined && closes(next, wrapper);
}

/**
 * Whether, with the fence-only line `i` opening a bare code block, a later fence-only line closes the wrapper and leaves
 * no code block inside it open.
 */
function closesLater(lines: string[], i: number, wrapper: { char: string; len: number }): boolean {
  let inner: { char: string; len: number } | null = opening(lines[i]!)!;
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j]!;
    if (inner) {
      if (closes(line, inner)) inner = null;
      continue;
    }
    if (closes(line, wrapper)) return true;
    inner = opening(line);
  }
  return false;
}

/**
 * How the fence-only line `i` is spaced. An opening fence has a blank line, or nothing, before it and text right after
 * it. A closing fence has text right before it and a blank line, or nothing, after it. A line spaced as neither, or as
 * both, could be either.
 */
function spacing(lines: string[], i: number): "opening" | "closing" | "either" {
  const blank = (j: number) => j < 0 || j >= lines.length || lines[j]!.trim() === "";
  const before = blank(i - 1);
  const after = blank(i + 1);
  if (before && !after) return "opening";
  if (!before && after) return "closing";
  return "either";
}

/**
 * #1202: a review comment that asks for a change to the PR's description is rare, so the worker prints this line as
 * main() starts, as the item's live evidence. It isn't printed as this module loads, so a process that only imports it
 * keeps a clean stdout.
 */
export const DESCRIPTION_LINE = "worker: the PR addresser can write a new summary for a PR's description, and a passing PR review keeps a person's edit to the summary (#1202)";

/**
 * #1202: the threads the reply file's `{"threadId","fixed":true}` lines fix, out of those the brief `asked` about. With a
 * commit since address started, each counts (PBI 258). With none, there's no fix for CI to pass on, so only a thread the
 * written new summary answers, one in `described`, counts: any other `fixed` line resolves nothing.
 */
export function fixedThreadsIn(lines: Record<string, unknown>[], asked: Set<string>, committed: boolean, described: Set<string>): string[] {
  return lines.filter((r) => typeof r.threadId === "string" && r.fixed === true && asked.has(r.threadId) && (committed || described.has(r.threadId)))
    .map((r) => r.threadId as string);
}
