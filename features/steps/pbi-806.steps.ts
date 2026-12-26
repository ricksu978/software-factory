// Step definitions for features/pbi-806-any-rejected-report-blocks-the-item.feature (#806).
//
// Four harnesses, by the scenario's When:
//
// - "The cell runs": PBI 18's engine from the Background's run, on PBI 550's harness, whose hooks run for @pbi-806 too:
//   its fake npm, its fake clock, its fake CI on the commits Green makes, by label, and its scripted Green agent. A
//   scenario that names no bdd.run gets the fake npm's `npm run bdd`, so Red's run shows each of the item's scenarios
//   failing on its Then and Green's gate shows them passing. On top of it, the cell's own HTTP client
//   (src/cell/api-client.ts) carries every report the cell makes, `/stage`, `/transition`, `/policy-results`, `/pr` and
//   `/release`, over a fake fetch that is the fake cell API: it answers a report a Given names as that Given says, and
//   hands any other to PBI 18's and PBI 550's recording cell API, answering 200. Every try is logged, with the status
//   it got and the time on the fake clock, which the client's waits between tries move on. The lease, the reads of CI
//   and the uploads stay the harness's.
// - "Red's attempt passes at T" (@db): PBI 784's claim against the real cell API, on PBI 515's scheduler harness, at red
//   instead of green: every report goes through the cell's own HTTP client to the real cell API as item "A"'s run, but
//   a report the cell API "turns down" is answered on the way back to the client with that status and reason, and
//   never reaches the control plane.
// - "The cell's process runs": src/cell/main.ts as a process of its own, as Docker runs it, with PBI 503's preload
//   (features/fixtures/pbi-503/preload.ts), which swaps the agent and the GitHub repo host for stand-ins and nothing
//   else. A practice repo stands in for GitHub through git's insteadOf, holding item 482's run at red, its locked
//   feature file and a bdd.run that shows the item's scenario failing on its Then. A stand-in cell API in this process
//   answers Run contract 5's routes for the run, and the reports a Given names as that Given says.
// - "The cell API client sends the <report>": the client alone, over a fake fetch that answers the named route as the
//   Given says and logs every try.
//
// The report a Given names:
// - "Red's passed report": the `/stage` report of a red attempt with status passed.
// - "red attempt 1's failed report": the `/stage` report of red attempt 1 with status failed.
// - "the green attempt's ci_pending report": the `/stage` report of a green attempt with status stopped and ciPending.
// - "Green's gate-run report": the `/stage` report of a green attempt with status passed, which carries the gate run.
// - "the Definition of Done verdicts report": a `/policy-results` report of the file dod.
// - "the cell's block": a `/transition` with the event blocked.
// A reason is the answer's `error`, in JSON, unless the Given names a plain-text body.
// A scenario that answers the green attempt's ci_pending report has Green send one: unless its Background has already
// said so, the Definition of Done's line 1 names the check "ci", and that check is still running on Green's commit.
//
// "The question" is the last transition the cell API accepted that asks one. It "names" a report when it holds the
// report's name as the feature writes it, it "names the status" when it holds the status as a word of its own, and it
// "quotes the reason" when it holds the reason inside quotation marks, straight or curly.
//
// "The cell makes no further call to the cell API": after the try answered 409, the cell made no try of any report and
// no other call, the lease, a read of CI or an upload included.
//
// The process's log is its stdout and stderr, line by line. A refusal line is one line of it that names a route as
// `POST /<route>`, the run's id, a 4xx status as a word of its own, and a reason inside quotation marks. "Raised no
// unhandled exception": no error escaped the cell's claim to its top level, so the log holds no stack trace, a line
// `at <place>:<line>:<column>`, and no report of an uncaught exception.
//
// The unit suite is src/cell/api-client.test.ts, run with `node --test` and its TAP reporter. A test "of the shared
// rejected-report handler" names "rejected-report handler". A test "answering a report method with a 4xx" names the
// method as the client calls it, `stage`, `transition`, `policyResults`, `pr`, `release` or `moveSop`, and a 4xx
// status, as `422` or `4xx`. "A copy of the cell API client whose transition handles a 4xx answer on its own" is
// src/cell/api-client.ts and its test file copied to a temp directory, their relative imports pointed back at src,
// with the copy's httpCellApi wrapped so its transition makes its own fetch and throws a plain Error on any 4xx but
// 409.
import { After, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { httpCellApi, Rejected } from "../../src/cell/api-client.ts";
import { runToken } from "../../src/control/cell-api.ts";
import { loadSop } from "../../src/config/sop.ts";
import { GROUPS, signalGroup } from "../../src/core/process-group.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { runTheCell } from "./pbi-18.steps.ts";
import { itemOf } from "./pbi-265.steps.ts";
import { ctx as p515 } from "./pbi-515-db.steps.ts";
import { m389, mine as p550, prepare, setCi } from "./pbi-550.steps.ts";
import { inCell } from "./pbi-784.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const repo = process.cwd();
const re = (s: string) => new RegExp(`^${s}$`);
const slow = { timeout: 240_000 };
const pool = () => need().pool;

// ---- the reports ----

type Body = Record<string, any>;
type Match = (route: string, b: Body) => boolean;

const REPORTS: Record<string, Match> = {
  "Red's passed report": (r, b) => r === "POST /stage" && b.stageId === "red" && b.status === "passed",
  "red attempt 1's failed report": (r, b) => r === "POST /stage" && b.stageId === "red" && b.attempt === 1 && b.status === "failed",
  "the green attempt's ci_pending report": (r, b) => r === "POST /stage" && b.stageId === "green" && b.status === "stopped" && !!b.ciPending,
  "Green's gate-run report": (r, b) => r === "POST /stage" && b.stageId === "green" && b.status === "passed",
  "the Definition of Done verdicts report": (r, b) => r === "POST /policy-results" && b.file === "dod",
  "the cell's block": (r, b) => r === "POST /transition" && b.event === "blocked",
};
const REPORT = `(${Object.keys(REPORTS).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;

type Plan = { report: string; match: Match; status: number; text: string; type: string; first?: number };
type Try = { route: string; body: Body; status: number; at: number; /** How many calls the recording cell API held then. */ index: number };

type Mine = {
  plans: Plan[];
  tries: Try[];
  /** Set once the cell's reports go over the HTTP client, so PBI 515's shared Then hands over here. */
  engine: boolean;
  // ---- the cell's process ----
  proc?: {
    root: string; runId: string; runToken: string; api?: Server; port?: number; child?: ChildProcess;
    lines: string[]; exitCode?: number | null; exited?: Promise<void>;
  };
  // ---- the client alone ----
  client?: { route: string; status: number; reason: string; sent: number; error: unknown };
  // ---- the unit suite ----
  copy?: string;
  suite?: { code: number | null; out: string };
};

function mine(world: object): Mine {
  const w = world as { pbi806?: Mine };
  w.pbi806 ??= { plans: [], tries: [], engine: false };
  return w.pbi806;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const reasonBody = (reason: string) => JSON.stringify({ error: reason });

function plan(world: object, report: string, status: number, text: string, type = "application/json", first?: number) {
  const match = REPORTS[report];
  assert.ok(match, `no report "${report}"`);
  mine(world).plans.push({ report, match, status, text, type, first });
}

/** The answer a Given planned for this try of `route` with `body`, or null to answer it as the cell API would. */
function planned(m: Mine, route: string, body: Body): Plan | null {
  for (const p of m.plans) {
    if (!p.match(route, body)) continue;
    if (p.first !== undefined && m.tries.filter((t) => p.match(t.route, t.body)).length >= p.first) continue;
    return p;
  }
  return null;
}

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
const answer = (p: Plan) => new Response(p.text, { status: p.status, headers: { "content-type": p.type } });

// ---- Givens: the cell API's answers ----

/**
 * A scenario that answers the green attempt's ci_pending report has Green send one: unless its Background says so
 * already, the Definition of Done's line 1 names the check "ci", which is still running on Green's commit.
 */
function greenSendsCiPending(world: object): void {
  const p = m389(world);
  if (![...p.lines.values()].some((l) => l.includes("`ci: "))) p.lines.set(1, "Tests pass. `run: npm test` `ci: ci`");
  p.greenLabel ??= "green-on-running-ci";
  if (!p550(world).ci.has(p.greenLabel)) setCi(world, p.greenLabel, { check: "ci", status: "running" });
}

