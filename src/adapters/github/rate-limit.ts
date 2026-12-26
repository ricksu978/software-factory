// Pacing GitHub calls per installation from GitHub's rate-limit headers (#826). Every answer GitHub sends says how big
// an installation's hourly budget is (x-ratelimit-limit), how much of it is left (x-ratelimit-remaining) and when it
// fills up again (x-ratelimit-reset, in epoch seconds). A refusal, 403 or 429, may carry a retry-after in seconds, and
// GitHub's secondary rate limit for bursts says so in its message.
//
// The tracker keeps what the answers said, by installation, on its own clock:
// - backgroundHold: the board poll and the poller's and the scheduler's CI reads send nothing while it answers a hold,
//   which it does once 10% or less of the budget is left, until the reset, and while a refusal or a retry-after stands.
// - limitReached: the cell API sends nothing while it answers one, which it does only once GitHub has said the limit
//   is reached (a refusal with nothing left, or a retry-after), until the reset or the retry-after time.
// - hold: what a request through githubOctokit waits on before it goes. Its time doesn't count toward
//   GITHUB_REQUEST_TIMEOUT_MS, which starts once the request goes to GitHub.
// A refusal that names no time to wait, a 429 or the secondary rate limit's message without a retry-after, holds for a
// minute, as GitHub's docs ask. hold waits out a hold of a minute or less. A longer one throws RateLimited and sends
// nothing, since a request parked for an hour helps nobody and GitHub may ban an integration that keeps asking.
// A refusal GitHub answers is thrown as RateLimited too, so every caller tests for one type. Any answer with a
// retry-after is a refusal, and so is GraphQL's secondary rate limit, which may come back as a 200 with an error.
//
// A key is an installation's id, or `board:<login>` for the owner's board token (boardKey), which has a budget of its own.
// A refusal's hold goes to the hold store as well, when the tracker has one, so the worker, the API and the cell API
// each keep to a hold GitHub announced to any of them. Each learns the remaining count from its own answers.
import { AsyncLocalStorage } from "node:async_hooks";
import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";
import { etagCache, etagFetch, type EtagCache } from "./etag.ts";
import { GITHUB_ETAG_CACHE, GITHUB_REQUEST_TIMEOUT_MS, timedFetch } from "./timed.ts";
import { routeTemplate, type GitHubRequestCounts } from "./request-counts.ts";
import { RateLimitedCall, Stop } from "../../cell/retry.ts";
import { LeaseLost } from "../../cell/api-client.ts";

/** One of GitHub's answers, as the tracker reads it: its status, its headers and, for a refusal, its message. */
export type RateLimitAnswer = {
  status: number;
  headers: Headers | Record<string, string | number | undefined>;
  message?: string;
};

/** Why and until when the tracker holds an installation's requests back. */
export type RateLimitHold = {
  installation: string;
  /** When requests may go again: the reset, or the retry-after time. */
  until: Date;
  /** What GitHub last said was left of the budget, and how big it is, when it said so. */
  remaining: number | null;
  limit: number | null;
};

/**
 * The tracker and the installation a reader's GitHub calls go to, which the poll, the scheduler and the cell API take.
 * `board` is the key of the owner's board token, when the board's calls go on it rather than the installation's.
 * `boards` are more such keys, for a reader that works for several boards: the scheduler's tick takes every source's.
 */
export type RateLimitScope = { limits: GitHubRateLimits; installation: string; board?: string; boards?: readonly string[] };

const BOARD_PREFIX = "board:";
/** The tracker's key for the owner's board token of `login`, whose budget is the owner's, not an installation's. */
export const boardKey = (login: string) => `${BOARD_PREFIX}${login}`;

/**
 * #1165: the hold on a scope's installation or on any of its owners' board tokens, the one that ends latest, or null
 * when none is held. The scheduler claims no item while one stands, since a new cell spends both budgets.
 */
export function scopeHold(scope: RateLimitScope): RateLimitHold | null {
  let hold: RateLimitHold | null = null;
  for (const key of [scope.installation, scope.board, ...(scope.boards ?? [])]) {
    const h = key === undefined ? null : scope.limits.backgroundHold(key);
    if (h && (!hold || h.until > hold.until)) hold = h;
  }
  return hold;
}

