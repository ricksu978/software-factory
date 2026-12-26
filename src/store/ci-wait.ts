// PBI 515: the Queued items the factory passes over while CI on the commit their stage pushed is still running.
import type pg from "pg";
import { rateLimited, type RateLimited } from "../adapters/github/rate-limit.ts";
import { CONTEXT_FAILED } from "../core/hand-back.ts";
import type { RepoHost } from "../adapters/types.ts";
import { ciPendingCapMs } from "../config/repo-config.ts";
import { cancelledWaitEnds, NONE_AFTER_MS, PENDING_CI_CAP_MS, type CarriedRerun } from "../core/ci-wait.ts";
import { pendingCiNames } from "../core/questions.ts";
import { ANSWERED } from "./items.ts";
import { repoName, runBranch } from "./runs.ts";

/** #725: the branch a factory PR merges into, whose rules name the checks it requires. */
const BASE = "main";

/**
 * A Queued item whose stage ended its claim while CI on `sha` was still running, from `since`, still within the cap.
 * PBI 853: `capMs` is the cap the cell waited under, from the run's pinned config, as its ci_pending transition recorded
 * it. A transition from before the cell recorded one has none, and the repo's config on main gives the cap instead.
 * #974: `rerunOld` is each check's run before the re-run the stage asked for just before it ended its claim, as its
 * ci_pending transition's `rerun.old` names it, so the item is held until CI shows each re-run, as its claim would.
 * #1040: `cancelledAt` is when a person cancelled the run on `sha` while the run's branch, `branch`, still pointed at
 * it, as the ci_pending transition names it. Such a wait is held while CI on `sha` stays cancelled and nothing newer was
 * pushed to the branch, for the hour from the earlier of `since` and `cancelledAt`.
 */
export type CiWait = {
  itemId: string; repo: string; sha: string; since: Date; capMs?: number; rerunOld?: NonNullable<CarriedRerun["old"]>;
  cancelledAt?: Date; branch?: string;
};

/**
 * Every Queued item whose last transition is `ci_pending` (PBI 515), whatever its wait. waitingOnCi keeps those within
 * their cap. One past it is claimable again, so its claim reads CI once more and, when CI still runs, asks the
 * pending-CI question (PBI 234, PBI 853).
 */
export async function ciWaits(c: pg.Pool | pg.PoolClient): Promise<CiWait[]> {
  const rows = (await c.query<{ id: string; sha: string; since: Date; cap_minutes: string | null; rerun_old: unknown; repo_url: string;
    cancelled_at: string | null; branch: string | null; external_id: string; run_number: number | null }>(
    `select i.id, e.payload->>'sha' as sha, (e.payload->>'since')::timestamptz as since, e.payload->>'capMinutes' as cap_minutes,
       e.payload->'rerun'->'old' as rerun_old, repo.url as repo_url, e.payload->>'cancelledAt' as cancelled_at,
       r.branch, i.external_id, r.run_number
     from item i
     join lateral (select payload from event e where e.item_id = i.id and e.kind = 'transition' order by e.at desc, e.id desc limit 1) e on true
     join lateral (select repo_id, branch, run_number from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) r on true
     join repo on repo.id = r.repo_id
     where i.state = 'Queued' and e.payload->>'event' = 'ci_pending'`,
  )).rows;
  return rows.map((r) => {
    const cap = r.cap_minutes === null ? NaN : Number(r.cap_minutes);
    const old = Array.isArray(r.rerun_old) ? (r.rerun_old as NonNullable<CarriedRerun["old"]>).filter((o) => o && typeof o.name === "string") : [];
    const cancelledAt = r.cancelled_at === null ? null : new Date(r.cancelled_at);
    const cancelled = cancelledAt && !Number.isNaN(cancelledAt.getTime()) && r.run_number !== null
      ? { cancelledAt, branch: runBranch({ branch: r.branch, externalId: r.external_id, runNumber: r.run_number }) } : {};
    return { itemId: r.id, repo: repoName(r.repo_url), sha: r.sha, since: r.since, ...(Number.isInteger(cap) && cap > 0 ? { capMs: cap * 60_000 } : {}),
      ...(old.length ? { rerunOld: old } : {}), ...cancelled };
  });
}

type ConfigReader = Partial<Pick<RepoHost, "readFile">>;

/**
 * PBI 853: each repo's pending-CI cap in milliseconds, its config.yml's `ci_pending_minutes` on main, read once per
 * repo and all at once. A key that's missing or wrong, a repo without a config, a host that reads no files or a read
 * that fails leaves the repo at PENDING_CI_CAP_MS, the 60 minutes every repo had before the key.
 */
