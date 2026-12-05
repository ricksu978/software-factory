// Step definitions for features/pbi-420-refused-rerun-names-status-and-request.feature. Two kinds of scenario:
//
// - The cell API ones (@db) run the real cell API on a real port over the test database, as PBI 232's steps do, with
//   item 482's run claimed and its repo "acme/widgets". Behind it sits the real GitHub repo host, githubRepoHost, on a
//   stub GitHub that answers:
//     GET  /repos/{owner}/{repo}/commits/{ref}/check-runs            the scenario's failed checks on "c0ffee1"
//     GET  /repos/{owner}/{repo}/commits/{ref}/status                no statuses
//     GET  /repos/{owner}/{repo}/compare/{basehead}                  "c0ffee1" is on the run's branch and not on main
//     GET  /repos/{owner}/{repo}/actions/jobs/{job_id}               a GitHub Actions check's job, in workflow run 7201
//     POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs
//     POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest
//   A check whose URL is under /actions/runs/ is a GitHub Actions check, from the app "github-actions"; one the scenario
//   says is from another app is from the app "lint-bot". Each request GitHub accepts unless the scenario says it
//   answers an error. An error is thrown as Octokit throws it: an Error named HttpError with the HTTP `status`, the
//   `request` it was for and a `response` whose data holds GitHub's message. Its `message` is GitHub's message, as the
//   scenario gives it with "\n" for a line break, so an empty message is an empty string.
//   "The cell asks the cell API to re-run the checks" posts /rerun-checks with the commit and the checks. The reason
//   the cell API gives for a check is the `reason` the answer's `refused` lists for it. When the cell API answers an
//   error instead, the reason is the text after "<check>: " in the error, up to "; " and another of the checks asked
//   for, or the end.
//   The cell API's log is every line written to the console while the scenario runs. A line is "about a refused
//   re-run" when it says "re-run" (or "rerun", "re-ran") and says "refused", "couldn't", "could not", "can't",
//   "cannot", "won't" or "wouldn't". It names a check when it names it as a word of its own, the commit when it holds
//   "c0ffee1", and the run when it holds the run's id. "That log line" is the newest line about a refused re-run.
//
// - The engine ones run the cell through PBI 18's harness, with PBI 233's re-runs on PBI 292's CI. A check GitHub
//   refuses to re-run makes the fake cell API answer as the real one does: the reason for it is what the repo host's
//   refusedReason gives for an Octokit error, shaped as above, on the request the scenario names (re-running a
//   workflow's failed jobs when it names none). When the host refused every check asked for, the call rejects as
//   httpCellApi rejects a 400: "POST /rerun-checks: 400 {"error":"the repo host re-ran none of the checks: <check>:
//   <reason>"}". Otherwise it re-runs the rest, as PBI 233's fake does, and answers `{ rerun, refused }`.
//   A message or a question "names the HTTP status n" when it holds n as a word of its own, and "says" a text when it
//   holds it. The question is the one the cell's last transition asks, as PBI 292 reads it.
//
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { format } from "node:util";
import type pg from "pg";
import { refusedReason } from "../../src/adapters/github/repo-host.ts";
import type { RerunAnswer } from "../../src/adapters/types.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { install as install233 } from "./pbi-233.steps.ts";
import { ctx as ci292, ended, install as install292, namesWord, saysFailedOn, settled, shaOf } from "./pbi-292.steps.ts";
import { load, long, testDb } from "./pbi-8.steps.ts";

const SECRET = "cell-secret";
const REPO = "acme/widgets";
const WORKFLOW_RUN = 7201;

const JOB = "GET /repos/{owner}/{repo}/actions/jobs/{job_id}";
const REREQUEST = "POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest";
const RERUN_FAILED_JOBS = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs";