Given(re(`the cell API answers ${REPORT} with (\\d+) and the reason "(.*)"`), function (report: string, status: string, reason: string) {
  if (report === "the green attempt's ci_pending report") greenSendsCiPending(this);
  plan(this, report, Number(status), reasonBody(reason));
});

Given(re(`the cell API answers ${REPORT} with (\\d+) and the plain-text body "(.*)"`), function (report: string, status: string, text: string) {
  plan(this, report, Number(status), text, "text/plain");
});

Given(re(`the cell API answers ${REPORT} with (\\d+)`), function (report: string, status: string) {
  if (report === "the green attempt's ci_pending report") greenSendsCiPending(this);
  plan(this, report, Number(status), reasonBody(status === "409" ? "the lease generation moved on" : `answered ${status}`));
});

Given(re(`the cell API answers ${REPORT} with (\\d+) the first (\\d+) times`), function (report: string, status: string, n: string) {
  plan(this, report, Number(status), reasonBody(`the cell API is unavailable`), "application/json", Number(n));
});

Given(re(`the cell API turns down the cell's passed red report with (\\d+) and the reason "(.*)"`), function (status: string, reason: string) {
  plan(this, "Red's passed report", Number(status), reasonBody(reason));
});

Given("Green's gate passes on commit {string}", function (label: string) {
  // PBI 550's fake npm passes every gate command, and its scripted Green labels its first commit so.
  m389(this).greenLabel = label;
});

Given("Green may try {int} times in this run", function (n: number) {
  cell(this).editSop = (sop: { stages: { id: string; retries?: number }[] }) => {
    const green = sop.stages.find((s) => s.id === "green");
    assert.ok(green, "the SOP has no green stage");
    green.retries = n - 1;
  };
});

// ---- the cell's reports over its own HTTP client ----