export async function capsOf(repos: string[], host: ConfigReader): Promise<Map<string, number>> {
  const unique = [...new Set(repos)];
  return new Map(await Promise.all(unique.map(async (repo): Promise<[string, number]> => {
    if (!host.readFile) return [repo, PENDING_CI_CAP_MS];
    try {
      return [repo, ciPendingCapMs(await host.readFile(repo, "main", ".factory/config.yml"))];
    } catch (e) {
      console.error(`reading ci_pending_minutes for ${repo} failed, so its items wait on CI for ${PENDING_CI_CAP_MS / 60_000} minutes:`, e);
      return [repo, PENDING_CI_CAP_MS];
    }
  })));
}

/**
 * PBI 853: the waits whose cap hasn't passed since their stage began waiting. A wait's own `capMs`, the one its cell
 * waited under, comes first, so the scheduler frees the item when the cell would ask, even when main's config has
 * changed since the run pinned its own. `caps`, from main, serves only a wait that recorded none.
 * #1040: a wait on a run a person cancelled is kept while either limit has time left: the pending-CI cap from `since`,
 * or its hour, PENDING_CI_CAP_MS from the earlier of `since` and `cancelledAt`, whatever the repo's cap. Which one
 * holds it depends on what CI reads now, so heldOnCi chooses: the hour while CI stays cancelled, the cap for a re-run.
 * Such a wait comes back with the cap it got here as its `capMs`, for heldOnCi to apply.
 */
export function withinCap(waits: CiWait[], caps: Map<string, number>, now: Date): CiWait[] {
  return waits.flatMap((w) => {
    const capMs = w.capMs ?? caps.get(w.repo) ?? PENDING_CI_CAP_MS;
    if (!w.cancelledAt) return now.getTime() - w.since.getTime() < capMs ? [w] : [];
    return withinPendingCap({ ...w, capMs }, now) || withinCancelledHour(w, now) ? [{ ...w, capMs }] : [];
  });
}

const withinPendingCap = (w: CiWait, now: Date) => now.getTime() - w.since.getTime() < (w.capMs ?? PENDING_CI_CAP_MS);
const withinCancelledHour = (w: CiWait, now: Date) => !!w.cancelledAt && now.getTime() < cancelledWaitEnds(w.since, w.cancelledAt).getTime();

type CiReader = Pick<RepoHost, "checksOnSha" | "ciChecksOnSha"> & Partial<Pick<RepoHost, "requiredChecks" | "reportedChecksOnSha" | "commitsAfter" | "onBranch">>;
type CiCheck = NonNullable<Awaited<ReturnType<RepoHost["ciChecksOnSha"]>>>[number];

/**
 * #974: whether a re-run check still shows its old run, as the cell's rerunShown tells: a check shows its re-run once
 * it reads at a new URL, or has finished again after its old run finished. A check with neither is taken as it reads.
 */
export function rerunNotShown(old: NonNullable<CarriedRerun["old"]>, now: CiCheck[]): boolean {
  return old.some((o) => !now.some((c) => c.name === o.name && (
    (!!o.url && c.url !== o.url) ||
    (c.conclusion !== "pending" && !!o.completedAt && !!c.completedAt && Date.parse(c.completedAt) > Date.parse(o.completedAt)) ||
    (!o.url && !o.completedAt))));
}

/**
 * The items of ciWaits, within their repo's cap (PBI 853), on whose commit CI is still running, as the repo host answers now. CI that passed or
 * failed lets the item be claimed, and its claim reads the answer, as does CI that was cancelled, apart from the #1040
 * case below. No checks on the commit yet holds the item for
 * NONE_AFTER_MS from when its stage began waiting, as the cell API reads them as pending that long. A host that can't
 * answer doesn't hold the item back: its claim reads CI itself, and ends again if CI still runs.
 * A failure while other checks on the commit still run is CI still running too: the host answers failure as soon as
 * one check fails, and the claim waits for every check to finish before it re-runs the failed ones.
 * #974: so is a failure on a commit whose re-run CI doesn't show yet: a wait with `rerunOld` is held while any re-run
 * check still shows its old run, by the same URL and no later finish, as its claim counts that as CI still running.
 * #759: CI that passed or failed while a check the repo requires on main has no check run or commit status on the
 * commit yet counts as no checks yet, so it holds the item for NONE_AFTER_MS too. A fast check that finished first,
 * such as lint, no longer frees the item before `ci` has started. A host that can't tell the required checks, or whose
 * read of them fails, requires none. A read GitHub's rate limit refused holds the item within NONE_AFTER_MS (#826).
 * PBI 853: a wait is held by the cap its cell recorded on its ci_pending transition. Only for a wait that recorded none
 * does `caps` read the repo's config.yml on main for its `ci_pending_minutes`. The scheduler and Floor pass their repo
 * host. Without it such a wait gets PENDING_CI_CAP_MS and the host is asked only about CI.
 * #725: so are the items of headWaits, at address while anything on their PR's head is unfinished, as ciOnHead
 * reads it, within the repo's cap from when they began waiting on that head (headSince). Those include the items of
 * ciWaits at address, so one whose PR's head moved on from the commit it waited on waits on the new head alone: CI
 * still running on the old commit no longer holds it. When the head can't be read, the old commit's CI holds it as before.
 * #1040: CI that was cancelled holds a wait whose stage ended its claim on a run a person cancelled, within its hour,
 * while nothing newer was pushed to the run's branch. A re-run still running holds it as CI still running does, under
 * the pending-CI cap from `since`, as the cell reads it.
 */
