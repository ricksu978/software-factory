// Step definitions for features/pbi-1166-cells-pace-github-calls-through-one-tracker.feature.
//
// The contract these steps read:
// - Every scenario runs two processes' worth of the factory on PBI 4's shared test database, on one clock the test
//   moves, 2026-12-24 in UTC: "14:20" is that day's 14:20 UTC, and "14:20 the next day" 2026-12-25's.
//   - The worker: its own rate-limit tracker, src/adapters/github/rate-limit.ts's GitHubRateLimits, with the hold store
//     on the database (src/store/rate-holds.ts's pgHoldStore), as src/worker/main.ts makes it. "The worker polls the
//     board for installation acme" runs src/watcher's pollOnce for the board with `rateLimits: { limits, installation:
//     "acme" }`. "GitHub answered the worker's request ... with 403, x-ratelimit-remaining 0 and a reset at 14:30" is
//     that answer recorded on the worker's tracker, as its Octokit does for a refusal, and shared through its store.
//   - The cell API: the service from src/cell-api/main.ts, serveCellApi, with a tracker of its own on its own hold store
//     on the database, as its main makes it, for installation "acme". Item 482 of repo "acme/widgets" was claimed, so
//     its run is in progress at pr-review with open PR 57, and the run's token is the cell's.
//   - The cell: the real HTTP client of the cell API, httpCellApi, with the run's token, and the cell's repo host,
//     src/adapters/github/repo-host.ts's cellRepoHost, given the client as its pacing (CellPacing): the cell learns of a
//     hold only from the cell API's GET /rate-limit, and reports a refusal GitHub gave it only by POST /rate-limit. The
//     cell's GitHub token is the one it holds; these scenarios are about its requests, not the token's route. The cell
//     waits on the test's clock, and "the cell for item 482 starts at 14:22" builds the client and the repo host anew
//     then. Before that step, the cell has run since the scenario's first time.
// - The fake GitHub counts every request that reaches it, by who sent it: each call to the worker's board or repo host
//   is the worker's, and each request through the cell's repo host's fetch the cell's. The cell's fake GitHub answers
//   PR 57 as open, its reviews as none, and a review posted as review 1; "GitHub answers the cell's next request ... with
//   429 and retry-after 300 seconds" answers the cell's next request so, and "with 403, its secondary rate limit message
//   and retry-after 300 seconds" with 403, budget left, a retry-after of 300 and GitHub's message for the secondary limit.
// - "The cell reads the state of PR 57" is the repo host's prState for acme/widgets#57; "goes to post its review" its
//   postReview of a review with no comments. A step that sets the cell going lets it run until it has finished or waits
//   on the clock; "the time reaches T" moves the clock on to each time the cell waits until, up to T, then awaits the
//   cell's review. "No request from the cell (or worker) reaches GitHub" means none since the scenario's last When
//   began; "before T" counts those sent before T. "The cell reads PR 57 as open" reads the last prState's answer.
// - "The cell reports through the cell API that GitHub refused its request ... with x-ratelimit-remaining 0 and a reset
//   at 14:20 the next day" is the client's reportRateLimit with that answer: 403, x-ratelimit-limit 5000,
//   x-ratelimit-remaining 0 and that reset, with GitHub's primary limit message.
//
// Given and When only set up and act. Every assertion is in a Then.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { fakeBacklog, fakeRepoHost } from "../../src/adapters/fake.ts";
import { GitHubRateLimits, type HoldStore } from "../../src/adapters/github/rate-limit.ts";
import { cellRepoHost } from "../../src/adapters/github/repo-host.ts";
import { httpCellApi, type HttpCellApi } from "../../src/cell/api-client.ts";
import { runToken } from "../../src/control/cell-api.ts";
import { serveCellApi } from "../../src/cell-api/main.ts";
import { withTx } from "../../src/store/db.ts";
import { claimNext } from "../../src/store/items.ts";
import { pgHoldStore } from "../../src/store/rate-holds.ts";
import { pollOnce } from "../../src/watcher/poller.ts";
import { timeOfDay } from "./pbi-826.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const DAY = "2026-12-24";
const NEXT_DAY = "2026-12-25";
const REPO = "acme/widgets";
const INST = "acme";
const SECRET = "pbi-1166-secret";
const PR_HEAD = "1166c0ffee1166c0ffee1166c0ffee1166c0ffee";
const PRIMARY = "API rate limit exceeded for installation ID 1166.";
const SECONDARY = "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.";
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;
const at = (t: string, day = DAY) => new Date(`${day}T${t.length === 5 ? `${t}:00` : t}Z`);
const epoch = (d: Date) => String(Math.floor(d.getTime() / 1000));
const times = (list: string) => [...list.matchAll(/\d\d:\d\d(?::\d\d)?/g)].map((m) => m[0]);
const TIME = "(\\d\\d:\\d\\d(?::\\d\\d)?)";
const TIMES = "(\\d\\d:\\d\\d(?::\\d\\d)?(?:, at \\d\\d:\\d\\d(?::\\d\\d)?)* and at \\d\\d:\\d\\d(?::\\d\\d)?)";

