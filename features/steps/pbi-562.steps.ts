// Step definitions for features/pbi-562-red-main-drains-to-bug-item.feature. Its BeforeStep and AfterStep also run
// for #735's scenarios, so a standing break there links the bug item a later step sets up. All its hooks run for
// #1058's scenarios, which build on this harness.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, and
// builds on the harnesses of the features it reuses steps from:
// - Queued items are PBI 265's, on PBI 89's board, which PBI 105's `item "C" is Queued` sets up here through `itemIs`.
//   PBI 320's final-stage items, PBI 378's "bug" label and PBI 265's answered items are theirs too.
// - Running items are PBI 17's, and the scheduler is PBI 17's tick, with its recording launcher and PBI 177's "ticks
//   again". Its board is PBI 89's, except that the items PBI 17's steps seed go to a board of their own, which the
//   poller never reads, so no poll turns a running item into a new one. Its repo host is PBI 89's.
// - A cell's renewal goes through the real cell API, through PBI 140's "cell <x> renews its lease", and PBI 140's and
//   PBI 301's Thens read the answers. A cell that runs a stage to the end is the real cell engine with PBI 18's scripted
//   agent, through PBI 301's runAsCell, whose lease, stage and release calls go to the real cell API.
// - "The poller" is PBI 12's poller harness on PBI 89's board and repo host, and each poll also runs the scheduler's
//   CI check on merged items, pollMergedCi, as PBI 255's scenarios do. Main's commits and CI are PBI 255's: the fake
//   repo host's "acme/widgets@main" line, and each commit's check runs.
//
// The contract these steps set up, which the code reads:
// - A break is a row of `main_break` for "acme/widgets" and "main", charged to item 480's merge commit, as PBI 255
//   records it. It stands while `cleared_at` is null. Its bug item is the item in `bug_item_id`. A break whose bug item
//   isn't filed yet has no `bug_external_id` and no `bug_item_id`, and the board refuses to file one.
// - A bug item that a scenario files, and never sets up itself, waits in Eligible for the readiness gate.
// - A cell at Open PR that the renewal tells to stop wraps up as the engine does (PBI 140): it commits what the agent
//   left as "work in progress, stopped", pushes it to the run's branch and reports its open attempt stopped. A cell
//   told to carry on does none of that. This harness plays that part of the cell, so what the control plane answers
//   and does with the report is what's tested.
// - A cell ends its claim by asking a person a question, so its item leaves InProgress and waits in NeedsInput.
import { After, AfterStep, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { fakeBacklog } from "../../src/adapters/fake.ts";
import type { CheckRun } from "../../src/adapters/types.ts";
import { pollMergedCi } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { appendEvent } from "../../src/store/events.ts";
import { setOverride } from "../../src/store/overrides.ts";
import { ctx as pollCtx } from "./pbi-12.steps.ts";
import { attemptStatus, call, cellRun, ctx as p140, newCellContext } from "./pbi-140.steps.ts";
import { ctx as p17, newItem as runningItem } from "./pbi-17.steps.ts";
import { runTheCell, setUp, type Ctx as Pbi18 } from "./pbi-18.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { ctx as p265, inState, newItem, user } from "./pbi-265.steps.ts";
import { ctx as p301, ranStage, runAsCell } from "./pbi-301.steps.ts";
import { finalStage } from "./pbi-320.steps.ts";
import { carriesBug } from "./pbi-378.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "acme/widgets";
const REPO_URL = `https://github.com/${REPO}`;
const MAIN = "main";
/** The repo PBI 265's and PBI 320's items are in, and the one PBI 17's steps name. */
const OTHER_REPOS = ["octo/repo", "ricksu978/software-factory"];
const EVERY_CHECK = ["test", "bdd", "lint", "build"];
const WIP_COMMIT = "work in progress, stopped";
const RENEW_MS = 60_000;
const BEFORE_OPEN_PR = ["understand", "specify", "red", "green", "self-review"];

type Answer = { status: number; body: Record<string, any> };

/** A cell this harness plays at Open PR: its checkout of the run's branch, and the item it runs. */
type Played = { item: string; dir: string; branch: string; stage: string; wrote: string[]; wrapped?: boolean };

type Ctx = {
  /** The step texts of the scenario, and the index of the step running, so a step can tell what follows it. */
  steps: string[];
  at: number;
  /** The standing break's row, and the bug item's name while the item isn't set up yet. */
  breakId?: string;
  pendingBug?: string;
  /** The cells this harness plays at Open PR, by cell name. */
  played: Map<string, Played>;
  /** The item each cell set up at a stage runs, by cell name. */
  cells: Map<string, string>;
  /** Each cell engine run's PBI 18 context, by the cell that ran, so a later run in the scenario doesn't lose it. */
  runs: Map<string, Pbi18>;
  /** The cells the scheduler started, by the name a scenario gives them. */
  aliases: Map<string, string>;
  /** Renewals the engine is to make while the agent works at a stage, played in the next run of that stage. */
  renewalsWhileWorking: { cell: string; stage: string; n: number }[];
  roots: string[];
  restore: (() => void)[];
};

export function ctx(world: object): Ctx {
  const w = world as { pbi562?: Ctx };
  w.pbi562 ??= { steps: [], at: 0, played: new Map(), cells: new Map(), runs: new Map(), aliases: new Map(), renewalsWhileWorking: [], roots: [], restore: [] };
  return w.pbi562;
}

const pool = () => need().pool;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const now = (world: object) => p17(world).now ?? new Date();

// ---- hooks ----

Before({ tags: "@pbi-562 or @pbi-1058", ...long }, async function ({ pickle }) {
  const c = ctx(this);
  c.steps = pickle.steps.map((s) => s.text);
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  // One clock for the scheduler, the leases and the cell API's renewals, as PBI 140's scenarios have it.
  p17(this).now = p140(this).clock;
  // PBI 105's `item "C" is Queued` sets up the item on PBI 89's board, as PBI 265's scenarios do.
  (this as { itemIs?: (name: string, state: string) => Promise<void> }).itemIs = (name, state) => inState(this, name, state);
  (this as { afterRenewal?: (cell: string, answer: Answer) => Promise<void> }).afterRenewal = (cell, answer) => cellActsOn(this, cell, answer);
  (this as { resumesAt?: (name: string, stage: string) => Promise<void> }).resumesAt = (name, stage) => resumesBeforeClaim(this, name, stage);
});

BeforeStep({ tags: "@pbi-562 or @pbi-735 or @pbi-1058" }, function ({ pickleStep }) {
  const c = ctx(this);
  c.at = c.steps.indexOf(pickleStep.text, c.at);
});

// The bug item a break names becomes the break's once a step sets it up.
AfterStep({ tags: "@pbi-562 or @pbi-735 or @pbi-1058", ...long }, async function () {
  const c = ctx(this);
  if (c.pendingBug && p17(this).items[c.pendingBug]) await linkBug(this);
  // A cell engine run's context is kept by the cell that ran, for Thens that read it after another cell has run.
  const ran = /^cell "([^"]+)" (?:runs|ran) \S+ to the end/.exec(c.steps[c.at] ?? "");
  const p = (this as { pbi18?: Pbi18 }).pbi18;
  if (ran && p) {
    c.runs.set(ran[1], p);
    if (!c.roots.includes(p.root)) c.roots.push(p.root);
  }
});

