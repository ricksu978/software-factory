// The poller (plan Task 8): one pass over a backlog source and the PRs of the items it holds.
import type { RateLimitScope } from "../adapters/github/rate-limit.ts";
import { createHash } from "node:crypto";
import type pg from "pg";
import type { FlakyTracker } from "../control/flaky-filing.ts";
import { judgedFields, loginKey, type BacklogAdapter, type ChangeCause, type CloseReason, type FactoryItem, type RepoHost } from "../adapters/types.ts";
import { mergeCheckName, parseRepoConfig } from "../config/repo-config.ts";
import { githubFailed } from "../adapters/github/errors.ts";
import { minutes, SLOW_POLL_MS, watch, watched, type Slow, type Watch } from "../control/slow-work.ts";
import type { Clock } from "../clock.ts";
import { basePassedAnswer, CI_BACK_TO_GREEN, NO_REVIEW_TEXT, offBoardQuestion, olderCiFailedQuestion, pendingCiAnswer, pendingCiShaOf } from "../core/questions.ts";
import type { ItemEvent, ItemState } from "../core/states.ts";
import { readinessLogic } from "../agent/run.ts";
import { gate, type GateContext } from "../gate/readiness.ts";
import { filedAsIs } from "../scheduler/main-break.ts";
import { itemTextHash, splitUnanswered, type SplitDeps } from "../gate/split.ts";
import { splitDoneComment, splitDoneKey, type DoneChild } from "../gate/split-done.ts";
import { parentFinal } from "../core/final-stage.ts";
import { closedChildren, filedChildren, keepSplit, keepSplitChildren, keptSplit, keptSplits, splitChildren } from "../store/splits.ts";
import { filedFromMarkers, type ChildIssue, type SplitBoard } from "../gate/file-split.ts";
import { loadPolicy, PolicyError, readinessSha, type DefaultPolicies, type Policy, type PolicyName, type ReadinessLogic } from "../policy/policy.ts";
import { askAgain, heldAgain, moveOffBoard, recordMiss } from "../store/board-misses.ts";
import { withTx } from "../store/db.ts";
import { appendEvent } from "../store/events.ts";
import { answeredOnHead, rerunNotShown, unfinishedOnHead, type AnsweredCi } from "../store/ci-wait.ts";
import type { CarriedRerun } from "../core/ci-wait.ts";
import { failedDodAtHead, logAttemptedMerge, mergeBlocker, mergedNote, type MergeWithheld } from "./merge.ts";
import { fixesStandingBreak, headCiFailure, rerunLedger, sendBackForCi, type HeadCiFailure } from "./ci-head.ts";
import { retryFailedFilings, tryFileWorkerReruns } from "./flaky-reruns.ts";
import { dropMergeCheckBranch, MERGE_BASE, mergeCheck, sendBackForMergeCheck } from "./merge-check.ts";
import { IllegalTransition, keepMovesInPlace, transitionItem, upsertItem, withdrawnBeforeQueue } from "../store/items.ts";
import { recordReadinessCheck } from "../store/readiness-checks.ts";
import { isRulesFile, parseRuleChanges, ruleChangesHash, RULES_REF } from "../gate/rule-changes.ts";
import { approvedRulesHash, ruleChangesChecked } from "../store/rule-changes.ts";
import { acceptanceUnfinished, keepRewrite, rewriteAsked, withdrawRewrites } from "../store/rewrites.ts";
import { squashMessage } from "../core/skip-ci.ts";

export const POLL_INTERVAL_MS = 300_000;

export type PollDeps = {
  pool: pg.Pool;
  adapter: BacklogAdapter;
  repoHost: RepoHost;
  /** Reports what each call spent, so the gate records it as a readiness check (PBI 132). */
  judge: GateContext["judge"];
  sourceId: string;
  /** How the gate asks for a split of an oversized item (PBI 143). Without it, no split is asked for. */
  split?: SplitDeps;
  /** Where a poll that runs long warns, and the clock that times it (PBI 134). */
  slow?: Slow;
  /**
   * The factory's own readiness logic: the judge's prompt and the readiness version (PBI 149), and the split prompt
   * (PBI 159). The fingerprint covers it, so a restart with new logic re-checks every NotReady item. Unset, the
   * poller uses the code's own, readinessLogic().
   */
  logic?: ReadinessLogic;
  /**
   * Where the default policies come from, for a repo without its own (PBI 261): the worker reads them from the commit
   * of `main` it last fetched, for both the fingerprint and the gate's criteria. Unset, they come from the policy
   * directory beside the code.
   */
  defaults?: DefaultPolicies;
  /**
   * The factory's own repo, where its spec and policy files live (PBI 395). The readiness check reads each rule an item
   * says it changes from `main` here, to hold its quoted Before to the rule's text word for word.
   */
  factoryRepo?: FactoryRepo;
  /**
   * The clock the poll reads its time on, such as when a re-run of a head's failed checks was asked for and whether
   * its deadline has passed (PBI 394). Unset, it's the real clock.
   */
  clock?: Clock;
  /**
   * #826: the rate-limit tracker and the installation this board's GitHub calls go to. While the tracker holds the
   * installation's background reads back, the poll sends GitHub nothing and changes no item. Unset, nothing holds it.
   */
  rateLimits?: RateLimitScope;
  /**
   * #1137: the issue host a CI re-run the worker asked for, on the head of an InReview item's PR or on a merge check,
   * files the test its first run failed through, as a flaky-test issue in the item's repo (src/control/flaky-filing.ts).
   * Unset, nothing is filed.
   */
  flakyTracker?: FlakyTracker;
};

/** Reads a file of the factory's own repo at `ref`, or null when the file isn't there (PBI 395). */
export type FactoryRepo = { readFile(ref: string, path: string): Promise<string | null> };

type Row = {
  id: string; external_id: string; state: ItemState; held: boolean; criteria_hash: string | null;
  readiness_policy_sha: string | null; readiness_item_hash: string | null;
  run_id: string | null; branch: string | null; pr_number: number | null; reviews_seen_at: Date | null; run_repo_url: string | null;
  /** The issue's repo as the item stores it, `owner/name`. */
  repo: string | null;
  /** PBI 583: whether a board miss is recorded for the item, or it waits off the board. */
  missed: boolean;
};

type Readiness = {
  sha: string; head: string; dor: Policy | null; policyErrors: string[]; dodExists: boolean; configValid: boolean; configError?: string; repoKnown: boolean;
  /** Each permission the App lacks on the repo (PBI 264). */
  missingPermissions: string[];
};

