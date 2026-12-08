// PBI 515: the Queued items the factory passes over while CI on the commit their stage pushed is still running.
import type pg from "pg";
import type { RepoHost } from "../adapters/types.ts";
import { NONE_AFTER_MS, PENDING_CI_CAP_MS } from "../core/ci-wait.ts";
import { repoName } from "./runs.ts";

/** A Queued item whose stage ended its claim while CI on `sha` was still running, from `since`, still within the cap. */
export type CiWait = { itemId: string; repo: string; sha: string; since: Date };

/**
 * Every Queued item whose last transition is `ci_pending` (PBI 515), within PENDING_CI_CAP_MS of when its stage began
 * waiting on the commit. One past the cap is claimable again, so its claim asks the pending-CI question (PBI 234).
 */
export async function ciWaits(c: pg.Pool | pg.PoolClient, now: Date): Promise<CiWait[]> {
  const rows = (await c.query<{ id: string; sha: string; since: Date; repo_url: string }>(
    `select i.id, e.payload->>'sha' as sha, (e.payload->>'since')::timestamptz as since, repo.url as repo_url
     from item i
     join lateral (select payload from event e where e.item_id = i.id and e.kind = 'transition' order by e.at desc, e.id desc limit 1) e on true
     join lateral (select repo_id from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) r on true
     join repo on repo.id = r.repo_id
     where i.state = 'Queued' and e.payload->>'event' = 'ci_pending'
       and (e.payload->>'since')::timestamptz > $1`,
    [new Date(now.getTime() - PENDING_CI_CAP_MS)],
  )).rows;
  return rows.map((r) => ({ itemId: r.id, repo: repoName(r.repo_url), sha: r.sha, since: r.since }));
}

/**
 * The items of ciWaits on whose commit CI is still running, as the repo host answers now. CI that passed, failed or
 * was cancelled lets the item be claimed, and its claim reads the answer. No checks on the commit yet holds the item for
 * NONE_AFTER_MS from when its stage began waiting, as the cell API reads them as pending that long. A host that can't
 * answer doesn't hold the item back: its claim reads CI itself, and ends again if CI still runs.
 * A failure while other checks on the commit still run is CI still running too: the host answers failure as soon as
 * one check fails, and the claim waits for every check to finish before it re-runs the failed ones.
 */
export async function waitingOnCi(c: pg.Pool | pg.PoolClient, repoHost: Pick<RepoHost, "checksOnSha" | "ciChecksOnSha"> | undefined, now: Date): Promise<Set<string>> {
  const out = new Set<string>();
  if (!repoHost) return out;
  for (const w of await ciWaits(c, now)) {
    const status = await repoHost.checksOnSha(w.repo, w.sha).catch((e: unknown) => {
      console.error(`reading CI on ${w.sha} for item ${w.itemId} failed, so the item isn't held back for it:`, e);
      return null;
    });
    if (status === "pending" || (status === "none" && now.getTime() - w.since.getTime() < NONE_AFTER_MS)) out.add(w.itemId);
    else if (status === "failure") {
      const checks = await repoHost.ciChecksOnSha(w.repo, w.sha).catch((e: unknown) => {
        console.error(`reading the checks on ${w.sha} for item ${w.itemId} failed, so the item isn't held back for them:`, e);
        return null;
      });
      if (checks?.some((x) => x.conclusion === "pending")) out.add(w.itemId);
    }
  }
  return out;
}
