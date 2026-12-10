// Step definitions for features/pbi-153-split-children-enter-factory.feature. They share PBI 144's harness: the board
// is PBI 10's fake backlog plus a scripted SplitBoard, and the judge and the coding model are scripted per item. A poll
// is the real poller on the cell's database over that board, as PBI 237's scenarios poll, and scheduling is the real
// scheduler's tick, which starts cells through a recorder. A started cell reports through the real cell API and the
// owner signs off through the real decision path, so what the scenarios check about runs and sign-off is the factory's
// own record: the item's state, its run and the cells the scheduler started. The steps whose text PBI 144's feature
// shares are defined there.
import { After, Before, DataTable, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fakeRepoHost } from "../../src/adapters/fake.ts";
import type { AgentArgs, AgentResult } from "../../src/agent/run.ts";
import type { BacklogAdapter, FactoryItem } from "../../src/adapters/types.ts";
import { cellApi } from "../../src/control/cell-api.ts";
import { decide } from "../../src/control/decisions.ts";
import { SPLIT_HEADING, type SplitDeps } from "../../src/gate/split.ts";
import { parseCriteria } from "../../src/policy/policy.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { withTx } from "../../src/store/db.ts";
import { pollOnce } from "../../src/watcher/poller.ts";
import { baseFiles } from "./pbi-12.steps.ts";
import {
  child, ctx, DOR, item, judge, linkComments, openDepsOf, polled, refuse, replaceItem, SAYS_ENTERED, scriptedBoard, splitReply,
  titleOf, type Ctx,
} from "./pbi-144.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

