// #1019: before the factory records a break of main, it re-runs once, on the merge commit, each check that failed there
// where the first parent passed or never ran. The merge broke main only when the check fails again on that re-run. While
// the re-run runs, nothing is charged and no break is recorded. When it passes, each test the first run's log named is
// filed as a flaky-test issue, or commented on the open one that names it (#1065's fileFlaky).
//
// Each re-run is a row of main_rerun, keyed by the repo, the merge commit and the check, so a check is re-run once at
// most on a merge commit, however often its CI is read, and a restarted control plane doesn't re-run it again. The row
// keeps the first run's URL and the tests its log named, since GitHub's re-run replaces both.
import type pg from "pg";
import { githubFailed } from "../adapters/github/errors.ts";
import { rateLimited } from "../adapters/github/rate-limit.ts";
import { RerunRefused, type CheckRun, type RefusedCheck, type RepoHost } from "../adapters/types.ts";
import { failingTests } from "../core/failing-tests.ts";
import { fileFlaky, MAX_FLAKY_TESTS, type FlakyRerun, type FlakyTracker } from "../control/flaky-filing.ts";
import { withTx } from "../store/db.ts";
import { repoName } from "../store/runs.ts";

/** A re-run of a main check is rare, so the worker prints this line as it starts, as the item's live evidence. */
export const MAIN_RERUN_LINE = "worker: a main check that failed where the first parent passed is re-run once on the merge commit, and a break of main is recorded only when it fails again there (#1019)";

/**
 * How long after the ask a re-run check still showing its first, failed run, or no run at all, is waited for. GitHub may
 * show the old run for a while after it accepts a re-run, drops it before it lists the new one, and may accept a re-run
 * and never start it; past this, the check is judged as it reads.
 */
export const MAIN_RERUN_DEADLINE_MS = 30 * 60_000;

/**
 * How long after the ask a re-run still running holds back the verdict on the merge, however long ago the merge was.
 * Past this, as when a runner hangs, the commit's other checks are judged without it.
 */
export const MAIN_RERUN_PENDING_MS = 60 * 60_000;

/** `settled`: the merge was charged with the check not passed on its re-run, so its tests are never filed as flaky. */
export type MainRerun = { check: string; firstUrl: string; tests: string[]; requestedAt: Date; refused: boolean; flakyFiled: boolean; settled: boolean };

type Commit = { repo_id: string; merge_sha: string };

/** The checks the factory re-ran, or asked to, on the merge commit. */
export async function rerunsOf(pool: pg.Pool, c: Commit): Promise<MainRerun[]> {
  const r = await pool.query<{ check_name: string; first_url: string; tests: string[]; requested_at: Date; refused: boolean; flaky_filed_at: Date | null; settled_at: Date | null }>(
    "select check_name, first_url, tests, requested_at, refused, flaky_filed_at, settled_at from main_rerun where repo_id = $1 and merge_sha = $2",
    [c.repo_id, c.merge_sha],
  );
  return r.rows.map((x) => ({ check: x.check_name, firstUrl: x.first_url, tests: x.tests, requestedAt: x.requested_at, refused: x.refused, flakyFiled: x.flaky_filed_at !== null, settled: x.settled_at !== null }));
}

type AskDeps = { pool: pg.Pool; repoHost: RepoHost; now: Date };

/**
 * Asks the repo host to re-run `checks`, the failed runs on the merge commit that were never re-run there, once. Each is
 * recorded first, with its first run's URL and the tests its log names, so no later read asks again. Answers whether any
 * re-run started, or is still to be asked for: a check the host refused, or a host that can't re-run, leaves the first
 * run standing as it failed. With `mayWait`, a refusal while CI still runs on the commit, or once a refused check no
 * longer shows its first run, as when someone re-ran it by hand, only means "not yet": it keeps no record, so a later
 * pass asks again. The caller limits how long it passes `mayWait`, so a hung run can't hold the verdict for ever.
 * A check GitHub failed on, or whose ask its rate limit refused, keeps no record, so a later pass asks again; when no
 * re-run started, that failure is thrown, so nothing is charged on this pass. GitHub failing the read of a first run's
 * log, or its rate limit refusing it, is thrown before anything is recorded or asked for: the re-run replaces that log,
 * so the next pass must read it first. Any other failed read leaves the check's tests unnamed.
 */
