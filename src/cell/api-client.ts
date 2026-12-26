// The cell's side of the cell API (plan Task 12), over HTTP with the run token. A 409 means the lease generation
// moved on, so the cell must stop at once (Run contract 2). Any other 4xx means the call is wrong as sent (#806).
import type { Effort } from "../store/effort.ts";
import type { FeatureChangeFile, MergeRequest } from "../core/feature-change.ts";
import type { ItemEvent } from "../core/states.ts";
import type { CiCheck, FailedCheck, RerunAnswer } from "../adapters/types.ts";
import type { Verdict } from "../policy/policy.ts";
import type { CellContext, GateRun } from "./engine.ts";
import { RateLimitRefusal, realSleep, Transient, withRetries } from "./retry.ts";
import type { CiFailure } from "../core/ci-findings.ts";
import type { CarriedPr, CarriedRerun, CarriedResults } from "../core/ci-wait.ts";
import type { FlakyOutcome, FlakyRerun } from "../control/flaky-filing.ts";
import type { DeniedCall } from "./address-end.ts";

/** How long the cell waits for the cell API to answer one try before it counts as a timeout (PBI 259). */
export const CALL_TIMEOUT_MS = 90_000;

export class LeaseLost extends Error {
  override name = "LeaseLost";
}

/**
 * #806: a report the cell API turned down with a 4xx other than 409: the report is wrong as sent, so the cell sends it
 * no second time. `route` is the call as `POST /stage`, `status` the cell API's answer, and `why` its reason, its
 * `error`, or the answer's text when it names none.
 */
export class Rejected extends Error {
  override name = "Rejected";
  readonly route: string;
  readonly status: number;
  readonly why: string;
  constructor(route: string, status: number, why: string) {
    super(`${route}: ${status} "${why}"`);
    this.route = route;
    this.status = status;
    this.why = why;
  }
}

/**
 * #806: the shared rejected-report handler. Every report method of the client hands a 4xx answer here: a 409 is a lost
 * lease, and any other 4xx a Rejected naming the route, the status and the cell API's reason.
 */
