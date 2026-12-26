// An item's "## Changes the factory's rules" section (PBI 395): what it says it changes, read and held to `main`.
// Pure, apart from the reader of `main` the check is handed.
import { createHash } from "node:crypto";
import type { RuleChange, RulePlace } from "../store/rule-changes.ts";

/** The heading an item says it changes the factory's own rules under. Any other heading isn't read. */
export const RULES_HEADING = "## Changes the factory's rules";
/** The factory's spec, where section §N is the <section> whose <h2> opens with <span class="n">0N</span>. */
export const SPEC_PATH = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
/** A policy file of the factory: a Markdown file directly under `policy/` or `.factory/`. No other path of the factory's repo is read. */
export const POLICY_PATH = /^(policy|\.factory)\/[A-Za-z0-9_-]+\.md$/;

/** True when `path` is a file a rule change may name and the check may read: the spec, or a policy file of the factory. */
export function isRulesFile(path: string): boolean {
  return path === SPEC_PATH || POLICY_PATH.test(path);
}

/** The branch every Before is held to. */
export const RULES_REF = "main";

/** A rule change as the readiness check read it, with what's wrong with its entry, if anything. */
export type RuleChangeRead = RuleChange & { problem?: string };

/** "spec section §6", or a policy file's path, as comments and the item page name a rule. */
export function placeName(p: RulePlace): string {
  return p.kind === "spec" ? `spec section ${p.section}` : p.path;
}

/** The key a place is matched on: "§6" or the policy file's path, as the judge names it. */
export function placeKey(p: RulePlace): string {
  return p.kind === "spec" ? p.section : p.path;
}

/**
 * "§N" or "§N.M", one section, or "§§N, M", a list naming more than one: each spec section a "§" names. A second number
 * after a single "§", as in "§6 and 10-minute leases", isn't a section.
 */
const SECTIONS = /§§\s*(\d+(?:\.\d+)*(?:\s*(?:,|\/|&|and|or)\s*\d+(?:\.\d+)*)*)|§\s*(\d+(?:\.\d+)*)/gi;
/**
 * A word that reads as a policy file's path: one under "policy/" or ".factory/", or a bare Markdown file name such as
 * "dor.md". Any other word with a "/" or a dot, such as "leases/claims", "e.g" or the spec's own path, isn't a place.
 */
const PATH_WORD = /^(?:(?:policy|\.factory)\/[\w./-]+|[\w-]+\.md)$/i;
/**
 * The factory's rules dor.md's rules line names in words: the state machine and its states, leases, the scenario lock,
 * red proof, approval counting, path floors, a stage, and a policy file or its format. Text naming one names a rule.
 * "State" counts only as a noun, as in "the NotReady state" or "a state", so "The item states it ..." names no rule.
 */
const RULE_WORDS = /\bstages?\b|\bstate[\s-]+machine\b|\b(?:a|an|the|its|new|each|every|which|what|another|one)\s+states?\b|\bstates?\s+(?:transitions?|changes?)\b|\b(?:NotReady|InProgress|SignOff|NeedsInput|InReview|FeatureChangeRequest)\b|\b(?:Eligible|Queued|Accepted|Done|Failed|Abandoned|Split)\s+states?\b|\bleases?\b|\bscenario[\s-]+lock|\bred[\s-]+proof|\bapproval[\s-]+count|\bcount(?:s|ing)?\s+(?:of\s+)?approvals?\b|\bpath[\s-]+floors?\b|\bpolicy\b|\.factory\b/i;

/** A place one entry of the judge's `rules` list names, by its key, with what the entry's own `§N` match was. */
type EntryPlace = { key: string; match?: string };

/**
 * PBI 687: every place one entry of the judge's `rules` list names, each its own rule: each spec section any "§" in it
 * names, as "§N", and each word in it that reads as a path. An entry naming neither is one place, its trimmed text.
 */
