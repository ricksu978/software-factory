// #783, #1209: the guard that keeps any test's result from depending on how busy the machine is. A check of elapsed
// time, a wait that gives up after a few seconds, or a fixed sleep before an assertion fails on a busy test machine with
// nothing wrong. Fake timers, or a count of the work in flight, show the same thing without it.
//
// The guard reads every `.feature` file under `features/`, every step definition under `features/steps/`, and every
// unit test, a `*.test.ts` file under `src/` or `web/src/`, of a repo.
// - A feature file's step bounds elapsed time when it says something finishes, arrives or is done within a time:
//   "in under 1.5 seconds", "within 500 ms", "less than 2 seconds", "at most 30 seconds", "no more than 1 minute". A
//   time that bounds nothing, such as "began waiting 5 minutes ago" or "the step's time limit is 60 seconds", isn't
//   one, nor is a time on a fake clock, the step saying "fake clock" or "on its clock". A Scenario Outline's step is
//   also read with each Examples row put in for its `<placeholders>`, so a limit set through a placeholder counts.
// - A step definition or unit test bounds elapsed time when it compares a difference of two clock readings,
//   `Date.now()` or `performance.now()`, or a name holding one's reading, less an earlier reading, with an upper limit:
//   inline, or through a name or property it kept the difference in, bare or wrapped in a call such as `Math.round(`.
//   A difference it only logs, a time it builds from `Date.now()`, or a check that something took at least a given
//   time, isn't one. Each statement is judged whole, so an `assert.ok(` wrapped onto several lines counts, and the
//   comparison counts when its statement asserts or throws, or it is an `if`'s condition whose block does, so a loop
//   that polls until a deadline isn't one. The earlier reading may be a method's, such as `since.getTime()`.
// - A step definition or unit test holds a short wait when it gives up waiting after less than 60 real seconds, as
//   `timers` reads a wait: a deadline, a timer that rejects, `AbortSignal.timeout`, a `timeout` or `timeoutMs` option
//   such as `{ timeout: 5_000 }`, or a polling loop whose condition holds its deadline; or as #1211's `checkSource`
//   reads one that gives up early: a race against a sleep or timer, or against a function of the file's own that
//   sleeps, a short limit given to a wait helper, a deadline kept in a named constant, or a loop that counts its
//   sleeps. A date built from `Date.now()` is no wait, and a wait on a fake clock is none.
// - A step definition sleeps before an assertion when it sleeps for a fixed real time and then asserts something in
//   the same block: `sleep`, `delay` or a name the file imports `node:timers/promises`'s `setTimeout` under, or a
//   `setTimeout` that resolves an awaited promise, in its statement or its block, its callback the promise's own
//   resolver or a function that only calls it, bare or as a block, `() => { resolve(); }` (#1312). A callback that
//   calls anything else isn't one. A sleep that is the body of a polling loop, bare or straight in its block, isn't one,
//   looked for from where the sleep is awaited, nor is a timer in a `Promise.race`.
// Text in double quotes in a step is the step's data, not its claim, so a step that quotes another isn't read as one.
// Each such break of the rule is a finding naming the file and its line, with what to use in its place.
//
// The allowlist, ALLOWLIST_FILE in the repo, is a JSON object from a file's repo-relative path to the number of breaks
// of the rule, of every kind together, it holds, and the written reason they read the real clock:
// `{ "features/pbi-123-x.feature": { "checks": 2, "reason": "..." } }`. An entry without a reason is an error. A file
// on it must hold just that many, so the allowlist can only shrink (#1312). One that holds more is a finding naming the
// file, saying how many it holds and how many its allowlist lets it hold. One that holds fewer is a finding that says
// the number to write as its entry, and one that holds none, or a file the guard doesn't read, such as one that's gone,
// is a finding that says to remove its entry. A file not on it may hold none. A repo without the file has an empty
// allowlist.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { checkSource } from "../testing/wait-check.ts";

export const ALLOWLIST_FILE = "src/bdd/elapsed-guard-allowlist.json";

/** What a finding suggests in place of a time limit. */
export const ALTERNATIVE = "use fake timers, or a count of the work in flight, in place of a time limit";

/** One elapsed-time check the guard turned down, or one file holding more than its allowlist lets it. */
export type ElapsedFinding = { file: string; line?: number; message: string };

/** What the guard says of a repo: whether it passes, each finding, and the report it prints. */
export type GuardResult = { ok: boolean; findings: ElapsedFinding[]; report: string };

const STEP = /^\s*(?:Given|When|Then|And|But|\*)\s/;
const TIME = String.raw`[0-9][0-9._]* ?(?:ms|milliseconds?|s|secs?|seconds?|minutes?)\b`;
/** "in under 1.5 seconds", "within 500 ms", "less than 2 seconds", "at most 30 seconds", "no more than 1 minute". */
const BOUNDS_TIME = new RegExp(String.raw`\b(?:(?:in )?(?:under|less than|at most|no more than)|within) ${TIME}`, "i");
/** A step about a fake clock: its time is the fake clock's, which no busy machine can push past a limit. */
const FAKE_CLOCK = /\bfake clock\b|\bon its clock\b/i;
/** Text in double quotes, with any `\"` inside it. */
const QUOTED = /"(?:[^"\\]|\\.)*"/g;

