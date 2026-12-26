// The code check for #1211: reads a source file and reports each way it waits for something real other than through
// the shared wait helper for at least LEAST_LIMIT_MS of real time.
//
// - "gives-up-early": the file gives up on a real-time wait after less than 60 seconds: it calls a wait helper with a
//   limit under 60 seconds, loops until a deadline under 60 seconds away (such as Date.now() + 10_000), or races the
//   wait against a sleep or timer of under 60 seconds. A limit counted in a worker's own fake time, such as waitFor()'s
//   `fake` option, is not giving up.
// - "own-helper": the file defines its own wait helper, a function that checks something again and again until it
//   holds or a limit passes.
// - "waits-without-helper": the file waits for something real other than through the shared wait helper in
//   `testing/wait.ts`. The check doesn't read imports: it finds such a wait by its polling loop or its race against a
//   timer, and a function of the file's own that waits is reported as "own-helper".
//
// How it reads the code. The check strips the file's types with node:module, which keeps every line where it was, and
// reads the JavaScript left as tokens, matching brackets. TypeScript 7 has no JavaScript API to parse with.
// - A wait helper is a function whose name says it waits: waitFor and the like, until, within, or a name ending in
//   Within or Until. A call to one gives up early when one of its arguments, or a property of an object it's given
//   whose name holds "ms", "limit" or "timeout", comes to under 60 seconds. A property whose name begins with `fake`,
//   such as `fake` or `fakeMs`, is a limit in a worker's own fake time, and the check doesn't count it.
// - A number is worked out from literals, + - * /, Math.max and Math.min, and the file's own constants. One the check
//   can't work out, such as a parameter, isn't counted as under 60 seconds.
// - A deadline is Date.now() or performance.now() plus a number. One under 60 seconds gives up early.
// - A race is Promise.race([...]). Each sleep, pause, delay or setTimeout inside it is a limit, which gives up early
//   under 60 seconds. One the check can't work out is a wait without the helper.
// - A polling loop is a loop that awaits and calls sleep, pause, delay or setTimeout in its header or body. It's a wait
//   without the helper, unless it checks a deadline the check knows to be at least 60 seconds away.
// - A function defines its own wait helper when its name says it waits and it sleeps, sets a timer, races or holds a
//   polling loop, or when it holds a polling loop that calls one of its own parameters.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { LEAST_LIMIT_MS } from "./wait.ts";

export type WaitFinding = { kind: "gives-up-early" | "own-helper" | "waits-without-helper"; line: number; text: string; ms?: number };

/**
 * How #1209's guard reads a file, beyond what #1211's check reads. With `guard` set:
 * - a race against a call to a function of the file's own that sleeps or sets a short timer, such as
 *   `const late = () => sleep(5_000)` raced as `late()`, gives up early;
 * - a counted loop that stops early on something else and sleeps a known time each turn, such as
 *   `for (let i = 0; i < 50 && !done; i++) await sleep(100)`, gives up early when its turns' sleeps come to under 60
 *   seconds;
 * - a date built from a clock reading, or a reading compared with a time, `ended.getTime() <= Date.now() + slack`, is
 *   no deadline, and a call to a wait helper that nothing awaits or returns waits for nothing;
 * - a call to a wait helper gives up after the largest number it's given, and one whose largest is under 50 is a count;
 *   one whose limit is a name the check can't work out that reads as a limit, such as an imported `WAIT_LIMIT_MS`,
 *   gives up at that limit, which the check can't tell, so its pause between checks, such as the 50 in
 *   `waitUntil(ok, WAIT_LIMIT_MS, 50)`, is no limit (#1312);
 * - a timer called on an object in a race, such as a fake clock's `clock.sleep(5_000)`, is no real sleep;
 * - a finding of a wait that gives up early holds `ms`, how long the wait gives up after, when it is known.
 */
export type CheckOptions = { guard?: boolean };

type Tok = { k: "id" | "num" | "str" | "p"; v: string; line: number };
type Range = { from: number; to: number };
type Interval = { lo: number; hi: number };

/** A name that says the function waits. */
export const WAIT_NAME = /^(wait[A-Z]\w*|waitFor|tryWaitFor|until|within|eventually|\w+(Within|Until))$/;
/** A call that pauses on a timer, and the index of its argument that says for how long. */
const TIMER: Record<string, number> = { sleep: 0, pause: 0, delay: 0, setTimeout: 1 };
/** An object property that holds a limit of time. */
const LIMIT_KEY = /ms|limit|timeout/i;
/**
 * A name that reads as a limit of time, unless PAUSE_KEY says it's a pause: it ends in "limit", "timeout" or the word
 * "ms", as `WAIT_LIMIT_MS`, `waitMs`, `limit` or `ms`, though not `items`, `rateLimits` or `rateLimitLifted`.
 */
