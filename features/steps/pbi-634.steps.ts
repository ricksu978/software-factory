// Step definitions for features/pbi-634-push-failure-ends-claim.feature.
//
// Item 482 is a real item in PBI 4's shared test database: InProgress, claimed at lease generation 1 by cell-482, its
// run at the scenario's stage with the stages before it passed. The control plane's own cell API, cellApi, serves it on
// that database, on the scenario's clock. The cell is PBI 18's harness, the engine in a real temporary git repo cloned
// from a bare origin that stands in for GitHub, with a scripted agent, run by PBI 18's "the cell runs". Here it talks to
// that cell API through its real HTTP client, httpCellApi, and pushes with its real git, shellGit:
// - "the run's branch moved on" puts a commit someone else pushed on the run's branch on the origin, after the cell
//   cloned it, so the cell's push is a real non-fast-forward push the origin rejects.
// - "declined by a rule on GitHub's side" gives the origin a pre-receive hook that declines every push, as GitHub's
//   repository rules do.
// - "every git push the cell runs fails because ..." is PBI 259's step. Its plan for the push is run by PBI 259's
//   scripted git runner, which fails the push as git does on that fault without running it.
// - the clock: the cell API's `now`, the HTTP client's and git's waits between tries and the engine's clock all read
//   one clock, which a wait moves on at once, so the retries' minutes take none. "N minutes pass" moves it too.
//
// "The failed report" is the cell's /stage report of the attempt as failed, which the cell API answered 200. Its time is
// the wall clock's when that answer reached the cell, and "within 5 seconds" is measured from it on the wall clock.
//
// "The item's history" is its event rows. A claim ends with a `transition` event whose payload is `from` InProgress. One
// that ends it "because <stage>'s attempt <n> failed" carries that attempt in its payload as `stageId`, `attempt` and
// `status: "failed"`, with the attempt's `message`, as a ci_pending move carries its attempt (PBI 515). A lease that ran
// out ends it with the event lease_expired (PBI 239).
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { floor } from "../../src/api/reads.ts";
import { httpCellApi } from "../../src/cell/api-client.ts";
import type { GitExec } from "../../src/cell/git.ts";
import { loadSop, stageAfter } from "../../src/config/sop.ts";
import { cellApi, runToken } from "../../src/control/cell-api.ts";
import { withTx } from "../../src/store/db.ts";
import { expireLeases, LEASE_RAN_OUT } from "../../src/store/items.ts";
import { serveCells } from "./pbi-140.steps.ts";
import { runTheCell, setUp, type Ctx as Pbi18 } from "./pbi-18.steps.ts";
import { ctx as p259, fakeGitExec } from "./pbi-259.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { CELL_SECRET } from "./pbi-89.steps.ts";

const run = promisify(execFile);
const REPO = "acme/app";
const BRANCH = "factory/pbi-482-r1";
const CELL = "cell-482";
const SOP_TEXT = readFileSync(join(process.cwd(), "sop", "default.yml"), "utf8");
const WITHIN_MS = 5_000;

