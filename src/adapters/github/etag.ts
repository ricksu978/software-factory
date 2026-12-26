// #1106: the answers GitHub gave to plain reads, each with its ETag, so a read of the same URL and Accept header on the
// same token asks again with `If-None-Match` and a 304, which doesn't count against the API limit, is answered from what's remembered.
// Only a GET is asked again: a POST, PUT, PATCH or DELETE, and GraphQL, which is a POST, go out as the caller sent them
// and are never remembered. An answer is keyed by the request's Authorization header (hashed, so no token is held),
// its URL and its Accept header, so an answer remembered for one installation or token is never sent, nor its ETag, for
// another, and a PR read as a diff never shares an entry with the same PR read as JSON.
import { createHash } from "node:crypto";

/** At most this many answers are remembered; reading a new URL past it drops the answer used longest ago. */
export const ETAG_ANSWERS = 500;

/** An answer bigger than this is never remembered: CI reads are small, while job logs, compare diffs and file contents
 *  can be megabytes, and would otherwise fill the cache every client shares. */
export const ETAG_ANSWER_BYTES = 256 * 1024;

/** The remembered answers' bodies together hold at most this many bytes; past it the answer used longest ago is dropped. */
export const ETAG_TOTAL_BYTES = 32 * 1024 * 1024;

/** The worker prints this as it starts (src/worker/start-lines/1106.ts). */
export const ETAG_LINE = `GitHub reads ask again with the last answer's ETag: up to ${ETAG_ANSWERS} answers remembered (${ETAG_TOTAL_BYTES / 1024 / 1024} MiB, none over ${ETAG_ANSWER_BYTES / 1024} KiB or redirected), one per token, URL and Accept header, a 304 answered from the remembered one`;

type Answer = { etag: string; status: number; statusText: string; headers: [string, string][]; body: ArrayBuffer };

/** The remembered answers, keyed by token, URL and Accept header. One serves every GitHub client the factory builds. */
export type EtagCache = {
  readonly max: number;
  readonly maxBytes: number;
  size(): number;
  /** The bytes the remembered answers' bodies hold together. */
  bytes(): number;
  /** The answer remembered under `key`, now counted as used most recently. */
  get(key: string): Answer | undefined;
  /** Remember `answer` under `key`, dropping the answers used longest ago past `max` answers or `maxBytes` bytes. */
  set(key: string, answer: Answer): void;
  /** #1318: how many remembered answers were dropped to make room, since the store was made. */
  dropped(): number;
};

export function etagCache(max: number = ETAG_ANSWERS, maxBytes: number = ETAG_TOTAL_BYTES): EtagCache {
  // A Map keeps insertion order, so deleting and setting a key on use keeps the one used longest ago first.
  const answers = new Map<string, Answer>();
  let bytes = 0;
  let dropped = 0;
  const drop = (key: string) => {
    const a = answers.get(key);
    if (!a) return;
    bytes -= a.body.byteLength;
    answers.delete(key);
  };
  return {
    max,
    maxBytes,
    size: () => answers.size,
    bytes: () => bytes,
    get(key) {
      const a = answers.get(key);
      if (a) {
        answers.delete(key);
        answers.set(key, a);
      }
      return a;
    },
    set(key, answer) {
      drop(key);
      if (answer.body.byteLength > maxBytes) return;
      answers.set(key, answer);
      bytes += answer.body.byteLength;
      while (answers.size > max || bytes > maxBytes) {
        drop(answers.keys().next().value!);
        dropped++;
      }
    },
    dropped: () => dropped,
  };
}

function requestParts(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  const req = input instanceof Request ? input : null;
  const url = req ? req.url : String(input);
  const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
  const headers = new Headers(req?.headers);
  new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
  return { url, method, headers };
}

const keyOf = (auth: string, url: string, accept: string) => `${createHash("sha256").update(auth).digest("hex")} ${url} ${accept}`;

function fromAnswer(a: Answer, url: string): Response {
  const res = new Response(a.body.slice(0), { status: a.status, statusText: a.statusText, headers: a.headers });
  Object.defineProperty(res, "url", { value: url });
  return res;
}

/** `fetch`, but asking again with the remembered ETag on a plain read, and answering a 304 from the remembered answer. */
export function etagFetch(cache: EtagCache, base: typeof fetch = fetch, maxAnswerBytes: number = ETAG_ANSWER_BYTES): typeof fetch {
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const { url, method, headers } = requestParts(input, init);
    // A read the caller already asks conditionally is theirs to answer.
    if (method !== "GET" || headers.has("if-none-match")) return base(input, init);
    const key = keyOf(headers.get("authorization") ?? "", url, headers.get("accept") ?? "");
    const known = cache.get(key);
    if (known) headers.set("if-none-match", known.etag);
    const res = await base(input, { ...init, method, headers });
    // A 304 to a read that sent no remembered ETag passes through as GitHub sent it: it is never filled with an answer
    // remembered for another token, URL or Accept header.
    if (res.status === 304 && known) return fromAnswer(known, res.url || url);
    const etag = res.headers.get("etag");
    if (res.status !== 200 || !etag) return res;
    // A redirected answer (a job log on blob storage) and one too big to remember pass through as they came, unread.
    if (res.redirected) return res;
    const length = Number(res.headers.get("content-length"));
    if (length > maxAnswerBytes) return res;
    const body = await res.arrayBuffer();
    if (body.byteLength > maxAnswerBytes) return fromAnswer({ etag, status: res.status, statusText: res.statusText, headers: [...res.headers], body }, res.url || url);
    const answer: Answer = { etag, status: res.status, statusText: res.statusText, headers: [...res.headers], body };
    cache.set(key, answer);
    return fromAnswer(answer, res.url || url);
  };
  return wrapped as typeof fetch;
}