/** Where a refusal's hold is kept for every process to see (src/store/rate-holds.ts). */
export type HoldStore = {
  save(hold: RateLimitHold): Promise<void>;
  /** The holds whose time is after `now`. */
  load(now: Date): Promise<RateLimitHold[]>;
};

/** The error the cell API turns into its 503 naming the reset time, when GitHub's rate limit was reached. */
export class RateLimited extends Error {
  readonly hold: RateLimitHold;
  constructor(hold: RateLimitHold) {
    super(`GitHub's rate limit was reached for installation ${hold.installation}; it resets at ${hold.until.toISOString()}`);
    this.name = "RateLimited";
    this.hold = hold;
  }
}

/** True for a RateLimited, by name too, so a copy from another module instance counts. */
export function rateLimited(e: unknown): e is RateLimited {
  return e instanceof RateLimited || (typeof e === "object" && e !== null && (e as { name?: unknown }).name === "RateLimited" && "hold" in e);
}

/**
 * True when GitHub's answer refuses for its rate limit: a 429, any retry-after, the secondary rate limit's message at
 * any status, or a 403 or a rate-limit message with nothing left.
 */
export function refusal(answer: RateLimitAnswer): boolean {
  if (answer.status === 429 || header(answer.headers, "retry-after") !== null) return true;
  if (/secondary rate limit/i.test(answer.message ?? "")) return true;
  // GraphQL's primary limit may answer 200 with a rate-limit error and nothing left.
  return num(header(answer.headers, "x-ratelimit-remaining")) === 0 && (answer.status === 403 || /rate limit/i.test(answer.message ?? ""));
}

/**
 * What the tracker keeps of an installation's last answers. GitHub keeps a separate budget per resource, named by
 * x-ratelimit-resource (REST's "core", "graphql", "search" ...), so each is kept apart: one resource's answer never
 * overwrites another's count. A retry-after holds the whole installation.
 */
type Count = { limit: number | null; remaining: number; reset: Date | null };
type Budget = { counts: Map<string, Count>; retryUntil: Date | null; shared: { remaining: number | null; limit: number | null } | null };

/** Background reads hold once this share of the budget, or less, is left. */
export const LOW_BUDGET_SHARE = 0.1;
/** How long a refusal that names no time to wait holds requests, as GitHub's docs ask. */
export const DEFAULT_RETRY_MS = 60_000;
/** The longest hold `hold` waits out. A longer one throws RateLimited. */
export const MAX_HOLD_MS = 60_000;
/** How often the tracker reads the hold store again, at most. */
export const SHARED_REFRESH_MS = 5_000;

/** #826: the worker prints this as it starts, since a hold happens only when an installation runs low. */
export const RATE_LIMIT_LINE =
  "worker: GitHub calls are paced by each installation's rate limit, so the board poll and the CI reads hold back with 10% or less of it left, and the cell API answers 503 naming the reset once it is reached (#826)";

const later = (a: Date | null, b: Date | null) => (a && b ? (a > b ? a : b) : a ?? b);

function header(headers: RateLimitAnswer["headers"], name: string): string | null {
  const v = headers instanceof Headers ? headers.get(name) : headers[name];
  return v === undefined || v === null || v === "" ? null : String(v);
}