After({ tags: "@pbi-562 or @pbi-1058", ...long }, async function () {
  const c = ctx(this);
  mock.timers.reset();
  for (const r of c.restore.reverse()) r();
  const control = p89(this);
  await control.close?.();
  const cells = p140(this).cellServer;
  for (const s of [control.server, cells]) {
    if (!s) continue;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const o of p140(this).origins.values()) rmSync(o.root, { recursive: true, force: true });
  const last = (this as { pbi18?: Pbi18 }).pbi18?.root;
  for (const root of [...c.roots, ...p301(this).roots]) if (root !== last) rmSync(root, { recursive: true, force: true });
});

// ---- the background ----

/**
 * Wires the reused harnesses to PBI 89's control plane: PBI 17's scheduler, PBI 140's cell API and PBI 12's poller.
 * PBI 17's items are seeded on a board of their own, which only the scheduler and the cell API read through a board
 * that sends each call about one of them there.
 */
async function wire(world: object): Promise<void> {
  const control = p89(world);
  assert.ok(control.fake && control.host && control.sourceId, "the control plane isn't running");
  const main = control.fake.adapter as unknown as Record<string | symbol, unknown>;
  const side = fakeBacklog();
  const sideIds = new Set<string>();
  const adapter = new Proxy(main, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const own = typeof args[0] === "string" && sideIds.has(args[0]);
        const to = own ? (side.adapter as unknown as Record<string | symbol, (...a: unknown[]) => unknown>) : (target as Record<string | symbol, (...a: unknown[]) => unknown>);
        return to[key].apply(to, args);
      };
    },
  });
  const s = p17(world);
  s.backlog = {
    adapter,
    async seed(item: { externalId: string; repo: string }) {
      sideIds.add(item.externalId);
      return side.seed(item);
    },
  } as never;
  s.repoHost = control.host as never;
  for (const repo of [REPO, ...OTHER_REPOS]) {
    await pool().query("insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do nothing", [`https://github.com/${repo}`]);
    control.host.heads.set(repo, "c0ffee0");
  }
  s.operator = await user("octo", "operator");
  const poll = pollCtx(world);
  poll.fake = control.fake;
  poll.host = control.host;
  poll.sourceId = control.sourceId;
  poll.afterPoll = async () => {
    await pollMergedCi({ pool: pool(), repoHost: control.host!, backlogFor: () => control.fake!.adapter, now: now(world) });
  };
}

