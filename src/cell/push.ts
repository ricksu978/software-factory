// #713: the shared push step. Every push a stage or the cell makes goes through `pushBranch`, and nothing else in
// stage or cell code pushes (the push-path guard, src/cell/push-path.test.ts, holds that). When GitHub rejects a push as
// non-fast-forward, the step fetches the branch, takes the remote's new commits into the local branch once, and pushes
// once more. When the remote's commits clash with the local ones, it pushes nothing and fails with a PushFailure that
// names the branch, the local commit and the remote commit. It never pushes a third time.
// Someone may also force-push the branch to drop a commit, or delete the branch. The local history still holds that
// commit, so a merge would put it back, and so would a plain push when the branch was only reset to an older commit,
// which GitHub takes as a fast-forward. So the step pushes only while the branch still holds `knownTip`, the last commit
// the caller saw there: it asks before its first push, and again of the commit it fetched after a rejection.
import type { Git } from "./git.ts";
import type { RetryFence } from "./retry.ts";

/**
 * What the shared push step tells its observer, in order. `push` is each push it made, with the commit it pushed and
 * how GitHub answered. `integrate` is its one attempt to take in the remote's commits after a non-fast-forward
 * rejection, with the local and remote commits it started from and whether they merged cleanly.
 */
export type PushEvent =
  | { kind: "push"; branch: string; sha: string; outcome: "pushed" | "non-fast-forward" | "rejected" }
  | { kind: "integrate"; branch: string; local: string; remote: string; outcome: "clean" | "conflict" };

/** The shared push step's failure. Its message names the branch, the local commit and, when known, the remote commit. */
export class PushFailure extends Error {
  override name = "PushFailure";
  readonly branch: string;
  readonly local: string;
  readonly remote: string | null;
  /**
   * True only when the step fetched the remote commit and its integration clashed with the local one. After any other
   * rejection `remote` may be a commit the checkout never fetched, so nothing may be read into it about a clash.
   */
  readonly clash: boolean;
  /** True only when the branch on GitHub no longer holds the caller's `knownTip`, so the local history holds a commit someone removed. */
  readonly dropped: boolean;
  constructor(branch: string, local: string, remote: string | null, detail: string, why: { clash?: boolean; dropped?: boolean; cause?: unknown } = {}) {
    super(`The push of ${branch} failed: the local commit ${local.slice(0, 7)}${remote ? `, the remote commit ${remote.slice(0, 7)}` : ""}. ${detail}`, why.cause === undefined ? undefined : { cause: why.cause });
    this.branch = branch;
    this.local = local;
    this.remote = remote;
    this.clash = why.clash ?? false;
    this.dropped = why.dropped ?? false;
  }
}

export type PushStep = {
  git: Git;
  branch: string;
  /**
   * The last commit the caller knows the branch on GitHub held, which HEAD's history holds too. When the branch no
   * longer holds it, someone removed it, and the step pushes and integrates nothing. Null when the branch wasn't there yet.
   */
  knownTip: string | null;
  /** Told the remote commit once it's merged in, before the second push: from then on it's the newest known tip. */
  onTaken?: (remote: string) => void;
  /**
   * Stops a push's network retries and kills a push in flight, as for Git.push (PBI 259). `beforeRetry` also runs
   * before the push that follows an integration, so a cell that lost its lease meanwhile doesn't make it.
   */
  fence?: RetryFence;
  /** False turns off the integration of a moved remote branch, so the step pushes once, as the cell did before #713. */
  integrate?: boolean;
  onEvent?: (e: PushEvent) => void;
};

/** The git command line that pushes HEAD to `branch` without force. The git helper runs it; nothing else builds one. */
export function pushArgs(branch: string): string[] {
  return ["push", "-q", "origin", `HEAD:refs/heads/${branch}`];
}

// What git prints when GitHub turned a push down: `! [rejected]` for a ref update git itself refused to send, as a
// non-fast-forward, and `! [remote rejected]` for one GitHub refused, as a repository rule or a hook does.
const REJECTED = /!\s*\[(remote )?rejected\]/;
const NON_FAST_FORWARD = /!\s*\[rejected\][^\n]*\((non-fast-forward|fetch first)\)/;

const stderrOf = (e: unknown) => String((e as { stderr?: unknown } | null)?.stderr ?? "");

/** How GitHub answered a push that failed: "non-fast-forward", another rejection, or null when it didn't answer. */
export function rejection(e: unknown): "non-fast-forward" | "rejected" | null {
  const err = stderrOf(e);
  if (NON_FAST_FORWARD.test(err)) return "non-fast-forward";
  return REJECTED.test(err) ? "rejected" : null;
}

/**
 * What git printed about the rejection, for the failure's message: its `! [rejected]` line, then the lines GitHub sent,
 * which git marks `remote:`. Those name the rule, and for push protection the kind of secret, the commit and the file.
 * The cell API stores the first 500 characters of an attempt's message, so the rulers GitHub draws are left out and its
 * help lines and links go last. The failure's `cause` holds git's whole answer.
 */
function rejectedLines(e: unknown): string {
  const lines = stderrOf(e).split("\n").map((l) => l.trim());
  const sent = lines.filter((l) => l.startsWith("remote:"))
    .map((l) => l.slice("remote:".length).replace(/[—─_=-]{2,}/g, "").trim()).filter(Boolean);
  const help = (l: string) => /^(\(\?\)|https?:\/\/|Resolve the following)/.test(l);
  return [lines.find((l) => REJECTED.test(l)), ...sent.filter((l) => !help(l)), ...sent.filter(help)].filter(Boolean).join("\n");
}

