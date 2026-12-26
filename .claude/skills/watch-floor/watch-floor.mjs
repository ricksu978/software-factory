// Polls the factory's Floor and prints one digest line whenever it changes. Signs in the way a browser does, through
// the BFF's /auth/login and Keycloak's sign-in form, as the local realm's test owner, then reads the BFF's JSON:
// /bff/v1/floor and /bff/v1/configuration. It signs in again when the BFF answers 401, as after a restart.
// Run from the repo root: node .claude/skills/watch-floor/watch-floor.mjs                  (watch)
//                         node .claude/skills/watch-floor/watch-floor.mjs --approve <item> (approve a sign-off)
//                         node .claude/skills/watch-floor/watch-floor.mjs --restart        (drain, pull main, restart)
//                         node .claude/skills/watch-floor/watch-floor.mjs --selftest       (check the digest)
// FLOOR_URL names the BFF, http://localhost:7400 unless set. FLOOR_USER and FLOOR_PASSWORD name who signs in, the
// realm's test owner in aspire-apphost/keycloak/factory-realm.json unless set.
import { execFileSync, execSync } from "node:child_process";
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

/**
 * Files whose change may need more than a service restart: an npm install or an AppHost restart, which stay the owner's.
 * A lock file or aspire-apphost/ change always does. A package.json change does unless only its scripts differ, which
 * packageJsonChange decides.
 */
export const BY_HAND = /^(package(-lock)?\.json|web\/package(-lock)?\.json|aspire-apphost\/)/;
const PACKAGE_JSON = /^(web\/)?package\.json$/;

/**
 * Why a change to a package.json needs an npm install by hand, or null when only its scripts differ, which an install
 * doesn't read. before and after are the file's text at the commit the services run and on main, null where git has
 * no such file; text that isn't a JSON object stops the restart too.
 */
export function packageJsonChange(path, before, after) {
  const parse = (text) => { try { const o = JSON.parse(text); return o && typeof o === "object" && !Array.isArray(o) ? o : null; } catch { return null; } };
  if (before === null) return `the commit the services run has no ${path}, so main adds it, which needs an npm install by hand`;
  if (after === null) return `main has no ${path}, so it deletes it, which needs an npm install by hand`;
  const was = parse(before), now = parse(after);
  if (!was) return `${path} at the commit the services run can't be read as JSON`;
  if (!now) return `${path} on main can't be read as JSON`;
  const differs = [...new Set([...Object.keys(was), ...Object.keys(now)])]
    .filter((k) => k !== "scripts" && JSON.stringify(was[k]) !== JSON.stringify(now[k]));
  return differs.length ? `main changes ${differs.join(", ")} in ${path}, which needs an npm install by hand` : null;
}

/**
 * Every reason the changed files need work by hand, so the STOP line names each one: every package.json whose change
 * isn't scripts only, with its keys, then the other BY_HAND files. before and after answer a file's text at the commit
 * the services run and on main, null where git has no such file. Empty when a restart alone will do.
 */
export function byHandReasons(changed, before, after) {
  const why = changed.filter((p) => PACKAGE_JSON.test(p)).map((p) => packageJsonChange(p, before(p), after(p))).filter(Boolean);
  const byHand = changed.filter((p) => BY_HAND.test(p) && !PACKAGE_JSON.test(p));
  if (byHand.length) why.push(`main changes ${byHand.join(", ")}, which needs an npm install or an AppHost restart by hand`);
  return why;
}

/**
 * Answers the Floor's "restart needed" prompt: posts Prepare restart, waits until no cell runs, fast-forwards the main
 * checkout to the origin/main it checked, restarts the services through Aspire, and waits until the worker runs it.
 * Every check runs before anything is posted, on the change from the commit the services run (cellImage.started) to
 * origin/main. Any failure ends on a STOP line naming what it already did.
 */