function num(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export class GitHubRateLimits {
  readonly now: () => Date;
  readonly log: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  /** #1318: where this process counts its GitHub requests by route, or null when it doesn't. */
  readonly counts: GitHubRequestCounts | null;
  private readonly budgets = new Map<string, Budget>();
  /** The end of the last hold logged for each installation, so each hold is logged once. */
  private readonly logged = new Map<string, number>();
  private readonly store: HoldStore | null;
  private refreshed = -Infinity;
  private refreshing: Promise<void> | null = null;
  /** True once share()'s stop has run: the store may be gone by then, so a read that fails is no news. */
  private stopped = false;

  /**
   * `now` is the tracker's clock, the real one by default; `log` is where it says it holds an installation back; `sleep`
   * is how `hold` waits; `store`, when set, shares each refusal's hold with the factory's other processes; `counts`, when
   * set, counts the requests githubOctokit sends on this tracker by route (#1318).
   */
  constructor(opts: { now?: () => Date; log?: (line: string) => void; sleep?: (ms: number) => Promise<void>; store?: HoldStore; counts?: GitHubRequestCounts } = {}) {
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((line) => console.log(line));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.store = opts.store ?? null;
    this.counts = opts.counts ?? null;
  }

  private budget(key: string): Budget {
    let b = this.budgets.get(key);
    if (!b) this.budgets.set(key, (b = { counts: new Map<string, Count>(), retryUntil: null, shared: null }));
    return b;
  }

  /**
   * Learns the holds the factory's other processes were refused with, from the hold store, at most once every
   * SHARED_REFRESH_MS. Without a store, or when the store can't be read, it keeps what it knows.
   */
  async refresh(): Promise<void> {
    if (!this.store) return;
    const now = this.now();
    if (now.getTime() - this.refreshed < SHARED_REFRESH_MS) return;
    this.refreshing ??= (async () => {
      try {
        for (const h of await this.store!.load(now)) {
          this.told(h);
          const b = this.budget(h.installation);
          if (b.retryUntil && b.retryUntil >= h.until) continue;
          b.retryUntil = h.until;
          b.shared = { remaining: h.remaining, limit: h.limit };
        }
        this.refreshed = now.getTime();
      } catch (e) {
        if (!this.stopped) console.error("rate limit: reading the shared holds failed, so this process keeps to its own:", e);
      } finally {
        this.refreshing = null;
      }
    })();
    await this.refreshing;
  }

  /**
   * Refreshes from the hold store every SHARED_REFRESH_MS in the background, off every request's path, for a process
   * with no loop of its own that refreshes. Answers the function that stops it, which must run before the store closes:
   * a read still under way then fails without a word (#1184).
   */
  share(): () => void {
    if (!this.store) return () => {};
    const timer = setInterval(() => void this.refresh(), SHARED_REFRESH_MS);
    timer.unref();
    void this.refresh();
    return () => {
      this.stopped = true;
      clearInterval(timer);
    };
  }

  /** Learns from one of GitHub's answers on `installation`, as of now. */
  record(installation: string, answer: RateLimitAnswer): void {
    const now = this.now();
    const b = this.budget(installation);
    const limit = num(header(answer.headers, "x-ratelimit-limit"));
    const remaining = num(header(answer.headers, "x-ratelimit-remaining"));
    const reset = num(header(answer.headers, "x-ratelimit-reset"));
    const resource = header(answer.headers, "x-ratelimit-resource") ?? "core";
    const count = remaining === null ? null : { limit, remaining, reset: reset === null ? null : new Date(reset * 1000) };
    if (count) b.counts.set(resource, count);
    const refused = refusal(answer);
    // #1318: the stop, limit and reset lines are about an installation's budget, not the owner's board token's.
    if (this.counts && !installation.startsWith(BOARD_PREFIX)) {
      this.counts.answered(installation, { resource, limit, remaining, reset: count?.reset ?? null, refused });
    }
    if (!refused) return;
    const retryAfter = num(header(answer.headers, "retry-after"));
    if (retryAfter !== null) {
      b.retryUntil = later(b.retryUntil, new Date(now.getTime() + retryAfter * 1000));
    } else if (!(count?.remaining === 0 && count.reset && count.reset > now)) {
      // A refusal that names no time to wait, nor a reset still to come, waits a minute.
      b.retryUntil = later(b.retryUntil, new Date(now.getTime() + DEFAULT_RETRY_MS));
    }
    const hold = this.store ? this.reached(installation, b, now) : null;
    if (hold) this.store!.save(hold).catch((e) => console.error(`rate limit: sharing ${installation}'s hold failed:`, e));
  }

  /**
   * #1166: keeps `hold`, one GitHub announced to another process that reported it (a cell, through the cell API), as a
   * refusal of this tracker's own, until its time. It doesn't go to the hold store: the caller saves it there.
   */
  keep(hold: RateLimitHold): void {
    if (hold.until <= this.now()) return;
    this.told(hold);
    const b = this.budget(hold.installation);
    if (b.retryUntil && b.retryUntil >= hold.until) return;
    b.retryUntil = hold.until;
    b.shared = { remaining: hold.remaining, limit: hold.limit };
  }

  /**
   * #1318: tells the counts of a hold another process announced, so this process logs its limit line once the limit is
   * reached though it never hears GitHub say so: the tracker sends nothing more while the hold stands. The counts log
   * one line per limit, however often the hold is learnt again.
   */
  private told(hold: RateLimitHold): void {
    if (this.counts && !hold.installation.startsWith(BOARD_PREFIX)) this.counts.held(hold.installation, hold);
  }

  /** The hold background reads on `installation` keep to now, or null when they may go. Logs a new hold once. */
  backgroundHold(installation: string): RateLimitHold | null {
    const b = this.budgets.get(installation);
    if (!b) return null;
    const now = this.now();
    const hold = this.reached(installation, b, now)
      ?? this.latest(installation, b, now, (c) => c.limit !== null && c.limit > 0 && c.remaining <= c.limit * LOW_BUDGET_SHARE);
    if (!hold) return null;
    if (this.logged.get(installation) !== hold.until.getTime()) {
      this.logged.set(installation, hold.until.getTime());
      const who = installation.startsWith(BOARD_PREFIX) ? `owner ${installation.slice(BOARD_PREFIX.length)}'s board token` : `installation ${installation}`;
      this.log(`rate limit: GitHub ${who} has ${hold.remaining ?? "an unknown number of"} of ${hold.limit ?? "its"} requests left, so the board poll and the CI reads wait, and the scheduler claims no item, until ${hold.until.toISOString()}`);
    }
    return hold;
  }

  /** The hold every request on `installation` keeps to now, since GitHub said its limit was reached, or null. */
  limitReached(installation: string): RateLimitHold | null {
    const b = this.budgets.get(installation);
    return b ? this.reached(installation, b, this.now()) : null;
  }

  /**
   * Waits until a request on `installation` may go to GitHub: out a hold of MAX_HOLD_MS or less. A longer hold throws
   * RateLimited, and the request isn't sent.
   */
  async hold(installation: string): Promise<void> {
    const h = this.limitReached(installation);
    if (!h) return;
    const ms = h.until.getTime() - this.now().getTime();
    if (ms > MAX_HOLD_MS) throw new RateLimited(h);
    if (ms > 0) await this.sleep(ms);
  }

  /** The hold since GitHub said the limit is reached: a retry-after, or a resource with nothing left until its reset. */
  private reached(installation: string, b: Budget, now: Date): RateLimitHold | null {
    const empty = this.latest(installation, b, now, (c) => c.remaining === 0);
    const retry = b.retryUntil && b.retryUntil > now ? b.retryUntil : null;
    if (retry && (!empty || retry > empty.until)) {
      const core = b.counts.get("core");
      return {
        installation, until: retry,
        remaining: empty?.remaining ?? core?.remaining ?? b.shared?.remaining ?? null, limit: empty?.limit ?? core?.limit ?? b.shared?.limit ?? null,
      };
    }
    return empty;
  }

  /** The hold of the resource `low` picks whose reset is still to come, the latest if several, or null. */
  private latest(installation: string, b: Budget, now: Date, low: (c: Count) => boolean): RateLimitHold | null {
    let hold: RateLimitHold | null = null;
    for (const c of b.counts.values()) {
      if (!c.reset || c.reset <= now || !low(c)) continue;
      if (!hold || c.reset > hold.until) hold = { installation, until: c.reset, remaining: c.remaining, limit: c.limit };
    }
    return hold;
  }
}

/**
 * #1166: the hold GitHub's `answer` on `installation` announces as of `now`, as a tracker that knew nothing before would
 * keep it, or null when the answer refuses nothing.
 */
export function holdOf(installation: string, answer: RateLimitAnswer, now: Date): RateLimitHold | null {
  const scratch = new GitHubRateLimits({ now: () => now, log: () => {} });
  scratch.record(installation, answer);
  return scratch.limitReached(installation);
}

/** True for the App's own requests, made with its JWT, which aren't the installation's budget. */
function appRequest(input: Parameters<typeof fetch>[0]): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return /^\/app(\/|$)|^\/repos\/[^/]+\/[^/]+\/installation$/.test(new URL(url, "https://api.github.com").pathname);
  } catch {
    return false;
  }
}