const repoId = async () => (await pool().query<{ id: string }>("select id from repo where url = $1", [REPO_URL])).rows[0].id;

Given("item {int} merged into {string} as commit {string}", long, async function (n: number, branch: string, sha: string) {
  // PBI 618's scenarios record the merge on their own harness, through `mergedInto`.
  const own = (this as { mergedInto?: (n: number, branch: string, sha: string) => Promise<void> }).mergedInto;
  if (own) return own(n, branch, sha);
  assert.equal(branch, MAIN);
  await wire(this);
  const id = await newItem(this, String(n), "Failed");
  await pool().query(
    `insert into run (item_id, repo_id, run_number, next_stage, branch, pr_number, pr_url, merge_sha, config_sha)
     values ($1, $2, 1, 'open-pr', $3, 57, $4, $5, 'c1')`,
    [id, await repoId(), `factory/pbi-${n}-r1`, `${REPO_URL}/pull/57`, sha],
  );
  await withTx(pool(), async (tx) => {
    await appendEvent(tx, { actor: "system", actorId: "poller", itemId: id, kind: "transition", payload: { from: "InReview", to: "Accepted", event: "merged" } });
    await appendEvent(tx, { actor: "system", actorId: "scheduler", itemId: id, kind: "transition", payload: { from: "Accepted", to: "Failed", event: "dod_failed" } });
  });
  const host = p89(this).host!;
  host.branches.set(`${REPO}@${MAIN}`, [sha]);
  host.heads.set(REPO, sha);
});

// ---- main and CI ----

/** Sets the named checks on `sha`, and its overall status from them, as PBI 255's steps do. */
function ci(world: object, sha: string, runs: { name: string; status: CheckRun["status"] }[]): void {
  const host = p89(world).host!;
  const key = `${REPO}@${sha}`;
  host.runs.set(key, runs.map((r, i) => ({ ...r, url: `${REPO_URL}/runs/${900 + i}` })));
  host.checks.set(key, runs.some((r) => r.status === "failure") ? "failure" : runs.some((r) => r.status === "pending") ? "pending" : "success");
}

/** Records that `sha` broke main, charged to item 480, as PBI 255's poll records it. The bug item is filed or not. */
async function recordBreak(world: object, sha: string, bugExternalId: string | null): Promise<string> {
  ci(world, sha, [{ name: "test", status: "failure" }, ...EVERY_CHECK.filter((n) => n !== "test").map((name) => ({ name, status: "success" as const }))]);
  const charged = p17(world).items["480"];
  assert.ok(charged, "item 480 isn't set up");
  const r = await pool().query<{ id: string }>(
    `insert into main_break (repo_id, branch, merge_sha, item_id, pr_number, failed_checks, bug_external_id, at)
     values ($1, $2, $3, $4, 57, $5, $6, $7) returning id`,
    [await repoId(), MAIN, sha, charged, JSON.stringify([{ name: "test", url: `${REPO_URL}/runs/900`, tests: [] }]), bugExternalId, now(world)],
  );
  return r.rows[0].id;
}