function entryPlaces(entry: string): EntryPlace[] {
  const out: EntryPlace[] = [];
  const add = (p: EntryPlace) => {
    if (!out.some((o) => o.key === p.key)) out.push(p);
  };
  for (const m of entry.matchAll(SECTIONS)) {
    for (const n of (m[1] ?? m[2]).split(/\s*(?:,|\/|&|and|or)\s*/i)) if (n) add({ key: `§${parseInt(n, 10)}`, match: m[0] });
  }
  for (const w of entry.split(/\s+/)) {
    const word = w.replace(/^[`'"(\[]+|[`'"),;:\].]+$/g, "");
    if (!word.includes("§") && PATH_WORD.test(word)) add({ key: word });
  }
  if (out.length === 0) add({ key: entry.trim().replace(/^`|`$/g, "") });
  return out;
}

/** The judge's `rules` list as places' keys: "§N" for each spec section an entry names, and each path in it (PBI 687). */
export function judgedRules(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const r of raw) {
    if (typeof r !== "string" || !r.trim()) continue;
    for (const p of entryPlaces(r)) if (!out.includes(p.key)) out.push(p.key);
  }
  return out;
}

/**
 * PBI 687: the spec sections whose changes aren't the factory's rules. dor.md's rules line names WIP and scheduling in
 * §7 and the dashboard in §8 as needing no "Changes the factory's rules" section.
 */
const NOT_RULES = new Set(["§7", "§8"]);

/** True when a change to the place `key` names ("§N" or a policy file's path) is a change to the factory's own rules. */
export function isFactoryRule(key: string): boolean {
  return !NOT_RULES.has(key);
}

/** "§7" or "§8", with any subsection, as a whole token. */
const OUTSIDE_SECTION = /§+\s*[78](?:\.\d+)*(?![\d.]*\d)/g;

/**
 * PBI 687: true when the judge's raw `rules` list names at least one rule, and each entry names §7 or §8 and nothing
 * else that could name a place: no other number or "§", no path or policy file, no stage. "§7", "Spec §7.2" and
 * "§7 and §8" are such entries; "§7/§6", "§§7, 6" and "policy/dor.md, on WIP in §7" aren't. It reads the raw list, not
 * its keys, so a reader that drops a key can't leave §7 alone behind.
 */
export function onlyOutsideRules(raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;
  const entries = raw.filter((r) => typeof r !== "string" || r.trim() !== "");
  return entries.length > 0 && entries.every((r) => typeof r === "string" && outsideAlone(r));
}

/** True when `entry` names §7 or §8 and nothing else that could name a place, as onlyOutsideRules reads each entry. */
function outsideAlone(entry: string): boolean {
  if (entry.search(OUTSIDE_SECTION) < 0) return false;
  const rest = entry.replace(OUTSIDE_SECTION, " ");
  return !/[§\d\/\\]/.test(rest) && !/\.[A-Za-z]/.test(rest) && !RULE_WORDS.test(rest);
}

/**
 * PBI 687: true when `text`, such as the judge's reason for failing the rules line, names a rule other than §7 or §8:
 * another spec section, by "§N" or "section N", a policy file or ".factory/" path, or a rule dor.md's rules line names
 * in words, such as a stage, the state machine, a lease, the scenario lock or approval counting.
 */
export function namesOtherRule(text: string): boolean {
  for (const m of text.matchAll(/(?:§+\s*|\bsection\s+)(\d+)/gi)) if (!NOT_RULES.has(`§${Number(m[1])}`)) return true;
  return /(?:^|[\s`'"(])(?:policy|\.factory)\/|\b[\w-]+\.md\b/i.test(text) || RULE_WORDS.test(text);
}

/**
 * A rule the judge found, by its place's key, with its name as a finding gives it. `rule` is true when a section has to
 * cover it: any place but §7 or §8, and §7 or §8 too when its entry says more than §7 or §8 alone, such as
 * "§7 and the state machine", and names no other place the engine can read (PBI 687). Such an entry may hide another
 * rule in words, so its key is held to the section like any rule, whatever else the judge named.
 */
export type JudgedRule = { key: string; name: string; rule: boolean };

const STAGE = /\b([A-Za-z][\w-]*)\s+stage\b/i;
const NOT_STAGE = new Set(["the", "a", "an", "each", "every", "any", "one"]);
const EDGE = /^(?:[\s,:;.()\-–—]|\b(?:and|the|in|of|under|spec|section)\b)+|(?:[\s,:;.()\-–—]|\b(?:in|of|under|spec|section)\b)+$/gi;

/**
 * The judge's `rules` list as judgedRules reads it, each with its name: "spec section §N", or for a stage in spec §6's
 * stage table, such as "§6 address stage", "the address stage in spec section §6" (PBI 687). An entry that names one
 * spec section and says which of its rules in a few words, such as "§5 NotReady state", keeps those words:
 * "spec section §5 (NotReady state)". Repeats are dropped.
 */
export function judgedRuleNames(raw: unknown): JudgedRule[] {
  if (!Array.isArray(raw)) return [];
  const out: JudgedRule[] = [];
  // A repeat is dropped, but one that needs cover makes the rule it repeats need cover too.
  const add = (j: JudgedRule) => {
    const had = out.find((o) => o.name === j.name);
    if (had) had.rule ||= j.rule;
    else out.push(j);
  };
  for (const r of raw) {
    if (typeof r !== "string" || !r.trim()) continue;
    const places = entryPlaces(r);
    const hidden = places.every((p) => !isFactoryRule(p.key)) && !outsideAlone(r);
    for (const p of places) {
      const rule = isFactoryRule(p.key) || hidden;
      if (!p.key.startsWith("§")) {
        add({ key: p.key, name: p.key, rule });
        continue;
      }
      const place = `spec section ${p.key}`;
      const stage = p.key === "§6" ? STAGE.exec(r) : null;
      let name = place;
      if (stage && !NOT_STAGE.has(stage[1].toLowerCase())) name = `the ${stage[1]} stage in ${place}`;
      else if (places.length === 1 && p.match) {
        const words = r.replace(p.match, " ").replace(/`/g, "").replace(EDGE, "").replace(/\s+/g, " ").trim();
        if (words && words.length <= 60) name = `${place} (${words})`;
      }
      add({ key: p.key, name, rule });
    }
  }
  return out;
}