/** Puts the cell's HTTP client, over the fake cell API, under the reports the engine makes. */
function overHttp(world: object): void {
  const c = cell(world);
  const m = mine(world);
  const t = p550(world);
  const p = m389(world);
  if (p.bddRun === "true") p.bddRun = "npm run bdd";
  m.engine = true;
  const inner = (c.apiExtra ?? {}) as Record<string, (b: Body) => Promise<void>>;
  const record = (route: string) => async (b: Body = {}) => { c.calls.push({ route, body: b, at: t.t }); };
  const handlers: Record<string, (b: Body) => Promise<void>> = {
    "/stage": inner.stage ?? (async (b: Body) => { c.calls.push({ route: "/stage", body: b, at: t.t }); if (b.status === "started") c.stage = b.stageId; }),
    "/transition": inner.transition ?? record("/transition"),
    "/policy-results": inner.policyResults ?? record("/policy-results"),
    "/pr": inner.pr ?? record("/pr"),
    "/release": inner.release ?? record("/release"),
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const path = "/" + url.pathname.split("/").at(-1);
    const route = `${(init?.method ?? "GET").toUpperCase()} ${path}`;
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw ? JSON.parse(raw) as Body : {};
    const p = planned(m, route, body);
    m.tries.push({ route, body, status: p?.status ?? 200, at: t.t, index: c.calls.length });
    if (p) return answer(p);
    const h = handlers[path];
    assert.ok(h, `the fake cell API has no route ${route}`);
    await h(body);
    return ok();
  }) as typeof fetch;
  const http = httpCellApi({ controlUrl: "http://cell-api.test", runId: "run-482", runToken: "run-token", generation: 1 },
    { fetch: fetcher, sleep: async (ms: number) => { t.t += ms; } });
  c.apiExtra = { ...c.apiExtra, stage: http.stage, transition: http.transition, policyResults: http.policyResults, pr: http.pr, release: http.release };
}

// PBI 550's BeforeStep, registered first, readies its harness; this one then puts the HTTP client on its reports.
BeforeStep({ tags: "@pbi-806 and not @db" }, function ({ pickleStep }) {
  if (pickleStep.text === "the cell runs" && (this as { pbi18?: unknown }).pbi18) overHttp(this);
});

// ---- Thens: the cell's reports ----

const accepted = (m: Mine) => m.tries.filter((t) => t.status >= 200 && t.status < 300);
const show = (m: Mine) => JSON.stringify(m.tries.map((t) => `${t.route} ${t.body.stageId ?? t.body.event ?? t.body.file ?? ""} ${t.body.status ?? ""} -> ${t.status}`));

function failedReport(world: object, stage: string, attempt: number): Body {
  const m = mine(world);
  const r = accepted(m).find((t) => t.route === "POST /stage" && t.body.stageId === stage && t.body.attempt === attempt && t.body.status === "failed");
  assert.ok(r, `the cell API accepted no failed report of ${stage} attempt ${attempt}: the cell sent ${show(m)}`);
  return r.body;
}

Then(re(`(red|green) attempt (\\d+) is reported failed`), function (stage: string, attempt: string) {
  failedReport(this, stage, Number(attempt));
});

const quotes = (text: string, reason: string) => text.includes(`"${reason}"`) || text.includes(`“${reason}”`);

Then(re(`(red|green) attempt (\\d+)'s failure reason quotes the reason "(.*)"`), function (stage: string, attempt: string, reason: string) {
  const b = failedReport(this, stage, Number(attempt));
  const why = String(b.failureReason ?? "");
  assert.ok(quotes(why, reason), `the failure reason doesn't quote "${reason}" in quotation marks: ${why}`);
});

function theQuestion(world: object): string {
  // #962's scenarios run on #1320's harness, which logs the question the cell API took.
  const own = (world as { pbi962?: { question?: () => string } }).pbi962?.question;
  if (own) return own();
  const m = mine(world);
  const t = accepted(m).filter((x) => x.route === "POST /transition" && x.body.question).at(-1);
  assert.ok(t, `the cell asked no question the cell API accepted: the cell sent ${show(m)}`);
  return String(t.body.question.body ?? "");
}

Then(re(`the question names (red|green) attempt (\\d+)'s (\\w+) report`), function (stage: string, attempt: string, status: string) {
  const q = theQuestion(this);
  const name = `${stage} attempt ${attempt}'s ${status} report`;
  assert.ok(q.includes(name), `the question doesn't name ${name}: ${q}`);
});

Then(re(`the question names the (ci_pending|gate-run|Definition of Done verdicts) report`), function (name: string) {
  const q = theQuestion(this);
  assert.ok(q.includes(`${name} report`), `the question doesn't name the ${name} report: ${q}`);
});

Then("the question names the status {int}", function (status: number) {
  const q = theQuestion(this);
  assert.ok(new RegExp(`(^|\\D)${status}(\\D|$)`).test(q), `the question doesn't name the status ${status}: ${q}`);
});

Then(re(`the question quotes the reason "(.*)"`), function (reason: string) {
  const q = theQuestion(this);
  assert.ok(quotes(q, reason), `the question doesn't quote "${reason}" in quotation marks: ${q}`);
});

