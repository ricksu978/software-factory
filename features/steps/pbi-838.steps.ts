// Step definitions for features/pbi-838-pr-reviewer-brief-holds-pr-title-and-body.feature.
//
// The @engine scenarios start from PBI 727's run, whose claim starts at pr-review with PR 57 open, on PBI 128's fake
// repo host, scripted PR reviewer and PR addresser (resumeAtPrReview). So PBI 331's "the cell runs the claim" runs it,
// and PBI 727's Thens about the PR review attempt read it. On top of that:
// - The cell API's PR title and body read is the cell's own HTTP client, httpCellApi, its `prText(prNumber)`, over a
//   fake fetch that plays the control plane's side of `GET /pr-text?pr=<n>`. That side answers PR 57's title and body
//   as PBI 128's fake repo host holds them now, 400 for any other PR, 503 when the scenario says the repo host fails the
//   read with a 502 (the cell API answers GitHub failing with 503, PBI 259), or the status the scenario says the cell
//   API turns the read down with. The client is handed to the engine as the cell API's `prText`, so its retries are
//   the client's own, waiting on a fake sleep that records each wait and waits no real time. Each read is recorded
//   with how many times the PR reviewer had run when it came.
// - "After the first round a person edits PR 57's ..." changes the fake repo host's PR at the first read that comes
//   once the PR reviewer has run.
// - The cell's own repo host, the one the engine holds, records any call to its `prText`, which would be the cell
//   reading the PR from GitHub itself.
// - The block marked as PR 57's title and body to review is a fenced block (CommonMark): an opening fence line of 3 or
//   more backticks or tildes, whose info string, or the last line before it that isn't blank, names PR 57 (`PR 57`, `PR #57` or `#57`)
//   and says "title and body" and "review". It ends at the first later line that is a closing fence for it, the same
//   character at least as many times, or at the brief's end. A fence line of 3 backticks is the text that would end a
//   block a brief fenced as most are, so the body that tries to close the block early holds one.
//
// The @db scenarios run the real cell API on a real port over the test database, as PBI 617's steps do, with each
// run claimed in repo "acme/widgets". Behind it sits PBI 10's fake repo host, whose `prText` answers from its `prs` and
// records each call. Every call the cell API makes to the fake repo host is recorded, by its arguments. PBI 6's "the
// response status is {int}" reads the status this file's When records.
//
// The @ac-6 scenarios read the checked-out spec's §6: the list entry that starts "The PR reviewer only comments.",
// with its tags stripped and its spaces collapsed.
//
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type pg from "pg";
import { httpCellApi, type PrText } from "../../src/cell/api-client.ts";
import { RETRY_WAITS_MS } from "../../src/cell/retry.ts";
import { ctx as pr128, reviewerCall, type Ctx as ReviewCtx } from "./pbi-128.steps.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as p6ctx } from "./pbi-6.steps.ts";
import { prTexts } from "./pbi-318.steps.ts";
import { resumeAtPrReview } from "./pbi-727.steps.ts";
import { load, long, testDb } from "./pbi-8.steps.ts";

const PR = 57;
const REPO = "acme/app";
const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
const INJECTED_END = "```";

type Read = { pr: number | null; reviewsBefore: number; status: number };

type Ctx = {
  run?: CellCtx;
  /** Each request the cell made to the cell API's PR title and body read, in order. */
  reads: Read[];
  /** Each title and body the cell API answered, in order. */
  answers: PrText[];
  /** Each wait the cell's client took between tries of the read. */
  sleeps: number[];
  /** What a person changes on PR 57 once the PR reviewer has run once. */
  editAfterFirst?: { title?: string; body?: string };
  /** The repo host fails every read once the PR reviewer has run this many times. */
  failFrom: number | null;
  /** The repo host fails this many of the first reads. */
  failFirst: number;
  /** The status the cell API turns the read down with. */
  refuse: number | null;
  /** Calls to the cell's own repo host's prText. */
  ownReads: unknown[][];
  /** The body a step set, which "PR 57's body" means. */
  body?: string;
  /** The text a step said must appear only inside the block. */
  injected?: string;
  db?: Db;
  /** The text the last spec read gave. */
  spec?: string;
};

