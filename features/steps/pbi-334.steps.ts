// Step definitions for features/pbi-334-github-body-stall-is-github-failing.feature.
//
// Every scenario but @ac-4's runs the factory's own GitHub adapter, githubRepoHost on TimedOctokit with its real
// 30-second limit, against a stand-in for GitHub: an HTTP server on a free port that answers the REST and GraphQL
// routes the adapter asks, for one PR (57) and one commit. Each route answers whole, or as a scenario plans:
// - `stall`: the status and headers, with the whole body's Content-Length, then nothing more until the client goes.
// - `half`: the status, the headers and the first half of the body, then nothing more.
// - `cut`: the status, the headers and the first half of the body, then the connection closes.
// - `slow`: the headers after 1 second, then the body in pieces, the last 20 seconds after the headers.
// The App the adapter is built on hands out clients built as TimedOctokit is (timedOctokit), with the stand-in's URL as
// their base, as the real App would with GitHub's.
//
// #1210: the factory's 30-second limit runs on a fake clock each scenario keeps, not the real one, so how long the machine
// takes can't push a question past it. The clock stands still until the test moves it. The adapter's requests go through
// a fetch that records the fake time each answer's headers reached it, so a Then reads a failure's time from that clock,
// and the clock moves only once the factory holds the headers and reads the body:
// - "The factory asks GitHub about ..." waits for the stalled answer's headers, moves the clock to 1 ms short of the limit
//   and then to the limit, and once a limit falls due waits for the question to end. A question still waiting on a later
//   limit of the factory's own has the clock moved on to it, so a limit set late ends at once, at its own time.
// - Every other scenario's stalled or half-sent answer moves the clock on to the next limit due once its headers are out,
//   so the cell API, the cell's retry and the diff read go on as they would once 30 real seconds had passed.
//
// The @db scenarios run the cell API through PBI 222's, PBI 16's and PBI 259's steps, with PBI 222's fake repo host
// swapped for that adapter. PBI 259's "open PR 57" step names the commit and the run's branch the stand-in answers for.
//
// The PR review scenario runs the engine through PBI 18's harness and PBI 128's scripted reviewer and fake repo host,
// as PBI 212's "resumes at pr-review" does, with the host's diffLines the adapter's, against the stand-in.
//
// The answers that come slowly are real: a body that finishes 20 seconds after its headers takes 20 real seconds, so
// these steps have long timeouts.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { githubFailed } from "../../src/adapters/github/errors.ts";
import { githubRepoHost, type AppLike } from "../../src/adapters/github/repo-host.ts";
import { GITHUB_ETAG_CACHE, GITHUB_REQUEST_TIMEOUT_MS } from "../../src/adapters/github/timed.ts";
import { timedOctokit } from "../../src/adapters/github/rate-limit.ts";
import type { DiffRange } from "../../src/adapters/types.ts";
import { ctx as p16ctx } from "./pbi-16.steps.ts";
import { ctx as p222ctx } from "./pbi-222.steps.ts";
import { ctx as prReviewCtx, newPass, posted, raise } from "./pbi-128.steps.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { pbi827 } from "./pbi-827-pr-review.steps.ts";

const REPO = "acme/app";
const PR = 57;
/** The commit a scenario with no cell API asks about, and PR 57's reviewed head. */
const HEAD = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";
const LIMIT_MS = GITHUB_REQUEST_TIMEOUT_MS;
const CELL_WAIT_MS = 90_000;
const slowStep = { timeout: 180_000 };
const cellStep = { timeout: 900_000 };

type Mode = "whole" | "stall" | "half" | "cut" | "slow";
/** The stand-in's routes: compare for onBranch (`sha...branch`) and for diffLines (`base...sha`), and the rest. */
type Route = "compare-branch" | "compare-diff" | "check-runs" | "check-suites" | "status" | "pull" | "reviews" | "graphql" | "other";
type Plan = { status: number; mode: Mode; /** Plans for the first answers, then `then` for every later one. */ first?: number };
/** An answer the stand-in started, and the fake clock's time when its headers reached the factory, once they have. */
type Sent = { route: Route; status: number; mode: Mode; headersAt?: number };
type File = { filename: string; status: string; additions: number; deletions: number; changes: number; patch?: string };