const LIMIT_NAME = /(?:[Ll]imit|LIMIT|[Tt]imeout|TIMEOUT|(?:^|_)(?:ms|MS)|Ms)$/;
/** An object property that holds a pause between checks, not a limit, such as `intervalMs` or `pollMs`. */
const PAUSE_KEY = /interval|poll|pause|every|delay|sleep|backoff|step/i;

/** With `guard`, a wait helper's largest number under this is a count, such as `waitForCalls(2)`, not a time. */
const COUNT_BELOW = 50;

/** The ranges of a call to a wait helper at `i` that may hold its limit: its arguments, and its limit options. */
function limitRanges(toks: Tok[], match: number[], i: number): Range[] {
  const out: Range[] = [];
  for (const arg of args(toks, match, i + 1)) {
    if (toks[arg.from]?.v === "{" && match[arg.from] === arg.to - 1) {
      for (const p of properties(toks, match, { from: arg.from + 1, to: arg.to - 1 })) {
        if (!p.key.startsWith("fake") && LIMIT_KEY.test(p.key)) out.push(p.value);
      }
    } else if (!isFunction(toks, match, arg)) out.push(arg);
  }
  return out;
}

/** What the check finds in the file at `path`; none for a file that waits only through the shared helper. */
export function checkWaits(path: string): WaitFinding[] {
  return checkSource(readFileSync(path, "utf8"));
}