type Refusal = { status: number; message: string };
type GhCheck = { id: number; name: string; url: string; app: string };
type Mods = {
  cellApi: { runToken: (secret: string, runId: string, generation: number) => string; cellApi: (deps: object) => unknown };
  server: { startServer: (handlers: unknown[], opts: { port: number }) => Promise<Server> };
  fake: { fakeBacklog: () => { adapter: unknown; seed(item: { externalId: string }): Promise<string> } };
  github: { githubRepoHost: (app: unknown, installationId: number) => object };
  items: { claimNext: (c: pg.PoolClient, owner: string, now: Date) => Promise<{ runId: string; generation: number } | null> };
  db: { withTx: <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>) => Promise<T> };
};
type Answer = { rerun?: string[]; refused?: { check: string; reason: string }[]; error?: string };

type Ctx = {
  /** The cell API scenarios: set by "a cell of item 482's run waiting on CI for ...". */
  api: null | {
    sha: string; server?: Server; runId?: string; token?: string;
    checks: GhCheck[];
    /** What GitHub answers each request it refuses, by `<route>#<id>`. */
    refuse: Map<string, Refusal>;
    asked: string[]; code?: number; raw?: string; answer?: Answer;
  };
  /** The engine scenarios: what GitHub answers when asked to re-run each check, by `<label>#<check>`. */
  engineRefuse: Map<string, { request: string } & Refusal>;
  installedOn: CellCtx | null;
  log: string[];
  restore: (() => void) | null;
};

function ctx(world: object): Ctx {
  const w = world as { pbi420?: Ctx };
  w.pbi420 ??= { api: null, engineRefuse: new Map(), installedOn: null, log: [], restore: null };
  return w.pbi420;
}

function api(world: object): NonNullable<Ctx["api"]> {
  const c = ctx(world).api;
  assert.ok(c, "no cell of item 482's run is waiting on CI");
  return c;
}

/** The feature writes a line break in a message as "\n". */
const unescape = (s: string) => s.replace(/\\n/g, "\n");

/** The error Octokit throws when GitHub answers `status` with `message` to `route`. */
function octokitError(status: number, message: string, route: string, url: string): Error {
  const [method] = route.split(" ");
  return Object.assign(new Error(message), {
    name: "HttpError", status,
    request: { method, url: `https://api.github.com${url}`, headers: {} },
    response: { status, url: `https://api.github.com${url}`, headers: {}, data: { message } },
  });
}

// ---- hooks ----

Before({ tags: "@pbi-420 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query('truncate item, event, backlog_source, repo, webhook_delivery, "user", override cascade');
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 2, review_capacity = 3, usage_paused_until = null");
});

Before({ tags: "@pbi-420" }, function () {
  const c = ctx(this);
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of ["log", "info", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => {
      c.log.push(format(...args));
      originals[name](...args);
    };
  }
  c.restore = () => Object.assign(console, originals);
});

After({ tags: "@pbi-420" }, async function () {
  const c = (this as { pbi420?: Ctx }).pbi420;
  c?.restore?.();
  const s = c?.api?.server;
  if (s) await new Promise((r) => s.close(r));
});

// ---- the cell API scenarios ----

