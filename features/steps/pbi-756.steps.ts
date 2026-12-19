// Step definitions for features/pbi-756-failure-reason-on-every-failed-attempt.feature.
//
// Every scenario runs the engine through PBI 18's harness (setUp, runTheCell): a real temporary git repo cloned from a
// bare origin, a recording cell API, a scripted agent and a fake repo host. The Background's run holds the signed-off
// feature file, its PR is open as #7, and a trusted reviewer's comment waits on it, so address has something to
// address. "The run resumes at the <stage> stage" is the claim's next stage.
//
// The scripted agent answers the resumed stage's own call, the one that names "factory-pr-addresser" at address, or a
// stage's own prompted call at red and green. Every other call goes to PBI 18's agent. The ways an attempt fails:
// - "The agent ends its attempt by saying it failed": the call ends with an error result, ok false, after the messages
//   the scenario names, each an assistant message in its transcript. Its text is the last of them, or empty with none.
// - "The agent's process exits with code N before it sends any message": the call's messages are folded by the real
//   runner (src/agent/run.ts's foldMessages) from a stream that throws as the SDK does when the Claude Code process
//   exits non-zero before its first message: "Claude Code process exited with code N".
// - "The <stage> stage's time limit is N minutes" sets the stage's `timeout` in the SOP to `Nm`, as green's `90m`.
//   The engine then runs on a fake clock, whose sleep moves it on by the time slept. "The agent is still working when N
//   minutes have passed": the call moves the fake clock on by N minutes and one millisecond and keeps working until its
//   signal aborts it. Aborted, it ends with ok false, as an aborted call does, its text the last message it said, if
//   any. A call nothing aborts finishes on its own, ok, a second later.
// - "The engine hits the unexpected error E during the attempt": the stage's agent call throws an Error with E as its
//   message. The real runner never throws, so the engine didn't expect it.
//
// A non-@db scenario's attempt record is the attempt's last /stage report, other than its `started` one, that the cell
// sent: its status, and its failure reason, the report's `failureReason`.
//
// The @db scenarios record the attempts through the control plane's real cell API (src/control/cell-api.ts) on PBI 4's
// test database, for an item InProgress in this cell whose run is the scenario's own. "The cell runs each of those
// attempts" runs one claim per row, each in a fresh repo from the Background's, resuming at the row's stage with that
// stage's retries set to 0, so it runs one attempt, numbered on from the run's earlier attempts at that stage. The
// /stage reports of that stage the claim sent go to the real cell API, in order. "The engine records <stage> attempt N
// as failed without giving it a reason" sends that attempt's started report and then a failed one with no message and
// no failure reason, as the engine's reports are shaped. "The run's records are read back" reads the run's stage_run
// rows. From then on an attempt record is the attempt's row: its status, and its failure reason, `failure_reason`.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { foldMessages } from "../../src/agent/run.ts";
import { loadSop, stageAfter } from "../../src/config/sop.ts";
import { cellApi, runToken } from "../../src/control/cell-api.ts";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { serveCells } from "./pbi-140.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const ADDRESSER = "factory-pr-addresser";
const MIN = 60_000;
const SECRET = "pbi-756-cell-secret";
const SOP_TEXT = readFileSync(join(process.cwd(), "sop/default.yml"), "utf8");

/** How the resumed stage's agent call ends. */
type Ending =
  | { kind: "failed"; said: string[] }
  | { kind: "exit"; code: number }
  | { kind: "still-working"; said: string[]; minutes: number }
  | { kind: "error"; text: string };

type AttemptRecord = { stageId: string; attempt: number; status: string; failureReason: string | null | undefined };

type Mine = {
  /** The stage the scripted agent answers for. */
  stage: string;
  /** The messages the agent says before it ends, in order. */
  said: string[];
  ending: Ending | null;
  /** Each stage's time limit the scenario set, in minutes. */
  limits: Map<string, number>;
  /** The fake clock, in ms, once a time limit is set. */
  clock: number;
  /** The temp repos of earlier claims, which PBI 18's After doesn't remove. */
  roots: string[];
  // @db
  server: Server | null;
  runId: string | null;
  generation: number;
  /** The cell API's answers to the reports sent it, in order. */
  answers: { status: number; body: string; report: Record<string, unknown> }[];
  /** The run's stage_run rows, once read back. */
  records: AttemptRecord[] | null;
};