export async function waitingOnCi(c: pg.Pool | pg.PoolClient, host: (CiReader & Partial<HeadReader>) | undefined, now: Date, caps?: ConfigReader): Promise<Set<string>> {
  if (!host) return new Set();
  const repoHost = readOnce(host);
  const [waits, heads] = await Promise.all([ciWaits(c), repoHost.prState ? headWaits(c) : Promise.resolve([])]);
  if (waits.length === 0 && heads.length === 0) return new Set();
  const uncapped = [...waits.filter((w) => w.capMs === undefined).map((w) => w.repo), ...heads.filter((w) => w.capMs === undefined).map((w) => w.repo)];
  const capped = uncapped.length ? await capsOf(uncapped, caps ?? {}) : new Map<string, number>();
  const [held, onHead] = await Promise.all([
    waits.length ? heldOnCi(withinCap(waits, capped, now), repoHost, now) : Promise.resolve(new Set<string>()),
    heads.length ? heldOnHead(heads, repoHost as HeadReader, now, capped, headSince(c, now)) : Promise.resolve({ held: new Set<string>(), moved: new Set<string>() }),
  ]);
  return new Set([...[...held].filter((id) => !onHead.moved.has(id)), ...onHead.held]);
}

/** #725: the reads heldOnCi and heldOnHead both make. */
const SHARED_READS = new Set<string | symbol>(["requiredChecks", "reportedChecksOnSha", "checksOnSha"]);

/**
 * #725: `host` for one pass, asked each of SHARED_READS once per repo and commit or branch, so an item both heldOnCi and
 * heldOnHead look at costs one read of each. A read that fails rejects for both, and each treats that its own way.
 */
function readOnce<H extends object>(host: H): H {
  const answers = new Map<string, unknown>();
  return new Proxy(host, {
    get(target, key) {
      const read: unknown = Reflect.get(target, key);
      if (typeof read !== "function" || !SHARED_READS.has(key)) return read;
      return (...args: unknown[]) => {
        const asked = JSON.stringify([key, ...args]);
        if (!answers.has(asked)) answers.set(asked, read.apply(target, args));
        return answers.get(asked);
      };
    },
  });
}

/**
 * #725: an item the claim could take at address, with its PR open: Queued by requested changes, an address attempt
 * that ended without finishing, its own stage's wait on CI or anything else, or a NeedsInput or SignOff item whose
 * question was answered. It waits on CI on the PR's head from `since`: the transition that queued it, the answer that
 * lets it be claimed, or for a `ci_pending` item when its stage began waiting. The repo's pending-CI cap counts from
 * then for the head the item was first seen waiting on, and from when a new head was seen for each one after it
 * (headSince). A `ci_pending` item names `sha`, the commit its stage pushed and waited on, and `capMs` when its cell
 * recorded one: while the head is still that commit its recorded wait and cap stand, and a head that moved on from it
 * begins a wait of its own when first seen. `cancelled` says a person cancelled CI on `sha`, as #1040's `cancelledAt` on its ci_pending transition names.
 * `handedBack` says the claim that ended as it was queued left it in the wait it was in, so that wait goes on: its
 * head's recorded start stands while the head is unchanged (headSince). That is a cell's hand-back of a claim it did no
 * work in (#950, #1408), or a claim that took up an overdue `headWait` and ended before any attempt got past it
 * (endedInHeadWait), as when its cell failed to start.
 * `answered` holds the pending-CI questions a person answered for the item, whose answers let its claim go past what
 * they named on the head they were about (pastAnswer).
 */
export type HeadWait = { itemId: string; repo: string; prNumber: number; since: Date; sha?: string; capMs?: number; cancelled?: true; handedBack?: true; answered?: AnsweredCi[] };

/** #725: a pending-CI question a person answered: the commit it was about, and its body, which names what was pending. */
export type AnsweredCi = { sha: string; body: string };

/** The pending-CI questions of item `id`, an SQL expression, that a person answered. The factory's own answers leave answered_by null. */
const answeredCiOf = (id: string) => `(select jsonb_agg(jsonb_build_object('sha', q.pending_ci->>'sha', 'body', q.body)) from question q
         where q.item_id = ${id} and q.answer is not null and q.answered_by is not null and q.pending_ci->>'sha' is not null)`;