async function linkBug(world: object): Promise<void> {
  const c = ctx(world);
  const id = p17(world).items[c.pendingBug!];
  await pool().query(
    "update main_break set bug_item_id = $2, bug_external_id = (select external_id from item where id = $2) where id = $1", [c.breakId, id]);
  c.pendingBug = undefined;
}

/**
 * The break, and its bug item `name`. A bug item a later step of the scenario sets up becomes the break's when it's set
 * up. One the scenario holds already, or never sets up, is the break's now, and the factory files the latter, so it
 * waits for the readiness gate.
 */
async function breaks(world: object, sha: string, branch: string, name: string): Promise<void> {
  assert.equal(branch, MAIN);
  const c = ctx(world);
  c.breakId = await recordBreak(world, sha, name);
  c.pendingBug = name;
  const later = c.steps.slice(c.at + 1).some((t) => t.startsWith(`item "${name}" is `) && /^item "[^"]+" is (Queued|running in cell|at \S+ in cell|Accepted after)/.test(t));
  if (later) return;
  if (!p17(world).items[name]) await runningItem(p17(world), name, "Eligible");
  await linkBug(world);
}

Given("commit {string} broke {string} and the factory filed bug item {string} for it", long, async function (sha: string, branch: string, name: string) {
  // PBI 618's scenarios record the break on their own harness, through `brokeWithBug`; #1165's through `brokeMain`
  // (features/steps/pbi-1165.steps.ts).
  const w = this as {
    brokeWithBug?: (sha: string, branch: string, name: string) => Promise<void>;
    brokeMain?: (sha: string, branch: string, name: string) => Promise<void>;
  };
  const own = w.brokeWithBug ?? w.brokeMain;
  if (own) return own(sha, branch, name);
  await breaks(this, sha, branch, name);
});

When("commit {string} breaks {string} and the factory files bug item {string} for it", long, async function (sha: string, branch: string, name: string) {
  await breaks(this, sha, branch, name);
});

Given("commit {string} broke {string} and filing its bug item has failed so far", long, async function (sha: string, branch: string) {
  assert.equal(branch, MAIN);
  ctx(this).breakId = await recordBreak(this, sha, null);
  // The board refuses every bug item the factory files, so the break stays without one.
  const adapter = p89(this).fake!.adapter as unknown as { fileItem: (...a: unknown[]) => Promise<string> };
  const fileItem = adapter.fileItem;
  adapter.fileItem = async () => {
    throw new Error("the board refused to file the item");
  };
  ctx(this).restore.push(() => (adapter.fileItem = fileItem));
});

When("CI passes every check on commit {string}", function (sha: string) {
  const main = p89(this).host!.branches.get(`${REPO}@${MAIN}`) ?? [];
  assert.ok(main.includes(sha), `commit ${sha} isn't on ${REPO}@${MAIN}: ${JSON.stringify(main)}`);
  ci(this, sha, EVERY_CHECK.map((name) => ({ name, status: "success" })));
});

// ---- items ----

Given("no item is running", long, async function () {
  const live = await pool().query("select id from item where state = 'InProgress'");
  assert.equal(live.rowCount, 0, "an item is InProgress");
});

const KINDS = "which an operator marked Start now|which has an open PR and changes requested to address|which carries the \"bug\" label|whose question a person has answered";