/** What the check finds in `source`, TypeScript or JavaScript. */
export function checkSource(source: string, options: CheckOptions = {}): WaitFinding[] {
  const guard = options.guard === true;
  const lines = source.split("\n");
  const toks = tokenize(strip(source));
  const match = brackets(toks);
  const consts = constants(toks, match);
  const found = new Map<string, WaitFinding>();
  const report = (kind: WaitFinding["kind"], at: number, ms?: Interval) => {
    const line = toks[at]?.line ?? 1;
    const key = `${kind}:${line}`;
    if (!found.has(key)) found.set(key, { kind, line, text: (lines[line - 1] ?? "").trim(), ...(guard && ms && ms.hi === ms.lo ? { ms: ms.hi } : {}) });
  };
  const value = (r: Range) => evaluate(toks, match, r, consts);
  // A range the check can't work out that reads as a limit: a name in it ends in "limit", "timeout" or "ms" and isn't
  // a pause's, as `WAIT_LIMIT_MS`, `limits.WAIT_LIMIT_MS`, `WAIT_LIMIT_MS * 2` or a parameter `limitMs`. Its
  // limit is set elsewhere, and the check can't tell it (#1312).
  const unknownLimit = (r: Range) => value(r) === undefined && toks.slice(r.from, r.to).some((t) => t.k === "id" && LIMIT_NAME.test(t.v) && !PAUSE_KEY.test(t.v));
  // A call to a wait helper at `i` whose limit the check can't tell: a positional argument after the first, which is
  // what the helper waits on, that reads as a limit and comes before any number written in the call, as in
  // `waitUntil(ok, WAIT_LIMIT_MS, 50)`, or a limit option that reads as one, `{ limitMs: WAIT_LIMIT_MS, intervalMs: 50 }`
  // or `{ limitMs, intervalMs: 50 }`, beside no written limit. A name that doesn't read as a limit, such as a predicate
  // `isIdle`, a table `TABLE` or a pause `POLL_MS`, isn't one, so a written limit beside it is still read (#1312).
  // An option counts only under a limit key that isn't a pause key, and a written limit, an option's or a positional
  // number's, always wins over it. A positional unknown limit wins over the numbers after it, which are pauses, but a
  // written limit option still wins over it.
  const limitUnknown = (i: number): boolean => {
    let written = false;
    let unknownPositional = false;
    let unknownOption = false;
    let writtenOption = false;
    for (const [n, arg] of args(toks, match, i + 1).entries()) {
      if (toks[arg.from]?.v === "{" && match[arg.from] === arg.to - 1) {
        for (const p of properties(toks, match, { from: arg.from + 1, to: arg.to - 1 })) {
          if (p.key.startsWith("fake") || !LIMIT_KEY.test(p.key) || PAUSE_KEY.test(p.key)) continue;
          if (value(p.value) !== undefined) writtenOption = true;
          else if (unknownLimit(p.value)) unknownOption = true;
        }
      } else if (n > 0 && !isFunction(toks, match, arg)) {
        if (!written && unknownLimit(arg)) unknownPositional = true;
        else if (value(arg) !== undefined) written = true;
      }
    }
    if (writtenOption) return false;
    return unknownPositional || (unknownOption && !written);
  };
  const short = (r: Range) => {
    const v = value(r);
    return v !== undefined && v.hi < LEAST_LIMIT_MS;
  };

  // Deadlines: Date.now() + n, and the names that hold one at least 60 seconds away.
  const safeDeadlines = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    if (!isNow(toks, i)) continue;
    if (guard && toks[i - 1]?.v === "(" && toks[i - 2]?.v === "Date" && toks[i - 3]?.v === "new") continue;
    // With `guard`, a reading compared with a time, `ended.getTime() <= Date.now() + slack`, bounds that time.
    if (guard && ["<", "<=", ">", ">="].includes(toks[i - 1]?.v ?? "")) continue;
    const plus = i + 5;
    if (toks[plus]?.v !== "+") continue;
    const r = { from: plus + 1, to: termEnd(toks, match, plus + 1) };
    const v = value(r);
    if (v !== undefined && v.hi < LEAST_LIMIT_MS) report("gives-up-early", i, v);
    if (v !== undefined && v.lo >= LEAST_LIMIT_MS && toks[i - 1]?.v === "=" && toks[i - 2]?.k === "id") safeDeadlines.add(toks[i - 2].v);
  }

  // Calls to wait helpers.
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== "id" || !WAIT_NAME.test(t.v) || toks[i + 1]?.v !== "(") continue;
    if (toks[i - 1]?.v === "function" || isMethodDefinition(toks, match, i)) continue;
    // With `guard`, a call that nothing awaits or returns, such as `assert.ok(waitBefore(2) > 0)`, waits for nothing.
    if (guard && !awaitedCall(toks, i)) continue;
    if (guard) {
      // With `guard`, the call's limit is the largest number it's given: a pause between checks beside it, such as the
      // 50 in `waitFor(ok, 90_000, 50)`, is no limit. A largest number under COUNT_BELOW is a count, not a time.
      // A limit kept in a name the check can't work out is set elsewhere: the check can't tell it, so it names none
      // (#1312).
      if (limitUnknown(i)) continue;
      const ranges = limitRanges(toks, match, i);
      let limit: { at: number; v: Interval } | undefined;
      for (const r of ranges) {
        const v = value(r);
        if (v !== undefined && (!limit || v.hi > limit.v.hi)) limit = { at: r.from, v };
      }
      if (limit && limit.v.hi >= COUNT_BELOW && limit.v.hi < LEAST_LIMIT_MS) report("gives-up-early", limit.at, limit.v);
      continue;
    }
    for (const arg of args(toks, match, i + 1)) {
      if (toks[arg.from]?.v === "{" && match[arg.from] === arg.to - 1) {
        for (const p of properties(toks, match, { from: arg.from + 1, to: arg.to - 1 })) {
          if (!p.key.startsWith("fake") && LIMIT_KEY.test(p.key) && short(p.value)) report("gives-up-early", p.value.from, value(p.value));
        }
      } else if (!isFunction(toks, match, arg) && short(arg)) report("gives-up-early", arg.from, value(arg));
    }
  }

  // With `guard`: the file's own functions that sleep or set a timer, each with the shortest time it waits.
  const sleepers = new Map<string, Interval>();
  if (guard) {
    for (const fn of functions(toks, match)) {
      if (WAIT_NAME.test(fn.name) || Object.hasOwn(TIMER, fn.name)) continue;
      for (const timer of timers(toks, match, { from: fn.body.from, to: Math.min(fn.body.to, toks.length) })) {
        const v = timer.ms && value(timer.ms);
        if (v && (!sleepers.has(fn.name) || v.hi < sleepers.get(fn.name)!.hi)) sleepers.set(fn.name, v);
      }
    }
  }

  // Races against a timer.
  for (let i = 0; i < toks.length; i++) {
    if (!(toks[i].v === "Promise" && toks[i + 1]?.v === "." && toks[i + 2]?.v === "race" && toks[i + 3]?.v === "(")) continue;
    const race = { from: i + 4, to: match[i + 3] ?? toks.length };
    for (const timer of timers(toks, match, race)) {
      if (!timer.ms) continue;
      // With `guard`, a timer called on an object, such as a fake clock's `clock.sleep(5_000)`, is no real sleep.
      if (guard && toks[timer.at - 1]?.v === ".") continue;
      const v = value(timer.ms);
      if (v === undefined) report("waits-without-helper", i);
      else if (v.hi < LEAST_LIMIT_MS) report("gives-up-early", i, v);
    }
    for (let k = race.from; k < race.to; k++) {
      const v = sleepers.get(toks[k].v);
      if (v && toks[k].k === "id" && toks[k + 1]?.v === "(" && toks[k - 1]?.v !== "." && v.hi < LEAST_LIMIT_MS) report("gives-up-early", i, v);
    }
  }

  // With `guard`: counted loops whose sleeps come to under 60 seconds.
  if (guard) {
    for (const loop of countedLoops(toks, match, consts)) {
      const total = loop.turns * loop.sleepMs;
      if (total < LEAST_LIMIT_MS) report("gives-up-early", loop.at, { lo: total, hi: total });
    }
  }

  // Polling loops.
  const loops = pollingLoops(toks, match);
  for (const loop of loops) {
    const safe = toks.slice(loop.from, loop.to).some((t) => t.k === "id" && safeDeadlines.has(t.v));
    if (!safe) report("waits-without-helper", loop.from);
  }

  // Wait helpers of the file's own.
  for (const fn of functions(toks, match)) {
    const body = toks.slice(fn.body.from, fn.body.to);
    const inner = loops.filter((l) => l.from >= fn.body.from && l.to <= fn.body.to);
    const waitsByName = WAIT_NAME.test(fn.name) && (inner.length > 0 || timers(toks, match, fn.body).length > 0 || body.some((t, j) => t.v === "race" && body[j - 1]?.v === "."));
    const callsParam = inner.some((l) => toks.slice(l.from, l.to).some((t, j, a) => t.k === "id" && fn.params.includes(t.v) && a[j + 1]?.v === "(" && a[j - 1]?.v !== "."));
    if (waitsByName || callsParam) report("own-helper", fn.at);
  }

  return [...found.values()].sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

