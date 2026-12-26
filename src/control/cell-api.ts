// The cell API (plan Task 12). A cell reaches the control plane only here, with a run token tied to its lease
// generation. Each call checks the token under the item's row lock, in the same transaction as its writes, so a
// re-claim or the cell's own transition can't slip in between the check and the write (Review Focus 2).
import { holdOf, RateLimited, rateLimited, type RateLimitAnswer, type RateLimitHold, type RateLimitScope } from "../adapters/github/rate-limit.ts";
import { BlobSASPermissions, BlobServiceClient } from "@azure/storage-blob";
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { ciPendingCapMs } from "../config/repo-config.ts";
import { githubFailed } from "../adapters/github/errors.ts";
import { botKey, loginKey, RerunRefused, withoutFactoryThreads, withoutNul, type BacklogAdapter, type RepoHost, type ReviewComment } from "../adapters/types.ts";
import type { CiFailure } from "../cell/api-client.ts";
import type { GateRun } from "../cell/engine.ts";
import { SOP_MOVED } from "../cell/sop-move.ts";
import { NONE_AFTER_MS, type CarriedPr, type CarriedRerun, type CarriedResults } from "../core/ci-wait.ts";
import { answeredOnHead, unfinishedOnHead } from "../store/ci-wait.ts";
import type { FeatureChangeFile, MergeRequest } from "../core/feature-change.ts";
import { CONTEXT_FAILED } from "../core/hand-back.ts";
import { PUSH_WAIT_STOPPED } from "../core/push-wait.ts";
import type { ItemEvent } from "../core/states.ts";
import { BadRequest, json, readJson, type Handler } from "../http/server.ts";
import { withTx } from "../store/db.ts";
import { parseRuleChanges, ruleChangesHash } from "../gate/rule-changes.ts";
import { approvedRulesHash } from "../store/rule-changes.ts";
import { appendEvent } from "../store/events.ts";
import { requestFeatureChange } from "../store/feature-change.ts";
import { CLAIM_KEYS, closeStartedAttempts, DRAINING_BREAK, ITEM_TAKEN_OFF_BOARD, ITEM_WITHDRAWN, LEASE_RAN_OUT, prWork, renewLease, saysLeaseRanOut, transitionItem } from "../store/items.ts";
import { loanOf } from "../store/loans.ts";
import { saveHold } from "../store/rate-holds.ts";
import { readSnapshot, SnapshotMissing, storeSnapshot } from "../store/run-snapshot.ts";
import { repoName, runBranch } from "../store/runs.ts";
import { currentCodingModel } from "../store/coding-model.ts";
import { currentEffort, EFFORTS, isEffort } from "../store/effort.ts";
import { parseCommand } from "./decisions.ts";
import { UNLOCK_KIND, UNLOCK_STOPPED } from "./unlock.ts";
import { seconds, SLOW_REQUEST_MS, watch, watched, type Slow } from "./slow-work.ts";
import type { FailedCheck } from "../scheduler/main-break.ts";
import { GatewayUnavailable, handleModelRequest, type Grant, type WebTool } from "./model-gateway.ts";
import { storedFailureReason } from "../core/failure-reason.ts";
import { answerForBrief, waitAnsweredAt, type RunAttempt } from "../core/answered-question.ts";
import { fileFlaky, MAX_FLAKY_TESTS, type FlakyRerun, type FlakyTracker } from "./flaky-filing.ts";

/** HMAC-SHA256(secret, runId + ":" + generation) in hex. The scheduler hands it to the cell as RUN_TOKEN. */
export function runToken(secret: string, runId: string, generation: number): string {
  return createHmac("sha256", secret).update(`${runId}:${generation}`).digest("hex");
}

export type CellApiDeps = {
  pool: pg.Pool;
  secret: string;
  repoHost: RepoHost;
  backlogFor: (sourceId: string) => BacklogAdapter;
  /** The stage after `stageId` in the run's pinned SOP, or null after the last. Task 14's loadSop backs it. */
  stageAfter: (sopVersion: string | null, stageId: string) => string | null;
  /** A write-only URL for a blob path, valid for 15 minutes. `blobUploadUrl` makes one from Azurite. */
  uploadUrl: (path: string) => Promise<string>;
  gateway: { upstream: string; ownerToken: () => string };
  /** The web tools a repo config allows: `(text) => parseRepoConfig(text).webTools` from Task 9. Throws on a bad config. */
  webToolsOf: (configYaml: string | null) => WebTool[];
  /** True while the kill switch's env flag is on. Defaults to reading FACTORY_KILL=1. */
  killSwitch?: () => boolean;
  now?: () => Date;
  /**
   * Waits `ms` before the cell API asks the repo host again whether a just-pushed commit is on the run's branch
   * (PBI 617). Defaults to a real timer; a test passes one that moves its own clock.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Where a request still open after 60 seconds warns, and the clock that times it (PBI 134). */
  slow?: Slow;
  /**
   * #826: the rate-limit tracker and the installation the cell API's GitHub calls go to. Once GitHub has said the
   * installation's limit is reached, the cell API sends nothing until the reset and answers 503 naming it.
   */
  rateLimits?: RateLimitScope;
  /**
   * #826: the tracker's key for the owner's board token a source's board reads go on, when they do (Source.board), so
   * the cell API answers 503 during that token's hold too rather than sleeping it out.
   */
  boardOf?: (sourceId: string) => string | undefined;
  /** #1065: the issue host flaky-test issues are filed and commented on through. Without one, `/flaky` answers 400. */
  flakyTracker?: FlakyTracker;
};

// The only events a cell may send. Everything else is the control plane's, such as merged, which a steered cell
// could otherwise use to mark its own PR accepted.
const cellEvents = new Set<ItemEvent>(["scenarios_written", "blocked", "pr_opened", "retries_exhausted", "usage_limited", "feature_change_requested"]);
// The stages a run stays at while its item goes back to green, from their findings or CI failing on their head.
const BACK_TO_GREEN_FROM = new Set(["open-pr", "pr-review", "address"]);
const USAGE_PAUSE_MS = 5 * 3_600_000;
/** Floor shows a stage's last agent message cut to 500 characters, counted by code point so no emoji is split. */
const cut = (s: string | null) => (s === null ? null : Array.from(s).slice(0, 500).join(""));
/** #1102: a `/stage` report's `answeredAt`, when the owner answered the question its agent was briefed with. Null when
 * absent; anything but an ISO time is turned down. */
export function answeredAtOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) throw new BadRequest("answeredAt must be an ISO time");
  return new Date(v).toISOString();
}

/** #545: an address attempt's `deniedTools`, each tool call its addresser was denied, at most 50, with every string in a
 * call's input cut to 1,000 characters, so a denied Write doesn't store its whole file, and each NUL or unpaired surrogate replaced by U+FFFD.
 * Anything else is turned down. */
export function deniedToolsOf(v: unknown): { tool: string; input: Record<string, unknown> }[] {
  const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
  if (!Array.isArray(v) || !v.every((d) => isObject(d) && typeof d.tool === "string" && isObject(d.input))) {
    throw new BadRequest("deniedTools must be a list of { tool, input }");
  }
  // Postgres refuses NUL and unpaired surrogates in jsonb, so each becomes U+FFFD: a denied call never fails the whole report.
  const text = (x: string, n: number) => Array.from(x.toWellFormed().replaceAll("\0", "\uFFFD")).slice(0, n).join("");
  const capped = (x: unknown): unknown => typeof x === "string" ? text(x, 1000)
    : Array.isArray(x) ? x.slice(0, 50).map(capped)
    : isObject(x) ? Object.fromEntries(Object.entries(x).map(([k, y]) => [text(k, 1000), capped(y)])) : x;
  return v.slice(0, 50).map((d) => ({ tool: text(d.tool as string, 200), input: capped(d.input) as Record<string, unknown> }));
}
/** #820: a Red attempt's `redEvidence`, the report its real run wrote and each expected scenario's verdict, at most 500
 * scenarios with names cut to 1,000 characters, each NUL or unpaired surrogate replaced by U+FFFD. Anything else is turned down. */
export function redEvidenceOf(v: unknown): { report: string; scenarios: { name: string; verdict: string }[] } {
  const verdicts = ["red", "green", "crash", "not run"];
  const e = v as { report?: unknown; scenarios?: unknown } | null;
  if (!e || typeof e !== "object" || typeof e.report !== "string" || !Array.isArray(e.scenarios)
    || !e.scenarios.every((x) => typeof x?.name === "string" && verdicts.includes(x?.verdict))) {
    throw new BadRequest(`redEvidence must be { report, scenarios: [{ name, verdict }] }, each verdict one of ${verdicts.join(", ")}`);
  }
  const text = (x: string) => Array.from(x.toWellFormed().replaceAll("\0", "\uFFFD")).slice(0, 1000).join("");
  return { report: text(e.report), scenarios: (e.scenarios as { name: string; verdict: string }[]).slice(0, 500).map((x) => ({ name: text(x.name), verdict: x.verdict })) };
}
/** Reads a failed `/stage` report's `retryCarry` (PBI 393), or that of one stopped on running CI (PBI 550) or on
 * another wait before its PR review (PBI 840): the tries its
 * stage spent, and the attempt's findings, at most 50 of 4,000 characters each, for the next claim's brief. A first try
 * briefed with findings, as one PR review sent back to Green, has spent no tries before it, so 0 is read (PBI 784). */
export function retryCarryOf(v: unknown): { tried: number; findings: string[] } {
  const r = v as { tried?: unknown; findings?: unknown } | null;
  if (!r || !Number.isInteger(r.tried) || (r.tried as number) < 0 || !Array.isArray(r.findings) || !r.findings.every((f) => typeof f === "string")) {
    throw new BadRequest("retryCarry must be { tried, findings }");
  }
  return { tried: r.tried as number, findings: (r.findings as string[]).slice(0, 50).map((f) => Array.from(f).slice(0, 4000).join("")) };
}

/** PBI 840: reads the `unreadNote` of an Open PR attempt's `started` report, kept to `retryCarry`'s limits. Null on any other. */
export function unreadNoteOf(status: string, stageId: string, v: unknown): string[] | null {
  if (v === undefined || status !== "started" || stageId !== "open-pr") return null;
  if (!Array.isArray(v) || !v.every((f) => typeof f === "string")) throw new BadRequest("unreadNote must be a list of strings");
  // Postgres refuses NUL and unpaired surrogates in jsonb, as briefedFindingsOf has it.
  return v.length ? retryCarryOf({ tried: 0, findings: v.map((f) => withoutNul(f.toWellFormed())) }).findings : null;
}

/**
 * #1292: the most characters one briefed finding keeps, CI_LOGS_CHARS in `src/cell/engine.ts`: the size a CI failure's
 * log finding is built to stay under, so the stall check hands Green's retry that finding whole.
 */
export const BRIEFED_FINDING_CHARS = 40_000;

/**
 * #1292: a `started` report's `briefedFindings`, the findings the attempt's brief holds, at most 50, so the stall check
 * can hand them to the attempt's retry. Each is kept whole: a CI failure's log finding ends in its log's last lines,
 * which name the error, inside fenced blocks, and a cut copy would lose that tail and leave a fence open, so the rest of
 * the retry's brief would read as CI output (PBI 232). A finding longer than BRIEFED_FINDING_CHARS is left out rather
 * than cut. Each NUL or unpaired surrogate is replaced by U+FFFD. Null on any other report, or when the brief holds none.
 */
export function briefedFindingsOf(status: string, v: unknown): string[] | null {
  if (v === undefined || status !== "started") return null;
  if (!Array.isArray(v) || !v.every((f) => typeof f === "string")) throw new BadRequest("briefedFindings must be a list of strings");
  // Postgres refuses NUL and unpaired surrogates in jsonb, as half an emoji left where a CI log was cut, so each becomes
  // U+FFFD before the finding is measured: one such finding never fails the whole `started` report with a 500.
  const kept = (v as string[]).map((f) => withoutNul(f.toWellFormed())).filter((f) => Array.from(f).length <= BRIEFED_FINDING_CHARS).slice(0, 50);
  return kept.length ? kept : null;
}

/**
 * The gate run a `/stage` report of `status` keeps (PBI 680): a passed report's `gateRun`, read by gateRunOf, and none on
 * any other report, so a later claim never takes a gate that failed for one that passed.
 */
export function keptGateRun(status: string, gateRun: unknown): GateRun | null {
  return gateRun === undefined || status !== "passed" ? null : gateRunOf(gateRun);
}

/**
 * Reads a passed `/stage` report's `gateRun` (PBI 680): the commit Green's gate passed at, its commands, at most 10, each
 * cut to 2,000 characters, and the counts of scenarios that passed and failed. A gate CI ran (PBI 550) also names its
 * checks as `ci`, at most 20, each with its run's URL.
 */
export function gateRunOf(v: unknown): GateRun {
  const g = v as { sha?: unknown; commands?: unknown; passed?: unknown; failed?: unknown } | null;
  const count = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  const isText = (x: unknown): x is string => typeof x === "string";
  if (!g || typeof g !== "object" || !isText(g.sha) || g.sha === "" || !Array.isArray(g.commands) || !g.commands.every(isText) || !count(g.passed) || !count(g.failed)) {
    throw new BadRequest("gateRun must be { sha, commands, passed, failed }");
  }
  // PBI 550: a gate CI ran names its checks, each with its run's URL.
  const ci = (g as { ci?: unknown }).ci;
  if (ci !== undefined && (!Array.isArray(ci) || !ci.every((x) => x && typeof x === "object" && isText(x.name) && isText(x.url)))) {
    throw new BadRequest("gateRun.ci must be a list of { name, url }");
  }
  const cut = (x: string, n: number) => Array.from(x).slice(0, n).join("");
  return {
    sha: g.sha.slice(0, 64), commands: (g.commands as string[]).slice(0, 10).map((c) => cut(c, 2000)), passed: g.passed as number, failed: g.failed as number,
    ...(ci ? { ci: (ci as { name: string; url: string }[]).slice(0, 20).map((x) => ({ name: cut(x.name, 500), url: cut(x.url, 2000) })) } : {}),
  };
}

/**
 * Reads a stopped `/stage` report's `ciPending` (PBI 515): the commit whose CI was still running when the stage ended
 * its claim, and when the stage began waiting on it, an ISO time, given back as one. Address's also names `fixed`, each
 * thread its addresser marked fixed, by id, with the thread's comment count when it did, so the next claim resolves
 * them once CI passes on the fix (PBI 258). Its `seen` names each open thread its attempt read and didn't reply to, with
 * the thread's comment count then, so the next claim tells a comment left since from one address already had (#808).
 * At most 100 of each are kept. `pr` is what the claim that opened the PR wrote its
 * body from, which the next claim writes it again from: its summary, cut to 60,000 characters, its tier and reasons,
 * its self-review rounds and at most 500 scenarios, each string cut to 500 characters.
 * A `since` later than the control plane's `now` is taken as `now`: the cell is untrusted and its clock may be skewed,
 * and a wait that began in the future would hold the item past the pending-CI cap (PBI 234) and never ask the pending-CI
 * question. An earlier `since` stays as given, since a wait carried over from an earlier claim began before this attempt.
 * PBI 853: `capMinutes`, when given, must be a whole number of minutes above 0, but it isn't kept: the cell is
 * untrusted, and a huge one would hold the item on CI as long as the cell liked. `POST stage` records the cap from the
 * run's pinned config itself (pinnedCiCapMinutes).
 * #974: `rerun` is the re-run of failed checks the stage asked for just before it ended its claim, which the next claim
 * waits on without asking again (carriedRerunOf).
 * #701: `sessionAgain`, true when given, marks open-pr's stop before its summary was done, so the next claim runs
 * open-pr's session again rather than going on from the CI read alone. `results` is the self-review rounds and scenario
 * results a stop at open-pr with no PR written hands on, kept as `pr`'s are.
 * #725: `unread`, true or absent, says no addresser has read the PR's review yet, as on a wait the scheduler handed a
 * claim past its head wait, so the claim that takes the wait up briefs the addresser on every trusted comment.
 * #1040: `cancelledAt`, when given, is when a person cancelled the run on `sha`, an ISO time, cut to `now` as `since` is.
 */
