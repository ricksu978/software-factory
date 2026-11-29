// A time limit on every request to GitHub (PBI 259). Without one, a GitHub that hangs fails only when undici gives up
// after about 300 seconds, long after the cell stops waiting on its call (90 seconds), so the cell never sees the 503
// and the hung handler holds the run's row lock. With it, Octokit turns the timeout into its HttpError with status
// 500, which githubFailed reads as GitHub failing, and the cell API answers 503 in time for the cell to retry.
// The limit covers the body too (PBI 334). Octokit reads the body after fetch resolves and swallows a failed read,
// answering "" as if GitHub had sent nothing, so a body that stalled or was cut off read as an empty answer. timedFetch
// reads the whole body itself, under the same limit, so a body that doesn't finish fails the fetch, as a hung GitHub does.
import { Octokit } from "@octokit/core";

/** How long one request to GitHub may take before it's dropped as GitHub failing; well under the cell's 90 seconds. */
export const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

/** Statuses whose Response can't carry a body, not even an empty one. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * `fetch`, but aborted with a TimeoutError after `ms`, on top of any signal the caller passed. The limit covers the whole
 * body: the answer resolves only once its body has arrived, and a body that stalls or is cut off rejects the fetch.
 */
export function timedFetch(ms: number, base: typeof fetch = fetch): typeof fetch {
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const limit = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, limit]) : limit;
    const res = await base(input, { ...init, signal });
    const body = NULL_BODY.has(res.status) ? null : await res.arrayBuffer();
    const whole = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    // Octokit reports the answer's url, and a Response built here has none of its own.
    Object.defineProperty(whole, "url", { value: res.url });
    return whole;
  };
  return wrapped as typeof fetch;
}

/** Octokit whose every request, and every installation client an App builds from it, has the time limit. */
export const TimedOctokit = Octokit.defaults({ request: { fetch: timedFetch(GITHUB_REQUEST_TIMEOUT_MS) } });
