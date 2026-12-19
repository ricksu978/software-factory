// The cell's side of the cell API (plan Task 12), over HTTP with the run token. A 409 means the lease generation
// moved on, so the cell must stop at once (Run contract 2).
import type { Effort } from "../store/effort.ts";
import type { FeatureChangeFile } from "../core/feature-change.ts";
import type { ItemEvent } from "../core/states.ts";
import type { CiCheck, FailedCheck, RerunAnswer } from "../adapters/types.ts";
import type { Verdict } from "../policy/policy.ts";
import type { CellContext, GateRun } from "./engine.ts";
import { realSleep, Transient, withRetries } from "./retry.ts";
import type { CiFailure } from "../core/ci-findings.ts";
import type { CarriedPr } from "../core/ci-wait.ts";

/** How long the cell waits for the cell API to answer one try before it counts as a timeout (PBI 259). */
export const CALL_TIMEOUT_MS = 90_000;

export class LeaseLost extends Error {
  override name = "LeaseLost";
}

/**
 * The cell API turned a call down with 400 (PBI 784): the call is wrong as sent, so sending it again gets the same
 * answer. `why` is the cell API's reason, its `error`, or the answer's text when it names none.
 */
export class Refused extends Error {
  override name = "Refused";
  readonly why: string;
  constructor(message: string, why: string) {
    super(message);
    this.why = why;
  }
}

/** CI's verdict on a commit, as the cell API answers it. `cancelled` neither failed nor passed (PBI 423). */
export type CheckStatus = "pending" | "success" | "failure" | "cancelled" | "none";
/**
 * The cell API's answer about CI on a commit. On failure it names each failed check with its URL and the last 100
 * lines of its log, or a null log when the repo host couldn't give it (PBI 232). Otherwise `failedChecks` is empty.
 */
export type CheckAnswer = { status: CheckStatus; failedChecks: FailedCheck[] };
export type StageReport = {
  stageId: string; attempt: number; status: "started" | "passed" | "failed" | "stopped"; model: string;
  /** The effort the attempt's agent calls ran at: the one the cell started with (PBI 319). */
  effort: Effort;
  tokensIn: number; tokensOut: number; costUsd: number; usage?: { utilization: number; resetsAt: string | null };
  /** The text of the stage's own prompted agent call, for Floor. The cell API keeps the first 500 characters. */
  message?: string;
  /**
   * #756: on a failed report, why the attempt failed: the agent's last message when it said it failed, the exit code
   * when its process died before it said anything, the time limit when the attempt timed out, or the text of the
   * error the engine hit. Never empty: with none of those, "unknown: no message captured". Stored as
   * stage_run.failure_reason.
   */
  failureReason?: string;
  /** A passed self-review's `SCENARIO NOTE:` lines, kept with the run for a later claim's PR body (PBI 152). */
  scenarioNotes?: string[];
  /** PBI 190: each time in this attempt the PR reviewer was asked to restate an answer, by round, with why it couldn't be read. */
  restates?: { round: number; reason: string }[];
  /**
   * PBI 292: set on a Green attempt that fixes a CI failure on one of the run's own commits: the commit CI failed on
   * and each failed check, with its URL and the tests it names as failing. Floor and the item's page show it.
   */
  ciFailure?: CiFailure;
  /**
   * PBI 393: set on a failed attempt that ends the claim at the attempt boundary, under a drain or a restart being
   * prepared: the tries its stage had spent and the attempt's findings, which the next claim's context hands back.
   */
  retryCarry?: { tried: number; findings: string[] };
  /**
   * PBI 634: set on a failed attempt that failed on its push, after which the cell exits. The report ends the claim, and
   * the item goes back to Queued through attempt_failed at once instead of when the lease runs out.
   */
  endsClaim?: true;
  /**
   * PBI 680: set on Green's passed attempt whose gate passed: the commit, the gate's commands and the scenarios that
   * passed and failed. The next claim's context hands each back as `gateRuns`, for self-review's brief.
   */
  gateRun?: GateRun;
  /**
   * PBI 423: set on a stopped attempt whose wait on CI a later push to the branch ended, cancelling the run on the
   * commit the attempt pushed: the branch's head on origin then. The report ends the claim, and the item goes back to
   * Queued at the same stage, whose next claim starts from that commit.
   */
  supersededBy?: string;
  /**
   * PBI 515: set on a stopped attempt that ends its claim because CI on the commit it pushed is still running: that
   * commit, and when the stage began waiting on it. The report ends the claim without charging the attempt, and the
   * item goes back to Queued at the same stage, whose next claim goes on from that CI read. Address's names `fixed`,
   * each thread its addresser marked fixed with the thread's comment count then, for the next claim to resolve.
   * PBI 853: `capMinutes` is the `ci_pending_minutes` the cell waited under, from the run's pinned config, which the
   * scheduler then holds the item by, so both sides use one cap.
   */
  ciPending?: { sha: string; since: string; capMinutes?: number; fixed?: Record<string, number>; pr?: CarriedPr };
  /**
   * PBI 550: set on a passed green attempt, the verdict on each line of Green's gate, with a reason that says where it
   * ran: in the cell, or in CI with the check's name and its run's URL. The control plane doesn't store these lines yet;
   * when the gate ran in CI, the attempt's message names the check and its URL for Floor.
   */
  gate?: GateLine[];
};
/** PBI 550: one line of Green's gate, the repo's command for it, and its verdict. */
export type GateLine = { line: "bdd.run" | "commands.test" | "commands.lint"; command: string; status: "passed"; reason: string };
/** PBI 292: a CI failure on a commit a stage pushed, as Green gets it back to fix. */
export type { CiFailure };
export type TransitionBody = {
  event: Extract<ItemEvent, "scenarios_written" | "blocked" | "pr_opened" | "retries_exhausted" | "usage_limited" | "feature_change_requested">;
  /** `baseFailure` marks a question that blames the base commit, with the tests that fail on it, for Floor (PBI 215), and the base branch it names, which PBI 260 re-queues on. */
  question?: { kind: "needs_input" | "sign_off"; body: string; baseFailure?: { sha: string; tests: string[]; base?: string } }; scenariosSha?: string; lockedFiles?: string[];
  prNumber?: number; prUrl?: string; resumeAt?: string; tier?: "Low" | "Medium" | "High"; tierReasons?: string[];
  /** PBI 364: on `feature_change_requested`, each locked feature file the stage asks to change. */
  featureChange?: FeatureChangeFile[];
};
export type PolicyResults = { file: "pr-review" | "dod"; source: "repo" | "default"; stageId: string; attempt: number; checkedSha: string; verdicts: Verdict[] };