Given(new RegExp(`^item "([^"]+)", (${KINDS}), is Queued$`), long, async function (name: string, kind: string) {
  if (kind.startsWith("which has an open PR")) return finalStage(this, name, "Queued to address requested changes");
  const id = await newItem(this, name, "Queued");
  if (kind.includes("Start now")) {
    await setOverride(pool(), { scope: "item", targetId: id, kind: "start_now", reason: "scenario: start now", createdBy: p17(this).operator!, expiresAt: null });
  } else if (kind.includes("bug")) {
    await carriesBug(this, name);
  } else {
    // Its question was answered, so it went back to Queued, its run resuming at the stage that asked.
    const run = (await pool().query<{ id: string }>(
      "insert into run (item_id, run_number, next_stage, config_sha, sop_version, scenarios_sha, repo_id) values ($1, 1, 'green', 'pinned', 'default@1', 'scen', (select id from repo where url = 'https://github.com/octo/repo')) returning id",
      [id])).rows[0].id;
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'understand', 1, 'passed'), ($1, 'red', 1, 'passed')", [run]);
    await pool().query(
      `insert into question (item_id, kind, body, asked_at, answer, answered_by, answered_at, decision)
       values ($1, 'needs_input', 'which way?', now() - interval '1 hour', 'this way', $2, now() - interval '1 minute', 'answer')`,
      [id, p17(this).operator]);
  }
  const r = await pool().query<{ state: string }>("select state from item where id = $1", [p265(this).items.get(name)!.id]);
  assert.equal(r.rows[0].state, "Queued", `item ${name} is ${r.rows[0].state}, not Queued`);
});

/** A bare origin with main and the run's branch, which holds one commit per stage passed, and a cell's checkout of it. */
function origin(world: object, name: string, branch: string): { dir: string } {
  const root = mkdtempSync(join(tmpdir(), "pbi562-"));
  const bare = join(root, "origin.git");
  const dir = join(root, "cell");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  writeFileSync(join(dir, "app.txt"), "foo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-q", "origin", "main");
  git(dir, "checkout", "-q", "-b", branch);
  const shas: Record<string, string> = {};
  for (const stage of ["red", "green"]) {
    writeFileSync(join(dir, "app.txt"), `${stage}\n`);
    git(dir, "commit", "-q", "-am", `${stage}(@pbi-${name})`);
    shas[stage] = git(dir, "rev-parse", "HEAD");
  }
  git(dir, "push", "-q", "origin", branch);
  p140(world).origins.set(name, { root, origin: bare, branch, shas });
  return { dir };
}

Given(/^item "([^"]+)" is at (specify|open-pr) in cell "([^"]+)" with a live lease$/, long, async function (name: string, stage: string, cell: string) {
  const s = p17(this);
  const id = await runningItem(s, name, "InProgress", { owner: cell, expires: new Date(now(this).getTime() + 4 * 60_000) });
  const branch = `factory/pbi-${name}-r1`;
  const run = (await pool().query<{ id: string }>(
    `insert into run (item_id, next_stage, execution_name, branch, repo_id, config_sha, sop_version)
     values ($1, $2, $3, $4, $5, 'c0ffee0', '0.1.0') returning id`,
    [id, stage, cell, branch, await repoId()])).rows[0].id;
  const before = stage === "specify" ? ["understand"] : BEFORE_OPEN_PR;
  for (const earlier of before) await pool().query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, $2, 1, 'passed')", [run, earlier]);
  await pool().query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, $2, 1, 'started')", [run, stage]);
  if (stage === "open-pr") {
    // Open-pr's agent is mid-stage: it has written part of the PR's summary, which it hasn't committed.
    const { dir } = origin(this, name, branch);
    writeFileSync(join(dir, "pr-summary.md"), "## Problem\n\nhalf written\n");
    git(dir, "add", "-N", "pr-summary.md");
    ctx(this).played.set(cell, { item: name, dir, branch, stage, wrote: ["pr-summary.md"] });
  }
  ctx(this).cells.set(cell, name);
});

Given("the open-pr agent has changed files it hasn't committed", function () {
  const open = [...ctx(this).played.values()].filter((p) => p.stage === "open-pr" && !p.wrapped);
  assert.equal(open.length, 1, "no single cell is at open-pr");
  writeFileSync(join(open[0].dir, "app.txt"), "open-pr: work in progress\n");
  open[0].wrote.push("app.txt");
});

// ---- a cell's renewals and its wrap-up ----

/** The cell this harness plays acts on its renewal's answer: told to stop, it wraps up as the engine does (PBI 140). */
async function cellActsOn(world: object, cell: string, answer: Answer): Promise<void> {
  const played = ctx(world).played.get(cell);
  if (!played || played.wrapped || answer.status !== 200 || answer.body.stop !== true) return;
  played.wrapped = true;
  git(played.dir, "add", "-A");
  git(played.dir, "commit", "-q", "-m", WIP_COMMIT);
  git(played.dir, "push", "-q", "origin", played.branch);
  p140(world).origins.get(played.item)!.shas.wip = git(played.dir, "rev-parse", "HEAD");
  const run = await cellRun(cell);
  const a = await call(world, run, "POST", "stage", {
    stageId: played.stage, attempt: 1, status: "stopped", model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0,
  });
  assert.equal(a.status, 200, `the cell API didn't take the stopped report: ${JSON.stringify(a)}`);
}

