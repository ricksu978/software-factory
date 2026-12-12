// The cell's git, through the git CLI in its checkout (plan Task 14). Tokens never touch .git/config: main.ts
// configures a credential helper that asks the cell API for a fresh token on demand.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realSleep, type RetryFence, withRetries } from "./retry.ts";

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
  /** Commits every change, deletions included. Returns HEAD, unchanged when there's nothing to commit. */
  commitAll(msg: string): Promise<string>;
  /**
   * Pushes HEAD to the run's branch, retrying a network fault. `fence.signal` ends the retries and kills a push in
   * flight. `fence.beforeRetry` runs before each retry, so a lease check there keeps a fenced-off cell from pushing.
   * A push the repo host refuses throws PushRejected, tried once (PBI 734).
   */
  push(fence?: RetryFence): Promise<void>;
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
 * PBI 734: the repo host refused a push. `line` is the line git printed for the refused ref, `! [rejected]` or
 * `! [remote rejected]` with git's reason. A `[rejected]` ref whose reason is `fetch first` or `non-fast-forward` was
 * refused because the branch on the host holds commits the push lacks, as when someone else pushed to it since the
 * cell cloned it, and the message names it non-fast-forward. Git's own words for that, `fetch first`, don't. A refusal
 * is never tried again, since the same push would be refused the same way.
 */
export class PushRejected extends Error {
  override name = "PushRejected";
  readonly line: string;
  constructor(branch: string, line: string, cause: unknown) {
    const nonFastForward = /^! \[rejected\].*\((fetch first|non-fast-forward)\)$/.test(line);
    super(nonFastForward
      ? `The repo host rejected the push to ${branch} as non-fast-forward: the branch there holds commits this checkout lacks, as when someone else pushed to it since the cell cloned it. Git said: ${line}`
      : `The repo host rejected the push to ${branch}. Git said: ${line}`, { cause });
    this.line = line;
  }
}

/** The line git printed for a ref the repo host refused, or null when the push failed some other way. */
function rejectedLine(e: unknown): string | null {
  const stderr = String((e as { stderr?: unknown } | null)?.stderr ?? "");
  return stderr.split("\n").map((l) => l.trim()).find((l) => /^! \[(remote )?rejected\]/.test(l)) ?? null;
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

export function shellGit(dir: string, branch: string, deps: GitDeps = {}): Git {
  const exec = deps.exec ?? execGit;
  const sleep = deps.sleep ?? realSleep;
  const git = async (...args: string[]) => (await exec(args, { cwd: dir })).stdout.trim();
  // A push or fetch talks to GitHub, so a network fault is retried, and it has a time limit (PBI 259). The fence's
  // signal kills the git child and ends the retries.
  const remote = (fence: RetryFence, ...args: string[]) =>
    withRetries(`git ${args[0]}`, (signal) => exec(args, { cwd: dir, timeout: REMOTE_TIMEOUT_MS, signal }),
      { transient: gitNetworkFault, sleep, ...fence });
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
    async commitAll(msg) {
      await git("add", "-A");
      try {
        await git("diff", "--cached", "--quiet");
      } catch {
        await git("commit", "-q", "-m", msg);
      }
      return git("rev-parse", "HEAD");
    },
    async push(fence = {}) {
      await remote(fence, "push", "-q", "origin", `HEAD:refs/heads/${branch}`).catch((e: unknown) => {
        const line = rejectedLine(e);
        throw line ? new PushRejected(branch, line, e) : e;
      });
    },
    head: () => git("rev-parse", "HEAD"),
    async branchHead(fence = {}) {
      const out = (await remote(fence, "ls-remote", "origin", `refs/heads/${branch}`)).stdout.trim();
      return out ? out.split(/\s/)[0] : null;
    },
    pushedTip: () => git("rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}^{commit}`).catch(() => null),
    async onTopOf(tip) {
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
    async historyFrom(tip) {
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
