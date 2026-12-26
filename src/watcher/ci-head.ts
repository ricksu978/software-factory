// PBI 235: CI on the head of an InReview item's PR. When it has failed there, the poller and a `checks_completed`
// webhook delivery send the item back to address, with the failure detail as its findings. Only the PR's head counts:
// a failure on an older commit of the PR, or on any commit that isn't the head when the factory reads it, is ignored.
import type pg from "pg";
import { githubFailed } from "../adapters/github/errors.ts";
import { rateLimited } from "../adapters/github/rate-limit.ts";
import type { ChangeCause, CiCheck, RepoHost } from "../adapters/types.ts";
import { realClock, type Clock } from "../clock.ts";
import { firstRuns, type FirstRun } from "../cell/ci-rerun.ts";
import { ciFailureOf, ciFindings, ciSharedWithBase, type CiFailure } from "../core/ci-findings.ts";
import { withTx } from "../store/db.ts";
import { IllegalTransition, transitionItem } from "../store/items.ts";

/**
 * The CI failure on the head of the PR, or null when CI still runs there, passed, or reported nothing. With `at.sha`,
 * the commit a delivery names, it's null too unless that commit is the head as the PR is read now. With `at.head`, the
 * head the caller read the PR at, as the poller's `prState` gives it, the PR isn't read again. A failure that names no
 * failed check is null as well: address would get no failure detail to work from, so the item stays in review and a
 * failing required check only holds the merge (PBI 181). So is one whose failing tests the base commit fails too: the
 * base is at fault, not the item, as the cell finds it (PBI 215, PBI 292), and the failing check only holds the merge.
 * With `at.fixesBreak`, for the bug item of a break on main that still stands, a failure the base shares counts all the
 * same: the bug item's PR is meant to make main's failing tests pass, so failing them means it hasn't fixed main yet
 * (PBI 618).
 * With `reruns`, the failed checks are re-run once first, and only a check still red after its re-run counts. A
 * re-run check that GitHub still shows at its old failed run once RERUN_DEADLINE_MS has passed on `clock` counts as it
 * failed, and the failure's `neverRerun` names it (PBI 394).
 */
export async function headCiFailure(
  host: RepoHost, repo: string, prNumber: number, at: { sha?: string; head?: string | null; fixesBreak?: boolean } = {}, reruns?: RerunLedger,
  clock: Clock = realClock,
): Promise<HeadCiFailure | null> {
  const head = at.head !== undefined ? at.head : (await host.mergeView(repo, prNumber)).headSha;
  if (!head || (at.sha !== undefined && at.sha !== head)) return null;
  if ((await host.checksOnSha(repo, head)) !== "failure") return null;
  const read = reruns
    ? await afterRerun(host, repo, head, reruns, await host.ciChecksOnSha(repo, head), clock)
    : { checks: await host.ciChecksOnSha(repo, head), neverRerun: [] };
  if (read === WAIT) return null;
  const { checks, neverRerun } = read;
  const f: HeadCiFailure = ciFailureOf(head, checks);
  if (!f.checks.length) return null;
  // The base is only read for a failure every check of which names its tests, since only then can the base share it.
  // A base that can't be read leaves the failure the item's, as the cell charges it. A read GitHub's rate limit refused
  // (#826) is thrown instead, so the poller moves nothing and reads again once the hold ends.
  if (!at.fixesBreak && f.checks.every((c) => c.failingTests.length)) {
    const unlessLimited = (e: unknown) => {
      if (rateLimited(e)) throw e;
      return null;
    };
    const base = await host.defaultBranchSha(repo).catch(unlessLimited);
    if (base && base !== head && ciSharedWithBase(f, await host.ciChecksOnSha(repo, base).catch(unlessLimited))) return null;
  }
  if (neverRerun.length) f.neverRerun = neverRerun;
  return f;
}

