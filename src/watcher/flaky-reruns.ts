// #1137: a CI re-run the worker asks for itself, on the head of an InReview item's PR (PBI 233, PBI 235) or on a merge
// check (#1073), names the flaky test it proves, as a stage's re-run does since #1065. When the worker asks for the
// re-run, `ci_rerun` records each re-run check's first run: its URL and the tests its log named. Once every re-run check
// has finished, each one that passed had a flaky first run, so each test that first run named is filed as a flaky-test
// issue in the item's repo, or commented on in the open one naming it (src/control/flaky-filing.ts). A first run that
// named no test files nothing, and the worker logs a line naming the check and the commit. A check that failed again is
// a real failure, so nothing is filed for it. So is a check GitHub still shows at its old failed run once
// RERUN_DEADLINE_MS has passed, since the item goes back then (PBI 394), and the checks that passed are filed without it.
//
// `ci_rerun.flaky_filed_at` is set in the filing's transaction, so the poller and a webhook delivery reading the same
// re-run file once between them, and a later read files nothing, even after the issue was closed. Filing that GitHub
// refuses is logged, and not tried again. GitHub failing or out of reach rolls the mark back and sets
// `flaky_failed_at`, and each poll tries such a re-run again for FILING_RETRY_HOURS (retryFailedFilings), since a PR that
// merged or an item that went back has its commit read by nothing else. The markers fileFlaky leaves keep that retry from
// filing twice. A failed filing never holds up the merge or the send-back it comes before (tryFileWorkerReruns).
import type pg from "pg";
import type { CiCheck, RepoHost } from "../adapters/types.ts";
import { githubFailed } from "../adapters/github/errors.ts";
import { rateLimited } from "../adapters/github/rate-limit.ts";
import { realClock, type Clock } from "../clock.ts";
import type { FirstRun } from "../cell/ci-rerun.ts";
import { runAfterCommit, withTx } from "../store/db.ts";
import { fileFlaky, MAX_FLAKY_TESTS, type FlakyRerun, type FlakyTracker } from "../control/flaky-filing.ts";
import { RERUN_DEADLINE_MS } from "./ci-head.ts";

/**
 * #1137: the worker prints this as it starts. A worker re-run that passes is rare, so the line is the live evidence that
 * the running worker files flaky-test issues for one.
 */
export const WORKER_FLAKY_RERUN_LINE =
  "poller: files flaky-test issues for the CI re-runs it asks for on a PR in review and on a merge check, naming each test a first run failed once its re-run goes green (#1137)";

/** How long, from its first failure, a filing GitHub failed is tried again by each poll. */
const FILING_RETRY_HOURS = 24;

/** A re-run the worker asked for and hasn't filed for: the item it belongs to, its checks, when it was asked, and their first runs. */
type Row = { run_id: string; external_id: string; checks: string[]; requested_at: Date; first_runs: FirstRun[] };

/**
 * Whether the re-run of `name` has finished: GitHub lists it, none of its runs is pending, and a failed run finished
 * after the ask, since GitHub may still show the old failed run for a while after it. A run with no finish time is taken
 * as it reads, as afterRerun takes it. Once `late`, past the re-run deadline, only a pending run is still waited for.
 */
function settled(name: string, checks: CiCheck[], requestedAt: Date, late: boolean): boolean {
  const mine = checks.filter((c) => c.name === name);
  if (mine.some((c) => c.conclusion === "pending")) return false;
  if (late) return true;
  return mine.length > 0 && !mine.some((c) => c.conclusion !== "success" && !!c.completedAt && Date.parse(c.completedAt) <= requestedAt.getTime());
}

const passed = (name: string, checks: CiCheck[]) => {
  const mine = checks.filter((c) => c.name === name);
  return mine.length > 0 && mine.every((c) => c.conclusion === "success");
};

/** The re-run checks of `row` that passed on `sha`, each with its first run, as fileFlaky takes them. */
export function passedWorkerReruns(sha: string, row: Pick<Row, "checks" | "first_runs">, checks: CiCheck[]): FlakyRerun[] {
  return row.checks.filter((n) => passed(n, checks)).map((name) => {
    const f = row.first_runs.find((x) => x.name === name);
    return {
      check: name, sha, firstRunUrl: f?.url ?? "", rerunUrl: checks.find((c) => c.name === name && c.url)?.url ?? "", tests: [...(f?.tests ?? [])],
      ...(f?.logUnread ? { logUnread: true } : {}),
    };
  });
}

/**
 * Files the flaky tests of each re-run the worker asked for on `sha` in `repo` that has finished and hasn't been filed
 * for, whichever item's run asked for it. Reads CI on `sha` only when such a re-run is recorded. Never throws for a
 * filing GitHub refuses, which it logs and doesn't try again; GitHub failing or out of reach throws, and the re-run is
 * recorded for retryFailedFilings to try again. `clock` tells whether a re-run's deadline has passed.
 */