const OUTLINE = /^\s*Scenario (?:Outline|Template):/;
const EXAMPLES = /^\s*(?:Examples|Scenarios):/;
/** A keyword that ends a Scenario Outline: the next scenario, background, rule or feature. */
const ENDS_OUTLINE = /^\s*(?:Scenario|Background|Rule|Feature|Example):/;
const ROW = /^\s*\|/;

/** A table row's cells, trimmed, with each `\|` kept as a bar inside its cell. */
function cells(row: string): string[] {
  return row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** Whether a step's text bounds elapsed time. */
function boundsTime(step: string): boolean {
  const claim = step.replace(QUOTED, '""');
  return BOUNDS_TIME.test(claim) && !FAKE_CLOCK.test(claim);
}

/**
 * The lines, by number, of a feature file's steps that bound elapsed time. A Scenario Outline's step is read once as
 * written and once with each of its Examples rows put in for its `<placeholders>`, so `in under <limit>` with
 * `| 1.5 seconds |` in its table is a check, as `in under <ms> ms` with `| 1500 |` is.
 */
export function featureChecks(text: string): number[] {
  const out = new Set<number>();
  /** The current outline's steps, by line number, while one is open. */
  let outline: { line: number; text: string }[] | null = null;
  /** The current Examples table's header, once read; null outside a table or before its header. */
  let header: string[] | null = null;
  let inExamples = false;
  text.split("\n").forEach((l, i) => {
    if (OUTLINE.test(l)) {
      outline = [];
      inExamples = false;
      header = null;
      return;
    }
    if (ENDS_OUTLINE.test(l)) {
      outline = null;
      inExamples = false;
      header = null;
      return;
    }
    if (EXAMPLES.test(l)) {
      inExamples = outline !== null;
      header = null;
      return;
    }
    if (STEP.test(l)) {
      if (boundsTime(l)) out.add(i + 1);
      if (outline && !inExamples) outline.push({ line: i + 1, text: l });
      return;
    }
    if (inExamples && outline && ROW.test(l)) {
      const row = cells(l);
      if (!header) {
        header = row;
        return;
      }
      const values = new Map(header.map((h, k) => [h, row[k] ?? ""]));
      for (const step of outline) {
        const filled = step.text.replace(/<([^<>]+)>/g, (m, name: string) => values.get(name) ?? m);
        if (boundsTime(filled)) out.add(step.line);
      }
    }
  });
  return [...out].sort((a, b) => a - b);
}

/** Keywords after which a `/` opens a regex literal rather than dividing. */
const BEFORE_REGEX_WORD = /(?:^|[^\w$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;
/** Characters after which a `/` opens a regex literal rather than dividing. */
const BEFORE_REGEX_CHAR = new Set([..."(,=:[!&|?{};+-*%<>~^"]);

/**
 * The code with each comment, string, template text and regex literal blanked to spaces, keeping every newline, so
 * offsets and line numbers hold. A string's text is data, not code: code a step definition writes to a file isn't its
 * own check. A regex literal is skipped whole, `/` inside a `[...]` class included, so a quote, a backtick or a `/*` in
 * one opens nothing. A template's `${...}` is code, read as code up to its matching `}`, nested templates included.
 */
function blank(code: string): string {
  const out = code.split("");
  const wipe = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  /** For each template `${...}` open around the scan, the depth of `{` opened inside it. */
  const holes: number[] = [];
  /** The last code that wasn't space or a comment: what tells a regex literal from a division. */
  let last = "";
  let i = 0;
  /** Scans template text from `i`, just past a backtick or a hole's `}`, to its closing backtick or next `${`. */
  const template = () => {
    let j = i;
    while (j < code.length && code[j] !== "`" && !(code[j] === "$" && code[j + 1] === "{")) j += code[j] === "\\" ? 2 : 1;
    wipe(i, Math.min(j, code.length));
    if (code[j] === "$") {
      holes.push(0);
      i = j + 2;
      last = "{";
    } else {
      i = Math.min(j + 1, code.length);
      last = "`";
    }
  };
  while (i < code.length) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      let j = code.indexOf("\n", i);
      if (j < 0) j = code.length;
      wipe(i, j);
      i = j;
    } else if (c === "/" && code[i + 1] === "*") {
      let j = code.indexOf("*/", i + 2);
      j = j < 0 ? code.length : j + 2;
      wipe(i, j);
      i = j;
    } else if (c === "/" && (last === "" || BEFORE_REGEX_CHAR.has(last.slice(-1)) || BEFORE_REGEX_WORD.test(last))) {
      let j = i + 1;
      let inClass = false;
      while (j < code.length && code[j] !== "\n" && (inClass || code[j] !== "/")) {
        if (code[j] === "\\") j++;
        else if (code[j] === "[") inClass = true;
        else if (code[j] === "]") inClass = false;
        j++;
      }
      wipe(i + 1, Math.min(j, code.length));
      i = Math.min(j + 1, code.length);
      last = "/x";
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < code.length && code[j] !== c && code[j] !== "\n") j += code[j] === "\\" ? 2 : 1;
      j = Math.min(j + 1, code.length);
      wipe(i + 1, j - 1);
      i = j;
      last = c;
    } else if (c === "`") {
      i++;
      template();
    } else if (c === "}" && holes.length && holes[holes.length - 1] === 0) {
      holes.pop();
      i++;
      template();
    } else {
      if (holes.length && c === "{") holes[holes.length - 1]++;
      else if (holes.length && c === "}") holes[holes.length - 1]--;
      if (/[\w$]/.test(c)) {
        let j = i;
        while (j < code.length && /[\w$]/.test(code[j])) j++;
        last = code.slice(i, j);
        i = j;
      } else {
        // A `!` after a name or a closing bracket is TypeScript's non-null `!`, `d.timeoutMs! / 1_000`, after which a
        // `/` divides.
        if (!/\s/.test(c) && !(c === "!" && /[\w$)\]]$/.test(last))) last = c;
        i++;
      }
    }
  }
  return out.join("").replace(/=>|<<|>>/g, "  ");
}

