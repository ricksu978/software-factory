import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { startProvider, type Provider } from "../../features/fixtures/pbi-288-provider.ts";
import { startApi, type StandInApi } from "../../features/fixtures/pbi-289-api.ts";
import { streamTestSettings, writeStreamRecord } from "../../features/fixtures/pbi-819-stream-test.ts";
import { createBff, MAX_WEBHOOK, SIGNIN_COOKIE } from "./app.ts";
import { hashSessionId, openRefreshToken, SESSION_COOKIE, type NewSession, type Session, type SessionStore } from "./session.ts";

const ORIGIN = "http://localhost:7400";
const KEY = randomBytes(32).toString("base64");

function memory(): SessionStore & { rows: Map<string, NewSession>; failing?: boolean; failSaves: number; findFails: boolean } {
  const rows = new Map<string, NewSession>();
  const store = {
    rows,
    failing: false,
    /** How many of the next saves of refreshed tokens fail. */
    failSaves: 0,
    /** Whether a lookup fails. */
    findFails: false,
    async create(s: NewSession) {
      if (store.failing) throw new Error("permission denied for table session");
      rows.set(s.cookieHash, s);
    },
    async find(h: string): Promise<Session | null> {
      if (store.findFails) throw new Error("connection terminated unexpectedly");
      const s = rows.get(h);
      return s ? { ...s } : null;
    },
    async updateTokens(h: string, t: Pick<Session, "accessToken" | "accessTokenExpiresAt" | "refreshTokenEncrypted">) {
      if (store.failSaves > 0) {
        store.failSaves--;
        throw new Error("could not serialize access due to concurrent update");
      }
      const s = rows.get(h);
      if (s) rows.set(h, { ...s, ...t });
    },
    async remove(h: string) {
      rows.delete(h);
    },
  };
  return store;
}

let provider: Provider;
let api: StandInApi;
let store: ReturnType<typeof memory>;
let app: ReturnType<typeof createBff>;

before(async () => {
  provider = await startProvider("alice");
  api = await startApi();
});
after(async () => {
  await provider.stop();
  await api.stop();
});
beforeEach(() => {
  store = memory();
  api.calls.length = 0;
  provider.tokenRequests.length = 0;
  app = createBff({
    issuer: provider.issuer, clientId: "dashboard", clientSecret: "s", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
    sessions: store, apiUrl: api.url,
  });
});

type Jar = Map<string, string>;
const cookieHeader = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

function absorb(jar: Jar, r: Response): string[] {
  const set = r.headers.getSetCookie();
  for (const raw of set) {
    const [pair] = raw.split(";");
    const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
    if (/max-age=0/i.test(raw)) jar.delete(name);
    else jar.set(name, value);
  }
  return set;
}

async function get(jar: Jar, path: string, init: RequestInit = {}): Promise<Response> {
  const r = await app.request(new URL(path, ORIGIN).href, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: cookieHeader(jar) } });
  absorb(jar, r);
  return r;
}

/** Login, the provider's authorize, and the callback. Returns the callback's answer. */
async function signIn(jar: Jar): Promise<Response> {
  const login = await get(jar, "/auth/login");
  assert.equal(login.status, 302);
  const back = await fetch(login.headers.get("location")!, { redirect: "manual" });
  const cb = new URL(back.headers.get("location")!);
  return get(jar, cb.pathname + cb.search);
}

test("login sends the browser to the provider with a code request, PKCE, state, nonce and the callback", async () => {
  const jar: Jar = new Map();
  const r = await get(jar, "/auth/login");
  const to = new URL(r.headers.get("location")!);
  assert.equal(`${to.origin}${to.pathname}`, provider.authorizationEndpoint);
  assert.equal(to.searchParams.get("response_type"), "code");
  assert.equal(to.searchParams.get("client_id"), "dashboard");
  assert.equal(to.searchParams.get("scope"), "openid");
  assert.equal(to.searchParams.get("code_challenge_method"), "S256");
  assert.ok(to.searchParams.get("state") && to.searchParams.get("nonce") && to.searchParams.get("code_challenge"));
  assert.equal(to.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
  const set = r.headers.getSetCookie().join("\n");
  assert.match(set, new RegExp(`${SIGNIN_COOKIE}=`));
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /Max-Age=600/);
});