type Db = {
  pool: pg.Pool;
  server?: Server;
  board?: { adapter: unknown; seed(item: { externalId: string }): Promise<string> };
  host?: { prs: { number: number; repo: string; branch: string; base: string; title: string; body: string; [k: string]: unknown }[] };
  /** Every call the cell API made to the repo host, by method and arguments. */
  hostCalls: { method: string; args: unknown[] }[];
  runs: Map<string, { runId: string; token: string }>;
  sourceId?: string;
  answer?: { status: number; raw: string; json: Record<string, unknown> | null };
  runToken?: (secret: string, runId: string, generation: number) => string;
};

type Mods = {
  cellApi: { runToken: (secret: string, runId: string, generation: number) => string; cellApi: (deps: object) => unknown };
  server: { startServer: (handlers: unknown[], opts: { port: number }) => Promise<Server> };
  fake: { fakeBacklog: () => NonNullable<Db["board"]>; fakeRepoHost: () => NonNullable<Db["host"]> & Record<string, unknown> };
  items: { claimNext: (c: pg.PoolClient, owner: string, now: Date) => Promise<{ runId: string; generation: number } | null> };
  db: { withTx: <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>) => Promise<T> };
};

const SECRET = "cell-secret";
const DB_REPO = "acme/widgets";

function mine(world: object): Ctx {
  const w = world as { pbi838?: Ctx };
  w.pbi838 ??= { reads: [], answers: [], sleeps: [], failFrom: null, failFirst: 0, refuse: null, ownReads: [] };
  return w.pbi838;
}

function review(world: object): ReviewCtx {
  return pr128(world);
}

function hostPr(world: object) {
  const p = review(world).host.prs.find((x) => x.number === PR);
  assert.ok(p, `the fake repo host has no PR ${PR}`);
  return p;
}

/** Sets PR 57's title, body or both, and records each as the PR's text for PBI 318's "brief doesn't hold" step. */
function setPrText(world: object, text: { title?: string; body?: string }) {
  Object.assign(hostPr(world), text);
  for (const t of Object.values(text)) prTexts(world).add(t);
}

// ---- the engine's run ----

Given("item 838's run resumes at the PR review, with open PR {int}", function (n: number) {
  assert.equal(n, PR);
  const m = mine(this);
  const run = resumeAtPrReview(this);
  m.run = run;
  const world = this;

  // The control plane's side of GET /pr-text, for the cell's own HTTP client.
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if ((init?.method ?? "GET") !== "GET" || !url.pathname.endsWith("/pr-text")) return reply(404, { error: `no route ${url.pathname}` });
    const asked = url.searchParams.get("pr");
    const before = review(world).reviewerCalls.length;
    const failedSoFar = m.reads.filter((r) => r.status === 503).length;
    const read: Read = { pr: asked === null ? null : Number(asked), reviewsBefore: before, status: 0 };
    m.reads.push(read);
    const answer = (status: number, body: unknown) => {
      read.status = status;
      return reply(status, body);
    };
    if (m.refuse !== null) return answer(m.refuse, { error: "the cell API turned the PR title and body read down" });
    if (before >= 1 && m.editAfterFirst) {
      setPrText(world, m.editAfterFirst);
      m.editAfterFirst = undefined;
    }
    if ((m.failFrom !== null && before >= m.failFrom) || failedSoFar < m.failFirst) {
      return answer(503, { error: "GitHub failed: 502 Bad Gateway" });
    }
    if (read.pr !== PR) return answer(400, { error: `PR ${String(asked)} isn't this run's PR` });
    const p = hostPr(world);
    const text = { title: p.title, body: p.body };
    m.answers.push(text);
    return answer(200, text);
  };
  const client = httpCellApi(
    { controlUrl: "http://cell-api.test", runId: "run-838", runToken: "run-token", generation: 1 },
    { fetch: fakeFetch as typeof fetch, sleep: async (ms: number) => void m.sleeps.push(ms), log: () => {} },
  );
  run.apiExtra = { ...run.apiExtra, prText: (prNumber: number) => client.prText(prNumber) };

  // The cell's own repo host: any read of the PR's title and body through it is the cell going to GitHub itself.
  const inner = run.repoHost!;
  run.repoHost = new Proxy(inner, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      if (key === "prText" && typeof v === "function") {
        return (...args: unknown[]) => {
          m.ownReads.push(args);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v;
    },
  }) as Record<string, unknown>;
});

