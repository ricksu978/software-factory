// Step definitions for features/pbi-545-address-reads-test-output-and-passes-only-when-finished.feature.
//
// The scenarios run the engine through PBI 18's harness, resuming at address through PBI 152's Background step, with
// PBI 128's fake repo host and scripted PR reviewer and PR addresser, and PBI 258's steps for octo's thread on PR 57.
// This file scripts how the PR addresser's call goes: the tool calls it makes, and how it ends.
//
// The PR addresser's call is played as the Agent SDK's messages, which the real foldMessages folds into the call's
// result, as runAgent does with the SDK's stream. So the cell reads a scripted call as it reads a real one: the tool
// calls it made, the denials the result message lists in `permission_denials`, its last message and how it ended.
// Each tool call the scenario doesn't say is denied goes through the permissions the cell gives the call, as
// agentOptions builds them for the AgentArgs the engine passed: the agent's tool list, the disallowed tools, each
// PreToolUse hook and any canUseTool. A call they allow runs: Bash in the work tree, Read from the file.
//
// The repo's test command, `npm test`, runs `sh test.sh`, which each scenario writes for what the test run prints and
// the files it writes. The replay plays features/fixtures/pbi-545/address-attempt-2.jsonl through the real runAgent.
//
// The attempt record is the address attempt's closing report to the cell API: its status, `finished`, `deniedTools`
// and `failureReason` (src/cell/api-client.ts). "The address attempt" is the first one that closed.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HookCallbackMatcher, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { agentOptions, foldMessages, runAgent, type AgentArgs } from "../../src/agent/run.ts";
import { ADDRESS_DONE } from "../../src/cell/address-end.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128, newPass } from "./pbi-128.steps.ts";
import { assertRecordedAs, isPbi1320 } from "./pbi-1320.steps.ts";

const ADDRESSER = "factory-pr-addresser";
const REPLAY = join(process.cwd(), "features/fixtures/pbi-545/address-attempt-2.jsonl");

/** One step of the agent's turn. `stdout` and `stderr` read the last Bash call's result. */
type Op =
  | { op: "bash"; command: string; background?: boolean }
  | { op: "read"; path: string }
  | { op: "stdout" } | { op: "stderr" }
  | { op: "denied"; tool: string; input: Record<string, unknown> };
/** How the call ends: with the completion result, a message, an empty message, or out of turns. */
type End = { kind: "done" } | { kind: "say"; text: string } | { kind: "maxTurns" };
/** A read the agent made, and what it got back. */
type Read = { what: string; allowed: boolean; content: string };

type Mine = {
  ops: Op[];
  end: End | null;
  /** The end of every pass, not only the first. */
  every: boolean;
  /** The agent's last message before it ran out of turns. */
  lastSaid: string | null;
  reads: Read[];
  /** The files the test run writes, by path in the work tree, with what each holds. */
  writes: Map<string, string>;
  /** What `npm test` prints to stdout and to stderr. */
  prints: { stdout: string[]; stderr: string[] };
  passes: number;
  replay: boolean;
  /** The attempt record the When read. */
  record?: Record<string, any>;
};

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

