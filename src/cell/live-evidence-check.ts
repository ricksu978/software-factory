// #1139: Open PR reads the PR body's "Live evidence" section as the factory will read it after the PR merges, with
// parseLiveEvidence, and checks that the factory can find what it reads. A log line passes when it has at least three
// words and a file on the branch prints it, as written, with its escapes undone, or from a template string whose values take any text. A route, or what its answer holds,
// fails when it holds a placeholder such as `<A's id>`.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describeCheck, parseLiveEvidence, type LiveEvidence } from "../core/live-evidence-reading.ts";

const run = promisify(execFile);

/** What the check found for a PR body's "Live evidence" section, on the branch checked out in `dir`. */
export type LiveEvidenceFindable = {
  /** What the factory would look for after merge, or null when the section names nothing it reads. */
  evidence: LiveEvidence | null;
  /** The files on the branch, relative to `dir`, that print the log line, as written or from a template string. */
  printedBy: string[];
  /** Why the factory couldn't find the evidence, naming what it would look for, or null when it could. */
  problem: string | null;
  /** #1322: set when the problem is a log line no code file prints, so no body naming it can pass on this commit. */
  unprinted?: true;
};

/** The fewest words a log line has: code the section's prose names, such as `main()`, has fewer. */
export const LOG_LINE_MIN_WORDS = 3;

/**
 * Printed once as the worker starts, as #1139's live evidence: Open PR's check runs in a cell, not in the worker, so
 * the worker shows that the code it runs has the check.
 */
export const LIVE_EVIDENCE_FINDABLE_LINE = "live evidence: Open PR fails a PR body whose log line has under three words, is printed by no file on the branch, or whose route holds a placeholder (#1139)";

/** A placeholder such as `<A's id>` or `<id>`, which no answer of the running factory ever holds. */
const PLACEHOLDER = /<[^<>\s][^<>]*>/;

/** A file that runs: code, not a test, a feature file or prose. Only such a file prints a line the worker logs. */
const CODE = /\.(?:[cm]?[jt]sx?|cs|py|go|rs|java|kt|rb|sh)$/;
const NOT_RUN = /(?:^|\/)(?:features|__tests__)\/|\.(?:test|spec)\.[^/]+$/;

/** Reads the section as the factory will after merge, and checks that the factory can find what it reads. */
export async function checkLiveEvidenceFindable(d: { dir: string; body: string }): Promise<LiveEvidenceFindable> {
  const evidence = parseLiveEvidence(d.body);
  if (evidence === null) return { evidence, printedBy: [], problem: null };
  if (evidence.kind === "route") {
    const placeholder = PLACEHOLDER.exec(evidence.route)?.[0] ?? PLACEHOLDER.exec(evidence.holds)?.[0];
    const problem = placeholder === undefined ? null
      : `After merge the factory would wait for ${describeCheck(evidence)}, which holds the placeholder \`${placeholder}\`. ` +
        "No answer ever holds a placeholder, so the item would wait for text that never appears. Name the route and what its answer holds as the running factory will answer.";
    return { evidence, printedBy: [], problem };
  }
  const line = evidence.line;
  if (line.split(/\s+/).filter(Boolean).length < LOG_LINE_MIN_WORDS) {
    return {
      evidence, printedBy: [],
      problem: `After merge the factory would look for the log line \`${line}\`, the section's first text in backticks, but a log line needs at least three words, so \`${line}\` reads as code, not a line the worker prints. ` +
        "Put the log line the worker prints in backticks on a line of its own.",
    };
  }
  const printedBy = await printing(d.dir, line);
  const problem = printedBy.length ? null
    : `After merge the factory would look for the log line \`${line}\` in the worker's output, but no file on the branch prints it, as written or from a template string. ` +
      "Name a line the worker prints, in backticks on a line of its own.";
  return { evidence, printedBy, problem, ...(problem === null ? {} : { unprinted: true as const }) };
}

