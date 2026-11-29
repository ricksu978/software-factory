import assert from "node:assert/strict";
import { test } from "node:test";
import { Octokit } from "@octokit/core";
import { githubFailed } from "./errors.ts";
import { GITHUB_REQUEST_TIMEOUT_MS, timedFetch } from "./timed.ts";

/** A fetch that never answers until its signal aborts, as a GitHub that hangs. */
const hung = ((_: unknown, init?: RequestInit) =>
  new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;

test("a GitHub request is limited well under the cell's 90 seconds per call", () => {
  assert.ok(GITHUB_REQUEST_TIMEOUT_MS <= 45_000);
});

test("a GitHub that hangs fails within the limit, as an error githubFailed reads as GitHub failing", async () => {
  const octokit = new Octokit({ request: { fetch: timedFetch(50, hung) } });
  const started = Date.now();
  const error = await octokit.request("GET /repos/{owner}/{repo}", { owner: "o", repo: "r" }).then(() => null, (e: unknown) => e);
  assert.ok(Date.now() - started < 2_000);
  assert.ok(githubFailed(error), String(error));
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

test("a body that stalls after the headers fails within the limit as GitHub failing, not as an empty answer", async () => {
  const started = Date.now();
  const got = await ask(timedFetch(50, stalledBody(200)));
  assert.ok(Date.now() - started < 2_000);
  assert.ok("error" in got, `it answered ${JSON.stringify((got as { data: unknown }).data)}`);
  assert.ok(githubFailed(got.error), String(got.error));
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
