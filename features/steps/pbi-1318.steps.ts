// Step definitions for features/pbi-1318-github-request-counts-per-route.feature.
//
// Each scenario runs three processes that talk to GitHub: the worker, the API and the cell API. Each has its own
// rate-limit tracker (GitHubRateLimits) on the scenario's clock, with a GitHubRequestCounts (src/adapters/github/
// request-counts.ts) for that process, given to the tracker as its `counts`, an ETag store of its own, which the counts
// report the dropped answers of, and an Octokit that githubOctokit builds on the tracker, the store and a fake GitHub.
// Every line the tracker and the counts log goes to the process's own log.
//
// The fake GitHub is the one the three share. It reports the installation's limit, its remaining count and its reset
// on every answer, as the scenario last set them, and answers:
// - a refusal, 403 with nothing left, once a step says GitHub says the limit is reached, until an answer after the reset;
// - 304 to a read that asks again with an ETag, while a step says GitHub answers 304;
// - otherwise 200 to a read, with an ETag, and 201 to a write.
// A request is made as the code makes it, with Octokit's route template ("GET /repos/{owner}/{repo}/commits/{ref}/check-runs")
// and its parameters. The harness keeps its own tally of each process's answers by route, used (any answer but 304 or
// a refusal) and free (304), to compare a line with.
//
// The time is 14:05 UTC on 2026-12-24 until a step names another, so "the hour" is 14:00 to 15:00. "The hour ends"
// moves the clock to the hour's end and runs each process's `tick`, as its timer would, then on to 5 minutes into the
// next hour. GitHub's reset is 15:10 until a step names another. "The background reads stop" is the worker's board poll
// asking its tracker for the low-budget hold (backgroundHold), which it does after every step that sets what GitHub's
// answers report as left.
//
// A count line and a reset line read as request-counts.ts's comment sets out; the steps parse them so.
//
// Given and When set up and record. Where one names numbers, statuses or a stop, it also asserts that the harness
// did what it says (the tally of GitHub's answers, the worker's low-budget hold), so its words can't drift from what
// it does. Every assertion about the lines is in a Then.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Octokit } from "@octokit/core";
import { etagCache, ETAG_ANSWERS, type EtagCache } from "../../src/adapters/github/etag.ts";
import { GitHubRateLimits, githubOctokit, rateLimited } from "../../src/adapters/github/rate-limit.ts";
import { GitHubRequestCounts, type CountingProcess } from "../../src/adapters/github/request-counts.ts";
import { timeOfDay } from "./pbi-826.steps.ts";