type By = "worker" | "cell";
type Request = { by: By; what: string; at: number; status?: number };
type Sleeper = { until: number; wake: () => void };
type Refusal = { status: number; headers: Record<string, string>; message: string };
type Cell = { api: HttpCellApi; host: ReturnType<typeof cellRepoHost> };
type Ctx = {
  now: Date;
  requests: Request[];
  /** Where the requests of the scenario's last When begin. */
  mark: number;
  worker: GitHubRateLimits;
  workerSaves: Promise<void>[];
  board: ReturnType<typeof fakeBacklog>;
  boardHost: ReturnType<typeof fakeRepoHost>;
  sourceId?: string;
  run?: { runId: string; generation: number; token: string };
  server?: { server: import("node:http").Server; stop(): Promise<void> };
  cell?: Cell;
  /** The cell's next GitHub request is answered so, once. */
  refuseNext?: Refusal;
  sleepers: Sleeper[];
  /** Requests the cell has under way, to the cell API or to GitHub. */
  inFlight: number;
  reads: { result?: { open: boolean }; error?: unknown; done: boolean }[];
  review?: { promise: Promise<unknown>; done: boolean; error?: unknown };
  errors: unknown[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi1166?: Ctx };
  assert.ok(w.pbi1166, "this isn't a #1166 scenario");
  return w.pbi1166;
}

/** A hold store on the database whose saves the steps can wait for, since the tracker saves without waiting. */
function trackedStore(saves: Promise<void>[]): HoldStore {
  const store = pgHoldStore(pool());
  return {
    save: (h) => {
      const p = store.save(h);
      saves.push(p.catch(() => {}));
      return p;
    },
    load: (now) => store.load(now),
  };
}

Before({ tags: "@pbi-1166", ...long }, async function () {
  const d = await testDb();
  assert.ok(d, "src/store/test-db.ts doesn't exist");
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override, github_rate_hold cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  const c: Ctx = {
    now: at("14:00"), requests: [], mark: 0, workerSaves: [], board: fakeBacklog(), boardHost: fakeRepoHost(),
    sleepers: [], inFlight: 0, reads: [], errors: [],
  } as unknown as Ctx;
  c.worker = new GitHubRateLimits({ now: () => c.now, log: () => {}, store: trackedStore(c.workerSaves) });
  // The worker's GitHub knows PR 57 too, so its poll reads it as the cell's does.
  c.boardHost.prs.push(pr57());
  (this as { pbi1166?: Ctx }).pbi1166 = c;
  await claim(this);
});

After({ tags: "@pbi-1166", ...long }, async function () {
  const c = (this as { pbi1166?: Ctx }).pbi1166;
  if (!c) return;
  // Wake whatever the cell still waits on, so nothing is left pending past the scenario.
  for (const s of c.sleepers.splice(0)) s.wake();
  await c.server?.stop();
});

BeforeStep({ tags: "@pbi-1166" }, function ({ pickleStep }) {
  if (pickleStep.type !== "Action") return;
  const c = ctx(this);
  c.mark = c.requests.length;
});

// ---- the factory: item 482's run, the cell API and the worker's board ----

/** PR 57, open, as a fake repo host holds it. */
const pr57 = () => ({
  number: 57, repo: REPO, branch: "factory/pbi-482-r1", base: "main", title: "Item 482", body: "", headSha: PR_HEAD, open: true,
  merged: false, mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
});

