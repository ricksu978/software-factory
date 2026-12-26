// #1073: the merge check. Before the poller merges a PR whose head doesn't hold the tip of its base, it has GitHub merge
// the head into that tip on the temporary branch "merge-check/pr-<number>", through GitHub's API, and reads the check
// the repo's config names (`merge_check`) on the merged commit. GitHub runs the check there, as it runs CI on any push.
// No process of the factory checks out or runs the PR's code for it, and the PR's own branch is left as it is.
//
// Only a pass on the merge of the PR's current head and the base's current tip lets the PR merge: a pass for an older
// head or an older base doesn't count, and the pair as it is now is merged and checked instead. A failed check is
// re-run once on GitHub, and a check that fails again is the PR's, as a finding for Green. A cancelled run proves nothing,
// so GitHub merges the pair again for a new run. The poller deletes the temporary branch once it stored the item's
// send-back on a check that failed for good (#1249), or once GitHub merged the PR on its pass, so a merge GitHub refuses keeps the pass for the next poll. And a PR whose head came to hold the base's
// tip by another path, such as a claim that merged the base, has a branch an earlier check left deleted before it merges.
// A PR a person merges or closes, or the factory closes, has its branch deleted where the poller, the webhook or the
// close sees it, so a check that was running then leaves nothing behind.
import type pg from "pg";
import { githubFailed } from "../adapters/github/errors.ts";
import { type ChangeCause, type RepoHost, withoutNul } from "../adapters/types.ts";
import { realClock, type Clock } from "../clock.ts";
import { withTx } from "../store/db.ts";
import { IllegalTransition, transitionItem } from "../store/items.ts";
import { firstRuns } from "../cell/ci-rerun.ts";
import { RERUN_DEADLINE_MS, type RerunLedger } from "./ci-head.ts";

/** The worker prints this as it starts, for the live evidence check: a merge check acts only on a PR behind its base. */
export const MERGE_CHECK_LINE = "poller: checks the merged result on merge-check/pr-<number> before it merges a PR behind its base";

/** The worker prints this as it starts, for the live evidence check: a send-back on a failed merge check is rare (#1249). */
export const MERGE_CHECK_SEND_BACK_LINE =
  "poller: stores a failed merge check's log with U+FFFD in place of each NUL, and keeps merge-check/pr-<number> until the send-back is stored";

/** The temporary branch the merge of PR `prNumber`'s head into its base's tip is checked on. */
export const mergeCheckBranch = (prNumber: number) => `merge-check/pr-${prNumber}`;

/**
 * Deletes PR `prNumber`'s merge check branch, for a PR that merged or closed by any path, so a branch a running check
 * left doesn't stay on GitHub for good. A branch that doesn't exist is no error, and a failed delete is only logged.
 */
export async function dropMergeCheckBranch(host: RepoHost | undefined, repo: string, prNumber: number, why: string): Promise<void> {
  const branch = mergeCheckBranch(prNumber);
  try {
    await host?.deleteBranch?.(repo, branch);
  } catch (e) {
    console.error(`deleting ${branch} in ${repo} after PR #${prNumber} ${why} failed:`, e);
  }
}

/** The host calls a merge check needs. A host without them merges a PR behind its base as before. */
type Calls = Required<Pick<RepoHost, "holdsCommit" | "mergeIntoBranch" | "branchMerge" | "deleteBranch">>;

/** What the merge check failed on, twice: the check, the merged commit, the pair it merged and the check's output. */
export type MergeCheckFailure = {
  check: string; sha: string; headSha: string; baseSha: string; base: string; output: string;
  /** Whether GitHub never showed the check's re-run by the deadline, so its first failure stands. */
  neverRerun?: boolean;
};

/**
 * `merge`: the PR may merge, since its head holds the base's tip or the check passed on the merge of the two.
 * `wait`: the check was started on the merged result, still runs, or is being re-run. `failed`: it failed on its re-run.
 */
export type MergeCheckVerdict =
  /** `branch`: the merge check branch whose pass this is, which the poller deletes once GitHub merged the PR. */
  | { kind: "merge"; branch?: string }
  | { kind: "wait" }
  | { kind: "failed"; failure: MergeCheckFailure };