function mine(world: object): Mine {
  const w = world as { pbi756?: Mine };
  w.pbi756 ??= { stage: "address", said: [], ending: null, limits: new Map(), clock: Date.parse("2026-12-18T09:00:00Z"), roots: [],
    server: null, runId: null, generation: 1, answers: [], records: null };
  return w.pbi756;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

// ---- the scripted agent ----

const assistant = (text: string) => JSON.stringify({ type: "assistant", message: { id: `m-${text.length}-${text.slice(0, 8)}`, content: [{ type: "text", text }] } });
const failedResult = () => JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
const transcript = (lines: string[]) => lines.map((l) => `${l}\n`).join("");

function isStageCall(c: CellCtx, stage: string, a: { agent?: string; mode: string }): boolean {
  if (c.stage !== stage || a.mode !== "cell") return false;
  return stage === "address" ? a.agent === ADDRESSER : a.agent === undefined;
}

async function stillWorking(m: Mine, said: string[], minutes: number, a: { model: string; signal?: AbortSignal }) {
  m.clock += minutes * MIN + 1;
  const signal = a.signal;
  const aborted = await new Promise<boolean>((done) => {
    if (signal?.aborted) return done(true);
    const t = setTimeout(() => done(false), 1_000);
    signal?.addEventListener("abort", () => { clearTimeout(t); done(true); }, { once: true });
  });
  const lines = said.map(assistant);
  if (aborted) return { ok: false, text: said.at(-1) ?? "", costUsd: 0, tokensIn: 0, tokensOut: 0, model: a.model, limit: null, usage: null, transcript: transcript(lines) };
  return { ok: true, text: "done", costUsd: 0, tokensIn: 0, tokensOut: 0, model: a.model, limit: null, usage: null, transcript: transcript([...lines, assistant("done")]) };
}

/** Puts the scripted agent, the time limits and the fake clock on the run. */
function script(world: object, c: CellCtx): void {
  const m = mine(world);
  const stage = m.stage;
  c.agent = async (a, base) => {
    if (!isStageCall(c, stage, a) || !m.ending) return base(a);
    const e = m.ending;
    switch (e.kind) {
      case "failed": {
        const lines = [...e.said.map(assistant), failedResult()];
        return { ok: false, text: e.said.at(-1) ?? "", costUsd: 0.1, tokensIn: 10, tokensOut: 5, model: a.model, limit: null, usage: null, transcript: transcript(lines) };
      }
      case "exit": {
        // The SDK throws on the CLI's non-zero exit, before any message here, and the runner keeps what it folded.
        const code = e.code;
        async function* dies(): AsyncGenerator<never> { throw new Error(`Claude Code process exited with code ${code}`); }
        const r = await foldMessages(dies() as never);
        return { ...r, model: a.model };
      }
      case "still-working":
        return stillWorking(m, e.said, e.minutes, a);
      case "error":
        throw new Error(e.text);
    }
  };
  if (m.limits.size) {
    c.editSop = ((edit) => (sop: any) => {
      edit?.(sop);
      for (const [id, minutes] of m.limits) sop.stages.find((s: { id: string }) => s.id === id).timeout = `${minutes}m`;
    })(c.editSop);
    c.now = () => new Date(m.clock);
    c.sleep = async (ms: number) => { m.clock += ms; };
  }
}

function end(world: object, e: Ending): void {
  const m = mine(world);
  assert.equal(m.ending, null, "the attempt's ending was set twice");
  m.ending = e;
}

// ---- the Background and the Givens ----

Given("a run for item {int} whose PR is open with review comments to address", function (_item: number) {
  const c = setUp(this, "address", true);
  c.trusted.push({ author: "owner", body: "Rename total to grandTotal." });
  mine(this);
});

Given("the run resumes at the {word} stage", function (stage: string) {
  const c = cell(this);
  c.nextStage = stage;
  mine(this).stage = stage;
});

Given("the agent ends its {word} attempt by saying it failed, with the last message {string}", function (stage: string, text: string) {
  mine(this).stage = stage;
  end(this, { kind: "failed", said: [text] });
});

Given("the agent ends its {word} attempt by saying it failed, with a last message of {int} characters that starts {string}",
  function (stage: string, length: number, start: string) {
    mine(this).stage = stage;
    const text = `${start}${" and the review's suggestion no longer applies".repeat(Math.ceil(length / 40))}`.slice(0, length);
    assert.equal(text.length, length);
    end(this, { kind: "failed", said: [text] });
  });

Given("the agent ends its {word} attempt by saying it failed, with no message at all", function (stage: string) {
  mine(this).stage = stage;
  end(this, { kind: "failed", said: [] });
});

Given("the agent's {word} attempt says, in order:", function (stage: string, table: DataTable) {
  const m = mine(this);
  m.stage = stage;
  m.said = table.hashes().map((r) => r.message!);
});

Given("the agent ends that attempt by saying it failed", function () {
  const m = mine(this);
  assert.ok(m.said.length, "the agent said nothing in that attempt");
  end(this, { kind: "failed", said: m.said });
});

Given("the agent's process exits with code {int} before it sends any message", function (code: number) {
  end(this, { kind: "exit", code });
});

Given("the {word} stage's time limit is {int} minute(s)", function (stage: string, minutes: number) {
  mine(this).limits.set(stage, minutes);
});

Given("the agent is still working on its {word} attempt when {int} minute(s) have passed", function (stage: string, minutes: number) {
  const m = mine(this);
  m.stage = stage;
  assert.equal(m.limits.get(stage), minutes, `the ${stage} stage's time limit isn't ${minutes} minutes`);
  end(this, { kind: "still-working", said: [], minutes });
});

Given("the agent says {string} and is then still working when {int} minute(s) has passed", function (text: string, minutes: number) {
  const m = mine(this);
  assert.equal(m.limits.get(m.stage), minutes, `the ${m.stage} stage's time limit isn't ${minutes} minutes`);
  end(this, { kind: "still-working", said: [text], minutes });
});

Given("the engine hits the unexpected error {string} during the {word} attempt", function (text: string, stage: string) {
  mine(this).stage = stage;
  end(this, { kind: "error", text });
});

Given("the engine hits an unexpected error with no text during the {word} attempt", function (stage: string) {
  mine(this).stage = stage;
  end(this, { kind: "error", text: "" });
});

Given("no exit code, time limit or error detail is known for that attempt", function () {
  const m = mine(this);
  assert.equal(m.ending?.kind, "failed", "the attempt doesn't end with the agent saying it failed");
  assert.ok(!m.limits.has(m.stage), `the ${m.stage} stage has a time limit`);
  const sop = loadSop(SOP_TEXT);
  assert.equal(sop.stages.find((s) => s.id === m.stage)?.timeout, undefined, `the SOP gives ${m.stage} a time limit`);
});

// PBI 18's "the cell runs" runs the claim; the scripted agent goes on just before.
BeforeStep({ tags: "@pbi-756" }, function ({ pickleStep }) {
  const w = this as { pbi18?: CellCtx };
  if (pickleStep.text === "the cell runs" && w.pbi18) script(this, w.pbi18);
});

// ---- the attempt records ----

function reports(c: CellCtx): Record<string, any>[] {
  return [...(c.earlierCalls ?? []), ...c.calls].filter((x) => x.route === "/stage").map((x) => x.body);
}

function recordOf(world: object, stage: string, attempt: number): AttemptRecord {
  const m = mine(world);
  if (m.records) {
    const r = m.records.find((x) => x.stageId === stage && x.attempt === attempt);
    assert.ok(r, `the run's records hold no ${stage} attempt ${attempt}: they are ${JSON.stringify(m.records)}`);
    return r;
  }
  const c = cell(world);
  const all = reports(c);
  const closing = all.filter((b) => b.stageId === stage && b.attempt === attempt && b.status !== "started").at(-1);
  assert.ok(closing, `the cell closed no ${stage} attempt ${attempt}: its reports were ${JSON.stringify(all.map((b) => `${b.stageId} ${b.attempt} ${b.status}`))}; ` +
    `the cell ${c.error ? `failed: ${String(c.error)}` : `ended ${c.result}`}`);
  return { stageId: stage, attempt, status: closing.status, failureReason: closing.failureReason };
}

function failedReason(world: object, stage: string, attempt: number): string {
  const r = recordOf(world, stage, attempt);
  assert.equal(r.status, "failed", `${stage} attempt ${attempt} is recorded as ${r.status}`);
  assert.equal(typeof r.failureReason, "string", `${stage} attempt ${attempt} is recorded with no failure reason`);
  return r.failureReason as string;
}

Then("the {word} attempt {int} is recorded as failed", function (stage: string, attempt: number) {
  const r = recordOf(this, stage, attempt);
  assert.equal(r.status, "failed", `${stage} attempt ${attempt} is recorded as ${r.status}`);
});

Then("the failure reason of {word} attempt {int} is not empty", function (stage: string, attempt: number) {
  const reason = failedReason(this, stage, attempt);
  assert.notEqual(reason.trim(), "", `${stage} attempt ${attempt}'s failure reason is empty`);
});

Then("the failure reason of {word} attempt {int} contains {string}", function (stage: string, attempt: number, text: string) {
  const reason = failedReason(this, stage, attempt);
  assert.ok(reason.includes(text), `${stage} attempt ${attempt}'s failure reason doesn't contain "${text}": ${JSON.stringify(reason)}`);
});

Then("the failure reason of {word} attempt {int} says it timed out", function (stage: string, attempt: number) {
  const reason = failedReason(this, stage, attempt);
  assert.match(reason, /timed out/i, `${stage} attempt ${attempt}'s failure reason doesn't say it timed out: ${JSON.stringify(reason)}`);
});

Then("the failure reason of {word} attempt {int} is {string}", function (stage: string, attempt: number, text: string) {
  const reason = failedReason(this, stage, attempt);
  assert.equal(reason, text, `${stage} attempt ${attempt}'s failure reason`);
});

// ---- @db: the run's records through the real cell API ----

Before({ tags: "@pbi-756 and @db", ...long }, async function () {
  await testDb();
});

After({ tags: "@pbi-756", ...long }, async function () {
  const m = (this as { pbi756?: Mine }).pbi756;
  if (!m) return;
  for (const r of m.roots) rmSync(r, { recursive: true, force: true });
  if (m.server) {
    m.server.closeAllConnections();
    await new Promise<void>((done) => m.server!.close(() => done()));
  }
});

/** The scenario's item, InProgress in this cell at lease generation 1, and its run, behind a cell API of its own. */
async function theRun(world: object): Promise<Mine> {
  const m = mine(world);
  if (m.runId) return m;
  const pool = need().pool;
  const source = await pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id");
  const repo = await pool.query<{ id: string }>("insert into repo (host_adapter, url) values ('fake', 'https://github.com/acme/app-' || gen_random_uuid()) returning id");
  const item = await pool.query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, lease_generation, lease_owner, lease_expires)
     values ($1, '756-' || gen_random_uuid(), 'Item 756', 'InProgress', $2, 'cell-756', now() + interval '1 hour') returning id`,
    [source.rows[0].id, m.generation]);
  const run = await pool.query<{ id: string }>(
    `insert into run (item_id, next_stage, execution_name, repo_id, config_sha, pr_number) values ($1, 'address', 'cell-756', $2, 'c0ffee', 7) returning id`,
    [item.rows[0].id, repo.rows[0].id]);
  m.runId = run.rows[0].id;
  const sop = loadSop(SOP_TEXT);
  m.server = await serveCells(cellApi({
    pool, secret: SECRET, repoHost: { readFile: async () => "" } as never, backlogFor: () => { throw new Error("no backlog in this scenario"); },
    stageAfter: (_version, stageId) => stageAfter(sop, stageId), uploadUrl: async (path) => `http://blob.test/${path}`,
    gateway: { upstream: "http://model.test", ownerToken: () => "unused" }, webToolsOf: () => [],
  }));
  return m;
}