function triesOf(m: Mine, report: string): Try[] {
  const match = REPORTS[report];
  return m.tries.filter((t) => match(t.route, t.body));
}

Then(re(`the cell sent ${REPORT} (\\d+) times?`), function (report: string, n: string) {
  const m = mine(this);
  assert.equal(triesOf(m, report).length, Number(n), `the cell sent ${report} ${triesOf(m, report).length} time(s): it sent ${show(m)}`);
});

/** As PBI 18's and PBI 550's Thens about what ran, a cell that crashed hasn't run its stages out. */
function settled(world: object): void {
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
}

Then(re(`the agent ran Green (\\d+) times?`), function (n: string) {
  settled(this);
  assert.equal(p550(this).greenCalls, Number(n), "the times the agent ran Green");
});

Then("no stage after Green ran", function () {
  settled(this);
  const m = mine(this);
  const later = m.tries.filter((t) => t.route === "POST /stage" && t.body.status === "started" && !["red", "green"].includes(t.body.stageId));
  assert.deepEqual(later.map((t) => t.body.stageId), [], "a stage after Green ran");
});

// ---- Thens: a lost lease, and a 503 ----

function the409(m: Mine): Try {
  const t = m.tries.find((x) => x.status === 409);
  assert.ok(t, `the cell API answered no report with 409: the cell sent ${show(m)}`);
  return t;
}

Then("the cell stops as one that lost its lease", function () {
  const c = cell(this);
  the409(mine(this));
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  assert.equal(c.result, "stopped", `the cell ended ${c.result}`);
});

Then("the cell makes no further call to the cell API", function () {
  const m = mine(this);
  const c = cell(this);
  const t = the409(m);
  const later = m.tries.slice(m.tries.indexOf(t) + 1);
  assert.deepEqual(later.map((x) => x.route), [], "the cell sent the cell API further reports");
  assert.deepEqual(c.calls.slice(t.index).map((x) => x.route), [], "the cell made further calls to the cell API");
});

Then("the item is not blocked by the cell", function () {
  const m = mine(this);
  const blocks = m.tries.filter((t) => t.route === "POST /transition" && t.body.event === "blocked");
  assert.deepEqual(blocks.map((t) => t.body.question?.body), [], "the cell blocked the item");
});

Then(re(`the cell waited 10, 20, 40 and 80 seconds between the tries`), function () {
  const m = mine(this);
  const p = m.plans.find((x) => x.first !== undefined);
  assert.ok(p, "no step answered a report with 503 the first times");
  const at = triesOf(m, p.report).map((t) => t.at);
  const waits = at.slice(1).map((x, i) => (x - at[i]) / 1000);
  assert.deepEqual(waits, [10, 20, 40, 80], `the cell waited ${JSON.stringify(waits)} seconds between the tries of ${p.report}`);
});

Then(re(`the owner is asked no question about ${REPORT}`), function (report: string) {
  const m = mine(this);
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const asked = m.tries.filter((t) => t.route === "POST /transition" && t.body.question?.kind === "needs_input");
  assert.deepEqual(asked.map((t) => t.body.question.body), [], `the owner was asked a question after ${report} was answered 503`);
});

// ---- PBI 515's shared Then ----

export const pbi806 = {
  active: (world: object) => (world as { pbi806?: Mine }).pbi806?.engine === true,
  /** The cell sent the stopped green report with ciPending on the commit while CI on it last read pending, and went on to no further stage. */
  endedOnRunningCi(world: object, label: string) {
    const m = mine(world);
    const sha = m389(world).labels.get(label);
    assert.ok(sha, `no commit was made as "${label}"`);
    const stops = m.tries.filter((t) => t.route === "POST /stage" && t.body.status === "stopped" && t.body.ciPending);
    assert.ok(stops.length > 0, `the cell didn't end its claim on running CI: it sent ${show(m)}`);
    const stop = stops.at(-1)!;
    assert.equal(stop.body.ciPending.sha, sha, `the claim ended on running CI on ${String(stop.body.ciPending.sha)}, not ${label}`);
    const reads = p550(world).reads.filter((r) => r.sha === sha && r.at <= stop.at);
    assert.ok(reads.length > 0, `the factory never read CI on ${label}`);
    assert.equal(reads.at(-1)!.status, "pending", `CI on ${label} wasn't still running when the claim ended: it last read ${reads.at(-1)!.status}`);
    const later = m.tries.slice(m.tries.indexOf(stop) + 1).filter((t) => t.route === "POST /stage" && (t.body.status === "started" || t.body.status === "passed"));
    assert.deepEqual(later.map((t) => `${t.body.stageId} ${t.body.status}`), [], "the cell went on with the run after it ended its claim on running CI");
  },
};

// ---- @db: Red's claim against the real cell API ----

Given(re(`item "([^"]+)" is InProgress at red in a cell, leased until "([^"]+)", holding the only WIP slot`), long, async function (name: string, until: string) {
  await inCell(this, name, "red", new Date(until));
  const w = (await pool().query<{ current_wip: number; running: number }>(
    "select current_wip, (select count(*)::int from item where state = 'InProgress') as running from wip_policy limit 1",
  )).rows[0];
  assert.equal(w.running, w.current_wip, `item "${name}" doesn't hold the only WIP slot: ${w.running} running under a WIP of ${w.current_wip}`);
});