export function ciPendingOf(v: unknown, now: Date): { sha: string; since: string; cancelledAt?: string; fixed?: Record<string, number>; seen?: Record<string, number>; unread?: true; pr?: CarriedPr; rerun?: CarriedRerun; sessionAgain?: true; results?: CarriedResults } {
  const r = v as { sha?: unknown; since?: unknown; cancelledAt?: unknown; capMinutes?: unknown; fixed?: unknown; seen?: unknown; unread?: unknown; pr?: unknown; rerun?: unknown; sessionAgain?: unknown; results?: unknown } | null;
  const since = typeof r?.since === "string" ? new Date(r.since) : null;
  if (typeof r?.sha !== "string" || !/^\w{1,64}$/.test(r.sha) || !since || Number.isNaN(since.getTime())) {
    throw new BadRequest("ciPending must be { sha, since }, a commit and an ISO time");
  }
  if (since > now) since.setTime(now.getTime());
  if (r.capMinutes !== undefined && !(Number.isInteger(r.capMinutes) && (r.capMinutes as number) > 0)) {
    throw new BadRequest("ciPending.capMinutes must be a whole number of minutes above 0");
  }
  const cancelledAt = typeof r.cancelledAt === "string" ? new Date(r.cancelledAt) : null;
  if (r.cancelledAt !== undefined && (!cancelledAt || Number.isNaN(cancelledAt.getTime()))) {
    throw new BadRequest("ciPending.cancelledAt must be an ISO time");
  }
  if (cancelledAt && cancelledAt > now) cancelledAt.setTime(now.getTime());
  const pr = r.pr === undefined ? {} : { pr: carriedPrOf(r.pr) };
  const rerun = r.rerun === undefined ? {} : { rerun: carriedRerunOf(r.rerun) };
  if (!(r.sessionAgain === undefined || r.sessionAgain === true)) throw new BadRequest("ciPending.sessionAgain must be true when given");
  const again = r.sessionAgain === true ? { sessionAgain: true as const } : {};
  const results = r.results === undefined ? {} : { results: carriedResultsOf(r.results, "ciPending.results") };
  return { sha: r.sha, since: since.toISOString(), ...(cancelledAt ? { cancelledAt: cancelledAt.toISOString() } : {}), ...threadCounts(r, "fixed", "ciPending"), ...threadCounts(r, "seen", "ciPending"), ...unreadOf(r, "ciPending"), ...pr, ...rerun, ...again, ...results };
}

/** #725: a wait's `unread`, true or absent, or nothing. */
function unreadOf(r: { unread?: unknown }, field: string): { unread?: true } {
  if (r.unread === undefined || r.unread === false) return {};
  if (r.unread !== true) throw new BadRequest(`${field}.unread must be true when given`);
  return { unread: true };
}

/** A wait's `fixed` or `seen`: each thread id with its comment count, at most 100 of them, or nothing when it's absent. */
function threadCounts(r: { fixed?: unknown; seen?: unknown }, name: "fixed" | "seen", field: string): { fixed?: Record<string, number>; seen?: Record<string, number> } {
  const x = r[name];
  if (x === undefined) return {};
  const entries = x && typeof x === "object" && !Array.isArray(x) ? Object.entries(x) : null;
  if (!entries || !entries.every(([id, n]) => /^[\w=-]{1,200}$/.test(id) && Number.isInteger(n) && (n as number) >= 0)) {
    throw new BadRequest(`${field}.${name} must map each thread id to its comment count`);
  }
  return { [name]: Object.fromEntries(entries.slice(0, 100)) as Record<string, number> };
}

/**
 * Reads a blocked question's `pendingCi` (#941): the wait PBI 234's pending-CI question ended, the stage that waited
 * and the commit CI stayed pending on, and at address the threads that wait names as `fixed` and `seen` (#808). The
 * first claim after the question is answered gets it back as its ciWait. Null when the question names no wait.
 * #974: `rerun` is the re-run the waiting claim had asked for, so the claim after the answer reads it without asking
 * for a second one, and its question or failure carries what the factory said about it (carriedRerunOf).
 * #701: `sessionAgain`, true when given, marks a question open-pr asked before its summary was done, so the claim after
 * the answer runs open-pr's session again, as ciPendingOf's does, and `results` is as ciPendingOf's.
 */
export function pendingCiOf(v: unknown): { stageId: string; sha: string; fixed?: Record<string, number>; seen?: Record<string, number>; unread?: true; rerun?: CarriedRerun; sessionAgain?: true; results?: CarriedResults } | null {
  const p = (v as { pendingCi?: unknown } | undefined)?.pendingCi as { stageId?: unknown; sha?: unknown; fixed?: unknown; seen?: unknown; unread?: unknown; rerun?: unknown; sessionAgain?: unknown; results?: unknown } | undefined | null;
  if (p === undefined || p === null) return null;
  if (typeof p !== "object" || typeof p.stageId !== "string" || !/^[\w-]{1,40}$/.test(p.stageId) || typeof p.sha !== "string" || !/^\w{1,64}$/.test(p.sha)) {
    throw new BadRequest("question.pendingCi must be { stageId, sha }, a stage and a commit");
  }
  if (!(p.sessionAgain === undefined || p.sessionAgain === true)) throw new BadRequest("question.pendingCi.sessionAgain must be true when given");
  const again = p.sessionAgain === true ? { sessionAgain: true as const } : {};
  const rerun = p.rerun === undefined ? {} : { rerun: carriedRerunOf(p.rerun, "question.pendingCi.rerun") };
  const results = p.results === undefined ? {} : { results: carriedResultsOf(p.results, "question.pendingCi.results") };
  return { stageId: p.stageId, sha: p.sha, ...threadCounts(p, "fixed", "question.pendingCi"), ...threadCounts(p, "seen", "question.pendingCi"), ...unreadOf(p, "question.pendingCi"), ...rerun, ...again, ...results };
}

/**
 * #974: a stopped report's `ciPending.rerun`: `checks`, the checks re-run, at most 50 names; `old`, each one's run before
 * the re-run, at most 50, with an optional URL and finish time; and `notes`, what the factory said about the re-run, at
 * most 50. Each string is cut to 500 characters, a URL to 2,000.
 */
export function carriedRerunOf(v: unknown, field = "ciPending.rerun"): CarriedRerun {
  const r = v as { checks?: unknown; old?: unknown; notes?: unknown; failingTests?: unknown; logUnread?: unknown } | null;
  const str = (s: unknown): s is string => typeof s === "string";
  const strs = (x: unknown) => Array.isArray(x) && x.every(str);
  const oldOk = (x: unknown) => Array.isArray(x) && x.every((o) => {
    const c = o as { name?: unknown; url?: unknown; completedAt?: unknown } | null;
    return !!c && str(c.name) && (c.url === undefined || str(c.url)) && (c.completedAt === undefined || str(c.completedAt));
  });
  // #1065: each re-run check's first run's failing tests.
  const testsOk = (x: unknown) => Array.isArray(x) && x.every((o) => {
    const c = o as { name?: unknown; tests?: unknown } | null;
    return !!c && str(c.name) && strs(c.tests);
  });
  if (!r || typeof r !== "object" || !strs(r.checks) || (r.old !== undefined && !oldOk(r.old)) || (r.notes !== undefined && !strs(r.notes))
    || (r.failingTests !== undefined && !testsOk(r.failingTests)) || (r.logUnread !== undefined && !strs(r.logUnread))) {
    throw new BadRequest(`${field} must be { checks, old?, notes?, failingTests?, logUnread? }: the checks re-run, their old runs, what was said, their first runs' failing tests and the checks whose first run's log couldn't be read`);
  }
  const old = (r.old as { name: string; url?: string; completedAt?: string }[] | undefined)?.slice(0, 50)
    .map((o) => ({ name: cut(o.name)!, ...(o.url !== undefined ? { url: Array.from(o.url).slice(0, 2000).join("") } : {}), ...(o.completedAt !== undefined ? { completedAt: cut(o.completedAt)! } : {}) }));
  const notes = (r.notes as string[] | undefined)?.slice(0, 50).map((n) => cut(n)!);
  const firstTests = (r.failingTests as { name: string; tests: string[] }[] | undefined)?.slice(0, 50)
    // Past the MAX_FLAKY_TESTS the `/flaky` route files, so the tests it won't file are still sent, and it says so of each.
    .map((f) => ({ name: cut(f.name)!, tests: f.tests.slice(0, 100).map((t) => cut(t)!) }));
  const logUnread = (r.logUnread as string[] | undefined)?.slice(0, 50).map((n) => cut(n)!);
  return {
    checks: (r.checks as string[]).slice(0, 50).map((n) => cut(n)!), ...(old ? { old } : {}), ...(notes ? { notes } : {}), ...(firstTests ? { failingTests: firstTests } : {}),
    ...(logUnread ? { logUnread } : {}),
  };
}

/**
 * PBI 853: the `ci_pending_minutes` the run waits under, read by the control plane from the run's pinned config, so the
 * cell can't set how long its item is held on CI. The ci_pending transition records it, and the scheduler and Floor
 * hold the item by it rather than by main's config, which may have changed since the run pinned its own. Undefined
 * when the run has no pinned config or it can't be read, and the scheduler then holds the item by main's config.
 */
async function pinnedCiCapMinutes(deps: CellApiDeps, run: { config_sha: string | null; repo_url: string | null }): Promise<number | undefined> {
  if (!run.config_sha || !run.repo_url) return undefined;
  const repo = repoName(run.repo_url);
  try {
    return ciPendingCapMs(await deps.repoHost.readFile(repo, run.config_sha, ".factory/config.yml")) / 60_000;
  } catch (e) {
    console.error(`reading ci_pending_minutes from ${repo}@${run.config_sha} failed, so the CI wait records no cap:`, e);
    return undefined;
  }
}

/** #701: a wait's self-review rounds and at most 500 scenarios, each string cut to 500 characters. */
function carriedResultsOf(v: unknown, field: string): CarriedResults {
  const p = v as { selfReviewRounds?: unknown; scenarios?: unknown } | null;
  const str = (s: unknown): s is string => typeof s === "string";
  if (!p || !Number.isInteger(p.selfReviewRounds) || (p.selfReviewRounds as number) < 0
    || !Array.isArray(p.scenarios) || !p.scenarios.every((s) => Array.isArray(s) && s.length === 3 && str(s[0]) && (s[1] === null || str(s[1])) && str(s[2]))) {
    throw new BadRequest(`${field} must hold { selfReviewRounds, scenarios }`);
  }
  return { selfReviewRounds: p.selfReviewRounds as number, scenarios: (p.scenarios as [string, string | null, string][]).slice(0, 500)
    .map(([n, red, green]): [string, string | null, string] => [cut(n)!, cut(red), cut(green)!]) };
}

function carriedPrOf(v: unknown, field = "ciPending.pr"): CarriedPr {
  const p = v as { summary?: unknown; tier?: unknown; reasons?: unknown; byPerson?: unknown } | null;
  const str = (s: unknown): s is string => typeof s === "string";
  if (!p || !str(p.summary) || !(p.tier === "Low" || p.tier === "Medium" || p.tier === "High")
    || !Array.isArray(p.reasons) || !p.reasons.every(str)) {
    throw new BadRequest(`${field} must be { summary, tier, reasons, selfReviewRounds, scenarios }`);
  }
  return { summary: Array.from(p.summary).slice(0, 60_000).join(""), tier: p.tier, reasons: p.reasons.slice(0, 20).map((x) => cut(x)!),
    ...carriedResultsOf(v, field), ...(p.byPerson === true ? { byPerson: true } : {}) };
}

/**
 * Reads a `/stage` report's `ciFailure` (PBI 292): the commit CI failed on and each failed check, with its URL and
 * failing tests, and the notes about re-running its checks, if any (PBI 420). Each string is cut to 500 characters, and at
 * most 20 checks, 20 tests a check and 20 re-run notes are kept.
 * Floor and Run detail link each check's `url`, so it must be an https link under the run's repo on GitHub, or under
 * `https://github.com/` for a run with no repo yet. An empty `url` means GitHub gave the check none, and the views show
 * its name unlinked. Any other URL, a `javascript:` one included, gets 400, as a `prUrl` that differs from the one the
 * factory builds does.
 */