/** A stub GitHub over the scenario's checks on the commit. A route it doesn't serve answers 404. */
function stubGitHub(c: NonNullable<Ctx["api"]>) {
  const notFound = (what: string) => Object.assign(new Error(`404 ${what}`), { name: "HttpError", status: 404 });
  const refused = (route: string, id: number, url: string) => {
    const r = c.refuse.get(`${route}#${id}`);
    if (r) throw octokitError(r.status, r.message, route, url);
  };
  const request = async (route: string, params: Record<string, any> = {}) => {
    c.asked.push(route);
    if (route === "GET /repos/{owner}/{repo}/commits/{ref}/check-runs") {
      const runs = params.ref === c.sha ? c.checks : [];
      return { data: { total_count: runs.length, check_runs: runs.map((x) => ({
        id: x.id, name: x.name, status: "completed", conclusion: "failure", html_url: x.url, details_url: x.url, head_sha: c.sha,
        app: { slug: x.app },
      })) } };
    }
    if (route === "GET /repos/{owner}/{repo}/commits/{ref}/status") return { data: { total_count: 0, statuses: [] } };
    if (route === "GET /repos/{owner}/{repo}/compare/{basehead}") {
      const [sha, branch] = String(params.basehead).split("...");
      if (sha !== c.sha) throw notFound(`commit ${sha}`);
      return { data: { status: branch === "main" ? "diverged" : "ahead" } };
    }
    if (route === JOB) {
      const id = Number(params.job_id);
      refused(JOB, id, `/repos/${REPO}/actions/jobs/${id}`);
      if (!c.checks.some((x) => x.id === id && x.app === "github-actions")) throw notFound(`job ${id}`);
      return { data: { id, run_id: WORKFLOW_RUN } };
    }
    if (route === RERUN_FAILED_JOBS) {
      const id = Number(params.run_id);
      refused(RERUN_FAILED_JOBS, id, `/repos/${REPO}/actions/runs/${id}/rerun-failed-jobs`);
      return { status: 201, data: {} };
    }
    if (route === REREQUEST) {
      const id = Number(params.check_run_id);
      refused(REREQUEST, id, `/repos/${REPO}/check-runs/${id}/rerequest`);
      return { status: 201, data: {} };
    }
    throw notFound(route);
  };
  const client = { request, graphql: async () => { throw notFound("graphql"); } };
  return { octokit: { request }, getInstallationOctokit: async () => client };
}

Given("a cell of item {int}'s run waiting on CI for {string}", long, async function (ext: number, sha: string) {
  const c = ctx(this);
  c.api = { sha, checks: [], refuse: new Map(), asked: [] };
  const a = c.api;
  const d = await testDb();
  const [cellApi, server, fake, github, items, db] = await Promise.all([
    load<Mods["cellApi"]>("src/control/cell-api.ts"), load<Mods["server"]>("src/http/server.ts"), load<Mods["fake"]>("src/adapters/fake.ts"),
    load<Mods["github"]>("src/adapters/github/repo-host.ts"), load<Mods["items"]>("src/store/items.ts"), load<Mods["db"]>("src/store/db.ts"),
  ]);
  if (!d || !cellApi || !server || !fake || !github || !items || !db) return;
  const source = await d.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  await d.pool.query("insert into repo (host_adapter, url, trusted_bot) values ('github', $1, 'factory[bot]') on conflict (url) do nothing", [`https://github.com/${REPO}`]);
  const board = fake.fakeBacklog();
  await board.seed({ externalId: String(ext) });
  await d.pool.query("insert into item (source_id, external_id, title, state) values ($1, $2, 'Refused re-run', 'Queued')", [source.rows[0].id, String(ext)]);
  const claim = await db.withTx(d.pool, (client) => items.claimNext(client, "cell-a", new Date()));
  if (!claim) return;
  await d.pool.query("update run set repo_id = (select id from repo where url = $2), sop_version = 'default@1', config_sha = 'cfg1234' where id = $1",
    [claim.runId, `https://github.com/${REPO}`]);
  a.runId = claim.runId;
  a.token = cellApi.runToken(SECRET, claim.runId, claim.generation);
  const handler = cellApi.cellApi({
    pool: d.pool, secret: SECRET, repoHost: github.githubRepoHost(stubGitHub(a), 1), backlogFor: () => board.adapter,
    stageAfter: () => null, uploadUrl: async (path: string) => `http://blob.test/${path}`,
    gateway: { upstream: "http://127.0.0.1:9", ownerToken: () => "owner-secret" }, webToolsOf: () => [],
  });
  a.server = await server.startServer([handler], { port: 0 });
});

function checkNamed(world: object, name: string): GhCheck | undefined {
  return api(world).checks.find((x) => x.name === name);
}