/** Sends one /stage report to the real cell API as the scenario's run, keeping its answer. */
async function send(world: object, report: Record<string, unknown>): Promise<void> {
  const m = await theRun(world);
  const port = (m.server!.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/internal/cells/${m.runId}/stage`, {
    method: "POST",
    headers: { authorization: `Bearer ${runToken(SECRET, m.runId!, m.generation)}`, "content-type": "application/json" },
    body: JSON.stringify(report),
  });
  m.answers.push({ status: res.status, body: await res.text(), report });
}

const ROW_WAYS: [RegExp, (g: RegExpMatchArray) => { ending: Ending; limit?: number }][] = [
  [/^the engine hits the unexpected error "(.*)"$/, (g) => ({ ending: { kind: "error", text: g[1]! } })],
  [/^the agent's process exits with code (\d+) before it sends any message$/, (g) => ({ ending: { kind: "exit", code: Number(g[1]) } })],
  [/^the agent is still working when its (\d+)-minute time limit passes$/, (g) => ({ ending: { kind: "still-working", said: [], minutes: Number(g[1]) }, limit: Number(g[1]) })],
  [/^the agent says it failed with the last message "(.*)"$/, (g) => ({ ending: { kind: "failed", said: [g[1]!] } })],
  [/^the agent says it failed with no message at all$/, () => ({ ending: { kind: "failed", said: [] } })],
];

type Row = { stage: string; ending: Ending; limit?: number };

Given("the run's stages fail one attempt each, in this order:", function (table: DataTable) {
  const rows: Row[] = table.hashes().map((r) => {
    const how = r["how it fails"]!.trim();
    for (const [re, make] of ROW_WAYS) {
      const g = how.match(re);
      if (g) return { stage: r.stage!.trim(), ...make(g) };
    }
    throw new Error(`no way to fail an attempt reads "${how}"`);
  });
  (this as { pbi756Rows?: Row[] }).pbi756Rows = rows;
});

When("the cell runs each of those attempts", long, async function () {
  const rows = (this as { pbi756Rows?: Row[] }).pbi756Rows;
  assert.ok(rows, "no attempts were listed");
  const m = await theRun(this);
  const spent = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    // Each claim runs in a fresh repo; the Background's is the first.
    if (i > 0) {
      m.roots.push(cell(this).root);
      const c = setUp(this, "address", true);
      c.trusted.push({ author: "owner", body: "Rename total to grandTotal." });
    }
    const c = cell(this);
    c.nextStage = row.stage;
    c.context = { ...c.context, stageAttempts: Object.fromEntries(spent) };
    c.editSop = (sop: any) => { sop.stages.find((s: { id: string }) => s.id === row.stage).retries = 0; };
    m.stage = row.stage;
    m.ending = row.ending;
    m.limits = new Map(row.limit === undefined ? [] : [[row.stage, row.limit]]);
    script(this, c);
    await runTheCell(this);
    const sent = reports(c).filter((b) => b.stageId === row.stage);
    for (const b of sent) await send(this, b);
    spent.set(row.stage, (spent.get(row.stage) ?? 0) + new Set(sent.map((b) => b.attempt)).size);
  }
});

Given("the engine records {word} attempt {int} as failed without giving it a reason", long, async function (stage: string, attempt: number) {
  const base = { stageId: stage, attempt, model: "claude-opus-5-5", effort: "medium", tokensIn: 0, tokensOut: 0, costUsd: 0 };
  await send(this, { ...base, status: "started" });
  await send(this, { ...base, status: "failed", tokensIn: 10, tokensOut: 5, costUsd: 0.1 });
});

When("the run's records are read back", long, async function () {
  const m = await theRun(this);
  const rows = await need().pool.query<{ stage_id: string; attempt: number; status: string; failure_reason: string | null }>(
    "select stage_id, attempt, status, failure_reason from stage_run where run_id = $1 order by started_at, attempt", [m.runId]);
  m.records = rows.rows.map((r) => ({ stageId: r.stage_id, attempt: r.attempt, status: r.status, failureReason: r.failure_reason }));
});

function answers(m: Mine): string {
  return JSON.stringify(m.answers.map((a) => `${a.report.stageId} ${a.report.attempt} ${a.report.status}: ${a.status}${a.status === 200 ? "" : ` ${a.body}`}`));
}

Then("the run holds {int} attempts recorded as failed", function (n: number) {
  const m = mine(this);
  assert.ok(m.records, "the run's records weren't read back");
  const failed = m.records.filter((r) => r.status === "failed");
  assert.equal(failed.length, n, `the run holds ${failed.length} failed attempts: its records are ${JSON.stringify(m.records)}; the cell API answered ${answers(m)}`);
});

Then("every attempt recorded as failed has a failure reason that is not empty", function () {
  const m = mine(this);
  assert.ok(m.records, "the run's records weren't read back");
  const empty = m.records.filter((r) => r.status === "failed" && (typeof r.failureReason !== "string" || r.failureReason.trim() === ""));
  assert.deepEqual(empty.map((r) => `${r.stageId} attempt ${r.attempt}`), [], `these failed attempts have no failure reason: ${JSON.stringify(empty)}`);
});