export function ciFailureOf(v: unknown, repoUrl: string | null): CiFailure {
  const base = repoUrl ? `${repoUrl.replace(/\/$/, "")}/` : "https://github.com/";
  const f = v as { sha?: unknown; checks?: unknown; rerunNotes?: unknown } | null;
  const isStr = (x: unknown): x is string => typeof x === "string";
  if (!f || !isStr(f.sha) || !Array.isArray(f.checks)) throw new BadRequest("ciFailure must be { sha, checks }");
  const checks = f.checks.map((c: { name?: unknown; url?: unknown; failingTests?: unknown }) => {
    if (!isStr(c?.name) || !isStr(c?.url) || !(c.failingTests === undefined || (Array.isArray(c.failingTests) && c.failingTests.every(isStr)))) {
      throw new BadRequest("each ciFailure check must be { name, url, failingTests }");
    }
    if (c.url !== "" && (!c.url.startsWith(base) || !/^https:\/\//.test(c.url))) throw new BadRequest(`each ciFailure check's url must start with ${base}`);
    return { name: cut(c.name)!, url: cut(c.url)!, failingTests: ((c.failingTests ?? []) as string[]).slice(0, 20).map((t) => cut(t)!) };
  });
  if (!(f.rerunNotes === undefined || (Array.isArray(f.rerunNotes) && f.rerunNotes.every(isStr)))) throw new BadRequest("ciFailure's rerunNotes must be strings");
  const rerunNotes = ((f.rerunNotes ?? []) as string[]).slice(0, 20).map((n) => cut(n)!);
  return { sha: cut(f.sha)!, checks: checks.slice(0, 20), ...(rerunNotes.length ? { rerunNotes } : {}) };
}
// ponytail: every Phase 0 repo builds on main. Add repo.default_branch when a target repo doesn't.
export const BASE = "main";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Run = {
  run_id: string; item_id: string; generation: number; state: string; source_id: string; external_id: string; title: string;
  run_number: number; started_at: Date; next_stage: string | null; branch: string | null; pr_number: number | null; locked_files: string[] | null;
  features_lock_sha: string | null; config_sha: string | null; sop_version: string | null; repo_url: string | null; trusted_bot: string | null;
  scenario_notes: string[];
};
type Call = { c: pg.PoolClient; run: Run; body: Record<string, unknown>; query: URLSearchParams; now: Date };
type Route = (deps: CellApiDeps, call: Call) => Promise<unknown>;

/** A decided question of the run, as GET /context reads it. */
export type Decided = { decision: "approve" | "changes" | "answer"; answer: string | null; answered_at: Date | null; base_failure?: boolean };

/**
 * The decision a claim carries. `answer` comes only with `changes` or `unlocked`: the Product Owner's newest answer to a
 * question asked since that request. `baseFailure` (PBI 754) is true when the decision answered a question saying the
 * base fails in the cell, whoever answered it, so the claim merges the base and the fix reaches the branch.
 */
export type ClaimDecision = { kind: "approve" | "changes" | "answer" | "unlocked"; text: string; answer?: string; baseFailure?: true } | null;

/**
 * The decision a claim carries, from the run's decided questions and its newest unlock. PBI 358: an unlock newer than
 * the last decision is what Specify must answer, so it gets the operator's reason in place of the old sign-off's
 * approve. PBI 500: an unlock or a /changes holds until an /approve comes after it, so an answer to a question Specify
 * asked since then doesn't replace it. The claim carries the reason or the requested changes with that answer, and
 * Specify must still change a feature file. Without one, the claim carries the newest decision.
 */
export function decisionOf(decided: Decided[], unlock?: { reason: string; created_at: Date }): ClaimDecision {
  const at = (d: Date | null) => d?.getTime() ?? -Infinity;
  // PBI 525: a sign-off by comment records the owner's whole reply, its command included. The claim carries the note.
  const note = (r: Decided) => {
    const said = r.answer ?? "";
    const command = r.decision === "answer" ? null : parseCommand(said);
    return command?.kind === r.decision ? command.text : said;
  };
  const rows = [...decided].sort((a, b) => at(b.answered_at) - at(a.answered_at));
  const newest = (kind: Decided["decision"]) => rows.find((r) => r.decision === kind);
  const changes = newest("changes");
  const candidates = [
    ...(unlock ? [{ kind: "unlocked" as const, text: unlock.reason, at: unlock.created_at.getTime() }] : []),
    ...(changes ? [{ kind: "changes" as const, text: note(changes), at: at(changes.answered_at) }] : []),
  ];
  // The newer of the two; an unlock wins a tie, as it did over the decision it came with.
  const request = candidates.sort((a, b) => b.at - a.at)[0];
  const approve = newest("approve");
  if (request && !(approve && at(approve.answered_at) >= request.at)) {
    const answer = rows.find((r) => r.decision === "answer" && at(r.answered_at) > request.at);
    return { kind: request.kind, text: request.text, ...(answer ? { answer: answer.answer ?? "" } : {}) };
  }
  const last = rows[0];
  return last ? { kind: last.decision, text: note(last), ...(last.base_failure ? { baseFailure: true as const } : {}) } : null;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A run token's shape: `runToken`'s 64 lowercase hex digits. A user's sign-in token is a JWT, which never has it. */
const RUN_TOKEN = /^[0-9a-f]{64}$/;

/** Thrown when the token is wrong or from an older generation. The route answers 409 and the transaction rolls back. */
class Fenced extends Error {}

async function lockRun(c: pg.PoolClient, runId: string): Promise<Run | null> {
  const r = await c.query<Run>(
    `select r.id as run_id, i.id as item_id, i.lease_generation as generation, i.state, i.source_id, i.external_id, i.title,
       r.run_number, r.started_at, r.next_stage, r.branch, r.pr_number, r.locked_files, r.features_lock_sha, r.config_sha, r.sop_version, r.scenario_notes,
       repo.url as repo_url, repo.trusted_bot
     from run r join item i on i.id = r.item_id left join repo on repo.id = r.repo_id
     where r.id = $1 for update of i`,
    [runId],
  );
  return r.rows[0] ?? null;
}

/** True when `token` is the run token for the item's current generation and the item is still running. */
function current(secret: string, run: Run | null, token: string): run is Run {
  return run !== null && run.state === "InProgress" && same(runToken(secret, run.run_id, run.generation), token);
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || v === "") throw new BadRequest(`${name} must be a non-empty string`);
  return v;
};
const int = (v: unknown, name: string): number => {
  if (!Number.isInteger(v) || (v as number) < 1) throw new BadRequest(`${name} must be a positive integer`);
  return v as number;
};
const oneOf = <T extends string>(v: unknown, name: string, allowed: readonly T[]): T => {
  if (!allowed.includes(v as T)) throw new BadRequest(`${name} must be one of ${allowed.join(", ")}`);
  return v as T;
};
/** #1167: an ISO time a report names, or a BadRequest naming the field. */
const isoTime = (v: unknown, name: string): Date => {
  const d = typeof v === "string" ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) throw new BadRequest(`${name} must be an ISO time`);
  return d;
};

/** #950: the most of a hand-back's message the cell API keeps. */
export const HAND_BACK_MESSAGE_CHARS = 1_000;

/** #1167: the longest GitHub takes to reset a rate limit, and so the longest a stopped report's reset holds its item. */
export const RATE_LIMIT_HOLD_MAX_MS = 60 * 60_000;
/**
 * #1167: a stopped report's `rateLimitedUntil`, cut to at most `RATE_LIMIT_HOLD_MAX_MS` after `now`. The cell is
 * untrusted, and the scheduler passes the item over until that time (waitingOnRateLimit), so a far-off reset would hold
 * the item Queued for good with no question to the owner, as `ciPendingOf` cuts a `since` in the future. If GitHub's
 * limit still stands after the cut, the scheduler's own hold on the installation keeps the item from being claimed.
 */
export const rateLimitResetOf = (v: unknown, now: Date): Date => {
  const d = isoTime(v, "rateLimitedUntil");
  const max = now.getTime() + RATE_LIMIT_HOLD_MAX_MS;
  return d.getTime() > max ? new Date(max) : d;
};

/** #1166: a hold as GET and POST /rate-limit answer it, the time an ISO string, or null. */
const holdJson = (h: RateLimitHold | null) => h && { until: h.until.toISOString(), remaining: h.remaining, limit: h.limit };

/**
 * #1166: GitHub's answer refusing a cell's request, as POST /rate-limit takes it: `{ status, headers, message? }`, its
 * status, its headers as strings or numbers by name, and its message. Only the headers the tracker reads are kept.
 */
export const rateLimitReportOf = (body: Record<string, unknown>): RateLimitAnswer => {
  const { status, headers, message } = body;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) throw new BadRequest("status must be an HTTP status");
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)
    || Object.values(headers).some((v) => typeof v !== "string" && typeof v !== "number")) throw new BadRequest("headers must map each name to a string or a number");
  if (message !== undefined && typeof message !== "string") throw new BadRequest("message must be a string");
  const kept: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, string | number>)) {
    const name = k.toLowerCase();
    if (name === "retry-after" || name.startsWith("x-ratelimit-")) kept[name] = String(v).slice(0, 100);
  }
  return { status, headers: kept, ...(message === undefined ? {} : { message: message.slice(0, 1000) }) };
};

const strings = (v: unknown, name: string): string[] => {
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw new BadRequest(`${name} must be a list of strings`);
  return v;
};
/**
 * PBI 364: a feature change request's files, each a file the run locked, with a reason and the proposed version.
 * The cell isn't trusted with `before`: it's read here from the lock commit, so the owner's diff runs from the text
 * they signed off. A cell's own `before` is ignored.
 */
const featureChange = async (deps: CellApiDeps, run: Run, v: unknown): Promise<FeatureChangeFile[]> => {
  const locked = run.locked_files ?? [];
  if (!Array.isArray(v) || v.length === 0) throw new BadRequest("featureChange must be a non-empty list");
  const files = v.map((f: Record<string, unknown> | null, i) => {
    if (typeof f !== "object" || f === null) throw new BadRequest(`featureChange[${i}] must be an object`);
    const path = str(f.path, `featureChange[${i}].path`);
    if (!locked.includes(path)) throw new BadRequest(`featureChange[${i}].path ${path} isn't a locked feature file`);
    if (typeof f.after !== "string") throw new BadRequest(`featureChange[${i}] needs after as a string`);
    return { path, reason: str(f.reason, `featureChange[${i}].reason`), after: f.after, merge: f.merge === true };
  });
  if (!run.features_lock_sha) throw new BadRequest("the run has no lock commit");
  const repo = repoOf(run);
  const out: FeatureChangeFile[] = [];
  for (const f of files) {
    const before = await deps.repoHost.readFile(repo, run.features_lock_sha, f.path);
    if (before === null) throw new BadRequest(`${f.path} isn't in the lock commit ${run.features_lock_sha}`);
    out.push({ path: f.path, reason: f.reason, before, after: f.after, ...(f.merge ? { merge: true as const } : {}) });
  }
  return out;
};
/**
 * PBI 840: the request a `merge` attempt records before its merge is pushed, with the commit the push puts on the branch
 * and the lock its texts were read at, so a request made under an older lock is never sent.
 */
const mergeRequestOf = async (deps: CellApiDeps, run: Run, stageId: string, v: unknown): Promise<MergeRequest & { lockSha: string }> => {
  if (stageId !== "merge") throw new BadRequest("mergeRequest belongs to a merge attempt");
  const r = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const head = str(r.head, "mergeRequest.head");
  if (!/^[0-9a-f]{40,64}$/.test(head)) throw new BadRequest("mergeRequest.head must be a commit");
  const files = await featureChange(deps, run, r.files);
  return { head, files, lockSha: run.features_lock_sha! };
};
const optional = <T>(v: unknown, read: (v: unknown) => T): T | null => (v === undefined || v === null ? null : read(v));

function repoOf(run: Run): string {
  if (!run.repo_url) throw new BadRequest("the run has no repo yet");
  return repoName(run.repo_url);
}

function shaOf(query: URLSearchParams): string {
  const sha = query.get("sha") ?? "";
  if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new BadRequest("sha must be a commit sha");
  return sha;
}

/** PBI 838: the `pr` a cell asks for the title and body of, a positive whole number. */
export function prTextNumber(query: URLSearchParams): number {
  const raw = query.get("pr") ?? "";
  if (!/^[1-9][0-9]{0,9}$/.test(raw)) throw new BadRequest("pr must be a PR number");
  return Number(raw);
}

/**
 * The waits, in ms, between asks about a commit the run's branch doesn't show yet, 30 seconds in all (PBI 617). GitHub
 * can take a few seconds to show a commit that was just pushed, and a 400 is never retried.
 */
export const ON_BRANCH_WAITS_MS = [1_000, 2_000, 3_000, 4_000, 5_000, 5_000, 5_000, 5_000];

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Why `sha` isn't one of the run's own commits, or null when it is. With `wait`, a sha the branch doesn't show yet is
 * asked about again after each of ON_BRANCH_WAITS_MS before it's refused (PBI 617). A sha the branch shows is answered at
 * once. The run's row stays locked while it waits, which holds up the cell's lease renewal by 30 seconds at most, well
 * inside the renewal's 3 minutes of tolerance.
 */
async function notOwnCommit(deps: CellApiDeps, run: Run, sha: string, wait = false): Promise<string | null> {
  const repo = repoOf(run);
  const branch = runBranch({ branch: run.branch, externalId: run.external_id, runNumber: run.run_number });
  let onBranch = await deps.repoHost.onBranch(repo, branch, sha);
  for (const ms of wait ? ON_BRANCH_WAITS_MS : []) {
    if (onBranch) break;
    await (deps.sleep ?? realSleep)(ms);
    onBranch = await deps.repoHost.onBranch(repo, branch, sha);
  }
  if (!onBranch) return `${sha} isn't on ${branch}`;
  // The branch starts from main, so main's commits are its ancestors too. Only the branch's own commits pass, or a
  // cell could ask about main's green head instead of its own push.
  if (await deps.repoHost.onBranch(repo, BASE, sha)) return `${sha} is on ${BASE}, not only on ${branch}`;
  return null;
}

/**
 * The `sha` a cell asks about, which must be one of its branch's own commits, with the run's repo. With `wait`, a sha
 * the branch doesn't show yet is asked about again for up to 30 seconds first (PBI 617).
 */
async function ownCommit(deps: CellApiDeps, run: Run, query: URLSearchParams, wait = false): Promise<{ repo: string; sha: string }> {
  const sha = shaOf(query);
  const notOwn = await notOwnCommit(deps, run, sha, wait);
  if (notOwn) throw new BadRequest(notOwn);
  return { repo: repoOf(run), sha };
}

/**
 * The PR's URL, built from the run's repo, never taken from the cell, because the board links it from a public item.
 * A `prUrl` the cell sends must be that same URL.
 */
function prUrlFor(run: Run, prNumber: number, sent: unknown): string {
  if (!run.repo_url) throw new BadRequest("the run has no repo yet");
  const url = `${run.repo_url.replace(/\/$/, "")}/pull/${prNumber}`;
  if (sent !== undefined && sent !== null && sent !== url) throw new BadRequest(`prUrl must be ${url}`);
  return url;
}

/** PBI 634: the number of claims in a row of one run that may end on a failed push at one stage. The last sends the item to Failed. */
export const PUSH_FAILURES_TO_FAIL = 3;

/** PBI 634: how many of the run's latest claims, in a row, ended through attempt_failed at `stageId`. Any other end of
 *  a claim, or one at another stage, breaks the row. */
async function pushFailuresInARow(c: pg.PoolClient, run: { run_id: string; item_id: string }, stageId: string): Promise<number> {
  const ends = await c.query<{ event: string; stage: string | null; actor_id: string }>(
    `select payload->>'event' as event, payload->>'stageId' as stage, actor_id from event
     where item_id = $1 and kind = 'transition' and payload->>'from' = 'InProgress' order by at desc limit $2`,
    [run.item_id, PUSH_FAILURES_TO_FAIL]);
  let n = 0;
  for (const e of ends.rows) {
    if (e.event !== "attempt_failed" || e.stage !== stageId || e.actor_id !== run.run_id) break;
    n++;
  }
  return n;
}

function question(v: unknown, kind: "sign_off" | "needs_input"): string {
  const q = v as { kind?: unknown; body?: unknown } | undefined;
  oneOf(q?.kind, "question.kind", [kind]);
  return str(q?.body, "question.body");
}

/** A blocked question's base failure: the base commit, its failing tests, and the base branch, which PBI 260 re-queues on. */
function baseFailure(v: unknown): { sha: string; tests: string[]; base?: string } | null {
  const f = (v as { baseFailure?: unknown } | undefined)?.baseFailure as { sha?: unknown; tests?: unknown; base?: unknown } | undefined | null;
  return optional(f, () => {
    const base = optional(f!.base, (b) => str(b, "question.baseFailure.base"));
    return { sha: str(f!.sha, "question.baseFailure.sha"), tests: strings(f!.tests, "question.baseFailure.tests"), ...(base === null ? {} : { base }) };
  });
}

/** What's set over a running cell when it renews its lease: a pause of the factory or of its backlog, the kill switch, a restart being prepared, a drain, an operator's stop on its run. */
export type LeaseOverrides = { kill: boolean; pause: boolean; restart: boolean; stopRun: boolean;
  /** The factory drains (PBI 379). It ends the cell's claim at the next stage boundary, as a restart being prepared does. */
  drain?: boolean;
  /**
   * PBI 562: a break on main stands and the cell isn't a standing break's bug item's. It ends the cell's claim at the
   * next stage boundary, as a drain does, Specify's end before the sign-off included. `atCiStage` is the cell's open
   * attempt being Open PR's, address's or PR review's, each of which waits on CI that runs against the red main, so a
   * break stops it now instead.
   */
  mainRed?: boolean; atCiStage?: boolean;
  /**
   * PBI 711: the open factory PRs are at review_capacity and the cell's item isn't PR work, an item with an open
   * factory PR or one such an item depends on, nor a standing break's bug item. It ends the cell's claim at the next
   * stage boundary, as a drain does. PBI 735: an item in a slot lent by a PR item waiting on CI or a reviewer is exempt until its next
   * stage would be open-pr, and one whose loan the scheduler recalled hands back below review_capacity too.
   */
  reviewCapped?: boolean };

/**
 * What a lease renewal tells a running cell. `stop` cuts the cell's stage short now: a pause, the kill switch or an
 * operator's stop on its run. A restart being prepared doesn't (PBI 301): `restarting` tells the cell to finish the
 * stage it's in, start no further stage and end its claim at that stage boundary. Nor does a drain, which gives the
 * cell the same word (PBI 379). A stop outranks both.
 */
export function leaseAnswer(set: LeaseOverrides): { stop: boolean; restarting: boolean; mainRed: boolean } {
  const mainRed = set.mainRed === true;
  const stop = set.kill || set.pause || set.stopRun || (mainRed && set.atCiStage === true);
  return { stop, restarting: (set.restart || set.drain === true || mainRed || set.reviewCapped === true) && !stop, mainRed: mainRed && !stop };
}

/**
 * The lease route's reply. It names `restarting` only while a restart is being prepared, the factory drains or main is
 * red, and `mainRed` only for the last, so it's `{ ok, stop }` otherwise.
 */
const leaseReply = (a: { stop: boolean; restarting: boolean; mainRed: boolean }) =>
  ({ ok: true, stop: a.stop, ...(a.restarting ? { restarting: true } : {}), ...(a.mainRed ? { mainRed: true } : {}) });

/**
 * PBI 549: marks the run's current claim as one whose cell stopped and said so. expireLeases counts no cell death when
 * that claim's lease runs out, as it does under a pause or the kill switch. The mark names the lease generation, so the
 * next claim starts unmarked.
 */
async function markCellStopped(c: pg.PoolClient, run: Run): Promise<void> {
  await c.query("update run set cell_stopped_generation = $2 where id = $1", [run.run_id, run.generation]);
}

/**
 * Ends the claim of a cell that stopped under a restart being prepared (PBI 140), or that ended at a stage boundary
 * under a restart being prepared (PBI 301) or a drain (PBI 379): the item goes back to Queued at its run's next stage.
 * `boundary` is the latter: a stopped cell's claim ends only for a restart, since the stop came from a pause, the kill
 * switch or an operator, whose handling keeps the claim. The one lease_expired records why: `reason: "restart"` while
 * a restart is being prepared, which a later claim reads to resume a stopped attempt, and `drain: true` under a drain.
 */