/** The fake clock the factory's limits run on in a scenario: each limit a signal aborted once the clock reaches it. */
class FakeClock {
  now = 0;
  private due: { at: number; abort: AbortController }[] = [];
  /** The limit's signal timedFetch asks for, aborted as AbortSignal.timeout's is once the clock is `ms` on. */
  timeout = (ms: number): AbortSignal => {
    const abort = new AbortController();
    this.due.push({ at: this.now + ms, abort });
    return abort.signal;
  };
  /** When the next limit not yet fallen due falls due. */
  nextDue(): number | undefined {
    const left = this.due.map((d) => d.at);
    return left.length ? Math.min(...left) : undefined;
  }
  /** Moves the clock to `t`, aborting every limit due by then; how many fell due. */
  moveTo(t: number): number {
    this.now = Math.max(this.now, t);
    const fell = this.due.filter((d) => d.at <= this.now);
    this.due = this.due.filter((d) => d.at > this.now);
    for (const d of fell) d.abort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    return fell.length;
  }
}

type Ctx = {
  clock: FakeClock;
  /** Whether a step moves the clock itself, so a stalled answer's headers don't move it on. */
  manual: boolean;
  server?: Server;
  url?: string;
  sockets: Set<Socket>;
  plans: Map<Route, Plan>;
  /** Every route not planned: 200 whole, or `all` for every one. */
  all?: Plan;
  /** How many answers each route has given. */
  asked: Map<Route, number>;
  sent: Sent[];
  files: File[];
  /** The route the last "starts with status 200 and its headers" Given planned, which "then its body ..." finishes. */
  pending?: Route;
  question?: () => Promise<unknown>;
  /** The route the question's failure is timed from. */
  timedFrom?: Route;
  result?: unknown;
  error?: unknown;
  answered: boolean;
  /** Whether the question has ended, and the fake clock's time when it did. */
  settled: boolean;
  endedAt?: number;
};

function ctx(world: object): Ctx {
  const w = world as { pbi334?: Ctx };
  w.pbi334 ??= { clock: new FakeClock(), manual: false, sockets: new Set(), plans: new Map(), asked: new Map(), sent: [], files: [], answered: false, settled: false };
  return w.pbi334;
}

After(async function () {
  const c = (this as { pbi334?: Ctx }).pbi334;
  if (!c?.server) return;
  for (const s of c.sockets) s.destroy();
  await new Promise<void>((r) => c.server!.close(() => r()));
});

// ---- the stand-in for GitHub ----

function routeOf(method: string, path: string): Route {
  if (method === "POST" && path === "/graphql") return "graphql";
  const compare = /^\/repos\/[^/]+\/[^/]+\/compare\/(.+)$/.exec(path);
  if (compare) {
    const [base] = decodeURIComponent(compare[1]).split("...");
    return /^[0-9a-f]{40}$/.test(base) ? "compare-branch" : "compare-diff";
  }
  if (/\/commits\/[^/]+\/check-runs$/.test(path)) return "check-runs";
  if (/\/commits\/[^/]+\/check-suites$/.test(path)) return "check-suites";
  if (/\/commits\/[^/]+\/status$/.test(path)) return "status";
  if (/\/pulls\/\d+$/.test(path)) return "pull";
  if (/\/pulls\/\d+\/reviews$/.test(path)) return "reviews";
  return "other";
}

