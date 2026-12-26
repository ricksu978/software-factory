// #1409: the check behind the detached-start unit test. A program started detached gets a console window of its own on
// Windows, and a signal to its process group doesn't reach it there, so the program is left running.
//
// It reads each file as text and looks for the setting `detached` given the literal `true`. A value it can't read as
// `true`, such as a constant's name, passes. Code inside a string or a template literal is read as code too, since a test
// may write that text to a file and run it, and what it finds there is named by the line of the file that holds it.
// A comment with a word in it on the same line excuses a start. A comment inside a program's text counts for that text
// alone, so the `//` of a URL in a string excuses nothing outside the string.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One program started detached whatever the platform: its file, relative to the repo with `/` separators, and the line that holds the setting. */
export type DetachedStart = { file: string; line: number };
/** `report` is the unit test's failure message, which names each place as `<file>:<line>`; empty when `ok`. */
export type DetachedStartResult = { ok: boolean; findings: DetachedStart[]; report: string };

/** Some code, with the line of the file each of its characters comes from. */
type Code = { text: string; lines: number[] };

/** Keywords and characters after which a `/` opens a regex literal rather than dividing. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))$/;
/** A regex literal at the start of the text: a `/` inside a `[...]` class doesn't close it. */
const REGEX = /\/(?:[^\\/[\n]|\\.|\[(?:[^\\\]\n]|\\.)*\])+\//y;
const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
const SETTING = /(?<![\w$.])["']?detached["']?\s*:\s*true(?![\w$])/g;

/** Splits code into itself with its comments, regexes and literals blanked, the lines whose comments hold a word, and its literals' texts. */
function read({ text, lines }: Code): { code: string; commented: Set<number>; literals: Code[] } {
  const out = text.split("");
  const commented = new Set<number>();
  const literals: Code[] = [];
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  /** The last few characters of code read, each run of space as one, enough to hold a keyword. */
  let last = "";

  /** Reads the literal opened at `at`, and gives back the index past it. */
  const literal = (at: number): number => {
    const quote = text[at];
    const inside: Code = { text: "", lines: [] };
    const take = (c: string, from: number) => {
      inside.text += c;
      inside.lines.push(lines[from]);
    };
    let i = at + 1;
    let plainFrom = i;
    while (i < text.length && text[i] !== quote && (quote === "`" || text[i] !== "\n")) {
      if (text[i] === "\\" && i + 1 < text.length) {
        if (text[i + 1] !== "\n") take(ESCAPES[text[i + 1]] ?? text[i + 1], i);
        i += 2;
      } else if (quote === "`" && text[i] === "$" && text[i + 1] === "{") {
        // What the hole gives isn't known, so a value stands in for it.
        take("0", i);
        blank(plainFrom, i + 2);
        last = "{";
        i = plainFrom = walk(i + 2, true) + 1;
      } else take(text[i], i++);
    }
    // A quoted key keeps its name.
    if (inside.text !== "detached") blank(plainFrom, Math.min(i, text.length));
    literals.push(inside);
    last = quote;
    return i + 1;
  };

  /** Reads code from `i` to its end, or, in a template's hole, to the `}` that closes it, whose index it gives back. */
  function walk(i: number, hole: boolean): number {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        const line = text[i + 1] === "/";
        const close = text.indexOf(line ? "\n" : "*/", i + 2);
        const end = close < 0 ? text.length : line ? close : close + 2;
        for (let k = i; k < end; k++) if (/[\p{L}\p{N}]/u.test(text[k])) commented.add(lines[k]);
        blank(i, end);
        i = end;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        i = literal(i);
        continue;
      }
      if (c === "/" && BEFORE_REGEX.test(last.trimEnd())) {
        REGEX.lastIndex = i;
        const regex = REGEX.exec(text);
        if (regex) {
          blank(i, i + regex[0].length);
          i += regex[0].length;
          last = ")";
          continue;
        }
      }
      if (c === "{") depth++;
      else if (c === "}" && depth-- === 0 && hole) return i;
      if (!/\s/.test(c)) last = `${last}${c}`.slice(-12);
      else if (!last.endsWith(" ")) last += " ";
      i++;
    }
    return i;
  }

  walk(0, false);
  return { code: out.join(""), commented, literals };
}

/** The lines of `code`, and of the programs in its literals, that start a program detached and that no comment excuses. */
function unexcused(code: Code, excused: ReadonlySet<number>): number[] {
  if (!code.text.includes("detached")) return [];
  const r = read(code);
  const fine = new Set([...excused, ...r.commented]);
  const here = [...r.code.matchAll(SETTING)].map((m) => code.lines[m.index + m[0].indexOf("detached")]).filter((line) => !fine.has(line));
  return [...here, ...r.literals.flatMap((l) => unexcused(l, fine))];
}

/** The lines of a file's `source` that start a program detached whatever the platform and don't say why, in order. */
export function startsIn(source: string): number[] {
  let line = 1;
  const lines = Array.from({ length: source.length }, (_, i) => (source[i] === "\n" ? line++ : line));
  return [...new Set(unexcused({ text: source, lines }, new Set()))].sort((a, b) => a - b);
}

/** Every `.ts`, `.mjs` and `.js` file under `dir` of the repo at `root`, installed packages aside, relative to `root`. */
function filesUnder(root: string, dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : filesUnder(root, path);
    return e.isFile() && /\.(?:ts|mjs|js)$/.test(e.name) ? [path] : [];
  });
}

/** Reads every `.ts`, `.mjs` and `.js` file under `src/` and `features/` of the repo at `root`. */
export function detachedStarts(root: string): DetachedStartResult {
  const findings = ["features", "src"].flatMap((dir) => filesUnder(root, dir)).sort()
    .flatMap((file) => startsIn(readFileSync(join(root, file), "utf8")).map((line) => ({ file, line })));
  if (findings.length === 0) return { ok: true, findings, report: "" };
  const report = [
    "These lines start a program detached whatever the platform. On Windows that opens a console window, and a signal to the program's group doesn't reach it, so it's left running:",
    ...findings.map((f) => `  ${f.file}:${f.line}`),
    "Start it with `detached: GROUPS` and stop it with signalGroup, both from the process-group module in src/core, or say on the same line, in a comment, why it must be detached on Windows too or never runs there.",
  ].join("\n");
  return { ok: false, findings, report };
}
