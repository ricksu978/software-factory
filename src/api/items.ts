// GET /v1/items/{id} (2026-11-07 design §05): Run detail as JSON, read from Postgres alone. The API holds no GitHub
// credentials, so the criteria and the locked files come from the snapshots the cell API stores with the run (§08).
// Since step 8b (PBI 279) it answers everything the SPA's Run detail shows, as web/src/api.ts's ItemData lays it out:
// the queries in src/api/reads.ts fill the override buttons, Start now, an ended Move, the claim key,
// a Split parent's children, a Failed item's re-check, the CI failure being fixed and the scenario verdicts. Since PBI
// 283 the snapshot holds the issue's body too, which Run detail shows as the Scope while the item waits for sign-off,
// and a locked file the snapshot lacks shows as missing at the scenarios sha, as today's page shows it. Since PBI 453 it
// answers the item's Retro and the PBIs it filed or commented on.
import type pg from "pg";
import { CONTEXT_FAILED } from "../core/hand-back.ts";
import { revivable } from "../control/decisions.ts";
import { retroView } from "../control/retro-filing.ts";
import { placeKey, placeName, ruleChangesHash, wordDiff } from "../gate/rule-changes.ts";
import {
  answerDecision, answered, criteriaWithScenarios, featureChangeDecision, fixingCi, itemStanding, itemTime, ruleChangesOf, verdicts,
} from "./reads.ts";
import { bodyDiff } from "../gate/propose.ts";
import { featureChangeRequest } from "../store/feature-change.ts";
import { issueRepos } from "../store/issues.ts";
import { readinessChecks } from "../store/readiness-checks.ts";
import { itemPolicies } from "../store/policy-results.ts";
import { proposedRewrites } from "../store/rewrites.ts";

type File = { path: string; sha: string; text: string };

/** What Run detail shows for a locked file the run's snapshot lacks at the scenarios sha. */
export const MISSING = "(missing at this commit)";

/**
 * PBI 395: the item's rule changes as Run detail shows them, or null when its last readiness check read none: each
 * rule's place, its key and name, and its Before and After as words, those that change marked. `hash` is what the
 * owner's approval sends back, so they approve only the changes they were shown.
 */
async function ruleChangesView(pool: pg.Pool, id: string, isOwner: boolean) {
  const r = await ruleChangesOf(pool, id, isOwner);
  if (!r) return null;
  return {
    ...r,
    hash: ruleChangesHash(r.changes),
    changes: r.changes.map((c) => ({
      ...c, key: placeKey(c.place), name: placeName(c.place),
      words: c.before !== null && c.after !== null ? wordDiff(c.before, c.after) : null,
    })),
  };
}

/**
 * The standing proposal's current body beside its proposed body, line by line, as the item page marks them, with the
 * proposal's id, which an acceptance names, and whether this caller may accept it.
 */
async function rewriteDiff(pool: pg.Pool, id: string, canAccept: boolean) {
  const p = (await proposedRewrites(pool, id)).at(-1);
  return p ? { id: p.id, canAccept, ...bodyDiff(p.current, p.body) } : null;
}

/**
 * #950: the message the item's cell handed back its claim with, after its request for its context failed on every
 * try, with when, or null. It shows while that hand-back is the item's last move, so until a cell claims it again.
 */
async function handedBack(pool: pg.Pool, id: string): Promise<{ message: string; at: Date } | null> {
  const e = (await pool.query<{ payload: { reason?: unknown; message?: unknown }; at: Date }>(
    "select payload, at from event where item_id = $1 and kind = 'transition' order by at desc, id desc limit 1", [id])).rows[0];
  return e?.payload.reason === CONTEXT_FAILED && typeof e.payload.message === "string" ? { message: e.payload.message, at: e.at } : null;
}

/**
 * The item's latest run, its stages, policy results, readiness checks, open question and time, or null for no item.
 * `viewer` says whether the caller is the owner, who approves rule changes, and a product owner, who decides on a
 * feature change request.
 */