export function rejectedReport(route: string, status: number, text: string): Error {
  if (status === 409) return new LeaseLost(`${route}: the lease generation moved on`);
  return new Rejected(route, status, reasonOf(text));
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
   * stage_run.failure_reason. PBI 545: an address attempt whose agent didn't finish gives the agent's last message.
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
   * #1292: on a `started` report, the findings the attempt's brief holds, such as the failed CI checks Green was sent to
   * fix. The stall check hands them to the attempt's retry after its own message. Absent when the brief holds none.
   */
  briefedFindings?: string[];
  /**
   * PBI 840: on an Open PR attempt's `started` report, the findings that wait for the PR review after it, the owner's note
   * on a turned-down request among them. No agent has read them, so the next claim's context hands them back as
   * `mergeNote` when this is the run's last attempt. Absent when none wait.
   */
  unreadNote?: string[];
  /**
   * PBI 393: set on a failed attempt that ends the claim at the attempt boundary, under a drain or a restart being
   * prepared: the tries its stage had spent and the attempt's findings, which the next claim's context hands back.
   * PBI 840: a pr-review attempt that ends before its review sends the findings it carried, which no agent has read,
   * whether it failed or stopped with `ciPending`, `questionFollows`, `supersededBy` or `rateLimitedUntil`.
   */
  retryCarry?: { tried: number; findings: string[] };
  /** #1102: set on an attempt whose agent's brief carried the owner's answer: when the owner answered, as an ISO time. */
  answeredAt?: string;
  /**
   * #1075: set on a failed Open PR attempt that goes back to Green on a failed Definition of Done line about the branch
   * while lines about the PR body failed too: those lines' findings, which the next claim's context hands back as
   * `heldBodyFindings` for Open PR's next brief.
   */
  bodyFindings?: string[];
  /**
   * #1202: set on an attempt that wrote the PR's description: what it wrote it from, the summary and the factory's own
   * parts. The next claim's context hands the newest back as `prWrittenFrom`.
   */
  prWrittenFrom?: CarriedPr;
  /**
   * PBI 840: sent on a second `started` report of a `merge` attempt whose merge changed a locked feature file, before the
   * merge is pushed. Until a request goes out, the next claim's context hands it back as `mergeRequest`.
   */
  mergeRequest?: MergeRequest;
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
   * #701: why a stopped attempt ended its claim, "CI pending" on one with `ciPending`: open-pr's check before its
   * session found CI queued or in progress, its session's CI status tool answered pending, or a stage's CI read did.
   */
  reason?: string;
  /**
   * PBI 515: set on a stopped attempt that ends its claim because CI on the commit it pushed is still running: that
   * commit, and when the stage began waiting on it. The report ends the claim without charging the attempt, and the
   * item goes back to Queued at the same stage, whose next claim goes on from that CI read. Address's names `fixed`,
   * each thread its addresser marked fixed with the thread's comment count then, for the next claim to resolve.
   * PBI 853: `capMinutes` is the `ci_pending_minutes` the cell waited under, from the run's pinned config, which the
   * scheduler then holds the item by, so both sides use one cap.
   * #974: `rerun` is the re-run of failed checks the stage asked for just before it ended its claim, for the next claim.
   * #701: `sessionAgain` marks open-pr's stop before its summary was done, so the next claim runs its session again.
   * `results` is the self-review rounds and scenario results a stop with no PR written hands on, for the PR body.
   * #1040: `cancelledAt` is set when a person cancelled the run on `sha` while the branch still pointed at it: when it was
   * cancelled, an ISO time, so the scheduler holds the item until CI is re-run and finishes, a newer commit is pushed,
   * or the hour from the earlier of `since` and this has passed.
   */
  ciPending?: { sha: string; since: string; capMinutes?: number; cancelledAt?: string; fixed?: Record<string, number>; seen?: Record<string, number>; unread?: true; pr?: CarriedPr; rerun?: CarriedRerun; sessionAgain?: true; results?: CarriedResults };
  /**
   * #1167: set on a stopped attempt that ends its claim because a call was still refused for GitHub's rate limit after
   * all of the cell's tries: the reset time the refusal named, as an ISO time. The report ends the claim without
   * charging the attempt, and the item goes back to Queued at the same stage.
   */
  rateLimitedUntil?: string;
  /**
   * #1167: with `rateLimitedUntil`, whether the attempt's work so far was pushed before the report. When it wasn't, the
   * next claim doesn't resume the attempt, since its work isn't on the branch. Absent counts as pushed.
   */
  workPushed?: boolean;
  /**
   * #1150: set on a stopped attempt whose last read of CI failed past the pending-CI cap, when the cell's `blocked`
   * with the pending-CI question follows the report. The cell API keeps the claim for that question, even while a
   * restart is being prepared or main is red, so the owner is asked and the next claim gets the CI wait.
   */
  questionFollows?: true;
  /**
   * PBI 550: set on a passed green attempt, the verdict on each line of Green's gate, with a reason that says where it
   * ran: in the cell, or in CI with the check's name and its run's URL. The control plane doesn't store these lines yet;
   * when the gate ran in CI, the attempt's message names the check and its URL for Floor.
   */
  gate?: GateLine[];
  /** PBI 545: set on an address attempt, whether its agent ended with the address stage's completion result. */
  finished?: boolean;
  /** PBI 545: set on an address attempt, each tool call its agent was denied, empty when none was. */
  deniedTools?: DeniedCall[];
  /**
   * #820: set on a Red attempt that reached its real run, the red evidence it keeps: the report path the real run of bdd.run wrote during the
   * attempt, and each expected scenario's verdict from it, `not run` for one with none.
   */
  redEvidence?: RedEvidence;
};
/** #820: a Red attempt's red evidence: the report it read, and each scenario Red expects with its verdict. */
export type RedEvidence = { report: string; scenarios: { name: string; verdict: "red" | "green" | "crash" | "not run" }[] };
/** PBI 550: one line of Green's gate, the repo's command for it, and its verdict. */
export type GateLine = { line: "bdd.run" | "commands.test" | "commands.lint"; command: string; status: "passed"; reason: string };
/** PBI 292: a CI failure on a commit a stage pushed, as Green gets it back to fix. */
export type { CiFailure };
export type TransitionBody = {
  event: Extract<ItemEvent, "scenarios_written" | "blocked" | "pr_opened" | "retries_exhausted" | "usage_limited" | "feature_change_requested">;
  /** `baseFailure` marks a question that blames the base commit, with the tests that fail on it, for Floor (PBI 215), and the base branch it names, which PBI 260 re-queues on. */
  /**
   * `pendingCi` (#941) marks the pending-CI question of PBI 234: the stage that waited, the commit CI stayed pending on,
   * and for address the threads its wait names as `fixed` and `seen` (#808). The first claim after the question is
   * answered gets it back as its `ciWait`, so it reads CI on that commit instead of merging the base and waiting again.
   * #701: `sessionAgain` marks a question open-pr asked before its summary was done, so that claim runs its session,
   * and `results` is as in `ciPending`.
   */
  question?: { kind: "needs_input" | "sign_off"; body: string; baseFailure?: { sha: string; tests: string[]; base?: string };
    pendingCi?: { stageId: string; sha: string; fixed?: Record<string, number>; seen?: Record<string, number>; unread?: true; rerun?: CarriedRerun; sessionAgain?: true; results?: CarriedResults } }; scenariosSha?: string; lockedFiles?: string[];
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
  /** #701: `once` tries the read a single time, for the CI status tool, which answers at once: a failed read is its error. */
  checks(sha: string, opts?: { once?: boolean }): Promise<CheckAnswer>;
  /** PBI 234: the names of the checks still pending on `sha`, for the question when CI stays pending past the repo's `ci_pending_minutes`. */
  pendingChecks?(sha: string): Promise<string[]>;
  /**
   * The checks CI named on one of the run's own commits, or null when none has reported there (PBI 229). A cell API
   * without it judges every dod.md line by its command or the judge, as before. With `on: "base"` it reads a commit on
   * the base branch instead, as PBI 292 does to tell a CI failure the base shares from the item's own. `once` is as
   * for `checks` (#701).
   */
  ciChecks?(sha: string, on?: "base", opts?: { once?: boolean }): Promise<CiCheck[] | null>;
  /**
   * PBI 233: asks the repo host to re-run the named checks that failed on `sha`, one of the run's own commits. It
   * rejects when the repo host re-ran none of them. When it re-ran some, it answers which, and which it refused and
   * why; no answer means every named check was re-run. The checks' new results come from `checks` as before.
   */
  rerunFailedChecks?(sha: string, checks: string[]): Promise<RerunAnswer | void>;
  /**
   * #1065: checks that failed on `sha` passed when they were re-run, so each test their first runs named is filed as
   * flaky in the item's repo, or commented on in the open flaky issue naming it (src/control/flaky-filing.ts). The
   * checks go together, so a test several of them name is one occurrence. Answers what became of each test.
   */
  fileFlaky?(sha: string, reruns: FlakyRerun[]): Promise<FlakyOutcome[]>;
  /**
   * Ends the claim of a cell a restart stopped with no attempt open (PBI 140), or of one that ended at a stage boundary
   * while a restart was being prepared (PBI 301). Outside a restart it changes nothing.
   */
  release(): Promise<void>;
  /** Gets a write-only URL from /upload-url and puts `body` there. */
  upload(b: { kind: "transcript" | "report"; stageId: string; attempt: number; body: string }): Promise<void>;
  /**
   * PBI 838: the title and body of the run's own PR, `prNumber`, as the repo host has them now, read by the control
   * plane on its own token through `GET /pr-text?pr=<n>`, so the cell needs no gh to put them in the PR reviewer's brief.
   * Retried as the other calls are. The cell API turns down any other PR with a 400.
   */
  prText(prNumber: number): Promise<PrText>;
};