/** #725: the pending-CI questions about `sha` that a person answered for the item. */
export async function answeredOnHead(c: pg.Pool | pg.PoolClient, itemId: string, sha: string): Promise<AnsweredCi[]> {
  const all = (await c.query<{ answered: AnsweredCi[] | null }>(`select ${answeredCiOf("$1::uuid")} as answered`, [itemId])).rows[0]?.answered ?? [];
  return all.filter((a) => a.sha === sha);
}

/**
 * #725: whether the item's last transition, `e`, ended a claim that took up a `headWait` no attempt got past, in SQL
 * over headWaits' `i`, `r` and `e`. The cell's first step at address is to read CI on that head, so an attempt it
 * stopped, or its death or a restart cut short, with no transcript and no tokens never ran its agent and was still in
 * the wait. A claim's base merge comes before that read, so its attempt doesn't count. A ci_pending transition records
 * its own wait. event.at and stage_run.started_at both come from the database's clock, so they compare.
 */
const endedInHeadWait = `(e.payload->>'from' = 'InProgress' and e.payload->>'event' <> 'ci_pending' and exists (
         select from (select at, payload from event where item_id = i.id and kind = 'transition' and payload->>'event' = 'claimed' order by at desc, id desc limit 1) cl
         where cl.payload->'headWait'->>'sha' is not null and not exists (
           select from stage_run s where s.run_id = r.id and s.started_at >= cl.at and s.stage_id <> 'merge'
             and (s.status <> 'stopped' or s.transcript_ref is not null or coalesce(s.tokens_in, 0) + coalesce(s.tokens_out, 0) > 0))))`;

/**
 * #725: every item waiting on CI on its PR's head before address, Queued or answered and neither held nor blocked, as
 * prWaits picks them (a held or blocked item isn't claimed, so its PR isn't read), or with `only`, that item alone.
 */
export async function headWaits(c: pg.Pool | pg.PoolClient, only?: string): Promise<HeadWait[]> {
  const rows = (await c.query<{ id: string; pr_number: number; repo_url: string; since: Date; sha: string | null; cap_minutes: string | null; cancelled_at: string | null; handed_back: boolean; answered: AnsweredCi[] | null }>(
    `select i.id, r.pr_number, repo.url as repo_url, coalesce(i.state = 'Queued' and (e.payload->>'reason' = $2 or ${endedInHeadWait}), false) as handed_back,
       case when i.state = 'Queued' and e.payload->>'event' = 'ci_pending' then coalesce((e.payload->>'since')::timestamptz, e.at)
            when i.state = 'Queued' then coalesce(e.at, r.started_at)
            else coalesce((select max(q.answered_at) from question q where q.item_id = i.id and q.answer is not null), e.at, r.started_at) end as since,
       case when i.state = 'Queued' and e.payload->>'event' = 'ci_pending' then e.payload->>'sha' end as sha,
       case when i.state = 'Queued' and e.payload->>'event' = 'ci_pending' then e.payload->>'capMinutes' end as cap_minutes,
       case when i.state = 'Queued' and e.payload->>'event' = 'ci_pending' then e.payload->>'cancelledAt' end as cancelled_at,
       ${answeredCiOf("i.id")} as answered
     from item i
     join lateral (select id, repo_id, pr_number, next_stage, started_at from run r where r.item_id = i.id and r.ended_at is null order by r.started_at desc limit 1) r on true
     left join lateral (select at, payload from event e where e.item_id = i.id and e.kind = 'transition' order by e.at desc, e.id desc limit 1) e on true
     join repo on repo.id = r.repo_id
     where (i.state = 'Queued' or ${ANSWERED}) and not i.held and cardinality(i.blocked_by) = 0
       and ($1::uuid is null or i.id = $1) and r.next_stage = 'address' and r.pr_number is not null`,
    [only ?? null, CONTEXT_FAILED],
  )).rows;
  return rows.map((r) => {
    const cap = r.cap_minutes === null ? NaN : Number(r.cap_minutes);
    return { itemId: r.id, repo: repoName(r.repo_url), prNumber: r.pr_number, since: r.since, ...(r.sha ? { sha: r.sha } : {}),
      ...(Number.isInteger(cap) && cap > 0 ? { capMs: cap * 60_000 } : {}),
      ...(r.cancelled_at !== null && !Number.isNaN(Date.parse(r.cancelled_at)) ? { cancelled: true as const } : {}), ...(r.handed_back ? { handedBack: true as const } : {}), ...(r.answered ? { answered: r.answered } : {}) };
  });
}

/**
 * #725: when the wait `w` began on `sha`, its PR's head now, as head_wait remembers it. The first head read for a wait
 * is taken as the one it was queued on, so its wait counts from `w.since`, unless the wait names another commit it
 * waited on (a `ci_pending` wait whose head has moved on), which began its wait `now`. A head other than the one last
 * read for the same wait began its wait `now`, when it was first seen, so a push while the item waits restarts the
 * repo's cap and the new head gets all of it. Every head read is recorded, finished or not. Two reads at once settle
 * on one row. A wait queued by a claim that ended still in it (`handedBack`) is the one before it going on: such a claim changes nothing
 * the item waits on, so a head it recorded keeps its start, and only a head that moved began its wait `now`.
 */