test("a completed sign-in stores a session, sets only the session cookie, and seals the refresh token", async () => {
  provider.next.refreshToken = "rt-1";
  const jar: Jar = new Map();
  const r = await signIn(jar);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/");
  assert.deepEqual([...jar.keys()], [SESSION_COOKIE]);
  const set = r.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  assert.match(set, /Path=\//);
  assert.doesNotMatch(set, /Secure/);
  const row = store.rows.get(hashSessionId(jar.get(SESSION_COOKIE)!))!;
  assert.equal(row.issuer, provider.issuer);
  assert.equal(row.subject, provider.subjectOf("alice"));
  assert.equal(openRefreshToken(KEY, row.refreshTokenEncrypted!), "rt-1");
  const who = await get(jar, "/auth/session");
  assert.deepEqual(await who.json(), { issuer: provider.issuer, subject: provider.subjectOf("alice") });
});

test("a sign-in with no refresh token stores none", async () => {
  provider.next.refreshToken = null;
  await signIn(new Map());
  assert.equal([...store.rows.values()][0].refreshTokenEncrypted, null);
});

for (const kind of ["opaque", "dotted"] as const) {
  test(`a sign-in whose access token is ${kind} is refused because it isn't a JWT`, async () => {
    provider.next.accessToken = kind;
    const jar: Jar = new Map();
    const r = await signIn(jar);
    assert.equal(r.status, 401);
    assert.match(await r.text(), /JWT/);
    assert.equal(store.rows.size, 0);
    assert.ok(!jar.has(SESSION_COOKIE));
  });
}

test("a callback with the wrong state, no sign-in cookie, a provider error or a different nonce is refused", async () => {
  const wrongState = new Map<string, string>();
  const login = await get(wrongState, "/auth/login");
  const state = new URL(login.headers.get("location")!).searchParams.get("state");
  assert.equal((await get(wrongState, `/auth/callback?code=x&state=not-${state}`)).status, 400);
  assert.equal((await get(new Map(), "/auth/callback?code=x&state=y")).status, 400);
  const denied = new Map<string, string>();
  const l2 = await get(denied, "/auth/login");
  const s2 = new URL(l2.headers.get("location")!).searchParams.get("state");
  assert.equal((await get(denied, `/auth/callback?error=access_denied&state=${s2}`)).status, 401);
  provider.next.differentNonce = true;
  assert.equal((await signIn(new Map())).status, 401);
  assert.equal(store.rows.size, 0);
});

test("a sign-in fails when the session can't be stored", async () => {
  store.failing = true;
  const jar: Jar = new Map();
  assert.equal((await signIn(jar)).status, 500);
  assert.ok(!jar.has(SESSION_COOKIE));
});

test("logout deletes the session and clears the cookie, and refuses another origin", async () => {
  const jar: Jar = new Map();
  await signIn(jar);
  const copy = jar.get(SESSION_COOKIE)!;
  assert.equal((await get(new Map(jar), "/auth/logout", { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal(store.rows.size, 1);
  const r = await get(jar, "/auth/logout", { method: "POST", headers: { origin: ORIGIN } });
  assert.equal(r.status, 204);
  assert.match(r.headers.getSetCookie().join("\n"), new RegExp(`${SESSION_COOKIE}=; Max-Age=0; Path=/`));
  assert.equal(store.rows.size, 0);
  assert.equal((await get(new Map([[SESSION_COOKIE, copy]]), "/auth/session")).status, 401);
});

test("the session route answers 401 without a session cookie or with one never issued", async () => {
  assert.equal((await get(new Map(), "/auth/session")).status, 401);
  assert.equal((await get(new Map([[SESSION_COOKIE, "made-up"]]), "/auth/session")).status, 401);
});

test("a callback whose provider discovery fails answers 502 and clears the sign-in cookie", async () => {
  const jar: Jar = new Map();
  const login = await get(jar, "/auth/login");
  const state = new URL(login.headers.get("location")!).searchParams.get("state");
  assert.ok(jar.has(SIGNIN_COOKIE));
  const down = createBff({
    issuer: provider.issuer, clientId: "dashboard", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"), sessions: store,
    fetch: async () => { throw new Error("connect ECONNREFUSED"); },
  });
  const r = await down.request(new URL(`/auth/callback?code=x&state=${state}`, ORIGIN).href, { headers: { cookie: cookieHeader(jar) } });
  assert.equal(r.status, 502);
  absorb(jar, r);
  assert.ok(!jar.has(SIGNIN_COOKIE));
  assert.equal(store.rows.size, 0);
});

// ---- /bff: the Origin guard, the session check, the refresh and the forward to the API (step 7b) ----

/** A signed-in jar, and the hash its session row is stored under. */
async function signedIn(): Promise<{ jar: Jar; hash: string }> {
  const jar: Jar = new Map();
  assert.equal((await signIn(jar)).status, 302);
  api.calls.length = 0;
  provider.tokenRequests.length = 0;
  return { jar, hash: hashSessionId(jar.get(SESSION_COOKIE)!) };
}

const refreshes = () => provider.tokenRequests.filter((t) => t.form.grant_type === "refresh_token");

test("a /bff/v1 call without a session, or with one never issued, gets 401 and doesn't reach the API", async () => {
  assert.equal((await get(new Map(), "/bff/v1/floor")).status, 401);
  assert.equal((await get(new Map([[SESSION_COOKIE, "made-up"]]), "/bff/v1/floor")).status, 401);
  assert.equal((await get(new Map(), "/bff/v1/items/1/hold", { method: "POST", headers: { origin: ORIGIN } })).status, 401);
  assert.equal(api.calls.length, 0);
});

test("a signed-in call goes to the API's /v1 with its query and the session's bearer token, and no cookie", async () => {
  const { jar, hash } = await signedIn();
  api.answer("GET", "/v1/items?state=Green&page=2", { status: 403, body: '{"error":"no access"}' });
  const r = await get(jar, "/bff/v1/items?state=Green&page=2", { headers: { authorization: "Bearer forged" } });
  assert.equal(r.status, 403);
  assert.equal(await r.text(), '{"error":"no access"}');
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.equal(api.calls.length, 1);
  const k = api.calls[0];
  assert.equal(`${k.method} ${k.url}`, "GET /v1/items?state=Green&page=2");
  assert.equal(k.headers.authorization, `Bearer ${store.rows.get(hash)!.accessToken}`);
  assert.equal(k.headers.cookie, undefined);
  assert.equal(refreshes().length, 0);
});

test("a state-changing call from the BFF's own origin goes to the API with its method and body", async () => {
  const { jar } = await signedIn();
  const r = await get(jar, "/bff/v1/items/482/hold", {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: '{"reason":"x"}',
  });
  assert.equal(r.status, 200);
  const k = api.calls[0];
  assert.equal(`${k.method} ${k.url}`, "POST /v1/items/482/hold");
  assert.equal(k.body, '{"reason":"x"}');
  assert.equal(k.headers["content-type"], "application/json");
  assert.equal(k.headers.origin, undefined);
});

test("a state-changing /bff call from another origin, or with none, gets 403, while a read from another origin goes through", async () => {
  const { jar } = await signedIn();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal((await get(jar, "/bff/v1/items/1/hold", { method, headers: { origin: "https://evil.example" } })).status, 403, method);
  }
  assert.equal((await get(jar, "/bff/v1/items/1/hold", { method: "POST" })).status, 403);
  assert.equal((await get(jar, "/bff/v1/items/1/hold", { method: "POST", headers: { origin: "http://localhost:7403" } })).status, 403);
  assert.equal((await get(jar, "/bff/v2/anything", { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await get(new Map(), "/bff/v1/x", { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal(api.calls.length, 0);
  assert.equal((await get(jar, "/bff/v1/floor", { headers: { origin: "https://evil.example" } })).status, 200);
  assert.equal(api.calls.length, 1);
});

for (const left of [30, -10]) {
  test(`a token with ${left} seconds left is refreshed, kept with the new sealed refresh token, and the call carries the new one`, async () => {
    const { jar, hash } = await signedIn();
    const row = store.rows.get(hash)!;
    const old = openRefreshToken(KEY, row.refreshTokenEncrypted!);
    row.accessTokenExpiresAt = new Date(Date.now() + left * 1000);
    provider.nextRefresh.accessToken = "at-2";
    provider.nextRefresh.refreshToken = "rt-2";
    provider.nextRefresh.expiresIn = 300;
    const before = Date.now();
    assert.equal((await get(jar, "/bff/v1/floor")).status, 200);
    const after = Date.now();
    assert.equal(refreshes().length, 1);
    assert.equal(refreshes()[0].form.refresh_token, old);
    assert.equal(api.calls[0].headers.authorization, "Bearer at-2");
    const now = store.rows.get(hash)!;
    assert.equal(now.accessToken, "at-2");
    assert.equal(openRefreshToken(KEY, now.refreshTokenEncrypted!), "rt-2");
    // #1210: the new token expires the 300 seconds it was given after a time the BFF read during the refresh, which lies
    // between the clock's readings around the call, however long the call took.
    const expires = now.accessTokenExpiresAt.getTime();
    assert.ok(expires >= before + 300_000 && expires <= after + 300_000,
      `the refreshed token expires at ${new Date(expires).toISOString()}, not 300 seconds after a time between ${new Date(before).toISOString()} and ${new Date(after).toISOString()}`);
    assert.equal((await get(jar, "/bff/v1/floor")).status, 200);
    assert.equal(refreshes().length, 1);
    assert.equal(api.calls[1].headers.authorization, "Bearer at-2");
  });
}

test("a token with more than 60 seconds left isn't refreshed", async () => {
  const { jar, hash } = await signedIn();
  store.rows.get(hash)!.accessTokenExpiresAt = new Date(Date.now() + 61_000);
  assert.equal((await get(jar, "/bff/v1/floor")).status, 200);
  assert.equal(refreshes().length, 0);
});

test("two calls at once with a token about to expire share one refresh", async () => {
  const { jar, hash } = await signedIn();
  store.rows.get(hash)!.accessTokenExpiresAt = new Date(Date.now() + 10_000);
  const [a, b] = await Promise.all([get(new Map(jar), "/bff/v1/floor"), get(new Map(jar), "/bff/v1/floor")]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(refreshes().length, 1);
});

test("a refused refresh, or no refresh token with a token about to expire, gets 401 and isn't forwarded", async () => {
  const { jar, hash } = await signedIn();
  store.rows.get(hash)!.accessTokenExpiresAt = new Date(Date.now() + 30_000);
  provider.nextRefresh.refuse = true;
  assert.equal((await get(jar, "/bff/v1/floor")).status, 401);
  store.rows.get(hash)!.refreshTokenEncrypted = null;
  assert.equal((await get(jar, "/bff/v1/floor")).status, 401);
  assert.equal(api.calls.length, 0);
});

/** Runs fn with console.error collected, and hands back what it logged. */
async function logged(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.error = was;
  }
  return lines;
}

/** Signs in and leaves the session's access token 30 seconds from expiry, with the next refresh giving at-2 and rt-2. */
async function aboutToRefresh(): Promise<{ jar: Jar; hash: string; old: string }> {
  const { jar, hash } = await signedIn();
  const row = store.rows.get(hash)!;
  row.accessTokenExpiresAt = new Date(Date.now() + 30_000);
  provider.nextRefresh.accessToken = "at-2";
  provider.nextRefresh.refreshToken = "rt-2";
  provider.nextRefresh.expiresIn = 300;
  return { jar, hash, old: openRefreshToken(KEY, row.refreshTokenEncrypted!) };
}

test("a failed save of refreshed tokens gets 503 naming the session store, is logged as the store's, and keeps the cookie", async () => {
  const { jar } = await aboutToRefresh();
  store.failSaves = 1;
  let r: Response | undefined;
  const lines = await logged(async () => {
    r = await get(jar, "/bff/v1/floor");
  });
  assert.equal(r!.status, 503);
  const body = await r!.text();
  assert.match(body, /session store couldn't save the session/);
  assert.doesNotMatch(body, /provider|sign-in|sign in/i);
  assert.ok(!r!.headers.getSetCookie().some((k) => k.startsWith(`${SESSION_COOKIE}=`)));
  const line = lines.find((x) => /session store/.test(x) && /save/.test(x));
  assert.ok(line, JSON.stringify(lines));
  assert.doesNotMatch(line, /provider/i);
  assert.equal(api.calls.length, 0);
});

test("after a failed save, the next call saves the kept tokens and forwards with them, without spending a refresh token again", async () => {
  const { jar, hash, old } = await aboutToRefresh();
  store.failSaves = 1;
  await logged(async () => void (await get(jar, "/bff/v1/floor")));
  assert.equal(openRefreshToken(KEY, store.rows.get(hash)!.refreshTokenEncrypted!), old);
  assert.equal((await get(jar, "/bff/v1/floor")).status, 200);
  assert.equal(api.calls.at(-1)!.headers.authorization, "Bearer at-2");
  assert.deepEqual(refreshes().map((t) => [t.form.refresh_token, t.status]), [[old, 200]]);
  const now = store.rows.get(hash)!;
  assert.equal(now.accessToken, "at-2");
  assert.equal(openRefreshToken(KEY, now.refreshTokenEncrypted!), "rt-2");
});

test("a store that fails several saves gets each call's retry, and loses nothing once it answers", async () => {
  const { jar, hash } = await aboutToRefresh();
  store.failSaves = 3;
  await logged(async () => {
    for (let i = 0; i < 3; i++) assert.equal((await get(jar, "/bff/v1/floor")).status, 503);
  });
  assert.equal(store.failSaves, 0);
  assert.equal((await get(jar, "/bff/v1/floor")).status, 200);
  assert.equal(refreshes().length, 1);
  assert.equal(openRefreshToken(KEY, store.rows.get(hash)!.refreshTokenEncrypted!), "rt-2");
});

test("kept tokens that have since come near expiry are saved and then refreshed with the rotated refresh token", async () => {
  const { jar, hash } = await aboutToRefresh();
  provider.nextRefresh.expiresIn = 30;
  store.failSaves = 1;
  await logged(async () => void (await get(jar, "/bff/v1/floor")));
  provider.nextRefresh.accessToken = "at-3";
  provider.nextRefresh.refreshToken = "rt-3";
  provider.nextRefresh.expiresIn = 300;
  assert.equal((await get(jar, "/bff/v1/floor")).status, 200);
  assert.deepEqual(refreshes().map((t) => t.status), [200, 200]);
  assert.equal(refreshes()[1].form.refresh_token, "rt-2");
  assert.equal(api.calls.at(-1)!.headers.authorization, "Bearer at-3");
  assert.equal(openRefreshToken(KEY, store.rows.get(hash)!.refreshTokenEncrypted!), "rt-3");
});

test("a session store that doesn't answer a lookup gets 503 naming the store, not the provider", async () => {
  const { jar } = await signedIn();
  store.findFails = true;
  let r: Response | undefined;
  const lines = await logged(async () => {
    r = await get(jar, "/bff/v1/floor");
  });
  assert.equal(r!.status, 503);
  const body = await r!.text();
  assert.match(body, /session store/);
  assert.doesNotMatch(body, /provider/i);
  assert.ok(lines.some((x) => /session store/.test(x)), JSON.stringify(lines));
});

test("a call the API doesn't answer gets 502, and a BFF with no API answers 502 too", async () => {
  const { jar } = await signedIn();
  const down = createBff({
    issuer: provider.issuer, clientId: "dashboard", clientSecret: "s", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
    sessions: store, apiUrl: "http://127.0.0.1:1",
  });
  const r = await down.request(new URL("/bff/v1/floor", ORIGIN).href, { headers: { cookie: cookieHeader(jar) } });
  assert.equal(r.status, 502);
  const none = createBff({ issuer: provider.issuer, clientId: "dashboard", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"), sessions: store });
  assert.equal((await none.request(new URL("/bff/v1/floor", ORIGIN).href, { headers: { cookie: cookieHeader(jar) } })).status, 502);
});

// ---- /webhooks/github and the event stream (step 7c) ----

test("a webhook reaches the API's /webhooks/github with its bytes and headers, and no cookie or bearer token of the BFF's", async () => {
  const { jar } = await signedIn();
  api.answer("POST", "/webhooks/github", { status: 202, body: "accepted" });
  const body = Buffer.concat([Buffer.from('{"a": 1,  "z":"'), Buffer.from([0xff, 0xfe, 0xc3, 0x28]), Buffer.from('"}\n')]);
  const headers = {
    "content-type": "application/json", "user-agent": "GitHub-Hookshot/abc", "x-github-event": "push",
    "x-github-delivery": "d-1", "x-hub-signature-256": "sha256=00", "x-github-future": "kept-as-is",
  };
  const r = await get(jar, "/webhooks/github", { method: "POST", headers, body });
  assert.equal(r.status, 202);
  assert.equal(await r.text(), "accepted");
  assert.equal(api.calls.length, 1);
  const k = api.calls[0];
  assert.equal(`${k.method} ${k.url}`, "POST /webhooks/github");
  assert.ok(k.raw.equals(body));
  for (const [h, v] of Object.entries(headers)) assert.equal(k.headers[h], v, h);
  assert.equal(k.headers.authorization, undefined);
  assert.equal(k.headers.cookie, undefined);
});

test("a webhook the API doesn't answer gets 502", async () => {
  const down = createBff({
    issuer: provider.issuer, clientId: "dashboard", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
    sessions: store, apiUrl: "http://127.0.0.1:1",
  });
  const r = await down.request(new URL("/webhooks/github", ORIGIN).href, { method: "POST", body: "{}" });
  assert.equal(r.status, 502);
});

test("a webhook over GitHub's 25 MB cap gets 413 and never reaches the API, with or without a Content-Length", async () => {
  api.answer("POST", "/webhooks/github", { status: 202, body: "accepted" });
  const big = Buffer.alloc(MAX_WEBHOOK + 1, 0x20);
  const url = new URL("/webhooks/github", ORIGIN).href;
  const stated = await app.request(url, { method: "POST", headers: { "content-length": String(big.length) }, body: big });
  assert.equal(stated.status, 413);
  const stream = new ReadableStream<Uint8Array>({
    start(ctl) {
      for (let at = 0; at < big.length; at += 1024 * 1024) ctl.enqueue(big.subarray(at, at + 1024 * 1024));
      ctl.close();
    },
  });
  const chunked = await app.request(url, { method: "POST", body: stream, duplex: "half" } as RequestInit);
  assert.equal(chunked.status, 413);
  assert.equal(api.calls.length, 0);
});

/** A BFF that gives an ordinary call `ms` to answer. */
const withTimeout = (ms: number) => createBff({
  issuer: provider.issuer, clientId: "dashboard", clientSecret: "s", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
  sessions: store, apiUrl: api.url, apiTimeoutMs: ms,
});

test("an event stream outlasts the time an ordinary call gets, and ends when the API ends it", async () => {
  const { jar } = await signedIn();
  api.streams.length = 0;
  api.stream("/v1/events", { events: [{ afterMs: 400, event: "item-moved" }], endAfterMs: 600 });
  const r = await withTimeout(150).request(new URL("/bff/v1/events", ORIGIN).href, { headers: { cookie: cookieHeader(jar) } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "text/event-stream");
  assert.match(await r.text(), /event: item-moved\n/);
  assert.equal(api.streams[0].closedBy, "api");
});

/** #819's settings for the next test, from its environment. With none set it runs as it always has. */
const leaving = streamTestSettings();

/**
 * A BFF whose limit for an ordinary call ends only when the test calls `expire`, so a stand-in API slow to start its
 * answer on a busy runner doesn't run into it. (That limit answers 502. #819's CI failure came after a 200: the test
 * left the stream unread, and Node's fetch cancels an unread body when its Response is garbage collected, so the test
 * now reads it as a browser does.) With `closeAfterMs` (#819's scenarios) it closes its call to the API
 * that long after the API's answer starts, standing in for a BFF that gives up on a stream before the browser leaves.
 */
function withLimit(closeAfterMs?: number) {
  const limits: AbortController[] = [];
  const closing: typeof fetch = async (input, init) => {
    const mine = new AbortController();
    const r = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, mine.signal]) : mine.signal });
    setTimeout(() => mine.abort(), closeAfterMs).unref();
    return r;
  };
  const bff = createBff({
    issuer: provider.issuer, clientId: "dashboard", clientSecret: "s", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
    sessions: store, apiUrl: api.url, ...(closeAfterMs === undefined ? {} : { fetch: closing }),
    timeout: () => {
      const a = new AbortController();
      limits.push(a);
      return a.signal;
    },
  });
  return { bff, expire: () => limits.forEach((a) => a.abort(new DOMException("timed out", "TimeoutError"))) };
}

/** How long, in real time, a test waits for an outcome before it gives up: well past any machine's slowness (#1210). */
const WAIT_MS = 90_000;

/** Resolves once `done` holds, checking every 50 ms, or once WAIT_MS of real time has passed. */
async function until(done: () => boolean): Promise<void> {
  const giveUp = Date.now() + WAIT_MS;
  while (!done() && Date.now() <= giveUp) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Who closed a stream, as a failure message says it. */
const closer = (by: "api" | "caller" | undefined) => (by === "caller" ? "its caller, the BFF" : by === "api" ? "the API" : "no one recorded");

test("an event stream to the API closes when the browser leaves", async () => {
  const { jar } = await signedIn();
  api.streams.length = 0;
  const start = leaving.apiStartAfterMs ?? 0;
  api.stream("/v1/events", {
    events: [], startAfterMs: start, ...(leaving.apiEndAfterMs === undefined ? {} : { endAfterMs: start + leaving.apiEndAfterMs }),
  });
  let leftAt: number | undefined;
  try {
    const { bff, expire } = withLimit(leaving.bffCloseAfterMs);
    const leave = new AbortController();
    const r = await bff.request(new URL("/bff/v1/events", ORIGIN).href, { headers: { cookie: cookieHeader(jar) }, signal: leave.signal });
    assert.equal(r.status, 200);
    // Read the stream, as a browser does. Node's fetch cancels a body nobody has locked or read once its Response is
    // garbage collected, and the BFF drops the Response it got from fetch, so an unread stream closes at a collection.
    const reader = r.body!.getReader();
    void reader.read().catch(() => {});
    expire();
    // Short waits, so a runner that stalls uses up one of them and the rest give a close time to reach the API.
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const s = api.streams[0];
    assert.ok(s, "the stand-in API held no stream for the test");
    assert.equal(s.closedAt, undefined,
      `the stream closed before the browser left: it was closed by ${closer(s.closedBy)}, ${s.closedAt! - s.openedAt} ms after the call came`);
    leftAt = Date.now();
    leave.abort();
    await reader.cancel().catch(() => {});
    // #1210: the close may take as long as the machine needs; the wait gives up only after WAIT_MS.
    await until(() => s.closedAt !== undefined);
    assert.equal(s.closedBy, "caller", `once the browser left, the stream was closed by ${closer(s.closedBy)}`);
  } finally {
    writeStreamRecord(leaving, { streams: api.streams, leftAt });
  }
});

/** A BFF whose API is `apiFetch`, and whose 30 seconds for a call end when the test calls `expire`. */
function withApi(apiFetch: typeof fetch) {
  const limits: AbortController[] = [];
  const bff = createBff({
    issuer: provider.issuer, clientId: "dashboard", clientSecret: "s", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
    sessions: store, apiUrl: "http://api.test", fetch: apiFetch,
    timeout: () => {
      const a = new AbortController();
      limits.push(a);
      return a.signal;
    },
  });
  return { bff, expire: () => limits.forEach((a) => a.abort(new DOMException("timed out", "TimeoutError"))) };
}

test("an event stream outlasts the BFF's 30 seconds for a call, and ends when the API ends it", async () => {
  const { jar } = await signedIn();
  let api!: ReadableStreamDefaultController<Uint8Array>;
  let signal: AbortSignal | undefined;
  const { bff, expire } = withApi((async (_input: RequestInfo | URL, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (api = c) });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  }) as typeof fetch);
  const r = await bff.request(new URL("/bff/v1/events", ORIGIN).href, { headers: { cookie: cookieHeader(jar), accept: "text/event-stream" } });
  assert.equal(r.status, 200);
  expire();
  assert.equal(signal?.aborted, false, "the call to the API was ended at 30 seconds");
  api.enqueue(new TextEncoder().encode("data: {}\n\n"));
  api.close();
  assert.equal(await r.text(), "data: {}\n\n");
});

test("any other call is still ended at 30 seconds", async () => {
  const { jar } = await signedIn();
  const { bff, expire } = withApi((async (_input: RequestInfo | URL, init?: RequestInit) => {
    expire();
    if (init?.signal?.aborted) throw init.signal.reason;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  const r = await bff.request(new URL("/bff/v1/floor", ORIGIN).href, { headers: { cookie: cookieHeader(jar) } });
  assert.equal(r.status, 502);
});

test("an ordinary answer that hasn't arrived whole by 30 seconds is cut off", async () => {
  const { jar } = await signedIn();
  const { bff, expire } = withApi((async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"cells":['));
        init?.signal?.addEventListener("abort", () => c.error(init.signal!.reason));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  const r = await bff.request(new URL("/bff/v1/floor", ORIGIN).href, { headers: { cookie: cookieHeader(jar) } });
  assert.equal(r.status, 200);
  const read = r.text();
  expire();
  // #1210: the answer is cut off when the limit ends, however long that takes to reach it; the wait gives up only after WAIT_MS.
  const stillOpen = new Promise<string>((resolve) => setTimeout(() => resolve(`still open ${WAIT_MS / 1000} s after the limit ended`), WAIT_MS).unref());
  await assert.rejects(Promise.race([read, stillOpen]).then((v) => { throw new Error(v); }), { name: "TimeoutError" });
});

test("with spaDir, every other GET gets the SPA, and the BFF's own addresses keep their answers", async () => {
  const dist = mkdtempSync(join(tmpdir(), "bff-spa-"));
  try {
    writeFileSync(join(dist, "index.html"), '<div id="root"></div>');
    const spa = createBff({
      issuer: provider.issuer, clientId: "dashboard", scopes: "openid", origin: ORIGIN, key: Buffer.from(KEY, "base64"),
      sessions: store, apiUrl: api.url, spaDir: dist,
    });
    for (const path of ["/", "/runs/482"]) assert.equal(await (await spa.request(path)).text(), '<div id="root"></div>');
    assert.equal((await spa.request("/auth/session")).status, 401);
    assert.equal((await spa.request("/bff/v1/no-such-thing")).status, 401);
    assert.equal((await spa.request("/auth/nothing")).status, 404);
    assert.equal((await app.request("/")).status, 404, "without spaDir the BFF serves no SPA");
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