const REJECTED = /\brejected\b/i;
const DECLINED = /\bdeclined\b/i;
const NETWORK = /network or GitHub error/i;
/** Words that say a cell's lease ran out, in a message or an event. */
const LEASE_OUT = /lease_expired|\blease\b[^"]*\b(ran out|run out|runs out|running out|expired)\b/i;

type Report = { body: Record<string, any>; status: number; wall: number; seq: number };
type Push = { seq: number; ok: boolean };
type Event = { kind: string; payload: Record<string, any>; at: Date };

type Ctx = {
  /** The scenario's clock, in milliseconds. */
  t: number;
  seq: number;
  itemId?: string;
  runId?: string;
  stage?: string;
  server?: Server;
  reports: Report[];
  pushes: Push[];
  /** Once a push fails, the cell API stops answering the cell. */
  downAfterPush: boolean;
  down: boolean;
};

function ctx(world: object): Ctx {
  const w = world as { pbi634?: Ctx };
  w.pbi634 ??= { t: Date.now(), seq: 0, reports: [], pushes: [], downAfterPush: false, down: false };
  return w.pbi634;
}

function cell(world: object): Pbi18 {
  const c = (world as { pbi18?: Pbi18 }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const pool = () => need().pool;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Before({ tags: "@pbi-634 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
});

After({ tags: "@pbi-634" }, async function () {
  const s = (this as { pbi634?: Ctx }).pbi634?.server;
  if (!s) return;
  s.closeAllConnections();
  await new Promise<void>((r) => s.close(() => r()));
});

// ---- the item, its claim and the cell API ----

/** Item 482, InProgress and claimed by cell-482 until `minutes` from now, with its run at `stage`. */
async function claimedItem(world: object, stage: string, minutes: number): Promise<void> {
  const c = ctx(world);
  const p = pool();
  const sop = loadSop(SOP_TEXT);
  const source = await p.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  const repo = await p.query<{ id: string }>("insert into repo (host_adapter, url) values ('github', $1) returning id", [`https://github.com/${REPO}`]);
  const item = await p.query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, lease_generation, lease_owner, lease_expires)
     values ($1, '482', 'Item 482', 'InProgress', 1, $2, $3) returning id`,
    [source.rows[0].id, CELL, new Date(c.t + minutes * 60_000)]);
  c.itemId = item.rows[0].id;
  const r = await p.query<{ id: string }>(
    `insert into run (item_id, next_stage, execution_name, branch, repo_id, config_sha, sop_version, pr_number)
     values ($1, $2, $3, $4, $5, 'c0ffee', $6, $7) returning id`,
    [c.itemId, stage, CELL, BRANCH, repo.rows[0].id, sop.version, stage === "address" ? 7 : null]);
  c.runId = r.rows[0].id;
  c.stage = stage;
  // The stages before this one passed, an hour ago, five minutes apart.
  const before = sop.stages.map((s) => String(s.id)).slice(0, sop.stages.findIndex((s) => s.id === stage));
  for (const [i, id] of before.entries()) {
    const at = c.t - 60 * 60_000 + i * 5 * 60_000;
    await p.query("insert into stage_run (run_id, stage_id, attempt, status, model, effort, started_at, ended_at) values ($1, $2, 1, 'passed', 'claude-opus-5-5', 'medium', $3, $4)",
      [c.runId, id, new Date(at), new Date(at + 4 * 60_000)]);
  }
  // PBI 239's Thens about an attempt read the run from its own context.
  (world as { pbi239?: unknown }).pbi239 = { clock: new Date(c.t), restore: [], ended: new Map(), runId: c.runId };
}

/** The control plane's cell API on the shared database, on the scenario's clock. */
async function serve(world: object): Promise<string> {
  const c = ctx(world);
  if (!c.server) {
    const sop = loadSop(SOP_TEXT);
    const repoHost = {
      readFile: async () => null,
      cellToken: async () => ({ token: "ghs_fake", expiresAt: new Date(c.t + 3_600_000).toISOString() }),
    };
    c.server = await serveCells(cellApi({
      pool: pool(), secret: CELL_SECRET, repoHost: repoHost as never, backlogFor: () => ({}) as never,
      stageAfter: (_version, stageId) => stageAfter(sop, stageId), uploadUrl: async (path) => `http://blob.test/${path}`,
      gateway: { upstream: "http://model.test", ownerToken: () => "unused" }, webToolsOf: () => [],
      now: () => new Date(c.t),
    }));
  }
  return `http://127.0.0.1:${(c.server.address() as AddressInfo).port}`;
}

function refused(): Error {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7401"), { code: "ECONNREFUSED", errno: -111, syscall: "connect" });
  return new TypeError("fetch failed", { cause });
}

/** The cell's fetch: the real one to the cell API, which it logs, and a stand-in blob store for uploads. */
function cellFetch(c: Ctx, r: Pbi18): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "blob.test") return new Response(null, { status: 201 });
    if (c.down) throw refused();
    const route = "/" + url.pathname.split("/").at(-1);
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, any> : {};
    const res = await fetch(input, init);
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      r.calls.push({ route, body, at: c.t });
      if (route === "/stage") {
        c.reports.push({ body, status: res.status, wall: Date.now(), seq: c.seq++ });
        if (res.status === 200 && body.status === "started") r.stage = body.stageId;
      }
    }
    return res;
  }) as typeof fetch;
}

/** The cell's git: real git against the origin, or PBI 259's scripted faults when a step planned them. Pushes are logged. */
function cellGit(world: object, c: Ctx): GitExec {
  const real: GitExec = (args, opts) => run("git", args, { cwd: opts.cwd, timeout: opts.timeout, signal: opts.signal, maxBuffer: 64 * 1024 * 1024 });
  return async (args, opts) => {
    const planned = (world as { pbi259?: unknown }).pbi259 !== undefined;
    const exec = planned ? fakeGitExec(p259(world)) : real;
    if (args[0] !== "push") return exec(args, opts);
    const push: Push = { seq: c.seq++, ok: false };
    c.pushes.push(push);
    try {
      const out = await exec(args, opts);
      push.ok = true;
      return out;
    } catch (e) {
      if (c.downAfterPush) c.down = true;
      throw e;
    }
  };
}