/** Whether the item is the bug item of a break on main that still stands (PBI 255), whose PR is meant to make main green. */
export async function fixesStandingBreak(pool: pg.Pool, itemId: string): Promise<boolean> {
  return (await pool.query("select 1 from main_break where bug_item_id = $1 and cleared_at is null limit 1", [itemId])).rowCount === 1;
}

/** A CI failure on a PR's head. `neverRerun` names the failed checks whose re-run GitHub never showed by the deadline. */
export type HeadCiFailure = CiFailure & { neverRerun?: string[] };

/**
 * PBI 233's one re-run of a commit's failed checks, by the item's run and the sha, as `ci_rerun` holds it. The cell's
 * `POST rerun-checks` and the watcher share the record, so a commit's checks are re-run once at most, whichever asks.
 */
export interface RerunLedger {
  /** The re-run recorded for `sha`, or null when its checks were never re-run. */
  get(sha: string): Promise<{ checks: string[]; requestedAt: Date } | null>;
  /**
   * Records the re-run, and answers false when another path recorded one first. `firstRuns`, each re-run check's failed
   * first run, marks it as the worker's own, whose passing checks are filed as flaky (#1137).
   */
  claim(sha: string, checks: string[], requestedAt: Date, firstRuns?: FirstRun[]): Promise<boolean>;
  /** Keeps only the checks the host did re-run, or drops the record when it re-ran none. */
  settle(sha: string, checks: string[]): Promise<void>;
}

/** The ledger of the run's re-runs in `ci_rerun`. */
export function rerunLedger(pool: pg.Pool, runId: string): RerunLedger {
  return {
    async get(sha) {
      const r = (await pool.query<{ checks: string[]; requested_at: Date }>("select checks, requested_at from ci_rerun where run_id = $1 and sha = $2", [runId, sha])).rows[0];
      return r ? { checks: r.checks, requestedAt: r.requested_at } : null;
    },
    async claim(sha, checks, requestedAt, firstRuns) {
      const r = await pool.query(
        "insert into ci_rerun (run_id, sha, checks, requested_at, first_runs) values ($1, $2, $3, $4, $5::jsonb) on conflict (run_id, sha) do nothing",
        [runId, sha, checks, requestedAt, firstRuns ? JSON.stringify(firstRuns) : null],
      );
      return r.rowCount === 1;
    },
    async settle(sha, checks) {
      if (checks.length) await pool.query("update ci_rerun set checks = $3 where run_id = $1 and sha = $2", [runId, sha, checks]);
      else await pool.query("delete from ci_rerun where run_id = $1 and sha = $2", [runId, sha]);
    },
  };
}

/**
 * PBI 394: how long the watcher waits, from when the re-run was asked for, for GitHub to show a new run of each re-run
 * check. Once it has passed with a re-run check still showing its old failed run, the item goes back to address.
 */
export const RERUN_DEADLINE_MS = 30 * 60_000;

const WAIT = Symbol("wait for the re-run");

type Read = { checks: CiCheck[] | null; neverRerun: string[] };

/**
 * PBI 233 for the watcher: a failed head's failed checks are re-run once before the item goes back to address, so a
 * flaky check doesn't cost a claim, a base merge and a PR review round. Answers the checks to judge, or WAIT while
 * the re-run hasn't shown. A re-run check shows its re-run once it has finished after the re-run was asked for. GitHub
 * may still report the old failed run right after the ask, so the ask's time is kept no earlier than the old runs'
 * finish, whatever the two clocks say. A check with no finish time can't be told apart, so it's taken as it reads, as
 * the cell takes it. A check the host refused to re-run, or one a host that can't re-run reports, stands as it failed.
 * GitHub failing to answer the ask throws, and the next poll asks again.
 *
 * PBI 394: GitHub may accept a re-run and never start it. Once RERUN_DEADLINE_MS has passed since the ask, a re-run
 * check still showing its old finished run is judged as that run, and named in `neverRerun`. A re-run GitHub shows
 * running is still waited for.
 */