/** The section's lines, from the line after its heading up to the next heading of level one or two, or null when it has none. */
export function rulesSection(body: string): string[] | null {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === RULES_HEADING);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * `body` without its "Changes the factory's rules" section, each up to the next heading of level one or two as
 * rulesSection reads it, so its "###" entries and their Before and After go with it (PBI 687).
 */
export function withoutRulesSection(body: string): string {
  const kept: string[] = [];
  let dropping = false;
  let dropped = false;
  for (const line of body.split(/\r?\n/)) {
    if (line.trim() === RULES_HEADING) dropping = true;
    else if (/^#{1,2}\s/.test(line)) dropping = false;
    if (dropping) dropped = true;
    else kept.push(line);
  }
  return !dropped ? body : kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Each rule the item's section changes, in its order. A "### Spec §N" heading names a spec section, and any other "###"
 * heading a policy file by its path, its first word. Under it, "**Before**" and "**After**" are each followed by their text as "> "
 * quote lines, joined into one line. A part the entry doesn't give is null.
 */
export function parseRuleChanges(body: string): RuleChange[] {
  const joined = (p: string[] | null) => (p === null ? null : squash(p.join(" ")) || null);
  return ruleEntries(body).map((e) => ({ place: e.place, before: joined(e.before), after: joined(e.after) }));
}

/** One "###" entry of the rules section as written: its heading's text, its place, and its Before and After quote lines. */
type RawEntry = { heading: string; place: RulePlace; before: string[] | null; after: string[] | null };

/**
 * #638: each entry's After as the item writes it, in the section's order, one per "###" heading as parseRuleChanges
 * reads them: its quote lines with only the "> " marker taken off, joined with line breaks and with blank lines at
 * either end dropped, and its heading's text without code marks. The After is null where parseRuleChanges' is.
 */
export function ruleChangeAfters(body: string): { heading: string; after: string | null }[] {
  return ruleEntries(body).map((e) => {
    const lines = e.after ?? [];
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start]!.trim()) start++;
    while (end > start && !lines[end - 1]!.trim()) end--;
    const text = lines.slice(start, end).map((l) => l.replace(/\s+$/, "")).join("\n");
    return { heading: e.heading, after: text.trim() ? text : null };
  });
}