/**
 * A lease renewal's answer. `stop` cuts the stage short now (PBI 140). `restarting` says a restart is being prepared, so
 * the cell finishes the stage it's in, starts no further stage and ends its claim at that stage boundary (PBI 301).
 * `mainRed` says a break on main stands and this isn't its bug item's cell (PBI 562): it comes with `restarting`, and
 * also ends the claim once Specify passes, before the cell asks for sign-off.
 */
export type LeaseAnswer = { stop: boolean; restarting?: boolean; mainRed?: boolean };

export type CellApi = {
  /**
   * Renews the lease. `once` tries it a single time, for the renewal loop, which keeps its own tolerance of 3 minutes
   * of failed renewals (PBI 259). Every other call is retried on a 5xx, a connection fault or a timeout.
   */
  lease(opts?: { once?: boolean }): Promise<LeaseAnswer>;
  stage(b: StageReport): Promise<void>;
  transition(b: TransitionBody): Promise<void>;
  policyResults(b: PolicyResults): Promise<void>;
  pr(b: { prNumber: number; prUrl: string }): Promise<void>;
  checks(sha: string): Promise<CheckAnswer>;
  /** PBI 234: the names of the checks still pending on `sha`, for the question when CI stays pending past the repo's `ci_pending_minutes`. */
  pendingChecks?(sha: string): Promise<string[]>;
  /**
   * The checks CI named on one of the run's own commits, or null when none has reported there (PBI 229). A cell API
   * without it judges every dod.md line by its command or the judge, as before. With `on: "base"` it reads a commit on
   * the base branch instead, as PBI 292 does to tell a CI failure the base shares from the item's own.
   */
  ciChecks?(sha: string, on?: "base"): Promise<CiCheck[] | null>;
  /**
   * PBI 233: asks the repo host to re-run the named checks that failed on `sha`, one of the run's own commits. It
   * rejects when the repo host re-ran none of them. When it re-ran some, it answers which, and which it refused and
   * why; no answer means every named check was re-run. The checks' new results come from `checks` as before.
   */
  rerunFailedChecks?(sha: string, checks: string[]): Promise<RerunAnswer | void>;
  /**
   * Ends the claim of a cell a restart stopped with no attempt open (PBI 140), or of one that ended at a stage boundary
   * while a restart was being prepared (PBI 301). Outside a restart it changes nothing.
   */
  release(): Promise<void>;
  /** Gets a write-only URL from /upload-url and puts `body` there. */
  upload(b: { kind: "transcript" | "report"; stageId: string; attempt: number; body: string }): Promise<void>;
};