const ID = String.raw`[A-Za-z_$][\w$]*`;
/** A `new Promise`'s optional type arguments, one level of nesting deep, as `<void>` or `<Map<string, number>>`. */
const TYPE_ARGS = String.raw`(?:<(?:[^<>]|<[^<>]*>)*>)?`;
/** A parameter list whose types may hold one level of parentheses, as `(resolve: (v?: unknown) => void)`. */
const PARAMS = String.raw`\((?:[^()]|\([^()]*\))*\)`;
const NOW = String.raw`(?:performance|Date)\.now\(\)`;
const CMP = String.raw`(?:<=?|>=?)`;
/** What may sit between a duration and its comparison: arithmetic, numbers and closing brackets. */
const TAIL = String.raw`[\s)*/+\-\d._]*`;
/** What may sit between a comparison and a duration: arithmetic, numbers and opening brackets. */
const HEAD = String.raw`[\s(*/+\-\d._]*`;
/** Calls and brackets a duration may be wrapped in, such as `Math.round(`. */
const WRAP = String.raw`(?:[\w$.]+\(\s*|\(\s*)*`;
const ASSERTS = /\bassert\b|\bexpect\(|\bthrow\b/;
const esc = (s: string) => s.replace(/[$]/g, "\\$");

/** The offset of the bracket that closes the one at `open`, or -1. */
function closing(text: string, open: number): number {
  const o = text[open];
  const c = o === "(" ? ")" : "}";
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === o) depth++;
    else if (text[k] === c && --depth === 0) return k;
  }
  return -1;
}

/**
 * Whether the comparison at `at` sits in the condition of an `if (...)` opened in the statement from `from`, whose
 * `{ ... }` block asserts or throws: `if (el > 1500) { console.log(el); throw ... }` is one check, though the split
 * at `;` leaves the `throw` in a later piece.
 */
function ifBlockAsserts(text: string, from: number, at: number): boolean {
  for (const m of text.slice(from, at).matchAll(/\bif\s*\(/g)) {
    const open = from + (m.index ?? 0) + m[0].length - 1;
    const shut = closing(text, open);
    if (shut < at) continue;
    const brace = text.slice(shut + 1).search(/\S/);
    if (brace < 0 || text[shut + 1 + brace] !== "{") continue;
    const start = shut + 1 + brace;
    const end = closing(text, start);
    if (ASSERTS.test(text.slice(start, end < 0 ? text.length : end))) return true;
  }
  return false;
}

/**
 * The lines, by number, of a step definition or unit test that compare a difference of two clock readings with an
 * upper limit. A difference is `Date.now()` or `performance.now()`, or a name that holds one's reading, less an earlier
 * reading. It counts inline, or through a name or a property it was kept in, bare or wrapped in a call such as
 * `Math.round(`. Each statement, up to a `;` or `}`, is judged whole, so an `assert.ok(` wrapped onto several lines
 * counts. The comparison counts when its statement asserts or throws, or it is an `if`'s condition whose block does,
 * so a loop that polls until a deadline isn't one. An asserted comparison is an upper limit when it says the duration
 * is below the limit; an `if`'s condition, which says what fails, is one when it says the duration is above it. A
 * check that something took at least a given time, `assert.ok(Date.now() - t0 >= 500)`, is no upper limit (#1209).
 */
export function clockChecks(code: string): number[] {
  const text = blank(code);
  const readings = new Set<string>();
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.])(${ID})\s*=\s*${NOW}\s*(?=[;,)}\n]|$)`, "g"))) readings.add(m[1]);
  const later = readings.size ? `|(?<![\\w$.])(?:${[...readings].map(esc).join("|")})` : "";
  // The earlier reading may be a name, a property, an index, or a method's reading of one, such as `since.getTime()`,
  // each with TypeScript's non-null `!`, such as `c.startedAt!` or `times[0]!`.
  const part = String.raw`(?:\(\s*\))?(?:!(?!=)|\[[^\[\]]*\])*`;
  const diff = String.raw`(?:${NOW}${later})\s*-\s*${ID}${part}(?:\.${ID}${part})*`;
  const names = new Set<string>();
  const props = new Set<string>();
  for (const m of text.matchAll(new RegExp(String.raw`(?:(\.)|(?<![\w$.]))(${ID})\s*(?::\s*number\s*)?=(?![=>])\s*${WRAP}${diff}`, "g"))) {
    (m[1] ? props : names).add(m[2]);
  }
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.?])(${ID})\s*:\s*${WRAP}${diff}`, "g"))) props.add(m[1]);
  const kept = [
    ...[...names].map((k) => String.raw`(?<![\w$.])${esc(k)}(?![\w$])`),
    ...[...props].map((k) => String.raw`\.${esc(k)}(?![\w$])`),
  ];
  const duration = kept.length ? `(?:${diff}|${kept.join("|")})` : diff;
  const compared = new RegExp(String.raw`${duration}${TAIL}${CMP}|${CMP}${HEAD}${WRAP}${duration}`, "g");
  const out = new Set<number>();
  let from = 0;
  for (const m of [...text.matchAll(/[;}]/g), { index: text.length }]) {
    const stmt = text.slice(from, m.index);
    compared.lastIndex = 0;
    for (let hit = compared.exec(stmt); hit; hit = compared.exec(stmt)) {
      const condition = inIfCondition(text, from, from + hit.index);
      if (!(condition ? ifBlockAsserts(text, from, from + hit.index) || ASSERTS.test(stmt) : ASSERTS.test(stmt))) continue;
      // The comparison opens the match, or closes it: its line is the check's line.
      const opensWith = /^[<>]/.test(hit[0]);
      const at = opensWith ? 0 : hit[0].search(/[<>]=?$/);
      // Whether the comparison says the duration is below the limit: `d < n`, or `n > d`.
      const below = (hit[0][at] === "<") !== opensWith;
      if (below !== condition) out.add(lineAt(text, from + hit.index + at));
    }
    from = (m.index ?? text.length) + 1;
  }
  return [...out].sort((a, b) => a - b);
}

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