/** What GitHub answers on each route, whole, for PR 57 and its commit. */
function bodyOf(c: Ctx, route: Route, path: string, status: number): unknown {
  if (status >= 400) return { message: "Not Found", documentation_url: "https://docs.github.com/rest", status: String(status) };
  switch (route) {
    case "compare-branch": {
      // `sha...branch`: identical for the run's branch, and diverged for main, so the sha is one of the run's own.
      const head = decodeURIComponent(path.split("/compare/")[1]).split("...")[1];
      return { status: head === "main" ? "diverged" : "identical", ahead_by: 0, behind_by: 0, total_commits: 0, commits: [], files: [] };
    }
    case "compare-diff":
      return { status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: HEAD, parents: [{ sha: "0".repeat(40) }] }], files: c.files };
    case "check-runs":
      return { total_count: 1, check_runs: [{ id: 4711, name: "ci", status: "completed", conclusion: "success", html_url: "https://github.com/acme/app/runs/4711", details_url: null, completed_at: "2026-11-29T10:00:00Z", app: { slug: "github-actions" } }] };
    case "check-suites":
      // #1175: every suite has completed, so the check runs alone decide.
      return { total_count: 0, check_suites: [] };
    case "status":
      return { state: "success", total_count: 0, statuses: [] };
    case "pull":
      return { number: PR, state: "open", merged: false, merge_commit_sha: null, mergeable: true, mergeable_state: "clean", body: "", head: { sha: HEAD, ref: "factory/pbi-482-r1" }, base: { ref: "main" }, user: { login: "factory-app[bot]" } };
    case "reviews":
      return [];
    case "graphql":
      return { data: { repository: { pullRequest: { reviewThreads: { nodes: [] }, reviews: { nodes: [] } } } } };
    default:
      return { message: "Not Found", documentation_url: "https://docs.github.com/rest" };
  }
}

function planFor(c: Ctx, route: Route, n: number): Plan {
  const p = c.plans.get(route);
  if (p && (p.first === undefined || n < p.first)) return p;
  if (p?.first !== undefined) return { status: 200, mode: "whole" };
  return c.all ?? { status: 200, mode: "whole" };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function answer(c: Ctx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  for await (const _ of req) { /* drain */ }
  const url = new URL(req.url ?? "/", "http://stand-in");
  const route = routeOf(req.method ?? "GET", url.pathname);
  const n = c.asked.get(route) ?? 0;
  c.asked.set(route, n + 1);
  const { status, mode } = planFor(c, route, n);
  const raw = route === "other" && status < 400 ? JSON.stringify(bodyOf(c, "other", url.pathname, 404)) : JSON.stringify(bodyOf(c, route, url.pathname, status));
  const code = route === "other" && status < 400 ? 404 : status;
  const body = Buffer.from(raw);
  if (mode === "slow") await wait(1_000);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": String(body.length), "x-github-request-id": `STAND-IN:${n}` });
  res.flushHeaders();
  c.sent.push({ route, status: code, mode });
  const half = body.subarray(0, Math.floor(body.length / 2));
  switch (mode) {
    case "whole": res.end(body); return;
    case "stall": return; // the body never comes; the socket stays open until the client gives up or the scenario ends
    case "half": res.write(half); return;
    case "cut": res.write(half, () => setTimeout(() => res.socket?.destroy(), 50)); return;
    case "slow": {
      const pieces = 10;
      const size = Math.ceil(body.length / pieces);
      for (let i = 0; i < pieces; i++) {
        await wait(2_000);
        if (res.destroyed) return;
        const piece = body.subarray(i * size, (i + 1) * size);
        if (i === pieces - 1) res.end(piece);
        else res.write(piece);
      }
    }
  }
}

/** Moves the clock on to the next limit due, as 30 real seconds would bring it to a stalled answer. */
function moveToNextLimit(c: Ctx): void {
  const next = c.clock.nextDue();
  if (next !== undefined) c.clock.moveTo(next);
}

/** Lets every callback and promise already queued run, so the factory has begun reading a body it holds the headers of. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

/**
 * The fetch under the adapter's limit: `fetch`, noting the fake time each answer's headers reached the factory on the
 * stand-in's record of it. Outside a step that moves the clock itself, a stalled or half-sent answer moves it on to the
 * next limit once the factory reads its body.
 */
function noteHeaders(c: Ctx): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await fetch(input, init);
    const n = /^STAND-IN:(\d+)$/.exec(res.headers.get("x-github-request-id") ?? "")?.[1];
    const route = routeOf(init?.method ?? "GET", new URL(res.url).pathname);
    const sent = n === undefined ? undefined : c.sent.filter((s) => s.route === route)[Number(n)];
    if (sent) {
      sent.headersAt = c.clock.now;
      if ((sent.mode === "stall" || sent.mode === "half") && !c.manual) void settle().then(() => moveToNextLimit(c));
    }
    return res;
  }) as typeof fetch;
}