/** How the gate says why an oversized item's split wasn't proposed, as PBI 143's readiness comment words it. */
const NO_SPLIT = /\bsplit (?:couldn't|could not|can't|cannot|wasn't|was not) (?:be )?proposed because\b/i;
const HEADING = "Acceptance criteria";
const SECRET = "pbi-153-cell-secret";
const OWNER = "pbi-153-owner";

/** The factory's own side of a scenario: its backlog source, the repo host and every cell the scheduler started. */
type Real = {
  sourceId: string;
  host: ReturnType<typeof fakeRepoHost>;
  /** The env of every cell the scheduler started, by the item's external id, in order. */
  cells: Map<string, Record<string, string>[]>;
  server?: Server;
  url?: string;
};

const pool = () => need().pool;

function real(world: object): Real {
  const r = (world as { pbi153real?: Real }).pbi153real;
  assert.ok(r, "the PBI 153 harness wasn't set up");
  return r;
}

Before({ tags: "@pbi-153", ...long }, async function () {
  (this as { pbi153?: boolean }).pbi153 = true;
  const d = await testDb();
  assert.ok(d, "no test database");
  await d.pool.query('truncate item, event, override, backlog_source, repo, "user" cascade');
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  const sourceId = (await d.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id")).rows[0].id;
  const r: Real = { sourceId, host: fakeRepoHost(), cells: new Map() };
  (this as { pbi153real?: Real }).pbi153real = r;
  const c = ctx(this);
  // Three, as in PBI 237's harness, so the WIP limit is never what keeps a child from starting: a scheduler that
  // started a blocked child would start it here. A scenario that's about the limit sets its own.
  c.wip = 3;
  c.driver = (cc) => realPoll(r, cc);
  // A child the factory took up is one it holds and the readiness gate passed: Queued, or already claimed.
  c.takenUp = async (id) => ["Queued", "InProgress"].includes((await row(r, id))?.state ?? "");
});

After({ tags: "@pbi-153" }, async function () {
  const server = (this as { pbi153real?: Real }).pbi153real?.server;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The repo's files at one commit: the base config and PBI 144's dor.md, which a scenario doesn't change. */
async function repoReady(r: Real, c: Ctx): Promise<void> {
  if (r.host.heads.has(c.repo)) return;
  await pool().query("insert into repo (host_adapter, url) values ('fake', $1)", [`https://github.com/${c.repo}`]);
  for (const [path, text] of Object.entries({ ...baseFiles, ".factory/dor.md": DOR })) r.host.files.set(`${c.repo}@s1:${path}`, text);
  r.host.heads.set(c.repo, "s1");
}

/** The coding model answers a child whose title its prompt names with that child's split, and otherwise the parent's. */
function agent(c: Ctx) {
  return async (a: AgentArgs): Promise<AgentResult> => {
    c.requests.push(a);
    const own = [...c.childReplies].find(([title]) => a.prompt.includes(JSON.stringify(title)));
    return { ok: true, text: own ? own[1] : c.reply, costUsd: 0, tokensIn: 0, tokensOut: 0, model: a.model, limit: null, usage: null, transcript: "" };
  };
}

/** One poll: the real poller over PBI 144's board, with the repo's opt-in label as the source's. */
async function realPoll(r: Real, c: Ctx): Promise<void> {
  await repoReady(r, c);
  await pool().query(
    "update backlog_source set field_map = coalesce(field_map, '{}'::jsonb) || jsonb_build_object('optInLabel', $2::text) where id = $1",
    [r.sourceId, c.label],
  );
  const adapter: BacklogAdapter = {
    ...c.fake.adapter,
    // The fake lists by its own opt-in label only, so the board is read by the repo's: the parent and every filed child.
    async listEligible() {
      const ids = new Set([...(c.parentId ? [c.parentId] : []), ...c.filed.map((i) => i.externalId)]);
      const items: FactoryItem[] = [];
      for (const id of ids) {
        const fi = await c.fake.adapter.getItem(id);
        if (fi && !fi.closed && fi.labels.includes(c.label)) items.push(fi);
      }
      return { items, cursor: String(c.polls + 1) };
    },
    // A child's open blockers, as GitHub's blocked-by relation reads them.
    openDependencies: (id: string) => openDepsOf(c, id),
    async comment(id: string, body: string, key: string) {
      if (id === c.parentId && !body.startsWith(SPLIT_HEADING)) refuse(c, "comment", "parent");
      return c.fake.adapter.comment(id, body, key);
    },
  };
  const split: SplitDeps = {
    sop: { models: { coding: "coding-model" } }, agent: agent(c), seen: c.seen, effort: async () => "medium",
    file: { board: scriptedBoard(c), optInLabel: c.label, backlogStatus: c.backlogStatus, criteriaHeading: HEADING },
  };
  try {
    await pollOnce({ pool: pool(), adapter, repoHost: r.host, judge: judge(c), sourceId: r.sourceId, split });
  } catch (e) {
    c.errors.push(e);
  }
  c.polls++;
}

async function row(r: Real, ext: string): Promise<{ id: string; state: string } | undefined> {
  return (await pool().query<{ id: string; state: string }>("select id, state from item where source_id = $1 and external_id = $2", [r.sourceId, ext])).rows[0];
}

async function held(world: object, title: string): Promise<{ id: string; state: string }> {
  const ch = child(ctx(world), title);
  const found = await row(real(world), ch.externalId);
  assert.ok(found, `the factory holds no item for child "${title}"`);
  return found;
}

/** The scheduler's tick, at the scenario's WIP limit. Every cell it starts is recorded by its item's external id. */
async function schedule(world: object): Promise<void> {
  const c = ctx(world);
  const r = real(world);
  await pool().query("update wip_policy set current_wip = $1", [c.wip]);
  const started: Record<string, string>[] = [];
  await tick({
    pool: pool(), now: new Date(), killFlag: false, repoHost: r.host, backlogFor: () => c.fake.adapter,
    launcher: { async start(env) { started.push(env); return `exec-${started.length}`; }, async stop() {} },
    secret: SECRET, controlUrl: "http://control.test:7400", sopVersion: "default@1",
  });
  for (const env of started) {
    assert.ok(env.ITEM_ID, `the scheduler started a cell with no ITEM_ID: ${JSON.stringify(env)}`);
    const found = await pool().query<{ external_id: string }>("select external_id from item where id = $1", [env.ITEM_ID]);
    assert.ok(found.rows[0], `the scheduler started a cell for item ${env.ITEM_ID}, which the factory doesn't hold`);
    const ext = found.rows[0].external_id;
    c.started.add(ext);
    r.cells.set(ext, [...(r.cells.get(ext) ?? []), env]);
  }
}

async function cellApiUrl(world: object): Promise<string> {
  const r = real(world);
  if (r.url) return r.url;
  const c = ctx(world);
  const api = cellApi({
    pool: pool(), secret: SECRET, repoHost: r.host, backlogFor: () => c.fake.adapter,
    stageAfter: (_sop, stageId) => ({ understand: "specify", specify: "sign-off", red: "green" } as Record<string, string>)[stageId] ?? null,
    uploadUrl: async (path) => `http://blob.test/${path}`,
    gateway: { upstream: "http://127.0.0.1:9", ownerToken: () => "unused" },
    webToolsOf: () => [],
  });
  const server = createServer((req, res) => {
    api(req, res).then(
      (took) => { if (!took && !res.headersSent) res.writeHead(404).end(); },
      (e) => { if (!res.headersSent) res.writeHead(500).end(String(e)); },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  r.server = server;
  r.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return r.url;
}

/** The cells the scheduler started for child `title`, in order. */
function cellsOf(world: object, title: string): Record<string, string>[] {
  return real(world).cells.get(child(ctx(world), title).externalId) ?? [];
}

/**
 * The child's cell writes its scenarios and reports them through the cell API, as a cell's specify stage does, and the
 * scheduler then looks for work again. A child the scheduler never started has no cell to report, so nothing happens
 * and the Thens that follow fail.
 */
async function writeScenarios(world: object, title: string): Promise<void> {
  const c = ctx(world);
  const r = real(world);
  const cell = cellsOf(world, title).at(-1);
  if (!cell) return;
  const sha = `scenarios-${cell.RUN_ID.slice(0, 8)}`;
  const path = `features/${child(c, title).externalId}.feature`;
  r.host.files.set(`${c.repo}@${sha}:${path}`, `Feature: ${title}\n`);
  const res = await fetch(`${await cellApiUrl(world)}/internal/cells/${cell.RUN_ID}/transition`, {
    method: "POST",
    headers: { authorization: `Bearer ${cell.RUN_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ event: "scenarios_written", question: { kind: "sign_off", body: "Please sign off the scenarios." }, scenariosSha: sha, lockedFiles: [path] }),
  });
  assert.equal(res.status, 200, `the cell API answered ${res.status}: ${await res.text()}`);
  await schedule(world);
}

/** The run the factory holds for an item: its latest. */
async function runOf(itemId: string) {
  return (await pool().query<{ scenarios_sha: string | null; features_lock_sha: string | null; signed_off_by: string | null }>(
    "select scenarios_sha, features_lock_sha, signed_off_by from run where item_id = $1 order by started_at desc limit 1", [itemId],
  )).rows[0];
}

async function labelsOf(c: Ctx, id: string): Promise<string[]> {
  return (await item(c, id)).labels;
}

async function subIssuesOf(c: Ctx, id: string): Promise<string[]> {
  polled(c);
  return c.subIssues.get(id) ?? [];
}

/** A child's readiness comments: every comment but a split proposal and a comment linking to children it filed. */
async function readinessComments(c: Ctx, title: string): Promise<string[]> {
  const ch = child(c, title);
  const linking = new Set(await linkComments(c, ch.externalId));
  return (await c.fake.comments(ch.externalId)).filter((b) => !b.startsWith(SPLIT_HEADING) && !linking.has(b));
}

async function theLinkComment(c: Ctx): Promise<string> {
  const found = await linkComments(c);
  assert.equal(found.length, 1, `comments linking to a child: ${found.length}`);
  return found[0];
}

async function everyCarries(c: Ctx, parentId: string, label: string): Promise<void> {
  const subs = await subIssuesOf(c, parentId);
  assert.ok(subs.length > 0, `#${parentId} has no sub-issues`);
  for (const id of subs) {
    const labels = await labelsOf(c, id);
    assert.ok(labels.includes(label), `child "${titleOf(c, id)}" doesn't carry "${label}", only: ${labels.join(", ") || "no label"}`);
  }
}

// --- Background and setup --------------------------------------------------------------------------------------------

Given("the readiness judge finds every child ready and not oversized", function () {
  const c = ctx(this);
  c.oversizedChildren.clear();
  c.failedChildren.clear();
});

Given("the repo's opt-in label is {string} instead", function (label: string) {
  ctx(this).label = label;
});

Given("the parent issue carries the label {string} instead of {string}", async function (label: string, old: string) {
  const c = ctx(this);
  await replaceItem(c, c.parentId!, (fi) => ({ labels: [...fi.labels.filter((l) => l !== old), label] }));
});

Given("the owner has done nothing since", async function () {
  // The owner has changed no child since the poll: each is still open and carries the labels it was filed with.
  const c = ctx(this);
  polled(c);
  assert.ok(c.filed.length > 0, "the factory has filed no child");
  for (const f of c.filed) {
    const fi = await item(c, f.externalId);
    assert.ok(!fi.closed, `child "${f.title}" is closed`);
    assert.deepEqual([...fi.labels].sort(), [...f.labels].sort(), `child "${f.title}"'s labels changed since it was filed`);
  }
});

// The step texts below are PBI 237's too, and cucumber can't scope a definition to a tag, so pbi-237.steps.ts defines
// each once and runs these for a scenario its harness isn't set up for.
export async function polledTwice(world: object): Promise<void> {
  const c = ctx(world);
  await c.driver!(c);
  await c.driver!(c);
}

Given("the factory's WIP limit is {int}", function (n: number) {
  ctx(this).wip = n;
});

Given("the readiness judge instead fails child {string} because {string}", function (title: string, reason: string) {
  ctx(this).failedChildren.set(title, reason);
});

Given("the readiness judge instead finds child {string} oversized", function (title: string) {
  ctx(this).oversizedChildren.add(title);
});

export function proposesChildSplit(world: object, title: string, table: DataTable): void {
  ctx(world).childReplies.set(title, splitReply(table));
}

Given("the coding model proposes a split of child {string} that leaves criterion {int} uncovered", function (title: string, n: number) {
  // Every criterion but n goes to a child, and a split needs two children, so the second takes the first's again.
  const c = ctx(this);
  // The child isn't filed yet: its criteria are the ones the parent's proposed split gives it.
  const proposed = (JSON.parse(c.reply) as { children: { title: string; criteria: number[] }[] }).children.find((ch) => ch.title === title);
  assert.ok(proposed, `the parent's split proposes no child "${title}"`);
  const count = proposed.criteria.length;
  const taken = Array.from({ length: count }, (_, i) => i + 1).filter((i) => i !== n);
  const kids = taken.map((i) => [i]);
  while (kids.length < 2) kids.push([taken[0]]);
  c.childReplies.set(title, JSON.stringify({
    children: kids.map((criteria, i) => ({ title: `${title} part ${i + 1}`, body: `Part ${i + 1} of ${title}`, criteria, needs: [] })),
  }));
});

Given("child {string} is done", async function (title: string) {
  const c = ctx(this);
  const ch = child(c, title);
  await replaceItem(c, ch.externalId, () => ({ closed: true }));
});

Given("child {string} is still open", async function (title: string) {
  const c = ctx(this);
  assert.ok(!(await item(c, child(c, title).externalId)).closed, `child "${title}" is closed`);
});

// --- Polling, scheduling and runs ----------------------------------------------------------------------------------

When("the factory polls the backlog again and schedules its work", long, async function () {
  await ctx(this).driver!(ctx(this));
  await schedule(this);
});

Given("the factory has polled the backlog again and scheduled its work", long, async function () {
  await ctx(this).driver!(ctx(this));
  await schedule(this);
});

When("the run for child {string} writes its scenarios", long, async function (title: string) {
  await writeScenarios(this, title);
});

Given("the run for child {string} has written its scenarios", long, async function (title: string) {
  await writeScenarios(this, title);
});

When("the owner signs off the scenarios of child {string}", long, async function (title: string) {
  // The owner approves through the decision path the dashboard and an /approve comment share, and the scheduler then
  // looks for work again. A child with no open sign-off question isn't applied, which the Thens that follow catch.
  await pool().query(
    `insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://unsigned.test/dev', $1, $1, 'owner', true)
     on conflict do nothing`, [OWNER],
  );
  const userId = (await pool().query<{ id: string }>(`select id from "user" where github_login = $1`, [OWNER])).rows[0].id;
  const found = await row(real(this), child(ctx(this), title).externalId);
  if (found) await withTx(pool(), (cl) => decide(cl, { itemId: found.id, userId, kind: "approve", text: "", via: "dashboard" }));
  await schedule(this);
});

// --- Thens ---------------------------------------------------------------------------------------------------------

Then("every one of the parent's sub-issues carries the label {string}", async function (label: string) {
  const c = ctx(this);
  await everyCarries(c, c.parentId!, label);
});

Then("every one of child {string}'s sub-issues carries the label {string}", async function (title: string, label: string) {
  const c = ctx(this);
  await everyCarries(c, child(c, title).externalId, label);
});

Then("the factory starts a run for child {string}", function (title: string) {
  const c = ctx(this);
  const id = child(c, title).externalId;
  assert.ok(c.started.has(id), `the factory started no run for child "${title}"; runs: ${[...c.started].map((i) => titleOf(c, i)).join(", ") || "none"}`);
});


Then("the readiness gate has checked child {string} against the repo's definition of ready", function (title: string) {
  const c = ctx(this);
  const id = child(c, title).externalId;
  const checks = c.judged.filter((j) => j.id === id);
  assert.ok(checks.length > 0, `the readiness gate never checked child "${title}"`);
  const want = parseCriteria(DOR).map((cr) => cr.text);
  for (const j of checks) assert.deepEqual(j.dor.criteria.map((cr) => cr.text), want);
});

Then("child {string} has a readiness comment that quotes {string}", async function (title: string, quote: string) {
  const found = await readinessComments(ctx(this), title);
  assert.equal(found.length, 1, `readiness comments on child "${title}": ${found.length}`);
  assert.ok(found[0].includes(quote), `the readiness comment doesn't quote "${quote}":\n${found[0]}`);
});

Then("child {string} has a readiness comment that says why its split was not proposed", async function (title: string) {
  const found = await readinessComments(ctx(this), title);
  assert.equal(found.length, 1, `readiness comments on child "${title}": ${found.length}`);
  assert.match(found[0], NO_SPLIT, `the readiness comment doesn't say why the split wasn't proposed:\n${found[0]}`);
});

Then("child {string} waits for sign-off on its scenarios", long, async function (title: string) {
  const it = await held(this, title);
  assert.equal(it.state, "SignOff", `child "${title}" isn't waiting for sign-off`);
  const open = await pool().query("select 1 from question where item_id = $1 and kind = 'sign_off' and answer is null and closed_at is null", [it.id]);
  assert.equal(open.rowCount, 1, `child "${title}" has no open sign-off question`);
});

Then("the run for child {string} builds nothing before the owner signs off", long, async function (title: string) {
  // The scheduler looked for work after the scenarios were reported: it started no cell to build, and the run's
  // scenarios aren't locked, which the factory does only on the owner's sign-off.
  const it = await held(this, title);
  assert.equal(cellsOf(this, title).length, 1, `the scheduler started ${cellsOf(this, title).length} cells for child "${title}", not only the one that wrote its scenarios`);
  assert.notEqual(it.state, "InProgress", `child "${title}" is running again before the owner signed off`);
  const run = await runOf(it.id);
  assert.ok(run?.scenarios_sha, `child "${title}"'s run reported no scenarios`);
  assert.equal(run.features_lock_sha, null, `child "${title}"'s scenarios were locked before the owner signed off`);
  assert.equal(run.signed_off_by, null, `child "${title}"'s run is signed off`);
});

Then("the run for child {string} goes on to build child {string}", long, async function (title: string, built: string) {
  const c = ctx(this);
  assert.equal(child(c, built).externalId, child(c, title).externalId);
  const it = await held(this, title);
  assert.equal(it.state, "InProgress", `child "${title}"'s run isn't building`);
  const run = await runOf(it.id);
  assert.ok(run?.signed_off_by, `child "${title}"'s run isn't signed off`);
  assert.equal(run.features_lock_sha, run.scenarios_sha, `child "${title}"'s scenarios weren't locked at the signed-off commit`);
  const cells = cellsOf(this, title);
  assert.equal(cells.length, 2, `the scheduler started ${cells.length} cells for child "${title}", not one more after the sign-off`);
  assert.equal(cells[1].RESUME_FROM, "red", `the cell started after the sign-off resumes from ${cells[1].RESUME_FROM}, not red`);
});

Then("that comment says the children went into the factory", async function () {
  const body = await theLinkComment(ctx(this));
  assert.match(body, SAYS_ENTERED, `the comment doesn't say the children went into the factory:\n${body}`);
});

Then("that comment does not say any child lacks the label {string}", async function (label: string) {
  const body = await theLinkComment(ctx(this));
  const lacks = new RegExp(`\\b(?:none of them|no child|not one)\\b[^.]*\\b(?:carries|carry|has|have)\\b[^.]*${label}|\\b(?:lacks?|without)\\b[^.]*${label}`, "i");
  assert.doesNotMatch(body, lacks, `the comment says a child lacks "${label}":\n${body}`);
});

Then("that comment does not ask the owner to add the label {string} to a child", async function (label: string) {
  const body = await theLinkComment(ctx(this));
  const asks = new RegExp(`\\badd (?:it|the [\`'"]?${label}[\`'"]? label)\\b|\\badd[^.]*\\blabel\\b`, "i");
  assert.doesNotMatch(body, asks, `the comment asks the owner to add "${label}":\n${body}`);
});

export async function childSubIssuesInOrder(world: object, title: string, table: DataTable): Promise<void> {
  const c = ctx(world);
  const subs = await subIssuesOf(c, child(c, title).externalId);
  assert.deepEqual(subs.map((id) => titleOf(c, id)), table.hashes().map((r) => r.title));
}

Then("child {string} has no sub-issues", async function (title: string) {
  const c = ctx(this);
  const subs = await subIssuesOf(c, child(c, title).externalId);
  assert.deepEqual(subs.map((id) => titleOf(c, id)), []);
});

// PBI 144's steps defined this until PBI 237 gave its children the opt-in label; only this feature still reads it.
Then("none of the parent's sub-issues carries the label {string}", async function (label: string) {
  const c = ctx(this);
  polled(c);
  for (const id of c.subIssues.get(c.parentId!) ?? []) {
    assert.ok(!(await item(c, id)).labels.includes(label), `child "${titleOf(c, id)}" carries "${label}"`);
  }
});

export async function childLacksLabel(world: object, title: string, label: string): Promise<void> {
  const c = ctx(world);
  assert.ok(!(await labelsOf(c, child(c, title).externalId)).includes(label), `child "${title}" still carries "${label}"`);
}

export async function childLinkComment(world: object, title: string): Promise<void> {
  const c = ctx(world);
  const found = await linkComments(c, child(c, title).externalId);
  assert.equal(found.length, 1, `comments on child "${title}" linking to a child: ${found.length}`);
}