async function endClaimForWrapUp(c: pg.PoolClient, run: Run, now: Date, boundary: boolean): Promise<boolean> {
  const set = await c.query<{ restart: boolean; drain: boolean; stop_run: boolean }>(
    `with o as (select scope, kind, target_id from override where cleared_at is null and (expires_at is null or expires_at > $1))
     select exists (select from o where scope = 'factory' and kind = 'restart') as restart,
            exists (select from o where scope = 'factory' and kind = 'drain') as drain,
            exists (select from o where scope = 'item' and target_id = $2 and kind = 'stop_run') as stop_run`,
    [now, run.item_id],
  );
  const { restart, drain, stop_run } = set.rows[0];
  // PBI 562: while main is red, a cell other than the bug item's ends its claim at a stage boundary, or once it
  // stopped at Open PR, address or PR review and pushed its work in progress. An operator's stop on its run keeps the claim, as above.
  const red = !stop_run && (await redFor(c, run.item_id));
  // PBI 711: at review capacity, a cell whose item has no open factory PR ends its claim at a stage boundary too.
  // PBI 735: so does one whose lent slot the scheduler took back.
  const back = boundary && !restart && !drain && !red ? await handBackFor(c, run.item_id) : null;
  if (!restart && !(boundary && drain) && !red && !back) return false;
  // Any attempt still started belongs to a cell that died before this one (PBI 239). The cell's own attempt is reported by now.
  await closeStartedAttempts(c, run.item_id, now);
  await transitionItem(c, run.item_id, "lease_expired", { actor: "agent", actorId: run.run_id },
    { reason: restart ? "restart" : drain && boundary ? "drain" : red ? "main_red" : back, ...(drain ? { drain: true } : {}) });
  return true;
}

/**
 * Why the item's cell hands back its claim at its next stage boundary, if it does. PBI 735: `loan_recalled` when the
 * slot it holds on loan was taken back for its lender. PBI 711: `review_capacity` when reviewCappedFor holds, save for
 * an item in a slot lent by a PR item that's still idle, which carries on until its next stage would be open-pr.
 */
async function handBackFor(c: pg.PoolClient, itemId: string): Promise<"loan_recalled" | "review_capacity" | null> {
  const loan = await loanOf(c, itemId);
  if (loan?.recalled) return "loan_recalled";
  const work = await prWork(c);
  if (!(await reviewCappedFor(c, itemId, work))) return null;
  if (!loan || !work.some((w) => w.id === loan.lender && w.pr && w.keeps)) return "review_capacity";
  const next = (await c.query<{ next_stage: string | null }>(
    "select next_stage from run where item_id = $1 and ended_at is null order by started_at desc limit 1", [itemId])).rows[0]?.next_stage;
  return next === "open-pr" ? "review_capacity" : null;
}

/**
 * PBI 711: the open factory PRs are at or over review_capacity, and the item is neither PR work (prWork: it has an
 * open factory PR, or one depends on it) nor the bug item of a standing break on main, which is claimed past every
 * brake (PBI 562), nor an item that counts as Start now, which is claimed past review_capacity (PBI 712), one that an
 * item marked Start now depends on included (PBI 1080).
 */
async function reviewCappedFor(c: pg.PoolClient, itemId: string, work?: Awaited<ReturnType<typeof prWork>>): Promise<boolean> {
  work ??= await prWork(c);
  if (work.some((w) => w.id === itemId)) return false;
  return (await c.query<{ capped: boolean }>(
    `${CLAIM_KEYS} select $2::int >= (select review_capacity from wip_policy limit 1)
       and not exists (select from main_break where cleared_at is null and bug_item_id = $1)
       and not exists (select from claim_key k where k.id = $1 and k.sn) as capped`,
    [itemId, work.filter((w) => w.pr).length],
  )).rows[0].capped;
}

/** PBI 562: a draining break on main stands and the item isn't the bug item of a standing break. */
async function redFor(c: pg.PoolClient, itemId: string): Promise<boolean> {
  return (await c.query<{ red: boolean }>(
    `select exists (select from main_break b where ${DRAINING_BREAK})
       and not exists (select from main_break where cleared_at is null and bug_item_id = $1) as red`,
    [itemId],
  )).rows[0].red;
}

/** What's set over a running cell now: the overrides a lease renewal answers with, and that a release reads too. */
async function overridesOver(deps: CellApiDeps, c: pg.PoolClient, run: Run, now: Date): Promise<LeaseOverrides> {
  // The kill switch is FACTORY_KILL=1 or a kill override (Task 13).
  if ((deps.killSwitch ?? (() => process.env.FACTORY_KILL === "1"))()) return { kill: true, pause: false, restart: false, stopRun: false };
  const r = await c.query<{ pause: boolean; kill: boolean; restart: boolean; drain: boolean; stop_run: boolean }>(
    `with o as (select scope, kind, target_id from override where cleared_at is null and (expires_at is null or expires_at > $3))
     select exists (select from o where (scope = 'factory' and kind = 'pause') or (scope = 'backlog' and target_id = $2 and kind = 'pause')) as pause,
            exists (select from o where scope = 'factory' and kind = 'kill') as kill,
            exists (select from o where scope = 'factory' and kind = 'restart') as restart,
            exists (select from o where scope = 'factory' and kind = 'drain') as drain,
            exists (select from o where scope = 'item' and target_id = $1 and kind = 'stop_run') as stop_run`,
    [run.item_id, run.source_id, now],
  );
  const set = r.rows[0];
  const mainRed = await redFor(c, run.item_id);
  const atCiStage = mainRed && (await c.query(
    "select 1 from stage_run where run_id = $1 and stage_id in ('open-pr', 'address', 'pr-review') and status = 'started' limit 1", [run.run_id])).rowCount === 1;
  const reviewCapped = (await handBackFor(c, run.item_id)) !== null;
  return { kill: set.kill, pause: set.pause, restart: set.restart, drain: set.drain, stopRun: set.stop_run, mainRed, atCiStage, reviewCapped };
}

/**
 * #941: the wait the first claim after a person answered PBI 234's pending-CI question takes up, so it reads CI on the
 * commit the question named instead of merging the base and waiting on a new CI run. It's the newest decided question
 * of the run, when that one named a wait at the stage the run resumes at, and no stage of the run has started since the
 * answer, so a later claim doesn't take it again. The 60-minute cap counts from the answer.
 */
async function answeredWait(c: pg.PoolClient, run: { run_id: string; item_id: string; started_at: Date; next_stage: string | null }) {
  const q = (await c.query<{ pending_ci: { stageId: string; sha: string; fixed?: Record<string, number>; seen?: Record<string, number>; unread?: true; rerun?: CarriedRerun; sessionAgain?: true; results?: CarriedResults } | null; answered_at: Date | null }>(
    `select q.pending_ci, q.answered_at from question q
     where q.item_id = $1 and q.decision is not null and q.asked_at >= $2
     order by q.answered_at desc nulls last limit 1`,
    [run.item_id, run.started_at],
  )).rows[0];
  const p = q?.pending_ci;
  if (!p || !q.answered_at || p.stageId !== run.next_stage) return null;
  const since = await c.query("select 1 from stage_run where run_id = $1 and started_at > $2 limit 1", [run.run_id, q.answered_at]);
  if (since.rowCount) return null;
  return { stageId: p.stageId, sha: p.sha, since: q.answered_at.toISOString(), ...(p.fixed ? { fixed: p.fixed } : {}), ...(p.seen ? { seen: p.seen } : {}),
    ...(p.unread ? { unread: true as const } : {}), ...(p.rerun ? { rerun: p.rerun } : {}),
    ...(p.sessionAgain === true ? { sessionAgain: true as const } : {}), ...(p.results ? { results: p.results } : {}) };
}

/**
 * #725: the wait on CI on its PR's head that this claim at address was dispatched past, the repo's pending-CI cap run
 * out with CI there still unfinished, as the scheduler recorded it on the claim's transition. The cell reads CI on that
 * head from when the wait began, so it asks the owner about the pending CI at once. It says `unread`: no addresser has
 * read the review yet, so once CI has finished the addresser is briefed on every trusted comment, a review summary
 * included, and the cell carries `unread` on through a ci_pending report or the pending-CI question. Null otherwise.
 */
async function headWaitOfClaim(c: pg.PoolClient, run: { item_id: string; next_stage: string | null }) {
  if (run.next_stage !== "address") return null;
  const w = (await c.query<{ head_wait: { sha?: unknown; since?: unknown } | null }>(
    `select payload->'headWait' as head_wait from event
     where item_id = $1 and kind = 'transition' and payload->>'event' = 'claimed' order by at desc, id desc limit 1`,
    [run.item_id],
  )).rows[0]?.head_wait;
  if (typeof w?.sha !== "string" || typeof w.since !== "string") return null;
  return { stageId: "address", sha: w.sha, since: w.since, seen: {} as Record<string, number>, unread: true as const };
}

/** #725: whether `sha` is the PR head the scheduler handed this claim at address past its wait on, as headWaitOfClaim. */
async function isHeadWaitOfClaim(c: pg.PoolClient, run: { item_id: string; next_stage: string | null }, sha: string): Promise<boolean> {
  return (await headWaitOfClaim(c, run))?.sha === sha;
}

