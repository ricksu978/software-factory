// Step definitions for features/pbi-617-checks-asks-again-for-a-just-pushed-commit.feature.
//
// The real cell API runs on a real port over the test database, as PBI 16's steps run it, with item 617's run claimed
// in repo "acme/widgets", so its branch is "factory/pbi-617-r1". It shares PBI 16's context, so PBI 16's "the cell API
// answers {int}" reads the answers this file's When records.
//
// Behind it sits PBI 10's fake repo host, with `onBranch` wrapped:
// - for the run's branch it answers as the scenario says: never, at once, or once the clock has moved <n> seconds past
//   the moment the cell asked, and counts each time it's asked about the scenario's commit;
// - for main it answers no, so the commit is one of the branch's own once it's on the branch.
//
// The clock the test moves is the cell API's `now`, which starts at the moment the cell asks, and its `sleep`, which
// moves that clock by the milliseconds asked for and returns at once. A cell API that waits through `sleep` waits no
// real time. "Answered no more than 35 seconds after" and "without the clock moving" read that clock when the answer came.
//
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { ctx as p16ctx } from "./pbi-16.steps.ts";
import { load, long, testDb } from "./pbi-8.steps.ts";

const SECRET = "cell-secret";
const REPO = "acme/widgets";
const BASE = "main";

type Mods = {
  cellApi: { runToken: (secret: string, runId: string, generation: number) => string; cellApi: (deps: object) => unknown };
  server: { startServer: (handlers: unknown[], opts: { port: number }) => Promise<Server> };
  fake: {
    fakeBacklog: () => { adapter: unknown; seed(item: { externalId: string }): Promise<string> };
    fakeRepoHost: () => {
      checks: Map<string, string>;
      onBranch: (repo: string, branch: string, sha: string) => Promise<boolean>;
    };
  };
  items: { claimNext: (c: pg.PoolClient, owner: string, now: Date) => Promise<{ runId: string; generation: number } | null> };
  db: { withTx: <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>) => Promise<T> };
};

/** When the run's branch shows the scenario's commit: never, at once, or this many ms after the cell asked. */
type Shows = "never" | "now" | number;

type Ctx = {
  branch?: string;
  runId?: string;
  token?: string;
  checks: Map<string, string>;
  shows: Shows;
  sha?: string;
  /** The test's clock: ms moved since the cell asked. */
  moved: number;
  /** The real time the clock started at, which `now` adds `moved` to. */
  start: number;
  /** How many times the cell API asked the repo host whether the run's branch holds the scenario's commit. */
  asks: number;
  answer?: { status: number; raw: string; json: Record<string, unknown> | null; movedAt: number };
};

function ctx(world: object): Ctx {
  const w = world as { pbi617?: Ctx };
  w.pbi617 ??= { checks: new Map(), shows: "never", moved: 0, start: Date.now(), asks: 0 };
  return w.pbi617;
}

Before({ tags: "@pbi-617 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query('truncate item, event, backlog_source, repo, webhook_delivery, "user", override cascade');
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 2, review_capacity = 3, usage_paused_until = null");
});

After({ tags: "@pbi-617" }, async function () {
  const s = p16ctx(this).server;
  if (s) await new Promise((r) => s.close(r));
});