/**
 * Pushes HEAD to `step.branch` without force. Returns the commit the branch on GitHub points at afterwards.
 * A failure GitHub didn't answer, such as a network fault past its retries or a fence that fired, is rethrown as it is.
 */
export async function pushBranch(step: PushStep): Promise<string> {
  const { git, branch, fence = {}, onEvent = () => {} } = step;
  const remoteNow = () => git.branchHead(fence).catch(() => null);
  const once = async (): Promise<{ sha: string; error: unknown; outcome: "pushed" | "non-fast-forward" | "rejected" }> => {
    const sha = await git.head();
    try {
      await git.push(fence);
    } catch (e) {
      const outcome = rejection(e);
      if (outcome === null) throw e;
      onEvent({ kind: "push", branch, sha, outcome });
      return { sha, error: e, outcome };
    }
    onEvent({ kind: "push", branch, sha, outcome: "pushed" });
    return { sha, error: null, outcome: "pushed" };
  };

  const { knownTip } = step;
  const removed = (local: string, remote: string | null, tip: string, cause?: unknown) => new PushFailure(branch, local, remote,
    `The branch on GitHub no longer holds ${tip.slice(0, 7)}, which was pushed to it before. A push would put back what someone removed, so the factory pushed nothing.`, { dropped: true, cause });
  if (knownTip) {
    const at = await git.branchHead(fence);
    if (at !== knownTip) {
      const now = at && await git.fetchBase(branch, fence);
      if (!now || !(await git.holds(now, knownTip))) throw removed(await git.head(), now, knownTip);
      // The fetch may have taken a while, so the lease is checked again before the push (PBI 259).
      await fence.beforeRetry?.();
    }
  }

  const first = await once();
  if (first.outcome === "pushed") return first.sha;
  if (first.outcome === "rejected") {
    throw new PushFailure(branch, first.sha, await remoteNow(), `GitHub rejected the push: ${rejectedLines(first.error)}`, { cause: first.error });
  }
  if (step.integrate === false) {
    throw new PushFailure(branch, first.sha, await remoteNow(),
      `GitHub rejected the push as non-fast-forward: the branch on GitHub holds commits the local branch doesn't. ${rejectedLines(first.error)}`, { cause: first.error });
  }

  // The one integration: the remote's commits are merged in only when they merge cleanly, so a clash leaves the
  // checkout as it was, with no merge in progress.
  const remote = await git.fetchBase(branch, fence);
  if (knownTip && !(await git.holds(remote, knownTip))) throw removed(first.sha, remote, knownTip, first.error);
  const clean = await git.mergesCleanly(remote);
  onEvent({ kind: "integrate", branch, local: first.sha, remote, outcome: clean ? "clean" : "conflict" });
  if (!clean) {
    throw new PushFailure(branch, first.sha, remote,
      "GitHub rejected the push as non-fast-forward, and the branch on GitHub holds commits that clash with the local ones, so the factory pushed nothing.", { clash: true, cause: first.error });
  }
  const left = await git.mergeAt(branch, remote);
  if (left.length) throw new PushFailure(branch, first.sha, remote, `Taking in the branch on GitHub left paths in conflict: ${left.join(", ")}.`, { clash: true, cause: first.error });
  step.onTaken?.(remote);

  // This push is another try, so the lease is checked first, as before every retry (PBI 259).
  await fence.beforeRetry?.();
  const second = await once();
  if (second.outcome === "pushed") return second.sha;
  throw new PushFailure(branch, second.sha, await remoteNow(),
    `GitHub rejected the push again after the factory took in the branch's commits from GitHub once, so it pushed no more: ${rejectedLines(second.error)}`, { cause: second.error });
}

/**
 * #713: the worker prints this as it starts, the live evidence that the shared push step takes in a moved branch and a
 * self-review retry reuses a passed review, since both act only on a rare event, a rejected push.
 */
export const PUSH_STEP_LINE = "worker: a run's branch that moved on GitHub is merged in once and pushed again, and a self-review retry after a failed push reuses the review that passed (#713)";

/**
 * #713: the side ref a self-review attempt keeps its reviewed commit on when its push failed. Each claim clones the
 * run's branch from GitHub into a new checkout, so a commit only the failed claim's checkout held would be gone for
 * the retry. On this ref the retry fetches it, and pushes it without reviewing it again.
 */
export function reviewedRef(branch: string, attempt: number): string {
  return `refs/factory/${branch}/self-review-${attempt}`;
}

/** The git command line that pushes `sha` to the side ref `ref` without force. The git helper runs it. */
export function pushRefArgs(sha: string, ref: string): string[] {
  return ["push", "-q", "origin", `${sha}:${ref}`];
}

/**
 * #713: pushes `sha`, the commit a self-review attempt's reviewer approved, to that attempt's side ref, without force,
 * after the push of the run's branch failed. Returns the ref. The run's branch on GitHub is left as it is.
 */
export async function keepReviewed(step: { git: Git; branch: string; attempt: number; sha: string; fence?: RetryFence }): Promise<string> {
  const ref = reviewedRef(step.branch, step.attempt);
  await step.git.pushRef(step.sha, ref, step.fence ?? {});
  return ref;
}