/** `source` with its types blanked out, each line where it was; the source itself when it can't be stripped. */
function strip(source: string): string {
  const emit = process.emitWarning;
  // stripTypeScriptTypes warns, once, that it's experimental. The check has no need to say so on every run.
  process.emitWarning = (() => {}) as typeof process.emitWarning;
  try {
    return stripTypeScriptTypes(source, { mode: "strip" });
  } catch {
    return source;
  } finally {
    process.emitWarning = emit;
  }
}

const PUNCT = [">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>"];
const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "await", "yield", "instanceof"]);

/** The JavaScript in `src` as tokens: comments dropped, strings, templates and regular expressions each one token. */
function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let line = 1;
  let i = 0;
  const regexCanStart = () => {
    const p = out[out.length - 1];
    if (!p) return true;
    if (p.k === "id") return KEYWORDS_BEFORE_REGEX.has(p.v);
    if (p.k === "num" || p.k === "str") return false;
    return !(p.v === ")" || p.v === "]" || p.v === "}");
  };
  const skipString = (j: number, q: string): number => {
    for (j++; j < src.length && src[j] !== q; j++) {
      if (src[j] === "\\") j++;
      else if (q === "`" && src[j] === "$" && src[j + 1] === "{") {
        let depth = 0;
        for (j++; j < src.length; j++) {
          const c = src[j];
          if (c === "'" || c === '"' || c === "`") j = skipString(j, c);
          else if (c === "{") depth++;
          else if (c === "}" && --depth === 0) break;
        }
      }
    }
    return j;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (/\s/.test(c)) i++;
    else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (let j = i; j < stop; j++) if (src[j] === "\n") line++;
      i = stop;
    } else if (c === "'" || c === '"' || c === "`") {
      const end = skipString(i, c);
      out.push({ k: "str", v: src.slice(i, end + 1), line });
      for (let j = i; j <= end; j++) if (src[j] === "\n") line++;
      i = end + 1;
    } else if (c === "/" && regexCanStart()) {
      let j = i + 1;
      let inClass = false;
      for (; j < src.length && src[j] !== "\n" && (inClass || src[j] !== "/"); j++) {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
      }
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      out.push({ k: "str", v: src.slice(i, j), line });
      i = j;
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(0[xob][0-9a-f_]+|[0-9_]*\.?[0-9_]+(e[+-]?[0-9_]+)?)n?/i.exec(src.slice(i))!;
      out.push({ k: "num", v: m[0], line });
      i += m[0].length;
    } else if (/[\p{L}_$#]/u.test(c)) {
      const m = /^[\p{L}\p{N}_$#]+/u.exec(src.slice(i))!;
      out.push({ k: "id", v: m[0], line });
      i += m[0].length;
    } else {
      const p = PUNCT.find((s) => src.startsWith(s, i)) ?? c;
      out.push({ k: "p", v: p, line });
      i += p.length;
    }
  }
  return out;
}

const OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** For each opening bracket, the index of the one that closes it, and the other way round. */
function brackets(toks: Tok[]): number[] {
  const match: number[] = [];
  const stack: number[] = [];
  toks.forEach((t, i) => {
    if (t.k !== "p") return;
    if (OPEN[t.v]) stack.push(i);
    else if (t.v === ")" || t.v === "]" || t.v === "}") {
      const o = stack.pop();
      if (o !== undefined) {
        match[o] = i;
        match[i] = o;
      }
    }
  });
  return match;
}

/** The tokens of each argument of the call whose `(` is at `open`. */
function args(toks: Tok[], match: number[], open: number): Range[] {
  const close = match[open] ?? toks.length;
  return split(toks, match, { from: open + 1, to: close }, ",");
}

/** `r` split at each `sep` outside brackets. */
function split(toks: Tok[], match: number[], r: Range, sep: string): Range[] {
  const out: Range[] = [];
  let from = r.from;
  for (let i = r.from; i < r.to; i++) {
    const t = toks[i];
    if (t.k === "p" && OPEN[t.v] && match[i] !== undefined) i = match[i];
    else if (t.k === "p" && t.v === sep) {
      out.push({ from, to: i });
      from = i + 1;
    }
  }
  if (from < r.to) out.push({ from, to: r.to });
  return out;
}

/** The properties of an object literal's inside, by key. A shorthand property, `{ limitMs }`, is its name; spreads are left out. */
function properties(toks: Tok[], match: number[], r: Range): { key: string; value: Range }[] {
  const out: { key: string; value: Range }[] = [];
  for (const p of split(toks, match, r, ",")) {
    const key = toks[p.from];
    if (p.to - p.from === 1 && key.k === "id") {
      out.push({ key: key.v, value: { from: p.from, to: p.to } });
      continue;
    }
    if (toks[p.from + 1]?.v !== ":" || (key.k !== "id" && key.k !== "str")) continue;
    out.push({ key: key.k === "str" ? key.v.slice(1, -1) : key.v, value: { from: p.from + 2, to: p.to } });
  }
  return out;
}

/** Whether the tokens of `r` are a function: an arrow or a function expression. */
function isFunction(toks: Tok[], match: number[], r: Range): boolean {
  let i = r.from;
  if (toks[i]?.v === "async") i++;
  if (toks[i]?.v === "function") return true;
  if (toks[i]?.k === "id" && toks[i + 1]?.v === "=>") return true;
  return toks[i]?.v === "(" && toks[(match[i] ?? -2) + 1]?.v === "=>";
}

/** Whether the name at `i` begins a method definition, `name(...) {`, in a class or an object. */
function isMethodDefinition(toks: Tok[], match: number[], i: number): boolean {
  const close = match[i + 1];
  if (close === undefined || toks[close + 1]?.v !== "{") return false;
  const before = toks[i - 1]?.v;
  return before === "{" || before === "}" || before === ";" || before === "," || before === "async" || before === "*" || before === "static";
}

/** Whether `Date.now()` or `performance.now()` begins at `i`. */
function isNow(toks: Tok[], i: number): boolean {
  return (toks[i].v === "Date" || toks[i].v === "performance") && toks[i + 1]?.v === "." && toks[i + 2]?.v === "now" && toks[i + 3]?.v === "(" && toks[i + 4]?.v === ")";
}

const ENDS_TERM = new Set([",", ";", ")", "]", "}", "<", ">", "<=", ">=", "==", "===", "!=", "!==", "&&", "||", "??", "?", ":", "=", "=>"]);