export function headSince(c: pg.Pool | pg.PoolClient, now: Date): HeadSince {
  return async (w, sha) => {
    const first = w.sha !== undefined && w.sha !== sha ? now : w.since;
    const r = await c.query<{ since: Date }>(
      `with up as (
         insert into head_wait (item_id, queued_at, sha, since) values ($1, $2, $3, $5)
         on conflict (item_id) do update set queued_at = excluded.queued_at, sha = excluded.sha,
           since = case when head_wait.sha <> excluded.sha then (case when head_wait.queued_at <> excluded.queued_at and not $6 then excluded.since else $4::timestamptz end)
                        when head_wait.queued_at <> excluded.queued_at and not $6 then excluded.since else head_wait.since end
         where head_wait.queued_at <> excluded.queued_at or head_wait.sha <> excluded.sha
         returning since)
       select since from up union all select since from head_wait where item_id = $1 and not exists (select 1 from up)`,
      [w.itemId, w.since, sha, now, first, w.handedBack === true],
    );
    return r.rows[0]?.since ?? first;
  };
}

/** #725: when the wait `w` began on its PR's head `sha`, from which the repo's cap counts. */
export type HeadSince = (w: HeadWait, sha: string) => Promise<Date>;

type HeadReader = Pick<RepoHost, "prState"> & Partial<Pick<RepoHost, "reportedChecksOnSha" | "requiredChecks" | "checksOnSha">>;

/** #725: something unfinished on a commit: a check run or check suite, a commit status, or a required check that hasn't reported. */
export type Unfinished = { name: string; kind: "run" | "status" | "missing" };

/**
 * #725: what is unfinished on `sha`: each check run queued or in progress, check suite still running and commit status
 * pending, then each of `required`, the checks the base's rules require, that hasn't reported as either. A commit on
 * which nothing has reported and nothing is required has none, so a repo with no CI never holds address. It is one read
 * of the names on the commit, never their logs, so holding an item costs the same each tick whether its checks failed
 * or not. A host that can't list them holds nothing. A read that fails rejects.
 */
export async function ciOnHead(host: Partial<Pick<RepoHost, "reportedChecksOnSha">>, repo: string, sha: string, required: string[]): Promise<Unfinished[]> {
  const reported = (await host.reportedChecksOnSha?.(repo, sha)) ?? [];
  const names = new Set(reported.map((x) => x.name));
  return [...reported.filter((x) => x.pending).map((x) => ({ name: x.name, kind: x.status ? "status" as const : "run" as const })), ...required.filter((n) => !names.has(n)).map((name) => ({ name, kind: "missing" as const }))];
}

/**
 * #725: `unfinished` on `sha` without what a person's answer to a pending-CI question about `sha` went past: each commit
 * status and each required check that hasn't reported, when the question named it. A check run still holds, since it
 * ends by itself or is cancelled, and so does anything no answered question named.
 */
const pastAnswer = (unfinished: Unfinished[], sha: string, answered: AnsweredCi[] = []) =>
  unfinished.filter((x) => x.kind === "run" || !answered.some((a) => a.sha === sha && pendingCiNames(a.body, x.name)));

/**
 * #725: the names of what holds `sha`, the head of PR `prNumber`, by heldOnHead's rule: what ciOnHead finds there, less
 * what `answered` went past, and less a required check that hasn't reported while the PR conflicts with its base. The
 * cell API answers a claim's head wait from this, so the cell and the scheduler read the head the same way, and the
 * pending-CI question names a required check that never reported. The PR is read only when such a check is missing.
 * Rules that can't be read require nothing, as in heldOnHead, so what has reported still decides, save a read GitHub's
 * rate limit refused, which rejects. With `needRules` any failed read of them rejects: the poller passes it, since it
 * would otherwise answer that CI passed while a required check the question named hasn't reported. Nothing is unfinished
 * either when only such checks are left and the commit's run was cancelled (cancelledShort).
 */
export async function unfinishedOnHead(host: Partial<HeadReader>, repo: string, sha: string, prNumber: number | null, answered: AnsweredCi[], needRules = false): Promise<string[]> {
  const required = needRules ? (await host.requiredChecks?.(repo, BASE)) ?? [] : await requiredChecks(host, repo);
  if (rateLimited(required)) throw required;
  const unfinished = pastAnswer(await ciOnHead(host, repo, sha, required), sha, answered);
  const conflicts = prNumber !== null && !!host.prState && unfinished.some((x) => x.kind === "missing")
    && (await host.prState(repo, prNumber, [])).mergeable === false;
  const left = unfinished.filter((x) => !conflicts || x.kind !== "missing");
  const cancelled = cancelledShort(left) && await readsCancelled(host, repo, sha);
  if (rateLimited(cancelled)) throw cancelled;
  return cancelled ? [] : left.map((x) => x.name);
}