/** The message of a refusal's body: REST's `message`, or for GraphQL the messages of its `errors` array alone. */
export function refusalMessage(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const d = data as { message?: unknown; errors?: unknown };
  if (typeof d.message === "string") return d.message;
  if (!Array.isArray(d.errors)) return undefined;
  const messages = d.errors.map((x) => (typeof x === "object" && x !== null ? (x as { message?: unknown }).message : undefined)).filter((m): m is string => typeof m === "string");
  return messages.length ? messages.join("; ") : undefined;
}

type HookRequest = ((options: Record<string, unknown>) => Promise<{ status: number; headers: Record<string, string | number | undefined>; data: unknown }>) & {
  endpoint: { parse: (options: Record<string, unknown>) => { url: string } };
};

/**
 * The Octokit for `installation`: each request waits on the tracker's hold, or throws RateLimited for a long one, then
 * goes to GitHub under the GITHUB_REQUEST_TIMEOUT_MS limit, and the tracker records GitHub's answer. A refusal is thrown
 * as RateLimited. `fetch` is what reaches GitHub, and `timeout` makes the signal for the limit, AbortSignal.timeout by
 * default; a test passes ones on its own clock.
 * #1106: a plain read asks again with the ETag of the answer `cache` remembers, GITHUB_ETAG_CACHE by default, or a cache
 * of its own when the test passes `fetch`. The ETag is asked outside the pacing, so the tracker records GitHub's 304 and
 * its rate-limit headers, not the remembered answer's.
 * #1318: when the tracker has `counts`, each request GitHub answers is counted under its route's template, a 304 as
 * free, before the tracker records the answer, so a stop's count line holds the answer that stopped the reads. A
 * refusal counts nothing.
 */