/** Every report of the claim goes through the cell's HTTP client to the real cell API as `name`'s run, but a planned one. */
async function againstRealApi(world: object, name: string): Promise<void> {
  const m = mine(world);
  const c = cell(world);
  const runId = p515(world).runs.get(name);
  assert.ok(runId, `item "${name}" has no run`);
  const id = itemOf(world, name).id;
  const generation = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [id])).rows[0].g;
  const origin = p89(world).origin;
  assert.ok(origin, "the control plane isn't running");
  const t = p550(world);
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const route = `${(init?.method ?? "GET").toUpperCase()} /${url.pathname.split("/").at(-1)}`;
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw ? JSON.parse(raw) as Body : {};
    const p = planned(m, route, body);
    if (p) {
      m.tries.push({ route, body, status: p.status, at: t.t, index: c.calls.length });
      return answer(p);
    }
    const res = await fetch(input, init);
    m.tries.push({ route, body, status: res.status, at: t.t, index: c.calls.length });
    return res;
  }) as typeof fetch;
  const http = httpCellApi({ controlUrl: origin, runId, runToken: runToken(CELL_SECRET, runId, generation), generation },
    { fetch: fetcher, sleep: async () => {} });
  const fake = c.apiExtra?.stage as ((b: Body) => Promise<void>) | undefined;
  assert.ok(fake, "PBI 550's harness isn't on the run");
  const record = (route: string) => (b: Body = {}) => c.calls.push({ route, body: b, at: t.t });
  c.apiExtra = {
    ...c.apiExtra,
    async stage(b: Body) { await fake(b); await http.stage(b as never); },
    async transition(b: Body) { record("/transition")(b); await http.transition(b as never); },
    async policyResults(b: Body) { record("/policy-results")(b); await http.policyResults(b as never); },
    async pr(b: Body) { record("/pr")(b); await http.pr(b as never); },
    async release() { record("/release")(); await http.release(); },
  };
}

When(re(`Red's attempt passes at "([^"]+)"`), long, async function (at: string) {
  const name = "A";
  p550(this).t = Date.parse(at);
  cell(this).nextStage = "red";
  prepare(this);
  const p = m389(this);
  if (p.bddRun === "true") p.bddRun = "npm run bdd";
  await againstRealApi(this, name);
  await runTheCell(this);
});

Then(re(`item "([^"]+)"'s question quotes the reason "(.*)"`), long, async function (name: string, reason: string) {
  const r = (await pool().query<{ body: string }>("select body from question where item_id = $1 order by asked_at desc limit 1", [itemOf(this, name).id])).rows[0];
  assert.ok(r, `item "${name}" has no question`);
  assert.ok(quotes(r.body, reason), `item "${name}"'s question doesn't quote "${reason}" in quotation marks: ${r.body}`);
});

// ---- the cell's process ----

const ID = "482";
const BRANCH = `factory/pbi-${ID}-r1`;
const FEATURE = `features/pbi-${ID}.feature`;
const FEATURE_TEXT = `@pbi-${ID}\nFeature: Item ${ID}\n\n  @ac-1\n  Scenario: Criterion 1 holds\n    When the thing runs\n    Then it works\n`;
const PRELOAD = join(repo, "features", "fixtures", "pbi-503", "preload.ts");

