// #1168: every GitHub API client comes from the rate-limit tracker's module (src/adapters/github/rate-limit.ts), so
// each request keeps to the tracker's holds and reports its refusals. ownClients reads the modules under a `src/`
// folder and names, as `src/<path>`, each one that makes its own GitHub API client: an Octokit of its own, or a GitHub
// App on a client class of its own choosing, rather than one from the tracker's module.
//
// A module outside the tracker's module makes its own client when it:
// - takes a value from one of Octokit's client packages (CLIENT_PACKAGES) by an import, a re-export, a dynamic
//   `import()` or a `require()`; a type-only import or export makes nothing;
// - takes anything from @octokit/app but its `App` by name: a namespace or default import, a re-export or a dynamic
//   import of it hands out an App that this check can't follow;
// - sends a request to GitHub's API itself: its code, with comments removed, holds `api.github.com` or runs the `gh`
//   CLI. Git's clone, fetch and push go to `github.com`, so they stay clear of this. ownClients takes a list of
//   exceptions, each module by its `src/<path>` with the reason it may, as the egress allow list that only names
//   the host;
// - builds an @octokit/app App whose `Octokit` option isn't a name it imports from the tracker's module, or that has no
//   `Octokit` option at all, since the App then makes Octokit's own default client.
// - uses one of the tracker's module's unpaced clients (UNPACED), which keep to no hold, at all, the `Octokit` option of
//   an App included, since every installation client that App hands out keeps to no hold either. It's named for
//   re-exporting one, too. An App that signs only as itself comes from the tracker's module's jwtApp, whose class
//   refuses to make an installation client.
// - uses one of the tracker's module's clients that fall back to an unpaced one when given no tracker or pacing
//   (FALLBACK) other than in a call that passes that second argument, and not as `undefined`.
// Test files (`*.test.ts`) aren't read: a unit test builds clients against stand-ins of its own.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** The tracker's module, by its path under `src/`. */
export const TRACKER_MODULE = "adapters/github/rate-limit.ts";

/** Packages whose values make or send through a GitHub API client of their own. */
const CLIENT_PACKAGES = new Set(["@octokit/core", "@octokit/rest", "@octokit/graphql", "@octokit/request", "octokit"]);
const APP_PACKAGE = "@octokit/app";
/** The tracker's module's clients that keep to no hold: a module outside it may not use them. */
const UNPACED = new Set(["TimedOctokit", "timedOctokit"]);
/** The tracker's module's clients that keep to no hold unless their second argument, a tracker or pacing, is given. */
const FALLBACK = new Set(["boardOctokit", "cellClient"]);