async function standIn(world: object): Promise<Ctx> {
  const c = ctx(world);
  if (c.server) return c;
  c.server = createServer((req, res) => {
    answer(c, req, res).catch(() => res.destroy());
  });
  c.server.on("connection", (s) => {
    c.sockets.add(s);
    s.on("close", () => c.sockets.delete(s));
  });
  await new Promise<void>((r) => c.server!.listen(0, "127.0.0.1", () => r()));
  c.url = `http://127.0.0.1:${(c.server.address() as AddressInfo).port}`;
  return c;
}

/** The factory's own GitHub adapter, on an App whose clients are built as TimedOctokit is, on the scenario's clock. */
function adapter(c: Ctx) {
  const Kit = timedOctokit({ cache: GITHUB_ETAG_CACHE, timeout: c.clock.timeout, fetch: noteHeaders(c) });
  const app: AppLike = {
    octokit: new Kit({ baseUrl: c.url }),
    getInstallationOctokit: async () => new Kit({ baseUrl: c.url, auth: "ghs_standin" }),
  };
  return githubRepoHost(app, 4242);
}

/** In a @db scenario, the cell API asks GitHub through the adapter instead of PBI 222's fake repo host. */
async function behindCellApi(world: object): Promise<Ctx> {
  const c = await standIn(world);
  assert.ok(p16ctx(world).first, "no run was claimed");
  (p222ctx(world) as { repoHost?: unknown }).repoHost = adapter(c);
  return c;
}

const routeOfQuestion = (q: string): Route => {
  if (/checks on (a|that) commit/.test(q)) return "check-runs";
  if (q === "the state of PR 57") return "pull";
  if (q === "the files PR 57 changes") return "compare-diff";
  throw new Error(`unknown question: ${q}`);
};

function ask(c: Ctx, q: string): () => Promise<unknown> {
  const host = adapter(c);
  if (/checks on (a|that) commit/.test(q)) return () => host.checksOnSha(REPO, HEAD);
  if (q === "the state of PR 57") return () => host.prState(REPO, PR, [], null);
  if (q === "the files PR 57 changes") return () => host.diffLines(REPO, PR, HEAD);
  throw new Error(`unknown question: ${q}`);
}

async function put(c: Ctx, q: () => Promise<unknown>): Promise<void> {
  c.result = undefined;
  c.error = undefined;
  c.answered = false;
  c.settled = false;
  try {
    c.result = await q();
    c.answered = true;
  } catch (e) {
    c.error = e;
  }
  c.endedAt = c.clock.now;
  c.settled = true;
}

/**
 * Asks the question with the clock in the step's hands: once the stalled answer's headers are out, the clock moves to
 * 1 ms short of the limit, then to it, and on to any later limit while the question still waits, and the question is
 * waited for as soon as a limit falls due. The waits for the headers and for the question's end are for outcomes, so
 * they end when the outcome comes and give up only at the step's timeout.
 */
async function askOnTheClock(c: Ctx, q: () => Promise<unknown>): Promise<void> {
  c.manual = true;
  const asked = put(c, q);
  const headers = () => c.sent.find((s) => s.route === c.timedFrom && s.headersAt !== undefined);
  while (!headers() && !c.settled) await wait(10);
  const h = headers()?.headersAt;
  if (c.settled || h === undefined) return asked;
  await settle();
  for (const t of [h + LIMIT_MS - 1, h + LIMIT_MS]) if (c.clock.moveTo(t) > 0) return asked;
  for (let next = c.clock.nextDue(); next !== undefined && !c.settled; next = c.clock.nextDue()) if (c.clock.moveTo(next) > 0) return asked;
  return asked;
}