function ruleEntries(body: string): RawEntry[] {
  const lines = rulesSection(body);
  if (!lines) return [];
  const out: RawEntry[] = [];
  let cur: RawEntry | null = null;
  let part: "before" | "after" | null = null;
  const flush = () => {
    if (cur) out.push(cur);
  };
  for (const line of lines) {
    const h = /^###\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const name = h[1].replace(/`/g, "").trim();
      const spec = /^spec\s+§\s*(\d+)/i.exec(name);
      // A policy heading names its file by its first word, so a description may follow it, as one may follow "Spec §N".
      const path = name.split(/\s+/)[0].replace(/[,:;.]+$/, "");
      cur = { heading: name, place: spec ? { kind: "spec", section: `§${Number(spec[1])}` } : { kind: "policy", path }, before: null, after: null };
      part = null;
      continue;
    }
    if (!cur) continue;
    const label = /^\s*\*\*(Before|After):?\*\*:?\s*(.*)$/i.exec(line);
    if (label) {
      part = label[1].toLowerCase() as "before" | "after";
      cur[part] = [];
      const inline = /^>\s?(.*)$/.exec(label[2]);
      if (inline) cur[part]!.push(inline[1]);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote && part) cur[part]!.push(quote[1]);
  }
  flush();
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", sect: "§" };
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (e, name: string) => {
  if (name[0] === "#") return String.fromCodePoint(parseInt(name.slice(name[1] === "x" || name[1] === "X" ? 2 : 1), name[1] === "x" || name[1] === "X" ? 16 : 10));
  return ENTITIES[name.toLowerCase()] ?? e;
});
const BLOCK = /^(p|div|li|ul|ol|br|hr|h[1-6]|tr|td|th|table|thead|tbody|section|blockquote|pre|dl|dt|dd|figure|figcaption|details|summary|aside|header|footer|nav|article)$/i;

/** HTML read as prose: a block tag parts words, an inline one doesn't, entities are decoded and whitespace runs are one space. */
function htmlText(html: string): string {
  const t = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (_t, name: string) => (BLOCK.test(name) ? " " : ""));
  return squash(decode(t));
}