export async function askRerun(d: AskDeps, c: Commit, repo: string, checks: CheckRun[], mayWait = false): Promise<boolean> {
  if (!d.repoHost.rerunChecksOnSha || !checks.length) return false;
  const rows: { name: string; url: string; tests: string[] }[] = [];
  for (const run of checks) {
    const log = await d.repoHost.checkLog(repo, c.merge_sha, run.name).catch((e) => {
      if (githubFailed(e) || rateLimited(e)) throw e;
      console.error(`scheduler: reading the log of ${run.name} on ${c.merge_sha} before its re-run failed, so its tests go unnamed:`, e);
      return null;
    });
    rows.push({ name: run.name, url: run.url, tests: failingTests(log) });
  }
  const claimed = (await d.pool.query<{ check_name: string }>(
    `insert into main_rerun (repo_id, merge_sha, check_name, first_url, tests, requested_at)
     select $1, $2, x.name, x.url, x.tests, $4 from jsonb_to_recordset($3::jsonb) as x(name text, url text, tests jsonb)
     on conflict do nothing returning check_name`,
    [c.repo_id, c.merge_sha, JSON.stringify(rows), d.now],
  )).rows.map((r) => r.check_name);
  if (!claimed.length) return false;
  let rerun: string[] = [];
  let again: string[] = [];
  let failure: unknown;
  const askAgain = (list: RefusedCheck[]) => list.filter((r) => r.askAgain).map((r) => r.check);
  try {
    const answer = await d.repoHost.rerunChecksOnSha(repo, c.merge_sha, claimed);
    rerun = answer.rerun;
    again = askAgain(answer.refused);
  } catch (e) {
    failure = e;
    // The GitHub adapter throws a failed read as it is, and a failed re-run request as a refusal marked askAgain.
    if (githubFailed(e) || rateLimited(e)) again = claimed;
    else if (e instanceof RerunRefused) again = askAgain(e.refused);
  }
  const forget = (names: string[]) =>
    d.pool.query("delete from main_rerun where repo_id = $1 and merge_sha = $2 and check_name = any($3)", [c.repo_id, c.merge_sha, names]);
  if (again.length) await forget(again);
  let refused = claimed.filter((n) => !rerun.includes(n) && !again.includes(n));
  let notYet = false;
  if (refused.length && mayWait) {
    try {
      const runs = await d.repoHost.checkRuns(repo, c.merge_sha);
      notYet = runs.some((r) => r.status === "pending" && !rerun.includes(r.name)) ||
        checks.some((f) => refused.includes(f.name) && !runs.some((r) => r.name === f.name && r.status === "failure" && r.url === f.url));
    } catch (e) {
      // Without this read a refusal can't be told from "not yet", so the next pass asks again.
      await forget(refused);
      throw e;
    }
  }
  if (notYet) {
    console.log(`scheduler: ${refused.join(", ")} on ${c.merge_sha} can't be re-run while CI there is still running or was re-run by hand, so a later pass asks again (#1019)`);
    await forget(refused);
    refused = [];
  } else if (refused.length && failure) {
    console.error(`scheduler: re-running ${refused.join(", ")} on ${c.merge_sha} failed, so the red CI stands:`, failure);
  }
  if (refused.length) {
    await d.pool.query("update main_rerun set refused = true where repo_id = $1 and merge_sha = $2 and check_name = any($3)", [c.repo_id, c.merge_sha, refused]);
  }
  if (failure && again.length) throw failure;
  if (rerun.length) console.log(`scheduler: re-running ${rerun.join(", ")} on ${c.merge_sha} once before recording a break of main (#1019)`);
  return rerun.length > 0 || notYet;
}

/**
 * Whether a check re-run on the merge commit hasn't shown its re-run yet, less than MAIN_RERUN_DEADLINE_MS after the ask:
 * it still shows the failed first run, by that run's URL, or `runs`, all the commit's check runs, hold none of its name,
 * since GitHub drops the old run before it lists the new one.
 */
export function rerunNotShown(reruns: MainRerun[], runs: CheckRun[], now: Date): boolean {
  return reruns.some((r) => !r.refused && now.getTime() - r.requestedAt.getTime() < MAIN_RERUN_DEADLINE_MS &&
    (!runs.some((x) => x.name === r.check) || runs.some((x) => x.name === r.check && x.status === "failure" && x.url === r.firstUrl)));
}

/** Whether a check re-run on the merge commit failed there again: it shows a failed run at a URL other than its first. */
export function failedAgain(reruns: MainRerun[], runs: CheckRun[]): boolean {
  return reruns.some((r) => !r.refused && runs.some((x) => x.name === r.check && x.status === "failure" && x.url !== r.firstUrl));
}

/**
 * CI's verdict on a commit, `pending` while one of its re-runs hasn't shown or still runs. In the gap where GitHub lists
 * no run of a re-run check, the checks left on the commit alone would read as passed, cancelled or none. The check runs
 * are read only for a commit with re-runs.
 */
export async function statusWithReruns(d: AskDeps, repo: string, sha: string): Promise<string> {
  const state = await d.repoHost.checksOnSha(repo, sha);
  if (state === "failure" || state === "pending") return state;
  const r = await d.pool.query<{ repo_id: string; url: string }>(
    "select repo.id as repo_id, repo.url from repo where exists (select from main_rerun m where m.repo_id = repo.id and m.merge_sha = $1)", [sha]);
  const on = r.rows.find((x) => repoName(x.url) === repo);
  if (!on) return state;
  const reruns = await rerunsOf(d.pool, { repo_id: on.repo_id, merge_sha: sha });
  const runs = await d.repoHost.checkRuns(repo, sha);
  return rerunNotShown(reruns, runs, d.now) || rerunPending(reruns, runs, d.now) ? "pending" : state;
}

