// Polls the factory's Floor and prints one digest line whenever it changes. Signs in the way a browser does, through
// the BFF's /auth/login and Keycloak's sign-in form, as the local realm's test owner, then reads the BFF's JSON:
// /bff/v1/floor and /bff/v1/configuration. It signs in again when the BFF answers 401, as after a restart.
// Run from the repo root: node .claude/skills/watch-floor/watch-floor.mjs                  (watch)
//                         node .claude/skills/watch-floor/watch-floor.mjs --approve <item> (approve a sign-off)
//                         node .claude/skills/watch-floor/watch-floor.mjs --selftest       (check the digest)
// FLOOR_URL names the BFF, http://localhost:7400 unless set. FLOOR_USER and FLOOR_PASSWORD name who signs in, the
// realm's test owner in aspire-apphost/keycloak/factory-realm.json unless set.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const BASE = new URL(process.env.FLOOR_URL ?? "http://localhost:7400").origin;
const POLL_MS = 30_000;

/** The digest's view of the Floor's JSON, FloorData in web/src/api.ts, and of the Configuration's, ConfigurationData. */
export function digest(floor, config = { runtime: [] }, now = Date.now()) {
  const banners = [
    ...floor.mainBreaks.map((b) => `main is red at ${b.sha.slice(0, 7)} on ${b.branch}`),
    ...floor.factory.map((o) => `${o.kind}: ${o.reason}`),
    floor.restart && `restart pending, ${floor.restart.running} running${floor.restart.reason ? `: ${floor.restart.reason}` : ""}`,
    floor.cellImage?.restart && `restart needed for ${floor.cellImage.restart.slice(0, 7)}`,
    floor.baseFails.length && `base fails: ${floor.baseFails.map((r) => `#${r.external_id}`).join(" ")}`,
    floor.claudeToken?.banner,
  ].filter(Boolean);
  const waiting = floor.waitingOnYou.map((w) => `#${w.external_id} ${w.state}${w.pr_number ? ` pr=#${w.pr_number}` : ""} item=${w.id}`);
  const rules = floor.waitingOnYou
    .filter((w) => w.state === "NotReady" && (w.failed ?? []).some((l) => l.includes("waits for the owner to approve")))
    .map((w) => `#${w.external_id}`);
  // Production Line: InProgress rows are in flight, every other row is queued, in claim order.
  const inFlight = floor.productionLine.filter((r) => r.state === "InProgress").map((r) => `#${r.external_id} ${r.state}/${r.stage ?? ""}`);
  const next = floor.productionLine.filter((r) => r.state !== "InProgress").map((r) => `#${r.external_id}`);
  // Failed (PBI 337): every Failed item with why it failed, `retries_exhausted`, `dod_failed` or another event. An item
  // that failed on main is also under Waiting on you, and stays in `waiting` too.
  const failed = (floor.failed ?? []).map((f) => `#${f.external_id} ${f.event ?? "unknown"} item=${f.id}`);
  const pause = config.runtime.find((s) => s.key === "usage_pause")?.value;
  const at = config.at ? Date.parse(config.at) : now;
  const paused = pause && Date.parse(pause) > at; // the column keeps a past pause, which holds nothing (pauseActive)
  return [
    banners.length && `banners: ${banners.join(" / ")}`,
    `waiting: ${waiting.join("; ") || "none"}`,
    `in flight: ${inFlight.join("; ") || "none"}`,
    `next up: ${next.join(" ") || "none"}`,
    rules.length && `rule approval: ${rules.join(" ")}`,
    failed.length && `failed: ${failed.join("; ")}`,
    paused && `usage pause until ${pause}`,
  ].filter(Boolean).join(" | ");
}

function repoRoot() {
  const common = execSync("git rev-parse --path-format=absolute --git-common-dir", { encoding: "utf8" }).trim();
  return dirname(common);
}

function who() {
  if (process.env.FLOOR_USER && process.env.FLOOR_PASSWORD) return { username: process.env.FLOOR_USER, password: process.env.FLOOR_PASSWORD };
  const realm = JSON.parse(readFileSync(join(repoRoot(), "aspire-apphost", "keycloak", "factory-realm.json"), "utf8"));
  for (const u of realm.users ?? []) {
    const cred = (u.credentials ?? []).find((c) => c.type === "password" && typeof c.value === "string");
    if (u.username && cred) return { username: u.username, password: cred.value };
  }
  throw new Error("the realm import has no user with a password; set FLOOR_USER and FLOOR_PASSWORD");
}

/** A browser's cookies, by origin, enough for the BFF's and Keycloak's round trip. */
class Jar {
  #by = new Map();
  take(url, res) {
    const o = new URL(url).origin;
    const m = this.#by.get(o) ?? new Map();
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const gone = attrs.some((a) => /^\s*max-age=(0|-)/i.test(a)) || pair.slice(i + 1).trim() === "";
      if (gone) m.delete(name);
      else m.set(name, pair.slice(i + 1).trim());
    }
    this.#by.set(o, m);
  }
  header(url) {
    return [...(this.#by.get(new URL(url).origin) ?? new Map())].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  has(url, name) { return this.#by.get(new URL(url).origin)?.has(name) ?? false; }
}

async function go(jar, url, init = {}) {
  let res = await fetch(url, { ...init, headers: { ...init.headers, cookie: jar.header(url) }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  jar.take(url, res);
  for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 10; hops++) {
    url = new URL(res.headers.get("location"), url).href;
    res = await fetch(url, { headers: { cookie: jar.header(url) }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    jar.take(url, res);
  }
  return { url, res };
}

/** Signs in through the BFF and Keycloak's sign-in form. Answers a jar holding the BFF's session cookie. */
async function signIn() {
  const jar = new Jar();
  const page = await go(jar, `${BASE}/auth/login`);
  const html = await page.res.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
  if (!action) throw new Error(`no Keycloak sign-in form at ${page.url} (HTTP ${page.res.status})`);
  const to = new URL(action.replaceAll("&amp;", "&"), page.url).href;
  const { username, password } = who();
  const back = await go(jar, to, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password, credentialId: "" }).toString(),
  });
  if (!jar.has(BASE, "factory_session")) throw new Error(`Keycloak sign-in as ${username} set no session (ended on ${back.url}, HTTP ${back.res.status})`);
  return jar;
}

async function call(jar, path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init, headers: { ...init.headers, cookie: jar.header(BASE), origin: BASE }, redirect: "manual", signal: AbortSignal.timeout(20_000),
  });
  const body = await res.text();
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} on ${path}: ${body.slice(0, 200)}`), { status: res.status });
  return JSON.parse(body);
}

async function watch() {
  let jar = null;
  let last = "";
  const say = (line) => { if (line !== last) { console.log(new Date().toISOString().slice(11, 19), line); last = line; } };
  for (;;) {
    try {
      jar ??= await signIn();
      say(digest(await call(jar, "/bff/v1/floor"), await call(jar, "/bff/v1/configuration")));
    } catch (e) {
      if (e.status === 401) jar = null; // the session ended, as after a restart: sign in again next poll
      say(e.status === 401 ? "signed out: signing in again" : `factory unreachable: ${e.message}`);
      if (!e.status) jar = null;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

async function approve(item) {
  if (!/^[0-9a-f-]{36}$/.test(item ?? "")) throw new Error("--approve takes the item's id, as the digest's item=<id>");
  const jar = await signIn();
  const out = await call(jar, `/bff/v1/items/${item}/decisions`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "approve", text: "" }),
  });
  const run = await call(jar, `/bff/v1/items/${item}`);
  console.log(`approved: ${out.outcome}; item ${run.item?.state ?? "?"}${run.run?.next_stage ? `, resumes at ${run.run.next_stage}` : ""}`);
}

function selftest() {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const check = (name, got, want) => { if (got !== want) { console.error(`selftest failed: ${name}\n got: ${got}\nwant: ${want}`); process.exit(1); } };
  const row = (n, id, more) => ({ id, external_id: String(n), repo: "o/r", title: "t", partOf: null, ...more });
  const empty = { waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 4, factory: [], keys: {}, baseFails: [], mainBreaks: [], restart: null, cellImage: null, canOperate: true, claudeToken: null };
  const floor = {
    ...empty,
    factory: [{ kind: "drain", reason: "r" }],
    claudeToken: { createdAt: "2026-01-01", ageDays: 330, banner: "Your Claude token expires in 2 days." },
    waitingOnYou: [
      row(319, "5de6c0b0-64bc-4496-9504-21ee32a2c907", { state: "InReview", why: "review", pr_number: 415, since: null }),
      row(283, "0c8e162a-ad76-457b-ac4b-4b6b08ddb767", { state: "SignOff", why: "sign-off", since: null }),
      row(414, "22222222-2222-4222-8222-222222222222", { state: "NotReady", why: "not-ready", failed: ["The item waits for the owner to approve its change to spec section §6."], since: null }),
      row(412, "33333333-3333-4333-8333-333333333333", { state: "NotReady", why: "not-ready", failed: ["An item that changes the rules says so."], since: null }),
    ],
    productionLine: [
      row(280, "d9b532d1-bd18-4664-81ba-533d19ce3d13", { state: "InProgress", stage: "red" }),
      row(418, "x", { state: "Accepted", stage: null }),
      row(419, "y", { state: "Accepted", stage: null, waitsOn: ["418"] }),
    ],
  };
  const pause = (value, at = "2026-11-26T12:00:00Z") => ({ runtime: [{ key: "usage_pause", label: "usage pause", value }], env: [], canOperate: true, at });
  check("busy Floor", digest(floor, pause("2026-11-26T23:00:00Z"), now),
    "banners: drain: r / Your Claude token expires in 2 days. | "
    + "waiting: #319 InReview pr=#415 item=5de6c0b0-64bc-4496-9504-21ee32a2c907; #283 SignOff item=0c8e162a-ad76-457b-ac4b-4b6b08ddb767; "
    + "#414 NotReady item=22222222-2222-4222-8222-222222222222; #412 NotReady item=33333333-3333-4333-8333-333333333333 | "
    + "in flight: #280 InProgress/red | next up: #418 #419 | rule approval: #414 | usage pause until 2026-11-26T23:00:00Z");
  const failedAt = { failed_at: "2026-12-01T12:00:00Z" };
  const failing = {
    ...empty,
    waitingOnYou: [row(483, "48348348-0000-4000-8000-000000000483", { state: "Failed", why: "failed-on-main", since: null, rechecked: null })],
    failed: [
      row(483, "48348348-0000-4000-8000-000000000483", { ...failedAt, event: "dod_failed" }),
      row(482, "48248248-0000-4000-8000-000000000482", { ...failedAt, event: "retries_exhausted" }),
    ],
  };
  check("Failed list", digest(failing, pause(null), now),
    "waiting: #483 Failed item=48348348-0000-4000-8000-000000000483 | in flight: none | next up: none | "
    + "failed: #483 dod_failed item=48348348-0000-4000-8000-000000000483; #482 retries_exhausted item=48248248-0000-4000-8000-000000000482");
  check("empty Failed list", digest({ ...empty, failed: [] }, pause(null), now), "waiting: none | in flight: none | next up: none");
  check("past pause", digest(empty, pause("2026-11-26T01:00:00Z"), now), "waiting: none | in flight: none | next up: none");
  check("no pause", digest(empty, pause(null), now), "waiting: none | in flight: none | next up: none");
  console.log("selftest passed");
}

// Run as a program, not when imported, so a test can import digest without starting the watch.
if (!import.meta.main) { /* imported */ }
else if (process.argv.includes("--selftest")) selftest();
else if (process.argv.includes("--approve")) await approve(process.argv[process.argv.indexOf("--approve") + 1]);
else await watch();