/** Where the sum that begins at `i` ends: at the first token that ends it outside brackets. */
function termEnd(toks: Tok[], match: number[], i: number): number {
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === "p" && OPEN[t.v] && match[i] !== undefined) i = match[i];
    else if (t.k === "p" && ENDS_TERM.has(t.v)) return i;
    else if (t.k === "id" && (t.v === "of" || t.v === "in")) return i;
  }
  return i;
}

/** The file's constants, `const NAME = ...`, by name, each the tokens it's set to. A name declared twice is left out. */
function constants(toks: Tok[], match: number[]): Map<string, Range> {
  const out = new Map<string, Range>();
  const twice = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].v !== "const" || toks[i + 1]?.k !== "id" || toks[i + 2]?.v !== "=") continue;
    const name = toks[i + 1].v;
    const from = i + 3;
    let to = from;
    for (; to < toks.length; to++) {
      const t = toks[to];
      if (t.k === "p" && OPEN[t.v] && match[to] !== undefined) to = match[to];
      else if (t.k === "p" && (t.v === ";" || t.v === "," || t.v === ")" || t.v === "]" || t.v === "}")) break;
      else if (to > from && t.line > toks[to - 1].line && toks[to - 1].k !== "p") break;
    }
    if (out.has(name)) twice.add(name);
    out.set(name, { from, to });
  }
  for (const n of twice) out.delete(n);
  return out;
}

/** What the tokens of `r` come to, as the least and most they may be, or undefined when they can't be worked out. */
function evaluate(toks: Tok[], match: number[], r: Range, consts: Map<string, Range>, seen = new Set<string>()): Interval | undefined {
  let i = r.from;
  const peek = () => (i < r.to ? toks[i] : undefined);
  const exact = (n: number): Interval => ({ lo: n, hi: n });
  const sum = (): Interval | undefined => {
    let a = product();
    for (let t = peek(); t && (t.v === "+" || t.v === "-"); t = peek()) {
      i++;
      const b = product();
      if (!a || !b) a = undefined;
      else a = t.v === "+" ? { lo: a.lo + b.lo, hi: a.hi + b.hi } : { lo: a.lo - b.hi, hi: a.hi - b.lo };
    }
    return a;
  };
  const product = (): Interval | undefined => {
    let a = unary();
    for (let t = peek(); t && (t.v === "*" || t.v === "/"); t = peek()) {
      i++;
      const b = unary();
      if (!a || !b || a.lo < 0 || b.lo < 0) a = undefined;
      else if (t.v === "*") a = { lo: a.lo * b.lo, hi: a.hi * b.hi };
      else a = b.lo > 0 ? { lo: a.lo / b.hi, hi: a.hi / b.lo } : undefined;
    }
    return a;
  };
  const unary = (): Interval | undefined => {
    if (peek()?.v === "-") {
      i++;
      const a = unary();
      return a && { lo: -a.hi, hi: -a.lo };
    }
    return primary();
  };
  const primary = (): Interval | undefined => {
    const t = peek();
    if (!t) return undefined;
    if (t.k === "num") {
      i++;
      const n = Number(t.v.replaceAll("_", ""));
      return Number.isFinite(n) ? exact(n) : undefined;
    }
    if (t.v === "(") {
      const close = match[i] ?? r.to;
      const inner = evaluate(toks, match, { from: i + 1, to: close }, consts, seen);
      i = close + 1;
      return inner;
    }
    if (t.v === "Math" && toks[i + 1]?.v === "." && (toks[i + 2]?.v === "max" || toks[i + 2]?.v === "min") && toks[i + 3]?.v === "(") {
      const max = toks[i + 2].v === "max";
      const vals = args(toks, match, i + 3).map((a) => evaluate(toks, match, a, consts, seen));
      i = (match[i + 3] ?? r.to) + 1;
      const known = vals.filter((v): v is Interval => v !== undefined);
      if (!known.length) return undefined;
      if (max) return { lo: Math.max(...known.map((v) => v.lo)), hi: known.length === vals.length ? Math.max(...known.map((v) => v.hi)) : Infinity };
      return { lo: known.length === vals.length ? Math.min(...known.map((v) => v.lo)) : -Infinity, hi: Math.min(...known.map((v) => v.hi)) };
    }
    if (t.k === "id") {
      i++;
      // A name followed by a call, a property or an index is something the check can't work out.
      if (peek() && (peek()!.v === "(" || peek()!.v === "." || peek()!.v === "[" || peek()!.v === "?.")) return undefined;
      const c = consts.get(t.v);
      if (!c || seen.has(t.v)) return undefined;
      return evaluate(toks, match, c, consts, new Set([...seen, t.v]));
    }
    return undefined;
  };
  const v = sum();
  return i === r.to ? v : undefined;
}

