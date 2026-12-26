import assert from "node:assert/strict";
import { test } from "node:test";
import { type HandBack, httpCellApi } from "./api-client.ts";
import { contextOrHandBack } from "./context-claim.ts";
import { NetworkError, RateLimitedCall } from "./retry.ts";

const cfg = { controlUrl: "http://cell-api.test", runId: "r1", runToken: "t", generation: 1 };

/** A cell API whose GET /context answers `answer` every time, logging every request and the hand-back it got. */
function cellApi(answer: { status: number; body: unknown } | Error, handBack: number = 200) {
  const requests: string[] = [];
  const handedBack: HandBack[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace("/internal/cells/r1", "");
    requests.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/hand-back") {
      handedBack.push(JSON.parse(String(init?.body)) as HandBack);
      return new Response(JSON.stringify({ ok: true }), { status: handBack });
    }
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof globalThis.fetch;
  const logged: string[] = [];
  const api = httpCellApi(cfg, { fetch, sleep: async () => {}, log: () => {} });
  return { requests, handedBack, logged, run: () => contextOrHandBack(api, (l) => logged.push(l)) };
}

test("a context request the cell API fails with a 502 on every try hands back the claim, naming the call, the status and the error (#950)", async () => {
  const s = cellApi({ status: 502, body: { error: "Bad Gateway: GitHub did not answer" } });
  await assert.rejects(s.run(), NetworkError);
  assert.deepEqual(s.requests, [...Array(5).fill("GET /context"), "POST /hand-back"]);
  const [b] = s.handedBack;
  assert.deepEqual({ ...b, message: undefined }, { call: "GET /context", status: 502, error: "Bad Gateway: GitHub did not answer", resetAt: null, message: undefined });
  assert.match(b.message, /GET \/context/);
  assert.match(b.message, /\b502\b/);
  assert.match(b.message, /Bad Gateway: GitHub did not answer/);
  assert.doesNotMatch(b.message, /reset/i);
});

test("a context request refused for GitHub's rate limit on every try hands back the claim with the reset time (#950)", async () => {
  const s = cellApi({ status: 503, body: { error: "GitHub's rate limit was reached", resetAt: "2026-12-26T14:05:00Z" } });
  await assert.rejects(s.run(), RateLimitedCall);
  const [b] = s.handedBack;
  assert.equal(b.status, 503);
  assert.equal(b.error, "GitHub's rate limit was reached");
  assert.equal(b.resetAt, "2026-12-26T14:05:00.000Z");
  assert.match(b.message, /\b503\b.*resets at 2026-12-26T14:05:00\.000Z/);
});

test("a context request that gets no answer on every try hands back the claim with no status (#950)", async () => {
  const s = cellApi(new TypeError("fetch failed"));
  await assert.rejects(s.run(), NetworkError);
  assert.equal(s.handedBack[0].status, null);
  assert.match(s.handedBack[0].message, /no answer/);
});

test("a context request turned down with a 4xx hands back nothing (#950)", async () => {
  for (const status of [404, 409]) {
    const s = cellApi({ status, body: { error: "no" } });
    await assert.rejects(s.run());
    assert.deepEqual(s.handedBack, []);
  }
});

test("a hand-back the cell API fails is logged, and the context request's error goes on (#950)", async () => {
  const s = cellApi({ status: 500, body: { error: "boom" } }, 500);
  await assert.rejects(s.run(), NetworkError);
  assert.equal(s.logged.length, 1);
  assert.match(s.logged[0], /couldn't hand back its claim/);
});

test("a context request that succeeds hands back nothing (#950)", async () => {
  const s = cellApi({ status: 200, body: { repo: "o/r", nextStage: "green" } });
  assert.equal((await s.run()).nextStage, "green");
  assert.deepEqual(s.requests, ["GET /context"]);
});