export function githubOctokit(opts: {
  limits: GitHubRateLimits;
  installation: string;
  fetch?: typeof fetch;
  timeout?: (ms: number) => AbortSignal;
  cache?: EtagCache;
}): typeof Octokit {
  const timed = timedFetch(GITHUB_REQUEST_TIMEOUT_MS, opts.fetch ?? fetch, opts.timeout);
  const { limits, installation } = opts;
  /** The route template of the request under way, which the request hook sets for the fetch below it to count. */
  const routes = new AsyncLocalStorage<string>();
  const paced = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await timed(input, init);
    if (!appRequest(input)) {
      let message: string | undefined;
      // A REST refusal's message, or GraphQL's errors, which may refuse with a 200.
      const graphql = /\/graphql$/.test(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "https://api.github.com").pathname);
      if (res.status === 403 || res.status === 429 || (graphql && res.status === 200) || res.headers.has("retry-after")) {
        try {
          message = refusalMessage(JSON.parse(await res.clone().text()));
        } catch {
          // Not JSON: the headers say all there is.
        }
      }
      const answer = { status: res.status, headers: res.headers, ...(message === undefined ? {} : { message }) };
      const route = routes.getStore();
      // The owner's board token spends the owner's own budget, not the installation's, so its requests aren't counted.
      if (limits.counts && route !== undefined && !installation.startsWith(BOARD_PREFIX) && !refusal(answer)) limits.counts.count(route, res.status);
      limits.record(installation, answer);
    }
    return res;
  };
  /** The hold GitHub's answer announced, as a RateLimited, when it refused, or null. */
  const refused = (status: number, headers: Record<string, string | number | undefined>, data: unknown): RateLimited | null => {
    const message = refusalMessage(data);
    if (!refusal({ status, headers, ...(message === undefined ? {} : { message }) })) return null;
    const hold = limits.limitReached(installation);
    return hold ? new RateLimited(hold) : null;
  };
  const cache = opts.cache ?? (opts.fetch ? etagCache() : GITHUB_ETAG_CACHE);
  const Base = Octokit.defaults({ request: { fetch: etagFetch(cache, paced as typeof fetch) } });
  return class PacedOctokit extends Base {
    constructor(...args: any[]) {
      super(...args);
      // Wrapped in the request hook, not in fetch, so what it throws reaches the caller as it is: Octokit turns a throw
      // from fetch into an HttpError with status 500.
      this.hook.wrap("request", (async (request: HookRequest, options: Record<string, unknown>) => {
        let url: string;
        try {
          url = request.endpoint.parse(options).url;
        } catch {
          url = String(options.url ?? "");
        }
        if (appRequest(url)) return request(options);
        // The hold comes before timedFetch, whose limit starts only as the request goes. The hook never reads the hold
        // store: a cell API call asks GitHub inside a transaction that holds a pool client, so a read here could wait on
        // a client that never frees. Each process refreshes outside its transactions instead (`refresh`, `share`).
        await limits.hold(installation);
        let res: Awaited<ReturnType<HookRequest>>;
        try {
          res = await (limits.counts ? routes.run(routeTemplate(String(options.method ?? "GET"), String(options.url ?? "")), () => request(options)) : request(options));
        } catch (e) {
          const r = (e as { response?: { status: number; headers: Record<string, string | number | undefined>; data: unknown } }).response;
          const limited = r ? refused(r.status, r.headers, r.data) : null;
          throw limited ?? e;
        }
        const limited = res.status === 200 && /\/graphql$/.test(url) ? refused(res.status, res.headers, res.data) : null;
        if (limited) throw limited;
        return res;
      }) as never);
    }
  } as unknown as typeof Octokit;
}