/** PBI 229's "CI reports the check ... failed on ... at ..." hands over to this in a PBI 420 cell API scenario. */
export const pbi420 = {
  active: (world: object) => !!(world as { pbi420?: Ctx }).pbi420?.api,
  failedAt(world: object, name: string, sha: string, url: string) {
    const a = api(world);
    assert.equal(sha, a.sha, `the cell waits on CI for "${a.sha}", not "${sha}"`);
    const app = /\/actions\/runs\/\d+/.test(url) ? "github-actions" : "lint-bot";
    a.checks.push({ id: 88_000 + a.checks.length + 1, name, url, app });
  },
  /** The newest log line about a refused re-run, for PBI 394's "that log line ..." in a PBI 420 scenario. */
  thatLine(world: object): string {
    const lines = refusedLines(world);
    assert.ok(lines.length > 0, `the cell API logged no line about a refused re-run:\n${ctx(world).log.join("\n")}`);
    return lines.at(-1)!;
  },
};

Given("{string} is a check from another app, not from GitHub Actions", function (name: string) {
  const x = checkNamed(this, name);
  assert.ok(x, `no check "${name}" was reported`);
  x.app = "lint-bot";
});

function refuseOnApi(world: object, route: string, id: number, status: number, message: string) {
  api(world).refuse.set(`${route}#${id}`, { status, message });
}

function actionsCheck(world: object): GhCheck {
  const x = api(world).checks.find((c) => c.app === "github-actions");
  assert.ok(x, "no GitHub Actions check was reported");
  return x;
}

Given("GitHub answers {int} with an empty message when asked to re-run the failed jobs of workflow run {int}", function (status: number, run: number) {
  refuseOnApi(this, RERUN_FAILED_JOBS, run, status, "");
});

Given("GitHub answers {int} with the message {string} when asked to re-run the failed jobs of workflow run {int}", function (status: number, message: string, run: number) {
  refuseOnApi(this, RERUN_FAILED_JOBS, run, status, unescape(message));
});

Given("GitHub answers {int} with an empty message when asked to re-request the check {string}", function (status: number, name: string) {
  const x = checkNamed(this, name);
  assert.ok(x, `no check "${name}" was reported`);
  refuseOnApi(this, REREQUEST, x.id, status, "");
});

Given("GitHub answers {int} with the message {string} when asked to re-request the check {string}", function (status: number, message: string, name: string) {
  const x = checkNamed(this, name);
  assert.ok(x, `no check "${name}" was reported`);
  refuseOnApi(this, REREQUEST, x.id, status, unescape(message));
});

Given("GitHub answers {int} with an empty message when asked which workflow run the check {string} belongs to", function (status: number, name: string) {
  const x = checkNamed(this, name);
  assert.ok(x, `no check "${name}" was reported`);
  refuseOnApi(this, JOB, x.id, status, "");
});

Given("GitHub re-requests the check {string} when asked", function (name: string) {
  // The stub GitHub accepts every request the scenario doesn't say it refuses.
  assert.ok(checkNamed(this, name), `no check "${name}" was reported`);
});

Given("GitHub re-runs the failed jobs of workflow run {int} when asked", function (run: number) {
  api(this).refuse.delete(`${RERUN_FAILED_JOBS}#${run}`);
  actionsCheck(this);
});

async function askRerun(world: object, checks: string[], sha: string) {
  const a = api(world);
  if (!a.server) return;
  const port = (a.server.address() as AddressInfo).port;
  const r = await fetch(`http://127.0.0.1:${port}/internal/cells/${a.runId}/rerun-checks`, {
    method: "POST",
    headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sha, checks }),
  });
  a.code = r.status;
  a.raw = await r.text();
  try { a.answer = JSON.parse(a.raw) as Answer; } catch { a.answer = undefined; }
  a.asked.push(`rerun ${checks.join(",")}`);
}

When("the cell asks the cell API to re-run the check {string} on {string}", long, async function (check: string, sha: string) {
  await askRerun(this, [check], sha);
});

When("the cell asks the cell API to re-run the checks {string} and {string} on {string}", long, async function (a: string, b: string, sha: string) {
  await askRerun(this, [a, b], sha);
});

When("the cell asks the cell API to re-run the check {string} on {string} again", long, async function (check: string, sha: string) {
  await askRerun(this, [check], sha);
});