export async function fileWorkerReruns(
  pool: pg.Pool, host: RepoHost, tracker: FlakyTracker | undefined, repo: string, sha: string, clock: Clock = realClock,
): Promise<void> {
  if (!tracker) return;
  const rows = (await pool.query<Row>(
    `select cr.run_id, i.external_id, cr.checks, cr.requested_at, cr.first_runs
     from ci_rerun cr join run r on r.id = cr.run_id join item i on i.id = r.item_id join repo on repo.id = r.repo_id
     where cr.sha = $2 and cr.first_runs is not null and cr.flaky_filed_at is null and lower(repo.url) = lower($1)
     order by i.external_id`,
    [`https://github.com/${repo}`, sha],
  )).rows;
  if (!rows.length) return;
  try {
    const checks = await host.ciChecksOnSha(repo, sha);
    if (!checks) return;
    for (const row of rows) {
      const late = clock.now().getTime() > row.requested_at.getTime() + RERUN_DEADLINE_MS;
      if (!row.checks.every((n) => settled(n, checks, row.requested_at, late))) continue;
      await withTx(pool, (c) => fileOne(c, tracker, repo, sha, row, checks));
    }
  } catch (e) {
    // Every re-run on the commit not filed yet, since the failure stopped the ones after it too.
    await pool.query(
      "update ci_rerun set flaky_failed_at = coalesce(flaky_failed_at, now()) where sha = $1 and run_id = any($2) and flaky_filed_at is null",
      [sha, rows.map((r) => r.run_id)],
    );
    throw e;
  }
}

/**
 * fileWorkerReruns for a caller with a merge or a send-back of its own to make, which a failed filing must not stop:
 * the failure is logged, and a later poll tries the filing again.
 */
export async function tryFileWorkerReruns(...args: Parameters<typeof fileWorkerReruns>): Promise<void> {
  const [, , , repo, sha] = args;
  await fileWorkerReruns(...args).catch((e: unknown) => console.error(`filing the flaky tests of the re-runs on ${sha} in ${repo} failed, the poller retries it:`, e));
}

/**
 * Tries again each filing GitHub failed in the last FILING_RETRY_HOURS for an item of the backlog `sourceId`, whatever
 * state the item is in now. Never throws for one that fails again.
 */
export async function retryFailedFilings(pool: pg.Pool, host: RepoHost, tracker: FlakyTracker | undefined, sourceId: string, clock?: Clock): Promise<void> {
  if (!tracker) return;
  const rows = (await pool.query<{ url: string; sha: string }>(
    `select distinct repo.url, cr.sha
     from ci_rerun cr join run r on r.id = cr.run_id join item i on i.id = r.item_id join repo on repo.id = r.repo_id
     where i.source_id = $1 and cr.flaky_filed_at is null and cr.flaky_failed_at > now() - make_interval(hours => $2)`,
    [sourceId, FILING_RETRY_HOURS],
  )).rows;
  for (const { url, sha } of rows) await tryFileWorkerReruns(pool, host, tracker, url.replace(/^https:\/\/github\.com\//i, ""), sha, clock);
}

/**
 * Marks `row`'s re-run filed and files it, in one transaction under the cell API's per-repo lock on flaky filing, so
 * two runs that hit the same flake at once file one issue. GitHub failing or out of reach throws, which rolls the
 * mark back for a later poll to try again. The lines about tests it doesn't file are logged only once the mark is
 * committed, so a filing tried again on each poll logs them once.
 */
async function fileOne(c: pg.PoolClient, tracker: FlakyTracker, repo: string, sha: string, row: Row, checks: CiCheck[]): Promise<void> {
  const took = await c.query(
    "update ci_rerun set flaky_filed_at = now() where run_id = $1 and sha = $2 and flaky_filed_at is null",
    [row.run_id, sha],
  );
  if (took.rowCount !== 1) return;
  const item = row.external_id;
  const reruns = passedWorkerReruns(sha, row, checks);
  for (const r of reruns.filter((x) => !x.tests.length)) {
    runAfterCommit(c, async () => console.log(r.logUnread
      ? `poller: the re-run of the check "${r.check}" on ${sha} passed for item ${item}, but its first run's log couldn't be read, so it named no failing test and no flaky issue was filed`
      : `poller: the re-run of the check "${r.check}" on ${sha} passed for item ${item}, but its first run's log named no failing test, so no flaky issue was filed`));
  }
  // As the cell API's route, at most MAX_FLAKY_TESTS tests of one check run are filed, and the log says so of the rest.
  const named = reruns.filter((x) => x.tests.length).map((x) => ({ ...x, tests: x.tests.slice(0, MAX_FLAKY_TESTS) }));
  // A test past the cap of one check that another check names within its own is filed with that one.
  for (const r of reruns.filter((x) => x.tests.length > MAX_FLAKY_TESTS)) {
    const left = r.tests.filter((t) => !named.some((x) => x.tests.includes(t))).length;
    if (left) runAfterCommit(c, async () => console.error(`poller: the check "${r.check}" on ${sha} named ${r.tests.length} failing tests for item ${item}, and only the first ${MAX_FLAKY_TESTS} are filed for it as flaky, which leaves ${left} unfiled`));
  }
  if (!named.length) return;
  await c.query("select pg_advisory_xact_lock(1065, hashtext($1))", [repo]);
  try {
    for (const o of await fileFlaky(tracker, repo, `#${item}`, named)) {
      const of = named.filter((x) => x.tests.includes(o.test)).map((x) => `"${x.check}"`).join(", ");
      if ("error" in o) console.error(`poller: the flaky issue for the test "${o.test}" of ${of} on ${sha} couldn't be filed in ${repo} for item ${item}: ${o.error}`);
      else if (o.action !== "already") console.log(`poller: ${o.action === "filed" ? "filed" : "commented on"} flaky issue #${o.issue} in ${repo} for the test "${o.test}" of ${of} on ${sha}, for item ${item}`);
    }
  } catch (e) {
    if (githubFailed(e) || rateLimited(e)) throw e;
    console.error(`poller: the flaky issues for the re-run on ${sha} couldn't be filed in ${repo} for item ${item}:`, e);
  }
}