Given("item {string} was claimed, so its run is in progress on branch {string}", long, async function (ext: string, branch: string) {
  const c = ctx(this);
  const api = p16ctx(this);
  c.branch = branch;
  const d = await testDb();
  const [cellApi, server, fake, items, db] = await Promise.all([
    load<Mods["cellApi"]>("src/control/cell-api.ts"), load<Mods["server"]>("src/http/server.ts"), load<Mods["fake"]>("src/adapters/fake.ts"),
    load<Mods["items"]>("src/store/items.ts"), load<Mods["db"]>("src/store/db.ts"),
  ]);
  if (!d || !cellApi || !server || !fake || !items || !db) return;
  const source = await d.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  await d.pool.query("insert into repo (host_adapter, url, trusted_bot) values ('github', $1, 'factory[bot]') on conflict (url) do nothing", [`https://github.com/${REPO}`]);
  const board = fake.fakeBacklog();
  await board.seed({ externalId: ext });
  await d.pool.query("insert into item (source_id, external_id, title, state) values ($1, $2, 'Checks ask again', 'Queued')", [source.rows[0].id, ext]);
  const claim = await db.withTx(d.pool, (client) => items.claimNext(client, "cell-a", new Date(c.start)));
  if (!claim) return;
  await d.pool.query("update run set repo_id = (select id from repo where url = $2), sop_version = 'default@1', config_sha = 'cfg1234' where id = $1", [
    claim.runId, `https://github.com/${REPO}`,
  ]);
  c.runId = claim.runId;
  c.token = cellApi.runToken(SECRET, claim.runId, claim.generation);

  const repoHost = fake.fakeRepoHost();
  c.checks = repoHost.checks;
  repoHost.onBranch = async (repo: string, on: string, sha: string) => {
    if (repo !== REPO || sha !== c.sha) return false;
    if (on === BASE) return false;
    if (on !== c.branch) return false;
    c.asks++;
    return c.shows === "now" || (typeof c.shows === "number" && c.moved >= c.shows);
  };
  const handler = cellApi.cellApi({
    pool: d.pool, secret: SECRET, repoHost, backlogFor: () => board.adapter,
    stageAfter: () => null,
    uploadUrl: async (path: string) => `http://blob.test/${path}?sig=write-only`,
    gateway: { upstream: "http://127.0.0.1:9", ownerToken: () => "owner-secret" },
    webToolsOf: () => [],
    now: () => new Date(c.start + c.moved),
    sleep: async (ms: number) => {
      c.moved += Math.max(0, ms);
    },
  });
  api.server = await server.startServer([handler], { port: 0 });
});

Given("the repo host has checks for commit {string}", function (sha: string) {
  const c = ctx(this);
  c.sha = sha;
  c.checks.set(`${REPO}@${sha}`, "success");
});

Given("commit {string} isn't on the branch yet", function (sha: string) {
  const c = ctx(this);
  c.sha = sha;
  c.shows = "never";
});

Given("the repo host shows it on the branch {int} seconds after the cell asks", function (s: number) {
  ctx(this).shows = s * 1000;
});

Given("commit {string} never reaches the branch", function (sha: string) {
  const c = ctx(this);
  c.sha = sha;
  c.shows = "never";
});

Given("commit {string} is on the branch", function (sha: string) {
  const c = ctx(this);
  c.sha = sha;
  c.shows = "now";
});

When("the cell asks \\/checks for commit {string} with its token", long, async function (sha: string) {
  const c = ctx(this);
  const api = p16ctx(this);
  if (!api.server || !c.runId) return;
  c.moved = 0;
  c.asks = 0;
  const port = (api.server.address() as AddressInfo).port;
  const r = await fetch(`http://127.0.0.1:${port}/internal/cells/${c.runId}/checks?sha=${sha}`, { headers: { authorization: `Bearer ${c.token}` } });
  const raw = await r.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    json = null;
  }
  c.answer = { status: r.status, raw, json, movedAt: c.moved };
  api.statuses.push(r.status);
});

function answer(world: object): NonNullable<Ctx["answer"]> {
  const a = ctx(world).answer;
  assert.ok(a, "the cell API never answered: a module it needs is missing");
  return a;
}

Then("the answer holds the checks for commit {string}", function (sha: string) {
  const a = answer(this);
  const want = ctx(this).checks.get(`${REPO}@${sha}`);
  assert.equal(a.json?.status, want, `the cell API's answer: ${a.raw}`);
  assert.deepEqual(a.json?.failedChecks, [], `the cell API's answer: ${a.raw}`);
});

Then("the cell API asked the repo host about the commit more than once", function () {
  answer(this);
  assert.ok(ctx(this).asks > 1, `the cell API asked the repo host ${ctx(this).asks} time(s)`);
});

Then("the answer's error names commit {string} and branch {string}", function (sha: string, branch: string) {
  const a = answer(this);
  const error = String(a.json?.error ?? "");
  assert.ok(error.includes(sha), `the error doesn't name ${sha}: ${a.raw}`);
  assert.ok(error.includes(branch), `the error doesn't name ${branch}: ${a.raw}`);
});

Then("the cell API asked the repo host about the commit again before it answered", function () {
  answer(this);
  assert.ok(ctx(this).asks > 1, `the cell API asked the repo host ${ctx(this).asks} time(s) before it answered`);
});

Then("the cell API answered no more than {int} seconds after the cell asked", function (s: number) {
  const a = answer(this);
  assert.ok(a.movedAt <= s * 1000, `the cell API answered ${a.movedAt / 1000} seconds after the cell asked`);
});

Then("the cell API answered without the clock moving", function () {
  const a = answer(this);
  assert.equal(a.movedAt, 0, `the clock moved ${a.movedAt / 1000} seconds before the cell API answered`);
});