const routes: Record<string, Route> = {
  "POST lease": async (deps, { c, run, now }) => {
    await renewLease(c, run.item_id, run.generation, now);
    return leaseReply(leaseAnswer(await overridesOver(deps, c, run, now)));
  },

  "POST github-token": async (deps, { run }) => deps.repoHost.cellToken(repoOf(run)),

  // #1166: the hold the run's installation keeps to, so a cell sends GitHub nothing while one stands. The holds other
  // processes saved were read before the transaction opened, as for every route.
  "GET rate-limit": async (deps) => {
    const scope = deps.rateLimits;
    return { hold: holdJson(scope ? scope.limits.limitReached(scope.installation) : null) };
  },

  // #1166: GitHub refused one of the cell's own requests for its rate limit. The hold it announced is kept by the cell
  // API's tracker and saved for the worker and the API, on this route's own transaction, and lasts at most
  // RATE_LIMIT_HOLD_MAX_MS from the report, since the cell isn't trusted. An answer that refuses nothing holds nothing.
  "POST rate-limit": async (deps, { c, body }) => {
    const scope = deps.rateLimits;
    const answer = rateLimitReportOf(body);
    if (!scope) return { hold: null };
    const now = scope.limits.now();
    const found = holdOf(scope.installation, answer, now);
    if (!found) return { hold: null };
    const max = new Date(now.getTime() + RATE_LIMIT_HOLD_MAX_MS);
    const hold = found.until > max ? { ...found, until: max } : found;
    scope.limits.keep(hold);
    await saveHold(c, hold);
    console.log(`rate limit: a cell was refused by GitHub on installation ${scope.installation}, so the factory sends it nothing until ${hold.until.toISOString()} (#1166)`);
    return { hold: holdJson(hold) };
  },

  "GET context": async (deps, { c, run }) => {
    const repo = repoOf(run);
    const item = await deps.backlogFor(run.source_id).getItem(run.external_id);
    const decided = await c.query<Decided>(
      // Only this run's questions: a run that criteria_changed started never sees the last run's decision (Run contract 7).
      // PBI 754: an answer to a base-fails question merges the base on the first claim after it only. Once a stage of
      // the run has started since the answer, that claim has merged, and a later claim leaves the branch on its base.
      `select decision, answer, answered_at,
              base_failure is not null and not exists (
                select from stage_run s where s.run_id = $3 and s.started_at > q.answered_at) as base_failure
       from question q where item_id = $1 and decision is not null and asked_at >= $2
       order by answered_at desc nulls last`,
      [run.item_id, run.started_at, run.run_id],
    );
    // PBI 358: an unlock newer than the last decision is what Specify must answer, so it gets the operator's reason in
    // place of the old sign-off's approve, and must change a feature file as it must after /changes.
    const unlocked = await c.query<{ reason: string; created_at: Date }>(
      `select reason, created_at from override where scope = 'item' and target_id = $1 and kind = $2 and created_at >= $3
       order by created_at desc, id desc limit 1`,
      [run.item_id, UNLOCK_KIND, run.started_at],
    );
    const decision = decisionOf(decided.rows, unlocked.rows[0]);
    const dod = await c.query<{ criterion_index: number; criterion: string; status: string; reason: string | null; checked_sha: string | null }>(
      `select criterion_index, criterion, status, reason, checked_sha from policy_result
       where run_id = $1 and file = 'dod' and at = (select max(at) from policy_result where run_id = $1 and file = 'dod')
       order by criterion_index`,
      [run.run_id],
    );
    const attempts = await c.query<{ stage_id: string; attempt: number }>(
      "select stage_id, max(attempt) as attempt from stage_run where run_id = $1 group by stage_id",
      [run.run_id],
    );
    // PBI 315: each head CI failed on in the run's earlier claims, oldest first, so the next claim neither reads CI on
    // it again nor charges an attempt for it. Any stage's row counts: open-pr, address and pr-review report the failure
    // they found on their failed attempt, which a claim ending before Green starts would otherwise lose.
    // #1292: a head a green row names, since Green's `started` report names the failure it was sent to fix, is marked
    // `green`, so the question counts only the failures Green tried. One the owner answered a question after, since its
    // failure was first recorded, is marked `answeredSince`, so a claim at green runs on the answer instead.
    const failed = await c.query<{ ci_failure: CiFailure; stage_id: string; at: Date }>(
      `select ci_failure, stage_id, coalesce(ended_at, started_at) as at from stage_run where run_id = $1 and ci_failure is not null
       order by started_at, attempt`,
      [run.run_id],
    );
    const answers = decided.rows.filter((r) => r.decision === "answer" && r.answered_at).map((r) => r.answered_at!.getTime());
    const failedCiHeads: (CiFailure & { green?: true; answeredSince?: true })[] = [];
    for (const r of failed.rows) {
      let f = failedCiHeads.find((g) => g.sha === r.ci_failure.sha);
      if (!f) {
        f = { ...r.ci_failure, ...(answers.some((t) => t > r.at.getTime()) ? { answeredSince: true as const } : {}) };
        failedCiHeads.push(f);
      }
      if (r.stage_id === "green") f.green = true;
    }
    // PBI 680: each gate run a passed attempt reported, oldest first, so a self-review claim after a hand-back can tell
    // its reviewer where the full suite passed at the commit under review.
    const gateRuns = (await c.query<{ gate_run: GateRun }>(
      "select gate_run from stage_run where run_id = $1 and gate_run is not null order by started_at, attempt",
      [run.run_id],
    )).rows.map((r) => r.gate_run);
    // #1075: the PR body's findings Open PR's or PR review's last attempt held, when it went back to Green on a line about
    // the branch or PR review went back to Open PR on lines about the body. Open PR's next brief holds them, even when a
    // new claim starts before Open PR runs again. An Open PR attempt that ended since, failed or passed, stored the ones
    // its brief held, or the ones its check found.
    const heldBodyFindings = (await c.query<{ body_findings: string[] | null }>(
      `select body_findings from stage_run where run_id = $1 and stage_id in ('open-pr', 'pr-review') and status in ('failed', 'passed')
       order by started_at desc, attempt desc limit 1`,
      [run.run_id],
    )).rows[0]?.body_findings ?? [];
    // #1202: what the factory last wrote the PR's description from: the newest attempt that wrote it, whatever its end.
    const prWrittenFrom = (await c.query<{ pr_written_from: CarriedPr }>(
      `select pr_written_from from stage_run where run_id = $1 and pr_written_from is not null
       order by coalesce(ended_at, started_at) desc, started_at desc, attempt desc limit 1`,
      [run.run_id],
    )).rows[0]?.pr_written_from ?? null;
    // PBI 140: when the next stage's last attempt was stopped, by a cell wrapping up for a restart or by the launcher,
    // the cell resumes it from the work in progress on the branch instead of starting the stage over. The factory also
    // closes as stopped, with a message starting LEASE_RAN_OUT, an attempt whose cell died (PBI 239, PBI 719). No stop
    // cut that one short and it may have pushed nothing, or a broken half-commit, so the next cell starts that stage
    // fresh, as it did when such an attempt stayed started. A lease-message attempt resumes only when the lease_expired
    // that ended its own claim, the first one at or after the attempt started, was a restart's: endClaimForWrapUp's, or
    // that of an older factory's wrap-up, which stopped the cells still running once it ran out (PBI 300 took that stop
    // away).
    // A later claim's lease_expired says nothing about this attempt: that cell may have opened no attempt at this stage.
    // event.at and stage_run.started_at both come from the database's clock, so they compare.
    // PBI 574: an attempt a withdrawal stopped, with ITEM_WITHDRAWN, is started fresh for the same reason: its cell was
    // fenced mid-attempt, not stopped at a boundary. PBI 583: so is one stopped with ITEM_TAKEN_OFF_BOARD.
    // PBI 423: an attempt a later push superseded, cancelling CI on its commit, was stopped with nothing left in
    // progress: the commit it waited on is pushed and the branch moved on. The next claim starts the stage afresh.
    // PBI 358: an attempt an unlock stopped worked against the scenarios the unlock threw away. Specify rewrote them and
    // the Product Owner signed them off again, so the next claim at that stage starts it afresh too.
    // PBI 515: an attempt that ended its claim while CI on the commit it pushed was still running left nothing in
    // progress either. The next claim goes on from that CI read instead, through ciWait, with the commit and when the
    // stage began waiting on it, so the pending-CI cap runs from then.
    // #1167: an attempt GitHub's rate limit stopped whose work didn't reach the branch has nothing there to resume, so
    // the next claim starts the stage afresh rather than tell its agent the work is on the branch.
    // #1320: so does one stopped while its push waited for the rate limit to reset, whose message starts PUSH_WAIT_STOPPED.
    const lastAt = (stageId: string | null) => c.query<{ attempt: number; status: string; message: string | null; restarted: boolean; superseded: boolean; unpushed: boolean; retry_carry: { tried: number; findings: string[] } | null; ci_wait: { sha: string; since: string; fixed: Record<string, number> | null; seen: Record<string, number> | null; unread: boolean | null; pr: CarriedPr | null; rerun: CarriedRerun | null; sessionAgain: boolean | null; results: CarriedResults | null } | null; answered_at: Date | null }>(
      `select s.attempt, s.status, s.message, s.retry_carry, s.answered_at,
         (select jsonb_build_object('sha', e.payload->>'sha', 'since', e.payload->>'since', 'fixed', e.payload->'fixed', 'seen', e.payload->'seen', 'unread', e.payload->'unread', 'pr', e.payload->'pr', 'rerun', e.payload->'rerun', 'sessionAgain', e.payload->'sessionAgain', 'results', e.payload->'results') from event e
           where e.item_id = $3 and e.kind = 'transition' and e.payload->>'event' = 'ci_pending'
             and e.payload->>'stageId' = s.stage_id and (e.payload->>'attempt')::int = s.attempt
           order by e.at desc limit 1) as ci_wait,
         coalesce((select e.payload->>'reason' = 'restart' from event e
                   where e.item_id = $3 and e.kind = 'transition' and e.payload->>'event' = 'lease_expired'
                     and e.at >= s.started_at
                   order by e.at limit 1), false) as restarted,
         exists (select from event e where e.item_id = $3 and e.kind = 'transition' and e.payload->>'event' = 'ci_superseded'
                   and e.payload->>'stageId' = s.stage_id and (e.payload->>'attempt')::int = s.attempt and e.at >= s.started_at) as superseded,
         exists (select from event e where e.item_id = $3 and e.kind = 'transition' and e.payload->>'event' = 'rate_limited'
                   and e.payload->>'stageId' = s.stage_id and (e.payload->>'attempt')::int = s.attempt and e.at >= s.started_at
                   and e.payload->>'pushed' = 'false') as unpushed
       from stage_run s where s.run_id = $1 and s.stage_id = $2 order by s.attempt desc limit 1`,
      [run.run_id, stageId, run.item_id],
    );
    const resumable = (x: { status: string; superseded: boolean; unpushed: boolean; message: string | null; restarted: boolean; ci_wait: unknown } | undefined) =>
      x?.status === "stopped" && !x.superseded && !x.unpushed && !x.ci_wait && x.message !== UNLOCK_STOPPED && x.message !== ITEM_WITHDRAWN && x.message !== ITEM_TAKEN_OFF_BOARD && !x.message?.startsWith(PUSH_WAIT_STOPPED) && (!saysLeaseRanOut(x.message) || x.restarted);
    const l = (await lastAt(run.next_stage)).rows[0];
    // #1102: every attempt of the run that started, for the answer a brief gets and the answer a CI wait names.
    const runAttempts: RunAttempt[] = (await c.query<{ stage_id: string; attempt: number; status: string; answered_at: Date | null; ci_pending: boolean; ci_pending_sha: string | null }>(
      `select s.stage_id, s.attempt, s.status, s.answered_at, p.at is not null as ci_pending, p.sha as ci_pending_sha
       from stage_run s
       left join lateral (select e.at, e.payload->>'sha' as sha from event e
                          where e.item_id = $2 and e.kind = 'transition' and e.payload->>'event' = 'ci_pending'
                            and e.payload->>'stageId' = s.stage_id and (e.payload->>'attempt')::int = s.attempt and e.at >= s.started_at
                          order by e.at desc limit 1) p on true
       where s.run_id = $1`,
      [run.run_id, run.item_id],
    )).rows.map((a) => ({ stageId: a.stage_id, attempt: a.attempt, status: a.status, answeredAt: a.answered_at?.toISOString() ?? null,
      ciPending: a.ci_pending, ciPendingSha: a.ci_pending_sha }));
    // Address's wait names the threads its addresser marked fixed, which the next claim resolves once CI passes, and the
    // threads its attempt read and left open, so the next claim answers a comment left since (#808).
    const ownWait = l?.status === "stopped" && l.ci_wait
      ? { stageId: run.next_stage, sha: l.ci_wait.sha, since: l.ci_wait.since, ...(l.ci_wait.fixed ? { fixed: l.ci_wait.fixed } : {}),
        ...(l.ci_wait.seen ? { seen: l.ci_wait.seen } : {}), ...(l.ci_wait.unread === true ? { unread: true as const } : {}),
        ...(l.ci_wait.pr ? { pr: l.ci_wait.pr } : {}),
        ...(l.ci_wait.rerun ? { rerun: l.ci_wait.rerun } : {}),
        ...(l.ci_wait.sessionAgain === true ? { sessionAgain: true as const } : {}),
        ...(l.ci_wait.results ? { results: l.ci_wait.results } : {}) } : await answeredWait(c, run);
    // #725: a claim dispatched past its wait on another commit than its own wait names, as after a push while the item
    // waited, takes up the wait on that head, so its cell asks the owner now instead of beginning a wait there. What the
    // earlier attempt fixed and read still stands. A re-run it asked for was of the old commit's checks, so it goes.
    const headWait = await headWaitOfClaim(c, run);
    const pendingWait = !ownWait ? headWait : !headWait || headWait.sha === ownWait.sha ? ownWait
      : { ...ownWait, sha: headWait.sha, since: headWait.since, rerun: undefined };
    // #1102: the answer an attempt that stopped on the waited commit was briefed with, so the claim that takes the wait
    // up and passes counts it used, as answerForBrief does. Found by commit, so it holds both for a wait a CI-only claim
    // handed on and for one taken up again after the answer to the pending-CI question.
    // #725: a wait moved to a newer head still goes by the commit its attempt stopped on.
    const answerOf = ownWait ?? headWait;
    const waitAnswer = answerOf ? waitAnsweredAt(runAttempts, answerOf.stageId!, answerOf.sha) : undefined;
    const ciWait = pendingWait && waitAnswer ? { ...pendingWait, answeredAt: waitAnswer } : pendingWait;
    // #1150: a claim handed a CI wait reads CI on that commit, so it resumes no attempt: after the answer to a pending-CI
    // question a failed read asked, the stage's last attempt is stopped, and its work is the pushed commit.
    let resume: { stageId: string | null; attempt: number } | null = resumable(l) && !ciWait ? { stageId: run.next_stage, attempt: l.attempt } : null;
    // PBI 562: pr-review runs while the run is still at open-pr or address, so a pr-review attempt a red main stopped
    // leaves the run there. When the run's last attempt is that one, pr-review's addresser carries on from its work.
    if (!resume && !ciWait && (run.next_stage === "open-pr" || run.next_stage === "address")) {
      const newest = await c.query<{ stage_id: string }>(
        "select stage_id from stage_run where run_id = $1 and stage_id <> 'merge' order by started_at desc, attempt desc limit 1", [run.run_id]);
      const p = newest.rows[0]?.stage_id === "pr-review" ? (await lastAt("pr-review")).rows[0] : undefined;
      if (resumable(p)) resume = { stageId: "pr-review", attempt: p!.attempt };
    }
    // PBI 393: when the next stage's last attempt failed and its cell ended the claim at that attempt boundary, under a
    // drain or a restart being prepared, the next claim spends only the stage's retries left and briefs its first
    // attempt with that attempt's findings, as a retry within one claim would.
    let retry: { stageId: string | null; tried: number; findings: string[]; unread?: true } | null =
      (l?.status === "failed" || l?.status === "stopped") && l.retry_carry ? { stageId: run.next_stage, ...l.retry_carry } : null;
    // A pass back to green from open-pr, pr-review or address runs while the run is still at that stage, so its carry
    // is green's, or pr-review's own: the run's last attempt, at any stage but a claim's base merge, when that was green's and it failed
    // with a carry. The next claim goes back to green, through failedCiHeads or on the carry itself, and spends it there.
    // PBI 840: a pr-review attempt that went back before its review keeps the note it left unread as its carry, and the
    // run stays at pr-review. Green reads the note in that pass, so a failed Green attempt since hands on its own carry.
    if ((!retry || run.next_stage === "pr-review") && run.next_stage !== null && BACK_TO_GREEN_FROM.has(run.next_stage)) {
      const latest = await c.query<{ stage_id: string; status: string; retry_carry: { tried: number; findings: string[] } | null }>(
        `select stage_id, status, retry_carry from stage_run where run_id = $1 and stage_id <> 'merge'
         order by started_at desc, attempt desc limit 1`,
        [run.run_id],
      );
      const g = latest.rows[0];
      if (g?.stage_id === "green" && g.status === "failed" && g.retry_carry) retry = { stageId: "green", ...g.retry_carry };
      // PBI 365: pr-review runs while the run is still at open-pr or address too, so a feature change request it raised
      // and the Product Owner turned down leaves the note on pr-review's attempt. The next claim's pr-review reads it.
      if (g?.stage_id === "pr-review" && g.status === "failed" && g.retry_carry) retry = { stageId: "pr-review", ...g.retry_carry };
    }
    // #1102: a question a stage after Specify asked, since the run's sign-off, and a person's answer to it (the poller's
    // own answers leave answered_by null), for the brief of the claim's next agent that can change the branch, until an attempt briefed with it passes, itself or through the claim that takes over its CI wait. Of two
    // unused answers, only the newer.
    const answered = answerForBrief(
      (await c.query<{ kind: string; body: string; asked_at: Date; answer: string; answered_at: Date }>(
        `select kind, body, asked_at, answer, answered_at from question
         where item_id = $1 and answer is not null and answered_at is not null and answered_by is not null
           and asked_at >= coalesce((select signed_off_at from run where id = $3), $2)`,
        [run.item_id, run.started_at, run.run_id],
      )).rows.map((q) => ({ kind: q.kind, body: q.body, askedAt: q.asked_at.toISOString(), answer: q.answer, answeredAt: q.answered_at.toISOString() })),
      // Every attempt, since the one that takes over a briefed attempt's CI wait and passes carries no answeredAt.
      runAttempts,
    );
    // #1073: a merge check that failed twice sent the item back to Queued at green. Green's first attempt in the next
    // claim is briefed with the failure, until a Green attempt has started since.
    if (!retry && run.next_stage === "green") {
      const failed = await c.query<{ findings: string[] }>(
        `select e.payload->'findings' as findings from event e
         where e.item_id = $1 and e.kind = 'transition' and e.payload->>'event' = 'changes_requested'
           and e.payload->'cause'->>'kind' = 'merge_check_failed'
           and not exists (select from stage_run s where s.run_id = $2 and s.stage_id = 'green' and s.started_at >= e.at)
         order by e.at desc limit 1`,
        [run.item_id, run.run_id],
      );
      const findings = failed.rows[0]?.findings;
      if (Array.isArray(findings) && findings.length) retry = { stageId: "green", tried: 0, findings };
    }
    // PBI 840: a feature change request a claim's base merge asked and the Product Owner turned down leaves the note on
    // the `merge` attempt. The stage the merge came before gets it, until an attempt at any stage has started since the
    // decision. A Green attempt between the merge and the decision, which sent a held request, never read it. When the
    // claim carries findings already, the note goes in front of them, and the tries they spent stay spent. At address and
    // pr-review, whose agents run before a pass back to Green or a PR review whose findings the claim carries, it goes
    // beside them as `mergeNote`, for that stage's agent.
    let mergeNote: string[] | null = null;
    if (run.next_stage !== null) {
      const noted = (await c.query<{ retry_carry: { tried: number; findings: string[] } }>(
        `select m.retry_carry from stage_run m where m.run_id = $1 and m.stage_id = 'merge' and m.retry_carry is not null
           and not exists (select from stage_run s where s.run_id = m.run_id and s.stage_id <> 'merge'
             and s.started_at > greatest(m.started_at, (select max(e.at) from event e where e.item_id = $2 and e.kind = 'decision'
               and e.payload->>'about' = 'feature_change' and e.payload->>'kind' = 'changes' and e.payload->>'byMerge' = 'true')))
         order by m.started_at desc, m.attempt desc limit 1`,
        [run.run_id, run.item_id],
      )).rows[0]?.retry_carry;
      if (noted && retry && retry.stageId !== run.next_stage && (run.next_stage === "address" || run.next_stage === "pr-review")) mergeNote = noted.findings;
      else if (noted) retry = retry ? { ...retry, findings: [...noted.findings, ...retry.findings] } : { stageId: run.next_stage, ...noted };
      // Green's findings beside a CI wait are ones its agent has read, so the note is marked as unread for it to run on.
      if (noted && retry?.stageId === "green" && ciWait?.stageId === "green") retry.unread = true;
      // PBI 840: when the run's last attempt is Open PR's, the note that waited for the PR review after it is still unread,
      // however that attempt ended. It goes beside `retry`, so Open PR's own findings and tries stay its own.
      const held = (await c.query<{ unread_note: string[] | null }>(
        `select unread_note from stage_run where run_id = $1 and stage_id <> 'merge'
         order by started_at desc, attempt desc limit 1`, [run.run_id])).rows[0]?.unread_note;
      if (held) mergeNote = [...new Set([...(mergeNote ?? []), ...held])];
    }
    // PBI 840: the request a merge recorded before its push, not yet sent. One made under another lock no longer holds.
    const recorded = (await c.query<{ merge_request: MergeRequest & { lockSha: string } }>(
      `select merge_request from stage_run where run_id = $1 and stage_id = 'merge' and merge_request is not null
       order by started_at desc, attempt desc limit 1`, [run.run_id])).rows[0]?.merge_request;
    const mergeRequest = recorded && recorded.lockSha === run.features_lock_sha ? { head: recorded.head, files: recorded.files } : null;
    let trustedComments: ReviewComment[] = [];
    // Each open thread's comment count at the claim, every author's. Before it resolves a thread it answered, address
    // reads the threads again and leaves open one that gained a comment it never read (PBI 258).
    let threadCommentCounts: Record<string, number> = {};
    // The allowlist's logins, as it stores them. Address keeps only their comments below, and the PR review stage keeps a
    // trusted person's reply inside one of the factory's own threads (PBI 328).
    const users = await c.query<{ github_login: string }>(`select github_login from "user" where github_login is not null order by github_login`);
    const trustedLogins = users.rows.map((u) => u.github_login);
    // Run contract 10: only comments by allowlisted users or the App's own bot reach an address run's brief. A thread the
    // factory's own review opened belongs to the PR review stage, so none of it does, a person's reply included (PBI 130).
    if (run.next_stage === "address" && run.pr_number !== null) {
      const trusted = new Set(trustedLogins.map(loginKey));
      if (run.trusted_bot) trusted.add(botKey(run.trusted_bot));
      const all = await deps.repoHost.openReviewComments(repo, run.pr_number);
      for (const x of all) if (x.path !== null) threadCommentCounts[x.threadId] = (threadCommentCounts[x.threadId] ?? 0) + 1;
      trustedComments = withoutFactoryThreads(all, run.trusted_bot).filter((x) => trusted.has(loginKey(x.author)));
    }
    const redMainChecks = (await c.query<{ failed_checks: FailedCheck[] }>(
      "select failed_checks from main_break where bug_item_id = $1 order by at desc, id desc limit 1", [run.item_id],
    )).rows[0]?.failed_checks;
    return {
      externalId: run.external_id, title: item?.title ?? run.title, acceptanceCriteria: item?.acceptanceCriteria ?? [],
      nextStage: run.next_stage,
      decision,
      lockSha: run.features_lock_sha, lockedFiles: run.locked_files ?? [], prNumber: run.pr_number, repo,
      base: BASE,
      branch: runBranch({ branch: run.branch, externalId: run.external_id, runNumber: run.run_number }),
      configSha: run.config_sha, sopVersion: run.sop_version,
      dodVerdicts: dod.rows.map((v) => ({ index: v.criterion_index, criterion: v.criterion, status: v.status, reason: v.reason ?? "" })),
      dodCheckedSha: dod.rows[0]?.checked_sha ?? null,
      scenarioNotes: run.scenario_notes ?? [],
      trustedComments,
      threadCommentCounts,
      trustedBot: run.trusted_bot,
      trustedLogins,
      stageAttempts: Object.fromEntries(attempts.rows.map((r) => [r.stage_id, r.attempt])),
      failedCiHeads,
      gateRuns,
      ...(heldBodyFindings.length ? { heldBodyFindings } : {}),
      ...(prWrittenFrom ? { prWrittenFrom } : {}),
      // PBI 319: the effort setting as it is now. The cell asks for its context once, as it starts, and passes this
      // effort on every agent call until it ends, so a later change reaches only cells that start after it.
      effort: await currentEffort(c),
      // #1404: the coding model setting as it is now, read once as the cell starts, as the effort is: null while none is
      // set, and the cell then names its SOP's `models.coding`.
      codingModel: await currentCodingModel(c),
      resume,
      retry,
      ...(mergeNote ? { mergeNote } : {}),
      ...(mergeRequest ? { mergeRequest } : {}),
      ...(ciWait ? { ciWait } : {}),
      ...(answered ? { answered } : {}),
      // #638: the item's body as the board holds it now. Its "## Changes the factory's rules" section gives the After
      // texts Green's and the PR addresser's briefs carry as owner-approved, and self-review checks the branch for
      // (src/cell/approved-text.ts). The poller ends a run whose section was edited only on its next poll, so a body
      // whose section isn't the one the owner last approved isn't handed over, as rulesEdited compares them. Absent
      // then, and for an empty body.
      ...(item?.body && await rulesApproved(c, run.item_id, item.body) ? { itemBody: item.body } : {}),
      // PBI 564: the run's item is the bug item of a break that still stands, so the cell skips the base check.
      fixesBreak: (await c.query("select 1 from main_break where cleared_at is null and bug_item_id = $1 limit 1", [run.item_id])).rowCount === 1,
      // #996: a red main's bug item's failed checks, which every stage's brief holds in the item's data. Its newest
      // break's, cleared or not: a cleared break's bug item stays open until its own change merges. A bug item a person
      // filed has no main_break row, so none, whatever its body says.
      ...(redMainChecks?.length ? { redMainChecks } : {}),
    };
  },

  "POST policy-results": async (_deps, { c, run, body }) => {
    const file = oneOf(body.file, "file", ["pr-review", "dod"] as const);
    const source = oneOf(body.source, "source", ["repo", "default"] as const);
    const stageId = str(body.stageId, "stageId");
    const attempt = int(body.attempt, "attempt");
    const checkedSha = str(body.checkedSha, "checkedSha");
    if (!Array.isArray(body.verdicts)) throw new BadRequest("verdicts must be a list");
    // `person` belongs to dod.md only (Run contract 11), so a cell can't turn a pr-review fail into a checklist line.
    const statuses = file === "dod" ? (["passed", "failed", "person"] as const) : (["passed", "failed"] as const);
    const verdicts = body.verdicts.map((v: { index?: unknown; criterion?: unknown; status?: unknown; reason?: unknown }) => ({
      index: int(v?.index, "verdict.index"), criterion: str(v?.criterion, "verdict.criterion"),
      status: oneOf(v?.status, "verdict.status", statuses), reason: typeof v?.reason === "string" ? v.reason : "",
    }));
    for (const v of verdicts) {
      await c.query(
        `insert into policy_result (item_id, run_id, file, source, stage_id, attempt, checked_sha, criterion_index, criterion, status, reason)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [run.item_id, run.run_id, file, source, stageId, attempt, checkedSha, v.index, v.criterion, v.status, v.reason],
      );
    }
    return { ok: true };
  },

  // Run contract 10, PBI 191: recording the PR starts the review clock, so a trusted review left while the factory's
  // PR review runs still counts once the item is InReview. A retried open-pr attempt records it again, keeping the clock.
  "POST pr": async (_deps, { c, run, body, now }) => {
    const prNumber = int(body.prNumber, "prNumber");
    // #701: open-pr reads CI before its PR is open, and CI that runs only on `pull_request` starts once it is. So the
    // time a commit with no checks reads as pending counts again from when the run's PR is first recorded.
    if (run.pr_number === null) await c.query("update check_watch set first_asked_at = $2 where run_id = $1", [run.run_id, now]);
    await c.query("update run set pr_number = $2, pr_url = $3, reviews_seen_at = coalesce(reviews_seen_at, $4) where id = $1", [
      run.run_id, prNumber, prUrlFor(run, prNumber, body.prUrl), now,
    ]);
    return { ok: true };
  },

  "GET checks": async (deps, { c, run, query, now }) => {
    // PBI 617: the cell asks about a commit it has just pushed, which GitHub can take a few seconds to show on the branch.
    const { repo, sha } = await ownCommit(deps, run, query, true);
    const watch = await c.query<{ first_asked_at: Date }>(
      `insert into check_watch (run_id, sha, first_asked_at) values ($1, $2, $3)
       on conflict (run_id, sha) do update set sha = excluded.sha returning first_asked_at`,
      [run.run_id, sha, now],
    );
    // #725: a claim at address the scheduler handed past its wait on the PR's head reads that head by the scheduler's own
    // rule, so a pending commit status, an unfinished check suite or a required check that hasn't reported keeps it
    // pending, and past the cap the cell asks the owner about it.
    const answered = run.next_stage === "address" ? await answeredOnHead(c, run.item_id, sha) : [];
    const headWait = await isHeadWaitOfClaim(c, run, sha);
    const unfinished = headWait || answered.length ? await unfinishedOnHead(deps.repoHost, repo, sha, run.pr_number, answered) : [];
    if (headWait && unfinished.length) return { status: "pending", failedChecks: [] };
    const status = await deps.repoHost.checksOnSha(repo, sha);
    // #725: a commit with no check run reads pending while any commit status is on it, and none otherwise. When a person
    // answered the pending-CI question about it and nothing they weren't asked about is unfinished, the claim goes on as
    // after a pass, or it would ask again whatever they answered.
    if (answered.length && !unfinished.length && (status === "pending" || status === "none")) return { status: "success", failedChecks: [] };
    // Run contract 6: a sha with no checks at all is `none` only once 10 minutes have passed since it was first asked about.
    if (status === "none" && now.getTime() - watch.rows[0].first_asked_at.getTime() < NONE_AFTER_MS) return { status: "pending", failedChecks: [] };
    // PBI 232: why CI failed, read here on the control plane's token, so the cell needs no GitHub access to learn it.
    // The detail is extra: an error reading it still answers the failure, and the finding falls back to "CI failed on <sha>".
    if (status !== "failure") return { status, failedChecks: [] };
    try {
      return { status, failedChecks: await deps.repoHost.failedChecksOnSha(repo, sha) };
    } catch (e) {
      console.error(`checks: reading why CI failed on ${sha} in ${repo} failed:`, e);
      return { status, failedChecks: [] };
    }
  },

  // PBI 234: the names of the checks still pending on one of the run's own commits, for the question a cell asks when
  // CI stays pending past the repo's `ci_pending_minutes`.
  // #725: on the head a claim was handed past its wait on, they are unfinishedOnHead's names, a required check that
  // never reported included, so the question names what holds the head.
  "GET pending-checks": async (deps, { c, run, query }) => {
    const { repo, sha } = await ownCommit(deps, run, query);
    if (await isHeadWaitOfClaim(c, run, sha)) {
      const names = await unfinishedOnHead(deps.repoHost, repo, sha, run.pr_number, await answeredOnHead(c, run.item_id, sha));
      return { checks: [...new Set(names)] };
    }
    return { checks: await deps.repoHost.pendingChecksOnSha(repo, sha) };
  },

  // PBI 229: the checks CI named on one of the run's own commits, for a dod.md line's `ci:` check. A commit the cell
  // hasn't pushed, or one of main's, gets null, as a commit CI hasn't reported on does, so its line's command runs.
  // PBI 292: with `on=base`, the checks on a commit of the base instead, and null for any other commit, so a cell can
  // tell a CI failure the base shares from the item's own.
  "GET ci-checks": async (deps, { run, query }) => {
    const sha = shaOf(query);
    const on = query.get("on");
    if (on !== null && on !== "base") throw new BadRequest("on must be base");
    const refused = on === "base" ? !(await deps.repoHost.onBranch(repoOf(run), BASE, sha)) : await notOwnCommit(deps, run, sha);
    if (refused) return { checks: null };
    return { checks: await deps.repoHost.ciChecksOnSha(repoOf(run), sha) };
  },

  // PBI 838: the title and body of the run's own PR, read on the control plane's token, for the PR reviewer's brief.
  // The cell has no gh. Any other PR is turned down before the repo host is asked, and GitHub failing answers 503.
  "GET pr-text": async (deps, { run, query }) => {
    const pr = prTextNumber(query);
    if (run.pr_number === null) throw new BadRequest("the run has no PR");
    if (pr !== run.pr_number) throw new BadRequest(`PR ${pr} isn't this run's PR`);
    const { title, body } = await deps.repoHost.prText(repoOf(run), pr);
    return { title, body };
  },

  // PBI 233: re-runs the named checks that failed on one of the run's own commits, once, before the cell charges a red
  // CI to an attempt. A host that can't re-run, or refuses to, answers an error, and the cell charges the failure as it stands.
  // The re-run is recorded by run and sha, so a second one on the same commit is refused even from a cell that resumed
  // the run after a restart. A call the host refuses outright rolls the record back with the transaction: nothing was
  // re-run. Once any check was re-run the record stays, keeping only the checks that were, and the answer names the
  // checks the host refused, with why, so the cell charges those as they stand and waits only on the rest.
  "POST rerun-checks": async (deps, { c, run, body, now }) => {
    const { repo, sha } = await ownCommit(deps, run, new URLSearchParams({ sha: str(body.sha, "sha") }));
    const checks = strings(body.checks, "checks");
    if (!checks.length || checks.some((x) => x === "")) throw new BadRequest("checks must name at least one check");
    if (!deps.repoHost.rerunChecksOnSha) throw new BadRequest("the repo host can't re-run checks");
    const recorded = await c.query(
      "insert into ci_rerun (run_id, sha, checks, requested_at) values ($1, $2, $3, $4) on conflict (run_id, sha) do nothing",
      [run.run_id, sha, checks, now],
    );
    if (recorded.rowCount === 0) throw new BadRequest(`the checks on ${sha} were already re-run once`);
    // PBI 420: one log line per check the host refused, so an operator sees why without the cell's note.
    const logRefused = (list: { check: string; reason: string }[]) => {
      for (const r of list) console.error(`cell API: the repo host refused to re-run the check "${r.check}" on ${sha} for run ${run.run_id}: ${r.reason}`);
    };
    const { rerun, refused } = await deps.repoHost.rerunChecksOnSha(repo, sha, checks).catch((e: unknown) => {
      // The host re-ran nothing. A 400 rolls the record back and hands the cell the host's reason for its note.
      // A GitHub 5xx keeps its 503, and GitHub's rate limit its 503 naming the reset (#826).
      if (githubFailed(e) || rateLimited(e)) throw e;
      if (e instanceof RerunRefused) logRefused(e.refused);
      throw new BadRequest(`the repo host re-ran none of the checks: ${e instanceof Error ? e.message : String(e)}`);
    });
    logRefused(refused);
    if (refused.length) await c.query("update ci_rerun set checks = $3 where run_id = $1 and sha = $2", [run.run_id, sha, rerun]);
    return { ok: true, rerun, refused };
  },

  // #1065: checks that failed on one of the run's own commits passed when they were re-run, so each test their first
  // runs named is filed as flaky in the item's repo, or commented on in the open flaky issue naming it. The body is the
  // commit and its re-runs, `{ sha, reruns: [{ check, firstRunUrl, tests }] }`, sent together so a test several checks
  // name is one occurrence. Each check must read as passed on the commit, the factory must have re-run it there (the
  // `ci_rerun` ledger names it), and its re-run's URL is the one the repo host lists for it, not the cell's. Each check
  // run is filed once at most, so a cell that sends the same re-runs again files nothing (src/control/flaky-filing.ts).
  // At most MAX_FLAKY_TESTS tests of each check run are filed, and each test past them answers an error saying so.
  "POST flaky": async (deps, { c, run, body }) => {
    const { repo, sha } = await ownCommit(deps, run, new URLSearchParams({ sha: str(body.sha, "sha") }));
    if (!Array.isArray(body.reruns) || !body.reruns.length || body.reruns.length > 50) throw new BadRequest("reruns must be 1 to 50 re-runs, each { check, firstRunUrl?, tests }");
    if (!deps.flakyTracker) throw new BadRequest("the control plane files no flaky-test issues");
    const ledger = (await c.query<{ checks: string[] }>("select checks from ci_rerun where run_id = $1 and sha = $2", [run.run_id, sha])).rows[0];
    const listedAll = await deps.repoHost.ciChecksOnSha(repo, sha) ?? [];
    const over: { test: string; error: string }[] = [];
    const reruns: FlakyRerun[] = [];
    for (const raw of body.reruns as Record<string, unknown>[]) {
      const r = raw && typeof raw === "object" ? raw : {};
      const check = str(r.check, "check");
      const named = [...new Set(strings(r.tests, "tests").filter((t) => t.trim() !== "").map((t) => cut(t)!))];
      const tests = named.slice(0, MAX_FLAKY_TESTS);
      for (const test of named.slice(MAX_FLAKY_TESTS)) over.push({ test, error: `the factory files at most ${MAX_FLAKY_TESTS} tests per check run, and the check "${check}" named ${named.length}` });
      const firstRunUrl = typeof r.firstRunUrl === "string" ? r.firstRunUrl : "";
      if (firstRunUrl && !/^https:\/\/\S{1,2000}$/.test(firstRunUrl)) throw new BadRequest("firstRunUrl must be an https URL");
      if (!ledger?.checks.includes(check)) throw new BadRequest(`the check "${check}" wasn't re-run on ${sha}`);
      const listed = listedAll.filter((x) => x.name === check);
      if (!listed.length || listed.some((x) => x.conclusion !== "success")) throw new BadRequest(`the check "${check}" hasn't passed on ${sha}`);
      reruns.push({ check, sha, firstRunUrl, rerunUrl: listed.find((x) => x.url)?.url ?? "", tests });
    }
    // One filing at a time per repo, so two runs that hit the same flake don't both find no open issue and file one each.
    await c.query("select pg_advisory_xact_lock(1065, hashtext($1))", [repo]);
    // A test past the cap of one check that another check names within its own is filed with that one.
    const dropped = [...new Map(over.filter((o) => !reruns.some((r) => r.tests.includes(o.test))).map((o) => [o.test, o])).values()];
    const outcomes = [...await fileFlaky(deps.flakyTracker, repo, `#${run.external_id}`, reruns), ...dropped];
    const checks = reruns.map((r) => `"${r.check}"`).join(", ");
    for (const o of outcomes) {
      if ("error" in o) console.error(`cell API: the flaky issue for the test "${o.test}" of ${checks} on ${sha} couldn't be filed in ${repo} for run ${run.run_id}: ${o.error}`);
      else if (o.action !== "already") console.log(`cell API: ${o.action === "filed" ? "filed" : "commented on"} flaky issue #${o.issue} in ${repo} for the test "${o.test}" of ${checks} on ${sha}, for run ${run.run_id}`);
    }
    return { outcomes };
  },

  "POST stage": async (deps, { c, run, body, now }) => {
    const stageId = str(body.stageId, "stageId");
    const attempt = int(body.attempt, "attempt");
    // `stopped` is an attempt a stop cut short (PBI 140). It counts against none of the stage's retries.
    const status = oneOf(body.status, "status", ["started", "passed", "failed", "stopped"] as const);
    const num = (v: unknown) => (typeof v === "number" ? v : null);
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    // PBI 190: the PR reviewer's restates in this attempt, each a round and why its answer couldn't be read.
    const restates = body.restates === undefined ? null : Array.isArray(body.restates)
      && body.restates.every((r) => Number.isInteger(r?.round) && typeof r?.reason === "string")
      ? JSON.stringify(body.restates.map((r: { round: number; reason: string }) => ({ round: r.round, reason: cut(r.reason) })))
      : (() => { throw new BadRequest("restates must be a list of { round, reason }"); })();
    const ciFailure = body.ciFailure === undefined ? null : JSON.stringify(ciFailureOf(body.ciFailure, run.repo_url));
    // PBI 393: a failed attempt that ends its claim at the attempt boundary hands the next claim its tries and findings.
    // PBI 680: only a passed attempt's gate run counts. A malformed one is turned down on a passed report.
    const kept = keptGateRun(status, body.gateRun);
    const gateRun = kept === null ? null : JSON.stringify(kept);
    // PBI 515: read before anything is written, so a malformed one changes nothing.
    const ciPending = status === "stopped" && body.ciPending !== undefined ? ciPendingOf(body.ciPending, now) : null;
    const ciCap = ciPending === null ? undefined : await pinnedCiCapMinutes(deps, run);
    // #1167: read before anything is written too, so a malformed reset changes nothing.
    const rateLimitedUntil = status === "stopped" && body.rateLimitedUntil !== undefined ? rateLimitResetOf(body.rateLimitedUntil, now) : null;
    if (body.workPushed !== undefined && typeof body.workPushed !== "boolean") throw new BadRequest("workPushed must be true or false");
    const workPushed = body.workPushed !== false;
    // #1150: a stopped attempt whose last read of CI failed past the cap is followed by the cell's `blocked` with the
    // pending-CI question, so its report keeps the claim for that question, under a restart or a red main too.
    if (body.questionFollows !== undefined && body.questionFollows !== true) throw new BadRequest("questionFollows must be true when given");
    const questionFollows = status === "stopped" && body.questionFollows === true;
    // PBI 550: a stopped attempt that ends its claim while CI runs hands its stage's budget on the same way, so Green's
    // tries hold across the claims its gate on CI spans.
    // PBI 840: so does one stopped before its PR review by a pending-CI question, a later push or GitHub's rate limit,
    // whose findings no agent has read.
    const carries = status === "failed" || ciPending !== null || questionFollows || rateLimitedUntil !== null
      || (status === "stopped" && body.supersededBy !== undefined);
    const retryCarry = body.retryCarry === undefined || !carries ? null : JSON.stringify(retryCarryOf(body.retryCarry));
    // #1075: a failed Open PR or PR review attempt's PR body findings, held for Open PR's next brief.
    const bodyFindings = body.bodyFindings === undefined || status !== "failed" || (stageId !== "open-pr" && stageId !== "pr-review") ? null
      : Array.isArray(body.bodyFindings) && body.bodyFindings.every((f: unknown) => typeof f === "string")
        ? JSON.stringify(body.bodyFindings)
        : (() => { throw new BadRequest("bodyFindings must be a list of strings"); })();
    // #1202: what an attempt that wrote the PR's description wrote it from, read before anything is written.
    const prWrittenFrom = body.prWrittenFrom === undefined || status === "started" ? null : JSON.stringify(carriedPrOf(body.prWrittenFrom, "prWrittenFrom"));
    // PBI 840: a merge's feature change request, read before anything is written.
    const mergeRequest = body.mergeRequest === undefined ? null : JSON.stringify(await mergeRequestOf(deps, run, stageId, body.mergeRequest));
    // PBI 319: every attempt names the model and the effort its calls ran at, so a report without either is turned down.
    const model = text(body.model);
    if (model === null || model.trim() === "") throw new BadRequest("model must name the attempt's model");
    if (!isEffort(body.effort)) throw new BadRequest(`effort must be one of ${EFFORTS.join(", ")}`);
    // #545: how an address attempt's addresser ended, read before anything is written, so a malformed one changes nothing.
    if (body.finished !== undefined && typeof body.finished !== "boolean") throw new BadRequest("finished must be true or false");
    const finished = body.finished === undefined ? null : body.finished;
    const deniedTools = body.deniedTools === undefined ? null : JSON.stringify(deniedToolsOf(body.deniedTools));
    const redEvidence = body.redEvidence === undefined ? null : JSON.stringify(redEvidenceOf(body.redEvidence));
    // #1292: read before anything is written, so a malformed list changes nothing.
    const briefed = briefedFindingsOf(status, body.briefedFindings);
    const unreadNote = unreadNoteOf(status, stageId, body.unreadNote);
    const values = [run.run_id, stageId, attempt, status, model, num(body.tokensIn), num(body.tokensOut), num(body.costUsd),
      text(body.transcriptRef), text(body.reportRef), status === "started" ? null : now, cut(text(body.message)), restates, ciFailure, retryCarry,
      body.effort, gateRun,
      // #756: a failed attempt is never stored without a reason. A failed report that gives none gets the fallback.
      storedFailureReason(status, body.failureReason),
      // PBI 739: a `started` report is the attempt's first progress, so the stall check counts its silence from then.
      status === "started" ? now : null,
      // #1102: when the owner answered, on an attempt whose agent's brief carried the answer.
      answeredAtOf(body.answeredAt),
      bodyFindings, finished, deniedTools, briefed === null ? null : JSON.stringify(briefed), prWrittenFrom, mergeRequest, redEvidence,
      unreadNote === null ? null : JSON.stringify(unreadNote)];
    const updated = await c.query(
      `update stage_run set status = $4, progress_at = coalesce($19, progress_at), model = coalesce($5, model), tokens_in = coalesce($6, tokens_in), tokens_out = coalesce($7, tokens_out),
         cost_usd = coalesce($8, cost_usd), transcript_ref = coalesce($9, transcript_ref), report_ref = coalesce($10, report_ref), ended_at = $11,
         message = coalesce($12, message), restates = coalesce($13::jsonb, restates), ci_failure = coalesce($14::jsonb, ci_failure),
         retry_carry = coalesce($15::jsonb, retry_carry), effort = $16, gate_run = coalesce($17::jsonb, gate_run), failure_reason = $18,
         answered_at = coalesce($20, answered_at), body_findings = coalesce($21::jsonb, body_findings), finished = coalesce($22, finished), denied_tools = coalesce($23::jsonb, denied_tools),
         briefed_findings = coalesce($24::jsonb, briefed_findings), pr_written_from = coalesce($25::jsonb, pr_written_from),
         merge_request = coalesce($26::jsonb, merge_request),
         red_evidence = coalesce($27::jsonb, red_evidence), unread_note = coalesce($28::jsonb, unread_note)
       where run_id = $1 and stage_id = $2 and attempt = $3`,
      values,
    );
    if (updated.rowCount === 0) {
      await c.query(
        `insert into stage_run (run_id, stage_id, attempt, status, model, tokens_in, tokens_out, cost_usd, transcript_ref, report_ref, ended_at, message, restates, ci_failure, retry_carry, effort, gate_run, failure_reason, progress_at, answered_at, body_findings, finished, denied_tools, briefed_findings, pr_written_from, merge_request, red_evidence, unread_note)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, coalesce($13::jsonb, '[]'), $14::jsonb, $15::jsonb, $16, $17::jsonb, $18, $19, $20, $21::jsonb, $22, $23::jsonb, $24::jsonb, $25::jsonb, $26::jsonb, $27::jsonb, $28::jsonb)`,
        values,
      );
    }
    // PBI 549: an attempt that ends passed or failed shows the cell lived to report it, so its deaths in a row start again.
    if (status === "passed" || status === "failed") {
      await c.query("update run set cell_deaths = 0, cell_death_stage = null where id = $1", [run.run_id]);
    }
    // PBI 152: a passed self-review's scenario notes stay with the run, so an open-pr in a later claim still has them.
    if (status === "passed" && stageId === "self-review") {
      const notes = Array.isArray(body.scenarioNotes) ? body.scenarioNotes.filter((n): n is string => typeof n === "string") : [];
      await c.query("update run set scenario_notes = $2 where id = $1", [run.run_id, notes]);
    }
    if (status === "passed") {
      const next = deps.stageAfter(run.sop_version, stageId);
      if (next) await c.query("update run set next_stage = $2 where id = $1", [run.run_id, next]);
    }
    // A cell that stops while a restart is being prepared has pushed its work and is about to exit, so its claim ends
    // here. The item goes back to Queued at the stage it was in, and the restarted factory starts it again at once
    // instead of waiting out the lease. Under a pause or a stop_run the claim stays, so the scheduler's handling holds.
    // PBI 423: a stopped attempt whose CI run a later push to the branch cancelled ends the claim, and the item goes
    // back to Queued at the same stage. It counts against none of the stage's retries, as any stopped one. An operator's
    // stop_run on the item keeps the claim, as above, so the scheduler fails and holds the item instead of dropping the stop.
    // PBI 515: a stopped attempt whose stage pushed a commit and found CI on it still running ends the claim the same way,
    // through ci_pending, which names the commit and when the stage began waiting on it. The run resumes at that stage,
    // pr-review included, which no passed stage moves it to. The scheduler claims the item again once that CI finishes,
    // and the next claim's context hands the cell the wait, so the stage goes on from its CI read.
    // The ci_pending record comes before a restart's or a red main's wrap-up, which would end the claim the same way but
    // through lease_expired, so the next claim would find no wait and run the stage's agent again on a pushed commit.
    const supersededBy = status === "stopped" && body.supersededBy !== undefined ? str(body.supersededBy, "supersededBy") : null;
    if (status === "stopped") {
      // PBI 549: a cell that reported its attempt stopped was alive to report it, so this claim's lease running out,
      // should a pause, the kill switch or an operator's stop keep the claim, isn't a cell death.
      await markCellStopped(c, run);
      const ciStop = (supersededBy !== null || ciPending !== null || rateLimitedUntil !== null) && !(await overridesOver(deps, c, run, now)).stopRun;
      if (ciStop && supersededBy === null && ciPending === null) {
        // #1167: a call GitHub's rate limit still refused after all of the cell's tries ends the claim at its own stage,
        // charging nothing, as a wait on CI does. The event names the reset GitHub gave.
        // PBI 840: a merge is no stage a claim can resume at, so the run stays at the stage the merge came before.
        await closeStartedAttempts(c, run.item_id, now);
        if (stageId !== "merge") await c.query("update run set next_stage = $2 where id = $1", [run.run_id, stageId]);
        await transitionItem(c, run.item_id, "rate_limited", { actor: "agent", actorId: run.run_id }, { stageId, attempt, until: rateLimitedUntil!.toISOString(), pushed: workPushed });
      } else if (ciStop && supersededBy === null) {
        await closeStartedAttempts(c, run.item_id, now);
        await c.query("update run set next_stage = $2 where id = $1", [run.run_id, stageId]);
        await transitionItem(c, run.item_id, "ci_pending", { actor: "agent", actorId: run.run_id }, { stageId, attempt, ...ciPending!, ...(ciCap === undefined ? {} : { capMinutes: ciCap }) });
      } else if (!questionFollows && !(await endClaimForWrapUp(c, run, now, false)) && ciStop) {
        await closeStartedAttempts(c, run.item_id, now);
        await transitionItem(c, run.item_id, "ci_superseded", { actor: "agent", actorId: run.run_id }, { stageId, attempt, head: supersededBy });
      }
    }
    // PBI 634: a failed attempt whose push failed, GitHub rejecting it or the network failing it past its retries, ends
    // the claim with its report, since its cell exits next. The item goes back to Queued at once, its run's next stage
    // left as a lease running out leaves it, so the next claim runs the stage again. The event names the attempt and
    // carries its message as stored. An operator's stop_run on the item keeps the claim, as a stopped attempt's does,
    // so the scheduler's stop handling holds.
    // A push GitHub declines every time, as a rule requiring signed commits does, would otherwise loop: claim, run the
    // stage's agent, push declined, back to Queued, claimed again within seconds. So the PUSH_FAILURES_TO_FAIL'th claim
    // in a row of the run to end this way at one stage sends the item to Failed through retries_exhausted instead,
    // with the push's error as what the stage failed on, so a person looks at it.
    if (status === "failed" && body.endsClaim === true && !(await overridesOver(deps, c, run, now)).stopRun) {
      const stored = (await c.query<{ message: string | null }>(
        "select message from stage_run where run_id = $1 and stage_id = $2 and attempt = $3", [run.run_id, stageId, attempt])).rows[0];
      const inARow = await pushFailuresInARow(c, run, stageId);
      await closeStartedAttempts(c, run.item_id, now);
      if (inARow + 1 >= PUSH_FAILURES_TO_FAIL) {
        const attempts = await c.query("select stage_id, attempt, status from stage_run where run_id = $1 order by started_at, attempt", [run.run_id]);
        const why = `The ${stageId} stage's push failed on ${inARow + 1} claims in a row, so the item stops here for a person to look at.` +
          (stored.message ? `\n\n${stored.message}` : "");
        await transitionItem(c, run.item_id, "retries_exhausted", { actor: "agent", actorId: run.run_id },
          { stageId, attempt, pushFailures: inARow + 1, attempts: attempts.rows, question: why });
      } else {
        await transitionItem(c, run.item_id, "attempt_failed", { actor: "agent", actorId: run.run_id },
          { stageId, attempt, status: "failed", message: stored.message });
      }
    }
    const usage = body.usage as { utilization?: unknown; resetsAt?: unknown } | undefined;
    if (typeof usage?.utilization === "number") {
      const resetsAt = typeof usage.resetsAt === "string" ? new Date(usage.resetsAt) : new Date(now.getTime() + USAGE_PAUSE_MS);
      if (Number.isNaN(resetsAt.getTime())) throw new BadRequest("usage.resetsAt must be a time");
      await c.query("update wip_policy set usage_paused_until = $2 where usage_reserve_at <= $1", [usage.utilization, resetsAt]);
    }
    return { ok: true };
  },

  // A cell a restart stopped between stages, with no attempt open, ends its claim here, as a stopped report would. So
  // does one that finished its stage while a restart was being prepared or the factory drains, and starts no further
  // stage (PBI 301, PBI 379). Without it the item would stay InProgress, and Floor would count it as running, until its
  // lease ran out.
  // A cell also releases when a pause, the kill switch or an operator's stop caught it between stages. The route can't
  // tell that from a boundary, so a drain ends the claim only while none of those is set: their handling keeps it.
  "POST release": async (deps, { c, run, now }) => {
    await markCellStopped(c, run);
    await endClaimForWrapUp(c, run, now, !leaseAnswer(await overridesOver(deps, c, run, now)).stop);
    return { ok: true };
  },

  // #950: a cell whose request for its context failed on every try, GitHub failing or rate-limited behind the cell API,
  // hands its claim back here before it ends. The claim is marked as one whose cell stopped and said so, so its lease
  // running out counts no cell death, and the item goes back to Queued at the stage it was claimed at, its count of
  // deaths in a row left as it was. With GitHub's reset time, through rate_limited, so the scheduler passes the item over
  // until then, as after #1167's stop. Otherwise through lease_expired with `reason: "context_failed"`. Either payload
  // carries the cell's message, which Run detail shows. A cell hands back only before it starts an attempt in this
  // claim, and an operator's stop on the run keeps the claim, so the scheduler's stop handling holds.
  "POST hand-back": async (deps, { c, run, body, now }) => {
    const call = oneOf(body.call, "call", ["GET /context"] as const);
    const message = str(body.message, "message").slice(0, HAND_BACK_MESSAGE_CHARS);
    const status = optional(body.status, (v) => int(v, "status"));
    // A 5xx with an empty body, or one whose body couldn't be read, leaves the cell no error to name: that's none.
    const error = optional(body.error || null, (v) => str(v, "error"))?.slice(0, HAND_BACK_MESSAGE_CHARS) ?? null;
    const resetAt = optional(body.resetAt, (v) => rateLimitResetOf(v, now));
    const started = (await c.query<{ n: number }>(
      `select count(*)::int as n from stage_run s where s.run_id = $1 and s.started_at >= coalesce(
         (select max(e.at) from event e where e.item_id = $2 and e.kind = 'transition' and e.payload->>'event' = 'claimed'), '-infinity')`,
      [run.run_id, run.item_id],
    )).rows[0].n;
    if (started > 0) throw new BadRequest("the cell started an attempt in this claim, so it can't hand the claim back");
    await markCellStopped(c, run);
    if ((await overridesOver(deps, c, run, now)).stopRun) return { ok: true };
    await closeStartedAttempts(c, run.item_id, now);
    const detail = { reason: CONTEXT_FAILED, stageId: run.next_stage, call, status, error, message };
    if (resetAt) await transitionItem(c, run.item_id, "rate_limited", { actor: "agent", actorId: run.run_id }, { ...detail, until: resetAt.toISOString() });
    else await transitionItem(c, run.item_id, "lease_expired", { actor: "agent", actorId: run.run_id }, detail);
    return { ok: true };
  },

  // PBI 173: a run pinned to an older SOP moves to the SOP in the cell image, keeping its config commit and stage. The
  // move is a system event on the item. A move the run has already made is a no-op, so a retried call logs it once.
  "POST sop-move": async (_deps, { c, run, body }) => {
    const from = str(body.from, "from");
    const to = str(body.to, "to");
    if (run.sop_version === to) return { ok: true };
    if (run.sop_version !== from) throw new BadRequest(`the run is pinned to SOP ${run.sop_version ?? "none"}, not ${from}`);
    await c.query("update run set sop_version = $2 where id = $1", [run.run_id, to]);
    await appendEvent(c, { actor: "system", actorId: "cell-api", itemId: run.item_id, kind: SOP_MOVED, payload: { from, to, runId: run.run_id } });
    return { ok: true };
  },

  "POST transition": async (deps, { c, run, body, now }) => {
    const event = body.event as ItemEvent;
    if (!cellEvents.has(event)) throw new BadRequest(`a cell may not send ${String(body.event)}`);
    let detail: Record<string, unknown> = {};
    if (event === "scenarios_written") {
      const q = question(body.question, "sign_off");
      const files = strings(body.lockedFiles, "lockedFiles");
      if (files.length === 0) throw new BadRequest("lockedFiles is empty");
      const sha = str(body.scenariosSha, "scenariosSha");
      // PBI 224: Run detail's snapshot, read once here so the API never reads GitHub. It replaces the run's earlier
      // one, as a changes round can lock other files. A failed read rolls the report back, earlier snapshot and all.
      const snapshot = await readSnapshot({ repoHost: deps.repoHost, backlog: deps.backlogFor(run.source_id) },
        { repo: repoOf(run), externalId: run.external_id, sha, paths: files }).catch((e: unknown) => {
        throw e instanceof SnapshotMissing ? new BadRequest(e.message) : e;
      });
      await c.query("update run set scenarios_sha = $2, locked_files = $3 where id = $1", [run.run_id, sha, files]);
      await storeSnapshot(c, run.run_id, snapshot);
      await c.query("insert into question (item_id, kind, body) values ($1, 'sign_off', $2)", [run.item_id, q]);
      // The worker quotes the question on the board from the transition's payload (PBI 219).
      detail = { question: q };
    } else if (event === "blocked") {
      const q = question(body.question, "needs_input");
      // #941: the pending-CI question names the wait it ended. The run resumes at the stage that waited, pr-review
      // included, as after a ci_pending, and the first claim after the answer takes the wait up as its ciWait. The
      // transition names it too, so that claim keeps the run's reviews-seen mark at address, as after address's own wait.
      const pendingCi = pendingCiOf(body.question);
      await c.query("insert into question (item_id, kind, body, base_failure, pending_ci) values ($1, 'needs_input', $2, $3, $4)",
        [run.item_id, q, baseFailure(body.question), pendingCi]);
      if (pendingCi) await c.query("update run set next_stage = $2 where id = $1", [run.run_id, pendingCi.stageId]);
      detail = { question: q, ...(pendingCi ? { pendingCi: { stageId: pendingCi.stageId, sha: pendingCi.sha } } : {}) };
    } else if (event === "pr_opened") {
      const prNumber = optional(body.prNumber, (v) => int(v, "prNumber")) ?? run.pr_number;
      if (prNumber === null) throw new BadRequest("pr_opened needs a PR: send /pr first, or prNumber and prUrl");
      const tier = optional(body.tier, (v) => oneOf(v, "tier", ["Low", "Medium", "High"] as const));
      // Run contract 10: /pr starts the review clock. A pr_opened with no /pr before it starts it here instead.
      // Run contract 1: an address run hands the item back here, its work done, so the resume pointer goes back to
      // open-pr, where an InReview item's pointer stands, instead of reading as a run still headed to address.
      await c.query(
        `update run set pr_number = $2, pr_url = $3, risk_tier = coalesce($4, risk_tier),
           tier_reasons = coalesce($5, tier_reasons), reviews_seen_at = coalesce(reviews_seen_at, $6),
           next_stage = case when next_stage = 'address' then 'open-pr' else next_stage end where id = $1`,
        [run.run_id, prNumber, prUrlFor(run, prNumber, body.prUrl), tier, optional(body.tierReasons, (v) => strings(v, "tierReasons")), now],
      );
    } else if (event === "retries_exhausted") {
      const attempts = await c.query("select stage_id, attempt, status from stage_run where run_id = $1 order by started_at, attempt", [run.run_id]);
      detail = { attempts: attempts.rows };
      // PBI 382: what the stage failed on, when the cell names it, goes in the event for the board's Failed comment.
      // The item waits on an operator, not an answer, so no question row is written.
      if (body.question !== undefined) detail.question = question(body.question, "needs_input");
    } else if (event === "feature_change_requested") {
      // PBI 364: the request goes on the run, and the move's payload carries it for the PBI comment.
      await requestFeatureChange(c, run.run_id, await featureChange(deps, run, body.featureChange));
      return { state: "FeatureChangeRequest" };
    } else if (event === "usage_limited") {
      const resumeAt = optional(body.resumeAt, (v) => str(v, "resumeAt"));
      if (resumeAt !== null && Number.isNaN(Date.parse(resumeAt))) throw new BadRequest("resumeAt must be a time");
      await c.query("update run set resume_at = $2 where id = $1", [run.run_id, resumeAt]);
    }
    const to = await transitionItem(c, run.item_id, event, { actor: "agent", actorId: run.run_id }, detail);
    return { state: to };
  },

  "POST upload-url": async (deps, { c, run, body, now }) => {
    const kind = oneOf(body.kind, "kind", ["transcript", "report"] as const);
    const stageId = str(body.stageId, "stageId");
    // The stage id lands in a blob path, so it can't carry a slash or a dot.
    if (!/^[a-z0-9-]+$/.test(stageId)) throw new BadRequest("stageId must be lowercase letters, digits and dashes");
    const attempt = int(body.attempt, "attempt");
    const path = `${kind}s/${run.run_id}/${stageId}-${attempt}.${kind === "transcript" ? "jsonl" : "ndjson"}`;
    // Run detail reads the evidence back from here. The attempt's row exists already: run contract 9 sends /stage
    // first, and a stopped attempt, which uploads before its stopped report, has its row from its `started` report.
    // PBI 739: a transcript upload while the attempt is still started carries its agent's output, so it's progress, and
    // the stall check counts the attempt's silence from now.
    await c.query(
      `update stage_run set ${kind}_ref = $4, progress_at = case when $5 and status = 'started' then $6 else progress_at end
       where run_id = $1 and stage_id = $2 and attempt = $3`,
      [run.run_id, stageId, attempt, path, kind === "transcript", now],
    );
    return { url: await deps.uploadUrl(path) };
  },
};

/**
 * The cell API's routes under /internal/cells/:runId and the model gateway under /internal/model. Mount it first, so
 * it works without a dashboard session. It reads no x-ms-client-principal header. A token that isn't a run token, a
 * user's sign-in token or none, gets 401 before anything else. A wrong or stale run token gets 409 next, a bad request
 * from the current generation gets 400, and either way nothing is written.
 */
export function cellApi(given: CellApiDeps): Handler {
  const deps = paced(given);
  const now = deps.now ?? (() => new Date());
  // A run's config_sha never changes, so each (repo, config_sha) is read once. Only successful reads are kept.
  const grants = new Map<string, Grant>();
  const verify = async (credential: string): Promise<Grant | null> => {
    const m = /^([0-9a-f-]{36})\.(\d{1,9})\.([0-9a-f]{64})$/.exec(credential);
    if (!m || !uuid.test(m[1])) return null;
    // A database outage is a check that can't run, so the cell gets 503, not the 401 of a bad credential.
    const r = await deps.pool.query<{ generation: number; state: string; config_sha: string | null; repo_url: string | null }>(
      `select i.lease_generation as generation, i.state, r.config_sha, repo.url as repo_url
       from run r join item i on i.id = r.item_id left join repo on repo.id = r.repo_id where r.id = $1`,
      [m[1]],
    ).catch((e) => {
      throw new GatewayUnavailable(`can't check the run: ${String(e)}`);
    });
    const row = r.rows[0];
    if (!row || row.state !== "InProgress" || row.generation !== Number(m[2]) || !same(runToken(deps.secret, m[1], row.generation), m[3])) return null;
    if (!row.config_sha || !row.repo_url) throw new GatewayUnavailable("the run has no pinned repo config yet");
    const repo = repoName(row.repo_url);
    const key = `${repo}@${row.config_sha}`;
    let grant = grants.get(key);
    if (!grant) {
      try {
        grant = { webTools: deps.webToolsOf(await deps.repoHost.readFile(repo, row.config_sha, ".factory/config.yml")) };
      } catch (e) {
        throw new GatewayUnavailable(`can't read ${key}:.factory/config.yml: ${String(e)}`);
      }
      grants.set(key, grant);
    }
    // The run id lets the gateway's slow line name the same run as this API's own (PBI 154).
    return { ...grant, runId: m[1] };
  };
  const gateway = { upstream: deps.gateway.upstream, ownerToken: deps.gateway.ownerToken, verify, slow: deps.slow };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://cell-api");
    if (url.pathname.startsWith("/internal/model/")) {
      await handleModelRequest(gateway, req, res, (req.url ?? "/").slice("/internal/model".length));
      return true;
    }
    const m = /^\/internal\/cells\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
    if (!m) return false;
    const route = routes[`${req.method} ${m[2]}`];
    if (!route) {
      json(res, 404);
      return true;
    }
    // A request still open after 60 seconds warns once, naming its route and run (PBI 134).
    const name = `${req.method} /${m[2]}`;
    const w = watch(SLOW_REQUEST_MS, null, (ms) => `slow: the cell API request ${name} for run ${m[1]} has been open for ${seconds(ms)}`, deps.slow);
    return watched(w, async () => {
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
      // Only a run token gets this far. A user's sign-in token, or no token, isn't from a cell, so it gets 401 before
      // anything is read or locked (redesign step 4b). 409 stays for a run token the run's generation has moved past.
      if (!RUN_TOKEN.test(token)) {
        req.resume();
        json(res, 401, { error: "the cell API takes only a run token" });
        return true;
      }
      // The body is read before the token check but judged after it, so a fenced cell always gets 409, never 400.
      const body = await readJson(req).catch((e: unknown) => e as Error);
      try {
        // #826: the holds other processes saved are read before the transaction opens, never inside it, so the guard in
        // `paced` sees them and a held call gets 503 rather than waiting with a pool client held.
        await deps.rateLimits?.limits.refresh();
        const result = await withTx(deps.pool, async (c) => {
          const run = uuid.test(m[1]) ? await lockRun(c, m[1]) : null;
          if (!current(deps.secret, run, token)) throw new Fenced();
          if (body instanceof Error) throw body;
          return route(deps, { c, run, body, query: url.searchParams, now: now() });
        });
        json(res, 200, result);
      } catch (e) {
        if (e instanceof Fenced) json(res, 409, { error: "this run's lease generation has moved on" });
        // GitHub failing or out of reach behind the cell API is 503, so the cell retries it, and 500 stays for the
        // cell API's own faults (PBI 259).
        // #826: GitHub said the installation's limit is reached, so nothing went to it. 503 too, naming the reset, so the
        // cell waits and retries as it does for any GitHub outage.
        else if (rateLimited(e)) {
          console.error(`the cell API request ${name} for run ${m[1]}: ${e.message}`);
          json(res, 503, { error: e.message, resetAt: e.hold.until.toISOString() });
        } else if (githubFailed(e)) {
          console.error(`the cell API request ${name} for run ${m[1]}: GitHub failed:`, e);
          json(res, 503, { error: `GitHub failed: ${e instanceof Error ? e.message : String(e)}` });
        } else throw e;
      }
      return true;
    });
  };
}