export type HttpCellApi = CellApi & {
  context(): Promise<CellContext>; githubToken(): Promise<string>;
  /** Moves the run to SOP `to` from SOP `from` (PBI 173). */
  moveSop(b: { from: string; to: string }): Promise<void>;
};

/**
 * What the HTTP client runs on, for tests: the fetch it calls and the clock it waits on between tries (PBI 259).
 * Each defaults to the real one.
 */
export type HttpDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

/** The `error` a cell API answer names, or its text when it names none. */
function reasonOf(text: string): string {
  try {
    const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
    if (typeof error === "string") return error;
  } catch {
    // Not JSON: the text is the reason.
  }
  return text;
}

export function httpCellApi(cfg: { controlUrl: string; runId: string; runToken: string; generation: number }, deps: HttpDeps = {}): HttpCellApi {
  const fetch = deps.fetch ?? globalThis.fetch;
  const base = `${cfg.controlUrl.replace(/\/$/, "")}/internal/cells/${encodeURIComponent(cfg.runId)}`;
  // One try: a 409 is LeaseLost, a 5xx or a fetch that rejects (refused, reset, timed out) is Transient, and any other
  // answer that isn't ok fails as it is. Each try sends the same request.
  const once = async (method: "GET" | "POST", path: string, body?: unknown): Promise<any> => {
    let res: Response;
    try {
      res = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${cfg.runToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch (e) {
      throw new Transient(`${method} ${path}: ${describe(e)}`, { cause: e });
    }
    if (res.status === 409) throw new LeaseLost(`${method} ${path}: the lease generation moved on`);
    if (res.status >= 500) throw new Transient(`${method} ${path}: ${res.status} ${await res.text().catch(() => "")}`);
    if (res.status === 400) {
      const text = await res.text().catch(() => "");
      throw new Refused(`${method} ${path}: 400 ${text}`, reasonOf(text));
    }
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const sleep = deps.sleep ?? realSleep;
  const call = (method: "GET" | "POST", path: string, body?: unknown, opts: { once?: boolean } = {}): Promise<any> =>
    opts.once ? once(method, path, body) : withRetries(`${method} ${path.split("?")[0]}`, () => once(method, path, body), { transient: (e) => e instanceof Transient, sleep });
  return {
    lease: async (opts) => {
      const a = await call("POST", "/lease", { generation: cfg.generation }, opts);
      return { stop: a.stop === true, ...(a.restarting === true ? { restarting: true } : {}), ...(a.mainRed === true ? { mainRed: true } : {}) };
    },
    context: () => call("GET", "/context"),
    githubToken: async () => (await call("POST", "/github-token", {})).token,
    stage: async (b) => void (await call("POST", "/stage", b)),
    transition: async (b) => void (await call("POST", "/transition", b)),
    policyResults: async (b) => void (await call("POST", "/policy-results", b)),
    pr: async (b) => void (await call("POST", "/pr", b)),
    release: async () => void (await call("POST", "/release", {})),
    moveSop: async (b) => void (await call("POST", "/sop-move", b)),
    checks: async (sha) => {
      const a = await call("GET", `/checks?sha=${encodeURIComponent(sha)}`);
      return { status: a.status, failedChecks: Array.isArray(a.failedChecks) ? a.failedChecks : [] };
    },
    pendingChecks: async (sha) => (await call("GET", `/pending-checks?sha=${encodeURIComponent(sha)}`)).checks,
    // Sent once: a retry could start a second re-run of the same checks, and a commit's checks are re-run once at most.
    rerunFailedChecks: async (sha, checks) => {
      const a = await call("POST", "/rerun-checks", { sha, checks }, { once: true });
      return Array.isArray(a?.rerun) ? { rerun: a.rerun, refused: Array.isArray(a.refused) ? a.refused : [] } : undefined;
    },
    ciChecks: async (sha, on) => (await call("GET", `/ci-checks?sha=${encodeURIComponent(sha)}${on ? `&on=${on}` : ""}`)).checks,
    async upload({ kind, stageId, attempt, body }) {
      const { url } = await call("POST", "/upload-url", { kind, stageId, attempt });
      const res = await fetch(url, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body });
      if (!res.ok) throw new Error(`upload ${kind} ${stageId}-${attempt}: ${res.status}`);
    },
  };
}

/** A fetch failure's own words: undici's "fetch failed" hides them in its cause. */
function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause instanceof Error ? `: ${e.cause.message}` : "";
  return `${e.name === "TimeoutError" ? "no answer in time" : e.message}${cause}`;
}