// #1168: the clients that keep to no installation's budget, built here so that every GitHub API client comes from this
// module. TimedOctokit, with the time limit and ETags (PBI 259, #1106), is the class an App mints its JWT on.
/**
 * Octokit whose every request, and every installation client an App builds from it, has the time limit, and whose plain
 * reads ask again with the ETag of the answer GITHUB_ETAG_CACHE remembers for the same token, URL and Accept header
 * (#1106).
 */
export const TimedOctokit = timedOctokit({ cache: GITHUB_ETAG_CACHE });

/**
 * #1168: the class a JWT-only App is built on: TimedOctokit, but it refuses to make an installation client, which
 * would keep to no installation's hold. An installation's client comes from an App paced by githubOctokit instead.
 */
const JWT_ONLY = "this App only signs as the App itself; take an installation's client from its paced App (pacedApps in src/sources.ts)";
class JwtOnlyOctokit extends TimedOctokit {
  constructor(...args: any[]) {
    const auth = (args[0] as { auth?: unknown } | undefined)?.auth;
    if (auth && typeof auth === "object" && "installationId" in auth) {
      throw new Error(JWT_ONLY);
    }
    super(...args);
  }
}

/** #1168: the line the worker prints as it starts, which only a worker whose clients all come from this module prints. */
export const OWN_CLIENTS_LINE =
  "worker: every GitHub client comes from the rate-limit module, and the App signs only as itself outside it (#1168)";

/**
 * #1168: a GitHub App that signs only as the App itself, with its JWT, for calls like GET /app. Asked for an
 * installation's client, it throws, since that client would keep to no hold.
 */
export function jwtApp(appId: string, privateKey: string): App {
  const app = new App({ appId, privateKey, Octokit: JwtOnlyOctokit as unknown as typeof Octokit });
  // Refused before GitHub mints an installation token the client would never use. JwtOnlyOctokit backs this up.
  app.getInstallationOctokit = async () => { throw new Error(JWT_ONLY); };
  return app;
}

/**
 * #1106: Octokit with the time limit whose plain reads ask again with the ETag of the answer `cache` remembers for the
 * same token, URL and Accept header. `baseUrl` points it at a GitHub other than api.github.com, as the BDD stand-in is.
 * #1210: `timeout` makes the limit's signal, AbortSignal.timeout by default, so a test runs the factory's own limit on a
 * clock it moves, and its requests go through `fetch`, the global fetch by default, so the test sees when an answer's
 * headers arrive.
 */
export function timedOctokit(opts: { baseUrl?: string; cache?: EtagCache; timeout?: (ms: number) => AbortSignal; fetch?: typeof fetch } = {}) {
  const fetch = etagFetch(opts.cache ?? etagCache(), timedFetch(GITHUB_REQUEST_TIMEOUT_MS, opts.fetch ?? globalThis.fetch, opts.timeout));
  return Octokit.defaults({ ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), request: { fetch } });
}

/**
 * #826, #1168: the client class the owner's board token sends through: paced by `limits` under boardKey(`login`), since
 * the token's budget is the owner's own, or, with no tracker given, TimedOctokit, which keeps to no hold.
 */
export function boardOctokit(login: string, limits?: GitHubRateLimits): typeof Octokit {
  return limits ? githubOctokit({ limits, installation: boardKey(login) }) : TimedOctokit;
}

