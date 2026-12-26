import assert from "node:assert/strict";
import { test } from "node:test";
import { Octokit } from "@octokit/core";
import { githubFailed } from "./errors.ts";
import { GITHUB_REQUEST_TIMEOUT_MS, timedFetch } from "./timed.ts";

/** A fetch that never answers until its signal aborts, as a GitHub that hangs. */
const hung = ((_: unknown, init?: RequestInit) =>
  new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;

/**
 * #1210: a clock the test moves, whose `timeout` stands in for AbortSignal.timeout in timedFetch: each limit's signal
 * aborts, with a TimeoutError as AbortSignal.timeout's does, once the clock is moved to it.
 */
function fakeClock() {
  let now = 0;
  let due: { at: number; abort: AbortController }[] = [];
  return {
    timeout: (ms: number): AbortSignal => {
      const abort = new AbortController();
      due.push({ at: now + ms, abort });
      return abort.signal;
    },
    moveTo(t: number): void {
      now = t;
      const fell = due.filter((d) => d.at <= now);
      due = due.filter((d) => d.at > now);
      for (const d of fell) d.abort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    },
  };
}

/** Lets every callback and promise already queued run, so a request that can end now has ended. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

/**
 * Asks with the limit `limitMs` on a fake clock, and moves the clock to 1 ms short of the limit and then to it, settling
 * after each move: what the request had come to at each point.
 */
async function atTheLimit<T>(limitMs: number, ask: (f: typeof fetch) => Promise<T>, base: typeof fetch) {
  const clock = fakeClock();
  let ended: { got: T } | null = null;
  void ask(timedFetch(limitMs, base, clock.timeout)).then((got) => { ended = { got }; });
  await settle();
  clock.moveTo(limitMs - 1);
  await settle();
  const before = ended as { got: T } | null;
  clock.moveTo(limitMs);
  await settle();
  return { before, at: ended as { got: T } | null };
}

test("a GitHub request is limited well under the cell's 90 seconds per call", () => {
  assert.ok(GITHUB_REQUEST_TIMEOUT_MS <= 45_000);
});

test("a GitHub that hangs fails at the request's limit, not before, as an error githubFailed reads as GitHub failing", async () => {
  const { before, at } = await atTheLimit(GITHUB_REQUEST_TIMEOUT_MS, (f) => ask(f), hung);
  assert.equal(before, null, `it ended before the limit: ${JSON.stringify(before)}`);
  assert.ok(at, "it hadn't failed once the clock reached the limit");
  assert.ok("error" in at.got, `it answered ${JSON.stringify(at.got)}`);
  assert.ok(githubFailed(at.got.error), String(at.got.error));
});

test("the limit keeps a signal the caller passed", async () => {
  const caller = new AbortController();
  const pending = timedFetch(60_000, hung)("https://api.github.com/", { signal: caller.signal });
  caller.abort();
  await assert.rejects(pending);
});

/** A fetch that sends `status` and its headers at once, then streams `sent` and holds back the rest until aborted. */
function stalledBody(status: number, sent = "", end?: "cut"): typeof fetch {
  return (async (_: unknown, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (sent) controller.enqueue(new TextEncoder().encode(sent));
        if (end === "cut") controller.error(new TypeError("terminated"));
        init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
      },
    });
    return new Response(body, { status, headers: { "content-type": "application/json; charset=utf-8" } });
  }) as unknown as typeof fetch;
}

const ask = (f: typeof fetch) => new Octokit({ request: { fetch: f } })
  .request("GET /repos/{owner}/{repo}", { owner: "o", repo: "r" }).then((r) => ({ data: r.data as unknown }), (e: unknown) => ({ error: e }));

test("a body that stalls after the headers fails at the request's limit, not before, as GitHub failing, not as an empty answer", async () => {
  const { before, at } = await atTheLimit(GITHUB_REQUEST_TIMEOUT_MS, (f) => ask(f), stalledBody(200));
  assert.equal(before, null, `it ended before the limit: ${JSON.stringify(before)}`);
  assert.ok(at, "it hadn't failed once the clock reached the limit");
  assert.ok("error" in at.got, `it answered ${JSON.stringify((at.got as { data: unknown }).data)}`);
  assert.ok(githubFailed(at.got.error), String(at.got.error));
});

test("a body that stalls halfway gives none of the half that arrived", async () => {
  const got = await ask(timedFetch(50, stalledBody(200, '{"name":')));
  assert.ok("error" in got && githubFailed(got.error), JSON.stringify(got));
});

test("a body cut off partway fails as GitHub failing", async () => {
  const got = await ask(timedFetch(60_000, stalledBody(200, '{"name":', "cut")));
  assert.ok("error" in got && githubFailed(got.error), JSON.stringify(got));
});

test("a 404 whose body stalls fails as GitHub failing, not as GitHub's 404", async () => {
  const got = await ask(timedFetch(50, stalledBody(404)));
  assert.ok("error" in got && githubFailed(got.error), JSON.stringify(got));
});

test("a body that finishes within the limit reads as it does whole, keeping status, headers and url", async () => {
  const base = (async () => {
    const r = new Response('{"name":"r"}', { status: 200, headers: { "content-type": "application/json", "x-github-request-id": "abc" } });
    Object.defineProperty(r, "url", { value: "https://api.github.com/repos/o/r" });
    return r;
  }) as unknown as typeof fetch;
  const r = await timedFetch(60_000, base)("https://api.github.com/repos/o/r");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-github-request-id"), "abc");
  assert.equal(r.url, "https://api.github.com/repos/o/r");
  assert.deepEqual(await r.json(), { name: "r" });
});

test("a 204 with no body still reads as a 204", async () => {
  const base = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
  const r = await timedFetch(60_000, base)("https://api.github.com/");
  assert.equal(r.status, 204);
});