/** A Cucumber Messages report of the item's scenario failing on its Then, as Red's run shows it. */
function redReport(): string {
  return [
    { pickle: { id: "p0", name: "Criterion 1 holds", tags: [{ name: `@pbi-${ID}` }, { name: "@ac-1" }],
      steps: [{ id: "s0a", type: "Action", text: "the thing runs" }, { id: "s0b", type: "Outcome", text: "it works" }] } },
    { testCase: { id: "c0", pickleId: "p0", testSteps: [{ id: "t0a", pickleStepId: "s0a" }, { id: "t0b", pickleStepId: "s0b" }] } },
    { testCaseStarted: { id: "r0", testCaseId: "c0" } },
    { testStepFinished: { testCaseStartedId: "r0", testStepId: "t0a", testStepResult: { status: "PASSED" } } },
    { testStepFinished: { testCaseStartedId: "r0", testStepId: "t0b", testStepResult: { status: "FAILED", message: "AssertionError" } } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n";
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** The practice repo's bare origin under root/github/practice/repo.git: main, and the run's branch with the locked file. */
function practiceRepo(root: string): { configSha: string; lockSha: string } {
  const work = join(root, "work");
  mkdirSync(join(work, ".factory"), { recursive: true });
  mkdirSync(join(work, "tools"));
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.name", "practice");
  git(work, "config", "user.email", "practice@example.com");
  // bdd.run is wrapped in `sh -c`, so the `--dry-run` Red adds lands in $0, and its dry run shows every step skipped.
  const run = `sh -c 'mkdir -p reports && if [ "$0" = --dry-run ]; then sed -E "s/\\"status\\":\\"[A-Z]+\\"/\\"status\\":\\"SKIPPED\\"/g" tools/report.ndjson > reports/bdd.ndjson; else cp tools/report.ndjson reports/bdd.ndjson; fi'`;
  writeFileSync(join(work, ".factory", "config.yml"), [
    "bdd:",
    `  parse: ${JSON.stringify("mkdir -p reports && cp tools/report.ndjson reports/bdd.ndjson")}`,
    `  run: ${JSON.stringify(run)}`,
    "  report: reports/bdd.ndjson",
    "commands:",
    "  test: \"true\"",
    "  lint: \"true\"",
    "command_timeout_minutes: 1",
    "",
  ].join("\n"));
  writeFileSync(join(work, ".factory", "dod.md"), "# Definition of Done\n\n- [ ] Tests pass. `run: true`\n");
  writeFileSync(join(work, "tools", "report.ndjson"), redReport());
  writeFileSync(join(work, ".gitignore"), "reports/\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "practice repo");
  const configSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "-b", BRANCH);
  mkdirSync(join(work, "features"));
  writeFileSync(join(work, FEATURE), FEATURE_TEXT);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", `specify(@pbi-${ID}): scenarios`);
  const lockSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "main");
  mkdirSync(join(root, "github", "practice"), { recursive: true });
  git(root, "clone", "-q", "--bare", work, join(root, "github", "practice", "repo.git"));
  return { configSha, lockSha };
}

async function standInApi(m: Mine, context: Body): Promise<void> {
  const p = m.proc!;
  const base = `/internal/cells/${encodeURIComponent(p.runId)}`;
  p.api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (b: Buffer) => chunks.push(b));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stand-in");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "PUT" && url.pathname.startsWith("/blob/")) {
        res.writeHead(201);
        res.end();
        return;
      }
      if (!url.pathname.startsWith(base)) return json(404, { error: "no such run" });
      if (req.headers.authorization !== `Bearer ${p.runToken}`) return json(401, { error: "the run token isn't this run's" });
      const route = `${req.method} ${url.pathname.slice(base.length)}`;
      let body: Body = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      } catch {
        // Recorded as empty.
      }
      const plan = planned(m, route, body);
      m.tries.push({ route, body, status: plan?.status ?? 200, at: Date.now(), index: 0 });
      if (plan) {
        res.writeHead(plan.status, { "content-type": plan.type });
        res.end(plan.text);
        return;
      }
      switch (route) {
        case "POST /lease": return json(200, { stop: false });
        case "GET /context": return json(200, context);
        case "POST /github-token": return json(200, { token: "practice-token" });
        case "GET /checks": return json(200, { status: "success", failedChecks: [] });
        case "GET /pending-checks": return json(200, { checks: [] });
        case "GET /ci-checks": return json(200, { checks: null });
        // PBI 838: the PR review round reads its PR's title and body before it briefs the reviewer.
        case "GET /pr-text": return json(200, { title: "A practice PR", body: "Refs #1" });
        case "POST /upload-url": return json(200, { url: `http://${req.headers.host}/blob/${randomUUID()}` });
        case "POST /stage": case "POST /transition": case "POST /policy-results": case "POST /pr": case "POST /release": case "POST /sop-move":
          return json(200, {});
        default: return json(404, { error: `no route ${route}` });
      }
    });
  });
  await new Promise<void>((r) => p.api!.listen(0, "127.0.0.1", () => r()));
  const addr = p.api.address();
  assert.ok(addr && typeof addr === "object");
  p.port = addr.port;
}

After(async function () {
  const p = (this as { pbi806?: Mine }).pbi806?.proc;
  if (!p) return;
  if (p.child && p.exitCode === undefined) signalGroup(p.child, "SIGKILL");
  await new Promise<void>((r) => (p.api ? p.api.close(() => r()) : r()));
  rmSync(p.root, { recursive: true, force: true });
});

When("the cell's process runs", slow, async function () {
  const m = mine(this);
  const root = mkdtempSync(join(tmpdir(), "pbi806-"));
  m.proc = { root, runId: randomUUID(), runToken: randomBytes(16).toString("hex"), lines: [] };
  const p = m.proc;
  const { configSha, lockSha } = practiceRepo(root);
  const sopVersion = loadSop(readFileSync(join(repo, "sop", "default.yml"), "utf8")).version;
  await standInApi(m, {
    externalId: ID, title: `Item ${ID}`, acceptanceCriteria: ["Criterion 1 holds"], nextStage: "red",
    decision: null, lockSha, lockedFiles: [FEATURE], prNumber: null,
    repo: "practice/repo", base: "main", branch: BRANCH, configSha, sopVersion,
    dodVerdicts: [], dodCheckedSha: null, effort: "medium", scenarioNotes: [], trustedComments: [], trustedBot: null, trustedLogins: ["owner"],
    stageAttempts: { understand: 1, specify: 1 },
  });
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    CONTROL_URL: `http://127.0.0.1:${p.port}`, RUN_ID: p.runId, RUN_TOKEN: p.runToken, GENERATION: "1", ITEM_ID: randomUUID(), RESUME_FROM: "red",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(root, "github")).href}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "*",
    PBI503_HOLD: "", PBI503_AGENT: "", PBI503_PIDS: "", PBI503_REVIEWS: "0",
  };
  const child = spawn(process.execPath, ["--import", pathToFileURL(PRELOAD).href, "src/cell/main.ts"], { cwd: repo, env, detached: GROUPS, stdio: ["ignore", "pipe", "pipe"] });
  p.child = child;
  createInterface({ input: child.stdout! }).on("line", (l) => p.lines.push(l));
  createInterface({ input: child.stderr! }).on("line", (l) => p.lines.push(l));
  p.exited = new Promise<void>((r) => child.on("close", (code) => { p.exitCode = code; r(); }));
  const limit = new Promise<void>((r) => setTimeout(r, 180_000).unref());
  await Promise.race([p.exited, limit]);
});