/** Each timer call in `r`, sleep(ms), pause(ms), delay(ms) or setTimeout(fn, ms), with the tokens of how long. */
function timers(toks: Tok[], match: number[], r: Range): { at: number; ms?: Range }[] {
  const out: { at: number; ms?: Range }[] = [];
  for (let i = r.from; i < r.to; i++) {
    const t = toks[i];
    if (t.k !== "id" || !Object.hasOwn(TIMER, t.v) || toks[i + 1]?.v !== "(" || toks[i - 1]?.v === "function") continue;
    if (toks[i - 1]?.v === "const" || toks[i - 1]?.v === "let") continue;
    out.push({ at: i, ms: args(toks, match, i + 1)[TIMER[t.v]] });
  }
  return out;
}

/** Each loop that awaits and calls a timer in its header or body, from its keyword to its end. */
function pollingLoops(toks: Tok[], match: number[]): Range[] {
  const out: Range[] = [];
  /** The `while` of each do ... while, which the do's own range covers. */
  const doWhiles = new Set<number>();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== "id" || doWhiles.has(i)) continue;
    let r: Range | undefined;
    if ((t.v === "while" || t.v === "for") && toks[i + 1]?.v === "(") {
      const close = match[i + 1];
      if (close === undefined) continue;
      r = { from: i, to: statementEnd(toks, match, close + 1) };
    } else if ((t.v === "for" && toks[i + 1]?.v === "await" && toks[i + 2]?.v === "(")) {
      const close = match[i + 2];
      if (close === undefined) continue;
      r = { from: i, to: statementEnd(toks, match, close + 1) };
    } else if (t.v === "do" && toks[i + 1]?.v === "{") {
      const close = match[i + 1];
      if (close === undefined) continue;
      const cond = close + 2;
      if (toks[close + 1]?.v === "while") doWhiles.add(close + 1);
      r = { from: i, to: toks[cond]?.v === "(" && match[cond] !== undefined ? match[cond] + 1 : close + 1 };
    }
    if (!r) continue;
    const body = toks.slice(r.from, r.to);
    if (body.some((b) => b.v === "await") && timers(toks, match, r).length > 0) out.push(r);
  }
  return out;
}

/**
 * Each counted loop that may stop early and sleeps a known time each turn: `for (let i = A; i < B && !done; i++)`, or
 * `i += N`, `i <= B`, whose condition holds something else besides the count or whose body breaks or returns, and
 * whose body awaits a timer whose time can be worked out. A loop that runs its count through, `for (let i = 0; i < 3;
 * i++)`, does a thing three times and waits for nothing.
 */
function countedLoops(toks: Tok[], match: number[], consts: Map<string, Range>): { at: number; turns: number; sleepMs: number }[] {
  const out: { at: number; turns: number; sleepMs: number }[] = [];
  const num = (r: Range) => evaluate(toks, match, r, consts);
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].v !== "for" || toks[i + 1]?.v !== "(") continue;
    const close = match[i + 1];
    if (close === undefined) continue;
    const parts = split(toks, match, { from: i + 2, to: close }, ";");
    if (parts.length !== 3) continue;
    const [init, cond, step] = parts;
    let j = init.from;
    if (toks[j]?.v === "let" || toks[j]?.v === "var") j++;
    const name = toks[j]?.k === "id" ? toks[j].v : undefined;
    if (!name || toks[j + 1]?.v !== "=") continue;
    const start = num({ from: j + 2, to: init.to });
    // The condition's terms joined by &&, one of them `name < B` or `name <= B`.
    const terms = split(toks, match, cond, "&&");
    let bound: { v: Interval; inclusive: boolean } | undefined;
    for (const t of terms) {
      if (toks[t.from]?.v === name && (toks[t.from + 1]?.v === "<" || toks[t.from + 1]?.v === "<=")) {
        const v = num({ from: t.from + 2, to: t.to });
        if (v) bound = { v, inclusive: toks[t.from + 1].v === "<=" };
      }
    }
    // The step: name++, ++name, or name += N.
    let by: Interval | undefined;
    const st = toks.slice(step.from, step.to).map((t) => t.v);
    if ((st.length === 2 && ((st[0] === name && st[1] === "++") || (st[0] === "++" && st[1] === name)))) by = { lo: 1, hi: 1 };
    else if (st[0] === name && st[1] === "+=") by = num({ from: step.from + 2, to: step.to });
    if (!start || !bound || !by || by.lo <= 0) continue;
    const bodyEnd = statementEnd(toks, match, close + 1);
    const body = { from: close + 1, to: bodyEnd };
    const bodyToks = toks.slice(body.from, body.to);
    const stopsEarly = terms.length > 1 || bodyToks.some((t) => t.v === "break" || t.v === "return");
    if (!stopsEarly || !bodyToks.some((t) => t.v === "await")) continue;
    // A loop nested in the body waits on its own, and its timers are no turn of this one's.
    const nested: Range[] = [];
    for (let k = body.from; k < body.to; k++) {
      if ((toks[k].v === "for" || toks[k].v === "while") && toks[k + 1]?.v === "(" && match[k + 1] !== undefined) nested.push({ from: k, to: statementEnd(toks, match, match[k + 1] + 1) });
    }
    let sleepMs = 0;
    for (const timer of timers(toks, match, body)) {
      if (nested.some((n) => n.from <= timer.at && timer.at < n.to)) continue;
      const v = timer.ms && num(timer.ms);
      if (v) sleepMs += v.hi;
    }
    if (sleepMs <= 0) continue;
    const span = bound.v.hi - start.lo;
    const turns = Math.max(0, Math.floor(span / by.lo) + (bound.inclusive || span % by.lo !== 0 ? 1 : 0));
    out.push({ at: i, turns, sleepMs });
  }
  return out;
}