/** The code files tracked in `dir` that print `line`, as written or from a template string. */
export async function printing(dir: string, line: string): Promise<string[]> {
  let files: string[];
  try {
    files = (await run("git", ["ls-files", "-z"], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })).stdout.split("\0");
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const f of files.filter((x) => CODE.test(x) && !NOT_RUN.test(x))) {
    let text: string;
    try {
      text = await readFile(join(dir, f), "utf8");
    } catch {
      continue;
    }
    if (text.includes(line) || unescape(text).includes(line) || templates(text).some((t) => templateEmits(t, line))) found.push(f);
  }
  return found;
}

/** The template strings in `text` that hold a value, as written between backticks. */
function templates(text: string): string[] {
  return [...text.matchAll(/`((?:[^`\\]|\\[\s\S])*)`/g)].map((m) => m[1]!).filter((t) => t.includes("${"));
}

const unescape = (s: string) => s.replace(/\\([\s\S])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));

/**
 * The fixed text of the template string `template`, as written between backticks, split where each `${...}` value
 * stands. A value ends at the `}` that closes its `${`, counting braces and skipping quoted strings in its code.
 */
export function fixedParts(template: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let i = 0;
  while (i < template.length) {
    const c = template[i]!;
    if (c === "\\") {
      cur += template.slice(i, i + 2);
      i += 2;
    } else if (c === "$" && template[i + 1] === "{") {
      parts.push(cur);
      cur = "";
      let depth = 1;
      i += 2;
      while (i < template.length && depth > 0) {
        const d = template[i]!;
        if (d === "'" || d === "\"") {
          i++;
          while (i < template.length && template[i] !== d) i += template[i] === "\\" ? 2 : 1;
        } else if (d === "{") depth++;
        else if (d === "}") depth--;
        i++;
      }
    } else {
      cur += c;
      i++;
    }
  }
  parts.push(cur);
  return parts.map(unescape);
}

/** The words in `s`: runs without spaces that hold a letter. */
const words = (s: string) => s.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;

/**
 * Whether the template string `template`, as written between backticks, prints a line holding `line`. Each value takes
 * any text, and `line` may start inside the fixed text before a value and end inside the fixed text after one. The
 * fixed text `line` takes must hold at least LOG_LINE_MIN_WORDS words, so a template of values alone, or a line whose
 * fixed words differ, prints no line the check can tell. It matches with plain string search, so a long template
 * costs time in proportion to its length.
 */
export function templateEmits(template: string, line: string): boolean {
  const fixed = fixedParts(template);
  if (fixed.some((f) => f.includes(line))) return true;
  if (fixed.length < 2) return false;
  // How much of `line` each fixed part can start it with (a suffix of the part) or end it with (a prefix of the part).
  const starts = (f: string) => {
    const out: number[] = [];
    for (let n = Math.min(f.length, line.length); n >= 0; n--) if (f.endsWith(line.slice(0, n))) out.push(n);
    return out;
  };
  const ends = (f: string) => {
    const out: number[] = [];
    for (let n = Math.min(f.length, line.length); n >= 0; n--) if (f.startsWith(line.slice(line.length - n))) out.push(n);
    return out;
  };
  const endsOf = fixed.map(ends);
  for (let i = 0; i < fixed.length - 1; i++) {
    for (const s of starts(fixed[i]!)) {
      // Fixed parts between part i and part j are found leftmost, after the start, each after a value.
      let pos = s;
      let taken = words(line.slice(0, s));
      for (let j = i + 1; j < fixed.length; j++) {
        for (const e of endsOf[j]!) {
          if (pos <= line.length - e && taken + words(line.slice(line.length - e)) >= LOG_LINE_MIN_WORDS) return true;
        }
        const at = line.indexOf(fixed[j]!, pos);
        if (at < 0) break;
        pos = at + fixed[j]!.length;
        taken += words(fixed[j]!);
      }
    }
  }
  return false;
}