const DAY = "2026-12-24";
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00Z`);
const HOUR = 3_600_000;
const MIN = 60_000;
const re = (s: string) => new RegExp(`^${s}$`);
const DEFAULT_TOKEN = "ghs_default1318";

/** The routes the scenarios name, as Octokit's templates. */
const CHECK_RUNS = "GET /repos/{owner}/{repo}/commits/{ref}/check-runs";
const ISSUE_COMMENTS = "GET /repos/{owner}/{repo}/issues/{issue_number}/comments";
const CREATE_COMMENT = "POST /repos/{owner}/{repo}/issues/{issue_number}/comments";
const REVIEWS = "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews";
/** The route each process's answer that reports what's left is asked on: no scenario counts it by name. */
const REPORT = "GET /repos/{owner}/{repo}/pulls";
/** Distinct reads, for the scenarios that ask on many routes. The first is reading check runs. */
const ROUTES: { route: string; params: Record<string, string | number> }[] = [
  { route: CHECK_RUNS, params: { ref: "c0ffee1" } },
  { route: "GET /repos/{owner}/{repo}/commits/{ref}/check-suites", params: { ref: "c0ffee1" } },
  { route: "GET /repos/{owner}/{repo}/commits/{ref}/status", params: { ref: "c0ffee1" } },
  { route: ISSUE_COMMENTS, params: { issue_number: 4821 } },
  { route: REVIEWS, params: { pull_number: 4822 } },
  { route: "GET /repos/{owner}/{repo}/pulls/{pull_number}", params: { pull_number: 4822 } },
  { route: "GET /repos/{owner}/{repo}/pulls/{pull_number}/files", params: { pull_number: 4822 } },
  { route: "GET /repos/{owner}/{repo}/compare/{basehead}", params: { basehead: "main...c0ffee1" } },
  { route: "GET /repos/{owner}/{repo}/issues/{issue_number}", params: { issue_number: 4821 } },
  { route: "GET /repos/{owner}/{repo}/actions/runs", params: {} },
  { route: "GET /repos/{owner}/{repo}/branches/{branch}", params: { branch: "main" } },
  { route: "GET /repos/{owner}/{repo}/git/ref/{ref}", params: { ref: "heads/main" } },
];

type Tally = { used: number; free: number };
type Proc = {
  name: CountingProcess;
  limits: GitHubRateLimits;
  counts: GitHubRequestCounts;
  cache: EtagCache;
  logs: string[];
  kits: Map<string, Octokit>;
  /** What GitHub answered the last request that reached it: its status. */
  last: number | null;
  tally: Map<string, Tally>;
};
type Ctx = {
  now: Date;
  /** The end of the hour the clock is in. */
  hourEnd: Date;
  installation: string;
  owner: string;
  repo: string;
  gh: { limit: number; remaining: number; reset: Date; answer304: boolean; refuse: boolean };
  procs: Record<CountingProcess, Proc>;
  /** Reads a step named, waiting on the step that says what GitHub answered them. */
  pending: string[];
  /** The installation's remaining count GitHub's answers report at the stop, once a step names it. */
  stopAt: number | null;
  /** Each low-budget hold the worker's board poll found. */
  holds: number;
  /** How many routes a step said the worker asked on in the hour, for the steps after it to keep to. */
  routesAsked: number | null;
};

function ctx(world: object): Ctx {
  const w = world as { pbi1318?: Ctx };
  assert.ok(w.pbi1318, "this isn't a #1318 scenario");
  return w.pbi1318;
}

Before({ tags: "@pbi-1318" }, function () {
  const c = {
    now: at("14:05"), hourEnd: at("15:00"), installation: "acme-install", owner: "acme", repo: "widgets",
    gh: { limit: 5000, remaining: 5000, reset: at("15:10"), answer304: false, refuse: false },
    pending: [], stopAt: null, holds: 0, routesAsked: null,
  } as unknown as Ctx;
  const proc = (name: CountingProcess): Proc => {
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    const cache = etagCache();
    const counts = new GitHubRequestCounts({ process: name, now: () => c.now, log, etag: cache });
    const limits = new GitHubRateLimits({ now: () => c.now, log, sleep: async (ms) => { c.now = new Date(c.now.getTime() + ms); }, counts });
    const p: Proc = { name, limits, counts, cache, logs, kits: new Map(), last: null, tally: new Map() };
    return p;
  };
  c.procs = { worker: proc("worker"), API: proc("API"), "cell API": proc("cell API") };
  (this as { pbi1318?: Ctx }).pbi1318 = c;
});

// ---- the fake GitHub ----

const epoch = (d: Date) => String(Math.floor(d.getTime() / 1000));

function fakeGitHub(c: Ctx, p: Proc): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
    const headers = new Headers(req?.headers);
    new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
    const rate = (remaining: number) => ({
      "content-type": "application/json; charset=utf-8",
      "x-ratelimit-limit": String(c.gh.limit),
      "x-ratelimit-remaining": String(remaining),
      "x-ratelimit-reset": epoch(c.gh.reset),
      "x-ratelimit-resource": "core",
    });
    if (c.gh.refuse) {
      p.last = 403;
      return new Response(JSON.stringify({ message: "API rate limit exceeded for installation ID 1318." }), { status: 403, headers: rate(0) });
    }
    const etag = `"${Buffer.from(url).toString("base64url").slice(-24)}"`;
    if (method === "GET" && headers.has("if-none-match") && c.gh.answer304) {
      p.last = 304;
      return new Response(null, { status: 304, headers: { ...rate(c.gh.remaining), etag } });
    }
    const status = method === "GET" ? 200 : 201;
    p.last = status;
    const body = method === "GET" ? (/\/pulls$|\/comments$|\/reviews$|\/files$/.test(new URL(url).pathname) ? "[]" : "{}") : "{}";
    return new Response(body, { status, headers: { ...rate(c.gh.remaining), ...(method === "GET" ? { etag } : {}) } });
  }) as typeof fetch;
}

function kit(c: Ctx, p: Proc, token: string): Octokit {
  let k = p.kits.get(token);
  if (!k) {
    const Kit = githubOctokit({ limits: p.limits, installation: c.installation, fetch: fakeGitHub(c, p), cache: p.cache });
    k = new Kit({ auth: token });
    p.kits.set(token, k);
  }
  return k;
}

/** The process asks GitHub on `route`, as the code would, and the harness tallies GitHub's answer. A refusal is caught. */
async function ask(c: Ctx, p: Proc, route: string, params: Record<string, string | number> = {}, opts: { token?: string; owner?: string; repo?: string } = {}): Promise<void> {
  p.last = null;
  try {
    await kit(c, p, opts.token ?? DEFAULT_TOKEN).request(route, {
      owner: opts.owner ?? c.owner, repo: opts.repo ?? c.repo, ...params, ...(route.startsWith("POST") ? { body: "a comment" } : {}),
    });
  } catch (e) {
    if (!rateLimited(e)) throw e;
  }
  if (p.last === null || p.last === 403) return;
  const t = p.tally.get(route) ?? { used: 0, free: 0 };
  if (p.last === 304) t.free++;
  else t.used++;
  p.tally.set(route, t);
}

async function times(n: number, f: () => Promise<void>): Promise<void> {
  for (let i = 0; i < n; i++) await f();
}

/** The worker's board poll asks its tracker whether the background reads hold, as it does each time it would read. */
function poll(c: Ctx): void {
  if (c.procs.worker.limits.backgroundHold(c.installation)) c.holds++;
}

/** GitHub's answers report `remaining` left: each process gets one answer saying so, and the board poll asks. */
async function report(c: Ctx, remaining: number): Promise<void> {
  c.gh.remaining = remaining;
  for (const p of Object.values(c.procs)) await ask(c, p, REPORT);
  poll(c);
}

/** GitHub says the limit is reached: each process is refused, with nothing left, and the board poll asks. */
async function limitReached(c: Ctx): Promise<void> {
  c.gh.refuse = true;
  for (const p of Object.values(c.procs)) await ask(c, p, REPORT);
  poll(c);
}

function endHour(c: Ctx): void {
  c.now = c.hourEnd;
  for (const p of Object.values(c.procs)) p.counts.tick();
  c.hourEnd = new Date(c.hourEnd.getTime() + HOUR);
  c.now = new Date(c.hourEnd.getTime() - HOUR + 5 * MIN);
  if (c.gh.reset <= c.now) c.gh.reset = new Date(c.gh.reset.getTime() + HOUR);
}

/**
 * The pending reads of check runs, made one after another, with the statuses the step says GitHub answered, in order.
 * It asserts the reads were as many as the statuses, and that the harness's tally of GitHub's answers grew by what the
 * statuses add up to: a 304 free, anything else used.
 */
async function readPending(c: Ctx, statuses: number[]): Promise<void> {
  const w = c.procs.worker;
  assert.equal(c.pending.length, statuses.length, `the step names ${statuses.length} reads, and ${c.pending.length} are waiting`);
  assert.ok(statuses.every((s) => s === 200 || s === 304), `the fake GitHub answers a read 200 or 304, not ${statuses.join(", ")}`);
  const start = { ...(w.tally.get(CHECK_RUNS) ?? { used: 0, free: 0 }) };
  c.gh.answer304 = statuses.includes(304);
  const shas = c.pending;
  c.pending = [];
  for (const sha of shas) await ask(c, w, CHECK_RUNS, { ref: sha });
  const after = w.tally.get(CHECK_RUNS) ?? { used: 0, free: 0 };
  const want = { used: statuses.filter((s) => s !== 304).length, free: statuses.filter((s) => s === 304).length };
  assert.deepEqual({ used: after.used - start.used, free: after.free - start.free }, want,
    `GitHub answered the reads of check runs ${statuses.join(", ")}, so they count ${want.used} used and ${want.free} free`);
}

const fill = (n: number, status: number) => Array.from({ length: n }, () => status);

/** The worker's board poll finds the background reads held, as a step that says they stopped claims. */
function assertStopped(c: Ctx): void {
  assert.ok(c.procs.worker.limits.backgroundHold(c.installation), `the worker's tracker holds the background reads at ${c.gh.remaining} of ${c.gh.limit} left`);
  assert.ok(c.holds > 0, "the worker's board poll found the background reads held");
}

