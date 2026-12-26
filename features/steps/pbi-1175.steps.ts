// Step definitions for features/pbi-1175-ci-pending-while-check-suite-unfinished.feature.
//
// Every scenario reads CI through the factory's own GitHub adapter, githubRepoHost (src/adapters/github/repo-host.ts),
// against a stand-in for GitHub: an HTTP server on a free port on 127.0.0.1 that the scenario controls. An
// `@octokit/app` App, on a key made for the scenario, builds the installation's client from #1106's timedOctokit,
// pointed at the stand-in. "acme-install" is installation 1175.
//
// The stand-in:
// - answers `POST /app/installations/{id}/access_tokens` with a token for the installation.
// - answers `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` with the check runs the scenario lists on the commit,
//   each with its `check_suite: { id }`, the suite the table names, as GitHub gives it. A result maps to GitHub's
//   status and conclusion: passed is completed/success, failed completed/failure, skipped completed/skipped, neutral
//   completed/neutral and running in_progress with no conclusion. Every run is from the app "acme-ci", whose logs
//   the factory doesn't read.
// - answers `GET /repos/{owner}/{repo}/commits/{ref}/check-suites` with the check suites the scenario lists on the
//   commit, each with its id, its status (queued, in_progress or completed), a conclusion once completed (failure
//   when a run in it failed, else success), and `latest_check_runs_count`, the number of listed runs in it, as
//   GitHub gives it. A suite a run names but no step lists is listed as completed.
// - answers `GET /repos/{owner}/{repo}/commits/{ref}/status` with no commit status, `GET /repos/{owner}/{repo}/pulls/{n}`
//   with the PR's head as a step gives it, and anything else 404. The owner and repo in a path aren't checked, so a
//   harness whose items are in another repo reads the same commits.
//
// "The factory reads CI on <commit>" reads CI through the adapter's checksOnSha, and "on the head of PR <n>" through
// its checksOnHead. CI "reads as" pending, passed or failed when that read answered "pending", "success" or "failure".
// "When the factory reads CI on <commit>" is #1058's step text too; that step hands over here in a #1175 scenario.
//
// The @db scenarios run PBI 515's scheduler harness (pbi-515-db.steps.ts), whose hooks run for @pbi-1175 @db too: PBI
// 89's control plane on PBI 4's test database with a fake board and a fake repo host, the real scheduler on the
// scenario's clock, PBI 550's item at Green waiting on CI for its pushed commit, and PBI 515's Thens. Here the fake
// repo host's CI reads (checksOnSha, ciChecksOnSha, pendingChecksOnSha, failedChecksOnSha, checksOnHead) of a commit
// the stand-in lists anything on go to the GitHub adapter on the stand-in; any other commit's stay the fake's. "Item X
// has an open factory PR whose head is H, and is Queued at address, waiting on CI on its head" is PBI 515's item of
// that kind: its PR open on the fake repo host with H as its head and its last transition the `ci_pending` one for H.
//
// Green's scenarios run PBI 550's cell harness (pbi-550.steps.ts), whose hooks run for @pbi-1175 too, as #1053's do:
// PBI 18's engine, PBI 389's gate commands, labels and Definition of Done lines, the fake npm whose log tells which
// commands the cell ran, the fake clock, the scripted Green agent, PBI 128's fake repo host for CI on any other commit,
// "Green pushed <c> and ended its claim while CI on it was still running" and the next claim. On top of them:
// - "When Green's gate reads CI on <commit>, GitHub lists these check runs (check suites) on it": while Green runs, the
//   cell API's `/checks`, `ciChecks` and `pendingChecks` on the commit with that label answer as the cell API does from
//   the GitHub adapter on the stand-in: checksOnSha's status, with failedChecksOnSha's checks on a failure;
//   ciChecksOnSha's checks; and pendingChecksOnSha's names. Each such read is one of PBI 550's CI reads. In the first
//   claim of a scenario that says Green pushed the commit and ended its claim while CI on it still ran, CI on it is
//   PBI 550's, running, as that step says; from the next claim on it's the stand-in's while Green runs, and PBI 128's,
//   passed, at any other stage.
// - "The green attempt" is PBI 550's, the green attempt in which Green's gate read CI on Green's commit, and here it is
//   the attempt that ended to wait for CI: it ended stopped with `ciPending` naming the commit. A scenario in which no
//   such attempt ended fails on the Then that names it. #1053's "the green attempt's message doesn't say Green's gate
//   ran in the cell" reads that attempt's message in a #1175 scenario.
// - "The next claim ended while CI on <commit> was still running": the next claim ran, and its last ending report is
//   a stopped attempt with `ciPending` for the commit after which it reported nothing, CI on it last reading pending in
//   that claim, as PBI 550's "the cell ended its claim while CI on <commit> was still running" reads a claim.
//
// Given and When set up and record. Every assertion about what the factory did is in a Then.
import { After, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import { App } from "@octokit/app";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CiCheck, RepoHost } from "../../src/adapters/types.ts";
import { etagCache } from "../../src/adapters/github/etag.ts";
import { githubRepoHost } from "../../src/adapters/github/repo-host.ts";
import { timedOctokit } from "../../src/adapters/github/rate-limit.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { ctx as ci292 } from "./pbi-292.steps.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { nextClaim } from "./pbi-423.steps.ts";
import { waitingOnCi, now } from "./pbi-515-db.steps.ts";
import { m389, mine as p550, pbi550, prepare as prepare550 } from "./pbi-550.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long } from "./pbi-8.steps.ts";