Given("cell {string} has renewed its lease and been told to carry on", long, async function (cell: string) {
  const run = await cellRun(cell);
  const answer = await call(this, run, "POST", "lease", { generation: run.generation });
  p140(this).renewals.push({ cell, answer });
  assert.equal(answer.status, 200, `the renewal wasn't answered: ${JSON.stringify(answer)}`);
  assert.equal(answer.body.stop, false, "the renewal told the cell to stop");
});

Given("cell {string} has renewed its lease once while specify's agent works", long, async function (cell: string) {
  const run = await cellRun(cell);
  const answer = await call(this, run, "POST", "lease", { generation: run.generation });
  p140(this).renewals.push({ cell, answer });
  assert.equal(answer.status, 200, `the renewal wasn't answered: ${JSON.stringify(answer)}`);
});

When("cell {string} renews its lease twice more while specify's agent works", long, async function (cell: string) {
  assert.ok(ctx(this).cells.has(cell), `cell ${cell} runs no item`);
  const { runId } = await cellRun(cell);
  const r = await pool().query<{ next_stage: string }>("select next_stage from run where id = $1", [runId]);
  assert.equal(r.rows[0].next_stage, "specify", `cell ${cell} is at ${r.rows[0].next_stage}, not specify`);
  ctx(this).renewalsWhileWorking.push({ cell, stage: "specify", n: 2 });
});

/**
 * Runs the cell's stage to the end with the real engine, through PBI 301's runAsCell. The engine's renewals a step
 * scripted for this stage come while its agent works, with the renewal timer mocked, and each answer is kept beside
 * PBI 140's renewals. The steps that call it check the stage passed.
 */
async function runsToTheEnd(world: object, cell: string): Promise<void> {
  const c = ctx(world);
  const pending: Promise<unknown>[] = [];
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    await runAsCell(world, cell, (p) => {
      const scripted = c.renewalsWhileWorking.filter((r) => r.cell === cell);
      c.renewalsWhileWorking = c.renewalsWhileWorking.filter((r) => r.cell !== cell);
      const lease = (p.api as { lease: () => Promise<Record<string, any>> }).lease;
      (p.api as { lease: () => Promise<Record<string, any>> }).lease = () => {
        const answer = lease().then((body) => {
          p140(world).renewals.push({ cell, answer: { status: 200, body } });
          return body;
        });
        pending.push(answer.catch(() => {}));
        return answer;
      };
      // PBI 301's playing agent, which records whether a stop cut the agent's work short, runs once the renewals are in.
      const base = p.agent!;
      let played = false;
      p.agent = (async (a: unknown, next: (a: any) => Promise<any>) => {
        const due = scripted.filter((r) => r.stage === p.stage).reduce((n, r) => n + r.n, 0);
        if (due > 0 && !played) {
          played = true;
          for (let i = 0; i < due; i++) {
            mock.timers.tick(RENEW_MS);
            await Promise.all(pending);
            for (let k = 0; k < 5; k++) await new Promise<void>((r) => setImmediate(r));
          }
        }
        return base(a, next);
      }) as never;
    });
  } finally {
    mock.timers.reset();
  }
  await Promise.all(pending);
}

When("cell {string} runs specify to the end and specify passes", long, async function (cell: string) {
  await runsToTheEnd(this, cell);
  ranStage(this, "specify");
});

Given("cell {string} ran specify to the end and specify passed", long, async function (cell: string) {
  await runsToTheEnd(this, cell);
  ranStage(this, "specify");
});

// ---- the scheduler's cells ----

/** The execution name of the cell a scenario calls `cell`: its own name, or the one the scheduler gave a cell it started. */
const executionOf = (world: object, cell: string) => ctx(world).aliases.get(cell) ?? cell;