/**
 * #725: whether all that is `unfinished` on a commit is required checks that haven't reported. If its run was cancelled
 * too, those can't report without a re-run, which reads as pending again, so there is nothing to wait for or ask about.
 */
const cancelledShort = (unfinished: Unfinished[]) => unfinished.length > 0 && unfinished.every((x) => x.kind === "missing");

/**
 * #725: the head waits CI on their PR's head holds, within the repo's cap in `caps` (PENDING_CI_CAP_MS for a repo it
 * lacks), and those past the cap with CI still unfinished, `overdue`, each with the head and when the wait on that head
 * began, as `since` tells (headSince in the scheduler; the wait's own `since` without it). An
 * overdue item is claimed, and its claim asks the owner about the pending CI. A wait's own `capMs` comes before the
 * repo's. A `ci_pending` wait is overdue on its own commit too, so its claim reads that commit by ciOnHead's rule and
 * a pending status or a required check that never reported is asked about, not passed over. Whichever way an item came
 * to wait and whichever head it waits on, when only required checks that haven't reported are left and CI there reads
 * cancelled, it is neither held nor overdue (cancelledShort). While CI on a `ci_pending` wait's own commit still reads
 * cancelled by a person, a wait that says so isn't either, whatever is left, since heldOnCi holds it for #1040's hour.
 * One cancelled after the stage ended its claim isn't overdue there, so its claim reads the cancelled run and asks
 * about that, though a pending status still holds it within the cap. Any other answer, as a re-run
 * between its jobs, goes by the rule above. Each repo's rules on BASE are read once, and
 * each PR and head once, all at once. While GitHub reports that the PR conflicts with its base, a required check that
 * hasn't reported neither holds nor is overdue: GitHub runs no pull_request workflow on such a PR, so the check can't
 * report until address merges the base and pushes. Nor does what a person's answer went past on that head (pastAnswer).
 * A head or CI that can't be read holds nothing, and the claim reads CI itself. Rules that can't be read require
 * nothing, so the check runs and statuses on the head still decide. A read of any of them GitHub's rate limit refused
 * holds the item as ciOn does (#826). `moved` names each `ci_pending` wait whose PR's head was read and is no longer the
 * commit it waited on, which that commit's CI no longer holds.
 */
export async function heldOnHead(waits: HeadWait[], host: HeadReader, now: Date, caps: Map<string, number>, since: HeadSince = async (w) => w.since):
  Promise<{ held: Set<string>; overdue: Map<string, { sha: string; since: Date }>; moved: Set<string> }> {
  const rules = new Map<string, Promise<string[] | RateLimited>>();
  const required = (repo: string) => {
    if (!rules.has(repo)) rules.set(repo, requiredChecks(host, repo));
    return rules.get(repo)!;
  };
  const reads = new Map<string, Promise<{ sha: string; unfinished: Unfinished[] | "limited" | null } | "limited" | null>>();
  const read = (w: HeadWait) => {
    const key = `${w.repo}#${w.prNumber}`;
    if (!reads.has(key)) {
      const failed = (e: unknown): "limited" | null => {
        // #826: GitHub's rate limit refused the read, so CI is taken as still running: the item is passed over, not claimed.
        if (rateLimited(e)) return "limited";
        console.error(`reading CI on the head of ${key} failed, so its address attempt isn't held back for it:`, e);
        return null;
      };
      reads.set(key, (async () => {
        const [{ headSha: sha, mergeable }, need] = await Promise.all([host.prState(w.repo, w.prNumber, []), required(w.repo)]);
        if (rateLimited(need)) return "limited" as const;
        return sha ? { sha, unfinished: await ciOnHead(host, w.repo, sha, mergeable === false ? [] : need).catch(failed) } : null;
      })().catch(failed));
    }
    return reads.get(key)!;
  };
  const moved = new Set<string>();
  const answers = await Promise.all(waits.map(async (w) => {
    const head = await read(w);
    if (head === "limited") return { w, head: "limited" as const };
    if (!head) return { w, head: null };
    const own = w.sha === head.sha;
    if (w.sha !== undefined && !own) moved.add(w.itemId);
    if (head.unfinished === "limited" || !head.unfinished) return { w, head: head.unfinished };
    // A head whose CI has finished is recorded too, so a commit pushed after it starts a wait of its own.
    const from = await since(w, head.sha).catch((e: unknown) => {
      console.error(`reading when item ${w.itemId} began waiting on ${head.sha} failed, so its wait counts from when it was queued:`, e);
      return w.since;
    });
    const left = pastAnswer(head.unfinished, head.sha, w.answered);
    if (!left.length) return { w, head: null };
    const late = now.getTime() - from.getTime() >= (w.capMs ?? caps.get(w.repo) ?? PENDING_CI_CAP_MS);
    if (cancelledShort(left) || (own && (w.cancelled || late))) {
      // A failed read leaves a wait whose transition says a person cancelled its run to heldOnCi alone.
      const cancelled = await readsCancelled(host, w.repo, head.sha, own && w.cancelled === true);
      if (cancelled !== false) return { w, head: rateLimited(cancelled) ? "limited" as const : null };
    }
    return { w, head: { sha: head.sha, since: from, late } };
  }));
  const held = new Set<string>();
  const overdue = new Map<string, { sha: string; since: Date }>();
  for (const { w, head } of answers) {
    if (!head) continue;
    if (head === "limited") held.add(w.itemId);
    else if (!head.late) held.add(w.itemId);
    else overdue.set(w.itemId, { sha: head.sha, since: head.since });
  }
  return { held, overdue, moved };
}