function proc(world: object) {
  const p = mine(world).proc;
  assert.ok(p, "the cell's process didn't run");
  assert.ok(p.exitCode !== undefined, `the cell's process hasn't exited: its log ends ${JSON.stringify(p.lines.slice(-20))}`);
  return p;
}

const tail = (lines: string[]) => lines.slice(-30).join("\n");

Then("the cell's process exits with a non-zero code", function () {
  const p = proc(this);
  assert.ok(p.exitCode !== null && p.exitCode !== 0, `the cell's process exited with ${p.exitCode}; its log ends:\n${tail(p.lines)}`);
});

const STACK = /^\s*at .*:\d+:\d+\)?\s*$/;
const UNCAUGHT = /uncaught|unhandled ?rejection|triggerUncaughtException/i;

Then("the cell's process raised no unhandled exception", function () {
  const p = proc(this);
  const bad = p.lines.filter((l) => STACK.test(l) || UNCAUGHT.test(l));
  assert.deepEqual(bad.slice(0, 10), [], `the cell's process raised an exception that reached its top level; its log ends:\n${tail(p.lines)}`);
});

function refusals(world: object): string[] {
  const p = proc(world);
  return p.lines.filter((l) => l.includes(p.runId) && /\b(GET|POST) \/[a-z-]+/.test(l) && /(^|\D)4\d\d(\D|$)/.test(l) && /["“][^"”]*["”]/.test(l));
}

Then(re(`the log has a refusal line naming the route "([^"]+)", item (\\d+)'s run id, the status (\\d+) and the reason "(.*)"`),
  function (route: string, _item: string, status: string, reason: string) {
    const lines = refusals(this);
    const hit = lines.find((l) => l.includes(route) && new RegExp(`(^|\\D)${status}(\\D|$)`).test(l) && quotes(l, reason));
    assert.ok(hit, `the log has no refusal line naming ${route}, the run id, ${status} and "${reason}": its refusal lines are ${JSON.stringify(lines)}; its log ends:\n${tail(proc(this).lines)}`);
  });

Then("the log has exactly {int} refusal lines", function (n: number) {
  const lines = refusals(this);
  assert.equal(lines.length, n, `the log has ${lines.length} refusal lines: ${JSON.stringify(lines)}`);
});

// ---- the client alone ----

Given(re(`the cell API answers "((?:GET|POST) /[a-z-]+)" with (\\d+) and the reason "(.*)"`), function (route: string, status: string, reason: string) {
  mine(this).client = { route, status: Number(status), reason, sent: 0, error: null };
});

const SENDS: Record<string, (api: ReturnType<typeof httpCellApi>) => Promise<unknown>> = {
  "stage report": (api) => api.stage({ stageId: "red", attempt: 1, status: "passed", model: "claude-opus-5-5", effort: "medium", tokensIn: 10, tokensOut: 5, costUsd: 0.5 }),
  "transition": (api) => api.transition({ event: "blocked", question: { kind: "needs_input", body: "Why?" } }),
  "Definition of Done verdicts": (api) => api.policyResults({ file: "dod", source: "repo", stageId: "green", attempt: 1, checkedSha: "c0ffee1", verdicts: [] }),
  "PR it opened": (api) => api.pr({ prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" }),
  "release of its claim": (api) => api.release(),
  "SOP move": (api) => api.moveSop({ from: "0.1.0", to: "0.2.0" }),
};

When(re(`the cell API client sends the (${Object.keys(SENDS).join("|")})`), async function (report: string) {
  const c = mine(this).client;
  assert.ok(c, "no step said how the cell API answers");
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const route = `${(init?.method ?? "GET").toUpperCase()} /${url.pathname.split("/").at(-1)}`;
    if (route !== c.route) return ok();
    c.sent++;
    return new Response(reasonBody(c.reason), { status: c.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const api = httpCellApi({ controlUrl: "http://cell-api.test", runId: "run-482", runToken: "run-token", generation: 1 }, { fetch: fetcher, sleep: async () => {} });
  try {
    await SENDS[report](api);
  } catch (e) {
    c.error = e;
  }
});

Then(re(`the client sent it (\\d+) times?`), function (n: string) {
  const c = mine(this).client!;
  assert.equal(c.sent, Number(n), `the client sent ${c.route} ${c.sent} time(s)`);
});

Then(re(`the shared rejected-report handler got the route "([^"]+)", the status (\\d+) and the reason "(.*)"`), function (route: string, status: string, reason: string) {
  const e = mine(this).client?.error;
  assert.ok(e instanceof Rejected, `the ${route} answered ${status} didn't go through the shared rejected-report handler: the client ${e ? `threw ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}` : "threw nothing"}`);
  assert.deepEqual({ route: e.route, status: e.status, why: e.why }, { route, status: Number(status), why: reason });
});

// ---- the unit suite ----

const CLIENT = join(repo, "src", "cell", "api-client.ts");
const SUITE = join(repo, "src", "cell", "api-client.test.ts");

/** `text` with its relative imports pointed at `from`'s directory, but `./api-client.ts`, which stays the copy's own. */
function pointBack(text: string, from: string): string {
  return text.replace(/(from\s+|import\s*\(\s*)"(\.\.?\/[^"]+)"/g, (all, lead: string, spec: string) =>
    spec === "./api-client.ts" ? all : `${lead}"${pathToFileURL(resolve(dirname(from), spec)).href}"`);
}

// The wrapper's transition makes its own fetch, and a 4xx but 409 is a plain Error, not the shared handler's.
const OWN_TRANSITION = `
export function httpCellApi(cfg, deps = {}) {
  const api = ownHttpCellApi(cfg, deps);
  const doFetch = deps.fetch ?? globalThis.fetch;
  const url = \`\${cfg.controlUrl.replace(/\\/$/, "")}/internal/cells/\${encodeURIComponent(cfg.runId)}/transition\`;
  return {
    ...api,
    transition: async (b) => {
      const res = await doFetch(url, { method: "POST", headers: { authorization: \`Bearer \${cfg.runToken}\`, "content-type": "application/json" }, body: JSON.stringify(b) });
      if (res.status === 409) throw new LeaseLost("POST /transition: the lease generation moved on");
      if (!res.ok) throw new Error(\`POST /transition: \${res.status} \${await res.text()}\`);
    },
  };
}
`;

Given("a copy of the cell API client whose transition handles a 4xx answer on its own, not through the shared rejected-report handler", function () {
  const dir = mkdtempSync(join(tmpdir(), "pbi806-client-"));
  const client = pointBack(readFileSync(CLIENT, "utf8"), CLIENT);
  assert.ok(/export function httpCellApi\(/.test(client), "the cell API client has no httpCellApi function to wrap");
  writeFileSync(join(dir, "api-client.ts"), client.replace(/export function httpCellApi\(/, "function ownHttpCellApi(") + OWN_TRANSITION);
  writeFileSync(join(dir, "api-client.test.ts"), pointBack(readFileSync(SUITE, "utf8"), SUITE));
  mine(this).copy = dir;
});

After(function () {
  const dir = (this as { pbi806?: Mine }).pbi806?.copy;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function runSuite(world: object, file: string): void {
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { cwd: repo, encoding: "utf8", timeout: 120_000 });
  mine(world).suite = { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

When("the unit suite runs against that copy", { timeout: 150_000 }, function () {
  const dir = mine(this).copy;
  assert.ok(dir, "no copy of the cell API client was made");
  runSuite(this, join(dir, "api-client.test.ts"));
});

When("the unit suite runs against the cell API client", { timeout: 150_000 }, function () {
  runSuite(this, SUITE);
});

type Result = { ok: boolean; name: string };

function results(world: object): Result[] {
  const s = mine(world).suite;
  assert.ok(s, "the unit suite didn't run");
  return [...s.out.matchAll(/^\s*(ok|not ok) \d+ - (.*)$/gm)].map((x) => ({ ok: x[1] === "ok", name: x[2] }));
}

Then("a test fails", function () {
  const failed = results(this).filter((r) => !r.ok);
  assert.ok(failed.length > 0, `no test failed: the suite ran ${JSON.stringify(results(this).map((r) => r.name))}`);
});

Then("the failing test names the transition", function () {
  const failed = results(this).filter((r) => !r.ok);
  assert.ok(failed.some((r) => /\btransition\b/.test(r.name)), `no failing test names the transition: the failing tests are ${JSON.stringify(failed.map((r) => r.name))}`);
});

Then("every test of the shared rejected-report handler passes", function () {
  const mineTests = results(this).filter((r) => r.name.includes("rejected-report handler"));
  assert.ok(mineTests.length > 0, `the suite has no test of the shared rejected-report handler: it ran ${JSON.stringify(results(this).map((r) => r.name))}`);
  assert.deepEqual(mineTests.filter((r) => !r.ok).map((r) => r.name), [], "a test of the shared rejected-report handler failed");
});

Then("the suite has a test answering each report method with a 4xx", function () {
  const names = results(this).map((r) => r.name);
  const missing = ["stage", "transition", "policyResults", "pr", "release", "moveSop"].filter((method) =>
    !names.some((n) => new RegExp(`\\b${method}\\b`).test(n) && /(^|\D)(4\d\d|4xx)(\D|$)/.test(n)));
  assert.deepEqual(missing, [], `the suite has no test answering these report methods with a 4xx: it ran ${JSON.stringify(names)}`);
});