async function claim(world: object): Promise<void> {
  const c = ctx(world);
  c.sourceId = (await pool().query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'pbi-1166:acme') returning id")).rows[0].id;
  await c.board.seed({ externalId: "482", status: "In progress", repo: REPO });
  const repoId = (await pool().query<{ id: string }>(
    "insert into repo (host_adapter, url, trusted_bot) values ('github', $1, 'factory[bot]') returning id", [`https://github.com/${REPO}`])).rows[0].id;
  await pool().query("insert into item (source_id, external_id, title, state) values ($1, '482', 'Item 482', 'Queued')", [c.sourceId]);
  const claimed = await withTx(pool(), (client) => claimNext(client, "cell-482", at("14:00")));
  assert.ok(claimed, "item 482 couldn't be claimed");
  await pool().query(
    "update run set repo_id = $2, pr_number = 57, next_stage = 'pr-review', sop_version = 'default@1', config_sha = 'cfg1166' where id = $1",
    [claimed.runId, repoId],
  );
  c.run = { runId: claimed.runId, generation: claimed.generation, token: runToken(SECRET, claimed.runId, claimed.generation) };
}

/** The cell API service, started once, with a tracker of its own sharing holds through the database. */
async function cellApiBase(world: object): Promise<string> {
  const c = ctx(world);
  if (!c.server) {
    const limits = new GitHubRateLimits({ now: () => c.now, log: () => {}, store: pgHoldStore(pool()) });
    const repoHost = fakeRepoHost();
    repoHost.prs.push(pr57());
    c.server = await serveCellApi({
      pool: pool(), sources: [{ id: c.sourceId!, adapter: c.board.adapter }], repoHost, secret: SECRET, claudeToken: "unused",
      modelUpstream: "http://127.0.0.1:9/no-model-upstream", uploadUrl: async (path: string) => `http://blob.test/${path}`,
      rateLimits: { limits, installation: INST },
    }, 0);
  }
  return `http://127.0.0.1:${(c.server.server.address() as AddressInfo).port}`;
}

// ---- the clock ----

timeOfDay.push({
  owns: (world) => (world as { pbi1166?: Ctx }).pbi1166 !== undefined,
  // The cell has run since the scenario's first time.
  set: async (world, hhmm) => {
    ctx(world).now = at(hhmm);
    await startCell(world);
  },
});

const sleepOn = (c: Ctx) => (ms: number) => new Promise<void>((resolve) => {
  c.sleepers.push({ until: c.now.getTime() + Math.max(0, ms), wake: resolve });
});

const tickOver = () => new Promise((r) => setImmediate(r));

/** Waits until `done` is true, or the cell has nothing under way and waits on the clock, for at most 60 seconds, so a busy machine can't cut it short. */
async function settle(c: Ctx, done: () => boolean): Promise<void> {
  const end = Date.now() + 60_000;
  let quiet = 0;
  while (!done() && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 10));
    quiet = c.inFlight === 0 && c.sleepers.length > 0 ? quiet + 1 : 0;
    if (quiet >= 5) return;
  }
}

/** Moves the clock on to `to`, waking the cell at each time it waits until on the way. */
async function moveTo(c: Ctx, to: Date): Promise<void> {
  for (let i = 0; i < 10_000; i++) {
    c.sleepers.sort((a, b) => a.until - b.until);
    const next = c.sleepers[0];
    if (!next || next.until > to.getTime()) break;
    c.sleepers.shift();
    if (next.until > c.now.getTime()) c.now = new Date(next.until);
    next.wake();
    await tickOver();
    await settle(c, () => false);
  }
  if (to > c.now) c.now = to;
}

// ---- the cell ----

/** The cell's fetch of the cell API: the real service, with what is under way counted. */
function counted(c: Ctx): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    c.inFlight++;
    try {
      return await fetch(input, init);
    } finally {
      c.inFlight--;
    }
  }) as typeof fetch;
}

/** The fake GitHub the cell's requests reach, each recorded as the cell's. */
function cellGitHub(c: Ctx): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    c.inFlight++;
    try {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const request: Request = { by: "cell", what: `${method} ${url.pathname}`, at: c.now.getTime() };
      c.requests.push(request);
      const budget = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": epoch(new Date(c.now.getTime() + 3_600_000)), "x-ratelimit-resource": "core" };
      const answer = (status: number, body: unknown, headers: Record<string, string> = budget) => {
        request.status = status;
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
      };
      if (c.refuseNext) {
        const r = c.refuseNext;
        delete c.refuseNext;
        return answer(r.status, { message: r.message, documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api" }, r.headers);
      }
      const pr = `/repos/${REPO}/pulls/57`;
      if (method === "GET" && url.pathname === pr) {
        return answer(200, { number: 57, state: "open", merged: false, merge_commit_sha: null, mergeable: true, head: { sha: PR_HEAD, ref: "factory/pbi-482-r1" }, base: { ref: "main" } });
      }
      if (method === "GET" && url.pathname === `${pr}/reviews`) return answer(200, []);
      if (method === "POST" && url.pathname === `${pr}/reviews`) return answer(200, { id: 1, state: "COMMENTED" });
      return answer(404, { message: "Not Found" });
    } finally {
      c.inFlight--;
    }
  }) as typeof fetch;
}