export type MergeCheckInput = {
  repo: string; prNumber: number; headSha: string;
  /** The PR's base, by name and its tip as the poller read it. */
  base: { name: string; sha: string };
  /** The name of the GitHub check the repo's config names. */
  check: string;
  /**
   * Whether the PR merges once the check passes. False while GitHub hasn't worked out the PR's merge state since a
   * push: the check still starts, and a pass keeps its branch, so the poll that reads the PR clean merges on it.
   */
  ready?: boolean;
  /**
   * #1137: called with the merged commit when the check has passed there, before the verdict, so the poller files the
   * tests a failed first run of the check named as flaky (src/watcher/flaky-reruns.ts).
   */
  onPass?: (sha: string) => Promise<void>;
};

const hasCalls = (host: RepoHost): host is RepoHost & Calls =>
  !!host.holdsCommit && !!host.mergeIntoBranch && !!host.branchMerge && !!host.deleteBranch;

/**
 * Whether the PR may merge now, as the merge check decides it. `reruns` records the one re-run of the merged commit's
 * failed check, so a later poll doesn't ask for a second. A re-run GitHub never showed by RERUN_DEADLINE_MS on `clock`
 * leaves the first failure standing.
 */
export async function mergeCheck(host: RepoHost, p: MergeCheckInput, reruns?: RerunLedger, clock: Clock = realClock): Promise<MergeCheckVerdict> {
  if (!hasCalls(host)) return { kind: "merge" };
  const { repo, prNumber, headSha, base, check } = p;
  const branch = mergeCheckBranch(prNumber);
  if (await host.holdsCommit(repo, headSha, base.sha)) {
    // A branch an earlier check left, whose result was never read or was kept on failure, goes before the PR merges.
    if (await host.branchMerge(repo, branch)) await host.deleteBranch(repo, branch);
    return { kind: "merge" };
  }
  const tip = await host.branchMerge(repo, branch);
  if (!tip || tip.headSha !== headSha || tip.baseSha !== base.sha) {
    const sha = await host.mergeIntoBranch({ repo, branch, baseSha: base.sha, headSha });
    console.log(`poller: PR #${prNumber} in ${repo} is behind ${base.name}, so the merge check "${check}" runs on ${sha}, the merge of ${headSha} into ${base.sha}, on ${branch}`);
    return { kind: "wait" };
  }
  const read = (await host.ciChecksOnSha(repo, tip.sha))?.find((c) => c.name === check);
  if (!read) {
    // Logged at each poll, so a check the config names wrongly, or one no workflow runs on the branch, shows.
    console.log(`poller: PR #${prNumber} in ${repo} waits for the merge check "${check}" on ${tip.sha} (${branch}), which GitHub doesn't list there yet`);
    return { kind: "wait" };
  }
  if (read.conclusion === "pending") return { kind: "wait" };
  // The branch stays until GitHub merged the PR, so a merge it refuses keeps the pass for the next poll.
  if (read.conclusion === "success") {
    // #1137: a pass on the check's re-run proves its first run flaky, and the tests that run named are filed first.
    await p.onPass?.(tip.sha);
    return p.ready === false ? { kind: "wait" } : { kind: "merge", branch };
  }
  // A cancelled run proves nothing, and GitHub re-runs only failed checks, so the pair is merged again for a new run.
  if (read.conclusion === "cancelled") {
    const sha = await host.mergeIntoBranch({ repo, branch, baseSha: base.sha, headSha });
    console.log(`poller: the merge check "${check}" on ${tip.sha} for PR #${prNumber} in ${repo} was cancelled, so it runs again on ${sha}, a new merge of ${headSha} into ${base.sha}`);
    return { kind: "wait" };
  }
  // A failure gets its one re-run. A check that failed twice keeps its branch: the caller deletes it once it stored the
  // send-back (#1249), so until then each poll reads the same failed merge again, and GitHub makes no new merge for CI.
  const failed = async (neverRerun = false): Promise<MergeCheckVerdict> => {
    const output = (await host.checkLog(repo, tip.sha, check).catch(() => null)) ?? `the check's log isn't available: ${read.url}`;
    return { kind: "failed", failure: { check, sha: tip.sha, headSha, baseSha: base.sha, base: base.name, output, ...(neverRerun ? { neverRerun } : {}) } };
  };
  const asked = (await reruns?.get(tip.sha)) ?? null;
  const attempts = (await host.checkAttempts?.(repo, tip.sha, check)) ?? 1;
  // The re-run has shown once GitHub lists a second run of the check that finished after the ask.
  const finishedAfterAsk = !asked || !read.completedAt || Date.parse(read.completedAt) > asked.requestedAt.getTime();
  if (attempts >= 2 && finishedAfterAsk) return failed();
  if (asked) return clock.now().getTime() > asked.requestedAt.getTime() + RERUN_DEADLINE_MS ? failed(true) : { kind: "wait" };
  if (!host.rerunChecksOnSha) return failed();
  const at = new Date(Math.max(clock.now().getTime(), read.completedAt ? Date.parse(read.completedAt) + 1 : 0));
  if (reruns && !(await reruns.claim(tip.sha, [check], at, firstRuns([check], [read])))) return { kind: "wait" };
  try {
    const { rerun } = await host.rerunChecksOnSha(repo, tip.sha, [check]);
    if (!rerun.includes(check)) {
      await reruns?.settle(tip.sha, []);
      return failed();
    }
  } catch (e) {
    await reruns?.settle(tip.sha, []);
    if (githubFailed(e)) throw e;
    console.error(`re-running the merge check "${check}" on ${tip.sha} failed, so its failure stands:`, e);
    return failed();
  }
  return { kind: "wait" };
}