/**
 * #725: whether CI on `sha` reads cancelled. A read GitHub's rate limit refused answers its RateLimited, and one that
 * fails any other way answers `unread`.
 */
async function readsCancelled(host: Partial<Pick<RepoHost, "checksOnSha">>, repo: string, sha: string, unread = false): Promise<boolean | RateLimited> {
  if (!host.checksOnSha) return false;
  try {
    return await host.checksOnSha(repo, sha) === "cancelled";
  } catch (e) {
    if (rateLimited(e)) return e;
    console.error(`reading whether CI on ${sha} in ${repo} is cancelled failed, so it is taken as ${unread ? "still cancelled" : "not cancelled"}:`, e);
    return unread;
  }
}

/**
 * #725: for a claim of `itemId`, read while it is still Queued, the wait on its PR's head that has run past the repo's
 * cap with CI still unfinished, or null. The claim records it, and the cell API hands it to the cell as its ciWait, so
 * the cell asks the pending-CI question as a claim past its own stage's wait does (PBI 234).
 */
export async function overdueHeadWait(c: pg.PoolClient, host: HeadReader & ConfigReader, itemId: string, now: Date): Promise<{ sha: string; since: Date } | null> {
  const waits = await headWaits(c, itemId);
  if (waits.length === 0) return null;
  return (await heldOnHead(waits, host, now, await capsOf(waits.map((w) => w.repo), host), headSince(c, now))).overdue.get(itemId) ?? null;
}

/**
 * What CI on one commit says for the items waiting on it: still running, no checks yet, cancelled (#1040), failed with
 * every check finished (and the checks as read, for a wait on a re-run), passed, or neither (or unread). #759: "passed" and
 * failed are what the checks that reported say, before the required ones are looked for.
 */
type CiOnCommit = "running" | "none" | "cancelled" | "free" | "passed" | { failed: CiCheck[] };

/** #759: the hold acts only in the short gap before a required check reports, so the worker prints this once as it starts, as its live evidence. */
export const REQUIRED_CHECKS_LINE = `worker: an item waiting on CI is passed over until every check its repo requires on main has reported on its commit, for at most ${NONE_AFTER_MS / 60_000} minutes (#759)`;

/**
 * PBI 728: the items of `waits` that CI holds back. Every commit is read at once, once per repo and commit however many
 * items wait on it, so a slow host costs about one answer, not one per item. A read that fails frees only the items on
 * its commit. #759: a commit whose CI passed or failed while a required check is absent counts as having no checks
 * yet. That holds a wait only within NONE_AFTER_MS, so the required checks are read only for a commit with a wait that
 * young, and each repo's at most once.
 */
export async function heldOnCi(waits: CiWait[], repoHost: CiReader, now: Date): Promise<Set<string>> {
  const required = new Map<string, Promise<string[] | RateLimited>>();
  const requiredOf = (repo: string) => {
    if (!required.has(repo)) required.set(repo, requiredChecks(repoHost, repo));
    return required.get(repo)!;
  };
  const byCommit = new Map<string, CiWait[]>();
  for (const w of waits) {
    const key = `${w.repo}@${w.sha}`;
    byCommit.set(key, [...(byCommit.get(key) ?? []), w]);
  }
  const answers = await Promise.all([...byCommit.values()].map(async (ws) => ({ ws, ci: await ciOn(repoHost, ws[0]!.repo, ws[0]!.sha, ws.map((w) => w.itemId)) })));
  const young = (w: CiWait) => now.getTime() - w.since.getTime() < NONE_AFTER_MS;
  const judged = await Promise.all(answers.map(async (a) => {
    const ask = (a.ci === "passed" || typeof a.ci === "object") && a.ws.some(young);
    return { ...a, absent: ask && await requiredAbsent(repoHost, a.ws, await requiredOf(a.ws[0]!.repo)) };
  }));
  // #1040: then the branches of the items on a cancelled run within its hour, all at once too.
  const onCancelled = answers.flatMap(({ ws, ci }) => ci === "cancelled" ? ws.filter((w) => withinCancelledHour(w, now)) : []);
  const still = new Set((await Promise.all(onCancelled.map(async (w) => await branchStill(repoHost, w) ? [w.itemId] : []))).flat());
  const out = new Set<string>();
  for (const { ws, ci, absent } of judged) {
    for (const w of ws) {
      if (ci === "cancelled") {
        if (still.has(w.itemId)) out.add(w.itemId);
        continue;
      }
      // #1040: a wait on a run a person cancelled whose CI reads anything else, as a re-run, is held by the pending-CI
      // cap from `since`, as the cell reads it, not by the cancelled run's hour.
      if (w.cancelledAt && !withinPendingCap(w, now)) continue;
      if (ci === "running" || ((ci === "none" || absent) && young(w))) out.add(w.itemId);
      else if (typeof ci === "object" && w.rerunOld && rerunNotShown(w.rerunOld, ci.failed)) out.add(w.itemId);
    }
  }
  return out;
}

