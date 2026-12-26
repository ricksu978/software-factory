import assert from "node:assert/strict";
import { test } from "node:test";
import { httpCellApi, LeaseLost, Rejected, rejectedReport } from "./api-client.ts";
import { NetworkError, RateLimitedCall } from "./retry.ts";

const cfg = { controlUrl: "http://cell-api.test", runId: "r1", runToken: "t", generation: 1 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** A fetch that answers each try from `answers` in turn, the last one ever after, and logs every try. */
function scripted(answers: (number | Error)[]) {
  const tries: { url: string; body: unknown }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    tries.push({ url, body: init?.body });
    const a = answers[Math.min(tries.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a === 200 ? json(200, { status: "success", ok: true, stop: false }) : json(a, { error: `answered ${a}` });
  }) as typeof globalThis.fetch;
  const slept: number[] = [];
  return { tries, slept, api: httpCellApi(cfg, { fetch, sleep: async (ms) => void slept.push(ms), log: () => {} }) };
}

for (const status of [500, 502, 503, 504]) {
  test(`a ${status} is tried again after a wait`, async () => {
    const s = scripted([status, 200]);
    assert.equal((await s.api.checks("abc")).status, "success");
    assert.equal(s.tries.length, 2);
    assert.equal(s.slept.length, 1);
  });
}

test("a connection that fails or times out is tried again, with the same request", async () => {
  const s = scripted([new TypeError("fetch failed"), new DOMException("timed out", "TimeoutError"), 200]);
  await s.api.stage({ stageId: "green", attempt: 1, status: "started", model: "m", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0 });
  assert.equal(s.tries.length, 3);
  assert.equal(new Set(s.tries.map((t) => `${t.url} ${t.body}`)).size, 1);
});

test("a call that fails on every try ends with NetworkError naming the call and the tries", async () => {
  const s = scripted([503]);
  await assert.rejects(s.api.checks("abc"), (e: unknown) =>
    e instanceof NetworkError && /^GET \/checks failed on a network or GitHub error after 5 tries: GET \/checks\?sha=abc: 503/.test(e.message));
  assert.equal(s.tries.length, 5);
  assert.ok(s.slept.reduce((a, b) => a + b, 0) >= 120_000);
});

for (const status of [400, 401, 403, 404]) {
  test(`a ${status} after a 503 isn't tried again`, async () => {
    const s = scripted([503, status]);
    await assert.rejects(s.api.checks("abc"), (e: unknown) => e instanceof Rejected && e.route === "GET /checks" && e.status === status);
    assert.equal(s.tries.length, 2);
  });
}

test("the shared rejected-report handler makes a 409 a lost lease (#806)", () => {
  const e = rejectedReport("POST /stage", 409, JSON.stringify({ error: "the lease generation moved on" }));
  assert.ok(e instanceof LeaseLost);
  assert.match(e.message, /^POST \/stage: /);
});

test("the shared rejected-report handler makes any other 4xx Rejected, with the route, the status and the cell API's reason (#806)", () => {
  const e = rejectedReport("POST /transition", 422, JSON.stringify({ error: "question body is too long" }));
  assert.ok(e instanceof Rejected);
  assert.deepEqual({ route: e.route, status: e.status, why: e.why }, { route: "POST /transition", status: 422, why: "question body is too long" });
  assert.equal(e.message, 'POST /transition: 422 "question body is too long"');
});

test("the shared rejected-report handler quotes a reason given as plain text as it came (#806)", () => {
  const e = rejectedReport("POST /stage", 400, "bad stage report");
  assert.ok(e instanceof Rejected);
  assert.equal(e.why, "bad stage report");
});

// #806: every report method hands a 4xx answer to the shared rejected-report handler, sends the report once, and logs
// the refusal with its route, the run's id, the status and the reason.
const REPORTS: { method: string; route: string; send: (api: ReturnType<typeof httpCellApi>) => Promise<unknown> }[] = [
  { method: "stage", route: "POST /stage", send: (api) => api.stage({ stageId: "red", attempt: 1, status: "passed", model: "m", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0 }) },
  { method: "transition", route: "POST /transition", send: (api) => api.transition({ event: "blocked", question: { kind: "needs_input", body: "Why?" } }) },
  { method: "policyResults", route: "POST /policy-results", send: (api) => api.policyResults({ file: "dod", source: "repo", stageId: "green", attempt: 1, checkedSha: "c0ffee1", verdicts: [] }) },
  { method: "pr", route: "POST /pr", send: (api) => api.pr({ prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" }) },
  { method: "release", route: "POST /release", send: (api) => api.release() },
  { method: "handBack", route: "POST /hand-back", send: (api) => api.handBack({ call: "GET /context", status: 502, error: "Bad Gateway", resetAt: null, message: "GET /context failed" }) },
  { method: "moveSop", route: "POST /sop-move", send: (api) => api.moveSop({ from: "0.1.0", to: "0.2.0" }) },
  { method: "upload", route: "POST /upload-url", send: (api) => api.upload({ kind: "report", stageId: "red", attempt: 1, body: "{}" }) },
  { method: "reportRateLimit", route: "POST /rate-limit", send: (api) => api.reportRateLimit({ status: 429, headers: { "retry-after": "300" } }) },
];

// The client's methods that read, or ask the cell API to act, rather than report. Any other method needs an entry above.
const NOT_REPORTS = new Set(["lease", "context", "githubToken", "checks", "pendingChecks", "ciChecks", "rerunFailedChecks", "fileFlaky", "rateLimitHold", "prText"]);
test("every report method of the client has a 4xx test through the shared rejected-report handler (#806)", () => {
  const methods = Object.keys(httpCellApi(cfg)).filter((m) => !NOT_REPORTS.has(m)).sort();
  assert.deepEqual(methods, REPORTS.map((r) => r.method).sort(), "a report method of the client has no entry in REPORTS");
});

for (const r of REPORTS) {
  for (const status of [400, 403, 404, 422]) {
    test(`${r.method} answered ${status} goes through the shared rejected-report handler, once, and is logged (#806)`, async () => {
      const tries: string[] = [];
      const logged: string[] = [];
      const fetch = (async (url: string, init?: RequestInit) => {
        tries.push(`${init?.method} ${url}`);
        return json(status, { error: "not as sent" });
      }) as typeof globalThis.fetch;
      const api = httpCellApi(cfg, { fetch, sleep: async () => {}, log: (l) => void logged.push(l) });
      await assert.rejects(r.send(api), (e: unknown) => e instanceof Rejected && e.route === r.route && e.status === status && e.why === "not as sent");
      assert.equal(tries.length, 1);
      assert.equal(logged.length, 1);
      assert.ok(logged[0]!.includes(r.route) && logged[0]!.includes(cfg.runId) && logged[0]!.includes(` ${status} `) && logged[0]!.includes('"not as sent"'), logged[0]);
    });
  }

  test(`${r.method} answered 409 is a lost lease, logged as no refusal (#806)`, async () => {
    const logged: string[] = [];
    const fetch = (async () => json(409, { error: "the lease generation moved on" })) as unknown as typeof globalThis.fetch;
    await assert.rejects(r.send(httpCellApi(cfg, { fetch, sleep: async () => {}, log: (l) => void logged.push(l) })), LeaseLost);
    assert.deepEqual(logged, []);
  });
}

test("fileFlaky posts the commit and its re-runs to /flaky and answers what became of each test (#1065)", async () => {
  const sent: { url: string; body: unknown }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    return json(200, { outcomes: [{ test: "t", issue: 1001, action: "filed" }] });
  }) as unknown as typeof globalThis.fetch;
  const rerun = { check: "ci", sha: "c0ffee1", firstRunUrl: "u1", rerunUrl: "u2", tests: ["t"] };
  assert.deepEqual(await httpCellApi(cfg, { fetch }).fileFlaky!("c0ffee1", [rerun]), [{ test: "t", issue: 1001, action: "filed" }]);
  assert.ok(sent[0].url.endsWith("/flaky"), sent[0].url);
  // The control plane reads the re-run's URL from the repo host, so the cell doesn't send one.
  assert.deepEqual(sent[0].body, { sha: "c0ffee1", reruns: [{ check: "ci", firstRunUrl: "u1", tests: ["t"] }] });
});

test("a 409 after a 503 is LeaseLost at once", async () => {
  const s = scripted([503, 409]);
  await assert.rejects(s.api.checks("abc"), LeaseLost);
  assert.equal(s.tries.length, 2);
});

test("lease({ once: true }) tries once, for the renewal loop's own tolerance", async () => {
  const s = scripted([503, 200]);
  await assert.rejects(s.api.lease({ once: true }), (e: unknown) => !(e instanceof NetworkError));
  assert.equal(s.tries.length, 1);
  assert.deepEqual(await s.api.lease(), { stop: false });
});

test("#701: checks and ciChecks with { once: true } fail at once on a GitHub error, with one try and no wait", async () => {
  for (const read of [(s: ReturnType<typeof scripted>) => s.api.checks("abc", { once: true }), (s: ReturnType<typeof scripted>) => s.api.ciChecks!("abc", undefined, { once: true })]) {
    const s = scripted([502]);
    await assert.rejects(read(s), /502/);
    assert.equal(s.tries.length, 1);
    assert.deepEqual(s.slept, []);
  }
});

test("lease passes on restarting from the cell API's reply, so the cell ends at the stage boundary (PBI 301)", async () => {
  const fetch = (async () => json(200, { ok: true, stop: false, restarting: true })) as unknown as typeof globalThis.fetch;
  assert.deepEqual(await httpCellApi(cfg, { fetch }).lease(), { stop: false, restarting: true });
});

test("lease passes on mainRed from the cell API's reply, so the cell ends its claim before asking for sign-off (PBI 562)", async () => {
  const fetch = (async () => json(200, { ok: true, stop: false, restarting: true, mainRed: true })) as unknown as typeof globalThis.fetch;
  assert.deepEqual(await httpCellApi(cfg, { fetch }).lease(), { stop: false, restarting: true, mainRed: true });
});

test("prText reads the run's own PR's title and body from GET /pr-text, word for word (PBI 838)", async () => {
  const urls: string[] = [];
  const fetch = (async (url: string) => {
    urls.push(url);
    return json(200, { title: "Fix `x` — naïve", body: "" });
  }) as typeof globalThis.fetch;
  const api = httpCellApi(cfg, { fetch, sleep: async () => {}, log: () => {} });
  assert.deepEqual(await api.prText(57), { title: "Fix `x` — naïve", body: "" });
  assert.deepEqual(urls, ["http://cell-api.test/internal/cells/r1/pr-text?pr=57"]);
});

test("prText is tried again after a 5xx, and a 4xx turns it down at once (PBI 838)", async () => {
  const s = scripted([503, 400]);
  await assert.rejects(s.api.prText(57), (e: unknown) => e instanceof Rejected && e.route === "GET /pr-text" && e.status === 400);
  assert.equal(s.tries.length, 2);
  assert.equal(s.slept.length, 1);
});

test("prText turns down an answer that holds no title and body (PBI 838)", async () => {
  const s = scripted([200]);
  await assert.rejects(s.api.prText(57), /no title and body/);
});

test("#1167: the cell API's 503 for GitHub's rate limit on every try ends with RateLimitedCall naming the reset", async () => {
  const resetAt = "2026-11-14T14:30:00.000Z";
  const fetch = (async () => json(503, { error: `GitHub's rate limit was reached for installation 1; it resets at ${resetAt}`, resetAt })) as typeof globalThis.fetch;
  const api = httpCellApi(cfg, { fetch, sleep: async () => {}, log: () => {} });
  await assert.rejects(api.checks("abc"), (e: unknown) => e instanceof RateLimitedCall && e.what === "GET /checks" && e.resetAt.toISOString() === resetAt);
});

test("#1167: a 503 with a resetAt that isn't a time is a plain GitHub error", async () => {
  const fetch = (async () => json(503, { error: "down", resetAt: "soon" })) as typeof globalThis.fetch;
  const api = httpCellApi(cfg, { fetch, sleep: async () => {}, log: () => {} });
  await assert.rejects(api.checks("abc"), (e: unknown) => e instanceof NetworkError);
});