export async function itemDetail(
  pool: pg.Pool, id: string, canOperate: boolean, now: Date, readBlob?: (path: string) => Promise<string | null>,
  viewer: { owner: boolean; productOwner: boolean; acceptsRewrites?: boolean } = { owner: false, productOwner: false },
  repoHost?: Parameters<typeof itemStanding>[5],
) {
  const item = (await pool.query("select id, external_id, title, state, held from item where id = $1", [id])).rows[0];
  if (!item) return null;
  const run = (await pool.query(
    `select id, run_number, sop_version, config_sha, scenarios_sha, features_lock_sha, risk_tier, tier_reasons, next_stage, locked_files,
       acceptance_criteria, issue_body, pr_number, pr_url, started_at, ended_at, ended_at is null as open
     from run where item_id = $1 order by run_number desc, started_at desc limit 1`, [id],
  )).rows[0] ?? null;
  const stages = run ? (await pool.query(
    `select stage_id, attempt, status, model, effort, tokens_in, tokens_out, started_at, ended_at, cost_usd, message, restates, ci_failure, transcript_ref, report_ref
     from stage_run where run_id = $1 order by started_at`, [run.id],
  )).rows : [];
  const files = run ? (await pool.query<File>("select path, sha, text from run_file where run_id = $1 order by path", [run.id])).rows : [];
  const policies = await itemPolicies(pool, id);
  // A question shows only where a decision can still apply: an item still waiting, or one that timed out waiting.
  const open = (await pool.query("select kind, body, asked_at from question where item_id = $1 and answer is null and closed_at is null order by asked_at desc limit 1", [id])).rows[0] ?? null;
  const waiting = item.state === "SignOff" || item.state === "NeedsInput" || (item.state === "Abandoned" && (await revivable(pool, id)));
  const question = waiting ? open : null;
  // While the sign-off form shows, the owner gets the criteria and the files at the scenarios sha, as today's page.
  const signing: string | null = (item.state === "SignOff" || question?.kind === "sign_off") && run?.scenarios_sha ? run.scenarios_sha : null;
  const at = (sha: string | null) => (sha ? files.filter((f) => f.sha === sha).map(({ path, text }) => ({ path, text })) : []);
  // A locked file the stored snapshot lacks says so under its path. A run with no snapshot shows no file.
  const stored = at(signing);
  const pending = signing && run.acceptance_criteria
    ? [...new Set<string>([...stored.map((f) => f.path), ...(run.locked_files ?? [])])].sort()
      .map((path) => stored.find((f) => f.path === path) ?? { path, text: MISSING })
    : stored;
  return {
    item: { ...item, repo: (await issueRepos(pool, [id])).get(id) ?? null },
    run, stages, files, policies, question,
    readiness: await readinessChecks(pool, id),
    durations: await itemTime(pool, id, item.state, now),
    canOperate,
    criteria: signing && run?.acceptance_criteria ? criteriaWithScenarios(run.acceptance_criteria, pending) : null,
    scope: signing && run.issue_body?.trim() ? run.issue_body : null,
    pending,
    features: at(run?.features_lock_sha ?? null),
    verdicts: await verdicts({ readBlob }, item.external_id, stages),
    // The API serves every stored transcript at /v1/blobs/{ref}, so each one is a link.
    linkBlobs: true,
    fixingCi: fixingCi(item.state, run, stages),
    handedBack: await handedBack(pool, id),
    answered: await answered(pool, id, item.state),
    decision: await answerDecision(pool, id, item.state),
    // PBI 366: the request the item waits on in FeatureChangeRequest, or null.
    featureChange: await featureChangeRequest(pool, id),
    // PBI 395: the rule changes the last readiness check read, and the owner's approval of them.
    ruleChanges: await ruleChangesView(pool, id, viewer.owner),
    // PBI 365: only a product owner decides on a feature change request, and the latest decision on one shows after.
    canDecideFeatureChange: viewer.productOwner,
    featureChangeDecision: await featureChangeDecision(pool, id),
    // PBI 439: the rewrite proposed for a NotReady item's body, the current body beside it, each word that changes
    // marked, or null. Only the owner accepts it, and only where the API can edit the issue.
    rewrite: item.state === "NotReady" ? await rewriteDiff(pool, id, viewer.owner && !!viewer.acceptsRewrites) : null,
    // PBI 453: the item's Retro, pending until it has run, with the PBI each improvement was filed as or commented on.
    retro: await retroView(pool, id),
    ...(await itemStanding(pool, id, item.state, canOperate, now, repoHost)),
  };
}