const describe = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message} (status ${String((e as { status?: unknown }).status)})` : String(e));
const shown = (c: Ctx) => c.answered ? `it answered ${JSON.stringify(c.result)}` : `it failed with ${describe(c.error)}`;

// ---- @ac-1, @ac-3: behind the cell API ----

Given("GitHub sends the status 200 and headers of every answer to the cell API, then holds back the body", async function () {
  const c = await behindCellApi(this);
  c.all = { status: 200, mode: "stall" };
});

Given("GitHub sends the status {int} and headers of its answer about checks on that commit, then holds back the body", async function (status: number) {
  const c = await behindCellApi(this);
  c.plans.set("check-runs", { status, mode: "stall" });
});

Given("GitHub stalls the body of its first answer about checks on that commit, after sending the headers", async function () {
  const c = await behindCellApi(this);
  c.plans.set("check-runs", { status: 200, mode: "stall", first: 1 });
});

Given("answers whole after that", function () {
  const p = ctx(this).plans.get("check-runs");
  assert.equal(p?.first, 1, "no first answer was planned to stall");
});

Given("GitHub sends the headers of its answer about checks on that commit after 1 second", async function () {
  const c = await behindCellApi(this);
  c.plans.set("check-runs", { status: 200, mode: "slow" });
});

Given("GitHub sends the headers of its compare answer after 1 second", async function () {
  const c = await standIn(this);
  c.plans.set("compare-diff", { status: 200, mode: "slow" });
});

Given("sends the body in pieces, finishing 20 seconds after the headers", function () {
  const c = ctx(this);
  assert.ok([...c.plans.values()].some((p) => p.mode === "slow"), "no slow answer was planned");
});

// Every question the cell API asks about the commit's checks. The branch questions (compare) before them answer as
// GitHub does, or the cell API refuses the commit with a 400 as not the run's own before it asks about checks at all.
Given("GitHub answers 404 to every question the cell API asks it, whole and at once", async function () {
  const c = await behindCellApi(this);
  c.plans.set("check-runs", { status: 404, mode: "whole" });
  c.plans.set("status", { status: 404, mode: "whole" });
});

Then("the cell API answered before the fake clock reached the end of the cell's 90-second wait on the call", function () {
  const c = ctx(this);
  const first = c.sent[0];
  assert.ok(first, "the cell API asked GitHub nothing");
  cellApiAnswer(this);
  // The clock moves only to a limit of the factory's own, and stood still from the answer to this step.
  assert.ok(first.headersAt !== undefined, "GitHub's first headers never reached the cell API");
  const at = c.clock.now - first.headersAt;
  assert.ok(at < CELL_WAIT_MS, `the cell API answered once the fake clock stood ${at} ms after GitHub's first headers`);
});

function cellApiAnswer(world: object): { status: number; body: string } {
  const d = (world as { pbi259?: { db?: { statuses: number[]; bodies: string[] } } }).pbi259?.db;
  assert.ok(d && d.statuses.length, "the cell made no call");
  return { status: d.statuses.at(-1)!, body: d.bodies.at(-1) ?? "" };
}

Then("the cell gets the commit's checks, as GitHub gave them", function () {
  const a = cellApiAnswer(this);
  assert.equal(a.status, 200, `the cell API answered ${a.status}: ${a.body}`);
  assert.equal((JSON.parse(a.body) as { status?: unknown }).status, "success", `the answer was: ${a.body}`);
});

Then("the cell got the commit's checks, as GitHub gave them", function () {
  const d = (this as { pbi259?: { db?: { result?: unknown; error?: unknown } } }).pbi259?.db;
  assert.ok(d, "the cell asked nothing");
  assert.equal(d.error, undefined, `the cell's ask failed: ${String(d.error)}`);
  assert.equal((d.result as { status?: unknown } | undefined)?.status, "success", `the cell got ${JSON.stringify(d.result)}`);
});

Then("the answer doesn't say GitHub failed", function () {
  const a = cellApiAnswer(this);
  assert.doesNotMatch(a.body, /GitHub failed/i, `the answer was: ${a.body}`);
});