/**
 * #759: the checks `repo` requires on main before a merge, or none when the host can't tell them or the read fails. A
 * read GitHub's rate limit refused answers its RateLimited, so the caller holds the items (#826), heldOnCi only within NONE_AFTER_MS.
 */
async function requiredChecks(repoHost: Pick<CiReader, "requiredChecks">, repo: string): Promise<string[] | RateLimited> {
  if (!repoHost.requiredChecks) return [];
  try {
    return await repoHost.requiredChecks(repo, BASE);
  } catch (e) {
    if (rateLimited(e)) return e;
    console.error(`reading the checks ${repo} requires failed, so its items aren't held back for them:`, e);
    return [];
  }
}

/**
 * #1040: whether the run's branch still points at the commit a person cancelled CI on, so nothing newer was pushed. A
 * host that can't read the branch, or a read that fails, frees the item: its claim reads the branch itself.
 * `commitsAfter` is empty both when the commit is the branch's head and when it isn't on the branch at all, as after a
 * force-push, so `onBranch` tells the two apart: a commit the branch no longer holds frees the item, as the cell would
 * find its run superseded.
 */
async function branchStill(repoHost: CiReader, w: CiWait): Promise<boolean> {
  if (!repoHost.commitsAfter || !repoHost.onBranch || !w.branch) return false;
  try {
    const [after, on] = await Promise.all([repoHost.commitsAfter(w.repo, w.branch, w.sha), repoHost.onBranch(w.repo, w.branch, w.sha)]);
    return after.length === 0 && on;
  } catch (e) {
    if (rateLimited(e)) return true;
    console.error(`reading ${w.branch} after ${w.sha} for item ${w.itemId} failed, so it isn't held back on its cancelled run:`, e);
    return false;
  }
}

async function ciOn(repoHost: CiReader, repo: string, sha: string, items: string[]): Promise<CiOnCommit> {
  const who = `item${items.length > 1 ? "s" : ""} ${items.join(", ")}`;
  try {
    const status = await repoHost.checksOnSha(repo, sha);
    if (status === "pending") return "running";
    if (status === "none") return "none";
    if (status === "cancelled") return "cancelled";
    if (status !== "failure") return "passed";
  } catch (e) {
    // #826: GitHub's rate limit refused the read, so CI is taken as still running: the items are passed over, not claimed.
    if (rateLimited(e)) return "running";
    console.error(`reading CI on ${sha} for ${who} failed, so it isn't held back for it:`, e);
    return "free";
  }
  try {
    const checks = await repoHost.ciChecksOnSha(repo, sha);
    return checks?.some((x) => x.conclusion === "pending") ? "running" : checks ? { failed: checks } : "free";
  } catch (e) {
    if (rateLimited(e)) return "running";
    console.error(`reading the checks on ${sha} for ${who} failed, so it isn't held back for them:`, e);
    return "free";
  }
}

/**
 * #759: whether one of the repo's `required` checks hasn't reported yet on the commit `ws` wait on, as a check run or a
 * commit status. A read that fails finds none absent. #826: a read GitHub's rate limit refused, this one or the one of
 * `required`, can't tell that every check reported, so it counts as one absent.
 */
async function requiredAbsent(repoHost: CiReader, ws: CiWait[], required: string[] | RateLimited): Promise<boolean> {
  if (rateLimited(required)) return true;
  if (required.length === 0) return false;
  const { repo, sha } = ws[0]!;
  const who = `item${ws.length > 1 ? "s" : ""} ${ws.map((w) => w.itemId).join(", ")}`;
  try {
    const reported = repoHost.reportedChecksOnSha ? await repoHost.reportedChecksOnSha(repo, sha) : await repoHost.ciChecksOnSha(repo, sha) ?? [];
    const names = new Set(reported.map((c) => c.name));
    return required.some((r) => !names.has(r));
  } catch (e) {
    if (rateLimited(e)) return true;
    console.error(`reading the checks on ${sha} for ${who} failed, so it isn't held back for a required one:`, e);
    return false;
  }
}