async function afterRerun(
  host: RepoHost, repo: string, sha: string, reruns: RerunLedger, checks: CiCheck[] | null, clock: Clock,
): Promise<Read | typeof WAIT> {
  const asRead = (checks: CiCheck[] | null): Read => ({ checks, neverRerun: [] });
  if (!checks || !host.rerunChecksOnSha) return asRead(checks);
  let done = await reruns.get(sha);
  if (!done) {
    // GitHub won't re-run a job until its workflow run has finished, and a check that fails later needs its re-run too.
    if (checks.some((c) => c.conclusion === "pending")) return WAIT;
    const failed = checks.filter((c) => c.conclusion === "failure").map((c) => c.name);
    if (!failed.length) return asRead(checks);
    const finished = Math.max(0, ...checks.filter((c) => failed.includes(c.name) && c.completedAt).map((c) => Date.parse(c.completedAt!) + 1));
    const requestedAt = new Date(Math.max(clock.now().getTime(), finished));
    if (await reruns.claim(sha, failed, requestedAt, firstRuns(failed, checks))) {
      let rerun: string[] = [];
      try {
        rerun = (await host.rerunChecksOnSha(repo, sha, failed)).rerun;
      } catch (e) {
        await reruns.settle(sha, []);
        // #826: GitHub's rate limit refused the ask, so nothing was re-run and the next poll asks again.
        if (githubFailed(e) || rateLimited(e)) throw e;
        console.error(`re-running ${failed.join(", ")} on ${sha} failed, so the red CI stands:`, e);
      }
      if (!rerun.length) return asRead(checks);
      await reruns.settle(sha, rerun);
      checks = await host.ciChecksOnSha(repo, sha);
      if (!checks) return asRead(checks);
    }
    done = await reruns.get(sha);
    if (!done) return asRead(checks);
  }
  const at = done.requestedAt.getTime(), rerun = done.checks.filter((n) => checks!.some((c) => c.name === n));
  const of = (n: string) => checks!.find((c) => c.name === n)!;
  if (rerun.some((n) => of(n).conclusion === "pending")) return WAIT;
  const neverShown = rerun.filter((n) => !!of(n).completedAt && Date.parse(of(n).completedAt!) <= at);
  if (!neverShown.length) return asRead(checks);
  if (clock.now().getTime() <= at + RERUN_DEADLINE_MS) return WAIT;
  return { checks, neverRerun: neverShown.filter((n) => of(n).conclusion === "failure") };
}

/** What the `changes_requested` event holds for a CI failure: the failure as its cause, and the findings address gets. */
export function ciChangeDetail(f: CiFailure): { cause: Extract<ChangeCause, { kind: "ci_failed" }>; findings: string[] } {
  return { cause: { kind: "ci_failed", sha: f.sha, checks: f.checks }, findings: ciFindings(f) };
}

/**
 * Moves the InReview item to Queued with its run's next stage at address, naming the CI failure. An item another path
 * moved first, a review, a merge or an earlier poll or delivery of the same failure, is left alone. Returns whether it
 * moved the item. A move for checks whose re-run GitHub never showed by the deadline logs the item, the sha and
 * those checks, whether the poller or a webhook delivery moved it (PBI 394).
 */
export async function sendBackForCi(
  pool: pg.Pool, item: { itemId: string; runId: string; externalId: string }, f: HeadCiFailure, actor: { actor: "system"; actorId: string },
): Promise<boolean> {
  try {
    await withTx(pool, async (c) => {
      await transitionItem(c, item.itemId, "changes_requested", actor, ciChangeDetail(f));
      await c.query("update run set next_stage = 'address' where id = $1", [item.runId]);
    });
    if (f.neverRerun?.length) {
      console.log(`item ${item.externalId}: GitHub never showed a re-run of ${f.neverRerun.map((n) => `"${n}"`).join(", ")} on ${f.sha} by the re-run deadline, so the item goes back to address`);
    }
    return true;
  } catch (e) {
    if (e instanceof IllegalTransition) return false;
    throw e;
  }
}
