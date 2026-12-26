import assert from "node:assert/strict";
import { test } from "node:test";
import { LeaseLost } from "../../cell/api-client.ts";
import { RateLimitedCall, Stop } from "../../cell/retry.ts";
import { cellRepoHost } from "./repo-host.ts";
import type { CellPacing } from "./rate-limit.ts";

const at = (hhmm: string) => new Date(`2026-12-24T${hhmm}:00Z`);

/** A cell's repo host on a fake cell API and a fake GitHub, on a clock the test moves; sleeps move it at once. */
function cell(opts: { hold?: () => Date | null; refuse?: { status: number; headers: Record<string, string>; message: string }; lease?: (now: Date) => { stop: boolean } } = {}) {
  const t = { now: at("14:20"), sent: [] as string[], auth: [] as (string | null)[], reports: [] as unknown[], sleeps: [] as number[], leases: 0, mints: 0 };
  let refuse = opts.refuse;
  const api: CellPacing["api"] = {
    rateLimitHold: async () => {
      const until = opts.hold?.() ?? null;
      return until && until > t.now ? { until: until.toISOString(), remaining: 0, limit: 5000 } : null;
    },
    reportRateLimit: async (a) => void t.reports.push(a),
    lease: async () => {
      t.leases++;
      return opts.lease?.(t.now) ?? { stop: false };
    },
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    t.sent.push(`${init?.method ?? "GET"} ${url.pathname}`);
    t.auth.push(new Headers(init?.headers).get("authorization"));
    if (refuse) {
      const r = refuse;
      refuse = undefined;
      return new Response(JSON.stringify({ message: r.message }), { status: r.status, headers: { "content-type": "application/json", ...r.headers } });
    }
    const body = url.pathname.endsWith("/reviews") ? (init?.method === "POST" ? { id: 1 } : []) : { number: 57, state: "open", merged: false, mergeable: true, head: { sha: "abc" } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  // As the cell API does, POST /github-token is refused while a hold stands.
  const token = async () => {
    let until: Date | null = null;
    try { until = opts.hold?.() ?? null; } catch { /* a cell API that can't be asked holds nothing here */ }
    if (until && until > t.now) throw new RateLimitedCall("POST /github-token", 5, until);
    t.mints++;
    return "ghs_test";
  };
  const host = cellRepoHost(token, {
    api, fetch, now: () => t.now, log: () => {},
    sleep: async (ms) => {
      t.sleeps.push(ms);
      t.now = new Date(t.now.getTime() + ms);
    },
  });
  return { t, host };
}

test("#1166: with no hold, the cell's read of its PR reaches GitHub", async () => {
  const { t, host } = cell();
  assert.equal((await host.prState("acme/widgets", 57, [])).open, true);
  assert.deepEqual(t.sent, ["GET /repos/acme/widgets/pulls/57", "GET /repos/acme/widgets/pulls/57/reviews"]);
  // One token for the method's client, as before the pacing.
  assert.deepEqual(t.auth, ["token ghs_test", "token ghs_test"]);
  assert.equal(t.mints, 1);
});

test("#1166: under a hold longer than a minute, a read sends GitHub nothing and stops the attempt until the hold's time", async () => {
  const { t, host } = cell({ hold: () => at("14:30") });
  await assert.rejects(host.prState("acme/widgets", 57, []), (e: unknown) => e instanceof RateLimitedCall && e.resetAt.getTime() === at("14:30").getTime());
  assert.deepEqual(t.sent, []);
});

test("#1166: a read waits out a hold of a minute or less, then goes", async () => {
  const { t, host } = cell({ hold: () => new Date(at("14:20").getTime() + 30_000) });
  assert.equal((await host.prState("acme/widgets", 57, [])).open, true);
  assert.deepEqual(t.sleeps, [30_000]);
});

test("#1166: a write waits out a long hold and is sent once after it", async () => {
  const { t, host } = cell({ hold: () => at("14:30") });
  await host.postReview({ repo: "acme/widgets", prNumber: 57, commitSha: "abc", body: "ok", comments: [] });
  assert.deepEqual(t.sent, ["POST /repos/acme/widgets/pulls/57/reviews"]);
  assert.equal(t.now.getTime(), at("14:30").getTime());
  // Its token was asked for only after the wait, when the cell API no longer refuses it.
  assert.deepEqual(t.auth, ["token ghs_test"]);
  assert.equal(t.mints, 1);
  // It slept a minute at a time and checked the lease after each.
  assert.equal(t.sleeps.length, 10);
  assert.equal(t.leases, 10);
});

test("#1166: a write whose lease is lost while it waits out a hold sends GitHub nothing and throws LeaseLost then", async () => {
  const { t, host } = cell({
    hold: () => at("14:30"),
    lease: (now) => { if (now >= at("14:23")) throw new LeaseLost("/lease: the lease generation moved on"); return { stop: false }; },
  });
  await assert.rejects(host.postReview({ repo: "acme/widgets", prNumber: 57, commitSha: "abc", body: "ok", comments: [] }), LeaseLost);
  assert.deepEqual(t.sent, []);
  assert.equal(t.now.getTime(), at("14:23").getTime());
});

test("#1166: a write the control plane stops while it waits out a hold sends GitHub nothing and throws Stop then", async () => {
  const { t, host } = cell({ hold: () => at("14:30"), lease: (now) => ({ stop: now >= at("14:22") }) });
  await assert.rejects(host.postReview({ repo: "acme/widgets", prNumber: 57, commitSha: "abc", body: "ok", comments: [] }), Stop);
  assert.deepEqual(t.sent, []);
  assert.equal(t.now.getTime(), at("14:22").getTime());
});

test("#1166: a refusal GitHub gives the cell is reported to the cell API and held by the cell itself", async () => {
  const { t, host } = cell({ refuse: { status: 429, headers: { "retry-after": "300" }, message: "API rate limit exceeded" } });
  await assert.rejects(host.prState("acme/widgets", 57, []), (e: unknown) => e instanceof RateLimitedCall && e.resetAt.getTime() === at("14:25").getTime());
  assert.deepEqual(t.reports, [{ status: 429, headers: { "retry-after": "300", "content-type": "application/json" }, message: "API rate limit exceeded" }]);
  // The cell API answers no hold here, so the cell keeps to its own.
  await assert.rejects(host.prState("acme/widgets", 57, []), RateLimitedCall);
  assert.equal(t.sent.length, 1);
});

test("#1166: a cell API that can't be asked leaves the cell to its own holds", async () => {
  const { t, host } = cell({ hold: () => { throw new Error("cell API down"); } });
  assert.equal((await host.prState("acme/widgets", 57, [])).open, true);
  assert.equal(t.sent.length, 2);
});

test("#1166: a write told of a hold until 14:30 keeps to it when the next ask fails", async () => {
  const held = { until: at("14:30").toISOString(), remaining: 0, limit: 5000 };
  const asks: (() => typeof held | null)[] = [() => null, () => held, () => { throw new Error("GET /rate-limit failed after 5 tries: 503"); }];
  let now = at("14:20");
  const sent: string[] = [];
  const host = cellRepoHost(async () => "ghs_test", {
    now: () => now, log: () => {}, sleep: async (ms) => { now = new Date(now.getTime() + ms); },
    api: { lease: async () => ({ stop: false }), reportRateLimit: async () => {}, rateLimitHold: async () => (asks.length > 1 ? asks.shift()! : asks[0])() },
    fetch: (async (u: string, i: RequestInit) => {
      sent.push(`${i.method} ${new URL(u).pathname} at ${now.toISOString().slice(11, 16)}`);
      return new Response(i.method === "GET" ? "[]" : '{"number":7}', { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  await host.openOrUpdatePr({ repo: "acme/widgets", branch: "b", base: "main", title: "t", body: "b" });
  assert.deepEqual(sent, ["GET /repos/acme/widgets/pulls at 14:20", "POST /repos/acme/widgets/pulls at 14:30"]);
});

test("#1166: a cell told by GET /rate-limit that its lease is lost sends no write", async () => {
  let asks = 0;
  const sent: string[] = [];
  const host = cellRepoHost(async () => "ghs_test", {
    log: () => {},
    api: {
      lease: async () => ({ stop: false }), reportRateLimit: async () => {},
      rateLimitHold: async () => { if (++asks > 1) throw new LeaseLost("GET /rate-limit: this run's lease generation has moved on"); return null; },
    },
    fetch: (async (u: string, i: RequestInit) => {
      sent.push(`${i.method} ${new URL(u).pathname}`);
      return new Response(i.method === "GET" ? "[]" : '{"number":7}', { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  await assert.rejects(host.openOrUpdatePr({ repo: "acme/widgets", branch: "b", base: "main", title: "t", body: "b" }), LeaseLost);
  assert.deepEqual(sent, ["GET /repos/acme/widgets/pulls"]);
});