/** Whether the offset `at` sits inside the condition of an `if (...)` opened in the text from `from`. */
function inIfCondition(text: string, from: number, at: number): boolean {
  for (const m of text.slice(from, at).matchAll(/\bif\s*\(/g)) {
    const shut = closing(text, from + (m.index ?? 0) + m[0].length - 1);
    if (shut < 0 || shut >= at) return true;
  }
  return false;
}

/** The longest a wait may give up after: a shorter one can give up on a busy machine with nothing wrong (#1209). */
export const LONGEST_SHORT_WAIT_MS = 60_000;

/** What a finding of a short wait says to use in its place. */
export const SHORT_WAIT_ALTERNATIVE = "give up after 60 seconds or more, or wait on a fake clock, in place of the short wait";

/** What a finding of a fixed sleep followed by an assertion says to use in its place. */
export const SLEEP_ALTERNATIVE = "wait until what the assertion checks has happened, giving up after 60 seconds or more, or move a fake clock, in place of the fixed sleep";

/**
 * The milliseconds an expression of number literals gives, such as `10_000`, `5 * 1000` or `(2 * 60_000)`, or
 * undefined for any other expression, such as a name.
 */
export function evalMs(expr: string): number | undefined {
  const src = expr.replace(/\s+/g, "");
  if (!/^[\d_.*+\-/()]+$/.test(src)) return undefined;
  const tokens = src.match(/\d[\d_]*(?:\.\d+)?|\.\d+|[*+\-/()]/g) ?? [];
  if (tokens.join("") !== src) return undefined;
  let k = 0;
  const atom = (): number => {
    const t = tokens[k++];
    if (t === "(") {
      const v = sum();
      if (tokens[k++] !== ")") return NaN;
      return v;
    }
    if (t === "-") return -atom();
    return t === undefined ? NaN : Number(t.replace(/_/g, ""));
  };
  const product = (): number => {
    let v = atom();
    while (tokens[k] === "*" || tokens[k] === "/") v = tokens[k++] === "*" ? v * atom() : v / atom();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (tokens[k] === "+" || tokens[k] === "-") v = tokens[k++] === "+" ? v + product() : v - product();
    return v;
  };
  const v = sum();
  return k === tokens.length && Number.isFinite(v) ? v : undefined;
}

/** The arguments of the call whose `(` is at `open`, split at the top-level commas, with each one's offset. */
function args(text: string, open: number): { text: string; at: number }[] {
  const shut = closing(text, open);
  const end = shut < 0 ? text.length : shut;
  const out: { text: string; at: number }[] = [];
  let depth = 0;
  let start = open + 1;
  for (let k = open + 1; k < end; k++) {
    const c = text[k];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push({ text: text.slice(start, k), at: start });
      start = k + 1;
    }
  }
  if (text.slice(start, end).trim() !== "") out.push({ text: text.slice(start, end), at: start });
  return out;
}

/**
 * A timer's callback that gives up: it rejects or throws. One that aborts or destroys something may be the behaviour
 * a test sets up, such as a fake server that drops its socket, so it isn't read as one.
 */