const numbers = (list: string) => list.split(/,\s*|\s+and\s+/).map((s) => Number(s.trim()));
const quoted = (list: string) => [...list.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
const ownerRepo = (full: string) => {
  const [owner, repo] = full.split("/");
  return { owner, repo };
};

// ---- the background ----

Given("the factory reads GitHub as the installation {string} with a limit of {int} requests an hour", function (inst: string, limit: number) {
  const c = ctx(this);
  c.installation = inst;
  c.gh.limit = limit;
  c.gh.remaining = limit;
});

Given("the factory works on the repo {string}", function (full: string) {
  Object.assign(ctx(this), ownerRepo(full));
});

timeOfDay.push({
  owns: (world) => (world as { pbi1318?: Ctx }).pbi1318 !== undefined,
  set: (world, hhmm) => {
    ctx(world).now = at(hhmm);
  },
});

// ---- reads of check runs (@ac-1) ----

Given("the worker read the check runs on commit {string} {int} times in the hour", function (sha: string, n: number) {
  ctx(this).pending.push(...Array.from({ length: n }, () => sha));
});

Given("the worker read the check runs on commits {string}, {string} and {string} in the hour", function (a: string, b: string, d: string) {
  ctx(this).pending.push(a, b, d);
});

Given("GitHub answered {int} to the first read and {int} to the other {int}", async function (first: number, rest: number, n: number) {
  await readPending(ctx(this), [first, ...fill(n, rest)]);
});

Given("GitHub answered {int} to all {int}", async function (status: number, n: number) {
  await readPending(ctx(this), fill(n, status));
});

Given("GitHub answered {int} to each of those reads", async function (status: number) {
  const c = ctx(this);
  await readPending(c, fill(c.pending.length, status));
});

Given("the worker read the check runs on commit {string} twice more and GitHub answered {int} to both", async function (sha: string, status: number) {
  const c = ctx(this);
  c.pending.push(sha, sha);
  await readPending(c, fill(2, status));
});

Given(re(`the worker read the check runs on commit "([^"]+)" (\\d+) times in the (?:next )?hour, answered 304 on (?:all )?(\\d+)(?: of them)?`), async function (sha: string, n: string, free: string) {
  const c = ctx(this);
  c.pending.push(...Array.from({ length: Number(n) }, () => sha));
  await readPending(c, [...fill(Number(n) - Number(free), 200), ...fill(Number(free), 304)]);
});

// ---- the hour ----

Given("the hour has ended", function () {
  endHour(ctx(this));
});

When(re(`the (?:next )?hour ends`), function () {
  endHour(ctx(this));
});

// ---- many routes (@ac-2) ----

Given(re(`the worker asked GitHub on (\\d+) routes in the hour, using (.+) requests of the budget`), async function (n: string, list: string) {
  const c = ctx(this);
  const used = numbers(list);
  assert.equal(used.length, Number(n), `the step names ${n} routes`);
  c.gh.answer304 = false;
  for (const [i, u] of used.entries()) await times(u, () => ask(c, c.procs.worker, ROUTES[i].route, ROUTES[i].params));
});

Given("the worker asked GitHub on {int} routes in the hour", function (n: number) {
  // The steps after it ask on them; they check they ask on this many.
  assert.ok(n >= 1 && n <= ROUTES.length, `the harness has ${ROUTES.length} routes to ask on, not ${n}`);
  ctx(this).routesAsked = n;
});

Given("one route, reading check runs, was asked {int} times, using {int} requests, with {int} answered 304", async function (n: number, used: number, free: number) {
  const c = ctx(this);
  assert.equal(used + free, n);
  c.gh.answer304 = true;
  // Each commit's first read is answered 200; every read after it asks with its ETag and is answered 304.
  for (let i = 0; i < used; i++) await ask(c, c.procs.worker, CHECK_RUNS, { ref: `c0ffee${i}` });
  for (let i = 0; i < free; i++) await ask(c, c.procs.worker, CHECK_RUNS, { ref: `c0ffee${i % used}` });
});

Given("each of the other {int} routes used between {int} and {int} requests, with none answered 304", async function (n: number, low: number, high: number) {
  const c = ctx(this);
  assert.ok(c.routesAsked !== null, "a step before this one says how many routes the worker asked on");
  assert.equal(1 + n, c.routesAsked, `reading check runs and ${n} others make ${1 + n} routes, not the ${c.routesAsked} the scenario names`);
  c.gh.answer304 = false;
  const step = (high - low) / (n - 1);
  for (let i = 0; i < n; i++) {
    const r = ROUTES[i + 1];
    await times(Math.round(high - i * step), () => ask(c, c.procs.worker, r.route, r.params));
  }
});

// ---- the ETag store (@ac-3) ----

Given(re(`the worker's ETag store (?:was full and )?dropped (\\d+) remembered answers in the (?:next )?hour`), async function (n: string) {
  const c = ctx(this);
  const w = c.procs.worker;
  c.gh.answer304 = false;
  // Fill the store, then read as many new commits as answers it drops: each new answer drops the one used longest ago.
  const fill = ETAG_ANSWERS - w.cache.size();
  const start = w.tally.get(CHECK_RUNS)?.used ?? 0;
  for (let i = 0; i < fill + Number(n); i++) await ask(c, w, CHECK_RUNS, { ref: `5ha${start + i}` });
});

Given("the worker's ETag store dropped no remembered answer in the hour", async function () {
  const c = ctx(this);
  c.gh.answer304 = false;
  for (let i = 0; i < 3; i++) await ask(c, c.procs.worker, CHECK_RUNS, { ref: `5ha${i}` });
});

// ---- the stop (@ac-4) ----

Given(re(`the worker, the API and the cell API have each asked GitHub for "([^"]+)" in the hour`), async function (_inst: string) {
  const c = ctx(this);
  c.gh.answer304 = true;
  await times(3, () => ask(c, c.procs.worker, CHECK_RUNS, { ref: "c0ffee1" }));
  c.gh.answer304 = false;
  await times(2, () => ask(c, c.procs.API, ISSUE_COMMENTS, { issue_number: 4821 }));
  await ask(c, c.procs["cell API"], CREATE_COMMENT, { issue_number: 4822 });
});

When(re(`GitHub's answers report (\\d+) of (\\d+) requests left for "([^"]+)"`), async function (left: string, _total: string, _inst: string) {
  await report(ctx(this), Number(left));
});

Given(re(`GitHub's answers reported (\\d+) of (\\d+) requests left for "([^"]+)" and the background reads stopped`), async function (left: string, _total: string, _inst: string) {
  const c = ctx(this);
  await report(c, Number(left));
  assertStopped(c);
});

When("the background reads stop", function () {
  const c = ctx(this);
  poll(c);
  assertStopped(c);
});

Given("the worker has used {int} requests reading check runs in the hour", async function (n: number) {
  const c = ctx(this);
  c.gh.answer304 = false;
  for (let i = 0; i < n; i++) await ask(c, c.procs.worker, CHECK_RUNS, { ref: `c0ffee${i}` });
});

When("the cell API gets {int} more answers from GitHub, each reporting fewer requests left, none of them 0", async function (n: number) {
  const c = ctx(this);
  for (let i = 0; i < n; i++) {
    c.gh.remaining = Math.max(1, c.gh.remaining - 1);
    await ask(c, c.procs["cell API"], CREATE_COMMENT, { issue_number: 4822 });
  }
  poll(c);
});

// ---- the limit (@ac-5) ----

Given(re(`the background reads stopped when GitHub's answers reported (\\d+) of (\\d+) requests left for "([^"]+)"`), function (left: string, _total: string, _inst: string) {
  // The step after it names what each process had used by then, and makes the stop.
  ctx(this).stopAt = Number(left);
});

/** Each process makes the requests the step says it had used by the stop, the last of them the answer that stops. */
async function upToStop(c: Ctx, used: Record<CountingProcess, { route: string; params: Record<string, string | number>; n: number }>): Promise<void> {
  assert.ok(c.stopAt !== null, "a step names the stop first");
  c.gh.answer304 = false;
  c.gh.remaining = 4000;
  for (const p of Object.values(c.procs)) {
    const u = used[p.name];
    // One of each process's requests is the answer that reports what's left at the stop.
    await times(u.n - (u.route === REPORT ? 1 : 0), () => ask(c, p, u.route, u.params));
  }
  await report(c, c.stopAt);
  assertStopped(c);
}

Given(re(`at the stop the worker had used (\\d+) requests, the API (\\d+) and the cell API (\\d+)`), async function (w: string, a: string, cell: string) {
  await upToStop(ctx(this), {
    worker: { route: REPORT, params: {}, n: Number(w) },
    API: { route: REPORT, params: {}, n: Number(a) },
    "cell API": { route: REPORT, params: {}, n: Number(cell) },
  });
});

Given("at the stop the cell API had used {int} requests on the route for creating a comment", async function (n: number) {
  await upToStop(ctx(this), {
    worker: { route: REPORT, params: {}, n: 1 },
    API: { route: REPORT, params: {}, n: 1 },
    "cell API": { route: CREATE_COMMENT, params: { issue_number: 4822 }, n },
  });
});

/** After the stop, each request GitHub answers reports one fewer left, down to 1. */
async function afterStop(c: Ctx, p: Proc, n: number, route: string, params: Record<string, string | number>): Promise<void> {
  c.gh.answer304 = false;
  for (let i = 0; i < n; i++) {
    c.gh.remaining = Math.max(1, c.gh.remaining - 1);
    await ask(c, p, route, params);
  }
}

Given(re(`after the stop the worker used (\\d+) requests, the API (\\d+) and the cell API (\\d+)`), async function (w: string, a: string, cell: string) {
  const c = ctx(this);
  await afterStop(c, c.procs.worker, Number(w), CHECK_RUNS, { ref: "c0ffee1" });
  await afterStop(c, c.procs.API, Number(a), ISSUE_COMMENTS, { issue_number: 4821 });
  await afterStop(c, c.procs["cell API"], Number(cell), CREATE_COMMENT, { issue_number: 4822 });
  poll(c);
});

Given("after the stop the cell API used {int} more requests on the route for creating a comment", async function (n: number) {
  const c = ctx(this);
  await afterStop(c, c.procs["cell API"], n, CREATE_COMMENT, { issue_number: 4822 });
  poll(c);
});

When(re(`GitHub says the limit is reached for "([^"]+)"`), async function (_inst: string) {
  await limitReached(ctx(this));
});

Given(re(`GitHub (?:has said the limit is reached|then said the limit was reached) for "([^"]+)"`), async function (_inst: string) {
  await limitReached(ctx(this));
});

Given(re(`the background reads stopped at (\\d+) requests left for "([^"]+)"(?:, until the reset at (\\d\\d:\\d\\d))?`), async function (left: string, _inst: string, reset?: string) {
  const c = ctx(this);
  if (reset) c.gh.reset = at(reset);
  await report(c, Number(left));
  assertStopped(c);
});

When("GitHub refuses {int} more of the cell API's requests with nothing left, before the reset", async function (n: number) {
  const c = ctx(this);
  c.gh.refuse = true;
  await times(n, () => ask(c, c.procs["cell API"], CREATE_COMMENT, { issue_number: 4822 }));
  poll(c);
});

// ---- the reset (@ac-6) ----

Given("the worker's last answer before the reset reported {int} requests left", async function (n: number) {
  const c = ctx(this);
  c.gh.remaining = n;
  await ask(c, c.procs.worker, REPORT);
  poll(c);
});

/** GitHub's budget is full again after the reset, which it reports on every answer from now on. */
function afterReset(c: Ctx): void {
  assert.ok(c.now >= c.gh.reset, "the time is after the reset");
  c.gh.refuse = false;
  c.gh.remaining = c.gh.limit - 1;
  c.gh.reset = new Date(c.now.getTime() + HOUR);
}

When("the worker gets its first answer from GitHub after the reset", async function () {
  const c = ctx(this);
  afterReset(c);
  await ask(c, c.procs.worker, REPORT);
  poll(c);
});

When("the worker gets {int} answers from GitHub after the reset", async function (n: number) {
  const c = ctx(this);
  afterReset(c);
  for (let i = 0; i < n; i++) {
    await ask(c, c.procs.worker, REPORT);
    c.gh.remaining--;
  }
  poll(c);
});

When(re(`the worker gets its first answer after the reset, reading the comments on issue (\\d+) in the repo "([^"]+)" with the token "([^"]+)"`), async function (issue: string, full: string, token: string) {
  const c = ctx(this);
  afterReset(c);
  await ask(c, c.procs.worker, ISSUE_COMMENTS, { issue_number: Number(issue) }, { token, ...ownerRepo(full) });
  poll(c);
});

// ---- what a line holds (@ac-7) ----

Given(re(`the worker read the check runs on commit "([^"]+)" in the repo "([^"]+)"(?: with the token "([^"]+)")?`), async function (sha: string, full: string, token?: string) {
  const c = ctx(this);
  await ask(c, c.procs.worker, CHECK_RUNS, { ref: sha }, { ...(token ? { token } : {}), ...ownerRepo(full) });
});

Given(re(`the worker read the comments on issue (\\d+) in the repo "([^"]+)"(?: with the token "([^"]+)")?`), async function (issue: string, full: string, token?: string) {
  const c = ctx(this);
  await ask(c, c.procs.worker, ISSUE_COMMENTS, { issue_number: Number(issue) }, { ...(token ? { token } : {}), ...ownerRepo(full) });
});

Given("the worker read the reviews on pull request {int} in the repo {string}", async function (pr: number, full: string) {
  const c = ctx(this);
  await ask(c, c.procs.worker, REVIEWS, { pull_number: pr }, ownerRepo(full));
});

Given("the cell API created a comment on pull request {int} in the repo {string}", async function (pr: number, full: string) {
  const c = ctx(this);
  await ask(c, c.procs["cell API"], CREATE_COMMENT, { issue_number: pr }, ownerRepo(full));
});

// ---- reading the lines ----

type Kind = "hour" | "stop" | "limit";
type CountLine = { text: string; process: CountingProcess; kind: Kind; routes: { route: string; used: number; free: number }[]; rest: number; dropped: number };

const COUNT_LINE = /^github requests \((worker|cell API|API), (hour|stop|limit)\): (.*); the rest (\d+) used; (\d+) ETag answers dropped$/;
const RESET_LINE = /^github requests \((worker|cell API|API), reset\): (\d+) left before the reset$/;

function countLines(p: Proc, kind?: Kind): CountLine[] {
  const out: CountLine[] = [];
  for (const text of p.logs) {
    const m = COUNT_LINE.exec(text);
    if (!m) continue;
    const routes = m[3].split(", ").filter(Boolean).map((part) => {
      const r = /^(.+) (\d+) used (\d+) free$/.exec(part);
      assert.ok(r, `a route's part of the count line reads "<route> <n> used <n> free", not "${part}", in: ${text}`);
      return { route: r[1], used: Number(r[2]), free: Number(r[3]) };
    });
    const line: CountLine = { text, process: m[1] as CountingProcess, kind: m[2] as Kind, routes, rest: Number(m[4]), dropped: Number(m[5]) };
    if (!kind || line.kind === kind) out.push(line);
  }
  return out;
}

const resetLines = (p: Proc) => p.logs.filter((l) => RESET_LINE.test(l));
const show = (p: Proc) => `the ${p.name} logged:\n${p.logs.join("\n") || "(nothing)"}`;

function only(p: Proc, kind: Kind): CountLine {
  const lines = countLines(p, kind);
  assert.equal(lines.length, 1, `the ${p.name} logs one count line for the ${kind === "hour" ? "hour" : `hour so far at the ${kind}`}; ${show(p)}`);
  return lines[0];
}

function routeIn(line: CountLine, route: string) {
  const r = line.routes.find((x) => x.route === route);
  assert.ok(r, `the count line names ${route}: ${line.text}`);
  return r;
}

const totalUsed = (line: CountLine) => line.routes.reduce((n, r) => n + r.used, 0) + line.rest;
const totalFree = (line: CountLine) => line.routes.reduce((n, r) => n + r.free, 0);
const PROC = "(worker|cell API|API)";

// ---- the hour's line (@ac-1, @ac-2, @ac-3) ----

Then("the worker logs a count line for the hour", function () {
  only(ctx(this).procs.worker, "hour");
});

Then(re(`the line gives the route for reading check runs (\\d+) requests? used and (\\d+) free`), function (used: string, free: string) {
  const r = routeIn(only(ctx(this).procs.worker, "hour"), CHECK_RUNS);
  assert.deepEqual({ used: r.used, free: r.free }, { used: Number(used), free: Number(free) });
});

Then("the line names the route for reading check runs only once", function () {
  const line = only(ctx(this).procs.worker, "hour");
  assert.equal(line.routes.filter((r) => r.route === CHECK_RUNS).length, 1, line.text);
});

Then("the worker has logged a count line for each of the two hours", function () {
  const w = ctx(this).procs.worker;
  assert.equal(countLines(w, "hour").length, 2, show(w));
});

function hourLine(world: object, which: string): CountLine {
  const w = ctx(world).procs.worker;
  const lines = countLines(w, "hour");
  assert.equal(lines.length, 2, show(w));
  return lines[which === "first" ? 0 : 1];
}

Then(re(`the worker's count line for the (first|next) hour gives the route for reading check runs (\\d+) requests? used and (\\d+) free`), function (which: string, used: string, free: string) {
  const r = routeIn(hourLine(this, which), CHECK_RUNS);
  assert.deepEqual({ used: r.used, free: r.free }, { used: Number(used), free: Number(free) });
});

Then("the worker's count line names {int} routes", function (n: number) {
  const line = only(ctx(this).procs.worker, "hour");
  assert.equal(line.routes.length, n, line.text);
});

Then(re(`the routes it names are the ones that used (.+) requests, in that order`), function (list: string) {
  const line = only(ctx(this).procs.worker, "hour");
  const used = numbers(list);
  assert.deepEqual(line.routes.map((r) => r.route), used.map((_, i) => ROUTES[i].route), line.text);
  assert.deepEqual(line.routes.map((r) => r.used), used, line.text);
});

Then("the line gives the rest as {int} requests used", function (n: number) {
  const line = only(ctx(this).procs.worker, "hour");
  assert.equal(line.rest, n, line.text);
});

Then("the worker's count line names the other {int} routes, from the one that used the most to the one that used the least", function (n: number) {
  const c = ctx(this);
  const line = only(c.procs.worker, "hour");
  const expected = ROUTES.slice(1, n + 1).map((r) => ({ route: r.route, used: c.procs.worker.tally.get(r.route)!.used }));
  expected.sort((a, b) => b.used - a.used);
  assert.deepEqual(line.routes.map((r) => ({ route: r.route, used: r.used })), expected, line.text);
});

Then("the line doesn't name the route for reading check runs", function () {
  const line = only(ctx(this).procs.worker, "hour");
  assert.ok(line.routes.every((r) => r.route !== CHECK_RUNS), line.text);
});

Then("the worker's count line names all {int} routes, in that order", function (n: number) {
  const c = ctx(this);
  const line = only(c.procs.worker, "hour");
  assert.deepEqual(line.routes.map((r) => r.route), ROUTES.slice(0, n).map((r) => r.route), line.text);
  assert.deepEqual(line.routes.map((r) => r.used), ROUTES.slice(0, n).map((r) => c.procs.worker.tally.get(r.route)!.used), line.text);
});

Then("the line gives no requests as the rest", function () {
  const line = only(ctx(this).procs.worker, "hour");
  assert.equal(line.rest, 0, line.text);
});

Then("the worker's count line says {int} answers were dropped", function (n: number) {
  const line = only(ctx(this).procs.worker, "hour");
  assert.equal(line.dropped, n, line.text);
});

Then(re(`the worker's count line for the (first|next) hour says (\\d+) answers were dropped`), function (which: string, n: string) {
  const line = hourLine(this, which);
  assert.equal(line.dropped, Number(n), line.text);
});

// ---- the lines at the stop and the limit (@ac-4, @ac-5) ----

Then(re(`the ${PROC} logs its count line for the hour so far exactly once`), function (name: CountingProcess) {
  only(ctx(this).procs[name], "stop");
});

Then("each count line gives the requests that process used and got free up to the stop", function () {
  for (const p of Object.values(ctx(this).procs)) {
    const line = only(p, "stop");
    const used = [...p.tally.values()].reduce((n, t) => n + t.used, 0);
    const free = [...p.tally.values()].reduce((n, t) => n + t.free, 0);
    assert.deepEqual({ used: totalUsed(line), free: totalFree(line) }, { used, free }, line.text);
    for (const r of line.routes) assert.deepEqual({ used: r.used, free: r.free }, p.tally.get(r.route), line.text);
  }
});

Then("the worker logs a count line giving the route for reading check runs {int} requests used", function (n: number) {
  const r = routeIn(only(ctx(this).procs.worker, "stop"), CHECK_RUNS);
  assert.equal(r.used, n);
});

Then("the hour has not ended", function () {
  const c = ctx(this);
  assert.ok(c.now < at("15:00"), `the time is ${c.now.toISOString()}, still in the hour to 15:00`);
  for (const p of Object.values(c.procs)) assert.equal(countLines(p, "hour").length, 0, show(p));
});

Then("the worker, the API and the cell API have each logged exactly one count line", function () {
  for (const p of Object.values(ctx(this).procs)) assert.equal(countLines(p).length, 1, show(p));
});

Then("each process's count line is its line for the whole hour", function () {
  for (const p of Object.values(ctx(this).procs)) only(p, "hour");
});

Then("the background reads didn't stop in the hour", function () {
  const c = ctx(this);
  assert.equal(c.holds, 0, "the board poll found no low-budget hold");
  for (const p of Object.values(c.procs)) assert.equal(countLines(p, "stop").length, 0, show(p));
});

Then(re(`the ${PROC} logs its count line again exactly once, giving (\\d+) requests used`), function (name: CountingProcess, n: string) {
  const p = ctx(this).procs[name];
  only(p, "stop");
  const line = only(p, "limit");
  assert.equal(totalUsed(line), Number(n), line.text);
});

Then("the cell API's second count is {int} more than its first", function (n: number) {
  const p = ctx(this).procs["cell API"];
  assert.equal(totalUsed(only(p, "limit")) - totalUsed(only(p, "stop")), n, show(p));
});

Then("the cell API's second count line gives the route for creating a comment {int} requests used", function (n: number) {
  assert.equal(routeIn(only(ctx(this).procs["cell API"], "limit"), CREATE_COMMENT).used, n);
});

Then("its first count line gave that route {int} requests used", function (n: number) {
  assert.equal(routeIn(only(ctx(this).procs["cell API"], "stop"), CREATE_COMMENT).used, n);
});

Then("the worker, the API and the cell API have each logged exactly two count lines", function () {
  for (const p of Object.values(ctx(this).procs)) {
    assert.equal(countLines(p).length, 2, show(p));
    only(p, "stop");
    only(p, "limit");
  }
});

// ---- the reset line (@ac-6) ----

Then("the worker logs a line saying {int} requests were left before the reset", function (n: number) {
  const w = ctx(this).procs.worker;
  const lines = resetLines(w);
  assert.equal(lines.length, 1, show(w));
  assert.equal(Number(RESET_LINE.exec(lines[0])![2]), n, lines[0]);
});

Then(re(`the worker logs (?:exactly one|a) line saying how many requests were left before the reset`), function () {
  const w = ctx(this).procs.worker;
  assert.equal(resetLines(w).length, 1, show(w));
});

// ---- what a line holds (@ac-7) ----

Then("the worker and the cell API each log a count line for the hour", function () {
  const c = ctx(this);
  only(c.procs.worker, "hour");
  only(c.procs["cell API"], "hour");
});

Then("the worker has logged exactly two count lines, one at the stop and one at the limit", function () {
  const w = ctx(this).procs.worker;
  assert.equal(countLines(w).length, 2, show(w));
  only(w, "stop");
  only(w, "limit");
});

Then(re(`no count line holds (.+)`), function (list: string) {
  const lines = Object.values(ctx(this).procs).flatMap((p) => countLines(p));
  assert.ok(lines.length > 0, "some process logged a count line");
  for (const s of quoted(list)) for (const l of lines) assert.ok(!l.text.includes(s), `a count line holds "${s}": ${l.text}`);
});

Then(re(`that line holds none of (.+)`), function (list: string) {
  const lines = resetLines(ctx(this).procs.worker);
  assert.equal(lines.length, 1, show(ctx(this).procs.worker));
  for (const s of quoted(list)) assert.ok(!lines[0].includes(s), `the reset line holds "${s}": ${lines[0]}`);
});
