// Step definitions for features/pbi-1106-ci-reads-ask-again-with-etag.feature.
//
// Every scenario runs the factory's own GitHub client against a stand-in for GitHub: an HTTP server on a free port on
// 127.0.0.1 that the scenario controls. The factory reads it as it reads GitHub. An `@octokit/app` App, on a key made for
// the scenario, builds each installation's client from #1106's timedOctokit (src/adapters/github/rate-limit.ts), pointed at
// the stand-in and given one answer cache for the scenario (etagCache), and githubRepoHost reads CI through it. A cell
// token is minted by the repo host's cellToken and read with its own client from the same timedOctokit and cache.
//
// The stand-in:
// - answers `POST /app/installations/{id}/access_tokens` with one token per installation, and a new cell token when the
//   request asks for permissions, as the repo host's cellToken does. "acme-install" is installation 1106 and
//   "other-install" 2106. Each request is recorded by whose token it carried: the installation's name, or "cell".
// - answers each commit's check runs from what the scenario says CI on it is, with no commit status. A commit no step
//   names has one check "ci", passed. An installation the scenario shows its own check runs gets those instead.
// - gives every answer to a GET, and to GraphQL, an ETag made from whose token read it and the answer's body, so the
//   ETag changes when the answer does, as GitHub's does, and differs between tokens. A GET whose `If-None-Match` equals
//   the current ETag is answered 304 with the ETag and no body.
// - answers `/repos/acme/widgets/issues/482/comments` to GET with one comment, to POST, PUT and PATCH with 200 and to
//   DELETE with 204, changing nothing; and `POST /graphql` with a board.
// - can answer the cell token 404 for a commit's check runs, and an installation's next read of them 304 with no body.
// - records every request: method, path with its query, whose token, its `If-None-Match`, the status answered and the ETag.
//
// "The scheduler reads CI" runs the scheduler's read of CI, heldOnCi (src/store/ci-wait.ts), over the waiting items as
// the repo host answers, then reads the checks on each commit heldOnCi didn't read them on, through the same host, so
// each read names every check. What the scheduler "reads CI as" is what the host answered it on that read: the status,
// whether the item was held, and the checks. "A tick" is one such read over every waiting item. A read's requests are
// those it sent to the stand-in, leaving out the token requests. "The ETag GitHub gave the same URL on the Nth read" is
// the last ETag the stand-in answered that URL, for that token, during that read; "the ETag GitHub gave it before" is
// the last it answered the URL, for that token, before the request.
//
// The Background's "item <n> waits on CI on the commit <sha> in the repo <repo>" is PBI 728's step and "the scheduler
// ticks <n> times" PBI 440's; each hands over to this file through the world (waitsOnCi, tickTimes), which the
// Background's first step sets.
//
// "The factory reads <url>" sends a GET of the URL on the installation "acme-install"'s client, and "the factory reads
// the check runs on <commit>" reads them through the repo host's ciChecksOnSha. "It" in "GitHub answered N to it" is the
// read the step before named. Given and When set up and record; a Given that states a fact about CI or about GitHub's
// answer asserts it holds, and every assertion about what the factory did is in a Then.
import { After, Given, Then, When } from "@cucumber/cucumber";
import { App } from "@octokit/app";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CiCheck, RepoHost } from "../../src/adapters/types.ts";
import { etagCache, type EtagCache } from "../../src/adapters/github/etag.ts";
import { githubRepoHost } from "../../src/adapters/github/repo-host.ts";
import { timedOctokit } from "../../src/adapters/github/rate-limit.ts";
import { heldOnCi, type CiWait } from "../../src/store/ci-wait.ts";

const REPO = "acme/widgets";
const INSTALLATIONS: Record<string, number> = { "acme-install": 1106, "other-install": 2106 };
const CHECK_RUNS = "GET /repos/{owner}/{repo}/commits/{ref}/check-runs";
const BOARD = `query($login: String!, $number: Int!) {
  organization(login: $login) { projectV2(number: $number) { id fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name } } } } } }`;
const re = (s: string) => new RegExp(`^${s}$`);
const ORDINAL: Record<string, number> = { first: 1, second: 2, third: 3 };

// A key made once for every scenario in this worker: making an RSA key takes a moment, and the stand-in never checks it.
let key: string | undefined;
const privateKey = () => (key ??= generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString());

type Run = { name: string; status: "in_progress" | "completed"; conclusion: string | null; url: string };
type Req = { method: string; url: string; who: string; ifNoneMatch: string | null; status: number; etag: string | null };
type Span = { start: number; end: number };
type ShaRead = { status?: string; checks?: CiCheck[] | null; error?: unknown };
type SchedulerRead = Span & { held: Set<string>; bySha: Map<string, ShaRead>; ci: Map<string, string> };
type Outcome = Span & { who: string; url: string; checks?: CiCheck[] | null; error?: unknown };

type Ctx = {
  server: Server;
  base: string;
  cache: EtagCache;
  app: App;
  hosts: Map<string, RepoHost>;
  requests: Req[];
  tokens: Map<string, string>;
  cellTokens: number;
  ci: Map<string, Run[]>;
  views: Map<string, Map<string, Run[]>>;
  cellNotFound: Set<string>;
  bare304: Set<string>;
  waits: CiWait[];
  reads: SchedulerRead[];
  ticks: Span | null;
  changeAfterTick: { tick: number; sha: string; check: string } | null;
  outcomes: Outcome[];
  lastNamed: Req | null;
  urls: string[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi1106?: Ctx };
  assert.ok(w.pbi1106, "the factory isn't reading the stand-in for GitHub; the Background sets it up");
  return w.pbi1106;
}