async function restart() {
  const root = repoRoot();
  const apphost = join(root, "aspire-apphost");
  // execFileSync, not a shell: cmd.exe would strip the ^ in rev^{commit}.
  const run = (file, args) => execFileSync(file, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args) => run("git", args);
  const aspire = (...args) => run("aspire", [...args, "--apphost", apphost, "--non-interactive"]);
  const say = (m) => console.log(new Date().toISOString().slice(11, 19), m);
  const stop = (m, code) => { say(`STOP: ${m}`); process.exit(code); };
  const lines = (out) => out.split("\n").filter(Boolean);
  let jar = await signIn();
  // Any failure reads as "no answer this poll": the BFF is often down or 5xx while its own service restarts.
  const floor = async () => {
    try { return await call(jar ??= await signIn(), "/bff/v1/floor"); } catch (e) { if (e.status === 401 || !e.status) jar = null; return null; }
  };

  const first = await call(jar, "/bff/v1/floor");
  if (!first.cellImage?.restart) stop("the Floor shows no \"restart needed\" prompt", 2);
  try { git("fetch", "-q", "origin"); } catch (e) { stop(`git fetch failed: ${e.message.split("\n")[0]}`, 3); }
  const head = git("rev-parse", "HEAD"), to = git("rev-parse", "origin/main");
  let base;
  try { base = git("rev-parse", `${first.cellImage.started ?? head}^{commit}`); } catch { stop(`the services run ${first.cellImage.started}, a commit this checkout lacks`, 3); }
  // What the deploy changes, from what the services run; --no-renames so a file moved out of a BY_HAND path still lists.
  const changed = base === to ? [] : lines(git("diff", "--no-renames", "--name-only", base, to));
  const show = (rev, p) => { try { return git("show", `${rev}:${p}`); } catch { return null; } };
  const why = byHandReasons(changed, (p) => show(base, p), (p) => show(to, p));
  if (why.length) stop(why.join("; "), 3);
  try { git("merge-base", "--is-ancestor", head, to); } catch { stop(`the main checkout's HEAD ${head.slice(0, 7)} has commits origin/main lacks, so it can't fast-forward`, 4); }
  const pulled = head === to ? [] : lines(git("diff", "--no-renames", "--name-only", head, to));
  const dirty = new Set(lines(git("status", "--porcelain", "-uall", "--no-renames")).map((l) => l.slice(3)));
  const clash = pulled.filter((p) => dirty.has(p));
  if (clash.length) stop(`the main checkout has uncommitted or untracked changes to ${clash.join(", ")}, which main also changes`, 4);

  if (first.restart) say(`adopting the Prepare restart already in force, ${first.restart.running} running`);
  else {
    await call(jar, "/bff/v1/overrides", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "restart", reason: `Restart for main at ${to.slice(0, 7)}, which the Floor asked for (watch-floor).` }),
    });
    say(`posted Prepare restart for ${to.slice(0, 7)}`);
  }

  for (let i = 0; ; i++) {
    const f = await floor();
    if (f && !f.restart) stop("Prepare restart was cleared during the drain, by Resume or a worker restart; cells may be claiming again, so nothing was restarted", 5);
    if (f?.restart.running === 0) break;
    if (i >= 240) stop(`${f?.restart.running ?? "?"} cell(s) still running after 120 minutes; Prepare restart is left on`, 5);
    await new Promise((r) => setTimeout(r, 30_000));
  }
  say("no cell running");

  const done = [];
  const step = (what, fn) => {
    try { fn(); done.push(what); } catch (e) {
      stop(`${what} failed (${e.message.split("\n")[0]}); done so far: ${done.join(", ") || "nothing"}; Prepare restart is left on`, 6);
    }
  };
  if (head !== to) step(`fast-forward to ${to.slice(0, 7)}`, () => git("merge", "-q", "--ff-only", to));
  // migrate and spa-build run once and exit, so a Finished one offers start, not restart. Their dependants restart only
  // after the new run has stopped with exit code 0.
  const describe = (r) => { const out = aspire("describe", r, "--format", "Json"); return JSON.parse(out.slice(out.indexOf("{"))).resources.find((x) => x.displayName === r); };
  const runOnce = async (r) => {
    say(`running ${r}`);
    const since = Date.now();
    step(r, () => aspire("resource", r, describe(r)?.commands?.restart?.state === "Enabled" ? "restart" : "start"));
    for (let t = 0; t < 120; t++) {
      await new Promise((ok) => setTimeout(ok, 5_000));
      let res; try { res = describe(r); } catch { continue; }
      if (res && Date.parse(res.stopTimestamp) >= since) {
        if (res.exitCode === 0) return;
        stop(`${r} ended with exit code ${res.exitCode}; done so far: ${done.join(", ")}; Prepare restart is left on`, 6);
      }
    }
    stop(`${r} didn't finish within 10 minutes; done so far: ${done.join(", ")}; Prepare restart is left on`, 6);
  };
  if (changed.some((p) => p.startsWith("db/migrations/"))) await runOnce("migrate");
  if (changed.some((p) => p.startsWith("web/"))) await runOnce("spa-build");
  for (const r of ["api", "cell-api", "bff", "worker"]) { say(`restarting ${r}`); step(r, () => aspire("resource", r, "restart")); }

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 15_000));
    const f = await floor();
    const started = f?.cellImage?.started;
    if (f && !f.restart && !f.cellImage.restart && started && to.startsWith(started)) { say(`done: the factory runs ${to.slice(0, 7)}`); return; }
  }
  stop(`10 minutes after the restart the Floor still shows a restart or a worker not on ${to.slice(0, 7)}; read aspire logs worker`, 6);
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
  const byHand = ["package.json", "package-lock.json", "web/package.json", "web/package-lock.json", "aspire-apphost/apphost.mts", "src/worker/main.ts", "web/src/api.ts", "db/migrations/0042.sql", "docs/package.json"];
  check("by hand", byHand.filter((p) => BY_HAND.test(p)).join(" "), "package.json package-lock.json web/package.json web/package-lock.json aspire-apphost/apphost.mts");
  const pkg = (o) => JSON.stringify(o);
  const was = { name: "f", scripts: { test: "a", "old-build": "b" }, dependencies: { zod: "1" } };
  check("scripts only", packageJsonChange("package.json", pkg(was), pkg({ ...was, scripts: { test: "c", "lint:md": "d" } })), null);
  check("dependency", packageJsonChange("package.json", pkg(was), pkg({ ...was, scripts: { test: "c" }, dependencies: { zod: "2" } })),
    "main changes dependencies in package.json, which needs an npm install by hand");
  check("added key", packageJsonChange("web/package.json", pkg(was), pkg({ ...was, devDependencies: { x: "1" } })),
    "main changes devDependencies in web/package.json, which needs an npm install by hand");
  check("not JSON", packageJsonChange("package.json", "{", pkg(was)), "package.json at the commit the services run can't be read as JSON");
  check("not JSON on main", packageJsonChange("package.json", pkg(was), "{"), "package.json on main can't be read as JSON");
  check("not an object", packageJsonChange("package.json", pkg(was), "[]"), "package.json on main can't be read as JSON");
  check("missing on main", packageJsonChange("package.json", pkg(was), null), "main has no package.json, so it deletes it, which needs an npm install by hand");
  check("missing before", packageJsonChange("package.json", null, pkg(was)), "the commit the services run has no package.json, so main adds it, which needs an npm install by hand");
  // A dependency bump with its lock file, as npm install writes it, still names package.json and the key.
  const files = { "package.json": [pkg(was), pkg({ ...was, dependencies: { zod: "2" } })], "web/package.json": [pkg(was), pkg({ ...was, dependencies: { zod: "3" } })] };
  const reasons = (changed) => byHandReasons(changed, (p) => files[p]?.[0] ?? "", (p) => files[p]?.[1] ?? "").join("; ");
  check("bump with lock file", reasons(["package-lock.json", "package.json"]),
    "main changes dependencies in package.json, which needs an npm install by hand; main changes package-lock.json, which needs an npm install or an AppHost restart by hand");
  check("bump in both package.json", reasons(["package.json", "web/package.json"]),
    "main changes dependencies in package.json, which needs an npm install by hand; main changes dependencies in web/package.json, which needs an npm install by hand");
  check("scripts only with lock file", byHandReasons(["package-lock.json", "package.json"], () => pkg(was), () => pkg({ ...was, scripts: {} })).join("; "),
    "main changes package-lock.json, which needs an npm install or an AppHost restart by hand");
  check("nothing by hand", byHandReasons(["src/worker/main.ts"], () => null, () => null).length, 0);
  console.log("selftest passed");
}

// Run as a program, not when imported, so a test can import digest without starting the watch.
if (import.meta.main) {
  if (process.argv.includes("--selftest")) selftest();
  else if (process.argv.includes("--approve")) await approve(process.argv[process.argv.indexOf("--approve") + 1]);
  else if (process.argv.includes("--restart")) await restart();
  else await watch();
}