/**
 * #826: `deps` whose repo host, backlogs and flaky tracker send GitHub nothing once it has said the installation's
 * limit is reached, or a board's token's, throwing RateLimited instead until the reset. Short of that, every call goes, however little budget is left, so a
 * running cell's work isn't starved by the background reads. Without a tracker, `deps` as they are.
 */
function paced(deps: CellApiDeps): CellApiDeps {
  const scope = deps.rateLimits;
  if (!scope) return deps;
  // Each key the target's calls may go on is checked, so even a hold short enough for the Octokit hook to sleep out is
  // answered 503 here, rather than slept with the cell's transaction open.
  const guard = <T extends object>(target: T, keys: string[]): T => new Proxy(target, {
    get(t, k) {
      const v = Reflect.get(t, k);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        for (const key of keys) {
          const hold = scope.limits.limitReached(key);
          if (hold) throw new RateLimited(hold);
        }
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
  const installation = [scope.installation];
  return {
    ...deps,
    repoHost: guard(deps.repoHost, installation),
    backlogFor: (id) => {
      const board = deps.boardOf?.(id) ?? scope.board;
      return guard(deps.backlogFor(id), board ? [...installation, board] : installation);
    },
    ...(deps.flakyTracker ? { flakyTracker: guard(deps.flakyTracker, installation) } : {}),
  };
}

/**
 * Upload URLs signed from an Azurite connection string, with the host swapped for one a cell container can reach, as
 * plan Task 2 Step 8 proved. ponytail: shared-key signing only. Azure needs a user delegation key, which Task 19 adds.
 */
export function blobUploadUrl(connectionString: string, cellHost: string | undefined): (path: string) => Promise<string> {
  const service = BlobServiceClient.fromConnectionString(connectionString);
  const made = new Set<string>();
  return async (path) => {
    const [container, ...rest] = path.split("/");
    const client = service.getContainerClient(container);
    if (!made.has(container)) {
      await client.createIfNotExists();
      made.add(container);
    }
    const url = new URL(await client.getBlockBlobClient(rest.join("/")).generateSasUrl({
      permissions: BlobSASPermissions.parse("cw"),
      expiresOn: new Date(Date.now() + 15 * 60_000),
    }));
    if (cellHost) url.hostname = cellHost;
    return url.toString();
  };
}

/** #638: true when `body` changes no rules, or its rules section is the one the owner last approved on the item. */
async function rulesApproved(c: pg.ClientBase, itemId: string, body: string): Promise<boolean> {
  const changes = parseRuleChanges(body);
  return changes.length === 0 || ruleChangesHash(changes) === (await approvedRulesHash(c, itemId));
}