function mine(world: object): Mine {
  const w = world as { pbi545?: Mine };
  if (w.pbi545) return w.pbi545;
  const m: Mine = { ops: [], end: null, every: false, lastSaid: null, reads: [], writes: new Map(), prints: { stdout: [], stderr: [] }, passes: 0, replay: false };
  w.pbi545 = m;
  install(world, m);
  return m;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Writes test.sh for what the test run prints and writes, and commits it, so the work tree starts clean. */
function writeTestRun(world: object) {
  const run = cell(world);
  const m = mine(world);
  const lines = ["#!/bin/sh",
    ...m.prints.stdout.map((t) => `echo ${sq(t)}`),
    ...m.prints.stderr.map((t) => `echo ${sq(t)} >&2`),
    ...[...m.writes].flatMap(([p, body]) => [`mkdir -p ${sq(p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".")}`, `printf '%s\\n' ${sq(body)} > ${sq(p)}`]),
    "exit 0", ""];
  writeFileSync(join(run.dir, "test.sh"), lines.join("\n"));
  writeFileSync(join(run.dir, "package.json"), JSON.stringify({ name: "app", private: true, scripts: { test: "sh test.sh" } }, null, 2) + "\n");
  git(run.dir, "add", "package.json", "test.sh");
  if (git(run.dir, "status", "--porcelain", "--", "package.json", "test.sh")) git(run.dir, "commit", "-q", "-m", "the repo's test command");
}

// ---- the agent's tool calls, through the permissions the cell gives the call ----

type Decision = { allowed: true } | { allowed: false; reason: string };

const matches = (m: HookCallbackMatcher, tool: string) => m.matcher === undefined || new RegExp(`^(?:${m.matcher})$`).test(tool);

/** Whether the call's permissions, as agentOptions builds them for the engine's AgentArgs, let the tool call run. */
async function decide(a: AgentArgs, tool: string, input: Record<string, unknown>, toolUseId: string): Promise<Decision> {
  const o: Options = agentOptions(a);
  const def = a.agent ? o.agents?.[a.agent] : undefined;
  if (def?.tools && !def.tools.includes(tool)) return { allowed: false, reason: `${tool} isn't one of the agent's tools` };
  if (def?.disallowedTools?.includes(tool) || o.disallowedTools?.includes(tool)) return { allowed: false, reason: `${tool} is disallowed` };
  if (o.tools && Array.isArray(o.tools) && !o.tools.includes(tool)) return { allowed: false, reason: `${tool} isn't offered` };
  const signal = new AbortController().signal;
  for (const m of o.hooks?.PreToolUse ?? []) {
    if (!matches(m, tool)) continue;
    for (const h of m.hooks) {
      const out = await h({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: toolUseId, session_id: "s", transcript_path: "", cwd: a.cwd } as never, toolUseId, { signal });
      const specific = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
      if (specific?.permissionDecision === "deny") return { allowed: false, reason: specific.permissionDecisionReason ?? "a hook denied it" };
      if ((out as { decision?: string }).decision === "block") return { allowed: false, reason: "a hook blocked it" };
    }
  }
  if (o.canUseTool) {
    const r = await o.canUseTool(tool, input, { signal, suggestions: [], toolUseID: toolUseId } as never);
    if (r?.behavior === "deny") return { allowed: false, reason: r.message };
  }
  return { allowed: true };
}

/** The SDK's messages for one call, built as it goes. */
class Stream {
  msgs: SDKMessage[] = [];
  denials: { tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }[] = [];
  private n = 0;
  private session: string;
  private model: string;
  constructor(session: string, model: string) { this.session = session; this.model = model; }
  private id() { return `${this.session}-${++this.n}`; }
  say(text: string) {
    this.msgs.push({ type: "assistant", session_id: this.session, uuid: this.id(), parent_tool_use_id: null,
      message: { id: this.id(), type: "message", role: "assistant", model: this.model, content: [{ type: "text", text }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as unknown as SDKMessage);
  }
  tool(name: string, input: Record<string, unknown>): string {
    const id = `toolu_${this.id()}`;
    this.msgs.push({ type: "assistant", session_id: this.session, uuid: this.id(), parent_tool_use_id: null,
      message: { id: this.id(), type: "message", role: "assistant", model: this.model, content: [{ type: "tool_use", id, name, input }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as unknown as SDKMessage);
    return id;
  }
  result(id: string, content: string, denied: boolean, name?: string, input?: Record<string, unknown>) {
    this.msgs.push({ type: "user", session_id: this.session, uuid: this.id(), parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: denied }] } } as unknown as SDKMessage);
    if (denied && name && input) this.denials.push({ tool_name: name, tool_use_id: id, tool_input: input });
  }
  end(end: End, lastSaid: string | null) {
    const usage = { [this.model]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.5, contextWindow: 200_000, maxOutputTokens: 32_000 } };
    const common = { type: "result", session_id: this.session, uuid: this.id(), duration_ms: 1000, duration_api_ms: 900, num_turns: this.n,
      total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: usage, permission_denials: this.denials };
    if (end.kind === "maxTurns") {
      if (lastSaid !== null) this.say(lastSaid);
      this.msgs.push({ ...common, subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns (40)"], stop_reason: null } as unknown as SDKMessage);
      return;
    }
    const text = end.kind === "done" ? `Fixed the thread and ran its tests.\n${ADDRESS_DONE}` : end.text;
    if (text) this.say(text);
    this.msgs.push({ ...common, subtype: "success", is_error: false, result: text, stop_reason: "end_turn" } as unknown as SDKMessage);
  }
}

async function* play(msgs: SDKMessage[]): AsyncGenerator<SDKMessage> {
  for (const x of msgs) yield x;
}

/** Plays the agent's turn: each op through the call's permissions, then its end, folded as runAgent folds the SDK's. */
async function addresserCall(m: Mine, a: AgentArgs, first: boolean) {
  const s = new Stream(`pbi545-${++m.passes}`, a.model);
  let lastBash: { allowed: boolean; stdout: string; stderr: string } | null = null;
  if (a.resume) {
    // The cell hands the agent the result of the test run it ran in the background for it.
    m.reads.push({ what: "background", allowed: true, content: a.prompt });
    s.end({ kind: "done" }, null);
    return s.msgs;
  }
  let waiting = false;
  for (const op of first ? m.ops : []) {
    if (op.op === "denied") {
      const id = s.tool(op.tool, op.input);
      s.result(id, `Permission to use ${op.tool} has been denied.`, true, op.tool, op.input);
      continue;
    }
    if (op.op === "stdout" || op.op === "stderr") {
      assert.ok(lastBash, "the PR addresser ran no command before reading its output");
      m.reads.push({ what: op.op, allowed: lastBash.allowed, content: lastBash[op.op] });
      continue;
    }
    const [name, input] = op.op === "bash"
      ? ["Bash", { command: op.command, ...(op.background ? { run_in_background: true } : {}) }] as const
      : ["Read", { file_path: resolve(a.cwd, op.path) }] as const;
    const id = s.tool(name, input);
    const d = await decide(a, name, input, id);
    if (!d.allowed) {
      s.result(id, d.reason, true, name, input);
      if (op.op === "bash") lastBash = { allowed: false, stdout: "", stderr: "" };
      else m.reads.push({ what: op.path, allowed: false, content: "" });
      if (op.op === "bash" && op.background) waiting = true;
      continue;
    }
    if (op.op === "bash") {
      const r = spawnSync("sh", ["-c", op.command], { cwd: a.cwd, encoding: "utf8", env: { ...process.env, npm_config_update_notifier: "false" } });
      lastBash = { allowed: true, stdout: r.stdout, stderr: r.stderr };
      s.result(id, [r.stdout, r.stderr].filter(Boolean).join("\n"), false);
    } else {
      let content = "";
      try { content = readFileSync(resolve(a.cwd, op.path), "utf8"); } catch (e) { content = String(e); }
      m.reads.push({ what: op.path, allowed: true, content });
      s.result(id, content, false);
    }
  }
  // An agent whose background test run the cell took ends its turn, and the cell hands it the run's result.
  if (waiting && !m.end) s.end({ kind: "say", text: "The cell runs the tests, so I'll carry on once it hands me their result." }, null);
  else s.end((first || m.every) && m.end ? m.end : { kind: "done" }, m.lastSaid);
  return s.msgs;
}

/** Puts the scripted PR addresser in front of PBI 128's, which still makes the scenario's fix or reply. */
function install(world: object, m: Mine) {
  const run = cell(world);
  pr128(world);
  let first = true;
  const prev = run.agent;
  run.agent = async (a: AgentArgs, base: (a: AgentArgs) => Promise<any>) => {
    if (a.agent !== ADDRESSER) return prev ? prev(a, base) : base(a);
    if (m.replay) {
      const lines = readFileSync(REPLAY, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SDKMessage);
      return runAgent(a, () => play(lines));
    }
    const resumed = !!a.resume;
    // PBI 128's addresser makes the pass's fix or reply. A resumed call carries on the same pass.
    if (!resumed) await (prev ? prev(a, base) : base(a));
    const msgs = await addresserCall(m, a, !resumed && first);
    if (!resumed) first = false;
    return { ...(await foldMessages(play(msgs))), model: a.model };
  };
}

// ---- Givens ----

Given("the repo's test command is {string}", function (command: string) {
  assert.equal(command, "npm test", "the scenarios' test script is npm's");
  const run = cell(this);
  const prevEdit = run.editConfig;
  run.editConfig = (config) => { prevEdit?.(config); config.commands = { ...config.commands, test: command }; };
  writeTestRun(this);
});

Given("the PR addresser runs {string}, which prints {string} to stdout", function (command: string, text: string) {
  const m = mine(this);
  m.prints.stdout.push(text);
  writeTestRun(this);
  m.ops.push({ op: "bash", command });
});

Given("the PR addresser runs {string}, which prints {string} to stderr", function (command: string, text: string) {
  const m = mine(this);
  m.prints.stderr.push(text);
  writeTestRun(this);
  m.ops.push({ op: "bash", command });
});

Given("the PR addresser runs {string}, which writes the test result file {string} in the work tree", function (command: string, path: string) {
  const m = mine(this);
  m.writes.set(path, `<testsuites tests="3" failures="1"><testsuite name="totals"><testcase name="totals include tax"><failure>expected 107, got 100</failure></testcase></testsuite></testsuites>`);
  writeTestRun(this);
  m.ops.push({ op: "bash", command });
});

Given("the PR addresser runs {string}, which writes the log file {string} in the work tree", function (command: string, path: string) {
  const m = mine(this);
  m.writes.set(path, "totals include tax: expected 107, got 100\n1 failing");
  writeTestRun(this);
  m.ops.push({ op: "bash", command });
});

Given("the PR addresser starts {string} in the background, and the cell runs it for the agent", function (command: string) {
  mine(this).ops.push({ op: "bash", command, background: true });
});

Given("that run prints {string}", function (text: string) {
  mine(this).prints.stdout.push(text);
  writeTestRun(this);
});

Given("the PR addresser runs {string}, reads its stdout and its log file {string}, fixes the thread with a new commit", function (command: string, path: string) {
  const m = mine(this);
  m.prints.stdout.push("1 failing: totals include tax");
  m.writes.set(path, "totals include tax: expected 107, got 100\n1 failing");
  writeTestRun(this);
  m.ops.push({ op: "bash", command }, { op: "stdout" }, { op: "read", path });
  fixThread(this);
});

function fixThread(world: object) {
  const c = pr128(world);
  assert.ok(c.last, "no thread was named before this step");
  newPass(c).actions.set(c.last, { kind: "fix", reported: true });
}

Given("the PR addresser fixes the thread with a new commit", function () {
  mine(this);
  fixThread(this);
});

Given("the PR addresser commits a change", function () {
  mine(this);
  fixThread(this);
});

Given("the PR addresser makes no commit", function () {
  mine(this);
  newPass(pr128(this));
});

Given("the PR addresser ends with the address stage's completion result", function () {
  mine(this).end = { kind: "done" };
});

Given("the PR addresser ends with {string}, without the address stage's completion result", function (text: string) {
  mine(this).end = { kind: "say", text };
});

Given("the PR addresser then ends with {string}, without the address stage's completion result", function (text: string) {
  mine(this).end = { kind: "say", text };
});

Given("the PR addresser ends every attempt with {string}, without the address stage's completion result", function (text: string) {
  const m = mine(this);
  m.end = { kind: "say", text };
  m.every = true;
});

Given("the PR addresser then stops, without the address stage's completion result", function () {
  mine(this).end = { kind: "say", text: "I can't go on without that." };
});

Given("the PR addresser's tool call to read {string} is denied", function (path: string) {
  mine(this).ops.push({ op: "denied", tool: "Read", input: { file_path: path } });
});

Given("the PR addresser's tool call to run {string} is denied", function (command: string) {
  mine(this).ops.push({ op: "denied", tool: "Bash", input: { command } });
});

Given("the PR addresser runs out of turns before it finishes", function () {
  mine(this).end = { kind: "maxTurns" };
});

Given("the PR addresser then runs out of turns before it finishes", function () {
  mine(this).end = { kind: "maxTurns" };
});

Given("the PR addresser's last message is {string}", function (text: string) {
  mine(this).lastSaid = text;
});

Given("the PR addresser ends with an empty message", function () {
  mine(this).end = { kind: "say", text: "" };
});

Given("the PR addresser ends with a message that names the address stage's completion result and then goes on {string}", function (rest: string) {
  mine(this).end = { kind: "say", text: `Fixed the thread.\n${ADDRESS_DONE}\n${rest}` };
});

// ---- the replay ----

type Replayed = { msgs: Record<string, any>[]; last: string };
function replayed(): Replayed {
  const msgs = readFileSync(REPLAY, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  const said = msgs.filter((x) => x.type === "assistant").flatMap((x) => (x.message.content as any[]).filter((b) => b.type === "text").map((b) => String(b.text)));
  return { msgs, last: said.at(-1) ?? "" };
}

Given("the recorded transcript of address attempt 2 from #435", function () {
  mine(this).replay = true;
  assert.ok(replayed().msgs.some((x) => x.type === "result"), "the transcript has no result message");
});

Given("in that transcript the agent's reads of its test output are blocked", function () {
  const r = replayed().msgs.find((x) => x.type === "result")!;
  const denied = (r.permission_denials ?? []) as { tool_name: string }[];
  assert.ok(denied.some((d) => d.tool_name === "Read"), "the transcript's agent had no read denied");
});

Given("in that transcript the agent ends by saying it has stopped and is waiting for instructions, without the address stage's completion result", function () {
  const { msgs, last } = replayed();
  assert.match(last, /waiting for your instructions/);
  const r = msgs.find((x) => x.type === "result")!;
  assert.ok(!String(r.result).split("\n").includes(ADDRESS_DONE), "the transcript ends with the completion result");
});

// ---- Whens ----

async function runWith(world: object, op: Op) {
  mine(world).ops.push(op);
  await runTheCell(world);
}

When("the PR addresser reads the stdout of that test run", { timeout: 60_000 }, async function () {
  await runWith(this, { op: "stdout" });
});

When("the PR addresser reads the stderr of that test run", { timeout: 60_000 }, async function () {
  await runWith(this, { op: "stderr" });
});

When("the PR addresser reads {string}", { timeout: 60_000 }, async function (path: string) {
  await runWith(this, { op: "read", path });
});

When("the PR addresser reads that test run's output", { timeout: 60_000 }, async function () {
  // The cell hands the agent its background run's result in its next message, which the scripted agent reads.
  await runTheCell(this);
});

When("the cell records the attempt from a replay of that transcript", { timeout: 60_000 }, async function () {
  mine(this).replay = true;
  await runTheCell(this);
});

When("the address attempt's record is read", function () {
  mine(this).record = closed(cell(this))[0];
});

// ---- Thens ----

/** The address attempts' closing reports, in order. */
function closed(run: CellCtx): Record<string, any>[] {
  return [...(run.earlierCalls ?? []), ...run.calls]
    .filter((x) => x.route === "/stage" && x.body.stageId === "address" && x.body.status !== "started").map((x) => x.body);
}

function attempt(world: object): Record<string, any> {
  const run = cell(world);
  const r = mine(world).record ?? closed(run)[0];
  assert.ok(r, `no address attempt closed${run.error ? `: the cell failed: ${String(run.error)}` : ""}`);
  return r;
}

function lastRead(world: object): Read {
  const r = mine(world).reads.at(-1);
  assert.ok(r, "the PR addresser read nothing");
  return r;
}

Then("the agent's read is allowed and returns {string}", function (text: string) {
  const r = lastRead(this);
  assert.ok(r.allowed, `the agent's read of ${r.what} was denied`);
  assert.ok(r.content.includes(text), `the agent's read of ${r.what} returned ${JSON.stringify(r.content)}`);
});

Then("the agent's read is allowed and returns that file's contents", function () {
  const r = lastRead(this);
  assert.ok(r.allowed, `the agent's read of ${r.what} was denied`);
  const want = mine(this).writes.get(r.what);
  assert.ok(want !== undefined, `the test run writes no file ${r.what}`);
  assert.equal(r.content.trimEnd(), want.trimEnd());
});

Then("the attempt record's list of denied tool calls is empty", function () {
  const r = attempt(this);
  assert.ok(Array.isArray(r.deniedTools), `the attempt record has no list of denied tool calls: ${JSON.stringify(Object.keys(r))}`);
  assert.deepEqual(r.deniedTools, [], "the attempt record lists denied tool calls");
});

Then("the address attempt is recorded as passed", function () {
  if (isPbi1320(this)) return assertRecordedAs(this, "address", "passed");
  const r = attempt(this);
  assert.equal(r.status, "passed", `the address attempt is recorded ${r.status}: ${r.message ?? ""}`);
});

Then("the address attempt is recorded as failed", function () {
  const r = attempt(this);
  assert.equal(r.status, "failed", `the address attempt is recorded ${r.status}: ${r.message ?? ""}`);
});

Then("the address attempt is not recorded as passed", function () {
  const r = attempt(this);
  assert.notEqual(r.status, "passed", "the address attempt is recorded as passed");
});

Then("every address attempt is recorded as failed", function () {
  const all = closed(cell(this));
  assert.ok(all.length > 1, `${all.length} address attempts closed, so none was retried`);
  assert.deepEqual(all.map((r) => r.status), all.map(() => "failed"));
});

Then("the attempt record says the agent ended with the address stage's completion result", function () {
  const r = attempt(this);
  assert.equal(r.finished, true, `the attempt record doesn't say the agent finished: ${JSON.stringify(r.finished)}`);
});

function listsDenied(world: object, tool: string, key: string, value: string) {
  const r = attempt(world);
  const denied = (r.deniedTools ?? []) as { tool: string; input: Record<string, unknown> }[];
  assert.ok(denied.some((d) => d.tool === tool && d.input?.[key] === value),
    `the attempt record's denied tool calls are ${JSON.stringify(r.deniedTools)}`);
}

Then("the attempt record lists the denied tool call that read {string}", function (path: string) {
  listsDenied(this, "Read", "file_path", path);
});

Then("the attempt record lists the denied tool call that ran {string}", function (command: string) {
  listsDenied(this, "Bash", "command", command);
});

function reasonHolds(world: object, text: string) {
  const r = attempt(world);
  assert.equal(r.status, "failed", `the address attempt is recorded ${r.status}`);
  assert.ok(typeof r.failureReason === "string" && r.failureReason.includes(text),
    `the attempt's failure reason is ${JSON.stringify(r.failureReason)}`);
}

Then("the attempt's failure reason holds {string}", function (text: string) {
  reasonHolds(this, text);
});

Then("the attempt's failure reason holds the transcript's last agent message", function () {
  reasonHolds(this, replayed().last);
});

Then("the item does not move to InReview", function () {
  const run = cell(this);
  const moved = run.calls.some((x) => x.route === "/transition" && x.body.event === "pr_opened");
  assert.ok(!moved, "the item moved to InReview");
});