/** PBI 838: a PR's title and body, word for word. */
export type PrText = { title: string; body: string };

export type HttpCellApi = CellApi & {
  context(): Promise<CellContext>; githubToken(): Promise<string>;
  /**
   * #950: hands the claim back to the factory, by POST /hand-back, when the cell's first call failed on every try. The
   * item goes back to Queued at the stage it was claimed at, and no cell death is counted.
   */
  handBack(b: HandBack): Promise<void>;
  /** Moves the run to SOP `to` from SOP `from` (PBI 173). */
  moveSop(b: { from: string; to: string }): Promise<void>;
  /**
   * #1166: the hold GitHub announced to any part of the factory that the run's installation keeps to now, from GET
   * /rate-limit, or null when its requests may go. The cell sends GitHub nothing for the installation while one stands.
   */
  rateLimitHold(): Promise<CellRateLimitHold | null>;
  /**
   * #1166: tells the cell API, by POST /rate-limit, that GitHub refused one of the cell's own requests for its rate
   * limit, with GitHub's answer, so the hold it announced is one the worker keeps to as well.
   */
  reportRateLimit(answer: RateLimitReport): Promise<void>;
};

/**
 * #950: why a cell hands back its claim: the call that failed on every try, as `GET /context`, the cell API's status
 * on the last try (null when no answer came), its error, GitHub's reset time as an ISO time when the answer named one,
 * and the message Run detail shows.
 */
export type HandBack = { call: "GET /context"; status: number | null; error: string; resetAt: string | null; message: string };

/** #1166: a hold as the cell API answers it: when requests may go again, as an ISO time, and what GitHub said was left. */
export type CellRateLimitHold = { until: string; remaining: number | null; limit: number | null };