/** Whether the call at `i` is awaited or returned: its statement, back to a `;`, `{` or `}`, holds `await` or `return`. */
function awaitedCall(toks: Tok[], i: number): boolean {
  for (let k = i - 1; k >= 0; k--) {
    const v = toks[k].v;
    if (v === "await" || v === "return") return true;
    if (toks[k].k === "p" && (v === ";" || v === "{" || v === "}")) return false;
  }
  return false;
}

/** Where the statement that begins at `i` ends: its block's close, or its `;`. */
function statementEnd(toks: Tok[], match: number[], i: number): number {
  if (toks[i]?.v === "{" && match[i] !== undefined) return match[i] + 1;
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === "p" && OPEN[t.v] && match[i] !== undefined) i = match[i];
    else if (t.v === ";" || t.v === "}") return i + 1;
  }
  return i;
}

/** Each named function: `function name(...) {...}`, or `name = (...) => ...` or `name = function (...) {...}`. */
function functions(toks: Tok[], match: number[]): { name: string; at: number; params: string[]; body: Range }[] {
  const out: { name: string; at: number; params: string[]; body: Range }[] = [];
  const paramNames = (r: Range) => split(toks, match, r, ",").map((p) => toks.slice(p.from, p.to).find((t) => t.k === "id")?.v).filter((n): n is string => !!n);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.v === "function" && toks[i + 1]?.k === "id" && toks[i + 2]?.v === "(") {
      const close = match[i + 2];
      if (close === undefined || toks[close + 1]?.v !== "{") continue;
      out.push({ name: toks[i + 1].v, at: i, params: paramNames({ from: i + 3, to: close }), body: { from: close + 1, to: (match[close + 1] ?? toks.length) + 1 } });
    } else if (t.k === "id" && toks[i + 1]?.v === "=") {
      let j = i + 2;
      if (toks[j]?.v === "async") j++;
      let params: string[];
      let after: number;
      if (toks[j]?.v === "function") {
        const open = toks[j + 1]?.v === "(" ? j + 1 : j + 2;
        const close = match[open];
        if (close === undefined || toks[close + 1]?.v !== "{") continue;
        out.push({ name: t.v, at: i, params: paramNames({ from: open + 1, to: close }), body: { from: close + 1, to: (match[close + 1] ?? toks.length) + 1 } });
        continue;
      } else if (toks[j]?.k === "id" && toks[j + 1]?.v === "=>") {
        params = [toks[j].v];
        after = j + 2;
      } else if (toks[j]?.v === "(" && match[j] !== undefined && toks[match[j] + 1]?.v === "=>") {
        params = paramNames({ from: j + 1, to: match[j] });
        after = match[j] + 2;
      } else continue;
      const to = toks[after]?.v === "{" && match[after] !== undefined ? match[after] + 1 : termEnd(toks, match, after);
      out.push({ name: t.v, at: i, params, body: { from: after, to } });
    }
  }
  return out;
}