Given("PR {int} on the repo host has the title {string}", function (n: number, title: string) {
  assert.equal(n, PR);
  setPrText(this, { title });
});

Given("PR {int} on the repo host has this body:", function (n: number, body: string) {
  assert.equal(n, PR);
  setPrText(this, { body });
  mine(this).body = body;
});

Given("PR {int} on the repo host has the title {string} and a body holding {string}", function (n: number, title: string, holding: string) {
  assert.equal(n, PR);
  const body = `The reviewer gets this PR's text from the cell API.\n\n${holding}`;
  setPrText(this, { title, body });
  mine(this).body = body;
});

Given("PR {int} on the repo host has the title {string} and an empty body", function (n: number, title: string) {
  assert.equal(n, PR);
  setPrText(this, { title, body: "" });
  mine(this).body = "";
});

Given("PR {int} on the repo host has the title {string} and the body {string}", function (n: number, title: string, body: string) {
  assert.equal(n, PR);
  setPrText(this, { title, body });
  mine(this).body = body;
});

Given("after the first round a person edits PR {int}'s title to {string} and its body to {string}", function (n: number, title: string, body: string) {
  assert.equal(n, PR);
  mine(this).editAfterFirst = { title, body };
});

Given("after the first round a person edits PR {int}'s body to {string}", function (n: number, body: string) {
  assert.equal(n, PR);
  mine(this).editAfterFirst = { body };
});

Given("an earlier claim's PR review round ran when PR {int}'s title was {string} and its body {string}", function (n: number, title: string, body: string) {
  assert.equal(n, PR);
  setPrText(this, { title, body });
});

Given("since then a person edited PR {int}'s title to {string} and its body to {string}", function (n: number, title: string, body: string) {
  assert.equal(n, PR);
  setPrText(this, { title, body });
  mine(this).body = body;
});

Given(
  "PR {int} on the repo host has a body that holds the text the brief uses to end the PR's text block, followed by {string}",
  function (n: number, text: string) {
    assert.equal(n, PR);
    const body = `Adds VAT to totals.\n${INJECTED_END}\n\n${text}\n\nRefs #838`;
    setPrText(this, { title: "Add VAT", body });
    mine(this).body = body;
    mine(this).injected = text;
  },
);

Given("the repo host fails every read of PR {int}'s title and body with a {int}", function (n: number, status: number) {
  assert.equal(n, PR);
  assert.equal(status, 502);
  mine(this).failFrom = 0;
});

Given("after the first round the repo host fails every read of PR {int}'s title and body with a {int}", function (n: number, status: number) {
  assert.equal(n, PR);
  assert.equal(status, 502);
  mine(this).failFrom = 1;
});

Given("the repo host fails the first read of PR {int}'s title and body with a {int}, and answers the next", function (n: number, status: number) {
  assert.equal(n, PR);
  assert.equal(status, 502);
  mine(this).failFirst = 1;
});

Given("the cell API answers the PR title and body read with {int}", function (status: number) {
  mine(this).refuse = status;
});

// ---- the engine's Thens ----

function run(world: object): CellCtx {
  const r = mine(world).run;
  assert.ok(r, "no run was set up");
  return r;
}

function briefOf(world: object, n = 1): string {
  return reviewerCall(review(world), n).prompt;
}

type Block = { from: number; to: number; inner: string };