/** Whether a check re-run on the merge commit is still running there, less than MAIN_RERUN_PENDING_MS after the ask. */
export function rerunPending(reruns: MainRerun[], runs: CheckRun[], now: Date): boolean {
  return reruns.some((r) => !r.refused && now.getTime() - r.requestedAt.getTime() < MAIN_RERUN_PENDING_MS &&
    runs.some((x) => x.name === r.check && x.status === "pending"));
}

/**
 * Whether `parent`, the first parent of a merge being judged, may still turn green by a re-run, so a merge that failed
 * the same checks can't be told yet from one that broke main itself: one of its re-runs is running or hasn't shown yet,
 * or one is still due. A re-run is due while the parent is itself a merge whose verdict is still out, with a failed check
 * never asked for, as when GitHub failed the ask or the parent's own first parent is undecided. `runs` are its check runs.
 */
export async function parentRerunOpen(d: AskDeps, parent: Commit, runs: CheckRun[]): Promise<boolean> {
  const failed = runs.filter((r) => r.status === "failure");
  const reruns = await rerunsOf(d.pool, parent);
  if (rerunPending(reruns, runs, d.now) || rerunNotShown(reruns, runs, d.now)) return true;
  if (!d.repoHost.rerunChecksOnSha || failed.every((f) => reruns.some((r) => r.check === f.name))) return false;
  // The merges settleMerges still has to judge.
  const open = await d.pool.query(
    `select 1 from item i join run r on r.item_id = i.id and r.ended_at is null
     where r.repo_id = $1 and r.merge_sha = $2 and i.state = 'Accepted' and r.waits_on_branch is null and r.live_evidence is null limit 1`,
    [parent.repo_id, parent.merge_sha],
  );
  return open.rowCount! > 0;
}

/**
 * Settles, as the merge is charged, each of its re-run checks that `runs` doesn't show passed. Its re-run failed again,
 * or never ended in time, so a pass someone's later re-run gets isn't the factory's re-run passing.
 */
export async function settleReruns(tx: pg.PoolClient, c: Commit, runs: CheckRun[], now: Date): Promise<void> {
  await tx.query("update main_rerun set settled_at = $4 where repo_id = $1 and merge_sha = $2 and settled_at is null and not check_name = any($3)",
    [c.repo_id, c.merge_sha, runs.filter((r) => r.status === "success").map((r) => r.name), now]);
}

type FlakyDeps = { pool: pg.Pool; repoHost: RepoHost; flakyTracker?: FlakyTracker | undefined; now: Date };

/**
 * Files the tests of each check re-run on the merge commit that passed there, not yet filed or settled, as flaky in `repo`, the
 * item's repo, with `item` as `#<n>`. `runs` are the commit's check runs, read here when not given. A filing GitHub
 * refuses is logged, as is each test past the first MAX_FLAKY_TESTS of a check, which isn't filed; GitHub failing throws, so the next pass tries again, and fileFlaky's markers file nothing twice.
 */
export async function fileFlakyReruns(d: FlakyDeps, c: Commit, repo: string, item: string, runs?: CheckRun[]): Promise<void> {
  if (!d.flakyTracker) return;
  const due = (await rerunsOf(d.pool, c)).filter((r) => !r.refused && !r.flakyFiled && !r.settled);
  if (!due.length) return;
  runs ??= await d.repoHost.checkRuns(repo, c.merge_sha);
  const over: { test: string; error: string }[] = [];
  const passed: FlakyRerun[] = due.flatMap((r) => {
    const run = runs!.find((x) => x.name === r.check && x.status === "success");
    if (!run) return [];
    for (const test of r.tests.slice(MAX_FLAKY_TESTS)) over.push({ test, error: `the factory files at most ${MAX_FLAKY_TESTS} tests per check run, and the check "${r.check}" named ${r.tests.length}` });
    return [{ check: r.check, sha: c.merge_sha, firstRunUrl: r.firstUrl, rerunUrl: run.url, tests: r.tests.slice(0, MAX_FLAKY_TESTS) }];
  });
  if (!passed.length) return;
  // A test past the cap of one check that another check names within its own is filed with that one.
  const dropped = [...new Map(over.filter((o) => !passed.some((p) => p.tests.includes(o.test))).map((o) => [o.test, o])).values()];
  const tracker = d.flakyTracker;
  await withTx(d.pool, async (tx) => {
    // The cell API files flaky tests under the same lock, so the two never file one test twice at once.
    await tx.query("select pg_advisory_xact_lock(1065, hashtext($1))", [repo]);
    for (const o of [...await fileFlaky(tracker, repo, item, passed), ...dropped]) {
      if ("error" in o) console.error(`scheduler: the flaky issue for the test "${o.test}" on ${c.merge_sha} couldn't be filed in ${repo}: ${o.error}`);
    }
    await tx.query("update main_rerun set flaky_filed_at = $4 where repo_id = $1 and merge_sha = $2 and check_name = any($3)",
      [c.repo_id, c.merge_sha, passed.map((p) => p.check), d.now]);
  });
}