/** Every `.ts` file under `dir` but test files, as absolute paths. */
function modules(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") out.push(...modules(path));
    } else if (e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

/** `text` with its comments blanked, leaving string literals as they are. */
function withoutComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

type Import = { from: string; typeOnly: boolean; names: Map<string, string> };

/** The module's `import ... from "..."` statements: each local name a value import binds, by the name it imports. */
function imports(code: string): Import[] {
  const out: Import[] = [];
  for (const m of code.matchAll(/(?:^|[;\n])\s*import\s+(type\s+)?([^;"'`]*?)\s+from\s+["']([^"']+)["']/g)) {
    const names = new Map<string, string>();
    const clause = m[2];
    const braces = /\{([^}]*)\}/.exec(clause);
    for (const part of braces ? braces[1].split(",") : []) {
      const p = part.trim();
      if (!p || p.startsWith("type ")) continue;
      const [imported, local] = p.split(/\s+as\s+/).map((s) => s.trim());
      names.set(local ?? imported, imported);
    }
    const bare = clause.replace(/\{[^}]*\}/, "").replace(/\*\s+as\s+([\w$]+)/, (_, n: string) => (names.set(n, "*"), "")).replace(/,/g, " ").trim();
    if (bare) names.set(bare, "default");
    out.push({ from: m[3], typeOnly: Boolean(m[1]) || (names.size === 0 && Boolean(braces)), names });
  }
  return out;
}

/** `code` with its type-only imports and exports blanked: `import type`, `export type`, and braces of `type` names only. */
function withoutTypeOnly(code: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  return code.replace(/\b(import|export)\s+(type\s+)?([^;"'`]*?)\s*from\s+["'][^"']+["']/g, (s, _kw: string, type: string | undefined, clause: string) => {
    if (type) return blank(s);
    const braces = /^\{([^}]*)\}$/.exec(clause.trim());
    if (braces && braces[1].split(",").map((p) => p.trim()).filter(Boolean).every((p) => p.startsWith("type "))) return blank(s);
    return s;
  });
}

/** Whether the code takes a value from Octokit's client packages, or anything but a named `App` from @octokit/app. */
function takesClientPackage(code: string): boolean {
  const values = withoutTypeOnly(code);
  for (const m of values.matchAll(/\bfrom\s+["']([^"']+)["']|\b(?:import|require)\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
    const spec = m[1] ?? m[2];
    if (CLIENT_PACKAGES.has(spec)) return true;
    if (spec !== APP_PACKAGE) continue;
    // Only `import { App } from "@octokit/app"`, perhaps renamed or beside type names, is followed.
    const named = m[1] !== undefined ? /\bimport\s*\{([^}]*)\}\s*$/.exec(values.slice(0, m.index)) : null;
    if (!named) return true;
    const parts = named[1].split(",").map((p) => p.trim()).filter((p) => p && !p.startsWith("type "));
    if (!parts.every((p) => p.split(/\s+as\s+/)[0].trim() === "App")) return true;
  }
  return false;
}

/** Whether the code sends to GitHub's API itself: names its host, or runs the `gh` CLI. */
function sendsItself(code: string): boolean {
  return /\bapi\.github\.com\b/.test(code) || /["'`]gh(?:\s[^"'`]*)?["'`]/.test(code);
}

/** The text between the parenthesis at `open` and the one that closes it. */
function argsAt(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

/** The top-level arguments in `args`, the text between a call's parentheses, each trimmed. */
function splitArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < args.length && args[i] !== c) i += args[i] === "\\" ? 2 : 1;
    } else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push(args.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(args.slice(start).trim());
  return out.filter((a, i, all) => a !== "" || i < all.length - 1);
}

/**
 * Whether the module at `file`, whose text is `text`, makes its own GitHub API client. `tracker` is the tracker's module.
 * `mayNameApi` excuses only naming GitHub's API host or the gh CLI; every other check still applies.
 */
function makesOwnClient(file: string, text: string, tracker: string, mayNameApi = false): boolean {
  const code = withoutComments(text);
  if (takesClientPackage(code) || (!mayNameApi && sendsItself(code))) return true;
  const found = imports(code);
  const isTracker = (from: string) => from.startsWith(".") && resolve(dirname(file), from) === tracker;
  const fromTracker = new Set<string>();
  const unpaced = new Set<string>();
  const fallback = new Set<string>();
  for (const i of found) {
    if (i.typeOnly || !isTracker(i.from)) continue;
    for (const [local, imported] of i.names) {
      fromTracker.add(local);
      if (UNPACED.has(imported) || imported === "*") unpaced.add(local);
      if (FALLBACK.has(imported)) fallback.add(local);
    }
  }
  for (const m of code.matchAll(/\bexport\s+(type\s+)?(\*|\{[^}]*\})[^;"'`]*?from\s+["']([^"']+)["']/g)) {
    if (m[1] || !isTracker(m[3])) continue;
    if (m[2] === "*" || [...UNPACED, ...FALLBACK].some((n) => new RegExp(`(^|[\\s{,])${n}\\b`).test(m[2]))) return true;
  }
  const apps = found.filter((i) => i.from === APP_PACKAGE && !i.typeOnly).flatMap((i) => [...i.names].filter(([, imported]) => imported === "App").map(([local]) => local));
  for (const app of apps) {
    for (const m of code.matchAll(new RegExp(`\\bnew\\s+${app.replace(/\$/g, "\\$")}\\s*\\(`, "g"))) {
      const args = argsAt(code, m.index + m[0].length - 1);
      const client = /\bOctokit\s*:\s*([\w$]+)/.exec(args);
      if (!client || !fromTracker.has(client[1]) || unpaced.has(client[1])) return true;
    }
  }
  const body = code.replace(/(^|[;\n])\s*import\s+[^;"'`]*?\s+from\s+["'][^"']+["']/g, (s) => " ".repeat(s.length));
  const uses = (name: string) => body.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`, "g"));
  // An unpaced client may not be used at all outside the tracker's module.
  for (const name of unpaced) if (!uses(name).next().done) return true;
  // A client that falls back to an unpaced one is used only in a call that gives it its tracker or pacing.
  for (const name of fallback) {
    for (const m of uses(name)) {
      const call = /^\s*\(/.exec(body.slice(m.index + name.length));
      if (!call) return true;
      const args = splitArgs(argsAt(body, m.index + name.length + call[0].length - 1));
      if (args.length < 2 || args[1] === "" || args[1] === "undefined" || args[1] === "void 0") return true;
    }
  }
  return false;
}

/**
 * The modules under `srcDir` that make their own GitHub API client, each as `src/<path>`, sorted. `except` maps each
 * module that may name GitHub's API host or the gh CLI anyway, by its `src/<path>`, to the reason it may. Such a module
 * is still named when it makes a client some other way.
 */
export function ownClients(srcDir: string, except: Readonly<Record<string, string>> = {}): string[] {
  const tracker = resolve(srcDir, TRACKER_MODULE);
  const out: string[] = [];
  for (const file of modules(srcDir)) {
    if (resolve(file) === tracker) continue;
    const name = `src/${relative(srcDir, file).split(sep).join("/")}`;
    if (makesOwnClient(resolve(file), readFileSync(file, "utf8"), tracker, Object.hasOwn(except, name))) out.push(name);
  }
  return out.sort();
}