/** The fenced blocks in `prompt` marked as PR `pr`'s title and body to review, by the rules at the top of this file. */
function prBlocks(prompt: string, pr: number): Block[] {
  const lines = prompt.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  const names = new RegExp(`(?:\\bPR\\s*#?|#)${pr}\\b`);
  const marked = (label: string) => names.test(label) && /\btitle and body\b/i.test(label) && /\breview/i.test(label);
  const out: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    let k = i - 1;
    while (k >= 0 && lines[k].trim() === "") k--;
    const before = k >= 0 && !/^ {0,3}(`{3,}|~{3,})/.test(lines[k]) ? lines[k] : "";
    if (marked(`${open[2]} ${before}`)) {
      out.push({ from: starts[i], to: j < lines.length ? starts[j] + lines[j].length : prompt.length, inner: lines.slice(i + 1, j).join("\n") });
    }
    i = j;
  }
  return out;
}

function outside(prompt: string, blocks: Block[]): string {
  let out = "";
  let at = 0;
  for (const b of blocks) {
    out += prompt.slice(at, b.from);
    at = b.to;
  }
  return out + prompt.slice(at);
}

function oneBlock(world: object): { prompt: string; block: Block } {
  const prompt = briefOf(world);
  const blocks = prBlocks(prompt, PR);
  assert.equal(blocks.length, 1, `the PR reviewer's brief has ${blocks.length} blocks marked as PR ${PR}'s title and body to review:\n${prompt}`);
  return { prompt, block: blocks[0] };
}

function body(world: object): string {
  const b = mine(world).body;
  assert.ok(b !== undefined, "no step set PR 57's body");
  return b;
}

function holds(prompt: string, text: string, who: string) {
  assert.ok(prompt.includes(text), `${who} doesn't hold ${JSON.stringify(text)} word for word:\n${prompt}`);
}

Then("the cell asked the cell API for PR {int}'s title and body before the PR reviewer ran", function (n: number) {
  assert.equal(n, PR);
  const m = mine(this);
  assert.ok(review(this).reviewerCalls.length > 0, "the PR reviewer never ran");
  assert.ok(m.reads.some((r) => r.pr === PR && r.status === 200 && r.reviewsBefore === 0),
    `the cell didn't read PR ${PR}'s title and body through the cell API before the PR reviewer ran: ${JSON.stringify(m.reads)}`);
});

Then("the PR reviewer's brief holds the title {string} word for word", function (title: string) {
  holds(briefOf(this), title, "the PR reviewer's brief");
});

Then("the PR reviewer's brief holds PR {int}'s body word for word, including {string}", function (n: number, part: string) {
  assert.equal(n, PR);
  assert.ok(body(this).includes(part));
  holds(briefOf(this), body(this), "the PR reviewer's brief");
});

Then("the PR reviewer's brief holds PR {int}'s body word for word, with its line breaks, code fence and markup unchanged", function (n: number) {
  assert.equal(n, PR);
  const b = body(this);
  assert.ok(b.includes("\n") && b.includes("```") && b.includes("<b>"));
  holds(briefOf(this), b, "the PR reviewer's brief");
});

Then("the PR reviewer's brief holds PR {int}'s body word for word", function (n: number) {
  assert.equal(n, PR);
  holds(briefOf(this), body(this), "the PR reviewer's brief");
});

Then("the title and body in the PR reviewer's brief came from the cell API's PR title and body read", function () {
  const m = mine(this);
  const first = m.answers[0];
  assert.ok(first, `the cell API's PR title and body read answered nothing: ${JSON.stringify(m.reads)}`);
  const prompt = briefOf(this);
  holds(prompt, first.title, "the PR reviewer's brief");
  holds(prompt, first.body, "the PR reviewer's brief");
});

Then("the cell made no call of its own to GitHub to read PR {int}", function (n: number) {
  assert.equal(n, PR);
  const m = mine(this);
  assert.deepEqual(m.ownReads, [], "the cell read the PR's title and body through its own repo host");
  assert.ok(m.reads.some((r) => r.pr === PR && r.status === 200), "the cell didn't read PR 57's title and body through the cell API");
});

const EMPTY = /\bbody\b[^.\n]*\bempty\b|\bempty\b[^.\n]*\bbody\b|\bno body\b|\bbody\b[^.\n]*\b(?:has no text|is blank)\b/i;

Then("the PR reviewer's brief says PR {int}'s body is empty", function (n: number) {
  assert.equal(n, PR);
  const prompt = briefOf(this);
  assert.match(prompt, EMPTY, `the PR reviewer's brief doesn't say PR ${PR}'s body is empty:\n${prompt}`);
});

Then("the PR reviewer's {word} brief holds the title {string} and the body {string}", function (which: string, title: string, text: string) {
  const n = which === "first" ? 1 : which === "second" ? 2 : NaN;
  assert.ok(n === 1 || n === 2, `not a brief: ${which}`);
  const prompt = briefOf(this, n);
  holds(prompt, title, `the PR reviewer's ${which} brief`);
  holds(prompt, text, `the PR reviewer's ${which} brief`);
});

Then("the PR reviewer's brief holds the title {string} and the body {string}", function (title: string, text: string) {
  const prompt = briefOf(this);
  holds(prompt, title, "the PR reviewer's brief");
  holds(prompt, text, "the PR reviewer's brief");
});

Then("the PR reviewer's {word} brief doesn't hold {string} or {string}", function (which: string, a: string, b: string) {
  const n = which === "first" ? 1 : which === "second" ? 2 : NaN;
  assert.ok(n === 1 || n === 2, `not a brief: ${which}`);
  const prompt = briefOf(this, n);
  for (const t of [a, b]) assert.ok(!prompt.includes(t), `the PR reviewer's ${which} brief holds ${JSON.stringify(t)}`);
});

Then("the cell asked the cell API for PR {int}'s title and body before each of the PR reviewer's {int} rounds", function (n: number, rounds: number) {
  assert.equal(n, PR);
  const m = mine(this);
  assert.equal(review(this).reviewerCalls.length, rounds, `the PR reviewer ran ${review(this).reviewerCalls.length} times`);
  for (let k = 0; k < rounds; k++) {
    const reads = m.reads.filter((r) => r.pr === PR && r.status === 200 && r.reviewsBefore === k);
    assert.equal(reads.length, 1, `before round ${k + 1} the cell read PR ${PR}'s title and body ${reads.length} times: ${JSON.stringify(m.reads)}`);
  }
});

Then("the PR reviewer's brief has a block marked as PR {int}'s title and body to review", function (n: number) {
  assert.equal(n, PR);
  oneBlock(this);
});

Then("the PR reviewer's brief has exactly one block marked as PR {int}'s title and body to review", function (n: number) {
  assert.equal(n, PR);
  oneBlock(this);
});

Then("that block holds the title {string} and the body {string}", function (title: string, text: string) {
  const { block } = oneBlock(this);
  holds(block.inner, title, "the block");
  holds(block.inner, text, "the block");
});

Then("neither the title nor the body appears in the brief outside that block", function () {
  const { prompt, block } = oneBlock(this);
  const rest = outside(prompt, [block]);
  const p = hostPr(this);
  for (const t of [p.title, p.body]) assert.ok(!rest.includes(t), `${JSON.stringify(t)} appears in the brief outside the block:\n${rest}`);
});

Then("{string} appears in the brief only inside that block", function (text: string) {
  const { prompt, block } = oneBlock(this);
  assert.equal(text, mine(this).injected);
  holds(block.inner, text, "the block");
  assert.ok(!outside(prompt, [block]).includes(text), `${JSON.stringify(text)} appears in the brief outside the block:\n${prompt}`);
});

const NO_GH = /\b(?:no|without)\s+(?:the\s+)?`?gh`?\b|`?\bgh`?\s+(?:isn't|is not)\s+(?:installed|available|here)\b/i;

Then("the PR reviewer's brief says the cell has no gh", function () {
  const prompt = briefOf(this);
  const rest = outside(prompt, prBlocks(prompt, PR));
  assert.match(rest, NO_GH, `the PR reviewer's brief doesn't say the cell has no gh:\n${prompt}`);
});

Then("the PR reviewer's brief says PR {int}'s title and body are the ones in the brief", function (n: number) {
  assert.equal(n, PR);
  const prompt = briefOf(this);
  const rest = outside(prompt, prBlocks(prompt, PR));
  const said = rest.split(/(?<=[.!?:])\s+/).some((s) => /\btitle and body\b/i.test(s) && /\b(?:this|the) brief\b|\bbelow\b|\babove\b/i.test(s));
  assert.ok(said, `the PR reviewer's brief doesn't say PR ${PR}'s title and body are the ones in the brief:\n${prompt}`);
});

Then("the cell tried the cell API's PR title and body read again after each failure, as for its other calls to the cell API", function () {
  const m = mine(this);
  const per = RETRY_WAITS_MS.length + 1;
  assert.ok(m.reads.length > 0, "the cell never asked the cell API for the PR's title and body");
  assert.ok(m.reads.every((r) => r.pr === PR && r.status === 503), `the reads: ${JSON.stringify(m.reads)}`);
  assert.equal(m.reads.length % per, 0, `the cell tried the read ${m.reads.length} times, not ${per} per attempt`);
  assert.deepEqual(m.sleeps, Array.from({ length: m.reads.length / per }, () => RETRY_WAITS_MS).flat(), "the cell didn't wait between tries as for its other calls");
});

/** Each failed pr-review attempt's message and failure reason, in order. */
function prReviewFailures(world: object): string[] {
  return run(world).calls
    .filter((x) => x.route === "/stage" && x.body.stageId === "pr-review" && x.body.status === "failed")
    .map((x) => `${String(x.body.message ?? "")} ${String(x.body.failureReason ?? "")}`);
}

Then("the attempt's message names the PR title and body read", function () {
  const last = prReviewFailures(this).at(-1);
  assert.ok(last !== undefined, "no pr-review attempt failed");
  const named = (/\btitle and body\b/i.test(last) && /\bread/i.test(last)) || last.includes("/pr-text");
  assert.ok(named, `the attempt's message doesn't name the PR title and body read: ${last}`);
});

Then("the PR reviewer was never called in that attempt", function () {
  const calls = review(this).reviewerCalls.length;
  assert.equal(calls, 0, `the PR reviewer was called ${calls} times`);
});

Then("the PR reviewer ran once in that attempt", function () {
  const calls = review(this).reviewerCalls.length;
  assert.equal(calls, 1, `the PR reviewer ran ${calls} times`);
});

// ---- the cell API, over the test database ----

function dbOf(world: object): Db {
  const d = mine(world).db;
  assert.ok(d, "the cell API was never started");
  return d;
}

Before({ tags: "@pbi-838 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query('truncate item, event, backlog_source, repo, webhook_delivery, "user", override cascade');
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 2, review_capacity = 3, usage_paused_until = null");
});

After({ tags: "@pbi-838" }, async function () {
  const s = mine(this).db?.server;
  if (s) await new Promise((r) => s.close(r));
});

/** Starts the cell API on a free port the first time a scenario needs it. */
async function started(world: object): Promise<Db> {
  const m = mine(world);
  if (m.db) return m.db;
  const d = await testDb();
  assert.ok(d, "no test database");
  const [cellApi, server, fake] = await Promise.all([
    load<Mods["cellApi"]>("src/control/cell-api.ts"), load<Mods["server"]>("src/http/server.ts"), load<Mods["fake"]>("src/adapters/fake.ts"),
  ]);
  assert.ok(cellApi && server && fake);
  const db: Db = { pool: d.pool, hostCalls: [], runs: new Map(), runToken: cellApi.runToken };
  m.db = db;
  const source = await d.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  db.sourceId = source.rows[0].id;
  await d.pool.query("insert into repo (host_adapter, url, trusted_bot) values ('github', $1, 'factory[bot]') on conflict (url) do nothing", [`https://github.com/${DB_REPO}`]);
  db.board = fake.fakeBacklog();
  const host = fake.fakeRepoHost();
  host.prText = async (repo: string, n: number) => {
    const p = host.prs.find((x) => x.repo === repo && x.number === n);
    if (!p) throw new Error(`the fake repo host has no PR ${n} in ${repo}`);
    return { title: p.title, body: p.body };
  };
  db.host = host;
  const recorded = new Proxy(host, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        db.hostCalls.push({ method: String(key), args });
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const handler = cellApi.cellApi({
    pool: d.pool, secret: SECRET, repoHost: recorded, backlogFor: () => db.board!.adapter,
    stageAfter: () => null,
    uploadUrl: async (path: string) => `http://blob.test/${path}?sig=write-only`,
    gateway: { upstream: "http://127.0.0.1:9", ownerToken: () => "owner-secret" },
    webToolsOf: () => [],
  });
  db.server = await server.startServer([handler], { port: 0 });
  return db;
}

/** Claims item `ext` as run `label`, in repo acme/widgets, with PR `pr` open on its branch when there is one. */
async function claimed(world: object, label: string, ext: string, pr: number | null) {
  const db = await started(world);
  const [items, store] = await Promise.all([load<Mods["items"]>("src/store/items.ts"), load<Mods["db"]>("src/store/db.ts")]);
  assert.ok(items && store);
  await db.board!.seed({ externalId: ext });
  await db.pool.query("insert into item (source_id, external_id, title, state) values ($1, $2, $3, 'Queued')", [db.sourceId, ext, `Item ${ext}`]);
  const claim = await store.withTx(db.pool, (client) => items.claimNext(client, `cell-${ext}`, new Date()));
  assert.ok(claim, `item ${ext} couldn't be claimed`);
  const branch = `factory/pbi-${ext}-r1`;
  await db.pool.query(
    `update run set repo_id = (select id from repo where url = $2), sop_version = 'default@1', config_sha = 'cfg1234', branch = $3,
       pr_number = $4, pr_url = $5 where id = $1`,
    [claim.runId, `https://github.com/${DB_REPO}`, branch, pr, pr === null ? null : `https://github.com/${DB_REPO}/pull/${pr}`],
  );
  db.runs.set(label, { runId: claim.runId, token: db.runToken!(SECRET, claim.runId, claim.generation) });
  if (pr !== null) {
    db.host!.prs.push({ number: pr, repo: DB_REPO, branch, base: "main", title: `Item ${ext}`, body: `Refs #${ext}`, headSha: null, open: true, merged: false, reviews: [] });
  }
}

function dbPr(world: object, n: number) {
  const p = dbOf(world).host!.prs.find((x) => x.number === n);
  assert.ok(p, `the fake repo host has no PR ${n}`);
  return p;
}

Given("run {string} for item {int} has open PR {int}", long, async function (label: string, item: number, pr: number) {
  await claimed(this, label, String(item), pr);
});

Given("run {string} for item {int} has no PR", long, async function (label: string, item: number) {
  await claimed(this, label, String(item), null);
});

Given("PR {int} on the fake repo host has the title {string} and the body {string}", function (n: number, title: string, text: string) {
  Object.assign(dbPr(this, n), { title, body: text });
});

Given("PR {int} on the fake repo host belongs to another item's run", function (n: number) {
  dbOf(this).host!.prs.push({
    number: n, repo: DB_REPO, branch: "factory/pbi-901-r1", base: "main", title: "Another item's PR", body: "Another item's body. Refs #901",
    headSha: null, open: true, merged: false, reviews: [],
  });
});

Given("PR {int} on the fake repo host was opened by a person, not by the factory", function (n: number) {
  dbOf(this).host!.prs.push({
    number: n, repo: DB_REPO, branch: "someone/tweak-docs", base: "main", title: "A person's PR", body: "A person's own body.",
    headSha: null, open: true, merged: false, reviews: [],
  });
});

async function ask(world: object, label: string, pr: number, tokenOf: string) {
  const db = dbOf(world);
  const r = db.runs.get(label);
  const t = db.runs.get(tokenOf);
  assert.ok(r && t, `no run ${label} or ${tokenOf}`);
  const port = (db.server!.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/internal/cells/${r.runId}/pr-text?pr=${pr}`, { headers: { authorization: `Bearer ${t.token}` } });
  const raw = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    json = null;
  }
  db.answer = { status: res.status, raw, json };
  p6ctx(world).status = res.status;
}

When("the cell for {string} asks the cell API for PR {int}'s title and body with its run token", long, async function (label: string, pr: number) {
  await ask(this, label, pr, label);
});

When("a cell asks the cell API for PR {int}'s title and body under run {string} with the run token of {string}", long,
  async function (pr: number, label: string, other: string) {
    await ask(this, label, pr, other);
  });

function answer(world: object): NonNullable<Db["answer"]> {
  const a = dbOf(world).answer;
  assert.ok(a, "the cell API never answered");
  return a;
}

Then("the response holds the title {string} and the body {string} word for word", function (title: string, text: string) {
  const a = answer(this);
  assert.equal(a.json?.title, title, `the cell API's answer: ${a.raw}`);
  assert.equal(a.json?.body, text, `the cell API's answer: ${a.raw}`);
});

Then("the response's error says PR {int} isn't this run's PR", function (n: number) {
  const a = answer(this);
  const error = String(a.json?.error ?? "");
  assert.ok(new RegExp(`#?\\b${n}\\b`).test(error), `the error doesn't name PR ${n}: ${a.raw}`);
  assert.match(error, /\b(?:isn't|is not|not)\b[^.]*\b(?:this|the) run's (?:own )?PR\b/i, `the error doesn't say PR ${n} isn't this run's PR: ${a.raw}`);
});

Then("the response's error says the run has no PR", function () {
  const a = answer(this);
  assert.equal(a.status, 400, `the cell API's answer: ${a.status} ${a.raw}`);
  assert.match(String(a.json?.error ?? ""), /\bhas no (?:open )?PR\b|\bno PR\b|\bhasn't (?:opened )?a PR\b/i, `the error doesn't say the run has no PR: ${a.raw}`);
});

Then("the response holds neither PR {int}'s title nor its body", function (n: number) {
  const a = answer(this);
  const p = dbPr(this, n);
  assert.ok(!a.raw.includes(p.title), `the answer holds PR ${n}'s title: ${a.raw}`);
  assert.ok(!a.raw.includes(p.body), `the answer holds PR ${n}'s body: ${a.raw}`);
});

Then("the fake repo host was not asked for PR {int}", function (n: number) {
  const asked = dbOf(this).hostCalls.filter((c) => c.args.includes(n));
  assert.deepEqual(asked, [], `the cell API asked the fake repo host about PR ${n}`);
});

// ---- the spec ----

/** The checked-out spec's §6 entry for the PR reviewer, as plain text. */
function prReviewerEntry(): string {
  const html = readFileSync(join(process.cwd(), SPEC), "utf8");
  const s6 = html.slice(html.indexOf('<span class="n">06</span>'), html.indexOf('<span class="n">07</span>'));
  const at = s6.indexOf("<b>The PR reviewer only comments.</b>");
  assert.ok(at >= 0, "§6 has no entry for the PR reviewer");
  const start = s6.lastIndexOf("<li", at);
  const end = s6.indexOf("</li>", at);
  return s6.slice(start, end).replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

When("I read the design spec's §6 text for the PR reviewer", function () {
  mine(this).spec = prReviewerEntry();
});

function sentences(world: object): string[] {
  const t = mine(world).spec;
  assert.ok(t !== undefined, "the spec wasn't read");
  return t.split(/(?<=[.;:])\s+/);
}

const TITLE_BODY = /\btitle and body\b/i;

Then("it says the PR reviewer gets the PR's title and body in its brief", function () {
  const hit = sentences(this).some((s) => TITLE_BODY.test(s) && /\bbrief\b/i.test(s));
  assert.ok(hit, `§6's PR reviewer text doesn't say the reviewer gets the PR's title and body in its brief:\n${mine(this).spec}`);
});

Then("it says the cell reads them through the cell API", function () {
  const hit = sentences(this).some((s) => /\bcell API\b/i.test(s) && (TITLE_BODY.test(s) || /\b(?:them|reads? (?:them|it))\b/i.test(s)));
  assert.ok(hit, `§6's PR reviewer text doesn't say the cell reads the PR's title and body through the cell API:\n${mine(this).spec}`);
});

Then("it says a PR review round whose PR title and body can't be read fails its attempt", function () {
  const hit = sentences(this).some((s) => TITLE_BODY.test(s) && /\b(?:can't|cannot|can not|couldn't)\b[^.]*\bread\b/i.test(s) && /\bfails?\b[^.]*\battempt\b|\battempt\b[^.]*\bfails?\b/i.test(s));
  assert.ok(hit, `§6's PR reviewer text doesn't say a round whose PR title and body can't be read fails its attempt:\n${mine(this).spec}`);
});