const checkRunsPath = (sha: string) => `/repos/${REPO}/commits/${sha}/check-runs`;
const pathOf = (url: string) => url.split("?")[0]!;
const etagOf = (who: string, body: string) => `W/"${createHash("sha1").update(`${who}\n${body}`).digest("hex")}"`;

function runsFor(c: Ctx, who: string, sha: string): Run[] {
  return c.views.get(who)?.get(sha) ?? c.ci.get(sha) ?? [{ name: "ci", status: "completed", conclusion: "success", url: `https://github.com/${REPO}/actions/runs/1` }];
}

function checkRunsBody(sha: string, runs: Run[]): unknown {
  return {
    total_count: runs.length,
    check_runs: runs.map((r, i) => ({
      id: 110600 + i, name: r.name, head_sha: sha, status: r.status, conclusion: r.conclusion,
      html_url: r.url, details_url: r.url, completed_at: r.status === "completed" ? "2026-12-24T10:00:00Z" : null, app: { slug: "acme-ci" },
    })),
  };
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function answer(c: Ctx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  const url = req.url ?? "/";
  const path = pathOf(url);
  const auth = String(req.headers.authorization ?? "");
  const token = auth.replace(/^(token|bearer)\s+/i, "");
  const who = c.tokens.get(token) ?? (path.startsWith("/app") ? "app" : "unknown");
  const inm = req.headers["if-none-match"];
  const record: Req = { method, url, who, ifNoneMatch: typeof inm === "string" ? inm : null, status: 0, etag: null };
  c.requests.push(record);
  const raw = await bodyOf(req);
  const send = (status: number, body: unknown, etagged = false) => {
    record.status = status;
    const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", vary: "Accept, Authorization" };
    if (body === null) {
      res.writeHead(status, headers).end();
      return;
    }
    const text = JSON.stringify(body);
    if (etagged) {
      const etag = etagOf(who, text);
      record.etag = etag;
      headers.etag = etag;
      if (method === "GET" && record.ifNoneMatch === etag) {
        record.status = 304;
        res.writeHead(304, { etag, vary: headers.vary! }).end();
        return;
      }
    }
    res.writeHead(status, headers).end(text);
  };

  const tokenAsk = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
  if (method === "POST" && tokenAsk) {
    const asked = raw ? JSON.parse(raw) as { permissions?: unknown } : {};
    const name = Object.entries(INSTALLATIONS).find(([, id]) => id === Number(tokenAsk[1]))?.[0] ?? `installation-${tokenAsk[1]}`;
    const minted = asked.permissions ? `ghs_cell_${++c.cellTokens}` : `ghs_install_${tokenAsk[1]}`;
    c.tokens.set(minted, asked.permissions ? "cell" : name);
    send(201, { token: minted, expires_at: "2099-01-01T00:00:00Z", permissions: {}, repository_selection: "all" });
    return;
  }
  const runsAsk = path.match(/^\/repos\/acme\/widgets\/commits\/([^/]+)\/check-runs$/);
  if (method === "GET" && runsAsk) {
    const sha = runsAsk[1]!;
    if (who === "cell" && c.cellNotFound.has(sha)) return send(404, { message: "Not Found", status: "404" });
    if (c.bare304.delete(`${who}@${sha}`)) {
      record.status = 304;
      res.writeHead(304).end();
      return;
    }
    return send(200, checkRunsBody(sha, runsFor(c, who, sha)), true);
  }
  // #1175: every suite has completed, so the check runs alone decide.
  if (method === "GET" && /^\/repos\/acme\/widgets\/commits\/[^/]+\/check-suites$/.test(path)) {
    return send(200, { total_count: 0, check_suites: [] }, true);
  }
  if (method === "GET" && /^\/repos\/acme\/widgets\/commits\/[^/]+\/status$/.test(path)) {
    return send(200, { state: "pending", total_count: 0, statuses: [] }, true);
  }
  if (path === "/repos/acme/widgets/issues/482/comments") {
    if (method === "GET") return send(200, [{ id: 48201, body: "Waiting on CI.", user: { login: "factory[bot]" } }], true);
    if (method === "DELETE") return send(204, null);
    return send(200, { id: 48202, body: "ok" });
  }
  if (method === "POST" && path === "/graphql") {
    return send(200, { data: { organization: { projectV2: { id: "PVT_acme_7", fields: { nodes: [{ id: "PVTSSF_status", name: "Status" }] } } } } }, true);
  }
  send(404, { message: "Not Found", status: "404" });
}

async function start(world: object): Promise<Ctx> {
  const partial = {
    requests: [], tokens: new Map(), cellTokens: 0, ci: new Map(), views: new Map(), cellNotFound: new Set(), bare304: new Set(),
    waits: [], reads: [], ticks: null, changeAfterTick: null, outcomes: [], lastNamed: null, urls: [], hosts: new Map(),
  } as unknown as Ctx;
  const server = createServer((req, res) => {
    answer(partial, req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(500).end(String(e));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cache = etagCache();
  const app = new App({ appId: 1106, privateKey: privateKey(), Octokit: timedOctokit({ baseUrl: base, cache }) as never });
  Object.assign(partial, { server, base, cache, app });
  const w = world as { pbi1106?: Ctx; waitsOnCi?: (item: string, sha: string, repo: string) => void; tickTimes?: (n: number) => Promise<void> };
  w.pbi1106 = partial;
  // PBI 728's "item <n> waits on CI on the commit <sha> in the repo <repo>" and PBI 440's "the scheduler ticks <n> times"
  // hand over to these, so the waits and the ticks are this file's, on the stand-in.
  w.waitsOnCi = (item, sha, repo) => {
    partial.waits.push({ itemId: item, repo, sha, since: new Date(Date.now() - 60_000) });
  };
  w.tickTimes = (n) => ticks(partial, n);
  return partial;
}

After({ tags: "@pbi-1106" }, async function () {
  const c = (this as { pbi1106?: Ctx }).pbi1106;
  if (!c) return;
  c.server.closeAllConnections();
  await new Promise<void>((ok) => c.server.close(() => ok()));
});

function host(c: Ctx, who: string): RepoHost {
  const id = INSTALLATIONS[who];
  assert.ok(id, `no installation is called "${who}"`);
  if (!c.hosts.has(who)) c.hosts.set(who, githubRepoHost(c.app as never, id));
  return c.hosts.get(who)!;
}

type Client = { request(route: string, params?: Record<string, unknown>): Promise<{ data: unknown; status: number }>; graphql(q: string, v?: Record<string, unknown>): Promise<unknown> };
const installationClient = async (c: Ctx, who = "acme-install") => (await c.app.getInstallationOctokit(INSTALLATIONS[who]!)) as unknown as Client;

/** The requests of a span, leaving out the token requests. */
const requestsOf = (c: Ctx, s: Span) => c.requests.slice(s.start, s.end).filter((r) => !r.url.startsWith("/app/"));

/** The last ETag the stand-in answered `url` for `who` before request index `before`. */
function etagBefore(c: Ctx, r: Req): string | null {
  const at = c.requests.indexOf(r);
  for (let i = at - 1; i >= 0; i--) {
    const p = c.requests[i]!;
    if (p.method === "GET" && p.url === r.url && p.who === r.who && p.etag) return p.etag;
  }
  return null;
}

/** The last ETag the stand-in answered `url` for `who` during the span. */
function etagIn(c: Ctx, s: Span, url: string, who: string): string | null {
  return requestsOf(c, s).filter((p) => p.url === url && p.who === who && p.etag).at(-1)?.etag ?? null;
}

const show = (rs: Req[]) => JSON.stringify(rs.map((r) => `${r.method} ${r.url} [${r.who}] If-None-Match=${r.ifNoneMatch ?? "none"} → ${r.status}`), null, 1);

// ---- Background ----

Given("the factory reads GitHub as the installation {string}", async function (who: string) {
  assert.ok(INSTALLATIONS[who]);
  await start(this);
});

Given("CI on {string} is pending, with the check {string} still running", function (sha: string, check: string) {
  ctx(this).ci.set(sha, [{ name: check, status: "in_progress", conclusion: null, url: `https://github.com/${REPO}/actions/runs/7200` }]);
});

Given("CI on {string} failed, with the check {string} failed at {string}", function (sha: string, check: string, url: string) {
  ctx(this).ci.set(sha, [{ name: check, status: "completed", conclusion: "failure", url }]);
});

// ---- The scheduler's reads ----

async function schedulerRead(c: Ctx, waits: CiWait[] = c.waits): Promise<SchedulerRead> {
  const start = c.requests.length;
  const h = host(c, "acme-install");
  const bySha = new Map<string, ShaRead>();
  const of = (sha: string) => {
    if (!bySha.has(sha)) bySha.set(sha, {});
    return bySha.get(sha)!;
  };
  const recording = {
    async checksOnSha(repo: string, sha: string) {
      const s = await h.checksOnSha(repo, sha).catch((e) => { of(sha).error = e; throw e; });
      of(sha).status = s;
      return s;
    },
    async ciChecksOnSha(repo: string, sha: string) {
      const checks = await h.ciChecksOnSha(repo, sha).catch((e) => { of(sha).error = e; throw e; });
      of(sha).checks = checks;
      return checks;
    },
  };
  const held = await heldOnCi(waits, recording, new Date());
  for (const w of waits) {
    if (of(w.sha).checks !== undefined || of(w.sha).error !== undefined) continue;
    try {
      of(w.sha).checks = await h.ciChecksOnSha(w.repo, w.sha);
    } catch (e) {
      of(w.sha).error = e;
    }
  }
  // What CI on each commit was as this read ended, so a later step can check it hasn't changed since.
  const ci = new Map(waits.map((w) => [w.sha, JSON.stringify(runsFor(c, "acme-install", w.sha))]));
  const read = { start, end: c.requests.length, held, bySha, ci };
  c.reads.push(read);
  return read;
}

const times: Record<string, number> = { once: 1, twice: 2 };

Given(re(`the scheduler has read CI on "([^"]+)" (once|twice)`), async function (_sha: string, n: string) {
  for (let i = 0; i < times[n]!; i++) await schedulerRead(ctx(this));
});

Given(re(`the scheduler has read CI on "([^"]+)" again`), async function (_sha: string) {
  await schedulerRead(ctx(this));
});

When(re(`the scheduler reads CI on "([^"]+)" (again|a third time)`), async function (_sha: string, _when: string) {
  await schedulerRead(ctx(this));
});

Given(re(`CI on "([^"]+)" hasn't changed since( the first read)?`), function (sha: string, since: string | undefined) {
  const c = ctx(this);
  const read = since ? c.reads[0] : c.reads.at(-1);
  assert.ok(read, "the scheduler hasn't read CI yet");
  const then = read.ci.get(sha);
  assert.ok(then, `the scheduler's${since ? " first" : " last"} read didn't read CI on ${sha}`);
  assert.equal(JSON.stringify(runsFor(c, "acme-install", sha)), then, `CI on ${sha} has changed since the scheduler's${since ? " first" : " last"} read`);
});

Given("the check {string} on {string} has since passed", function (check: string, sha: string) {
  ctx(this).ci.set(sha, [{ name: check, status: "completed", conclusion: "success", url: `https://github.com/${REPO}/actions/runs/7200` }]);
});

Given("the check {string} on {string} has since failed at {string}", function (check: string, sha: string, url: string) {
  ctx(this).ci.set(sha, [{ name: check, status: "completed", conclusion: "failure", url }]);
});

function nthRead(c: Ctx, ordinal: string): SchedulerRead {
  const n = ORDINAL[ordinal]!;
  const r = c.reads[n - 1];
  assert.ok(r, `the scheduler read CI ${c.reads.length} times, not ${n}`);
  return r;
}

Then(re("each request of the (second|third) read carries `If-None-Match` with the ETag GitHub gave the same URL on the first read"), function (ordinal: string) {
  const c = ctx(this);
  const first = nthRead(c, "first");
  const rs = requestsOf(c, nthRead(c, ordinal));
  assert.ok(rs.length > 0, `the ${ordinal} read sent GitHub no request`);
  for (const r of rs) {
    const etag = etagIn(c, first, r.url, r.who);
    assert.ok(etag, `GitHub gave ${r.url} no ETag on the first read: ${show(requestsOf(c, first))}`);
    assert.equal(r.ifNoneMatch, etag, `the ${ordinal} read's request ${r.method} ${r.url} didn't carry If-None-Match with the first read's ETag: ${show(rs)}`);
  }
});

Then(re("GitHub answered 304 to each request of the (second|third) read"), function (ordinal: string) {
  const c = ctx(this);
  const rs = requestsOf(c, nthRead(c, ordinal));
  assert.ok(rs.length > 0, `the ${ordinal} read sent GitHub no request`);
  assert.ok(rs.every((r) => r.status === 304), `GitHub didn't answer 304 to every request of the ${ordinal} read: ${show(rs)}`);
});

function lastRead(c: Ctx, sha: string): ShaRead {
  const r = c.reads.at(-1);
  assert.ok(r, "the scheduler never read CI");
  const s = r.bySha.get(sha);
  assert.ok(s, `the scheduler's last read didn't read CI on ${sha}`);
  assert.equal(s.error, undefined, `the scheduler's last read of CI on ${sha} failed: ${s.error instanceof Error ? s.error.stack : String(s.error)}`);
  return s;
}

Then("the scheduler reads CI on {string} as pending, with the check {string} still running", function (sha: string, check: string) {
  const c = ctx(this);
  const s = lastRead(c, sha);
  assert.equal(s.status, "pending", `the scheduler read CI on ${sha} as ${s.status}`);
  const item = c.waits.find((w) => w.sha === sha)!.itemId;
  assert.ok(c.reads.at(-1)!.held.has(item), `the scheduler didn't hold item ${item} back on CI on ${sha}`);
  assert.deepEqual(s.checks?.map((x) => [x.name, x.conclusion]), [[check, "pending"]], `the scheduler read the checks on ${sha} as ${JSON.stringify(s.checks)}`);
});

Then("the scheduler reads CI on {string} as failed, with the check {string} failed at {string}", function (sha: string, check: string, url: string) {
  const s = lastRead(ctx(this), sha);
  assert.equal(s.status, "failure", `the scheduler read CI on ${sha} as ${s.status}`);
  assert.deepEqual(s.checks?.map((x) => [x.name, x.conclusion, x.url]), [[check, "failure", url]], `the scheduler read the checks on ${sha} as ${JSON.stringify(s.checks)}`);
});

Then("the scheduler reads CI on {string} as passed", function (sha: string) {
  const c = ctx(this);
  const s = lastRead(c, sha);
  assert.equal(s.status, "success", `the scheduler read CI on ${sha} as ${s.status}`);
  const item = c.waits.find((w) => w.sha === sha)!.itemId;
  assert.ok(!c.reads.at(-1)!.held.has(item), `the scheduler still held item ${item} back on CI on ${sha}`);
  assert.ok(s.checks?.length && s.checks.every((x) => x.conclusion === "success"), `the scheduler read the checks on ${sha} as ${JSON.stringify(s.checks)}`);
});

function checkRunsIn(c: Ctx, ordinal: string, sha: string): Req[] {
  return requestsOf(c, nthRead(c, ordinal)).filter((r) => pathOf(r.url) === checkRunsPath(sha) && r.who === "acme-install");
}

Then(re("the (second|third) read of the check runs on \"([^\"]+)\" carrie[sd] `If-None-Match` with the ETag GitHub gave it on the (first|second) read"), function (ordinal: string, sha: string, earlier: string) {
  const c = ctx(this);
  const rs = checkRunsIn(c, ordinal, sha);
  assert.ok(rs.length > 0, `the ${ordinal} read didn't read the check runs on ${sha}`);
  const etag = etagIn(c, nthRead(c, earlier), rs[0]!.url, rs[0]!.who);
  assert.ok(etag, `GitHub gave the check runs on ${sha} no ETag on the ${earlier} read`);
  assert.equal(rs[0]!.ifNoneMatch, etag, `the ${ordinal} read of the check runs on ${sha} didn't carry the ${earlier} read's ETag: ${show(rs)}`);
});

Then(re("GitHub answered (200|304) to the (second|third) read of the check runs on \"([^\"]+)\""), function (status: string, ordinal: string, sha: string) {
  const rs = checkRunsIn(ctx(this), ordinal, sha);
  assert.ok(rs.length > 0, `the ${ordinal} read didn't read the check runs on ${sha}`);
  if (status === "200") assert.equal(rs[0]!.status, 200, `GitHub didn't answer 200 to the ${ordinal} read of the check runs on ${sha}: ${show(rs)}`);
  else assert.ok(rs.every((r) => r.status === 304), `GitHub didn't answer 304 to the ${ordinal} read of the check runs on ${sha}: ${show(rs)}`);
});

// ---- Many items over many ticks ----

Given("10 items wait on CI, each on its own commit in the repo {string}", function (repo: string) {
  const c = ctx(this);
  for (let i = 1; c.waits.length < 10; i++) {
    const sha = `d00d${String(i).padStart(3, "0")}`;
    c.waits.push({ itemId: String(482 + i), repo, sha, since: new Date(Date.now() - 60_000) });
    c.ci.set(sha, [{ name: "ci", status: "in_progress", conclusion: null, url: `https://github.com/${REPO}/actions/runs/${7300 + i}` }]);
  }
});

Given("CI on none of those commits changes", function () {
  const c = ctx(this);
  assert.equal(c.changeAfterTick, null, `CI on ${c.changeAfterTick?.sha} is set to change after tick ${c.changeAfterTick?.tick}`);
  assert.equal(new Set(c.waits.map((w) => w.sha)).size, 10, `${c.waits.length} items wait on CI, not 10 on their own commits`);
  for (const w of c.waits) {
    const runs = c.ci.get(w.sha);
    assert.deepEqual(runs?.map((r) => [r.name, r.status, r.conclusion]), [["ci", "in_progress", null]], `CI on ${w.sha} isn't the pending check "ci" the steps before set: ${JSON.stringify(runs)}`);
  }
});

Given(re(`CI on none of those commits changes, except item (\\d+)'s check "([^"]+)" on "([^"]+)" passes after the (\\d+)th tick`), function (_item: string, check: string, sha: string, tick: string) {
  ctx(this).changeAfterTick = { tick: Number(tick), sha, check };
});

/** The scheduler's ticks, which PBI 440's "the scheduler ticks <n> times" hands over to through the world's `tickTimes`. */
async function ticks(c: Ctx, n: number): Promise<void> {
  const start = c.requests.length;
  for (let i = 1; i <= n; i++) {
    await schedulerRead(c);
    const ch = c.changeAfterTick;
    if (ch && ch.tick === i) c.ci.set(ch.sha, [{ name: ch.check, status: "completed", conclusion: "success", url: `https://github.com/${REPO}/actions/runs/7200` }]);
  }
  c.ticks = { start, end: c.requests.length };
}

function tickRequests(c: Ctx): Req[] {
  assert.ok(c.ticks, "the scheduler didn't tick");
  return requestsOf(c, c.ticks);
}

const key200 = (r: Req) => `${r.who} ${r.method} ${r.url}`;

function oks(rs: Req[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rs) if (r.status === 200) m.set(key200(r), (m.get(key200(r)) ?? 0) + 1);
  return m;
}

Then(re("GitHub answered 200 at most once for each (other )?URL the scheduler read"), function (other: string | undefined) {
  const c = ctx(this);
  const rs = tickRequests(c);
  const skip = other && c.changeAfterTick ? checkRunsPath(c.changeAfterTick.sha) : null;
  const over = [...oks(rs)].filter(([k, n]) => n > 1 && !(skip && pathOf(k.split(" ")[2]!) === skip));
  assert.deepEqual(over, [], `GitHub answered 200 more than once to these URLs: ${JSON.stringify(over)}`);
});

Then("GitHub answered 304 to every other request the scheduler sent", function () {
  const rs = tickRequests(ctx(this));
  const odd = rs.filter((r) => r.status !== 200 && r.status !== 304);
  assert.deepEqual(odd.map((r) => `${r.method} ${r.url} → ${r.status}`), [], "GitHub answered these requests neither 200 nor 304");
  assert.ok(rs.some((r) => r.status === 304), `GitHub answered no request the scheduler sent with 304: ${rs.length} requests, all 200`);
});

Then("GitHub answered 304 to at least one request for each of the 10 commits", function () {
  const c = ctx(this);
  const rs = tickRequests(c);
  const none = c.waits.map((w) => w.sha).filter((sha) => !rs.some((r) => pathOf(r.url).startsWith(`/repos/${REPO}/commits/${sha}/`) && r.status === 304));
  assert.deepEqual(none, [], "GitHub answered no request for these commits with 304");
});

Then("GitHub answered 200 to the check runs on {string} exactly twice", function (sha: string) {
  const rs = tickRequests(ctx(this)).filter((r) => pathOf(r.url) === checkRunsPath(sha) && r.status === 200);
  assert.equal(rs.length, 2, `GitHub answered 200 to the check runs on ${sha} ${rs.length} times`);
});

// ---- The factory's own reads of a URL ----

async function factoryRead(c: Ctx, url: string, who = "acme-install"): Promise<Req | null> {
  const start = c.requests.length;
  const client = await installationClient(c, who);
  let error: unknown;
  try {
    await client.request(`GET ${url}`);
  } catch (e) {
    error = e;
  }
  const req = c.requests.slice(start).find((r) => r.method === "GET" && pathOf(r.url) === url) ?? null;
  c.outcomes.push({ start, end: c.requests.length, who, url, error });
  return req;
}

const nthUrl = (first: string, i: number) => first.replace("a0001", `a${String(i).padStart(4, "0")}`);

// 500 reads one after another take about half a second on a quiet machine, and past cucumber's 5-second default on a
// CI machine running several workers, so this step has a longer limit.
Given(re(`the factory has remembered answers for (\\d+) URLs, read one after another, the first being "([^"]+)"`), { timeout: 60_000 }, async function (n: string, first: string) {
  const c = ctx(this);
  c.urls = Array.from({ length: Number(n) }, (_, i) => nthUrl(first, i + 1));
  for (const url of c.urls) assertEtagged(c, url, await factoryRead(c, url));
  assert.equal(c.cache.size(), Number(n), `the factory remembers ${c.cache.size()} answers after reading ${n} URLs`);
});

When(re(`the factory reads a new URL "([^"]+)"`), async function (url: string) {
  await factoryRead(ctx(this), url);
});

Given(re(`the factory has read "([^"]+)" again and GitHub answered 304`), async function (url: string) {
  const c = ctx(this);
  const r = await factoryRead(c, url);
  assert.ok(r, `the factory sent GitHub no read of ${url}`);
  assert.equal(r.status, 304, `GitHub answered ${r.status} to the read of ${url}, not 304`);
});

When(re(`the factory reads the second of the (\\d+) URLs again`), async function (_n: string) {
  const c = ctx(this);
  await factoryRead(c, c.urls[1]!);
});

When(re(`the factory reads "([^"]+)" again`), async function (url: string) {
  await factoryRead(ctx(this), url);
});

function lastReadOf(c: Ctx, url: string): Req {
  const r = c.requests.findLast((x) => x.method === "GET" && pathOf(x.url) === url && x.who === "acme-install");
  assert.ok(r, `the factory never read ${url}`);
  c.lastNamed = r;
  return r;
}

const urlNamed = (c: Ctx, named: string) => (named === "the second of the 500 URLs" ? c.urls[1]! : JSON.parse(named) as string);

Then(re("the read of (\"[^\"]+\"|the second of the 500 URLs) carried no `If-None-Match`"), function (named: string) {
  const c = ctx(this);
  const r = lastReadOf(c, urlNamed(c, named));
  assert.equal(r.ifNoneMatch, null, `the read of ${r.url} carried If-None-Match ${r.ifNoneMatch}`);
});

Then(re("the read of (\"[^\"]+\"|the second of the 500 URLs) carried `If-None-Match` with the ETag GitHub gave it before"), function (named: string) {
  const c = ctx(this);
  const r = lastReadOf(c, urlNamed(c, named));
  const etag = etagBefore(c, r);
  assert.ok(etag, `GitHub never gave ${r.url} an ETag before`);
  assert.equal(r.ifNoneMatch, etag, `the read of ${r.url} didn't carry If-None-Match with the ETag GitHub gave it before`);
});

Then(re("GitHub answered (200|304) to it"), function (status: string) {
  const r = ctx(this).lastNamed;
  assert.ok(r, "no read was named before");
  assert.equal(r.status, Number(status), `GitHub answered ${r.status} to the read of ${r.url}`);
});

/** Asserts the factory's read of `url` succeeded and GitHub answered it 200 with an ETag. */
function assertEtagged(c: Ctx, url: string, r: Req | null): void {
  const o = c.outcomes.at(-1);
  assert.equal(o?.error, undefined, `the factory's read of ${url} failed: ${String(o?.error)}`);
  assert.ok(r, `the factory sent GitHub no read of ${url}`);
  assert.equal(r.status, 200, `GitHub answered ${r.status} to the read of ${url}, not 200`);
  assert.ok(r.etag, `GitHub gave the read of ${url} no ETag`);
}

// ---- Installations and tokens ----

async function hostRead(c: Ctx, who: string, sha: string): Promise<void> {
  const start = c.requests.length;
  let checks: CiCheck[] | null | undefined;
  let error: unknown;
  try {
    checks = await host(c, who).ciChecksOnSha(REPO, sha);
  } catch (e) {
    error = e;
  }
  c.outcomes.push({ start, end: c.requests.length, who, url: checkRunsPath(sha), checks, error });
}

function lastOutcome(c: Ctx, who: string): Outcome {
  const o = c.outcomes.findLast((x) => x.who === who);
  assert.ok(o, `${who} never read`);
  return o;
}

function readReq(c: Ctx, o: Outcome): Req {
  const r = requestsOf(c, o).find((x) => x.method === "GET" && pathOf(x.url) === pathOf(o.url));
  assert.ok(r, `the read by ${o.who} of ${o.url} sent GitHub no request`);
  return r;
}

Given("the installation {string} has read the check runs on {string} and GitHub answered with the check {string} still running", async function (who: string, sha: string, check: string) {
  const c = ctx(this);
  await hostRead(c, who, sha);
  const o = lastOutcome(c, who);
  assert.equal(o.error, undefined, `the read by ${who} failed: ${String(o.error)}`);
  const r = readReq(c, o);
  assert.equal(r.status, 200, `GitHub answered ${r.status} to the read by ${who}, not 200`);
  const found = o.checks?.find((x) => x.name === check);
  assert.equal(found?.conclusion, "pending", `${who} read the checks as ${JSON.stringify(o.checks)}, not with ${check} still running`);
});

Given("GitHub shows the installation {string} the check runs on {string} with the check {string} passed", function (who: string, sha: string, check: string) {
  const c = ctx(this);
  if (!c.views.has(who)) c.views.set(who, new Map());
  c.views.get(who)!.set(sha, [{ name: check, status: "completed", conclusion: "success", url: `https://github.com/${REPO}/actions/runs/7299` }]);
});

When(re(`the installation "([^"]+)" reads the check runs on "([^"]+)"( again)?`), async function (who: string, sha: string, _again: string | undefined) {
  await hostRead(ctx(this), who, sha);
});

Given("GitHub answers the cell token for run {int} with a 404 for the check runs on {string}", function (_run: number, sha: string) {
  ctx(this).cellNotFound.add(sha);
});

When("the cell token for run {int} reads the check runs on {string}", async function (_run: number, sha: string) {
  const c = ctx(this);
  const start = c.requests.length;
  let error: unknown;
  let checks: CiCheck[] | null | undefined;
  try {
    const { token } = await host(c, "acme-install").cellToken(REPO);
    const Cell = timedOctokit({ baseUrl: c.base, cache: c.cache });
    const { data } = await new Cell({ auth: token }).request(CHECK_RUNS, { owner: "acme", repo: "widgets", ref: sha, per_page: 100 });
    checks = (data as { check_runs: { name: string; status: string; html_url: string }[] }).check_runs
      .map((r) => ({ name: r.name, url: r.html_url, conclusion: r.status === "completed" ? "success" : "pending" }) as CiCheck);
  } catch (e) {
    error = e;
  }
  c.outcomes.push({ start, end: c.requests.length, who: "cell", url: checkRunsPath(sha), checks, error });
});

Given("GitHub answers the next read by the installation {string} of the check runs on {string} with 304 and no body", function (who: string, sha: string) {
  ctx(this).bare304.add(`${who}@${sha}`);
});

const whoNamed = (named: string) => (named === "the cell token" ? "cell" : JSON.parse(named) as string);

Then(re("the read by (\"[^\"]+\"|the cell token) carried no `If-None-Match`"), function (named: string) {
  const c = ctx(this);
  const r = readReq(c, lastOutcome(c, whoNamed(named)));
  assert.equal(r.ifNoneMatch, null, `the read by ${named} carried If-None-Match ${r.ifNoneMatch}`);
});

Then(re("the read by (\"[^\"]+\") carried `If-None-Match` with the ETag GitHub gave it before"), function (named: string) {
  const c = ctx(this);
  const r = readReq(c, lastOutcome(c, whoNamed(named)));
  const etag = etagBefore(c, r);
  assert.ok(etag, `GitHub never gave ${named} an ETag for ${r.url} before`);
  assert.equal(r.ifNoneMatch, etag, `the read by ${named} didn't carry If-None-Match with the ETag GitHub gave it before: ${show([r])}`);
});

Then("GitHub answered 200 to the read by {string}", function (who: string) {
  const c = ctx(this);
  const r = readReq(c, lastOutcome(c, who));
  assert.equal(r.status, 200, `GitHub answered ${r.status} to the read by ${who}`);
});

Then(re(`"([^"]+)" reads the check "([^"]+)" on "([^"]+)" as (passed|still running)`), function (who: string, check: string, _sha: string, as: string) {
  const o = lastOutcome(ctx(this), who);
  assert.equal(o.error, undefined, `the read by ${who} failed: ${String(o.error)}`);
  const found = o.checks?.find((x) => x.name === check);
  assert.equal(found?.conclusion, as === "passed" ? "success" : "pending", `${who} read the checks as ${JSON.stringify(o.checks)}`);
});

Then("the cell token's read fails as not found, not with the installation's answer", function () {
  const o = lastOutcome(ctx(this), "cell");
  assert.equal(o.checks, undefined, `the cell token read the checks ${JSON.stringify(o.checks)}`);
  assert.equal((o.error as { status?: number } | undefined)?.status, 404, `the cell token's read didn't fail as not found: ${String(o.error)}`);
});

Then("{string} doesn't read the check {string} on {string} as still running", function (who: string, check: string, _sha: string) {
  const o = lastOutcome(ctx(this), who);
  const found = o.checks?.find((x) => x.name === check);
  assert.notEqual(found?.conclusion, "pending", `${who} read the check ${check} as still running from an answer GitHub never gave it`);
});

Then("the installation {string} reading the check runs on {string} again carries `If-None-Match` with the ETag GitHub gave it before", async function (who: string, sha: string) {
  const c = ctx(this);
  await hostRead(c, who, sha);
  const r = readReq(c, lastOutcome(c, who));
  const etag = etagBefore(c, r);
  assert.ok(etag, `GitHub never gave ${who} an ETag for ${r.url} before`);
  assert.equal(r.ifNoneMatch, etag, `the read by ${who} didn't carry If-None-Match with the ETag GitHub gave it before: ${show([r])}`);
});

// ---- Requests that aren't plain reads ----

Given(re(`the factory has read "([^"]+)" and GitHub gave it an ETag`), async function (url: string) {
  const c = ctx(this);
  assertEtagged(c, url, await factoryRead(c, url));
});

When(re(`the factory sends a (POST|PUT|PATCH|DELETE) request to "([^"]+)"`), async function (method: string, url: string) {
  const c = ctx(this);
  const client = await installationClient(c);
  const start = c.requests.length;
  let error: unknown;
  try {
    await client.request(`${method} ${url}`, method === "DELETE" ? {} : { body: "Still waiting on CI." });
  } catch (e) {
    error = e;
  }
  c.outcomes.push({ start, end: c.requests.length, who: `factory ${method}`, url, error });
});

Then(re("the (POST|PUT|PATCH|DELETE) request carried no `If-None-Match`"), function (method: string) {
  const c = ctx(this);
  const o = lastOutcome(c, `factory ${method}`);
  const r = requestsOf(c, o).find((x) => x.method === method);
  assert.ok(r, `the factory sent GitHub no ${method} request`);
  assert.equal(r.ifNoneMatch, null, `the ${method} request carried If-None-Match ${r.ifNoneMatch}`);
});

Then("the read after it carried `If-None-Match` with the ETag GitHub gave it before", function () {
  const c = ctx(this);
  const o = c.outcomes.at(-1)!;
  const r = readReq(c, o);
  const etag = etagBefore(c, r);
  assert.ok(etag, `GitHub never gave ${r.url} an ETag before`);
  assert.equal(r.ifNoneMatch, etag, `the read after it didn't carry If-None-Match with the ETag GitHub gave it before: ${show([r])}`);
});

async function boardQuery(c: Ctx, login: string, number: number): Promise<void> {
  const client = await installationClient(c);
  const start = c.requests.length;
  let error: unknown;
  try {
    await client.graphql(BOARD, { login, number });
  } catch (e) {
    error = e;
  }
  c.outcomes.push({ start, end: c.requests.length, who: "factory graphql", url: "/graphql", error });
}

Given("the factory has sent the board query for {string} project {int} to GitHub's GraphQL endpoint and GitHub gave the answer an ETag", async function (login: string, number: number) {
  const c = ctx(this);
  (c as Ctx & { board?: [string, number] }).board = [login, number];
  await boardQuery(c, login, number);
  const o = lastOutcome(c, "factory graphql");
  assert.equal(o.error, undefined, `the board query failed: ${String(o.error)}`);
  const r = requestsOf(c, o).find((x) => x.method === "POST" && x.url === "/graphql");
  assert.ok(r, "the factory sent GitHub no GraphQL request");
  assert.equal(r.status, 200, `GitHub answered ${r.status} to the board query, not 200`);
  assert.ok(r.etag, "GitHub gave the board query's answer no ETag");
});

Given("the factory has read the check runs on {string} and GitHub gave it an ETag", async function (sha: string) {
  const c = ctx(this);
  await hostRead(c, "acme-install", sha);
  const o = lastOutcome(c, "acme-install");
  assert.equal(o.error, undefined, `the factory's read of the check runs on ${sha} failed: ${String(o.error)}`);
  const r = readReq(c, o);
  assert.equal(r.status, 200, `GitHub answered ${r.status} to the read of the check runs on ${sha}, not 200`);
  assert.ok(r.etag, `GitHub gave the read of the check runs on ${sha} no ETag`);
});

When("the factory sends the same board query again", async function () {
  const c = ctx(this) as Ctx & { board?: [string, number] };
  assert.ok(c.board);
  await boardQuery(c, ...c.board);
});

When("the factory reads the check runs on {string} again", async function (sha: string) {
  await hostRead(ctx(this), "acme-install", sha);
});

Then("the second GraphQL request carried no `If-None-Match`", function () {
  const c = ctx(this);
  const gql = c.requests.filter((r) => r.method === "POST" && r.url === "/graphql");
  assert.ok(gql.length >= 2, `the factory sent ${gql.length} GraphQL requests`);
  assert.equal(gql[1]!.ifNoneMatch, null, `the second GraphQL request carried If-None-Match ${gql[1]!.ifNoneMatch}`);
});

Then("the second read of the check runs on {string} carried `If-None-Match` with the ETag GitHub gave it before", function (sha: string) {
  const c = ctx(this);
  const reads = c.requests.filter((r) => r.method === "GET" && pathOf(r.url) === checkRunsPath(sha) && r.who === "acme-install");
  assert.ok(reads.length >= 2, `the factory read the check runs on ${sha} ${reads.length} times`);
  const etag = etagBefore(c, reads[1]!);
  assert.ok(etag, `GitHub never gave the check runs on ${sha} an ETag before`);
  assert.equal(reads[1]!.ifNoneMatch, etag, `the second read of the check runs on ${sha} didn't carry If-None-Match with the ETag GitHub gave it before: ${show(reads)}`);
});