// #1166: a cell's own GitHub calls kept to the factory's one rate-limit tracker. A cell can't reach the database, so it
// learns of a hold, and reports one, only through the cell API: GET /rate-limit answers the hold its run's installation
// keeps to, whichever process GitHub announced it to, and POST /rate-limit reports a refusal GitHub gave the cell, which
// the cell API saves for the worker and the API to keep to as well.
//
// Before each request the cell asks for the hold, and keeps one of its own from the refusals it was given, in case the
// cell API can't be asked. While a hold stands:
// - a read waits out a hold of MAX_HOLD_MS or less, and for a longer one sends nothing and throws RateLimitedCall, so
//   the stage's attempt stops without spending a try and the item waits for the reset (#1167);
// - a write waits the hold out, however long, and then goes once, since the work it carries is done already. It waits
//   a minute at a time and asks the cell API for the lease after each: a lost lease throws LeaseLost and a stop Stop, so
//   a cell fenced off or stopped while it waited sends nothing, and the claim ends then, not when the hold does.
// A refusal GitHub answers is reported, and thrown as RateLimitedCall.

/**
 * How a cell keeps its own GitHub calls to the factory's one rate-limit tracker, through the cell API alone. Before a
 * request goes, the cell asks `api` for the hold its installation keeps to, and sends GitHub nothing while one stands: a
 * write waits it out on `sleep`, by `now`, and asks `api` for the lease after each minute of it, so a lost lease or a stop
 * ends the wait with nothing sent. A refusal GitHub answers the cell is reported to `api`, so the worker keeps
 * to it too. `fetch` is what reaches GitHub, the real one by default.
 */
export type CellPacing = {
  api: {
    rateLimitHold(): Promise<{ until: string; remaining: number | null; limit: number | null } | null>;
    reportRateLimit(answer: { status: number; headers: Record<string, string>; message?: string }): Promise<void>;
    /** Renews the lease: throws LeaseLost once the lease moved on, and answers `stop` when the control plane stopped the run. */
    lease(): Promise<{ stop: boolean }>;
  };
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

/** The key the cell's own tracker keeps its refusals under: a cell works for one installation only. */
const OWN = "cell";
/** The longest a held write sleeps before it asks for the lease again, as often as the engine renews it. */
export const HELD_WRITE_LEASE_CHECK_MS = 60_000;

type CellHookRequest = ((options: Record<string, unknown>) => Promise<unknown>) & {
  endpoint: { parse: (options: Record<string, unknown>) => { url: string; method: string } };
};
type ErrorResponse = { status: number; headers: Record<string, string | number | undefined>; data: unknown };

/** The headers of a refusal as the cell API takes them: strings by lower-case name, empty ones left out. */
function headersOf(h: Record<string, string | number | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && v !== "") out[k.toLowerCase()] = String(v);
  return out;
}

/**
 * The Octokit a cell's PR methods run on, with every request kept to the factory's rate-limit holds as above. Given
 * `cellToken` in place of `auth`, it asks for the token on its first request, once that request's wait is over, so a
 * write held past the cell API's own retries isn't refused its token by the hold it is waiting out.
 */
