// #950: the first call a claimed cell makes, GET /context. The cell API reads part of the context from GitHub, so
// while GitHub fails or the factory holds back for its rate limit (#826) the cell API answers 5xx. The client tries
// again as for any call (PBI 259). When every try fails, the cell hands its claim back to the factory with a message
// naming the call and the cell API's error, and GitHub's reset time when the answer named one. The item then goes back
// to Queued at the stage it was claimed at, and no cell death is counted (#549), since nothing was wrong with the cell.
import type { HandBack, HttpCellApi } from "./api-client.ts";
import type { CellContext } from "./engine.ts";
import { NetworkError, RateLimitedCall, Transient } from "./retry.ts";

/** The call a cell hands back its claim on. */
const CALL = "GET /context";

/** The most of the cell API's error the message keeps, so an HTML error page doesn't fill Run detail. */
export const HAND_BACK_ERROR_CHARS = 300;

/**
 * #950: the line the worker prints as it starts (src/worker/start-lines/950.ts), the live evidence that this code is
 * in the running factory, since a context request failing on every try is rare.
 */
export const HAND_BACK_LINE =
  "cell: a cell whose GET /context fails on every try hands back its claim through POST /hand-back, charging no cell death (#950)";

const clip = (s: string) => (s.length > HAND_BACK_ERROR_CHARS ? `${s.slice(0, HAND_BACK_ERROR_CHARS)}…` : s);

/**
 * What the cell hands back its claim with when `e`, the error GET /context ended with, says every try failed on the
 * network or a 5xx, or null for any other error: a lost lease or a 4xx says the call itself was wrong or the claim is gone.
 */
export function contextHandBack(e: unknown): HandBack | null {
  let tries: number;
  let last: unknown;
  let resetAt: string | null = null;
  if (e instanceof RateLimitedCall) {
    tries = e.tries;
    last = e.cause;
    resetAt = e.resetAt.toISOString();
  } else if (e instanceof NetworkError) {
    tries = e.tries;
    last = e.cause;
  } else {
    return null;
  }
  const t = last instanceof Transient ? last : null;
  const status = t?.status ?? (resetAt ? 503 : null);
  const error = clip(t?.why ?? (resetAt ? "GitHub's rate limit was reached" : t?.message ?? (last instanceof Error ? last.message : String(last))));
  const answered = status === null ? `it got no answer: ${error}` : `the cell API answered ${status} "${error}"`;
  const reset = resetAt ? `, and GitHub's rate limit resets at ${resetAt}` : "";
  const message = `The cell's request for its context, ${CALL}, failed on all ${tries} tries: ${answered}${reset}. ` +
    "The cell handed back its claim, so the item waits Queued at the stage it was claimed at and no cell death is counted.";
  return { call: CALL, status, error, resetAt, message };
}

/** How often the cell renews its lease while it asks for its context, as the engine does during a stage. */
export const CONTEXT_RENEW_MS = 60_000;

/** Calls `fn` every `ms` until the returned function is called. */
export type Every = (fn: () => Promise<void>, ms: number) => () => void;

const realEvery: Every = (fn, ms) => {
  const t = setInterval(() => void fn(), ms);
  t.unref();
  return () => clearInterval(t);
};

/**
 * The run's context, as `api.context()` answers it. When that call fails on every try, the cell hands back its claim
 * before the error goes on to the caller. A hand-back that fails itself is logged, and the lease then runs out as before.
 * The lease is renewed every minute while the request and the hand-back are tried, since slow 5xx answers and the waits
 * between tries can outlast the lease, and a lease that ran out would count a cell death all the same. A renewal that
 * fails is ignored: the hand-back's own answer says whether the claim is still the cell's.
 */
export async function contextOrHandBack(
  api: HttpCellApi,
  log: (line: string) => void = (l) => console.error(l),
  every: Every = realEvery,
): Promise<CellContext> {
  const stop = every(() => api.lease({ once: true }).then(() => {}, () => {}), CONTEXT_RENEW_MS);
  try {
    return await api.context();
  } catch (e) {
    const b = contextHandBack(e);
    if (!b) throw e;
    try {
      await api.handBack(b);
      log(`the cell handed back its claim: ${b.message}`);
    } catch (h) {
      log(`the cell couldn't hand back its claim after ${CALL} failed: ${h instanceof Error ? h.message : String(h)}`);
    }
    throw e;
  } finally {
    stop();
  }
}
