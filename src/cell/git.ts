// The cell's git, through the git CLI in its checkout (plan Task 14). Tokens never touch .git/config: main.ts
// configures a credential helper that asks the cell API for a fresh token on demand.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { dropSkipMarkers, holdsSkipMarker } from "../core/skip-ci.ts";
import { pushArgs, pushRefArgs } from "./push.ts";
import { rateLimitedFrom, realSleep, type RetryFence, withRetries } from "./retry.ts";

const run = promisify(execFile);

export type Git = {
  /**
   * Fetches the base once for the claim, retrying a network fault. Returns the commit `origin/<base>` then points at.
   * `fence` stops the fetch's retries, as for push.
   */
  fetchBase(base: string, fence?: RetryFence): Promise<string>;
  /**
   * Merges `commit`, the base as `fetchBase` fetched it, into the branch, without fetching again (PBI 331). Returns the
   * paths still in conflict, empty when the merge is clean or the commit is already merged. With `keepOurs`, a hunk
   * that conflicts takes the branch's side, as when the branch already holds an agent's resolution (PBI 614).
   */
  mergeAt(base: string, commit: string, keepOurs?: boolean): Promise<string[]>;
  /**
   * PBI 928: whether merging `commit` into HEAD would leave no conflict, asked without touching the checkout or the
   * index, through `git merge-tree --write-tree`. A commit already merged merges cleanly.
   */
  mergesCleanly(commit: string): Promise<boolean>;
  /** #713: whether `commit`'s history holds `ancestor`. The checkout must hold both, so callers fetch them first. */
  holds(commit: string, ancestor: string): Promise<boolean>;
  /** Commits every change, deletions included. Returns HEAD, unchanged when there's nothing to commit. */
  commitAll(msg: string): Promise<string>;
  /**
   * Pushes HEAD to the run's branch, retrying a network fault. Only the shared push step, src/cell/push.ts, calls it (#713). `fence.signal` ends the retries and kills a push in
   * flight. `fence.beforeRetry` runs before each retry, so a lease check there keeps a fenced-off cell from pushing.
   */
  push(fence?: RetryFence): Promise<void>;
  /**
   * #713: pushes `sha` to `ref`, a side ref outside refs/heads, without force, retrying a network fault as push does.
   * Only the shared push step's file, src/cell/push.ts, calls it, to keep a self-review's reviewed commit for its retry.
   */
  pushRef(sha: string, ref: string, fence?: RetryFence): Promise<void>;
  /**
   * #713: fetches `ref` from origin, retrying a network fault, and returns the commit it points at. It moves no branch
   * and no remote-tracking ref, so the engine's record of the branch on GitHub stays as it was.
   */
  fetchRef(ref: string, fence?: RetryFence): Promise<string>;
  head(): Promise<string>;
  /**
   * PBI 423: the commit the run's branch points at on origin now, read without fetching, or null when origin has no
   * such branch. A network fault is retried, as for push, and `fence` stops the retries.
   */
  branchHead(fence?: RetryFence): Promise<string | null>;
  /**
   * PBI 614: the commit the checkout's remote-tracking ref for the run's branch points at, read without talking to
   * origin. Null when origin had no such branch. Any fetch moves that ref, so the engine reads it once, before any
   * agent runs, and keeps its own record after that.
   */
  pushedTip(): Promise<string | null>;
  /**
   * PBI 614: keeps `tip`, the run's branch on origin, in HEAD's history. When an agent rewrote a commit already there,
   * as by a reword, an amend or a squash, HEAD's history no longer holds `tip` and a push would be rejected. HEAD then
   * moves to `tip` with `git reset --soft`, so the caller's next commit holds all the agent's work as one new commit on
   * top of it. The working tree and the index stay as they were, so the files the agent left are unchanged. Returns the
   * commits the agent rewrote, those on origin that HEAD's history lost, oldest first, or none when `tip` was already in
   * HEAD's history and nothing changed.
   */
  onTopOf(tip: string): Promise<{ sha: string; subject: string }[]>;
  /**
   * PBI 741: how HEAD's history stands to `tip`, the run's branch on origin. "adds" when HEAD's history holds `tip`, so
   * a push only adds commits. "amends" when it lost `tip`, yet each pushed commit it lost has a commit with the same
   * message in its place, in the same order, as when an agent folded its work into a pushed commit with an amend.
   * "rewrites" when a pushed commit was reworded, squashed or dropped.
   */
  historyFrom(tip: string): Promise<"adds" | "amends" | "rewrites">;
  /**
   * PBI 535: every path the working tree or the index holds that HEAD doesn't: a modified, deleted, staged or renamed
   * tracked file, both of a rename's paths, and each untracked file git doesn't ignore, inside new folders too. Empty
   * when the tree is clean. It only reads: nothing is staged, committed or stashed.
   */
  uncommitted(): Promise<string[]>;
  /**
   * #1132: takes GitHub's skip-CI markers out of the messages of the commits a push would add, those in HEAD's history
   * that neither `keep`, the branch's tip on origin, nor any remote-tracking ref holds, so main's commits a base merge
   * took in keep their SHAs. Each such commit is made again with its tree, authors and dates, and the rest of its
   * message, on its rewritten parents, and the branch moves to the new HEAD; the working tree and the index stay as
   * they were. Returns HEAD, unchanged when no such commit holds a marker.
   */
  dropSkipMarkers(keep: string | null): Promise<string>;
};