export function cellOctokit(pacing: CellPacing): typeof Octokit {
  const now = pacing.now ?? (() => new Date());
  const sleep = pacing.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = pacing.log ?? ((line: string) => console.error(line));
  const own = new GitHubRateLimits({ now, log: () => {} });
  const fetcher = pacing.fetch
    ? etagFetch(etagCache(), timedFetch(GITHUB_REQUEST_TIMEOUT_MS, pacing.fetch))
    : etagFetch(GITHUB_ETAG_CACHE, timedFetch(GITHUB_REQUEST_TIMEOUT_MS));

  /** When the cell's requests may go again, the later of the cell API's hold and the cell's own, or null for now. */
  const holdUntil = async (): Promise<Date | null> => {
    let until = own.limitReached(OWN)?.until ?? null;
    try {
      const h = await pacing.api.rateLimitHold();
      const t = h ? new Date(h.until) : null;
      if (t && !Number.isNaN(t.getTime()) && (!until || t > until)) {
        until = t;
        // Kept on the cell's own tracker, so a later ask that fails still keeps to the hold the cell was told of.
        own.keep({ installation: OWN, until: t, remaining: h!.remaining, limit: h!.limit });
      }
    } catch (e) {
      // A cell told its lease is lost sends nothing more: another cell may own the item.
      if (e instanceof LeaseLost) throw e;
      log(`rate limit: the cell API couldn't say whether GitHub's rate limit holds, so the cell keeps to its own: ${e instanceof Error ? e.message : String(e)}`);
    }
    return until && until > now() ? until : null;
  };

  /**
   * Waits until a request may go: a write out any hold, a read out a short one. A read held longer throws. A write
   * that waited checks the lease after each minute it sleeps, so it sends nothing once the lease is lost (LeaseLost
   * propagates) or the run is stopped (Stop): another cell may hold the item by the time the hold ends.
   */
  const paced = async (what: string, write: boolean): Promise<void> => {
    for (let until = await holdUntil(); until; until = await holdUntil()) {
      const ms = until.getTime() - now().getTime();
      if (!write && ms > MAX_HOLD_MS) throw new RateLimitedCall(what, 1, until);
      await sleep(write ? Math.min(ms, HELD_WRITE_LEASE_CHECK_MS) : ms);
      if (write && (await pacing.api.lease()).stop) throw new Stop(`stopped by the control plane while ${what} waited out GitHub's rate limit`);
    }
  };

  /** Reports a refusal GitHub gave the cell and answers it as RateLimitedCall, or null when the answer refuses nothing. */
  const refused = async (what: string, r: ErrorResponse): Promise<RateLimitedCall | null> => {
    const message = refusalMessage(r.data);
    const answer = { status: r.status, headers: headersOf(r.headers), ...(message === undefined ? {} : { message }) };
    if (!refusal(answer)) return null;
    own.record(OWN, answer);
    await pacing.api.reportRateLimit(answer).catch((e: unknown) => {
      log(`rate limit: the cell couldn't report GitHub's refusal to the cell API: ${e instanceof Error ? e.message : String(e)}`);
    });
    const hold = own.limitReached(OWN);
    return new RateLimitedCall(what, 1, hold?.until ?? now());
  };

  const Base = Octokit.defaults({ request: { fetch: fetcher } });
  return class CellPacedOctokit extends Base {
    constructor(...args: any[]) {
      const { cellToken, ...rest } = (args[0] ?? {}) as { cellToken?: () => Promise<string> };
      super(rest);
      let minted: Promise<string> | undefined;
      const token = cellToken && (() => (minted ??= cellToken().catch((e: unknown) => { minted = undefined; throw e; })));
      this.hook.wrap("request", (async (request: CellHookRequest, options: Record<string, unknown>) => {
        let method = String(options.method ?? "GET").toUpperCase();
        let url = String(options.url ?? "");
        try {
          ({ method, url } = request.endpoint.parse(options));
        } catch {
          // The options as given name the request well enough.
        }
        const path = url.replace(/^https:\/\/api\.github\.com/, "").split("?")[0];
        const graphql = /\/graphql$/.test(path);
        const what = `GitHub's ${method} ${path}`;
        // A GraphQL query is a POST that only reads; the cell's mutations are writes.
        const write = graphql ? /^\s*mutation\b/.test(String(options.query ?? "")) : method !== "GET" && method !== "HEAD";
        await paced(what, write);
        // The token is minted only now, after the wait: the cell API refuses POST /github-token while a hold stands.
        if (token) options = { ...options, headers: { ...(options.headers as Record<string, string> | undefined), authorization: `token ${await token()}` } };
        let res: ErrorResponse;
        try {
          res = (await request(options)) as ErrorResponse;
        } catch (e) {
          const r = (e as { response?: ErrorResponse }).response;
          throw (r ? await refused(what, r) : null) ?? e;
        }
        // GraphQL's secondary rate limit may come back as a 200 with an error.
        const limited = graphql && res.status === 200 ? await refused(what, res) : null;
        if (limited) throw limited;
        return res;
      }) as never);
    }
  } as unknown as typeof Octokit;
}

/**
 * #1166, #1168: the client a cell sends through on the token `getToken` gives for its run. With `pacing`, every request
 * keeps to the factory's rate-limit holds, and the token is asked for after the pacing wait, inside the request hook,
 * since the cell API refuses it while a hold stands. With no `pacing`, the client is TimedOctokit, which keeps to no hold.
 */
export function cellClient(getToken: () => Promise<string>, pacing?: CellPacing): () => Promise<Octokit> {
  if (pacing) {
    const Kit = cellOctokit(pacing);
    return async () => new Kit({ cellToken: getToken } as never);
  }
  return async () => new TimedOctokit({ auth: await getToken() });
}