// ---- @ac-1: the repo host on its own ----

Given(/^GitHub sends the status 200 and headers of its answer about (the checks on a commit|the state of PR 57|the files PR 57 changes), then holds back the body$/,
  async function (q: string) {
    const c = await standIn(this);
    if (q === "the files PR 57 changes") c.files = [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1,3 +1,3 @@\n a\n-b\n+c\n d" }];
    c.plans.set(routeOfQuestion(q), { status: 200, mode: "stall" });
  });

Given("GitHub sends the status 200, the headers and the first half of its answer about the checks on a commit", async function () {
  const c = await standIn(this);
  c.plans.set("check-runs", { status: 200, mode: "half" });
});

Given("then holds back the rest of the body", function () {
  assert.equal(ctx(this).plans.get("check-runs")?.mode, "half", "no half answer was planned");
});

When(/^the factory asks GitHub about (the checks on a commit|the checks on that commit|the state of PR 57|the files PR 57 changes)$/, slowStep,
  async function (q: string) {
    const c = await standIn(this);
    c.timedFrom = routeOfQuestion(q);
    await askOnTheClock(c, ask(c, q));
  });

Then("the question fails when the fake clock reaches 30 seconds after GitHub's headers arrived, and not before", function () {
  const c = ctx(this);
  assert.ok(!c.answered, `the question didn't fail: ${shown(c)}`);
  const headers = c.sent.find((s) => s.route === c.timedFrom && s.headersAt !== undefined);
  assert.ok(headers?.headersAt !== undefined, `GitHub's headers on ${c.timedFrom} never reached the factory`);
  const at = c.endedAt! - headers.headersAt;
  assert.equal(at, LIMIT_MS, `the question failed when the fake clock stood ${at} ms after GitHub's headers, not ${LIMIT_MS} ms`);
  // What failed it was the limit: the TimeoutError the clock aborts the limit's signal with, which Octokit keeps as the
  // cause. A failure of something else at that time, such as an empty answer the adapter couldn't read, isn't the limit.
  assert.ok(causedByTheLimit(c.error), `the question failed when the clock reached the limit, but not on the limit: ${describe(c.error)}`);
});

/** Whether `e`, or an error it names as its cause, is the TimeoutError a limit's signal aborts with. */
function causedByTheLimit(e: unknown): boolean {
  for (let x = e, i = 0; x && i < 5; x = (x as { cause?: unknown }).cause, i++) if ((x as { name?: unknown }).name === "TimeoutError") return true;
  return false;
}

Then("the factory reads the failure as GitHub failing, not as a fault of its own", function () {
  const c = ctx(this);
  assert.ok(!c.answered, `the question didn't fail: ${shown(c)}`);
  assert.ok(githubFailed(c.error), `the failure doesn't read as GitHub failing: ${describe(c.error)}`);
});

Then(/^the question gives no answer(?:, not even the half that arrived)?$/, function () {
  const c = ctx(this);
  assert.ok(!c.answered, `the question answered ${JSON.stringify(c.result)}`);
  assert.equal(c.result, undefined);
});

// ---- @ac-2, @ac-3: reading PR 57's diff ----

const patchOf = (from: number, to: number) => {
  const n = to - from + 1;
  return `@@ -${from},${n} +${from},${n} @@\n` + Array.from({ length: n }, (_, i) => `-old ${i}\n+new ${i}`).join("\n");
};

Given("PR {int} changes the file {string} at the reviewed head", async function (_pr: number, path: string) {
  const c = await standIn(this);
  c.files = [{ filename: path, status: "modified", additions: 3, deletions: 1, changes: 4, patch: "@@ -10,4 +10,6 @@\n a\n-b\n+c\n+d\n+e\n f\n g" }];
});

Given("PR {int} changes lines {int} to {int} of {string} at the reviewed head", async function (_pr: number, from: number, to: number, path: string) {
  const c = await standIn(this);
  const n = to - from + 1;
  c.files = [{ filename: path, status: "modified", additions: n, deletions: n, changes: 2 * n, patch: patchOf(from, to) }];
});

Given("PR {int}'s reviewed head changes no files against its base", async function (_pr: number) {
  (await standIn(this)).files = [];
});

Given("PR {int} changes {int} files at the reviewed head", async function (_pr: number, n: number) {
  (await standIn(this)).files = Array.from({ length: n }, (_, i) => ({
    filename: `src/f${i}.ts`, status: "modified", additions: 1, deletions: 1, changes: 2, patch: patchOf(1, 1),
  }));
});

Given("GitHub's answer comparing PR {int}'s base with that head starts with status 200 and its headers", async function (_pr: number) {
  const c = await standIn(this);
  c.pending = "compare-diff";
});

Given(/^then its body (stalls past 30 seconds|is cut off partway through)$/, function (fault: string) {
  const c = ctx(this);
  assert.ok(c.pending, "no answer was planned to start");
  c.plans.set(c.pending, { status: 200, mode: fault === "is cut off partway through" ? "cut" : "stall" });
});

Given("GitHub's answer about PR {int} itself starts with status 200 and its headers, then stalls past 30 seconds", async function (_pr: number) {
  const c = await standIn(this);
  c.plans.set("pull", { status: 200, mode: "stall" });
});

Given("GitHub answers the compare whole and at once", async function () {
  (await standIn(this)).plans.set("compare-diff", { status: 200, mode: "whole" });
});

When("the factory reads PR {int}'s diff at that head", slowStep, async function (pr: number) {
  const c = await standIn(this);
  c.timedFrom = "compare-diff";
  const host = adapter(c);
  await put(c, () => host.diffLines(REPO, pr, HEAD));
});

Then("the factory does not answer that PR {int} changes no lines", function (_pr: number) {
  const c = ctx(this);
  assert.ok(!(c.answered && Array.isArray(c.result) && c.result.length === 0), "the factory answered that the PR changes no lines");
});

Then("it does not answer with any lines in the diff", function () {
  const c = ctx(this);
  assert.ok(!(c.answered && Array.isArray(c.result) && c.result.length > 0), `the factory answered with lines: ${JSON.stringify(c.result)}`);
});

Then("reading the diff fails as GitHub failing", function () {
  const c = ctx(this);
  assert.ok(!c.answered, `reading the diff didn't fail: ${shown(c)}`);
  assert.ok(githubFailed(c.error), `the failure doesn't read as GitHub failing: ${describe(c.error)}`);
});

function diff(world: object): DiffRange[] | null {
  const c = ctx(world);
  assert.ok(c.answered, `reading the diff failed: ${describe(c.error)}`);
  return c.result as DiffRange[] | null;
}

Then("the diff covers lines {int} to {int} of {string}", function (from: number, to: number, path: string) {
  const d = diff(this);
  assert.ok(Array.isArray(d), `the diff was ${JSON.stringify(d)}`);
  assert.ok(d.some((r) => r.path === path && r.from === from && r.to === to), `the diff was ${JSON.stringify(d)}`);
});

Then("nothing else", function () {
  const d = diff(this);
  assert.equal(d?.length, 1, `the diff was ${JSON.stringify(d)}`);
});

Then("the diff covers no lines", function () {
  assert.deepEqual(diff(this), []);
});

Then("the factory answers that it can't tell which lines the diff covers", function () {
  assert.equal(diff(this), null);
});

// ---- @ac-2: the PR review ----

const FINDING = "This drops the rounding step.";

function cell(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

Given("a run for item {int} at pr-review, with open PR {int}", function (_item: number, pr: number) {
  // As PBI 212's "resumes at pr-review": open-pr updates the run's open PR, and the PR review follows once CI passes.
  const run = setUp(this, "open-pr", true);
  run.prNumber = pr;
  prReviewCtx(this);
});

Given("the reviewer finds a problem on line {int} of {string}, a line PR {int} changes", async function (line: number, path: string, _pr: number) {
  const c = prReviewCtx(this);
  raise(c, 1, { path, line, body: FINDING });
  newPass(c);
  (await standIn(this)).files = [{ filename: path, status: "modified", additions: 5, deletions: 5, changes: 10, patch: patchOf(line - 2, line + 2) }];
});

Given("GitHub's answer comparing PR {int}'s base with the reviewed head stalls its body past 30 seconds on every try", async function (_pr: number) {
  const c = await standIn(this);
  c.plans.set("compare-diff", { status: 200, mode: "stall" });
  const run = cell(this);
  const real = adapter(c);
  const inner = run.repoHost as Record<string, unknown>;
  run.repoHost = new Proxy(inner, {
    get(target, key, receiver) {
      if (key === "diffLines") return (repo: string, pr: number, sha: string) => real.diffLines(repo, pr, sha);
      return Reflect.get(target, key, receiver);
    },
  });
});

When("the cell runs the PR review", cellStep, async function () {
  // PBI 827's PR review scenarios share the words, and run the cell from Green on PBI 389's harness.
  if (pbi827.active(this)) return pbi827.run(this);
  await runTheCell(this);
});

function reviewsRead(world: object) {
  const c = ctx(world);
  assert.ok((c.asked.get("compare-diff") ?? 0) > 0, `the PR review never asked GitHub for the PR's diff: ${String(cell(world).error ?? "")}`);
  return posted(prReviewCtx(world));
}

Then("no review is posted on PR {int} that puts the finding on {string} line {int} in its summary", function (_pr: number, path: string, line: number) {
  const bad = reviewsRead(this).filter((r) => r.body.includes(`\`${path}:${line}\``));
  assert.equal(bad.length, 0, `reviews put the finding in their summary:\n${bad.map((r) => r.body).join("\n---\n")}`);
});

Then("no review is posted on PR {int} that says the finding's line isn't in the diff", function (_pr: number) {
  const bad = reviewsRead(this).filter((r) => /outside the PR's diff|isn't in the PR's diff|not in the diff/i.test(r.body));
  assert.equal(bad.length, 0, `reviews say the line isn't in the diff:\n${bad.map((r) => r.body).join("\n---\n")}`);
});

// ---- @ac-4: the plan ----

const PLAN = "docs/superpowers/plans/2026-11-05-phase-0-walking-skeleton.md";

type PlanCtx = { text?: string; task7?: string; read?: string };
const plan = (world: object): PlanCtx => ((world as { pbi334Plan?: PlanCtx }).pbi334Plan ??= {});

function task7(text: string): string {
  const start = text.indexOf("### Task 7:");
  assert.ok(start >= 0, "the plan has no Task 7");
  const next = text.indexOf("\n### Task ", start + 1);
  return text.slice(start, next < 0 ? undefined : next);
}

Given("the Phase 0 plan", function () {
  const p = plan(this);
  p.text = readFileSync(join(process.cwd(), PLAN), "utf8");
  p.task7 = task7(p.text);
});

When("the owner reads Task 7's list of files", function () {
  const p = plan(this);
  const files = /\*\*Files:\*\*([\s\S]*?)\n\*\*/.exec(p.task7 ?? "");
  assert.ok(files, "Task 7 has no list of files");
  p.read = files[1];
});

When("the owner reads how Task 7 says callers build the GitHub App", function () {
  const p = plan(this);
  // The files block is where Task 7 says it today; anywhere in the task counts.
  p.read = p.task7 ?? "";
});

Then("the list names {string}", function (path: string) {
  const p = plan(this);
  assert.ok(p.read?.includes(`\`${path}\``), `Task 7's list of files doesn't name ${path}`);
});

Then("Task 7 says callers pass the App {string}", function (name: string) {
  const p = plan(this);
  const said = /callers?[^.]*\bApp\b[^.]*`?TimedOctokit`?|Octokit:\s*TimedOctokit/i.test(p.read ?? "") && p.read!.includes(name);
  assert.ok(said, `Task 7 doesn't say callers pass the App ${name}`);
});

Then("Task 7 doesn't say there's no wrapper module", function () {
  const p = plan(this);
  assert.doesNotMatch(p.read ?? "", /no wrapper module/i, "Task 7 still says there's no wrapper module");
});