/** #1166: GitHub's answer refusing a cell's request: its status, its rate-limit headers and its message. */
export type RateLimitReport = { status: number; headers: Record<string, string>; message?: string };

/**
 * What the HTTP client runs on, for tests: the fetch it calls and the clock it waits on between tries (PBI 259).
 * Each defaults to the real one.
 */
export type HttpDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** #806: where each refusal is logged, one line naming its route, the run's id, the status and the reason. */
  log?: (line: string) => void;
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

/** #1167: the reset time a cell API 503 for GitHub's rate limit names in `resetAt` (#826), or null for any other 503. */
function rateLimitReset(text: string): Date | null {
  try {
    const resetAt = (JSON.parse(text) as { resetAt?: unknown } | null)?.resetAt;
    if (typeof resetAt !== "string") return null;
    const d = new Date(resetAt);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

export function httpCellApi(cfg: { controlUrl: string; runId: string; runToken: string; generation: number }, deps: HttpDeps = {}): HttpCellApi {
  const fetch = deps.fetch ?? globalThis.fetch;
  const base = `${cfg.controlUrl.replace(/\/$/, "")}/internal/cells/${encodeURIComponent(cfg.runId)}`;
  const log = deps.log ?? ((line: string) => console.error(line));
  // One try: a 5xx or a fetch that rejects (refused, reset, timed out) is Transient, a 503 naming GitHub's rate-limit
  // reset a RateLimitRefusal (#1167), and any 4xx goes to the shared
  // rejected-report handler (#806), which makes a 409 LeaseLost and any other 4xx Rejected, logged once with the run's
  // id. Any other answer that isn't ok fails as it is. Each try sends the same request.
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
    if (res.status >= 500) {
      const text = await res.text().catch(() => "");
      const resetAt = res.status === 503 ? rateLimitReset(text) : null;
      const answer = { status: res.status, why: reasonOf(text) };
      throw resetAt
        ? new RateLimitRefusal(`${method} ${path}: ${res.status} ${text}`, resetAt, answer)
        : new Transient(`${method} ${path}: ${res.status} ${text}`, answer);
    }
    if (res.status >= 400) {
      const e = rejectedReport(`${method} ${path.split("?")[0]}`, res.status, await res.text().catch(() => ""));
      if (e instanceof Rejected) log(`the cell API turned down ${e.route} for run ${cfg.runId} with ${e.status} "${e.why}"`);
      throw e;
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
    handBack: async (b) => void (await call("POST", "/hand-back", b)),
    moveSop: async (b) => void (await call("POST", "/sop-move", b)),
    rateLimitHold: async () => {
      const a = await call("GET", "/rate-limit");
      return a?.hold ?? null;
    },
    reportRateLimit: async (answer) => void (await call("POST", "/rate-limit", answer)),
    checks: async (sha, opts) => {
      const a = await call("GET", `/checks?sha=${encodeURIComponent(sha)}`, undefined, opts);
      return { status: a.status, failedChecks: Array.isArray(a.failedChecks) ? a.failedChecks : [] };
    },
    pendingChecks: async (sha) => (await call("GET", `/pending-checks?sha=${encodeURIComponent(sha)}`)).checks,
    // Sent once: a retry could start a second re-run of the same checks, and a commit's checks are re-run once at most.
    rerunFailedChecks: async (sha, checks) => {
      const a = await call("POST", "/rerun-checks", { sha, checks }, { once: true });
      return Array.isArray(a?.rerun) ? { rerun: a.rerun, refused: Array.isArray(a.refused) ? a.refused : [] } : undefined;
    },
    // #1065: the control plane files each check run once at most, so a retry files nothing twice.
    fileFlaky: async (sha, reruns) => {
      const a = await call("POST", "/flaky", { sha, reruns: reruns.map((r) => ({ check: r.check, firstRunUrl: r.firstRunUrl, tests: r.tests })) });
      return Array.isArray(a?.outcomes) ? a.outcomes : [];
    },
    ciChecks: async (sha, on, opts) => (await call("GET", `/ci-checks?sha=${encodeURIComponent(sha)}${on ? `&on=${on}` : ""}`, undefined, opts)).checks,
    prText: async (prNumber) => {
      const a = await call("GET", `/pr-text?pr=${encodeURIComponent(String(prNumber))}`);
      if (typeof a?.title !== "string" || typeof a?.body !== "string") throw new Error(`GET /pr-text: the answer holds no title and body`);
      return { title: a.title, body: a.body };
    },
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
