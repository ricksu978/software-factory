// Retries for the cell's calls to the outside world (PBI 259): the cell API, and git push and fetch against GitHub.
// A call that fails on the network, a 5xx or a timeout is tried again after a wait, at least 3 more times over at
// least 2 minutes. Anything else, such as a 4xx answer or a rejected push, fails at once as before.

/** The waits between tries: 5 tries, the last 150 seconds after the first. */
export const RETRY_WAITS_MS = [10_000, 20_000, 40_000, 80_000];

/**
 * A try that failed on the network or on GitHub, so it's worth trying again. #950: a try the cell API answered with a
 * 5xx names that `status` and `why`, the `error` its answer gave or its text, so a cell that hands back its claim can say what failed.
 */
export class Transient extends Error {
  override name = "Transient";
  readonly status?: number;
  readonly why?: string;
  constructor(message: string, opts: ErrorOptions & { status?: number; why?: string } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.why !== undefined) this.why = opts.why;
  }
}

/** A call that still failed on the network or on GitHub after all its tries. Its message names the call and the count. */
export class NetworkError extends Error {
  override name = "NetworkError";
  readonly tries: number;
  constructor(what: string, tries: number, last: unknown) {
    super(`${what} failed on a network or GitHub error after ${tries} tries: ${last instanceof Error ? last.message : String(last)}`, { cause: last });
    this.tries = tries;
  }
}

/**
 * #1167: a try the cell API refused because GitHub's rate limit was reached (its 503 naming `resetAt`, #826). It's
 * tried again as any transient failure is, but a call still refused this way on its last try throws RateLimitedCall.
 */
export class RateLimitRefusal extends Transient {
  override name = "RateLimitRefusal";
  readonly resetAt: Date;
  constructor(message: string, resetAt: Date, opts: { status?: number; why?: string } = {}) {
    super(message, opts);
    this.resetAt = resetAt;
  }
}

/** The reset as the stopped attempt's message gives it: the time of day in UTC, then the ISO time. */
const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC (${d.toISOString()})`;

/** How a run the control plane stopped leaves runCell: a lease answer said stop, at a guard or while a write waited out a hold (#1166). */
export class Stop extends Error {}

/**
 * #1167: a call the cell API still refused for GitHub's rate limit on the last of its tries. Nothing failed, so the
 * stage's attempt stops on it without spending a retry. Its message names the call, the tries and the reset time.
 */
export class RateLimitedCall extends Error {
  override name = "RateLimitedCall";
  readonly what: string;
  readonly tries: number;
  readonly resetAt: Date;
  constructor(what: string, tries: number, resetAt: Date, last?: unknown) {
    super(`${what} was refused because GitHub's rate limit was reached, on all ${tries} tries; it resets at ${hhmm(resetAt)}`,
      last === undefined ? undefined : { cause: last });
    this.what = what;
    this.tries = tries;
    this.resetAt = resetAt;
  }
}

/**
 * What stops a retry loop early. `signal` ends it, mid-try or mid-wait, with its reason. `beforeRetry` runs before
 * every try after the first, and its throw ends the loop: a git push checks the lease there, so a cell that lost its
 * lease while it waited pushes nothing (PBI 259). The shared push step runs it before its second push too (#713).
 */
export type RetryFence = { signal?: AbortSignal; beforeRetry?: () => Promise<void> };

const reasonOf = (s: AbortSignal) => (s.reason instanceof Error ? s.reason : new Error("aborted"));

/**
 * Runs `once` until it succeeds or fails on something `transient` doesn't accept, waiting `waits` between tries.
 * After the last wait a transient failure throws NetworkError, naming `what` and the number of tries, or RateLimitedCall
 * when that last try was refused for GitHub's rate limit (#1167).
 * `once` gets the signal, so it can kill what it started when the loop is aborted.
 */
export async function withRetries<T>(
  what: string,
  once: (signal?: AbortSignal) => Promise<T>,
  opts: { transient: (e: unknown) => boolean; sleep: (ms: number) => Promise<void>; waits?: number[] } & RetryFence,
): Promise<T> {
  const waits = opts.waits ?? RETRY_WAITS_MS;
  const { signal } = opts;
  for (let n = 0; ; n++) {
    if (signal?.aborted) throw reasonOf(signal);
    if (n > 0 && opts.beforeRetry) await opts.beforeRetry();
    if (signal?.aborted) throw reasonOf(signal);
    try {
      return await once(signal);
    } catch (e) {
      // A try killed by the abort isn't a network fault, whatever it looks like.
      if (signal?.aborted) throw reasonOf(signal);
      if (!opts.transient(e)) throw e;
      if (n >= waits.length) throw e instanceof RateLimitRefusal ? new RateLimitedCall(what, n + 1, e.resetAt, e) : new NetworkError(what, n + 1, e);
      await abortable(opts.sleep(waits[n]), signal);
    }
  }
}

/** Waits for `p`, or rejects with the signal's reason as soon as it aborts. */
function abortable(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(reasonOf(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(reasonOf(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * #1167: the line the git credential helper prints on stderr when its token call was refused for GitHub's rate limit
 * on every try. The helper runs as its own process, so git's stderr is all the cell sees of it: `rateLimitedLine`
 * writes the refusal there and `rateLimitedFrom` reads it back into a RateLimitedCall.
 */
const RATE_LIMITED_LINE = /^factory-rate-limited: call="([^"]*)" tries=(\d+) reset=(\S+)$/m;

export function rateLimitedLine(e: RateLimitedCall): string {
  return `factory-rate-limited: call="${e.what.replace(/"/g, "'")}" tries=${e.tries} reset=${e.resetAt.toISOString()}`;
}

/** The RateLimitedCall a failed git command's stderr carries from the credential helper, or null when it carries none. */
export function rateLimitedFrom(e: unknown): RateLimitedCall | null {
  const stderr = (e as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr !== "string") return null;
  const m = RATE_LIMITED_LINE.exec(stderr);
  if (!m) return null;
  const resetAt = new Date(m[3]);
  return Number.isNaN(resetAt.getTime()) ? null : new RateLimitedCall(m[1], Number(m[2]), resetAt);
}