/** Runs one git command in `cwd`. It rejects as execFile does, with the exit code, signal and stderr on the error. */
export type GitExec = (args: string[], opts: { cwd: string; timeout?: number; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;

/** How long one git push or fetch may run before it's killed and counts as a timeout (PBI 259). */
export const REMOTE_TIMEOUT_MS = 10 * 60_000;

// What git and curl print when the network, a proxy or GitHub's front end failed, rather than GitHub refusing the
// request: a host that can't be resolved or reached, a dropped connection, a timeout, or a 5xx from GitHub or a proxy.
const NETWORK_FAULT = new RegExp([
  "Could not resolve (host|proxy)", "Failed to connect", "Couldn't connect to server", "Connection (reset|refused|timed out)",
  "Operation timed out", "early EOF", "unexpected disconnect", "CONNECT tunnel failed, response 5\\d\\d", "HTTP 5\\d\\d",
  "returned error: 5\\d\\d",
].join("|"), "i");

/**
 * True when a failed git command failed on the network, a proxy 5xx or its time limit, so trying it again may work.
 * A push GitHub rejects, a 4xx or a ref that doesn't exist isn't one.
 */
export function gitNetworkFault(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const x = e as Error & { killed?: boolean; signal?: string | null; stderr?: string };
  if (x.killed || x.signal) return true;
  return NETWORK_FAULT.test(x.stderr ?? "");
}

/**
 * What the cell's git runs on, for tests: the command runner and the clock it waits on between tries (PBI 259).
 * Each defaults to the real one.
 */
export type GitDeps = {
  exec?: GitExec;
  sleep?: (ms: number) => Promise<void>;
};

const execGit: GitExec = (args, opts) => run("git", args, { cwd: opts.cwd, timeout: opts.timeout, signal: opts.signal, maxBuffer: 64 * 1024 * 1024 });

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * PBI 1136: the commit HEAD points at, read from the checkout's files without starting a git process: a detached
 * HEAD's id, or the branch it names, from the branch's own ref file or from packed-refs. Null whenever the files don't
 * say it plainly, as in a checkout whose .git is a file, a branch with no commit yet, a ref that points at another ref,
 * or a repo that keeps its refs in a reftable, so the caller asks git instead.
 */
export function headFromFiles(dir: string): string | null {
  try {
    const gitDir = join(dir, ".git");
    if (!statSync(gitDir).isDirectory()) return null;
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (OBJECT_ID.test(head)) return head;
    const ref = /^ref: (refs\/\S+)$/.exec(head)?.[1];
    if (!ref) return null;
    const loose = join(gitDir, ref);
    if (existsSync(loose)) {
      const id = readFileSync(loose, "utf8").trim();
      return OBJECT_ID.test(id) ? id : null;
    }
    const packed = join(gitDir, "packed-refs");
    if (!existsSync(packed)) return null;
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [id, name] = line.trim().split(" ");
      if (name === ref && OBJECT_ID.test(id ?? "")) return id!;
    }
    return null;
  } catch {
    return null;
  }
}

export function shellGit(dir: string, branch: string, deps: GitDeps = {}): Git {
  const exec = deps.exec ?? execGit;
  const sleep = deps.sleep ?? realSleep;
  const git = async (...args: string[]) => (await exec(args, { cwd: dir })).stdout.trim();
  // A push or fetch talks to GitHub, so a network fault is retried, and it has a time limit (PBI 259). The fence's
  // signal kills the git child and ends the retries.
  // #1167: when the credential helper's token call was refused for GitHub's rate limit on all its tries, its stderr line
  // comes back as the RateLimitedCall it was, which isn't tried again: the helper already spent the tries.
  const remote = (fence: RetryFence, ...args: string[]) =>
    withRetries(`git ${args[0]}`, (signal) => exec(args, { cwd: dir, timeout: REMOTE_TIMEOUT_MS, signal }).catch((e: unknown) => {
      throw rateLimitedFrom(e) ?? e;
    }), { transient: gitNetworkFault, sleep, ...fence });
  // PBI 1136: HEAD is read from the files when they say it plainly, so the engine's many reads of it start no git process.
  const head = async () => headFromFiles(dir) ?? git("rev-parse", "HEAD");
  const readHead = head;
  const unmerged = async () => (await git("diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean);
  return {
    async fetchBase(base, fence = {}) {
      await remote(fence, "fetch", "-q", "origin", base);
      return git("rev-parse", `origin/${base}^{commit}`);
    },
    async mergeAt(base, commit, keepOurs = false) {
      // A merge an agent left half done is still a conflict, whatever the base holds now.
      const left = await unmerged();
      if (left.length) return left;
      try {
        await git("merge", "-q", "--no-edit", ...(keepOurs ? ["-X", "ours"] : []), "-m", `Merge origin/${base} at ${commit.slice(0, 7)}`, commit);
        return [];
      } catch (e) {
        const paths = await unmerged();
        if (paths.length) return paths;
        throw e;
      }
    },
    async mergesCleanly(commit) {
      try {
        await git("merge-tree", "--write-tree", "--no-messages", "HEAD", commit);
        return true;
      } catch (e) {
        // Exit code 1 is a conflict, but git also exits 1 for a commit the checkout doesn't hold, so callers fetch it first.
        // Anything else is a failure of its own.
        if ((e as { code?: unknown }).code === 1) return false;
        throw e;
      }
    },
    async holds(commit, ancestor) {
      try {
        await git("merge-base", "--is-ancestor", ancestor, commit);
        return true;
      } catch (e) {
        // Exit code 1 says no. Anything else, such as a commit the checkout doesn't hold, is a failure of its own.
        if ((e as { code?: unknown }).code === 1) return false;
        throw e;
      }
    },
    async commitAll(msg) {
      await git("add", "-A");
      try {
        await git("diff", "--cached", "--quiet");
      } catch {
        await git("commit", "-q", "-m", msg);
      }
      return head();
    },
    async push(fence = {}) {
      // #713: the command line comes from the shared push step's file, the one place in cell code that names a push.
      await remote(fence, ...pushArgs(branch));
    },
    async pushRef(sha, ref, fence = {}) {
      await remote(fence, ...pushRefArgs(sha, ref));
    },
    async fetchRef(ref, fence = {}) {
      await remote(fence, "fetch", "-q", "origin", ref);
      return git("rev-parse", "FETCH_HEAD^{commit}");
    },
    head,
    async branchHead(fence = {}) {
      const out = (await remote(fence, "ls-remote", "origin", `refs/heads/${branch}`)).stdout.trim();
      return out ? out.split(/\s/)[0] : null;
    },
    pushedTip: () => git("rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}^{commit}`).catch(() => null),
    async onTopOf(tip) {
      if (headFromFiles(dir) === tip) return [];
      const ok = (...args: string[]) => git(...args).then(() => true, () => false);
      if (await ok("merge-base", "--is-ancestor", tip, "HEAD")) return [];
      const base = await git("merge-base", tip, "HEAD").catch(() => "");
      const lost = (await git("log", "--reverse", "--format=%H %s", base ? `${base}..${tip}` : tip)).split("\n").filter(Boolean)
        .map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) }));
      // The work goes back as one commit, not a replay: a replayed commit carries its whole tree, so a reworded commit
      // that wasn't the branch's last would land as a commit deleting every pushed change after it (PBI 614). The
      // caller commits the work, named for its stage, or nothing when the files match the tip. A merge the agent made
      // loses its other parent here, and the next claim's merge of the base records it again.
      await git("reset", "-q", "--soft", tip);
      return lost;
    },
    async uncommitted() {
      // NUL-separated, so a path is never quoted, and not trimmed, since an entry's status may start with a space. A
      // rename or copy entry is followed by its source path as an entry of its own.
      const out = (await exec(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: dir })).stdout;
      const fields = out.split("\0").filter(Boolean);
      const paths: string[] = [];
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i]!;
        paths.push(f.slice(3));
        // Either column can hold the rename: the worktree column does when the new path is intent-to-add (git add -N).
        if ("RC".includes(f[0]!) || "RC".includes(f[1]!)) paths.push(fields[++i]!);
      }
      return [...new Set(paths)];
    },
    async dropSkipMarkers(keep) {
      // PBI 1136 counts the git processes a run starts, and this runs before every push, so the common case, no marker,
      // starts at most one: HEAD comes from the files, a push that adds nothing reads no history, and one rev-list
      // prints every message to push. Its "commit <sha>" lines hold no marker, so a marker in its output is in a message.
      const head = await readHead();
      if (head === keep) return head;
      const range = ["HEAD", "--not", "--remotes", ...(keep ? [keep] : [])];
      if (!holdsSkipMarker(await git("rev-list", "--format=%B", ...range))) return head;
      const shas = (await git("rev-list", "--reverse", "--topo-order", ...range)).split("\n").filter(Boolean);
      const raws = new Map<string, string>();
      for (const sha of shas) raws.set(sha, (await exec(["cat-file", "commit", sha], { cwd: dir })).stdout);
      const bodyOf = (raw: string) => raw.slice(raw.indexOf("\n\n") + 2);
      if (![...raws.values()].some((r) => holdsSkipMarker(bodyOf(r)))) return head;
      const made = new Map<string, string>();
      const tmp = mkdtempSync(join(tmpdir(), "skip-markers-"));
      try {
        for (const sha of shas) {
          const raw = raws.get(sha)!;
          const cut = raw.indexOf("\n\n");
          // A signature no longer matches the rewritten commit, so it's dropped with its continuation lines.
          const headers: string[] = [];
          let signature = false;
          for (const h of raw.slice(0, cut).split("\n")) {
            if (h.startsWith(" ")) { if (!signature) headers.push(h); continue; }
            signature = /^gpgsig(-sha256)? /.test(h);
            if (signature) continue;
            headers.push(h.startsWith("parent ") ? `parent ${made.get(h.slice(7)) ?? h.slice(7)}` : h);
          }
          const file = join(tmp, sha);
          writeFileSync(file, `${headers.join("\n")}\n\n${dropSkipMarkers(bodyOf(raw))}`);
          made.set(sha, await git("hash-object", "-t", "commit", "-w", file));
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      const now = made.get(head) ?? head;
      await git("update-ref", "-m", "drop skip-CI markers (#1132)", "HEAD", now, head);
      return now;
    },
    async historyFrom(tip) {
      if (headFromFiles(dir) === tip) return "adds";
      if (await git("merge-base", "--is-ancestor", tip, "HEAD").then(() => true, () => false)) return "adds";
      const base = await git("merge-base", tip, "HEAD").catch(() => "");
      if (!base) return "rewrites";
      // Each commit's whole message, oldest first, along the first parent, so a merge's other side isn't counted.
      // Each message ends in a NUL, so the piece after the last one is empty and dropped.
      const messages = async (range: string) => (await git("log", "--first-parent", "--reverse", "--format=%B%x00", range))
        .split("\0").slice(0, -1).map((m) => m.trim());
      const lost = await messages(`${base}..${tip}`);
      const ours = await messages(`${base}..HEAD`);
      return lost.length <= ours.length && lost.every((m, i) => ours[i] === m) ? "amends" : "rewrites";
    },
  };
}

/**
 * Clones `branch` into `dir`, or the base when the branch doesn't exist yet, and starts the branch from it.
 * `helper` is the credential helper command, set for the clone and kept in the checkout's config.
 */
export async function cloneRun(url: string, branch: string, base: string, dir: string, helper: string): Promise<void> {
  const cred = ["-c", "credential.helper=", "-c", `credential.helper=${helper}`];
  const exists = (await run("git", [...cred, "ls-remote", "--heads", url, branch])).stdout.trim() !== "";
  await run("git", [...cred, "clone", "-q", "-b", exists ? branch : base, url, dir]);
  const git = (...args: string[]) => run("git", args, { cwd: dir });
  await git("config", "credential.helper", helper);
  await git("config", "user.name", "software-factory");
  await git("config", "user.email", "software-factory@users.noreply.github.com");
  if (!exists) await git("checkout", "-q", "-b", branch);
}