function answered(world: object): NonNullable<Ctx["api"]> {
  const a = api(world);
  assert.ok(a.server, "the cell API didn't start: its modules or the test database are missing");
  assert.ok(a.code !== undefined, "the cell didn't ask the cell API to re-run anything");
  return a;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The reason the cell API gave for `check`, or null when it gave none. */
function reasonFor(world: object, check: string): string | null {
  const a = answered(world);
  if (a.code === 200) return a.answer?.refused?.find((r) => r.check === check)?.reason ?? null;
  const error = a.answer?.error ?? a.raw ?? "";
  const others = a.checks.map((x) => x.name).filter((n) => n !== check).map(escapeRe);
  const end = others.length ? `(?=; (?:${others.join("|")}): |$)` : "$";
  const m = new RegExp(`(?:^|[:;] )${escapeRe(check)}: ([\\s\\S]*?)${end}`).exec(error);
  return m ? m[1] : null;
}

function theReason(world: object, check: string): string {
  const r = reasonFor(world, check);
  assert.ok(r !== null, `the cell API gives no reason for "${check}": ${api(world).code} ${api(world).raw}`);
  return r;
}

Then("the cell API re-runs no check", function () {
  const a = answered(this);
  const rerun = a.code === 200 ? a.answer?.rerun ?? [] : [];
  assert.deepEqual(rerun, [], `the cell API re-ran ${rerun.join(", ")}: ${a.raw}`);
});

Then("the cell API re-runs the check {string}", function (check: string) {
  const a = answered(this);
  assert.equal(a.code, 200, `the cell API answered ${a.code}: ${a.raw}`);
  assert.ok(a.answer?.rerun?.includes(check), `the cell API didn't re-run "${check}": ${a.raw}`);
});

Then("the cell API says it couldn't re-run the check {string}", function (check: string) {
  const a = answered(this);
  const said = a.code === 200 ? !!a.answer?.refused?.some((r) => r.check === check) : reasonFor(this, check) !== null;
  assert.ok(said, `the cell API doesn't say it couldn't re-run "${check}": ${a.code} ${a.raw}`);
});

Then("the cell API refuses no check", function () {
  const a = answered(this);
  assert.equal(a.code, 200, `the cell API answered ${a.code}: ${a.raw}`);
  assert.deepEqual(a.answer?.refused ?? [], [], `the cell API refused checks: ${a.raw}`);
});

Then("the cell API refuses the request because the checks on {string} were already re-run once", function (sha: string) {
  const a = answered(this);
  assert.equal(a.code, 400, `the cell API answered ${a.code}: ${a.raw}`);
  assert.ok((a.answer?.error ?? "").includes(sha) && /already re-run once/.test(a.answer?.error ?? ""),
    `the cell API doesn't say the checks on ${sha} were already re-run once: ${a.raw}`);
});

Then("the reason the cell API gives for {string} is {string}", function (check: string, reason: string) {
  assert.equal(theReason(this, check), reason, `the reason the cell API gives for "${check}"`);
});

Then("the reason the cell API gives for {string} says {string}", function (check: string, text: string) {
  const r = theReason(this, check);
  assert.ok(r.includes(text), `the reason for "${check}" doesn't say "${text}": ${JSON.stringify(r)}`);
});

Then("the reason the cell API gives for {string} doesn't say {string}", function (check: string, text: string) {
  const r = theReason(this, check);
  assert.ok(!r.includes(text), `the reason for "${check}" says "${text}": ${JSON.stringify(r)}`);
});

Then("the reason the cell API gives for {string} names the HTTP status {int}", function (check: string, status: number) {
  const r = theReason(this, check);
  assert.ok(namesWord(r, String(status)), `the reason for "${check}" doesn't name the HTTP status ${status}: ${JSON.stringify(r)}`);
});

// ---- the cell API's log ----

const RERUN_WORD = /re-?r[ua]n/i;
const REFUSED_WORD = /refus|couldn't|could not|can't|cannot|won't|wouldn't/i;

function refusedLines(world: object): string[] {
  return ctx(world).log.filter((l) => RERUN_WORD.test(l) && REFUSED_WORD.test(l));
}

function loggedLines(world: object): string[] {
  answered(world);
  return refusedLines(world);
}

Then("the cell API logs exactly {int} line(s) about a refused re-run", function (n: number) {
  const lines = loggedLines(this);
  assert.equal(lines.length, n, `the cell API logged ${lines.length} lines about a refused re-run:\n${lines.join("\n")}`);
});

Then("the cell API logs no line about a refused re-run", function () {
  const lines = loggedLines(this);
  assert.deepEqual(lines, [], "the cell API logged lines about a refused re-run");
});

Then("that log line names item {int}'s run id", function (_ext: number) {
  const a = answered(this);
  const line = pbi420.thatLine(this);
  assert.ok(a.runId && line.includes(a.runId), `the log line doesn't name the run ${a.runId}: ${line}`);
});

Then("that log line says {string}", function (text: string) {
  const line = pbi420.thatLine(this);
  assert.ok(line.includes(text), `the log line doesn't say "${text}": ${line}`);
});

Then("one of those log lines names the check {string}, the commit {string} and item {int}'s run id", function (check: string, sha: string, _ext: number) {
  const a = answered(this);
  const lines = loggedLines(this);
  assert.ok(lines.some((l) => namesWord(l, check) && l.includes(sha) && !!a.runId && l.includes(a.runId)),
    `no log line about a refused re-run names "${check}", ${sha} and the run ${a.runId}:\n${lines.join("\n")}`);
});

Then("the log line naming {string} says {string}", function (check: string, text: string) {
  const lines = loggedLines(this).filter((l) => namesWord(l, check));
  assert.ok(lines.length > 0, `no log line about a refused re-run names "${check}"`);
  assert.ok(lines.some((l) => l.includes(text)), `the log line naming "${check}" doesn't say "${text}":\n${lines.join("\n")}`);
});

Then("no log line about a refused re-run names the check {string}", function (check: string) {
  const lines = loggedLines(this).filter((l) => namesWord(l, check));
  assert.deepEqual(lines, [], `log lines about a refused re-run name "${check}"`);
});

// ---- the engine scenarios ----

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const urlOf = (request: string, sha: string) => request.split(" ")[1]
  .replace("{owner}/{repo}", REPO).replace("{run_id}", String(WORKFLOW_RUN)).replace("{job_id}", "88001")
  .replace("{check_run_id}", "88001").replace("{ref}", sha);

function refusalFor(world: object, sha: string, check: string): ({ request: string } & Refusal) | null {
  const c = ctx(world);
  const roles = ci292(world);
  for (const [k, r] of c.engineRefuse) {
    const [label, name] = k.split("#");
    if (name !== check || !roles.roles.has(label)) continue;
    try { if (shaOf(world, label) === sha) return r; } catch { /* not asked about yet */ }
  }
  return null;
}

/** Puts GitHub's refusals on PBI 233's fake re-run, once PBI 233's fake is on the run. */
function install(world: object) {
  const c = ctx(world);
  const run = (world as { pbi18?: CellCtx }).pbi18;
  if (!run || c.installedOn === run) return;
  c.installedOn = run;
  const extra = run.apiExtra as { rerunFailedChecks?: (sha: string, checks: string[]) => Promise<RerunAnswer | void> };
  const base = extra.rerunFailedChecks;
  assert.ok(base, "PBI 233's fake re-run isn't on the run");
  run.apiExtra = {
    ...run.apiExtra,
    async rerunFailedChecks(sha: string, checks: string[]): Promise<RerunAnswer | void> {
      const refused = checks.flatMap((check) => {
        const r = refusalFor(world, sha, check);
        if (!r) return [];
        const e = octokitError(r.status, r.message, r.request, urlOf(r.request, sha));
        return [{ check, reason: refusedReason(e, r.request) }];
      });
      if (!refused.length) return base(sha, checks);
      const rest = checks.filter((x) => !refused.some((r) => r.check === x));
      if (!rest.length) {
        run.calls.push({ route: "/rerun-checks", body: { sha, checks: [...checks], refused: true } });
        const error = `the repo host re-ran none of the checks: ${refused.map((r) => `${r.check}: ${r.reason}`).join("; ")}`;
        throw new Error(`POST /rerun-checks: 400 ${JSON.stringify({ error })}`);
      }
      await base(sha, rest);
      return { rerun: rest, refused };
    },
  };
}

BeforeStep({ tags: "@pbi-420" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the cell runs") return;
  const w = this as { pbi128Later?: boolean; pbi128?: unknown; pbi18?: unknown };
  if (!w.pbi18) return;
  if (w.pbi128Later && !w.pbi128) pr128(this);
  ci292(this);
  install292(this);
  install233(this);
  install(this);
});

function refuseOnEngine(world: object, check: string, label: string, r: { request: string } & Refusal) {
  assert.ok(ci292(world).roles.has(label), `no commit is labelled "${label}"`);
  ctx(world).engineRefuse.set(`${label}#${check}`, r);
}

Given("GitHub refuses to re-run the check {string} on {string}, answering {int} to {string} with no message",
  function (check: string, label: string, status: number, request: string) {
    refuseOnEngine(this, check, label, { request, status, message: "" });
  });

Given("GitHub refuses to re-run the check {string} on {string}, answering {int} with the message {string}",
  function (check: string, label: string, status: number, message: string) {
    refuseOnEngine(this, check, label, { request: RERUN_FAILED_JOBS, status, message: unescape(message) });
  });

function theFailingAttempt(world: object, label: string): string {
  const sha = shaOf(world, label);
  const saying = ended(world).filter((a) => saysFailedOn(a.message, sha));
  assert.equal(saying.length, 1, `${saying.length} attempts say CI failed on ${sha.slice(0, 7)}: ${JSON.stringify(saying)}`);
  return saying[0].message;
}

/** The one attempt that says CI failed on the commit an earlier step named; that's the one the scenario reads. */
function thatAttempt(world: object): string {
  const labels = [...ctx(world).engineRefuse.keys()].map((k) => k.split("#")[0]);
  assert.ok(labels.length, "no check was refused a re-run");
  return theFailingAttempt(world, labels[0]);
}

Then("that attempt's message says {string}", function (text: string) {
  const m = thatAttempt(this);
  assert.ok(m.includes(text), `that attempt's message doesn't say "${text}": ${m}`);
});

Then("that attempt's message names the HTTP status {int}", function (status: number) {
  const m = thatAttempt(this);
  assert.ok(namesWord(m, String(status)), `that attempt's message doesn't name the HTTP status ${status}: ${m}`);
});

function theQuestion(world: object): string {
  const run = cell(world);
  settled(run);
  const t = run.calls.filter((x) => x.route === "/transition").at(-1);
  assert.ok(t, "the cell sent no transition");
  assert.ok(t.body.question, `the last transition, ${t.body.event}, asks no question`);
  return String(t.body.question.body ?? "");
}

const sentences = (t: string) => t.split(/\n|(?<=[.!?;])\s+/);

Then("the question says the check {string} couldn't be re-run on {string}", function (check: string, label: string) {
  const q = theQuestion(this);
  const sha = shaOf(this, label).slice(0, 7);
  assert.ok(sentences(q).some((s) => namesWord(s, check) && RERUN_WORD.test(s) && s.includes(sha) && /couldn't|could not|can't|cannot|refused/i.test(s)),
    `the question doesn't say the check "${check}" couldn't be re-run on ${sha}: ${q}`);
});

Then("the question says {string}", function (text: string) {
  const q = theQuestion(this);
  assert.ok(q.includes(text), `the question doesn't say "${text}": ${q}`);
});

Then("the question names the HTTP status {int}", function (status: number) {
  const q = theQuestion(this);
  assert.ok(namesWord(q, String(status)), `the question doesn't name the HTTP status ${status}: ${q}`);
});