/** The finding Green gets for a merge check that failed twice: the check, its output and the pair it merged. */
export function mergeCheckFinding(f: MergeCheckFailure): string {
  const why = f.neverRerun ? `failed on ${f.sha}, and GitHub never showed its re-run` : `failed on ${f.sha} and again on its re-run`;
  return `The merge check "${f.check}" ${why}. ${f.sha} is GitHub's merge of the PR's head ${f.headSha} into commit ${f.baseSha} of "${f.base}": `
    + `the branch passes alone but breaks "${f.base}" once merged with it. The claim merged "${f.base}" into the branch; make the check pass there. `
    + `The check's output:\n\n${f.output.trim()}`;
}

/** The base every factory PR targets, as the cell API's `BASE` names it. */
export const MERGE_BASE = "main";

/**
 * What the `changes_requested` event holds for a merge check that failed twice: the failure as its cause, and the
 * finding the cell API's context hands Green on the next claim. Each NUL in the check's output is U+FFFD in both.
 */
export function mergeCheckChangeDetail(f: MergeCheckFailure): { cause: Extract<ChangeCause, { kind: "merge_check_failed" }>; findings: string[] } {
  const output = withoutNul(f.output);
  const { check, sha, headSha, baseSha, base } = f;
  return { cause: { kind: "merge_check_failed", check, sha, headSha, baseSha, base, output }, findings: [mergeCheckFinding({ ...f, output })] };
}

/**
 * Moves the InReview item to Queued with its run's next stage at green, naming the merge check's failure. The next
 * claim merges the base, since its PR is open, and Green gets the failure as a finding. An item another path moved
 * first is left alone. Returns whether it moved the item.
 */
export async function sendBackForMergeCheck(
  pool: pg.Pool, item: { itemId: string; runId: string; externalId: string; prNumber: number }, f: MergeCheckFailure, actor: { actor: "system"; actorId: string },
): Promise<boolean> {
  try {
    await withTx(pool, async (c) => {
      await transitionItem(c, item.itemId, "changes_requested", actor, mergeCheckChangeDetail(f));
      await c.query("update run set next_stage = 'green' where id = $1", [item.runId]);
    });
    console.log(`item ${item.externalId}: the merge check "${f.check}" failed twice on ${f.sha}, the merge of PR #${item.prNumber}'s head ${f.headSha} into ${f.baseSha}, so the item goes back to Queued for Green`);
    return true;
  } catch (e) {
    if (e instanceof IllegalTransition) return false;
    throw e;
  }
}
