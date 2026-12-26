// #713: the push-path guard's reader. It reads the factory's stage and cell code and finds each place that pushes:
// a `git push` run directly, a call to the git helper's push, or a call to GitHub's API that updates a branch ref or
// writes a commit to a branch. It reads by text pattern, one line at a time, so a push built some other way gets past it.
// The shared push step, src/cell/push.ts, is the only place allowed to push.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** The shared push step's file, relative to the source tree's root. */
export const SHARED_PUSH_STEP = "src/cell/push.ts";

/**
 * The stage and cell code: every source file under these folders but its tests. The cell runs every stage, and imports
 * code from the folders after the first, some of which runs git. It imports a little from src/adapters, src/control,
 * src/scheduler and src/store too, which aren't read: they are the control plane's, which has writes to GitHub of its own.
 */
export const STAGE_AND_CELL_CODE = ["src/cell", "src/agent", "src/bdd", "src/config", "src/core", "src/gate", "src/policy", "src/risk"];

/** This reader's own file, which names the ways to push in its patterns and pushes nothing, so it isn't read. */
export const GUARD_READER = "src/cell/push-path.ts";

/** A place in stage or cell code that pushes: its file, relative to the root, its line, and how it pushes. */
export type PushSite = { file: string; line: number; how: "git push" | "git helper push" | "ref update API" };

const PATTERNS: { how: PushSite["how"]; re: RegExp }[] = [
  // git run with `push` as its command: the argument on its own, as in ["push", ...], or a command line "git push ...",
  // with any of git's own options before the command, as in "git -C dir push ...".
  { how: "git push", re: /(["'`])push\1|["'`][^"'`\n]*\bgit(\s+-[cC]\s+(\$\{[^}\n]*\}|"[^"\n]*"|'[^'\n]*'|\S+)|\s+--?[\w-]+(=\S+)?)*\s+push\b/ },
  // The git helper's push, as git.push(...) or cellGit.push(...), or its push to a side ref, git.pushRef(...).
  { how: "git helper push", re: /\b(git|\w*Git)\s*\??\.\s*push(Ref)?\s*\(/ },
  // GitHub's REST API creating or moving a ref, or a client's call by that name.
  { how: "ref update API", re: /\b(PATCH|POST)\s+\/repos\/[^"'`\n]*\/git\/refs\b|\.(updateRef|createRef)\s*\(/ },
  // Its REST calls that write a commit to a branch: a branch merge, a file's contents, and a PR branch's update.
  { how: "ref update API", re: /\bPOST\s+\/repos\/[^"'`\n]*\/merges\b|\b(PUT|DELETE)\s+\/repos\/[^"'`\n]*\/contents\b|\bPUT\s+\/repos\/[^"'`\n]*\/update-branch\b/ },
  // Its GraphQL mutations that do the same.
  { how: "ref update API", re: /(?<!\.)\b(createCommitOnBranch|updateRefs?|createRef|mergeBranch|updatePullRequestBranch)\s*\(\s*input\b/ },
];

/**
 * `text` with its comments blanked to spaces, so a comment that mentions a push isn't one. Strings stay, and every
 * line keeps its number.
 */
export function withoutComments(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\") { out += text[++i] ?? ""; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") { out += " "; i++; }
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop - 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

/** Each place in one file's text that pushes. */
export function pushSitesIn(file: string, text: string): PushSite[] {
  const sites: PushSite[] = [];
  withoutComments(text).split("\n").forEach((line, i) => {
    for (const p of PATTERNS) if (p.re.test(line)) sites.push({ file, line: i + 1, how: p.how });
  });
  return sites;
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) files.push(...await sourceFiles(path));
    else if (/\.(ts|mts|js|mjs)$/.test(e.name) && !/\.test\.\w+$/.test(e.name)) files.push(path);
  }
  return files;
}

/** Every place in the stage and cell code under `root` that pushes. */
export async function pushSites(root: string): Promise<PushSite[]> {
  const sites: PushSite[] = [];
  for (const folder of STAGE_AND_CELL_CODE) {
    for (const path of (await sourceFiles(join(root, folder))).sort()) {
      const file = relative(root, path).split(sep).join("/");
      if (file !== GUARD_READER) sites.push(...pushSitesIn(file, await readFile(path, "utf8")));
    }
  }
  return sites;
}