async function startCell(world: object): Promise<void> {
  const c = ctx(world);
  const run = c.run;
  assert.ok(run, "item 482 wasn't claimed");
  const sleep = sleepOn(c);
  const api = httpCellApi({ controlUrl: await cellApiBase(world), runId: run.runId, runToken: run.token, generation: run.generation }, { fetch: counted(c), sleep, log: () => {} });
  const host = cellRepoHost(async () => "ghs_cell1166", { api, fetch: cellGitHub(c), now: () => c.now, sleep });
  c.cell = { api, host };
}

async function cellOf(world: object): Promise<Cell> {
  const c = ctx(world);
  if (!c.cell) await startCell(world);
  return c.cell!;
}

async function readPr(world: object, t: string): Promise<void> {
  const c = ctx(world);
  await moveTo(c, at(t));
  const { host } = await cellOf(world);
  const read: Ctx["reads"][number] = { done: false };
  c.reads.push(read);
  void host.prState(REPO, 57, []).then(
    (s) => Object.assign(read, { result: s, done: true }),
    (e: unknown) => Object.assign(read, { error: e, done: true }),
  );
  await settle(c, () => read.done);
}

Given(re(`the cell for item 482 starts at ${TIME}`), long, async function (t: string) {
  await moveTo(ctx(this), at(t));
  await startCell(this);
});

const READS = (who: string) => re(`${who} reads the state of PR 57 at ${TIMES}`);

// Given and When alike: Cucumber matches a step by its text, whatever its keyword.
for (const who of ["the cell for item 482", "the cell"]) {
  When(READS(who), long, async function (list: string) {
    for (const t of times(list)) await readPr(this, t);
  });
  When(re(`${who} reads the state of PR 57 at ${TIME}`), long, async function (t: string) {
    await readPr(this, t);
  });
}

When(re(`the cell for item 482 goes to post its review on PR 57 at ${TIME}`), long, async function (t: string) {
  const c = ctx(this);
  await moveTo(c, at(t));
  const { host } = await cellOf(this);
  const review: NonNullable<Ctx["review"]> = { promise: Promise.resolve(), done: false };
  review.promise = host.postReview({ repo: REPO, prNumber: 57, commitSha: PR_HEAD, body: "PR review: no findings.", comments: [] }).then(
    () => void (review.done = true),
    (e: unknown) => Object.assign(review, { error: e, done: true }),
  );
  c.review = review;
  await settle(c, () => review.done);
});

When(re(`the time reaches ${TIME}`), long, async function (t: string) {
  const c = ctx(this);
  await moveTo(c, at(t));
  if (c.review) await settle(c, () => c.review!.done);
});

Given(re(`GitHub answers the cell's next request for installation "acme" with 429 and retry-after (\\d+) seconds`), function (s: string) {
  ctx(this).refuseNext = { status: 429, headers: { "retry-after": s }, message: PRIMARY };
});

Given(re(`GitHub answers the cell's next request for installation "acme" with 403, its secondary rate limit message and retry-after (\\d+) seconds`), function (s: string) {
  const c = ctx(this);
  c.refuseNext = {
    status: 403,
    headers: { "retry-after": s, "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4200", "x-ratelimit-reset": epoch(new Date(c.now.getTime() + 40 * 60_000)), "x-ratelimit-resource": "core" },
    message: SECONDARY,
  };
});

Given(re(`the cell for item 482 reports through the cell API that GitHub refused its request for installation "acme" with x-ratelimit-remaining 0 and a reset at ${TIME} the next day`), long,
  async function (t: string) {
    const c = ctx(this);
    const { api } = await cellOf(this);
    const report = api.reportRateLimit({
      status: 403,
      headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(at(t, NEXT_DAY)), "x-ratelimit-resource": "core" },
      message: PRIMARY,
    }).catch((e: unknown) => void c.errors.push(e));
    let done = false;
    void report.then(() => (done = true));
    await settle(c, () => done);
  });

// ---- the worker ----