const INSTALLATIONS: Record<string, number> = { "acme-install": 1175 };
const BRANCH = "factory/pbi-482-r1";
const MIN = 60_000;
const MAX_READS = 300;
const re = (s: string) => new RegExp(`^${s}$`);
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);

// A key made once for every scenario in this worker: making an RSA key takes a moment, and the stand-in never checks it.
let key: string | undefined;
const privateKey = () => (key ??= generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString());

type Result = "passed" | "failed" | "skipped" | "neutral" | "running";
type Run = { check: string; result: Result; suite: string };
type SuiteState = "queued" | "in progress" | "completed";
type Suite = { suite: string; state: SuiteState };
type Read = { what: string; status?: string; error?: unknown };

type Ctx = {
  server: Server;
  base: string;
  app: App;
  installation: number;
  repo: string;
  host: RepoHost;
  runs: Map<string, Run[]>;
  suites: Map<string, Suite[]>;
  pulls: Map<number, string>;
  reads: Read[];
  /** The fake repo host whose CI reads were laid over, once a @db scenario's control plane is running. */
  wired: object | null;
  /** The cell run whose CI reads were laid over, and what went on it. */
  installedOn: CellCtx | null;
  wrapped: Pick<CellCtx, "checks" | "apiExtra"> | null;
  cellReads: number;
};

function ctx(world: object): Ctx {
  const w = world as { pbi1175?: Ctx };
  assert.ok(w.pbi1175, "the factory isn't reading the stand-in for GitHub; the Background sets it up");
  return w.pbi1175;
}

const active = (world: object) => (world as { pbi1175?: Ctx }).pbi1175 !== undefined;
const listsAnything = (c: Ctx, ref: string) => c.runs.has(ref) || c.suites.has(ref);

// ---- the stand-in ----

const RESULT: Record<Result, { status: string; conclusion: string | null }> = {
  passed: { status: "completed", conclusion: "success" },
  failed: { status: "completed", conclusion: "failure" },
  skipped: { status: "completed", conclusion: "skipped" },
  neutral: { status: "completed", conclusion: "neutral" },
  running: { status: "in_progress", conclusion: null },
};
const SUITE_STATUS: Record<SuiteState, string> = { queued: "queued", "in progress": "in_progress", completed: "completed" };

/** Each suite named on `ref`, listed or named by a run, with its id, in the order first named. */
function suitesOf(c: Ctx, ref: string): { id: number; suite: Suite }[] {
  const listed = c.suites.get(ref) ?? [];
  const named = [...listed];
  for (const r of c.runs.get(ref) ?? []) {
    if (!named.some((s) => s.suite === r.suite)) named.push({ suite: r.suite, state: "completed" });
  }
  return named.map((suite, i) => ({ id: 117500 + i, suite }));
}

function checkRunsBody(c: Ctx, ref: string): unknown {
  const suites = suitesOf(c, ref);
  const runs = c.runs.get(ref) ?? [];
  return {
    total_count: runs.length,
    check_runs: runs.map((r, i) => {
      const { status, conclusion } = RESULT[r.result];
      const url = `https://github.com/${c.repo}/actions/runs/${11750 + i}`;
      return {
        id: 1175000 + i, name: r.check, head_sha: ref, status, conclusion, html_url: url, details_url: url,
        started_at: "2026-12-24T09:58:00Z", completed_at: status === "completed" ? "2026-12-24T10:00:00Z" : null,
        app: { slug: "acme-ci" }, check_suite: { id: suites.find((s) => s.suite.suite === r.suite)!.id },
      };
    }),
  };
}