const GIVES_UP = /\breject\b|\bthrow\b/;
/**
 * A timer's callback that only calls one name, the name captured: the name itself, or a function that calls it and
 * does nothing else, an arrow, an async arrow or a function expression, bare or as the one statement of its block,
 * maybe after `return` or `void`: `() => resolve()`, `async () => { resolve(); }`, `function () { return resolve(); }`
 * (#1312). It is a sleep only when the name is the resolver of the promise around the timer. `blank` wiped each `=>`,
 * so the pattern reads an arrow without it.
 */
const RESOLVES = new RegExp(
  String.raw`^\s*(?:(${ID})|(?:async\s*)?\(\s*\)\s*(?:void\s+)?(${ID})\s*\([^()]*\)|(?:(?:async\s*)?\(\s*\)|(?:async\s+)?function\s*(?:${ID}\s*)?\(\s*\))\s*\{\s*(?:(?:return|void)\s+)?(${ID})\s*\([^()]*\)\s*;?\s*\})\s*$`,
);
/** An `import { setTimeout as pause } from "node:timers/promises"`: the names the file sleeps under. */
const TIMERS_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*["'](?:node:)?timers\/promises["']/g;

/** A timer: where it is, its time, its kind, and, for a sleep in a promise's block, where the awaited promise opens. */
type Timer = { at: number; ms: number; kind: "gives-up" | "sleep"; awaitedAt?: number };

/**
 * Each real timer in the code with a fixed time: a wait that gives up after it, or a fixed sleep. A wait that gives up
 * is a deadline kept in a name, `const deadline = Date.now() + 10_000`, a `setTimeout` whose callback rejects or
 * throws, an `AbortSignal.timeout(...)`, a `timeout` or `timeoutMs` option, such as `{ timeout: 5_000 }`, or a polling
 * loop whose condition holds its deadline, `while (Date.now() < start + 10_000)`. A timer in a `Promise.race` is left
 * to `checkSource`, which reads it with the race. A fixed sleep is an awaited `sleep(...)` or `delay(...)`, or a name
 * the file imports `node:timers/promises`'s `setTimeout` under, a one-argument `setTimeout(...)` of
 * `node:timers/promises`, or a `setTimeout` that resolves an awaited promise, in its statement or its block, unless it
 * is the body of a polling loop, bare or in its block. A time not written in number
 * literals, such as a name, gives no wait that gives up, as its length can't be told. A fake clock's move, such as
 * `clock.tickAsync(5_000)` or `t.mock.timers.tick(5_000)`, is none of these.
 */
function timers(text: string, code: string): Timer[] {
  const out: Timer[] = [];
  /** Each `Promise.race(...)`'s range: `checkSource` reads a timer in one as a wait that gives up. */
  const races = [...text.matchAll(/\bPromise\s*\.\s*race\s*\(/g)].map((m) => {
    const open = m.index + m[0].length - 1;
    const shut = closing(text, open);
    return { from: open, to: shut < 0 ? text.length : shut };
  });
  const inRace = (at: number) => races.some((r) => r.from < at && at < r.to);
  /**
   * Where the timer at `at` is awaited, or -1: at the timer itself when its statement awaits, or at the `new Promise`
   * whose block it sits in when that promise is awaited.
   */
  const awaited = (at: number) => {
    if (/\bawait\b/.test(statement(at))) return at;
    const brace = unmatchedBrace(text, at);
    if (brace < 0) return -1;
    const opened = new RegExp(String.raw`\bnew\s+Promise\s*${TYPE_ARGS}\s*\(\s*(?:async\s+)?(?:function\s*(?:${ID}\s*)?${PARAMS}|${PARAMS}|${ID})\s*$`).exec(text.slice(0, brace));
    return opened !== null && /\bawait\b/.test(statement(opened.index)) ? opened.index : -1;
  };
  /**
   * The name of the resolver of the innermost `new Promise(...)` whose executor holds `at`, or undefined. `blank` wiped
   * each `=>`, so the executor is read by its first parameter's name alone, whatever its type.
   */
  const resolverAt = (at: number): string | undefined => {
    let name: string | undefined;
    const executor = new RegExp(String.raw`\bnew\s+Promise\s*${TYPE_ARGS}\s*\(\s*(?:async\s+)?(?:function\s*(?:${ID}\s*)?\(\s*(${ID})\b|\(\s*(${ID})\b|(${ID})\b)`, "g");
    for (const m of text.slice(0, at).matchAll(executor)) {
      const open = text.indexOf("(", m.index + m[0].search(/Promise/));
      const shut = closing(text, open);
      if (shut < 0 || shut > at) name = m[1] ?? m[2] ?? m[3];
    }
    return name;
  };
  // The names the file imports `node:timers/promises`'s `setTimeout` under, as sleeps. The imported module's name is a
  // string, which `blank` wiped, so the import is read in the code as written.
  const sleeps = new Set(["sleep", "delay"]);
  for (const m of code.matchAll(TIMERS_IMPORT)) {
    for (const spec of m[1].split(",")) {
      const alias = /^\s*setTimeout\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(spec);
      if (alias) sleeps.add(alias[1]);
    }
  }
  /** The statement around `at`: from the last `;`, `{` or `}` before it to the next `;`. */
  const statement = (at: number) => {
    const before = Math.max(text.lastIndexOf(";", at), text.lastIndexOf("{", at), text.lastIndexOf("}", at));
    const after = text.indexOf(";", at);
    return text.slice(before + 1, after < 0 ? text.length : after);
  };
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.])${ID}\s*=\s*${NOW}\s*\+\s*([\d_.\s*+\-/()]+)`, "g"))) {
    let expr = m[1];
    // A `)` the expression doesn't open closes a call around it, such as `new Date(Date.now() + 5000)`.
    while ((expr.match(/\)/g)?.length ?? 0) > (expr.match(/\(/g)?.length ?? 0)) expr = expr.slice(0, expr.lastIndexOf(")"));
    const ms = evalMs(expr);
    if (ms !== undefined) out.push({ at: m.index + m[0].search(/(?:performance|Date)\.now/), ms, kind: "gives-up" });
  }
  for (const m of text.matchAll(/\bAbortSignal\s*\.\s*timeout\s*\(/g)) {
    const a = args(text, m.index + m[0].length - 1);
    const ms = a.length === 1 ? evalMs(a[0].text) : undefined;
    if (ms !== undefined) out.push({ at: m.index, ms, kind: "gives-up" });
  }
  // A timeout passed as an option, `{ timeout: 5_000 }` or `{ timeoutMs: 800 }`: to a test, a step, a request or a
  // child process. The property opens an object or follows a comma, so a ternary's `: ` isn't read as one.
  for (const m of text.matchAll(new RegExp(String.raw`[{,]\s*(timeout(?:Ms)?)\s*:(?!:)`, "g"))) {
    const start = m.index + m[0].length;
    let depth = 0;
    let end = start;
    for (; end < text.length; end++) {
      const c = text[end];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) break;
        depth--;
      } else if ((c === "," || c === ";") && depth === 0) break;
    }
    const ms = evalMs(text.slice(start, end));
    if (ms !== undefined) out.push({ at: m.index + m[0].indexOf(m[1]), ms, kind: "gives-up" });
  }
  // A polling loop whose condition holds its own deadline: `while (Date.now() < start + 10_000)`, or
  // `while (Date.now() - start < 10_000)`.
  const deadline = new RegExp(String.raw`${NOW}\s*<=?\s*${ID}\s*\+\s*([\d_.\s*+\-/()]+)|${NOW}\s*-\s*${ID}\s*<=?\s*([\d_.\s*+\-/()]+)`, "g");
  for (const m of text.matchAll(/\b(?:while|for)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const shut = closing(text, open);
    const cond = text.slice(open + 1, shut < 0 ? text.length : shut);
    for (const d of cond.matchAll(deadline)) {
      let expr = (d[1] ?? d[2]).replace(/&&|\|\|/g, "");
      while ((expr.match(/\)/g)?.length ?? 0) > (expr.match(/\(/g)?.length ?? 0)) expr = expr.slice(0, expr.lastIndexOf(")"));
      const ms = evalMs(expr);
      if (ms !== undefined) out.push({ at: open + 1 + (d.index ?? 0), ms, kind: "gives-up" });
    }
  }
  for (const m of text.matchAll(/(?<![\w$.])setTimeout\s*\(/g)) {
    const a = args(text, m.index + m[0].length - 1);
    if (a.length === 1) {
      const ms = evalMs(a[0].text);
      const from = awaited(m.index);
      if (ms !== undefined && from >= 0) out.push({ at: m.index, ms, kind: "sleep", awaitedAt: from });
      continue;
    }
    // A timer in a race is a wait that gives up, which `checkSource` reads with the race.
    if (a.length < 2 || inRace(m.index)) continue;
    const ms = evalMs(a[1].text);
    if (ms === undefined) continue;
    if (GIVES_UP.test(a[0].text)) out.push({ at: m.index, ms, kind: "gives-up" });
    else {
      // A callback that calls something other than the promise's own resolver, such as `() => { stop(); }` beside a
      // wait for the process's exit, may be the behaviour under test, and isn't read as a sleep. A resolver the guard
      // can't read doesn't spare the timer: only a known resolver that differs does.
      const called = RESOLVES.exec(a[0].text);
      const name = called && (called[1] ?? called[2] ?? called[3]);
      const resolver = resolverAt(m.index);
      if (name && (resolver === undefined || name === resolver) && awaited(m.index) >= 0) out.push({ at: m.index, ms, kind: "sleep", awaitedAt: awaited(m.index) });
    }
  }
  const sleepCall = new RegExp(String.raw`\bawait\s+(?:${[...sleeps].map(esc).join("|")})\s*\(`, "g");
  for (const m of text.matchAll(sleepCall)) {
    const a = args(text, m.index + m[0].length - 1);
    const ms = a.length === 1 ? evalMs(a[0].text) ?? (/^\s*[A-Z][A-Z0-9_]*\s*$/.test(a[0].text) ? Number.NaN : undefined) : undefined;
    if (ms !== undefined) out.push({ at: m.index, ms, kind: "sleep" });
  }
  // A loop is looked for from where the sleep is awaited, so a sleep in a promise's block still finds the loop around it.
  return out.filter((t) => t.kind !== "sleep" || !(loopBody(text, t.awaitedAt ?? t.at) || loopBlock(text, t.awaitedAt ?? t.at))).sort((x, y) => x.at - y.at);
}

/** The offset of the innermost `{` still open at `at`, or -1. */
function unmatchedBrace(text: string, at: number): number {
  let depth = 0;
  for (let k = at - 1; k >= 0; k--) {
    if (text[k] === "}") depth++;
    else if (text[k] === "{" && depth-- === 0) return k;
  }
  return -1;
}

/**
 * Whether the offset `at` sits straight in the block of a polling loop: a `while`, a `do`, or a `for` with a
 * condition, `for (...; ...; ...)`. A sleep there waits a turn of the loop, which checks what it waits for, maybe with
 * an assertion that it is still inside its deadline, so it is no fixed sleep. A `for ... of` or `for ... in` block
 * runs over its items, and isn't one.
 */
function loopBlock(text: string, at: number): boolean {
  const brace = unmatchedBrace(text, at);
  if (brace < 0) return false;
  let k = brace - 1;
  while (k >= 0 && /\s/.test(text[k])) k--;
  if (/(?:^|[^\w$])do$/.test(text.slice(Math.max(0, k - 2), k + 1))) return true;
  if (text[k] !== ")") return false;
  let depth = 0;
  for (; k >= 0; k--) {
    if (text[k] === ")") depth++;
    else if (text[k] === "(" && --depth === 0) break;
  }
  const head = text.slice(k + 1, brace);
  const keyword = /\b(while|for(?:\s+await)?)\s*$/.exec(text.slice(Math.max(0, k - 16), k));
  if (!keyword) return false;
  return keyword[1] === "while" || head.includes(";");
}

/**
 * Whether the statement holding the offset `at` is the bare body of a `while` or `for` loop, `while (...) await
 * sleep(100);`: a sleep there polls until something holds, and is no fixed sleep.
 */
function loopBody(text: string, at: number): boolean {
  const start = Math.max(text.lastIndexOf(";", at), text.lastIndexOf("{", at), text.lastIndexOf("}", at));
  // The statement's `await`, before any `new Promise((r) => ` around a timer.
  const awaited = text.slice(start + 1, at + 1).search(/\bawait\b/);
  let k = (awaited < 0 ? at : start + 1 + awaited) - 1;
  while (k >= 0 && /\s/.test(text[k])) k--;
  if (text[k] !== ")") return false;
  let depth = 0;
  for (; k >= 0; k--) {
    if (text[k] === ")") depth++;
    else if (text[k] === "(" && --depth === 0) break;
  }
  return /\b(?:while|for)\s*$/.test(text.slice(Math.max(0, k - 10), k));
}

/** A short wait the guard turned down: its line, and how long it waits before it gives up, when that is known. */
export type ShortWait = { line: number; ms?: number };

/**
 * The waits in a step definition or unit test that give up after less than 60 real seconds, each with its line: those
 * `timers` reads, and each wait #1211's `checkSource` reads as giving up early on a line `timers` named none on, such
 * as a race against a sleep, a short limit given to a wait helper, a deadline kept in a named constant, or a loop that
 * counts its sleeps.
 */
export function shortWaits(code: string): ShortWait[] {
  const text = blank(code);
  const out: ShortWait[] = timers(text, code).filter((t) => t.kind === "gives-up" && t.ms < LONGEST_SHORT_WAIT_MS).map((t) => ({ line: lineAt(text, t.at), ms: t.ms }));
  const named = new Set(out.map((w) => w.line));
  for (const f of checkSource(code, { guard: true })) {
    if (f.kind !== "gives-up-early" || named.has(f.line)) continue;
    named.add(f.line);
    out.push(f.ms === undefined ? { line: f.line } : { line: f.line, ms: f.ms });
  }
  return out.sort((a, b) => a.line - b.line);
}

const ASSERTION = /\bassert\b|\bexpect\s*\(/;

/**
 * The lines, by number, of a step definition's fixed sleeps followed by an assertion in the same block: the step's
 * function, or the file's top level. A sleep that is the body of a polling loop, bare or straight in its block, waits
 * a turn of the loop, so it isn't one, though the loop asserts it is still inside its deadline.
 */
export function sleepAsserts(code: string): number[] {
  const text = blank(code);
  const out = new Set<number>();
  for (const t of timers(text, code).filter((x) => x.kind === "sleep")) {
    // The scan for an assertion starts where the sleep is awaited, past the block of a promise it sits in.
    const start = t.awaitedAt ?? t.at;
    let depth = 0;
    let end = text.length;
    for (let k = start; k < text.length; k++) {
      if (text[k] === "{") depth++;
      else if (text[k] === "}" && --depth < 0) {
        end = k;
        break;
      }
    }
    // A sleep in a promise's block ends its statement at the first `;` past that block.
    const block = start < t.at ? closing(text, unmatchedBrace(text, t.at)) : -1;
    const after = text.indexOf(";", block >= 0 ? block : t.at);
    if (after >= 0 && after < end && ASSERTION.test(text.slice(after + 1, end))) out.add(lineAt(text, t.at));
  }
  return [...out].sort((a, b) => a - b);
}

/** One file on the allowlist: how many elapsed-time checks it may hold, and why its checks must read the real clock. */
export type AllowEntry = { checks: number; reason: string };

/** The repo's allowlist, each file with the elapsed-time checks it may hold and the reason, or null for none read. */
export function readAllowlist(root: string): Map<string, AllowEntry> | null {
  const file = join(root, ALLOWLIST_FILE);
  if (!existsSync(file)) return null;
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const out = new Map<string, AllowEntry>();
  for (const [path, v] of Object.entries(raw)) {
    const e = (v ?? {}) as Partial<AllowEntry>;
    const n = e.checks;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw new Error(`${ALLOWLIST_FILE}: "${path}" holds ${JSON.stringify(v)}, without a count of checks`);
    if (typeof e.reason !== "string" || e.reason.trim() === "") throw new Error(`${ALLOWLIST_FILE}: "${path}" gives no reason its checks must read the real clock`);
    out.set(path, { checks: n, reason: e.reason });
  }
  return out;
}

function walk(dir: string, keep: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, keep));
    else if (keep(e.name)) out.push(p);
  }
  return out;
}

const rel = (root: string, p: string) => relative(root, p).split(sep).join("/");

/** One break of the rule in a file: its line and what the finding says of it. */
type Break = { line: number; message: string };

/** The breaks of the rule in a step definition or unit test: upper limits on a clock difference, and short waits. */
function codeBreaks(code: string): Break[] {
  return [
    ...clockChecks(code).map((line) => ({ line, message: `a comparison of a clock difference with an upper limit: ${ALTERNATIVE}` })),
    ...shortWaits(code).map((w) => ({ line: w.line, message: `a wait that gives up after ${w.ms === undefined ? "less than 60 seconds" : `${w.ms} ms, less than 60 seconds`}: ${SHORT_WAIT_ALTERNATIVE}` })),
  ];
}

/** Runs the guard over the repo at `root`. */
export function elapsedGuard(root: string): GuardResult {
  const allow = readAllowlist(root) ?? new Map<string, AllowEntry>();
  const files: { file: string; breaks: Break[] }[] = [];
  const read = (p: string) => readFileSync(p, "utf8");
  for (const p of walk(join(root, "features"), (n) => n.endsWith(".feature")).sort()) {
    files.push({ file: rel(root, p), breaks: featureChecks(read(p)).map((line) => ({ line, message: `a step that bounds elapsed time: ${ALTERNATIVE}` })) });
  }
  for (const p of walk(join(root, "features", "steps"), (n) => /\.[cm]?[jt]s$/.test(n)).sort()) {
    const code = read(p);
    const sleeps = sleepAsserts(code).map((line) => ({ line, message: `a fixed sleep followed by an assertion: ${SLEEP_ALTERNATIVE}` }));
    files.push({ file: rel(root, p), breaks: [...codeBreaks(code), ...sleeps] });
  }
  for (const dir of ["src", join("web", "src")]) {
    for (const p of walk(join(root, dir), (n) => n.endsWith(".test.ts")).sort()) files.push({ file: rel(root, p), breaks: codeBreaks(read(p)) });
  }
  const findings: ElapsedFinding[] = [];
  const readFiles = new Set(files.map((f) => f.file));
  for (const f of files) {
    const breaks = f.breaks.sort((a, b) => a.line - b.line);
    const may = allow.get(f.file)?.checks;
    const where = breaks.length === 1 ? `1 break of the rule, on line ${breaks[0]?.line}` : `${breaks.length} breaks of the rule, on lines ${breaks.map((b) => b.line).join(", ")}`;
    if (may === undefined) {
      for (const b of breaks) findings.push({ file: f.file, line: b.line, message: b.message });
    } else if (breaks.length === 0) {
      findings.push({ file: f.file, message: `holds no break of the rule: remove its allowlist entry from ${ALLOWLIST_FILE}` });
    } else if (breaks.length > may) {
      findings.push({ file: f.file, message: `holds ${where}, where its allowlist lets it hold ${may}: ${ALTERNATIVE}` });
    } else if (breaks.length < may) {
      findings.push({ file: f.file, message: `holds ${where}, where its allowlist lets it hold ${may}: write ${breaks.length} as its allowlist entry in ${ALLOWLIST_FILE}` });
    }
  }
  // #1312: an entry for a file the guard doesn't read, gone or never a test, covers nothing.
  for (const file of [...allow.keys()].filter((k) => !readFiles.has(k)).sort()) {
    findings.push({ file, message: `is no file the guard reads, so it holds no break of the rule: remove its allowlist entry from ${ALLOWLIST_FILE}` });
  }
  const report = findings.length === 0
    ? "no test's result depends on how busy the machine is, beyond the allowlist"
    : `tests whose result depends on how busy the machine is:\n${findings.map((f) => `  ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`).join("\n")}`;
  return { ok: findings.length === 0, findings, report };
}