When("cell {string} ends its claim", long, async function (cell: string) {
  // It asks a person a question, so its item leaves InProgress and waits for the answer.
  const run = await cellRun(executionOf(this, cell));
  const a = await call(this, run, "POST", "transition", { event: "blocked", question: { kind: "needs_input", body: "Which way should this go?" } });
  assert.equal(a.status, 200, `the cell API didn't take the transition: ${JSON.stringify(a)}`);
});

// ---- Thens ----

Then("{int} items are {string}", long, async function (n: number, state: string) {
  const r = await pool().query<{ external_id: string }>("select external_id from item where state = $1", [state]);
  assert.equal(r.rowCount, n, `${r.rowCount} items are ${state}, not ${n}`);
});

Then("current WIP is still {int}", long, async function (n: number) {
  const r = await pool().query<{ current_wip: number }>("select current_wip from wip_policy limit 1");
  assert.equal(r.rows[0].current_wip, n);
});

Then("exactly one cell started for item {string}", function (name: string) {
  const s = p17(this);
  assert.ok(s.ticked, "the scheduler never ticked");
  const id = s.items[name];
  assert.ok(id, `no item ${name}`);
  assert.equal(s.started.filter((e) => e.ITEM_ID === id).length, 1, `${s.started.filter((e) => e.ITEM_ID === id).length} cells started for item ${name}`);
});

Then("item {string} is {string} in cell {string}", long, async function (name: string, state: string, cell: string) {
  const s = p17(this);
  const r = await pool().query<{ state: string; execution_name: string | null }>(
    `select i.state, r.execution_name from item i left join run r on r.item_id = i.id and r.ended_at is null where i.id = $1
     order by r.started_at desc nulls last limit 1`, [s.items[name]]);
  assert.equal(r.rows[0]?.state, state, `item ${name} is ${r.rows[0]?.state}, not ${state}`);
  const env = s.started.find((e) => e.ITEM_ID === s.items[name]);
  assert.ok(env, `no cell started for item ${name}`);
  assert.ok(r.rows[0].execution_name, `item ${name}'s run names no cell`);
  ctx(this).aliases.set(cell, r.rows[0].execution_name);
});

async function itemRow(world: object, name: string) {
  const id = p17(world).items[name];
  assert.ok(id, `no item ${name}`);
  const r = await pool().query<{ lease_owner: string | null; lease_expires: Date | null; next_stage: string; run_id: string }>(
    `select i.lease_owner, i.lease_expires, r.next_stage, r.id as run_id from item i join run r on r.item_id = i.id
     where i.id = $1 order by r.started_at desc limit 1`, [id]);
  assert.ok(r.rowCount, `item ${name} has no run`);
  return r.rows[0];
}

Then("item {string}'s run's next stage is {string}, the stage after specify", long, async function (name: string, stage: string) {
  assert.equal((await itemRow(this, name)).next_stage, stage);
});

Then("item {string}'s specify attempt is recorded as passed", long, async function (name: string) {
  const r = await pool().query<{ status: string }>(
    "select s.status from stage_run s where s.run_id = $1 and s.stage_id = 'specify' order by s.attempt desc limit 1", [(await itemRow(this, name)).run_id]);
  assert.equal(r.rows[0]?.status, "passed");
});

Then("item {string}'s open-pr attempt is recorded as stopped", long, async function (name: string) {
  assert.equal(await attemptStatus(p17(this).items[name], "open-pr", 1), "stopped");
});

Then("item {string} still holds its lease", long, async function (name: string) {
  const row = await itemRow(this, name);
  assert.ok(row.lease_owner, `item ${name} holds no lease`);
  assert.ok(row.lease_expires && row.lease_expires > now(this), `item ${name}'s lease ran out at ${row.lease_expires?.toISOString()}`);
});

Then("every renewal told the cell to carry on", function () {
  const rs = p140(this).renewals;
  assert.ok(rs.length >= 3, `the cell renewed ${rs.length} times, not 3`);
  for (const r of rs) {
    assert.equal(r.answer.status, 200, `${r.cell}'s renewal wasn't answered: ${JSON.stringify(r.answer)}`);
    assert.equal(r.answer.body.stop, false, `${r.cell}'s renewal told it to stop`);
  }
});