Given("a run for item {int} at {word}, claimed by a cell whose lease runs for another {int} minutes", long, async function (_item: number, stage: string, minutes: number) {
  const c = ctx(this);
  const r = setUp(this, stage, true);
  // Address has a trusted reviewer's comment to fix, so it changes the code and pushes.
  if (stage === "address") r.trusted.push({ author: "owner", body: "Please say what the app does." });
  await claimedItem(this, stage, minutes);
  const base = await serve(this);
  const clock = {
    now: () => new Date(c.t),
    sleep: async (ms: number) => {
      c.t += Math.max(0, ms);
      await new Promise((res) => setImmediate(res));
    },
  };
  r.api = httpCellApi({ controlUrl: base, runId: c.runId!, runToken: runToken(CELL_SECRET, c.runId!, 1), generation: 1 },
    { fetch: cellFetch(c, r), sleep: clock.sleep });
  r.gitDeps = { exec: cellGit(this, c), sleep: clock.sleep };
  r.now = clock.now;
  r.sleep = clock.sleep;
});

// ---- Given: the push ----

/** Someone else's commit on the run's branch on the origin, pushed after the cell cloned it. */
function branchMovesOn(world: object) {
  const r = cell(world);
  const seed = join(r.root, "seed");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: seed, encoding: "utf8" }).trim();
  git("checkout", "-q", BRANCH);
  writeFileSync(join(seed, "someone-else.txt"), "a commit pushed after the cell cloned the branch\n");
  git("add", "-A");
  git("commit", "-q", "-m", "someone else's commit");
  git("push", "-q", "origin", BRANCH);
}

Given("the cell's git push is rejected because the run's branch moved on", function () {
  branchMovesOn(this);
});

Given("the cell's git push at {word} is rejected because the run's branch moved on", function (_stage: string) {
  branchMovesOn(this);
});