/** Text as it's compared: straight quotes, no Markdown emphasis or code marks, one space between words. */
function comparable(s: string): string {
  return squash(s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\*\*|__|`/g, ""));
}

/**
 * The text of the rule's place in `source`, as a Before is compared with it: a spec section's HTML read as prose, or a
 * policy file's Markdown. Null when the spec has no such section.
 */
export function ruleText(source: string, place: RulePlace): string | null {
  if (place.kind === "policy") return comparable(source);
  return specSections(source).find((s) => s.section === place.section)?.text ?? null;
}

/** A section of the spec as the readiness check reads it: "§N", its heading, and its body's text as a Before is compared with it. */
export type SpecSection = { section: string; title: string; text: string };

/** PBI 752: each numbered section of the spec's HTML, in order, its text read as ruleText reads it. */
export function specSections(html: string): SpecSection[] {
  const out: SpecSection[] = [];
  for (const part of html.split(/<section\b/i).slice(1)) {
    const h = /<h2\b[^>]*>\s*<span class="n">\s*(\d+)\s*<\/span>([\s\S]*?)<\/h2>/i.exec(part);
    if (!h) continue;
    const body = part.slice(h.index + h[0].length).split(/<\/section>/i)[0];
    out.push({ section: `§${Number(h[1])}`, title: comparable(htmlText(h[2])), text: comparable(htmlText(body)) });
  }
  return out;
}

const wordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** True when `quote` is in `text` as whole words: no letter or digit runs on past either end. */
function quotes(text: string, quote: string): boolean {
  if (!quote) return false;
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
    const cut = (wordChar(quote[0]) && wordChar(text[i - 1])) || (wordChar(quote.at(-1)) && wordChar(text[i + quote.length]));
    if (!cut) return true;
  }
  return false;
}

/**
 * #638: true when the rule's place in `source` (as ruleText reads it) holds `quote` word for word, as an After is held to
 * the run's branch. Markdown emphasis and code marks in the quote don't count, nor does markup in the source, nor line
 * breaks, with one exception for a policy file: a line of a quote of several lines that opens a Markdown block, such as
 * a `- [ ]` criterion, a list item or a heading, has to open a line of the file too, so a criterion run onto the line
 * before it doesn't hold.
 */
export function placeHolds(source: string, place: RulePlace, quote: string): boolean {
  // A policy file is Markdown too, so its single-`*` emphasis is stripped as the quote's is: an After written with emphasis holds.
  const text = place.kind === "policy" ? comparable(plainEmphasis(source)) : ruleText(source, place);
  // A quote is held as written too, so a `*` that isn't emphasis, as in two globs such as `src/*.ts` and `test/*.ts`, can match the spec's.
  const held = text !== null && (quotes(text, comparable(quote)) || quotes(text, comparable(plainEmphasis(quote))));
  if (!held || place.kind !== "policy" || !quote.includes("\n")) return held;
  const starts = source.split(/\r?\n/).map((l) => comparable(plainEmphasis(l)));
  return quote.split(/\r?\n/).filter((l) => BLOCK_START.test(l)).every((l) => {
    const line = comparable(plainEmphasis(l));
    return starts.some((s) => s.startsWith(line) && !wordChar(s[line.length]));
  });
}

/** A Markdown line that opens a block of its own: a list item, a checkbox, a numbered item or a heading. */
const BLOCK_START = /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s)/;

/** Markdown text without its single-`*` emphasis marks: "*five*" reads "five"; a list bullet or a lone `*` is kept. */
function plainEmphasis(s: string): string {
  return s.replace(/(^|[^\p{L}\p{N}*])\*(?!\s)([^*]*?[^\s*])\*(?![\p{L}\p{N}*])/gu, "$1$2");
}

/**
 * Checks each entry: it names a spec section or a policy file of the factory, it gives a Before and an After, and its
 * Before is found word for word in its place on `main`. A heading naming any other path is never read, so an item can't
 * use the check to probe the factory's other files.
 * `read` reads a file of the factory's repo on `main`, or null when it isn't there. Without it, no Before can be held
 * to `main`, so every entry that gives one fails. Each spec or policy file is read once.
 */
export async function checkRuleChanges(changes: RuleChange[], read: ((path: string) => Promise<string | null>) | undefined): Promise<RuleChangeRead[]> {
  const files = new Map<string, Promise<string | null>>();
  const file = (path: string) => {
    if (!files.has(path)) files.set(path, read ? read(path) : Promise.resolve(null));
    return files.get(path)!;
  };
  const out: RuleChangeRead[] = [];
  for (const ch of changes) {
    const name = placeName(ch.place);
    const path = ch.place.kind === "spec" ? SPEC_PATH : ch.place.path;
    let problem: string | undefined;
    if (ch.place.kind === "policy" && !POLICY_PATH.test(ch.place.path)) problem = `${name} isn't a spec section or a policy file of the factory.`;
    else if (ch.before === null) problem = `The entry for ${name} gives no Before.`;
    else if (ch.after === null) problem = `The entry for ${name} gives no After.`;
    else if (!read) problem = `The factory couldn't read main to check the Before quoted for ${name}.`;
    else {
      const source = await file(path);
      const text = source === null ? null : ruleText(source, ch.place);
      if (text === null) problem = `main holds no ${name}, so the Before quoted for it doesn't match main.`;
      else if (!quotes(text, comparable(ch.before))) problem = `The Before quoted for ${name} doesn't match main word for word.`;
    }
    out.push(problem ? { ...ch, problem } : { ...ch });
  }
  return out;
}

/** SHA-256 over each rule's place, Before and After, in order: what an owner's approval is for. */
export function ruleChangesHash(changes: RuleChange[]): string {
  const plain = changes.map((c) => ({ place: c.place, before: c.before, after: c.after }));
  return createHash("sha256").update(JSON.stringify(plain)).digest("hex");
}

export type DiffWord = { text: string; changed: boolean };

/** Each side's words, split on whitespace, with those outside their longest common run marked changed. */
export function wordDiff(before: string, after: string): { before: DiffWord[]; after: DiffWord[] } {
  const a = before.split(/\s+/).filter(Boolean);
  const b = after.split(/\s+/).filter(Boolean);
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const keptA = new Set<number>();
  const keptB = new Set<number>();
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) {
      keptA.add(i++);
      keptB.add(j++);
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  return {
    before: a.map((text, i) => ({ text, changed: !keptA.has(i) })),
    after: b.map((text, j) => ({ text, changed: !keptB.has(j) })),
  };
}