function lastRenewalOf(world: object, cell: string): Answer {
  const r = p140(world).renewals.filter((x) => x.cell === cell).at(-1);
  assert.ok(r, `cell ${cell} never renewed its lease`);
  assert.equal(r.answer.status, 200, `${cell}'s renewal wasn't answered: ${JSON.stringify(r.answer)}`);
  return r.answer;
}

Then("cell {string}'s renewal tells it to carry on", function (cell: string) {
  assert.equal(lastRenewalOf(this, cell).body.stop, false, `${cell}'s renewal told it to stop`);
});

Then("cell {string}'s renewal tells it to stop", function (cell: string) {
  assert.equal(lastRenewalOf(this, cell).body.stop, true, `${cell}'s renewal didn't tell it to stop`);
});

/** The subjects of the commits on the item's run's branch at its origin, newest first. */
function branchSubjects(world: object, name: string): string[] {
  const o = p140(world).origins.get(name);
  assert.ok(o, `item ${name} has no run's branch`);
  return git(o.root, "--git-dir", o.origin, "log", "--format=%s", o.branch).split("\n");
}

Then("cell {string} commits and pushes {string} to the run's branch", function (cell: string, message: string) {
  const name = ctx(this).cells.get(cell);
  assert.ok(name, `cell ${cell} runs no item`);
  assert.equal(branchSubjects(this, name)[0], message, `the run's branch's last commit isn't "${message}"`);
  const o = p140(this).origins.get(name)!;
  const files = git(o.root, "--git-dir", o.origin, "show", "--name-only", "--format=", o.branch).split("\n");
  for (const f of ctx(this).played.get(cell)?.wrote ?? []) assert.ok(files.includes(f), `the work-in-progress commit doesn't hold the agent's change to ${f}`);
});

Then("the run's branch for item {string} holds no commit {string}", function (name: string, message: string) {
  assert.ok(!branchSubjects(this, name).includes(message), `the run's branch for item ${name} holds a commit "${message}"`);
});

Then("cell {string} starts self-review's first attempt", function (cell: string) {
  const p = ctx(this).runs.get(cell);
  assert.ok(p, `cell ${cell} never ran`);
  const started = p.calls.filter((x: { route: string; body: Record<string, any> }) =>
    x.route === "/stage" && x.body.stageId === "self-review" && x.body.status === "started");
  assert.ok(started.some((x: { body: Record<string, any> }) => x.body.attempt === 1), `cell ${cell} didn't start self-review's first attempt`);
});

/** Where a stopped item's run resumes before any cell starts for it again: its next stage, and that stage's stopped attempt. */
async function resumesBeforeClaim(world: object, name: string, stage: string): Promise<void> {
  const row = await itemRow(world, name);
  assert.equal(row.next_stage, stage, `item ${name}'s run resumes at ${row.next_stage}, not ${stage}`);
  const last = await pool().query<{ status: string }>(
    "select status from stage_run where run_id = $1 and stage_id = $2 order by attempt desc limit 1", [row.run_id, stage]);
  assert.equal(last.rows[0]?.status, "stopped", `${stage}'s last attempt is ${last.rows[0]?.status}, so the next claim has no stopped attempt to resume`);
}

Then("open-pr's brief tells the agent its earlier work is already on the branch and to carry on from it", long, async function () {
  // The new cell runs with the context the control plane gives it, so its open-pr brief is the one that cell writes.
  const context = await newCellContext(this, "A");
  assert.equal(context.nextStage, "open-pr", `the new cell resumes at ${context.nextStage}`);
  const p = setUp(this, "open-pr", true);
  ctx(this).roots.push(p.root);
  p.context = { stageAttempts: context.stageAttempts ?? {}, resume: context.resume ?? null };
  // Only open-pr's first brief is read, so the cell goes no further than that.
  p.agent = async (a: { prompt: string }, base: (a: any) => Promise<any>) => {
    if (p.stage !== "open-pr") throw new Error("the scenario reads open-pr's brief alone");
    return base(a);
  };
  await runTheCell(this);
  const briefs = p.agentCalls.filter((a) => a.stage === "open-pr");
  assert.ok(briefs.length > 0, `open-pr never ran: ${String(p.error)}`);
  assert.match(briefs[0].prompt, /already on the branch[\s\S]*carry on/i, "open-pr's brief doesn't tell the agent to carry on from the work already on the branch");
});