Given("the cell's git push is declined by a rule on GitHub's side of the repo", function () {
  const r = cell(this);
  const hook = join(r.origin, "hooks", "pre-receive");
  writeFileSync(hook, [
    "#!/bin/sh",
    `echo "error: GH013: Repository rule violations found for refs/heads/${BRANCH}." >&2`,
    "echo \"- Commits must have verified signatures.\" >&2",
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(hook, 0o755);
});

// PBI 259's cell checks its lease before each try of a push, which renews it. Nothing here changes that.
Given("the cell renews its lease while it retries the push", function () {
  assert.ok(ctx(this).runId, "no run was set up");
});

Given("the cell API stops answering the cell before it reports green's attempt {int}", function (_n: number) {
  ctx(this).downAfterPush = true;
});

Given("the cell has run, and item {int}'s claim ended on green's failed attempt {int}", { timeout: 60_000 }, async function (_item: number, _n: number) {
  await runTheCell(this);
});

Given("{word}'s attempt {int} is started and the cell never reports again", long, async function (stage: string, n: number) {
  const c = ctx(this);
  await pool().query("insert into stage_run (run_id, stage_id, attempt, status, model, effort, started_at) values ($1, $2, $3, 'started', 'claude-opus-5-5', 'medium', $4)",
    [c.runId, stage, n, new Date(c.t - 60_000)]);
});

// ---- When ----

async function sweep(world: object, minutes: number) {
  const c = ctx(world);
  c.t += minutes * 60_000;
  await withTx(pool(), (cl) => expireLeases(cl, new Date(c.t)));
}

When(/^(\d+) minutes? pass(?:es)? and the expiry sweep runs$/, long, async function (m: string) {
  await sweep(this, Number(m));
});

When("the cell runs, and {int} minutes pass and the expiry sweep runs", long, async function (m: number) {
  await runTheCell(this);
  await sweep(this, m);
});

// ---- reading ----

type Attempt = { attempt: number; status: string; message: string | null };

/** The stage's attempt `n`, or its latest when `n` is undefined. */
async function attemptOf(world: object, stage: string, n?: number): Promise<Attempt> {
  const c = ctx(world);
  const r = await pool().query<Attempt>(
    `select attempt, status, message from stage_run where run_id = $1 and stage_id = $2 ${n === undefined ? "" : "and attempt = $3"}
     order by attempt desc limit 1`, n === undefined ? [c.runId, stage] : [c.runId, stage, n]);
  assert.ok(r.rowCount, `the run has no ${stage} attempt${n === undefined ? "" : ` ${n}`}`);
  return r.rows[0];
}

async function stateOf(world: object): Promise<{ state: string; lease_owner: string | null; lease_expires: Date | null }> {
  return (await pool().query("select state, lease_owner, lease_expires from item where id = $1", [ctx(world).itemId])).rows[0];
}

async function history(world: object): Promise<Event[]> {
  return (await pool().query<Event>("select kind, payload, at from event where item_id = $1 order by at, id", [ctx(world).itemId])).rows;
}

/** The events that ended a claim: each a move out of InProgress. */
const claimEnds = (events: Event[]) => events.filter((e) => e.kind === "transition" && e.payload?.from === "InProgress");

const show = (events: Event[]) => JSON.stringify(events.map((e) => ({ kind: e.kind, ...e.payload })));

/** The cell's failed report of the stage's attempt that the cell API took, or of its latest failed attempt. */
function failedReport(world: object, stage?: string, n?: number): Report {
  const c = ctx(world);
  const r = c.reports.filter((x) => x.status === 200 && x.body.status === "failed"
    && (stage === undefined || x.body.stageId === stage) && (n === undefined || x.body.attempt === n)).at(-1);
  assert.ok(r, `the cell API took no failed report${stage ? ` of ${stage}'s attempt${n === undefined ? "" : ` ${n}`}` : ""}; the cell ended ${cell(world).result ?? `with ${String(cell(world).error)}`}`);
  return r;
}

/** Polls `check` until it holds or `by` passes on the wall clock, and returns its last answer. */
async function until<T>(by: number, read: () => Promise<T>, check: (v: T) => boolean): Promise<T> {
  for (;;) {
    const v = await read();
    if (check(v) || Date.now() > by) return v;
    await sleep(100);
  }
}

/** An optional attempt number a regex step matched, or undefined when the step names none. */
const nth = (n: string | null | undefined) => (n === undefined || n === null || n === "" ? undefined : Number(n));

const SAYS: Record<string, RegExp> = {
  "was rejected": REJECTED,
  "was declined": DECLINED,
  "failed on a network or GitHub error": NETWORK,
};

// ---- Then: the attempt ----

Then(/^([\w-]+)'s attempt(?: (\d+))? is recorded as failed, with a message saying the push (was rejected|was declined|failed on a network or GitHub error)$/, long,
  async function (stage: string, n: string | null | undefined, says: string) {
    const a = await attemptOf(this, stage, nth(n));
    assert.equal(a.status, "failed", `${stage}'s attempt ${a.attempt} is recorded as ${a.status}`);
    assert.match(a.message ?? "", SAYS[says], `${stage}'s attempt ${a.attempt}'s message doesn't say the push ${says}: ${a.message}`);
  });

Then("green's attempt {int} is still recorded as failed, with its message saying the push was rejected", long, async function (n: number) {
  const a = await attemptOf(this, "green", n);
  assert.equal(a.status, "failed", `green's attempt ${n} is recorded as ${a.status}`);
  assert.match(a.message ?? "", REJECTED, `green's attempt ${n}'s message doesn't say the push was rejected: ${a.message}`);
});

Then("green's attempt {int} is still recorded as started", long, async function (n: number) {
  const a = await attemptOf(this, "green", n);
  assert.equal(a.status, "started", `green's attempt ${n} is recorded as ${a.status}`);
});

Then("the cell ran git push at least {int} times before {word}'s attempt {int} ended", function (times: number, stage: string, n: number) {
  const c = ctx(this);
  const report = failedReport(this, stage, n);
  const before = c.pushes.filter((p) => p.seq < report.seq).length;
  assert.ok(before >= times, `the cell ran git push ${before} times before ${stage}'s attempt ${n} ended`);
});

// ---- Then: the claim ----

Then("within 5 seconds of that failed report, item {int} is no longer InProgress", long, async function (_item: number) {
  const report = failedReport(this);
  const s = await until(report.wall + WITHIN_MS, () => stateOf(this), (x) => x.state !== "InProgress");
  assert.notEqual(s.state, "InProgress",
    `item 482 was still InProgress ${((Date.now() - report.wall) / 1000).toFixed(1)}s after the cell's failed report of ${report.body.stageId}'s attempt ${report.body.attempt}`);
});

Then("within 5 seconds of {word}'s failed report, no cell holds a lease on item {int}", long, async function (stage: string, _item: number) {
  const c = ctx(this);
  const report = failedReport(this, stage);
  const held = (x: { lease_owner: string | null; lease_expires: Date | null }) => x.lease_owner !== null || (x.lease_expires !== null && x.lease_expires.getTime() > c.t);
  const s = await until(report.wall + WITHIN_MS, () => stateOf(this), (x) => !held(x));
  assert.ok(!held(s), `${s.lease_owner ?? "a cell"} still holds a lease on item 482, until ${s.lease_expires?.toISOString()}, `
    + `${((Date.now() - report.wall) / 1000).toFixed(1)}s after the cell's failed report`);
});

Then("Floor doesn't count item {int} as running", long, async function (_item: number) {
  const c = ctx(this);
  const f = await floor(pool());
  const row = f.productionLine.find((x: { id: string }) => x.id === c.itemId) as { state?: string } | undefined;
  assert.notEqual(row?.state, "InProgress", "Floor's Production Line shows item 482 in progress");
  // The count Floor's restart and drain notices give of cells still running.
  const live = await pool().query("select 1 from item where id = $1 and state = 'InProgress' and lease_expires > now()", [c.itemId]);
  assert.equal(live.rowCount, 0, "Floor counts item 482 among the cells still running");
});

Then("item {int} is in state {string}", long, async function (_item: number, state: string) {
  assert.equal((await stateOf(this)).state, state);
});

Then("item {int} is still InProgress", long, async function (_item: number) {
  assert.equal((await stateOf(this)).state, "InProgress");
});

// ---- Then: the history ----

/** The event that ended the claim because the stage's attempt failed: the last claim end, which must name it. */
async function endedOnFailure(world: object, stage: string, n?: number): Promise<Event> {
  const events = await history(world);
  const ends = claimEnds(events);
  const last = ends.at(-1);
  assert.ok(last, `item 482's history holds no entry ending its claim: ${show(events)}`);
  const a = await attemptOf(world, stage, n);
  const what = `${stage}'s attempt ${a.attempt}`;
  assert.notEqual(last.payload.event, "lease_expired", `item 482's claim ended because its lease ran out, not because ${what} failed: ${show(ends)}`);
  assert.deepEqual({ stageId: last.payload.stageId, attempt: last.payload.attempt, status: last.payload.status },
    { stageId: stage, attempt: a.attempt, status: "failed" }, `item 482's claim didn't end on ${what} failing: ${show(ends)}`);
  return last;
}

Then(/^item (\d+)'s history says its claim ended because ([\w-]+)'s attempt(?: (\d+))? failed$/, long, async function (_item: string, stage: string, n?: string | null) {
  await endedOnFailure(this, stage, nth(n));
});

Then(/^that history entry carries green's attempt (\d+) message saying the push (was rejected|failed on a network or GitHub error)$/, long, async function (n: string, says: string) {
  const e = await endedOnFailure(this, "green", Number(n));
  const a = await attemptOf(this, "green", Number(n));
  assert.equal(e.payload.message, a.message, "the history entry doesn't carry the attempt's message");
  assert.match(String(e.payload.message ?? ""), SAYS[says]);
});

Then("item {int}'s history says nothing about a lease running out", long, async function (_item: number) {
  const events = await history(this);
  const said = events.filter((e) => e.payload?.event === "lease_expired" || LEASE_OUT.test(JSON.stringify(e.payload ?? {})) || JSON.stringify(e.payload ?? {}).includes(LEASE_RAN_OUT));
  assert.deepEqual(said.map((e) => ({ kind: e.kind, ...e.payload })), [], "item 482's history says its lease ran out");
});

Then("item {int}'s history holds exactly one entry ending that claim, the one for green's failed attempt {int}", long, async function (_item: number, n: number) {
  const events = await history(this);
  const ends = claimEnds(events);
  assert.equal(ends.length, 1, `item 482's history holds ${ends.length} entries ending its claim: ${show(ends)}`);
  await endedOnFailure(this, "green", n);
});

Then("item {int}'s history says its claim ended because the cell's lease ran out", long, async function (_item: number) {
  const events = await history(this);
  const last = claimEnds(events).at(-1);
  assert.ok(last, `item 482's history holds no entry ending its claim: ${show(events)}`);
  assert.equal(last.payload.event, "lease_expired", `item 482's claim ended by ${last.payload.event}: ${show([last])}`);
});