function checkSuitesBody(c: Ctx, ref: string): unknown {
  const runs = c.runs.get(ref) ?? [];
  const suites = suitesOf(c, ref);
  return {
    total_count: suites.length,
    check_suites: suites.map(({ id, suite }) => {
      const mine = runs.filter((r) => r.suite === suite.suite);
      const status = SUITE_STATUS[suite.state];
      return {
        id, head_sha: ref, head_branch: "main", status,
        conclusion: status !== "completed" ? null : mine.some((r) => r.result === "failed") ? "failure" : "success",
        app: { slug: suite.suite.toLowerCase().replace(/\s+/g, "-"), name: suite.suite },
        latest_check_runs_count: mine.length,
        created_at: "2026-12-24T09:57:00Z", updated_at: "2026-12-24T10:00:00Z",
      };
    }),
  };
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function answer(c: Ctx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  const path = (req.url ?? "/").split("?")[0]!;
  await bodyOf(req);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
  };
  const tokenAsk = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
  if (method === "POST" && tokenAsk) {
    return send(201, { token: `ghs_install_${tokenAsk[1]}`, expires_at: "2099-01-01T00:00:00Z", permissions: {}, repository_selection: "all" });
  }
  const commit = path.match(/^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/(check-runs|check-suites|status)$/);
  if (method === "GET" && commit) {
    const ref = decodeURIComponent(commit[1]!);
    if (commit[2] === "check-runs") return send(200, checkRunsBody(c, ref));
    if (commit[2] === "check-suites") return send(200, checkSuitesBody(c, ref));
    return send(200, { state: "pending", sha: ref, total_count: 0, statuses: [] });
  }
  const pull = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
  if (method === "GET" && pull && c.pulls.has(Number(pull[3]))) {
    const number = Number(pull[3]);
    return send(200, { number, state: "open", head: { sha: c.pulls.get(number), ref: `factory/pbi-${number}-r1` }, base: { ref: "main" } });
  }
  send(404, { message: "Not Found", status: "404" });
}