Given(re(`GitHub answered the worker's request for installation "acme" with 403, x-ratelimit-remaining 0 and a reset at ${TIME}`), long, async function (t: string) {
  const c = ctx(this);
  c.worker.record(INST, {
    status: 403,
    headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(at(t)), "x-ratelimit-resource": "core" },
    message: PRIMARY,
  });
  await Promise.all(c.workerSaves);
});

/** `target`, with every call to it recorded as a request of the worker's reaching GitHub. */
function workers<T extends object>(c: Ctx, target: T): T {
  return new Proxy(target, {
    get(t, k) {
      const v = Reflect.get(t, k);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        c.requests.push({ by: "worker", what: String(k), at: c.now.getTime() });
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
}

async function poll(world: object, t: string): Promise<void> {
  const c = ctx(world);
  await moveTo(c, at(t));
  try {
    await pollOnce({
      pool: pool(), adapter: workers(c, c.board.adapter), repoHost: workers(c, c.boardHost), sourceId: c.sourceId!,
      judge: async () => {
        throw new Error("the judge isn't asked in this feature");
      },
      clock: { now: () => c.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
      rateLimits: { limits: c.worker, installation: INST },
    });
  } catch (e) {
    c.errors.push(e);
  }
}

When(re(`the worker polls the board for installation "acme" at ${TIMES}`), long, async function (list: string) {
  for (const t of times(list)) await poll(this, t);
});

When(re(`the worker polls the board for installation "acme" at ${TIME}`), long, async function (t: string) {
  await poll(this, t);
});

// ---- Thens ----

const sinceMark = (c: Ctx, by: By) => c.requests.slice(c.mark).filter((r) => r.by === by);
const list = (rs: Request[]) => rs.map((r) => `${r.what} at ${new Date(r.at).toISOString()}${r.status ? ` (${r.status})` : ""}`).join("; ");
const errorsOf = (c: Ctx) => (c.errors.length ? ` The factory failed: ${c.errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}` : "");

for (const by of ["cell", "worker"] as const) {
  Then(re(`no request from the ${by} reaches GitHub`), function () {
    const c = ctx(this);
    const sent = sinceMark(c, by);
    assert.deepEqual(sent.map((r) => r.what), [], `requests from the ${by} reached GitHub: ${list(sent)}.${errorsOf(c)}`);
  });

  Then(re(`no request from the ${by} reaches GitHub before ${TIME}`), function (t: string) {
    const c = ctx(this);
    const sent = sinceMark(c, by).filter((r) => r.at < at(t).getTime());
    assert.deepEqual(sent.map((r) => r.what), [], `requests from the ${by} reached GitHub before ${t}: ${list(sent)}.${errorsOf(c)}`);
  });
}

Then(re(`the cell's request for the state of PR 57 reaches GitHub`), function () {
  const c = ctx(this);
  const sent = sinceMark(c, "cell").filter((r) => r.what === `GET /repos/${REPO}/pulls/57`);
  assert.ok(sent.length > 0, `no request from the cell for PR 57's state reached GitHub; it sent ${list(sinceMark(c, "cell")) || "nothing"}`);
});

Then(re(`the cell reads PR 57 as open`), function () {
  const read = ctx(this).reads.at(-1);
  assert.ok(read, "the cell read no PR");
  assert.ok(read.done, "the cell's read of PR 57 hasn't finished");
  assert.equal(read.error, undefined, `the cell's read of PR 57 failed: ${read.error instanceof Error ? read.error.message : String(read.error)}`);
  assert.equal(read.result?.open, true, `the cell read PR 57 as ${JSON.stringify(read.result)}`);
});

Then(re(`the cell's review is posted on PR 57 exactly once`), function () {
  const c = ctx(this);
  const review = c.review;
  assert.ok(review, "the cell didn't go to post a review");
  assert.ok(review.done, "the cell's review is still waiting to be posted");
  assert.equal(review.error, undefined, `the cell's review failed: ${review.error instanceof Error ? review.error.message : String(review.error)}`);
  const posted = c.requests.filter((r) => r.by === "cell" && r.what === `POST /repos/${REPO}/pulls/57/reviews` && r.status !== undefined && r.status < 300);
  assert.equal(posted.length, 1, `the cell's review was posted ${posted.length} times: ${list(posted)}`);
});

Then(re(`the worker's board poll request for installation "acme" reaches GitHub`), function () {
  const c = ctx(this);
  assert.ok(sinceMark(c, "worker").length > 0, `no request of the worker's board poll reached GitHub.${errorsOf(c)}`);
});