const system = { actor: "system", actorId: "poller" } as const;
const ACTIVE: ItemState[] = ["Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "FeatureChangeRequest"];
/** States an item waits in before the readiness gate passes it. It holds no run, so leaving the backlog only withdraws it. */
const GATING: ItemState[] = ["Eligible", "NotReady"];
const POLICIES: PolicyName[] = ["dor", "scenarios", "pr-review", "risk", "dod"];
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * PBI 985: a merge held for a failed Definition of Done line is a rare event, so the worker prints this line as it
 * starts, for the live evidence check. It isn't printed as this module loads: a test or tool that imports the poller
 * and reads its own stdout, such as cucumber's JSON dry run, would read it too.
 */
export const DOD_MERGE_HOLD_LINE = "poller: merges no PR while a Definition of Done line fails at its head";

/** SHA-256 of an item's acceptance criteria. A change since the run started sends the item back through Specify. */
export function criteriaHash(criteria: string[]): string {
  return sha256(criteria);
}

/**
 * SHA-256 of what the readiness check judges about the item itself. A NotReady item is re-gated when a person edits
 * it. Its open dependencies aren't judged (PBI 237): the scheduler skips a Queued item whose `blocked_by` isn't empty.
 */
export function readinessItemHash(fi: FactoryItem): string {
  // A field that only orders the claims, such as Priority when the repo doesn't judge it (PBI 320), doesn't re-gate.
  return sha256({ title: fi.title, body: fi.body, criteria: fi.acceptanceCriteria, fields: judgedFields(fi), repo: fi.repo });
}

/** The board field an item's priority is read from (PBI 320). */
export const PRIORITY_FIELD = "Priority";

/**
 * An item's own priority from its board fields (PBI 320): the Priority field's value when it's a whole number from 1
 * to 5, where 1 is the highest, and 3 when it's missing or anything else.
 */
export function boardPriority(fields: Record<string, string>): number {
  const raw = String(fields[PRIORITY_FIELD] ?? "").trim();
  return /^[1-5]$/.test(raw) ? Number(raw) : 3;
}

/** The board label that marks an item a bug (PBI 378). */
export const BUG_LABEL = "bug";

/**
 * Whether an item carries the board's "bug" label (PBI 378), read on every poll beside its priority. GitHub matches
 * label names without regard to case, so this does too.
 */
export function carriesBug(labels: string[]): boolean {
  return labels.some((l) => l.toLowerCase() === BUG_LABEL);
}

const repoFromUrl = (url: string | null) => (url ? url.replace(/^https:\/\/github\.com\//, "") : null);

async function move(pool: pg.Pool, itemId: string, event: ItemEvent, also?: (c: pg.PoolClient) => Promise<unknown>, detail?: Record<string, unknown>): Promise<void> {
  await withTx(pool, async (c) => {
    await transitionItem(c, itemId, event, system, detail);
    await also?.(c);
  });
}

/**
 * Closes a Split parent whose filed children have all closed, at the final stage they give it (PBI 451): comments with
 * each child, closes it on the board unless it is Not Done, and moves it on, each step safe to repeat on a later poll.
 */
export async function closeSplitParent(pool: pg.Pool, adapter: BacklogAdapter, parent: { id: string; external_id: string }, closed: DoneChild[]): Promise<void> {
  const final = parentFinal(closed.map((ch) => ch.final ?? "Done"));
  await adapter.comment(parent.external_id, splitDoneComment(closed), splitDoneKey(parent.external_id));
  if (final !== "Not Done") await adapter.close(parent.external_id);
  if (final === "Not Done") await move(pool, parent.id, "children_not_done");
  else await move(pool, parent.id, "children_done", undefined, final === "Done" ? undefined : { final });
}

/**
 * How a Split parent's child's issue was closed, read from the issue in the repo its URL names, or else the parent's
 * (PBI 426). Null when it's open, when the backlog can't say, or when the issue was deleted, which readIssue answers as
 * closed with no reason (PBI 579), or GitHub answers 404 or 410 Gone: the child then counts as the factory holds it, so
 * an issue GitHub no longer shows doesn't hold back a parent whose children the factory closed.
 * Any other failed read throws, so the parent stays Split and the next poll reads again, rather than one 502 closing it
 * for good as though a child finished by hand were Not Done. Without readIssue, nothing is read.
 */
function childClosedAs(adapter: BacklogAdapter, parentRepo: string | null): ((child: ChildIssue) => Promise<CloseReason | null>) | undefined {
  if (!adapter.readIssue) return undefined;
  return async (child) => {
    const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(child.url)?.[1] ?? parentRepo;
    try {
      const issue = await adapter.readIssue!(child.externalId, repo);
      return issue.closed ? issue.closedAs ?? null : null;
    } catch (e) {
      if (![404, 410].includes((e as { status?: number })?.status ?? 0)) throw e;
      console.error(`poller: split child ${child.externalId}'s issue isn't found, counting it as the factory holds it:`, e);
      return null;
    }
  };
}

async function items(pool: pg.Pool, sourceId: string, states: ItemState[]): Promise<Row[]> {
  const r = await pool.query<Row>(
    `select i.id, i.external_id, i.state, i.held, i.criteria_hash, i.readiness_policy_sha, i.readiness_item_hash, i.repo,
            (i.board_missed_at is not null or i.off_board_from is not null) as missed,
            r.id as run_id, r.branch, r.pr_number, r.reviews_seen_at, rp.url as run_repo_url
     from item i
     left join lateral (select * from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     left join repo rp on rp.id = r.repo_id
     where i.source_id = $1 and i.state = any($2)`,
    [sourceId, states],
  );
  return r.rows;
}

/**
 * Runs `fn` for each entry, so one item's failure never stops the rest of the poll. An IllegalTransition means
 * another poll or a webhook moved the item first, which counts as done. Returns how many entries failed.
 */
async function each<T>(list: T[], what: (t: T) => string, fn: (t: T) => Promise<void>): Promise<number> {
  let failed = 0;
  for (const t of list) {
    try {
      await fn(t);
    } catch (e) {
      if (e instanceof IllegalTransition) continue;
      failed++;
      console.error(`poller: ${what(t)} failed, retrying next poll:`, e);
    }
  }
  return failed;
}

/** Closes a run's PR if it's still open, with a comment that names the branch the factory keeps. */
async function closeOpenPr(host: RepoHost, repo: string | null, row: Row, why: string): Promise<void> {
  if (!repo || !row.pr_number) return;
  if (!(await host.prState(repo, row.pr_number, [])).open) return;
  await host.closePr(repo, row.pr_number, `${why} The factory closed this PR and keeps the branch \`${row.branch}\`.`);
  await dropMergeCheckBranch(host, repo, row.pr_number, "closed");
}

/** Reads every readiness input for one repo at its default branch head, once per poll. */
async function readiness(
  pool: pg.Pool, host: RepoHost, repo: string | null, logic: ReadinessLogic, defaults?: DefaultPolicies,
): Promise<Readiness> {
  const known = repo !== null && (await pool.query("select 1 from repo where url = $1", [`https://github.com/${repo}`])).rowCount === 1;
  if (!repo || !known) {
    // The logic still counts, so a change to it re-checks these items too (PBI 149).
    const none = { dor: null, scenarios: null, "pr-review": null, risk: null, dod: null, config: null };
    return { sha: `unknown repo:${readinessSha(none, logic)}`, head: "", dor: null, policyErrors: [], dodExists: false, configValid: false, repoKnown: false, missingPermissions: [] };
  }
  const head = await host.defaultBranchSha(repo);
  const raw = new Map<string, string | null>();
  for (const path of [...POLICIES.map((n) => `.factory/${n}.md`), ".factory/config.yml"]) raw.set(path, await host.readFile(repo, head, path));
  const read = async (path: string) => raw.get(path) ?? null;

  // The hash covers each raw text, the default's text for an absent policy, and "absent" for a missing dod.md or config.
  const texts = { config: raw.get(".factory/config.yml") ?? null } as Parameters<typeof readinessSha>[0];
  for (const name of POLICIES) {
    const text = raw.get(`.factory/${name}.md`) ?? null;
    texts[name] = text ?? (name === "dod" ? null : (await loadPolicy(async () => null, name, defaults))!.text);
  }

  const policyErrors: string[] = [];
  const loaded = new Map<PolicyName, Policy | null>();
  for (const name of POLICIES) {
    try {
      loaded.set(name, await loadPolicy(read, name, defaults));
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      policyErrors.push(e.message);
      loaded.set(name, null);
    }
  }
  let configValid = true;
  let configError: string | undefined;
  try {
    parseRepoConfig(texts.config);
  } catch (e) {
    configValid = false;
    configError = (e as Error).message;
  }
  // A permission the owner grants later changes the sha, so a NotReady item it failed is gated again (PBI 264). A
  // repo missing none keeps the sha over its files and the logic alone.
  const missingPermissions = [...((await host.missingPermissions?.(repo)) ?? [])].sort();
  const sha = readinessSha(texts, logic);
  return {
    sha: missingPermissions.length > 0 ? `${sha}:missing:${missingPermissions.join(",")}` : sha, head, dor: loaded.get("dor") ?? null, policyErrors,
    dodExists: (loaded.get("dod") ?? null) !== null, configValid, configError, repoKnown: true, missingPermissions,
  };
}

/**
 * Reads each default once per poll, so every repo in the poll sees the same text for it. A source that can be pinned
 * is pinned to one commit before the first read, so all the defaults in one poll come from that commit, even if a
 * fetch moves `main` mid-poll. Nothing is read, and nothing pinned, in a poll that needs no default.
 */
function oncePerPoll(defaults: DefaultPolicies): DefaultPolicies {
  let source: Promise<(name: Parameters<DefaultPolicies>[0]) => Promise<string>> | undefined;
  const read = new Map<string, Promise<string>>();
  return (name) => {
    source ??= defaults.pin ? defaults.pin() : Promise.resolve(defaults);
    if (!read.has(name)) read.set(name, source.then((r) => r(name)));
    return read.get(name)!;
  };
}

/**
 * The readiness fingerprint the poller takes for `repo` (PBI 261): the sha a NotReady item's stored one is compared
 * with. Given `defaults`, the defaults come from it, as the worker's come from `main`'s fetched commit.
 */
export async function readinessFingerprint(d: {
  pool: pg.Pool; repoHost: RepoHost; repo: string; logic?: ReadinessLogic; defaults?: DefaultPolicies;
}): Promise<string> {
  return (await readiness(d.pool, d.repoHost, d.repo, d.logic ?? readinessLogic(), d.defaults && oncePerPoll(d.defaults))).sha;
}

/**
 * One pass over a backlog source. In order: new and edited items; the PRs of InReview, InProgress and NeedsInput items;
 * withdrawals, criteria changes and dependencies of the other items the factory holds; re-gates after a readiness
 * input changed; the gate on every Eligible item; and Split parents whose children are all Done. Each item's failure is its own, so a judge on a usage limit or
 * one unreachable PR never stops merge or withdrawal detection for the rest, and the cursor is always saved.
 */
export async function pollOnce(deps: PollDeps): Promise<{ seen: number; cursor: string }> {
  // A poll that runs for 5 minutes warns, and again every 5 minutes, naming its board and its step (PBI 134). The
  // board is its source's id until the source's row is read, and its URL after.
  const board = { name: deps.sourceId };
  const say = (ms: number, step: string) => `slow: the poll of board ${board.name} has run for ${minutes(ms)}, in step "${step}"`;
  const w = watch(SLOW_POLL_MS, SLOW_POLL_MS, say, deps.slow);
  return watched(w, () => pollSteps(deps, w, board));
}

async function pollSteps(deps: PollDeps, w: Watch, board: { name: string }): Promise<{ seen: number; cursor: string }> {
  const { pool, adapter, repoHost, judge, sourceId, split } = deps;
  w.step("reading the board");
  const src = (await pool.query<{ url: string; cursor: string | null; paused: boolean; label: string | null; board_count: number | null; full_count: number | null; short_cursor: string | null }>(
    "select url, cursor, paused, field_map->>'optInLabel' as label, board_count, full_count, short_cursor from backlog_source where id = $1", [sourceId],
  )).rows[0];
  if (!src) throw new Error(`no backlog source ${sourceId}`);
  board.name = src.url;
  if (src.paused) return { seen: 0, cursor: src.cursor ?? "" };
  // #826: an installation near or at its rate limit gets nothing from this poll until the tracker lets it go, and no
  // item changes meanwhile. The tracker logs the hold once.
  // The owner's board token, when the board's reads go on it, is held back by its own budget as well.
  if (deps.rateLimits) {
    const { limits, installation, board: token } = deps.rateLimits;
    await limits.refresh();
    if (limits.backgroundHold(installation) || (token && limits.backgroundHold(token))) return { seen: 0, cursor: src.cursor ?? "" };
  }
  // The same field Task 7's adapter lists by, so the two can't disagree about which items are in.
  const label = src.label ?? "factory";
  const eligible = (fi: FactoryItem | null): boolean => fi !== null && !fi.closed && fi.labels.includes(label);
  // The board is read once, before any step, and every step looks its items up in that read (PBI 470). A change made
  // on the board while the poll runs is newer than the cursor this read saves, so the next poll lists it.
  w.step("listing new and changed items");
  const listed = await adapter.listEligible(src.cursor);
  // An issue number on the board twice, from two repos, resolves to its first copy, as the adapter's writes do.
  let onBoard: Map<string, FactoryItem> | undefined;
  // The opted-in items changed since the cursor saved before short reads began, once the board reads in full again.
  let missed: FactoryItem[] = [];
  // The count of a read in full after short ones, saved with the cursor once this poll has listed what they missed.
  let caughtUp: number | undefined;
  // The count of a read that grew by more than 10% but stays short of the full count, saved with the cursor.
  let grewTo: number | undefined;
  if (listed.board) {
    // A read holding fewer than 90% of the items the last one held is short, a page GitHub never served for example,
    // so the poll ends here, before anything is withdrawn or closed, and the next poll reads the board again (PBI 520).
    // Its count is kept all the same, so a board that really shrank is read in full by that next poll and held to it.
    const held = listed.board.length;
    const last = src.board_count;
    const full = src.full_count ?? last;
    const short = last !== null && held * 10 < last * 9;
    // A read short of the last full one, whether short of the last read or not, may have missed a page, and the poll
    // after it moves the cursor past that page's changes. So the cursor before the first such read is kept, with the
    // full read's count, and a read that holds 90% or more of that count again also lists what changed since that
    // cursor (PBI 578). A board that really shrank stays under 90% of that count, so a read that holds more than 110%
    // of the last read's count also lists what changed since that cursor, while keeping it, since the board may not
    // have climbed back in full yet. A board that shrank and holds its new size lists from each poll's cursor.
    const grew = last !== null && held * 10 > last * 11;
    const below = src.short_cursor !== null && full !== null && held * 10 < full * 9;
    if (short || (below && !grew)) {
      await pool.query(
        "update backlog_source set board_count = $2, full_count = coalesce(full_count, $3), short_cursor = coalesce(short_cursor, $4) where id = $1",
        [sourceId, held, full, src.cursor],
      );
    } else if (src.short_cursor !== null) {
      missed = listed.since?.(src.short_cursor) ?? [];
      // A read that grew but stays under 90% of the full count keeps the old count until the poll saves its cursor, so
      // a poll that fails to list a missed item leaves the next read growing again, and that read lists it again.
      if (below) grewTo = held;
      else {
        await pool.query("update backlog_source set board_count = $2 where id = $1", [sourceId, held]);
        caughtUp = held;
      }
    } else {
      await pool.query("update backlog_source set board_count = $2, full_count = $2 where id = $1", [sourceId, held]);
    }
    if (short) {
      throw new Error(`${board.name}: the board read held ${held} items where the last read held ${last}, under 90% of them, so the poll withdrew and closed nothing and the next poll reads the board again`);
    }
    onBoard = new Map();
    for (const fi of listed.board) if (!onBoard.has(fi.externalId)) onBoard.set(fi.externalId, fi);
  }
  const fetched = new Map<string, FactoryItem | null>();
  // Each item read back stores its issue's repo, so an item held from before repos were stored gets one (PBI 137).
  // A backlog that handed back its board answers from it, where an item missing from it is no longer on the board.
  const itemOf = async (ext: string) => {
    if (!fetched.has(ext)) {
      const fi = onBoard ? (onBoard.get(ext) ?? null) : await adapter.getItem(ext);
      fetched.set(ext, fi);
      if (fi) {
        await pool.query(
          `update item set repo = $3, board_priority = $4, bug_label = $5 where source_id = $1 and external_id = $2
             and (repo is distinct from $3 or board_priority is distinct from $4 or bug_label is distinct from $5)`,
          [sourceId, ext, fi.repo, boardPriority(fi.fields), carriesBug(fi.labels)],
        );
      }
    }
    return fetched.get(ext)!;
  };

  // An item the factory holds that the board read left out may only be missing from that read, so its own issue is read
  // to tell whether it's withdrawn: closed, or without the opt-in label, the two grounds spec §5 names (PBI 520). A
  // deleted issue reads as closed (PBI 579). A failed read throws, so the item stays put and the next poll looks again.
  const leftOut = (ext: string): boolean => onBoard !== undefined && !onBoard.has(ext);
  const withdrawnIssue = async (row: Row): Promise<boolean> => {
    const repo = row.repo ?? repoFromUrl(row.run_repo_url);
    try {
      const issue = adapter.readIssue ? await adapter.readIssue(row.external_id, repo) : await adapter.getItem(row.external_id);
      // No answer is no ground to withdraw: GitHub says 404 for an issue the App can't see as well as a missing one.
      if (!issue) throw new Error("the issue wasn't found");
      return issue.closed || !issue.labels.includes(label);
    } catch (e) {
      throw new Error(`reading issue ${row.external_id}${repo ? ` in ${repo}` : ""} directly failed: ${(e as Error)?.message ?? e}`, { cause: e });
    }
  };

  // PBI 583: the board read left the item out while its issue is open and labelled. The first such poll records a miss;
  // the next moves the item to NeedsInput, asking the owner on the issue and on Floor whether to withdraw it. The
  // comment goes first and is keyed on the miss, so a move that then fails asks no second question on the next poll.
  // An item that waits off the board with its question answered, and no open one, is asked again, keyed on the answer.
  const offBoardMiss = async (row: Row): Promise<void> => {
    const miss = await recordMiss(pool, row.id, deps.clock?.now() ?? new Date());
    if (miss.kind !== "again" && miss.kind !== "reask") return;
    const question = offBoardQuestion(label);
    const key = miss.kind === "again" ? `off-board:${miss.at.getTime()}` : `off-board-again:${miss.answered}`;
    await adapter.comment(row.external_id, question, key, row.repo ?? repoFromUrl(row.run_repo_url));
    if (miss.kind === "again") await moveOffBoard(pool, row.id, question, system);
    else await askAgain(pool, row.id, question);
  };

  w.step("moving split parents out of Abandoned");
  // 0. A parent split before PBI 225 lost its label once its split was filed, and a poll withdrew it from NotReady to
  //    Abandoned. One whose kept split's children are all among its sub-issues, found by their split markers, moves to
  //    Split, recording them, so step 5 closes it once they're Done (PBI 228). It goes first, so step 1 never returns
  //    it to the gate when its label is back. One this step couldn't read stays put in step 1 too.
  const unread = new Set<string>();
  await each(await items(pool, sourceId, ["Abandoned"]), (row) => `moving split parent ${row.external_id}`, async (row) => {
    try {
      const children = await abandonedSplitChildren(pool, row, split?.file?.board);
      if (children) await moveToSplit(pool, row.id, children);
    } catch (e) {
      unread.add(row.id);
      throw e;
    }
  });

  w.step("listing new and changed items");
  // 1. New and changed items, as the board read above listed them. If any of them fails to go in, the cursor stays put
  //    so the next poll lists it again.
  //    An item withdrawn before it was Queued that's listed again, its label back, returns to Eligible (PBI 168).
  //    An issue number listed twice, from two repos, goes in as its first copy, as the board map above keeps it.
  //    A read in full after short ones lists the changes they missed too, older than the cursor though they are (PBI 578).
  const firsts = new Map<string, FactoryItem>();
  for (const fi of [...listed.items, ...missed]) if (!firsts.has(fi.externalId)) firsts.set(fi.externalId, onBoard?.get(fi.externalId) ?? fi);
  const unlisted = await each([...firsts.values()], (fi) => `listing item ${fi.externalId}`, async (fi) => {
    fetched.set(fi.externalId, fi);
    const id = await upsertItem(pool, { sourceId, externalId: fi.externalId, title: fi.title, rank: fi.rank, repo: fi.repo, issueCreatedAt: fi.createdAt });
    await pool.query(
      "update item set board_priority = $2, bug_label = $3 where id = $1 and (board_priority is distinct from $2 or bug_label is distinct from $3)",
      [id, boardPriority(fi.fields), carriesBug(fi.labels)],
    );
    if (!unread.has(id)) await returnWithdrawn(pool, id);
  });

  w.step("reading the PRs of items in review");
  // #1137: a flaky-test filing GitHub failed on an earlier poll goes first, since its item may have merged or gone back.
  await retryFailedFilings(pool, repoHost, deps.flakyTracker, sourceId, deps.clock);
  // 2. PRs of InReview items, and of InProgress and NeedsInput items whose run has opened one, before withdrawal, so a
  //    merge just before the item closes still counts as a merge. A merge or a close while the item is InProgress,
  //    during address for example, is the fallback for a webhook that never came (PBI 142). So is one while the item
  //    waits in NeedsInput on a question asked after its PR opened (PBI 194). Only an InReview item goes back to
  //    address on a review, a conflict or CI failing on its PR's head (PBI 235), and only reviews by allowlisted users
  //    count (Run contract 10). A NeedsInput item that waits on "no trusted review text to address" goes back too, once
  //    the factory answers it (PBI 305). An item waiting in FeatureChangeRequest has its PR's merge or close noticed too
  //    (PBI 364), and so has a Queued item whose run has a PR, one the scheduler passes over at address or pr-review
  //    since its PR merged or closed (#596). Nothing else about a Queued item's PR moves it.
  const trusted = (await pool.query<{ github_login: string }>(`select github_login from "user" where github_login is not null`)).rows.map((u) => u.github_login);
  await each(await items(pool, sourceId, ["InReview", "InProgress", "NeedsInput", "FeatureChangeRequest", "Queued"]), (row) => `reading the PR of item ${row.external_id}`, async (row) => {
    const fi = await itemOf(row.external_id);
    const repo = fi?.repo ?? repoFromUrl(row.run_repo_url);
    if (!repo || !row.pr_number) return;
    // The factory's own review threads never send the item to address, whoever replies inside them (PBI 130).
    const bot = (await pool.query<{ trusted_bot: string | null }>("select trusted_bot from repo where lower(url) = lower($1)", [`https://github.com/${repo}`])).rows[0]?.trusted_bot ?? null;
    const pr = await repoHost.prState(repo, row.pr_number, trusted, bot);
    let failed: HeadCiFailure | null = null;
    // The CI failure on the PR's head, if any (PBI 235). Then each re-run the worker asked for there that has finished
    // files the tests its passing checks' first runs failed as flaky, whether or not the item goes back (#1137). A filing
    // that fails is only logged, so the item still moves.
    const inReviewCi = async (head: string | null | undefined) => {
      const f = await headCiFailure(
        repoHost, repo, row.pr_number!, { head, fixesBreak: await fixesStandingBreak(pool, row.id) }, row.run_id ? rerunLedger(pool, row.run_id) : undefined, deps.clock,
      );
      if (head) await tryFileWorkerReruns(pool, repoHost, deps.flakyTracker, repo, head, deps.clock);
      return f;
    };
    if (pr.merged) {
      // A merge the factory asked for whose answer it never got is still logged as the factory's (PBI 181).
      await move(pool, row.id, row.state === "Queued" ? "merged_while_queued" : "merged", async (c) => {
        await c.query("update run set merge_sha = $2 where id = $1", [row.run_id, pr.mergeSha]);
        await logAttemptedMerge(c, row.id, row.pr_number!, pr.mergeSha, system);
      });
      await dropMergeCheckBranch(repoHost, repo, row.pr_number, "merged");
    } else if (!pr.open) {
      await move(pool, row.id, "withdrawn");
      await dropMergeCheckBranch(repoHost, repo, row.pr_number, "closed");
    } else if (row.state === "NeedsInput" && !row.held && ((await requeueForAddress(pool, row, pr)) || (await requeueForGreen(pool, row)))) {
      // The factory answered the item's "no trusted review text to address" question, and the scheduler claims it
      // again at address (PBI 305). Or it answered an older "Address failed" question naming only CI failures, and the
      // scheduler claims it again at green (PBI 317).
    } else if (pr.mergeable === false || newer(pr.lastChangesRequestedAt, row.reviews_seen_at)) {
      // A trusted review asking for changes, a comment in a still-open thread, or a conflict sends an InReview item
      // back to address. A NeedsInput item stays put on its question, and its PR isn't merged over the request (PBI 262),
      // unless the question is the one PBI 305 answers above. The move names its cause: the newest trusted review or
      // comment in a thread unresolved as it was read, or else GitHub reporting the PR not mergeable (PBI 258).
      if (row.state === "InReview") {
        const cause: ChangeCause | null = newer(pr.lastChangesRequestedAt, row.reviews_seen_at) ? pr.lastChangesRequested ?? null : { kind: "not_mergeable" };
        await move(pool, row.id, "changes_requested", (c) => c.query("update run set next_stage = 'address' where id = $1", [row.run_id]), cause ? { cause } : undefined);
      }
    } else if (row.state === "InReview" && (failed = await inReviewCi(pr.headSha))) {
      // CI failed on the PR's head, so the item goes back to address with the failure detail as its findings (PBI 235).
      // A failure on an older commit of the PR never counts, so a person's push that CI hasn't judged yet waits.
      // The failed checks are re-run once first, and only a check still red after its re-run sends the item back (PBI 233).
      // A re-run GitHub never showed by the deadline sends it back too, and the log names the checks (PBI 394).
      // A standing break's bug item goes back even for tests main's head fails too, since its PR is meant to fix them
      // (PBI 618). Any other item stays In review on such a failure, and the failing check holds the merge.
      await sendBackForCi(pool, { itemId: row.id, runId: row.run_id!, externalId: row.external_id }, failed, system);
    } else if ((row.state === "InReview" || row.state === "NeedsInput") && !row.held && eligible(fi) && (row.criteria_hash === null || row.criteria_hash === criteriaHash(fi!.acceptanceCriteria))
      && !(await rulesEdited(pool, row.id, fi!))) {
      // An item withdrawn from the board, or whose criteria or rules section changed, is left for step 3 to close its
      // PR (PBI 181, PBI 395). A
      // NeedsInput item's PR merges under the same rules as an InReview one's (PBI 262).
      await mergeIfReady(pool, repoHost, repo, row.pr_number, row, trusted, deps.clock, deps.flakyTracker);
      return;
    }
    // Any other way, the poller didn't weigh the PR for a merge, so it isn't passing it over for a failed Definition of
    // Done line, and a record of that from an earlier poll goes (PBI 985).
    if (row.run_id) await clearMergeWithheld(pool, row.run_id);
  });

  w.step("checking the items the factory holds");
  // 3. Items the factory holds. listEligible can't see one that lost its label or closed, so each is read back.
  //    A PR closes before its item moves, so a failed close is retried by the next poll. An Eligible or NotReady item
  //    is only withdrawn, before step 4 can gate it (PBI 168).
  //    One the board read left out is withdrawn only if its own issue says so, and otherwise waits for a read that holds
  //    it (PBI 520).
  await each(await items(pool, sourceId, [...GATING, ...ACTIVE]), (row) => `checking item ${row.external_id}`, async (row) => {
    const fi = await itemOf(row.external_id);
    if (leftOut(row.external_id)) {
      if (!(await withdrawnIssue(row))) {
        await offBoardMiss(row);
        return;
      }
      await closeOpenPr(repoHost, row.repo ?? repoFromUrl(row.run_repo_url), row, "This PR's item was withdrawn from the backlog.");
      await move(pool, row.id, "withdrawn");
      return;
    }
    if (!eligible(fi)) {
      await closeOpenPr(repoHost, fi?.repo ?? repoFromUrl(row.run_repo_url), row, "This PR's item was withdrawn from the backlog.");
      await move(pool, row.id, "withdrawn");
      return;
    }
    // PBI 583: a read that holds the item clears its recorded miss, and sends one waiting off the board back to work.
    if (row.missed) await heldAgain(pool, row.id, system);
    if (!fi || GATING.includes(row.state)) return;
    const hash = criteriaHash(fi.acceptanceCriteria);
    if (row.criteria_hash !== null && row.criteria_hash !== hash) {
      // The comment and the close are idempotent and go before the move, so the next poll retries a failed one. The
      // comment goes first because step 2 withdraws an InReview item whose PR closed while the item stayed put.
      await adapter.comment(fi.externalId, "This item's acceptance criteria changed, so its scenarios need a new sign-off.", `criteria:${hash}`);
      await closeOpenPr(repoHost, fi.repo, row, "This item's acceptance criteria changed, so the factory starts a new run.");
      await restart(pool, row, fi, hash);
      return;
    }
    // PBI 395: an item Queued or later whose "Changes the factory's rules" section no longer reads as the owner
    // approved it, or that gained one since it was gated, meets the readiness check again in step 4, which leaves it
    // waiting for the owner's approval. Its PR is closed and its run ended, so nothing built from the edit ships.
    // Deleting an approved section is an edit to it too, so the judge checks the item again. An edit anywhere else in
    // the item doesn't move it.
    if (await rulesEdited(pool, row.id, fi)) {
      await closeOpenPr(repoHost, fi.repo, row, "This item's \"Changes the factory's rules\" section changed since the owner approved it, so it waits for a new approval.");
      await regateRules(pool, row);
      return;
    }
    // Every active item's dependencies are read, an InReview or InProgress one's included, since a final-stage item
    // lends its group and priority to the items it depends on (PBI 320).
    await pool.query("update item set blocked_by = $2 where id = $1", [row.id, await adapter.openDependencies(fi.externalId, fi.repo)]);
  });

  w.step("reading the issues of Failed items");
  // 3a. Whether each Failed item's issue is closed, as completed or as not planned alike, so Floor leaves it out of
  //     "Failed" and "Waiting on you", and puts it back once the issue is reopened (PBI 474). The item stays Failed.
  //     One the board read left out has its own issue read; one whose issue can't be read keeps what was last read.
  await each(await items(pool, sourceId, ["Failed"]), (row) => `reading the issue of Failed item ${row.external_id}`, async (row) => {
    const repo = row.repo ?? repoFromUrl(row.run_repo_url);
    const fi = await itemOf(row.external_id);
    const issue = leftOut(row.external_id) && adapter.readIssue ? await adapter.readIssue(row.external_id, repo) : fi;
    if (!issue) return;
    await pool.query("update item set issue_closed = $2 where id = $1 and issue_closed is distinct from $2", [row.id, issue.closed]);
  });
  // An item that left Failed drops what was read, so it can't hide the item should it fail again before a poll reads it.
  await pool.query("update item set issue_closed = false where source_id = $1 and state <> 'Failed' and issue_closed", [sourceId]);

  w.step("re-queuing items stopped by a red base");
  // 3b. Items stopped by a red base (PBI 260). Once CI passes on a newer commit of the base branch, the factory answers
  //     the question itself and the scheduler claims the item again at its stage, merging the base as every claim does.
  await requeueAfterBasePassed(pool, repoHost, sourceId);

  w.step("answering pending-CI questions whose CI finished");
  // 3b'. Items waiting on the pending-CI question of #234 (#964). Once CI on the commit it names has passed or failed,
  //     the factory answers the question itself and the item goes back to Queued at the stage that asked.
  await answerPendingCi(pool, repoHost, sourceId);

  w.step("keeping queue moves in place");
  // 3c. With the board's new order read, every Move up and Move down is held on its side of the item it passed, or
  //     ended where the board itself now puts the two the other way round (PBI 311).
  await withTx(pool, (c) => keepMovesInPlace(c));

  w.step("checking readiness");
  // 4. Readiness. A NotReady item is re-gated when the item itself changed, or when a readiness input changed. The factory's own board writes change neither. Then every Eligible item is gated.
  //    An item that left the backlog is skipped: step 3 withdrew it, or failed to read it and retries next poll.
  const logic = deps.logic ?? readinessLogic();
  const defaults = deps.defaults && oncePerPoll(deps.defaults);
  const byRepo = new Map<string, Promise<Readiness>>();
  const readinessOf = (fi: FactoryItem) => {
    const key = fi.repo ?? "";
    if (!byRepo.has(key)) byRepo.set(key, readiness(pool, repoHost, fi.repo, logic, defaults));
    return byRepo.get(key)!;
  };
  // The factory's own spec and policy files on main, each read once per poll, that an item's rule changes are held to (PBI 395).
  const factoryFiles = new Map<string, Promise<string | null>>();
  // Only the spec and policy files are ever read: an item names the path, so nothing else of the repo is reachable.
  const factoryRules = deps.factoryRepo && ((path: string) => {
    if (!isRulesFile(path)) return Promise.resolve(null);
    if (!factoryFiles.has(path)) factoryFiles.set(path, deps.factoryRepo!.readFile(RULES_REF, path));
    return factoryFiles.get(path)!;
  });
  // An item in an unknown repo fails the gate on that alone, and its host may have no dependencies to read.
  const depsOf = async (fi: FactoryItem) => ((await readinessOf(fi)).repoKnown ? adapter.openDependencies(fi.externalId, fi.repo) : []);
  await each(await items(pool, sourceId, ["NotReady"]), (row) => `re-gating item ${row.external_id}`, async (row) => {
    const fi = await itemOf(row.external_id);
    if (!fi || !eligible(fi)) return;
    // An issue that reads a standing proposal's body holds the factory's own edit for an acceptance that didn't
    // commit. The item stays NotReady, so the owner's retry completes the acceptance (PBI 439).
    if (await acceptanceUnfinished(pool, row.id, fi.body)) return;
    // A person's edit withdraws any rewrite proposed for the text before it (PBI 439).
    if (readinessItemHash(fi) !== row.readiness_item_hash) await move(pool, row.id, "item_edited", (c) => withdrawRewrites(c, row.id, itemTextHash(fi), undefined, fi.body));
    else if ((await readinessOf(fi)).sha !== row.readiness_policy_sha) await move(pool, row.id, "policy_changed");
  });
  // Most often a failure here is the judge, or the coding model asked for a split, on a usage limit. The item stays
  // Eligible and the next poll tries again.
  await each(await items(pool, sourceId, ["Eligible"]), (row) => `the readiness check for item ${row.external_id}`, async (row) => {
    const fi = await itemOf(row.external_id);
    if (!fi || !eligible(fi)) return;
    const r = await readinessOf(fi);
    const out = await gate(fi, {
      readinessSha: r.sha, dor: r.dor, dodExists: r.dodExists, configValid: r.configValid, configError: r.configError, repoKnown: r.repoKnown, judge, adapter, policyErrors: r.policyErrors, split,
      missingPermissions: r.missingPermissions, filedForRedMain: await filedForRedMain(pool, sourceId, fi),
      ...(factoryRules ? { factoryRules } : {}), ruleApproval: await approvedRulesHash(pool, row.id),
      // Every judge call's spend, a failed one's included, so the items the gate turns away count too (PBI 132).
      recordCheck: (_fi, check) => recordReadinessCheck(pool, row.id, check),
      // The split being filed, kept in the database so a restart finishes the filing it started (PBI 144).
      splits: { get: (i) => keptSplit(pool, row.id, itemTextHash(i)), keep: (i, children) => keepSplit(pool, row.id, itemTextHash(i), children) },
      // The rewrite proposed for the item's text, one per version of it, asked for when the check first judges it (PBI 439).
      rewrites: {
        fresh: readinessItemHash(fi) !== row.readiness_item_hash,
        asked: (i) => rewriteAsked(pool, row.id, itemTextHash(i), i.body),
        keep: (i, body) => keepRewrite(pool, { itemId: row.id, textHash: itemTextHash(i), body, current: i.body }),
      },
    });
    // An oversized item whose split the coding model didn't answer (a usage limit, a timeout) still owes a proposal.
    // It stays Eligible, like a failed judge run, so the next poll gates it and asks again.
    if (splitUnanswered(out.split)) throw new Error("the coding model gave no answer for the item's split proposal");
    // A queued item goes in blocked by its open dependencies, so no claim takes it before step 3 reads them next poll.
    const blockedBy = out.ready ? await depsOf(fi) : [];
    await move(pool, row.id, out.ready ? "ready" : "readiness_failed", async (c) => {
      await c.query("update item set readiness_policy_sha = $2, readiness_item_hash = $3, blocked_by = $4, rule_changes = $5 where id = $1",
        [row.id, r.sha, readinessItemHash(out.item ?? fi), blockedBy, JSON.stringify(out.ruleChanges ?? [])]);
      for (const v of out.results) {
        await c.query(
          `insert into policy_result (item_id, run_id, file, source, checked_sha, criterion_index, criterion, status, reason)
           values ($1, null, 'dor', $2, $3, $4, $5, $6, $7)`,
          [row.id, r.dor?.source ?? "repo", r.head || null, v.index, v.criterion, v.status, v.reason],
        );
      }
      // A parent whose split the gate just filed, its last child filed and its label off, goes on from NotReady to
      // Split in the same commit, so no later poll finds it NotReady without its label and withdraws it (PBI 225).
      // The move keeps the children filed, so step 5 knows which of the parent's sub-issues are the split's (PBI 226),
      // and they're kept in that commit too, for its "Split into" on Floor and Run detail (PBI 227).
      if (out.filed) {
        await keepSplitChildren(c, row.id, out.children ?? []);
        await transitionItem(c, row.id, "split_filed", system, { children: out.children ?? [] });
      }
    });
  });

  // A parent whose move to Split recorded no children, as one split before PBI 226 did, has them found again by the
  // split markers they carry among its sub-issues, for a split kept for it. Without a board to look on, it stays Split.
  const recoveredChildren = async (row: Row): Promise<ChildIssue[] | null> => {
    const board = split?.file?.board;
    if (!board) return null;
    const kept = await keptSplits(pool, row.id);
    if (kept.length === 0) return null;
    return filedFromMarkers(row.external_id, kept.map((k) => ({ textHash: k.textHash, count: k.children.length })), board);
  };

  w.step("closing split parents");
  // 5. A Split parent whose filed children have all closed closes too (PBI 226, PBI 451): to Done through children_done
  //    as Done when every child is Done, or as Partially Done when some are Not Done, and to Abandoned through
  //    children_not_done when every child is Not Done. It gets no Retro of its own. A sub-issue added by hand isn't one
  //    of them. The comment, keyed on the parent, and the close as completed both go before the move, so the next poll
  //    retries a failed one, and the move is last, so a closed parent is never read again. A parent that closes as Not
  //    Done is left open on the board for the Product Owner, who closed its children, to close.
  //    A Split parent with no "Split into" kept, one split before PBI 227 or moved to Split without filing, gets the
  //    children found here kept for it, so Floor and Run detail show it too (PBI 227). Once kept, they're read first.
//    A child whose issue a person closed as completed counts as Done, closed by hand, whatever state the factory holds
//    it in (PBI 426): each child not Done in the factory has its issue read, in its own repo, until one is still open.
  await each(await items(pool, sourceId, ["Split"]), (row) => `closing split parent ${row.external_id}`, async (row) => {
    const kept = (await splitChildren(pool, [row.id])).get(row.id)?.map(({ externalId, title, url }) => ({ externalId, title, url }));
    const filed = kept ?? (await filedChildren(pool, row.id)) ?? (await recoveredChildren(row));
    if (filed && !kept) await keepSplitChildren(pool, row.id, filed);
    const closed = filed && (await closedChildren(pool, sourceId, filed, childClosedAs(adapter, row.repo)));
    if (!closed) return;
    await closeSplitParent(pool, adapter, row, closed);
  });

  w.step("saving the cursor");
  if (unlisted > 0) return { seen: listed.items.length, cursor: src.cursor ?? "" };
  if (grewTo !== undefined) await pool.query("update backlog_source set board_count = $2 where id = $1", [sourceId, grewTo]);
  await pool.query("update backlog_source set cursor = $2 where id = $1", [sourceId, listed.cursor]);
  // What short reads missed is listed, so the next poll lists from its cursor alone again.
  if (caughtUp !== undefined) await pool.query("update backlog_source set short_cursor = null, full_count = $2 where id = $1", [sourceId, caughtUp]);
  return { seen: listed.items.length, cursor: listed.cursor };
}

/**
 * #1185: whether the factory filed `fi` as the bug item of a break on main, on this board, and its body is still the one
 * it filed. An issue a person filed with the same body isn't a break's bug item, so it never holds.
 */
async function filedForRedMain(pool: pg.Pool, sourceId: string, fi: FactoryItem): Promise<boolean> {
  const r = await pool.query<{ bug_body: string }>(
    `select b.bug_body from main_break b join item charged on charged.id = b.item_id
     where b.bug_external_id = $1 and charged.source_id = $2 and b.bug_body is not null`,
    [fi.externalId, sourceId],
  );
  return r.rows.some((row) => filedAsIs(row.bug_body, fi.body));
}

/** The kind of the event that logs a re-queue after CI passed on the base (PBI 260). */
export const REQUEUED_AFTER_BASE_PASSED = "requeued_after_base_passed";
/**
 * The kind of the event that logs a re-queue for address of an item that waited on "no trusted review text to
 * address", once its PR conflicts with its base or a newer trusted review asks for changes (PBI 305). Its payload holds
 * `questionId`, `prNumber`, `reason` ("conflict" or "review"), `base` for a conflict and `at`, the review's time, for a
 * review.
 */
export const REQUEUED_FOR_ADDRESS = "requeued_for_address";
/**
 * The kind of the event that logs a re-queue for Green of an item that waited on an older "Address failed" question
 * naming only CI failures, asked before #292 sent a CI failure back to Green (PBI 317). Its payload holds `questionId`
 * and `prNumber`.
 */
export const REQUEUED_FOR_GREEN = "requeued_for_green";
/** How many of a base branch's newest commits the poller reads CI on, newest first, to find the newest one with a verdict. */
const BASE_COMMITS_READ = 20;
/** The base a base failure names, or the cell API's own base for a question asked before cells named theirs. */
const DEFAULT_BASE = "main";

/**
 * PBI 260: answers each open question that blames a red base, on an item that isn't held, once CI has passed on a
 * commit of that base after the one the cell failed on and no newer commit's CI has failed. The answer names that commit and leaves `answered_by` null,
 * since no person gave it, and the re-queue is a system event. The item stays in NeedsInput at its stage, where the
 * scheduler claims an answered item. A held item is skipped, so the first poll after its release answers it. The
 * answer re-reads the item and question under a lock, so a person's answer, a Hold or a second poll that came first
 * wins and nothing is logged twice.
 */
async function requeueAfterBasePassed(pool: pg.Pool, host: RepoHost, sourceId: string): Promise<void> {
  const waiting = (await pool.query<{ id: string; external_id: string; question_id: string; repo: string | null; sha: string; base: string | null }>(
    `select i.id, i.external_id, q.id as question_id, coalesce(i.repo, replace(rp.url, 'https://github.com/', '')) as repo,
            q.base_failure->>'sha' as sha, q.base_failure->>'base' as base
     from item i
     join question q on q.item_id = i.id and q.kind = 'needs_input' and q.answer is null and q.closed_at is null and q.base_failure is not null
     left join lateral (select repo_id from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     left join repo rp on rp.id = r.repo_id
     where i.source_id = $1 and i.state = 'NeedsInput' and not i.held`,
    [sourceId],
  )).rows;
  // One read of CI per commit per poll, however many items wait on the same base.
  const ci = new Map<string, Promise<string>>();
  const passed = (repo: string, sha: string) => {
    const key = `${repo}@${sha}`;
    if (!ci.has(key)) ci.set(key, host.checksOnSha(repo, sha));
    return ci.get(key)!;
  };
  await each(waiting, (w) => `re-queuing item ${w.external_id} after its base passed`, async (w) => {
    if (!w.repo || !w.sha) return;
    const base = w.base ?? DEFAULT_BASE;
    const after = (await host.commitsAfter(w.repo, base, w.sha)).slice(-BASE_COMMITS_READ).reverse();
    let green: string | null = null;
    // The newest commit with a verdict decides: a failure there means the base is red again, so the question stays open.
    for (const sha of after) {
      const status = await passed(w.repo, sha);
      if (status === "failure") break;
      if (status === "success") {
        green = sha;
        break;
      }
    }
    if (!green) return;
    await withTx(pool, async (c) => {
      const cur = await c.query(
        `select 1 from item i join question q on q.item_id = i.id
         where i.id = $1 and q.id = $2 and i.state = 'NeedsInput' and not i.held and q.answer is null and q.closed_at is null
         for update of i, q`,
        [w.id, w.question_id],
      );
      if (cur.rowCount === 0) return;
      const answer = basePassedAnswer(green, base, w.sha);
      await c.query("update question set answer = $2, decision = 'answer', answered_at = now() where id = $1", [w.question_id, answer]);
      await appendEvent(c, { ...system, itemId: w.id, kind: REQUEUED_AFTER_BASE_PASSED, payload: { sha: green, base, failedSha: w.sha, questionId: w.question_id } });
    });
  });
}

/**
 * #964: the poller answering a pending-CI question is a rare event, so the worker prints this line as it starts, for
 * the live evidence check.
 */
export const PENDING_CI_ANSWER_LINE = "poller: answers a pending-CI question itself once CI on its commit passes or fails";

/** #725: the PR whose head a pending-CI question's wait was on, and what a person already answered about that head. */
type OnHead = { prNumber: number | null; answered: AnsweredCi[] };

/**
 * How CI on a pending-CI question's commit ended, as far as the factory answers it (#964): passed when every check
 * passed, failed when a check failed and none still runs, and null otherwise, so the question stays open. A commit
 * whose CI still runs, whose only unpassed checks were cancelled, or whose CI can't be read gets null. Cancelled CI
 * waits for a re-run or a person, as the cell's own wait does (PBI 423). A question about a re-run of failed checks,
 * whose `pending_ci` holds `rerun`, also gets null while that re-run hasn't finished (#974, #1053).
 * #725: a question from a wait on a PR's head (`head`), whose `pending_ci` says `unread` or names the head its claim was
 * dispatched past its wait on, also gets null while anything on the
 * commit is unfinished by the scheduler's rule (unfinishedOnHead): a pending commit status, or a check the base's rules
 * require that hasn't reported while the PR merges cleanly, unless a person's earlier answer about this commit went past
 * it. The cell asked about those, so the owner answers it, or they finish. Rules that can't be read reject, so the
 * question waits for the next poll.
 */
export async function pendingCiOutcome(host: RepoHost, repo: string, sha: string, rerun?: CarriedRerun, head?: OnHead): Promise<"passed" | "failed" | null> {
  const status = await host.checksOnSha(repo, sha);
  if (status !== "success" && status !== "failure") return null;
  if (head && (await unfinishedOnHead(host, repo, sha, head.prNumber, head.answered, true)).length) return null;
  if (rerun && await rerunUnfinished(host, repo, sha, rerun)) return null;
  if (status === "success") return "passed";
  return (await host.pendingChecksOnSha(repo, sha)).length === 0 ? "failed" : null;
}

/**
 * #964: whether a re-run the stage waited on hasn't finished, as the cell's rerunRunning tells: the checks can't be
 * listed, a re-run check is missing from the list or pending, or one still shows its old run (#974, #1053). The cell
 * takes each of these as CI still running, so the question stays open and the scheduler and poller agree.
 */
async function rerunUnfinished(host: RepoHost, repo: string, sha: string, rerun: CarriedRerun): Promise<boolean> {
  const now = await host.ciChecksOnSha(repo, sha);
  if (!now) return true;
  if (rerun.checks.some((name) => !now.some((c) => c.name === name && c.conclusion !== "pending"))) return true;
  return !!rerun.old?.length && rerunNotShown(rerun.old, now);
}

/**
 * #964: answers the pending-CI question of #234 that a NeedsInput item which isn't held waits on, once CI on the commit
 * it names has passed or failed. The question is the item's newest open one, and it names the commit in `pending_ci`
 * (#941) or, asked before that, in its body alone, under whatever cap it was asked. The answer names the commit and how
 * CI ended, leaves `answered_by` null, as PBI 260's does, and the item moves to Queued through `ci_finished`, a system
 * event, at the stage that asked. A question that only named its commit in its body gets `pending_ci` from the run's
 * next stage, so the claim after it reads CI on that commit through #941's wait as it does for a newer question: it goes
 * on as after a pass, or back to Green with the commit's failed checks. A read of CI that fails leaves the question for
 * the next poll. The item and question are re-read under a lock, so a person's answer, a Hold or another poll that came
 * first wins and nothing is logged twice.
 */
async function answerPendingCi(pool: pg.Pool, host: RepoHost, sourceId: string): Promise<void> {
  const waiting = (await pool.query<{ id: string; external_id: string; question_id: string; body: string; pending_ci: { stageId: string; sha: string; unread?: true; rerun?: CarriedRerun } | null; head_sha: string | null; pr_number: number | null; repo: string | null }>(
    `select i.id, i.external_id, q.id as question_id, q.body, q.pending_ci,
            (select e.payload->'headWait'->>'sha' from event e where e.item_id = i.id and e.kind = 'transition'
               and e.payload->>'event' = 'claimed' order by e.at desc, e.id desc limit 1) as head_sha, r.pr_number,
            coalesce(i.repo, replace(rp.url, 'https://github.com/', '')) as repo
     from item i
     join lateral (select id, body, pending_ci from question where item_id = i.id and answer is null and closed_at is null
                   order by asked_at desc limit 1) q on true
     left join lateral (select repo_id, pr_number from run where item_id = i.id and ended_at is null order by started_at desc limit 1) r on true
     left join repo rp on rp.id = r.repo_id
     where i.source_id = $1 and i.state = 'NeedsInput' and not i.held`,
    [sourceId],
  )).rows;
  await each(waiting, (w) => `answering the pending-CI question of item ${w.external_id}`, async (w) => {
    const sha = w.pending_ci?.sha ?? pendingCiShaOf(w.body);
    if (!sha || !w.repo) return;
    const rerun = w.pending_ci?.rerun && Array.isArray(w.pending_ci.rerun.checks) ? w.pending_ci.rerun : undefined;
    const head = w.pending_ci?.unread === true || w.head_sha === sha
      ? { prNumber: w.pr_number, answered: await answeredOnHead(pool, w.id, sha) } : undefined;
    const outcome = await pendingCiOutcome(host, w.repo, sha, rerun, head);
    if (!outcome) return;
    const answered = await withTx(pool, async (c) => {
      const cur = (await c.query<{ next_stage: string | null }>(
        `select (select next_stage from run where item_id = i.id and ended_at is null order by started_at desc limit 1) as next_stage
         from item i join question q on q.item_id = i.id
         where i.id = $1 and q.id = $2 and i.state = 'NeedsInput' and not i.held and q.answer is null and q.closed_at is null
         for update of i, q`,
        [w.id, w.question_id],
      )).rows[0];
      if (!cur) return false;
      const pendingCi = w.pending_ci ?? (cur.next_stage ? { stageId: cur.next_stage, sha } : null);
      const answer = pendingCiAnswer(sha, outcome);
      await c.query("update question set answer = $2, decision = 'answer', answered_at = now(), pending_ci = coalesce(pending_ci, $3) where id = $1",
        [w.question_id, answer, pendingCi ? JSON.stringify(pendingCi) : null]);
      await transitionItem(c, w.id, "ci_finished", system, { questionId: w.question_id, sha, outcome, ...(pendingCi ? { pendingCi: { stageId: pendingCi.stageId, sha } } : {}) });
      return true;
    });
    if (answered) console.log(`poller: answered item ${w.external_id}'s pending-CI question: CI ${outcome} on ${sha}`);
  });
}

/**
 * PBI 305: answers the question "no trusted review text to address" that a NeedsInput item which isn't held waits on,
 * once its PR conflicts with its base or a trusted review or open-thread comment newer than the question asks for
 * changes. A PR whose mergeability GitHub hasn't worked out yet doesn't count as conflicting. The answer names what
 * changed and leaves `answered_by` null, as PBI 260's does, and the re-queue is a system event. The run's next stage
 * is address, where the scheduler claims the answered item. The item and question are re-read under a lock after the
 * PR was read, so a person's answer, a Hold or another poll that came first wins and nothing is logged twice. Returns
 * whether it answered.
 */
async function requeueForAddress(
  pool: pg.Pool, row: Row, pr: { mergeable: boolean | null; lastChangesRequestedAt: string | null },
): Promise<boolean> {
  const conflict = pr.mergeable === false;
  if (!conflict && !pr.lastChangesRequestedAt) return false;
  return withTx(pool, async (c) => {
    const q = (await c.query<{ id: string; asked_at: Date }>(
      `select q.id, q.asked_at from item i join question q on q.item_id = i.id
       where i.id = $1 and i.state = 'NeedsInput' and not i.held
         and q.kind = 'needs_input' and q.body = $2 and q.answer is null and q.closed_at is null
       order by q.asked_at desc limit 1
       for update of i, q`,
      [row.id, NO_REVIEW_TEXT],
    )).rows[0];
    if (!q) return false;
    const review = newer(pr.lastChangesRequestedAt, q.asked_at) ? new Date(pr.lastChangesRequestedAt!).toISOString() : null;
    if (!conflict && !review) return false;
    const prNumber = row.pr_number!;
    const base = DEFAULT_BASE;
    const what = [
      ...(conflict ? [`PR #${prNumber} conflicts with its base ${base}.`] : []),
      ...(review ? [`A trusted review asked for changes on PR #${prNumber} at ${review}, after this question.`] : []),
    ];
    const answer = `${what.join(" ")} The factory picks the item up again at address.`;
    await c.query("update question set answer = $2, decision = 'answer', answered_at = now() where id = $1", [q.id, answer]);
    await c.query("update run set next_stage = 'address' where id = $1", [row.run_id]);
    const payload = conflict ? { questionId: q.id, prNumber, reason: "conflict", base, ...(review ? { at: review } : {}) } : { questionId: q.id, prNumber, reason: "review", at: review };
    await appendEvent(c, { ...system, itemId: row.id, kind: REQUEUED_FOR_ADDRESS, payload });
    return true;
  });
}

/**
 * PBI 317: answers the older "Address failed" question that a NeedsInput item which isn't held waits on, asked before
 * #292 sent a CI failure back to Green (CI_TO_GREEN_SINCE), when every finding it names is a CI failure. The same
 * question asked since then is address giving up on fixes CI failed on, and waits for a person, whose answer reruns
 * address so its thread replies go out. The answer is CI_BACK_TO_GREEN and
 * leaves `answered_by` null, as PBI 260's and 305's do, and the re-queue is a system event. The run's next stage is
 * green, where the scheduler claims the answered item, and the cell reads the failed checks of the PR's head as Green's
 * findings. The item and question are re-read under a lock after the PR was read, so a person's answer, a Hold or
 * another poll that came first wins and nothing is logged twice. Returns whether it answered.
 */
async function requeueForGreen(pool: pg.Pool, row: Row): Promise<boolean> {
  return withTx(pool, async (c) => {
    const q = (await c.query<{ id: string; body: string; asked_at: Date }>(
      `select q.id, q.body, q.asked_at from item i join question q on q.item_id = i.id
       where i.id = $1 and i.state = 'NeedsInput' and not i.held
         and q.kind = 'needs_input' and q.answer is null and q.closed_at is null
       order by q.asked_at desc limit 1
       for update of i, q`,
      [row.id],
    )).rows[0];
    if (!q || !olderCiFailedQuestion(q.body, q.asked_at)) return false;
    const prNumber = row.pr_number!;
    await c.query("update question set answer = $2, decision = 'answer', answered_at = now() where id = $1", [q.id, CI_BACK_TO_GREEN]);
    await c.query("update run set next_stage = 'green' where id = $1", [row.run_id]);
    await appendEvent(c, { ...system, itemId: row.id, kind: REQUEUED_FOR_GREEN, payload: { questionId: q.id, prNumber } });
    return true;
  });
}

/**
 * The factory's merge (PBI 181). An InReview or NeedsInput item (PBI 262) that isn't held, whose PR GitHub reads `clean`, that an allowlisted
 * user approved and whose Definition of Done lines left for the person who merges are all ticked, is squash-merged at
 * the head the view was read at. First the attempt, with the PR, the head and the approvers, is logged as
 * `factory_merge_attempt` in its own committed write, so a merge GitHub made while the call failed is still logged as
 * the factory's when step 2 or the webhook later sees the PR merged. Then the item row stays locked across the merge,
 * so a Hold or a claim that lands meanwhile waits, and the re-read under the lock sees the one that came first. A merge
 * moves the item through `merged`, as a person's would, and logs `factory_merged`. A refusal logs
 * `factory_merge_refused` with GitHub's message, and the next poll tries again. An item held or moved between the
 * two writes isn't merged, and `factory_merge_refused` closes its attempt. A NeedsInput item's open question closes
 * unanswered with a note naming the merge, and `factory_merged` says the item waited in NeedsInput and names the
 * question (PBI 262).
 */
async function mergeIfReady(
  pool: pg.Pool, host: RepoHost, repo: string, prNumber: number, row: Row, trusted: string[], clock?: Clock, flakyTracker?: FlakyTracker,
): Promise<void> {
  // Only an allowlisted user's approval counts, as with requested changes (Run contract 10): a stranger's never merges.
  const keys = new Set(trusted.map(loginKey));
  const read = await host.mergeView(repo, prNumber);
  const view = { ...read, approvedBy: read.approvedBy.filter((a) => keys.has(loginKey(a))) };
  // PBI 985: a Definition of Done line the cell's last check at the PR's head failed holds the merge, whatever GitHub
  // and the approvals say. A head no check ran at doesn't lift a hold: the run's newest check decides until one does. The run records it for Floor's Waiting on you row, and the item stays where it is.
  if (row.run_id && !view.headSha) await clearMergeWithheld(pool, row.run_id);
  if (row.run_id && view.headSha && !(await withholdForFailedDod(pool, row.run_id, prNumber, view.headSha))) return;
  // #1073: GitHub works out a PR's merge state lazily after a push, so a PR that meets every other condition while its
  // state is still `unknown` has its merge check started, and merges on a later poll that reads it clean.
  const blocker = mergeBlocker(view);
  const settling = view.mergeState === "unknown" && mergeBlocker({ ...view, mergeState: "clean" }) === null;
  if (blocker !== null && !settling) return;
  const checked = await mergeChecked(pool, host, repo, prNumber, row, view.headSha, blocker === null, clock, flakyTracker);
  if (!checked.merge) return;
  if (blocker !== null) return;
  // #1132: a skip-CI marker in the PR's title or a commit's message would stop CI on main's squash commit, so the
  // factory then sends that commit's subject and body itself, with no marker. The commits are read only once a merge is
  // about to go ahead, so a poll of a PR that isn't ready costs no extra request. They're read before the attempt is
  // logged and outside the row lock, so a failed read leaves no open attempt and holds no lock, and the next poll
  // tries again.
  const message = squashMessage(view.title ?? "", prNumber, await host.prCommitMessages(repo, prNumber));
  const mayMerge = async (c: pg.PoolClient) => {
    const cur = (await c.query<{ state: ItemState; held: boolean }>("select state, held from item where id = $1 for update", [row.id])).rows[0];
    return !!cur && cur.state === row.state && !cur.held;
  };
  const attempted = await withTx(pool, async (c) => {
    if (!(await mayMerge(c))) return false;
    // A NeedsInput item's attempt names the question it waits on, so a merge recovered from it is logged as this one
    // would be (PBI 262).
    const asked = row.state === "NeedsInput" ? await openQuestion(c, row.id) : null;
    const waiting = row.state === "NeedsInput" ? { waitingIn: row.state, question: asked?.body ?? null, questionId: asked?.id ?? null } : {};
    await appendEvent(c, { ...system, itemId: row.id, kind: "factory_merge_attempt", payload: { repo, prNumber, headSha: view.headSha, approvers: view.approvedBy, ...waiting } });
    return true;
  });
  if (!attempted) return;
  const merged = await withTx(pool, async (c) => {
    // A Hold or another move that landed since the attempt was logged stops the merge. The attempt is closed, so a
    // person's later merge of the PR isn't logged as the factory's.
    if (!(await mayMerge(c))) {
      await appendEvent(c, { ...system, itemId: row.id, kind: "factory_merge_refused", payload: { repo, prNumber, reason: "the item was held or moved before the merge" } });
      return false;
    }
    if (message) console.log(`poller: merging PR #${prNumber} with a squash commit message of its own, since its title or a commit's message holds a skip-CI marker`);
    const res = await host.mergePr(repo, prNumber, { method: "squash", headSha: view.headSha, ...(message ?? {}) });
    if (!res.merged) {
      await appendEvent(c, { ...system, itemId: row.id, kind: "factory_merge_refused", payload: { repo, prNumber, reason: res.reason } });
      return false;
    }
    // The question a NeedsInput item waited on, which the move to Accepted closes unanswered (PBI 194).
    const question = row.state === "NeedsInput" ? await openQuestion(c, row.id) : null;
    await transitionItem(c, row.id, "merged", system);
    await c.query("update run set merge_sha = $2 where id = $1", [row.run_id, res.sha]);
    if (question) {
      await c.query("update question set closed_note = $2 where id = $1", [question.id, mergedNote(prNumber, res.sha)]);
    }
    const waiting = row.state === "NeedsInput" ? { waitingIn: row.state, question: question?.body ?? null } : {};
    await appendEvent(c, { ...system, itemId: row.id, kind: "factory_merged", payload: { repo, prNumber, mergeSha: res.sha, approvers: view.approvedBy, ...waiting } });
    return true;
  });
  // #1073: the merge check branch whose pass let the PR merge goes once GitHub merged it, and not before, so a refused
  // merge keeps the pass. A failure to delete it leaves it for a later check of this PR number to replace.
  if (merged && checked.branch) {
    await host.deleteBranch?.(repo, checked.branch).catch((e: unknown) => console.error(`deleting ${checked.branch} in ${repo} after PR #${prNumber} merged failed:`, e));
  }
}

/**
 * #1073: whether the merge check lets the PR merge now. With no `merge_check` in the repo's config at the base's tip,
 * or a head that holds that tip, it does, as before. Otherwise the check runs on GitHub's merge of the head into the
 * tip (src/watcher/merge-check.ts), and the PR merges once it passes there. A check that failed twice sends an InReview
 * item back to Queued at green with the failure as Green's finding. A NeedsInput item stays where it is. `branch` names
 * the merge check branch whose pass lets the PR merge, for the caller to delete once GitHub merged the PR.
 */
async function mergeChecked(
  pool: pg.Pool, host: RepoHost, repo: string, prNumber: number, row: Row, headSha: string | null, ready: boolean, clock?: Clock,
  flakyTracker?: FlakyTracker,
): Promise<{ merge: boolean; branch?: string }> {
  const yes = { merge: true };
  if (!headSha) return yes;
  // GitHub failing to answer throws, and the next poll asks again. A base the host can't name has no config to read.
  const baseSha = await host.defaultBranchSha(repo).catch((e: unknown) => {
    if (githubFailed(e)) throw e;
    return null;
  });
  if (!baseSha) return yes;
  const check = mergeCheckName(await host.readFile(repo, baseSha, ".factory/config.yml"));
  if (!check) return yes;
  const ledger = row.run_id ? rerunLedger(pool, row.run_id) : undefined;
  // #1137: a pass on the check's re-run files the tests its first run failed as flaky, before the PR merges. A filing that
  // fails is only logged, so the PR still merges.
  const onPass = (sha: string) => tryFileWorkerReruns(pool, host, flakyTracker, repo, sha, clock);
  const v = await mergeCheck(host, { repo, prNumber, headSha, base: { name: MERGE_BASE, sha: baseSha }, check, ready, onPass }, ledger, clock);
  if (v.kind === "merge") return { merge: true, ...(v.branch ? { branch: v.branch } : {}) };
  // Only an InReview item goes back to Queued on a failure, and its branch goes once the send-back is stored, or once
  // another path moved the item first. Until then the failed merge's branch stays, as it does for any other item, such
  // as a NeedsInput one, so a later poll reads that result again and GitHub makes no new merge for CI to run on (#1249).
  if (v.kind === "failed" && row.state === "InReview" && row.run_id) {
    await sendBackForMergeCheck(pool, { itemId: row.id, runId: row.run_id, externalId: row.external_id, prNumber }, v.failure, system);
    await dropMergeCheckBranch(host, repo, prNumber, "was sent back for its merge check");
  }
  return { merge: false };
}

/**
 * PBI 985: records on the run the Definition of Done lines the deciding check failed (the cell's last check at the PR's
 * head, or the run's newest check when none ran at the head), the PR's head and the commit the check ran at, or clears the record when none did, writing only when it changes. Returns whether the poller may go on to merge: no line failed.
 */
async function withholdForFailedDod(pool: pg.Pool, runId: string, prNumber: number, headSha: string): Promise<boolean> {
  const { sha, lines } = await failedDodAtHead(pool, runId, headSha);
  const withheld: MergeWithheld | null = lines.length ? { prNumber, headSha, checkedSha: sha, lines } : null;
  const r = await pool.query(
    "update run set merge_withheld = $2::jsonb where id = $1 and merge_withheld is distinct from $2::jsonb",
    [runId, withheld ? JSON.stringify(withheld) : null],
  );
  if (withheld && r.rowCount) {
    const at = sha === headSha ? `its head ${headSha}` : `${sha}, the last commit checked, while no check has run at its head ${headSha}`;
    console.log(`poller: not merging PR #${prNumber} while Definition of Done line ${lines.map((l) => l.line).join(", ")} fails at ${at}`);
  }
  return withheld === null;
}

/** PBI 985: drops the run's record of a merge withheld for a failed Definition of Done line, if it holds one. */
async function clearMergeWithheld(pool: pg.Pool, runId: string): Promise<void> {
  await pool.query("update run set merge_withheld = null where id = $1 and merge_withheld is not null", [runId]);
}

/** The newest question the item waits on, still unanswered and open. */
async function openQuestion(c: pg.ClientBase, itemId: string): Promise<{ id: string; body: string } | null> {
  return (await c.query<{ id: string; body: string }>(
    "select id, body from question where item_id = $1 and answer is null and closed_at is null order by asked_at desc limit 1", [itemId],
  )).rows[0] ?? null;
}

/**
 * The children an Abandoned parent's kept split filed, found by their split markers among its sub-issues, when its last
 * move to Abandoned was a withdrawal from Eligible or NotReady (PBI 228). Null for any other Abandoned item: one with
 * no split kept, one abandoned any other way, or one whose children aren't all filed. Without a board, null.
 */
async function abandonedSplitChildren(pool: pg.Pool, row: Row, board: Pick<SplitBoard, "subIssues"> | undefined): Promise<ChildIssue[] | null> {
  if (!board) return null;
  const kept = await keptSplits(pool, row.id);
  if (kept.length === 0) return null;
  if (!(await withdrawnBeforeQueue(pool, row.id))) return null;
  return filedFromMarkers(row.external_id, kept.map((k) => ({ textHash: k.textHash, count: k.children.length })), board);
}

/**
 * Moves an Abandoned parent to Split, recording its filed children, unless something moved it first (PBI 228). The
 * children are kept in the same commit, for its "Split into" on Floor and Run detail (PBI 227).
 */
async function moveToSplit(pool: pg.Pool, itemId: string, children: ChildIssue[]): Promise<void> {
  await withTx(pool, async (c) => {
    const held = await c.query("select 1 from item where id = $1 and state = 'Abandoned' for update", [itemId]);
    if (held.rowCount === 0 || !(await withdrawnBeforeQueue(c, itemId))) return;
    await keepSplitChildren(c, itemId, children);
    await transitionItem(c, itemId, "split_filed", system, { children });
  });
}

/**
 * Sends an Abandoned item back to Eligible through `returned` when its last move to Abandoned was a withdrawal from
 * Eligible or NotReady, so it meets the readiness gate again (PBI 168). An item withdrawn from Queued or later, or
 * abandoned any other way, stays where it is.
 */
async function returnWithdrawn(pool: pg.Pool, itemId: string): Promise<void> {
  await withTx(pool, async (c) => {
    const held = await c.query("select 1 from item where id = $1 and state = 'Abandoned' for update", [itemId]);
    if (held.rowCount === 0) return;
    if (!(await withdrawnBeforeQueue(c, itemId))) return;
    await transitionItem(c, itemId, "returned", system);
  });
}

function newer(review: string | null, seen: Date | null): boolean {
  if (!review) return false;
  return seen === null || new Date(review).getTime() > seen.getTime();
}

/**
 * Run contract 7: criteria changed, so the item goes back to Queued with a new run on a new branch. Queued has a
 * criteria_changed edge to itself, so IllegalTransition can't stop a second poll that read the old hash. The locked
 * re-read does.
 */
/**
 * True when the item's "Changes the factory's rules" section no longer reads as the owner last approved it: a section
 * whose hash isn't the approved one, or none where the last readiness check read one (PBI 395).
 */
async function rulesEdited(pool: pg.Pool, itemId: string, fi: FactoryItem): Promise<boolean> {
  const changes = parseRuleChanges(fi.body);
  return changes.length > 0
    ? ruleChangesHash(changes) !== (await approvedRulesHash(pool, itemId))
    : !!(await ruleChangesChecked(pool, itemId))?.length;
}

/**
 * Sends an item Queued or later back to Eligible through `rules_edited` (PBI 395). Its open run ends, so the next claim
 * starts a new one from understand, and its open questions close. The transition bumps the lease generation, so a cell
 * still running on the item loses it.
 */
async function regateRules(pool: pg.Pool, row: Row): Promise<void> {
  await withTx(pool, async (c) => {
    const cur = (await c.query<{ state: ItemState }>("select state from item where id = $1 for update", [row.id])).rows[0];
    if (cur?.state !== row.state) return;
    await transitionItem(c, row.id, "rules_edited", system);
    await c.query("update run set ended_at = now(), outcome = 'rules_edited' where item_id = $1 and ended_at is null", [row.id]);
    await c.query("update question set closed_at = now() where item_id = $1 and answer is null and closed_at is null", [row.id]);
  });
}

async function restart(pool: pg.Pool, row: Row, fi: FactoryItem, hash: string): Promise<void> {
  await withTx(pool, async (c) => {
    const cur = (await c.query<{ criteria_hash: string | null }>("select criteria_hash from item where id = $1 for update", [row.id])).rows[0];
    if (cur.criteria_hash === hash) return;
    await transitionItem(c, row.id, "criteria_changed", system);
    await c.query("update item set criteria_hash = $2 where id = $1", [row.id, hash]);
    await c.query("update run set ended_at = now(), outcome = 'criteria_changed' where item_id = $1 and ended_at is null", [row.id]);
    const n = (await c.query<{ n: number }>("select coalesce(max(run_number), 0) + 1 as n from run where item_id = $1", [row.id])).rows[0].n;
    await c.query("insert into run (item_id, run_number, next_stage, branch) values ($1, $2, 'understand', $3)", [row.id, n, `factory/pbi-${fi.externalId}-r${n}`]);
    await c.query("update question set closed_at = now() where item_id = $1 and answer is null and closed_at is null", [row.id]);
  });
}