async function start(world: object, who: string, repo: string): Promise<Ctx> {
  const partial = {
    installation: INSTALLATIONS[who]!, repo, runs: new Map(), suites: new Map(), pulls: new Map(), reads: [],
    wired: null, installedOn: null, wrapped: null, cellReads: 0,
  } as unknown as Ctx;
  const server = createServer((req, res) => {
    answer(partial, req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(500).end(String(e));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = new App({ appId: 1175, privateKey: privateKey(), Octokit: timedOctokit({ baseUrl: base, cache: etagCache() }) as never });
  const host = githubRepoHost(app as never, partial.installation);
  Object.assign(partial, { server, base, app, host });
  (world as { pbi1175?: Ctx }).pbi1175 = partial;
  return partial;
}

After({ tags: "@pbi-1175" }, async function () {
  const c = (this as { pbi1175?: Ctx }).pbi1175;
  if (!c) return;
  c.server.closeAllConnections();
  await new Promise<void>((ok) => c.server.close(() => ok()));
});

// ---- tables ----

const RESULTS = new Set<Result>(["passed", "failed", "skipped", "neutral", "running"]);
const STATES = new Set<SuiteState>(["queued", "in progress", "completed"]);

function runsOf(table: { hashes(): Record<string, string>[] }): Run[] {
  return table.hashes().map((h) => {
    const result = h.result as Result;
    assert.ok(RESULTS.has(result), `"${h.result}" isn't a check run's result this file knows`);
    assert.ok(h.check && h.suite, `a check run row needs a check and a suite: ${JSON.stringify(h)}`);
    return { check: h.check, result, suite: h.suite };
  });
}

function suitesOfTable(table: { hashes(): Record<string, string>[] }): Suite[] {
  return table.hashes().map((h) => {
    const state = h.state as SuiteState;
    assert.ok(STATES.has(state), `"${h.state}" isn't a check suite's state this file knows`);
    assert.ok(h.suite, `a check suite row needs a suite: ${JSON.stringify(h)}`);
    return { suite: h.suite, state };
  });
}

// ---- the scheduler's fake repo host, laid over with the stand-in ----

/** Lays the GitHub adapter on the stand-in over the running control plane's fake repo host, for the stand-in's commits. */
function wireControlPlane(world: object): void {
  const c = ctx(world);
  const fake = (world as { pbi89?: unknown }).pbi89 ? p89(world).host : undefined;
  if (!fake || c.wired === fake) return;
  c.wired = fake;
  const f = fake as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const gh = c.host as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const name of ["checksOnSha", "ciChecksOnSha", "pendingChecksOnSha", "failedChecksOnSha"]) {
    const own = f[name]!.bind(fake);
    f[name] = (repo: unknown, sha: unknown, ...rest: unknown[]) =>
      listsAnything(c, String(sha)) ? gh[name]!(c.repo, sha, ...rest) : own(repo, sha, ...rest);
  }
  const ownHead = f.checksOnHead!.bind(fake);
  f.checksOnHead = async (repo: unknown, n: unknown) => {
    const pr = (fake as unknown as { prs: { number: number; headSha: string }[] }).prs.find((p) => p.number === Number(n));
    return pr && listsAnything(c, pr.headSha) ? c.host.checksOnSha(c.repo, pr.headSha).then((s) => (s === "none" ? "pending" : s)) : ownHead(repo, n);
  };
}

// ---- Green's cell, laid over with the stand-in ----

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

function labelOf(world: object, sha: string): string | null {
  for (const [label, s] of m389(world).labels) if (s === sha) return label;
  return null;
}

/** The label the stand-in lists CI on for `sha` while Green runs in this claim, or null when CI on it isn't the stand-in's. */
function standInLabel(world: object, sha: string): string | null {
  const c = ctx(world);
  const run = cell(world);
  const label = labelOf(world, sha);
  if (!label || !listsAnything(c, label) || run.stage !== "green") return null;
  const p = p550(world);
  // The first claim's CI wait, as PBI 550 has it, when a step says Green ended its claim while CI on it still ran.
  if (p.pushed === label && p.claim === 1) return null;
  return label;
}

function installCell(world: object): void {
  const c = ctx(world);
  const run = cell(world);
  if (c.installedOn !== run) {
    c.installedOn = run;
    const inner = run.checks!;
    const extra = run.apiExtra ?? {};
    const innerCi = extra.ciChecks as ((sha: string) => Promise<CiCheck[] | null>) | undefined;
    const innerPending = extra.pendingChecks as ((sha: string) => Promise<string[]>) | undefined;
    const checks = (async (sha: string) => {
      const label = standInLabel(world, sha);
      if (!label) return inner(sha);
      if (++c.cellReads > MAX_READS) throw new Error(`CI on ${short(sha)} was read ${c.cellReads} times: the cell never stopped reading it`);
      const status = await c.host.checksOnSha(c.repo, label);
      const failedChecks = status === "failure" ? await c.host.failedChecksOnSha(c.repo, label) : [];
      // PBI 550's record of CI reads, which its Thens on the green attempt read.
      const p = p550(world);
      p.reads.push({ claim: p.claim, sha, stage: run.stage, at: p.t, status, origin: git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH), index: run.calls.length - 1 });
      return { status, failedChecks: failedChecks.map((x) => ({ name: x.name, url: x.url, log: x.log ?? "" })) };
    }) as unknown as CellCtx["checks"];
    const apiExtra: Record<string, unknown> = {
      ...extra,
      async ciChecks(sha: string): Promise<CiCheck[] | null> {
        const label = standInLabel(world, sha);
        if (label) return c.host.ciChecksOnSha(c.repo, label);
        return innerCi ? innerCi(sha) : [];
      },
      async pendingChecks(sha: string): Promise<string[]> {
        const label = standInLabel(world, sha);
        if (label) return c.host.pendingChecksOnSha(c.repo, label);
        return innerPending ? innerPending(sha) : [];
      },
    };
    c.wrapped = { checks, apiExtra };
  }
  Object.assign(run, c.wrapped);
}

BeforeStep({ tags: "@pbi-1175 and not @db" }, function ({ pickleStep }) {
  const w = this as { pbi18?: unknown; pbi128?: unknown; pbi1175?: unknown };
  if (!w.pbi18 || !w.pbi1175) return;
  // PBI 128's fake repo host passes CI on a commit no step names, and PBI 550's CI lays over it.
  if (!w.pbi128) pr128(this);
  // PBI 515's and #974's steps read commits by PBI 292's labels, as #1053's do.
  const roles = ci292(this).roles;
  for (const [label, sha] of m389(this).labels) if (!roles.has(label)) roles.set(label, { kind: "sha", sha });
  const text = pickleStep.text;
  // "Green pushed <c> and ended its claim while CI on it was still running" holds for the first claim: from the next
  // claim on, CI on <c> is the stand-in's while Green runs and PBI 128's otherwise, not PBI 550's running CI.
  const p = p550(this);
  if (text.startsWith("the next claim's cell runs from") && p.pushed && listsAnything(ctx(this), p.pushed)) p.ci.delete(p.pushed);
  if (text === "the cell runs" || text.startsWith("Green pushed ") || text.startsWith("the next claim's cell runs from")) {
    prepare550(this);
    installCell(this);
  }
});

// ---- Background ----

Given("the factory reads GitHub as the installation {string} for the repo {string}", long, async function (who: string, repo: string) {
  assert.ok(INSTALLATIONS[who], `no installation is called "${who}"`);
  await start(this, who, repo);
});

// ---- Givens and Whens: what GitHub lists ----

function listRuns(world: object, sha: string, table: { hashes(): Record<string, string>[] }) {
  ctx(world).runs.set(sha, runsOf(table));
  wireControlPlane(world);
}

function listSuites(world: object, sha: string, table: { hashes(): Record<string, string>[] }) {
  ctx(world).suites.set(sha, suitesOfTable(table));
  wireControlPlane(world);
}

Given("GitHub lists these check runs on {string}:", function (sha: string, table) {
  listRuns(this, sha, table);
});

Given("GitHub lists these check suites on {string}:", function (sha: string, table) {
  listSuites(this, sha, table);
});

When("GitHub now lists these check runs on {string}:", function (sha: string, table) {
  listRuns(this, sha, table);
});

When("GitHub now lists these check suites on {string}:", function (sha: string, table) {
  listSuites(this, sha, table);
});

Given("when Green's gate reads CI on {string}, GitHub lists these check runs on it:", function (label: string, table) {
  ctx(this).runs.set(label, runsOf(table));
});

Given("when Green's gate reads CI on {string}, GitHub lists these check suites on it:", function (label: string, table) {
  ctx(this).suites.set(label, suitesOfTable(table));
});

Given(re(`the PR (\\d+) in "([^"]+)" has the head "([^"]+)"`), function (n: string, repo: string, sha: string) {
  const c = ctx(this);
  assert.equal(repo, c.repo, `the factory reads GitHub for ${c.repo}, not ${repo}`);
  c.pulls.set(Number(n), sha);
});

// ---- Whens: reading CI ----

async function readOn(c: Ctx, what: string, read: () => Promise<string>): Promise<void> {
  try {
    c.reads.push({ what, status: await read() });
  } catch (error) {
    c.reads.push({ what, error });
  }
}

/** "The factory reads CI on <commit>": the GitHub adapter's checksOnSha on the stand-in. #1058's step hands over here. */
export async function readCiOn(world: object, sha: string): Promise<void> {
  const c = ctx(world);
  await readOn(c, sha, () => c.host.checksOnSha(c.repo, sha));
}

When(re(`the factory reads CI on the head of PR (\\d+)`), async function (n: string) {
  const c = ctx(this);
  await readOn(c, `PR ${n}`, () => c.host.checksOnHead(c.repo, Number(n)));
});

// ---- Thens: what CI reads as ----

const AS: Record<string, string> = { pending: "pending", passed: "success", failed: "failure" };

function lastRead(world: object, what: string): Read {
  const r = ctx(world).reads.filter((x) => x.what === what).at(-1);
  assert.ok(r, `the factory never read CI on ${what}`);
  assert.equal(r.error, undefined, `reading CI on ${what} failed: ${r.error instanceof Error ? r.error.stack : String(r.error)}`);
  return r;
}

Then(re(`CI on "([^"]+)" reads as (pending|passed|failed)`), function (sha: string, as: string) {
  const r = lastRead(this, sha);
  assert.equal(r.status, AS[as], `CI on ${sha} read as ${r.status}, not ${AS[as]}`);
});

Then(re(`CI on "([^"]+)" doesn't read as (pending|passed|failed)`), function (sha: string, as: string) {
  const r = lastRead(this, sha);
  assert.notEqual(r.status, AS[as], `CI on ${sha} read as ${r.status}`);
});

Then(re(`CI on the head of PR (\\d+) reads as (pending|passed|failed)`), function (n: string, as: string) {
  const r = lastRead(this, `PR ${n}`);
  assert.equal(r.status, AS[as], `CI on the head of PR ${n} read as ${r.status}, not ${AS[as]}`);
});

// ---- the scheduler's items ----

Given(re(`item "([^"]+)" has an open factory PR whose head is "([^"]+)", and is Queued at (address|pr-review|open-pr), waiting on CI on its head`), long,
  async function (name: string, sha: string, stage: string) {
    await waitingOnCi(this, name, sha, stage, new Date(now(this).getTime() - 5 * MIN));
  });

// ---- Thens: the next claim ----

Then("the next claim ended while CI on {string} was still running", function (label: string) {
  nextClaim(this);
  pbi550.endedOnRunningCi(this, label);
});

// ---- what shared steps hand over to ----

export const pbi1175 = {
  active,
  readCiOn,
};
