// Step definitions for features/pbi-1173-interrupted-call-goes-on-past-left-background-command.feature.
//
// The scenarios run on PBI 437's harness world (pbi-437.steps.ts), so its Background steps and PBI 517's steps set the
// test run, what the agent does and read the next message as they do there. This file swaps three parts of it:
//
// - The agent. A stage's call goes through the cell's own `runAgent` (src/agent/run.ts), handed a fake agent process
//   in place of the Agent SDK's `query`. The harness's scripted agent still runs first, so the call is recorded and
//   Green's work is committed as a real Green's would be, but what the engine gets back is what `runAgent` folded from
//   the fake process's messages. The fake process plays the SDK's part: it calls the PreToolUse hooks the options carry
//   for each Bash call, so a background test run reaches the cell's `backgroundRun` as it does in a cell; it emits
//   `task_started` for each command the agent leaves running in the background, `task_notification` when one ends or
//   `stopTask` stops it; and on `interrupt()` it ends the agent's turn with an error result message. As the real one
//   does, it keeps its message stream open after the result while a command the agent left still runs, even once the
//   call is aborted. `close()` ends the process, and with it each command it still runs.
// - The clock. Time passes on a fake clock of timers. The engine's `sleep`, a stand-in test run and a left command each
//   wait on a timer. Once the cell has been quiet for QUIET_MS of real time, the next timer fires. When none is left
//   and the cell still hasn't finished after IDLE_MS, "the cell runs Green" ends anyway, so a call that never returns
//   fails a scenario on a Then.
// - The test runs. The engine's `shell` runs a command a scenario planned, such as "npm test", as a stand-in that ends
//   on the fake clock, within the cell's limit, and any other command with `sh`, as the gate's are.
//
// The stall check is the rule of src/scheduler/stall.ts, applied to what the cell reported: an attempt with no closing
// report whose last progress, its `started` report or a transcript upload, is the stall timeout old is failed with
// stall.ts's message.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { runAgent, type AgentResult } from "../../src/agent/run.ts";
import { STALL_TIMEOUT_MS, stallMessage } from "../../src/scheduler/stall.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { pbi1247 } from "./pbi-1247.steps.ts";
import { setUp437, type Ctx as RunCtx, type Stage } from "./pbi-437.steps.ts";

const long = { timeout: 180_000 };
const T0 = Date.parse("2026-12-25T09:00:00Z");
const MIN = 60_000;
/** How long the cell is quiet, in real time, before the fake clock moves on to its next timer. */
const QUIET_MS = 300;
/** How long the cell is quiet with no timer left before "the cell runs Green" ends without it having finished. */
const IDLE_MS = 3_000;
const MODEL = "claude-opus-5-5";

// ---- the fake clock ----

class Clock {
  now = 0;
  /** Bumped on everything the scenario's fakes do, so the driver knows the cell is still at work. */
  stir = 0;
  /** Real commands running, during which the clock stays put. */
  busy = 0;
  private seq = 0;
  private timers: { at: number; seq: number; fire: () => void }[] = [];
  at(at: number, fire: () => void): void {
    this.timers.push({ at: Math.max(at, this.now), seq: this.seq++, fire });
    this.stir++;
  }
  sleep(ms: number): Promise<void> {
    return new Promise((res) => this.at(this.now + Math.max(0, ms), res));
  }
  /** Fires the earliest timer, moving the clock to it. False when none is left. */
  next(): boolean {
    if (!this.timers.length) return false;
    this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const t = this.timers.shift()!;
    this.now = Math.max(this.now, t.at);
    this.stir++;
    t.fire();
    return true;
  }
}

// ---- the scenario ----

/** A command the agent leaves running in the background, as the fake process runs it. */
type Left = {
  cmd: string; never: boolean; afterTurnMs: number | null; taskId: string;
  how: "unstarted" | "running" | "ended" | "stopped"; endedAt: number | null; endSeq: number | null;
};

/** One call of the stage's agent that went through `runAgent`. */
type Call = {
  prompt: string; resume: string | undefined; startedAt: number;
  /** How each left command stood when the call started. */
  leftAtStart: Map<string, Left["how"]>;
  interruptedAt: number | null; turnEndedAt: number | null; resultSent: boolean;
  returnedAt: number | null; returnSeq: number | null; returned: AgentResult | null;
};

type Ctx = {
  clock: Clock;
  seq: number;
  left: Left[];
  /** "Green's agent's call ends on its own N after Green started": N in ms, or null when the call doesn't. */
  endsOnOwnMs: number | null;
  /** What the result message of the first call reports. */
  result: { costUsd: number; tokensIn: number; tokensOut: number; session: string };
  /** What the first call's messages before its result report. */
  before: { tokensIn: number; tokensOut: number };
  /** How long the stage's next call runs before it ends its turn with success. */
  nextMs: number;
  calls: Call[];
  /** What the stage's other calls, the judges', cost the stage's meter. */
  otherCost: number;
  queries: FakeQuery[];
  ran: boolean; finished: boolean;
  /** The attempt as the stall check found it. */
  recorded: { status: string; message: string } | null;
  /** The message "that message" means. */
  message: string | null;
};

/** PBI 517's attempt, which its steps and Thens read. */
type Attempt517 = { doing: { kind: "log"; cmd: string } | { kind: "read"; file: string } | { kind: "ends" }; interrupt: AbortSignal | null;
  during: { reading: string | null } | null; message: string | null; missing: string | null };

function mine(world: object): Ctx {
  const w = world as { pbi1173?: Ctx };
  assert.ok(w.pbi1173, "this isn't a PBI 1173 scenario");
  return w.pbi1173;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const runCtx = (world: object): RunCtx => {
  const w = world as { pbi437?: RunCtx };
  assert.ok(w.pbi437, "no run was set up");
  return w.pbi437;
};
const attempt517 = (world: object): Attempt517 | null => (world as { pbi517?: { attempt: Attempt517 | null } }).pbi517?.attempt ?? null;
const tick = (x: Ctx) => ++x.seq;
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));

// ---- the fake agent process ----

type Hook = (input: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<any>;

/**
 * One Claude Code process, as the SDK's `query` hands it back: its messages, and `interrupt`, `stopTask` and `close`.
 * Its stream ends once the agent's turn has ended and no command it left in the background still runs.
 */
class FakeQuery implements AsyncIterable<any> {
  private queue: any[] = [];
  private waiters: (() => void)[] = [];
  private done = false;
  private error: Error | null = null;
  private n = 0;
  turnOver = false;
  private reading: { file: string; id: string } | null = null;
  private interruptedHere = false;
  /** The commands this process left running in the background. */
  readonly mine: Left[] = [];

  private x: Ctx;
  private call: Call;
  private session: string;
  private onInterrupt: (reading: string | null) => void;

  constructor(x: Ctx, call: Call, session: string, onInterrupt: (reading: string | null) => void) {
    this.x = x;
    this.call = call;
    this.session = session;
    this.onInterrupt = onInterrupt;
  }

  push(m: Record<string, unknown>): void {
    if (this.done) return;
    this.queue.push({ ...m, uuid: randomUUID(), session_id: this.session });
    this.x.clock.stir++;
    this.waiters.splice(0).forEach((w) => w());
  }

  end(error?: Error): void {
    if (this.done) return;
    this.done = true;
    this.error = error ?? null;
    this.x.clock.stir++;
    this.waiters.splice(0).forEach((w) => w());
  }

  async *[Symbol.asyncIterator](): AsyncIterator<any> {
    for (;;) {
      if (this.queue.length) { yield this.queue.shift(); continue; }
      if (this.done) { if (this.error) throw this.error; return; }
      await new Promise<void>((res) => this.waiters.push(res));
    }
  }

  // ---- the SDK's controls ----

  async interrupt(): Promise<undefined> {
    if (this.turnOver) return undefined;
    this.interruptedHere = true;
    this.call.interruptedAt = this.x.clock.now;
    this.onInterrupt(this.reading?.file ?? null);
    if (this.reading) {
      this.push({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [
        { type: "tool_result", tool_use_id: this.reading.id, is_error: true, content: "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed." }] } });
    }
    this.push({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: this.reading ? "[Request interrupted by user for tool use]" : "[Request interrupted by user]" }] } });
    this.endTurn(false);
    return undefined;
  }

  async stopTask(taskId: string): Promise<void> {
    const l = this.mine.find((t) => t.taskId === taskId);
    if (l) this.finish(l, "stopped");
  }

  async backgroundTasks(): Promise<boolean> {
    return false;
  }

  /** Ends the process, and each command it still runs in the background with it. */
  close(): void {
    for (const l of this.mine) if (l.how === "running") { l.how = "stopped"; l.endedAt = this.x.clock.now; l.endSeq = tick(this.x); }
    if (!this.turnOver) { this.turnOver = true; this.call.turnEndedAt = this.x.clock.now; }
    this.end();
  }

  /** The scenario is over: whatever still waits on this process stops waiting. */
  kill(): void {
    this.end(new Error("the scenario is over"));
  }

  // ---- what the process does ----

  /** The call's abort, the hard stop: it ends the turn, but the stream stays open while a command the agent left runs. */
  aborted(): void {
    if (!this.turnOver) this.endTurn(false);
    if (!this.mine.some((l) => l.how === "running")) this.end(new Error("Claude Code process aborted by user"));
  }

  init(): void {
    this.push({ type: "system", subtype: "init", model: MODEL, cwd: "", tools: ["Bash", "Read"], mcp_servers: [], permissionMode: "bypassPermissions", apiKeySource: "none", slash_commands: [], output_style: "default" });
  }

  say(text: string, usage?: { tokensIn: number; tokensOut: number }): void {
    this.push({ type: "assistant", parent_tool_use_id: null, message: { id: `msg_${this.session}_${++this.n}`, type: "message", role: "assistant", model: MODEL,
      content: [{ type: "text", text }], ...(usage ? { usage: { input_tokens: usage.tokensIn, output_tokens: usage.tokensOut, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } : {}) } });
  }

  private toolUse(name: string, input: Record<string, unknown>): string {
    const id = `toolu_${this.session}_${++this.n}`;
    this.push({ type: "assistant", parent_tool_use_id: null, message: { id: `msg_${this.session}_${this.n}`, type: "message", role: "assistant", model: MODEL,
      content: [{ type: "tool_use", id, name, input }] } });
    return id;
  }

  private toolResult(id: string, content: string, isError = false): void {
    this.push({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
  }

  /** A Bash call in the background, through the PreToolUse hooks the call's options carry, as the SDK runs them. */
  async background(command: string, options: { cwd?: string; hooks?: Record<string, { matcher?: string; hooks: Hook[] }[]> }, left: Left | null): Promise<void> {
    // The CLI names a task by the Bash call's description input, not its command, so the description differs.
    const description = "Run a background step";
    const input = { command, description, run_in_background: true };
    const id = this.toolUse("Bash", input);
    for (const m of options.hooks?.PreToolUse ?? []) {
      if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test("Bash")) continue;
      for (const h of m.hooks) {
        const out = await h({ hook_event_name: "PreToolUse", session_id: this.session, transcript_path: "", cwd: options.cwd ?? "", tool_name: "Bash", tool_input: input, tool_use_id: id },
          id, { signal: new AbortController().signal });
        const o = out?.hookSpecificOutput;
        if (o?.permissionDecision === "deny") {
          this.toolResult(id, String(o.permissionDecisionReason ?? ""), true);
          return;
        }
      }
    }
    // A command the hooks let through runs in the agent's own shell, in the background, as a task of this process.
    const l: Left = left ?? { cmd: command, never: true, afterTurnMs: null, taskId: "", how: "unstarted", endedAt: null, endSeq: null };
    l.taskId = `b${randomUUID().slice(0, 8)}`;
    l.how = "running";
    this.mine.push(l);
    this.push({ type: "system", subtype: "task_started", task_id: l.taskId, tool_use_id: id, description, task_type: "local_bash", is_backgrounded: true });
    this.toolResult(id, `Command running in background with ID: ${l.taskId}. Output is being written to: /tmp/claude/tasks/${l.taskId}.output`);
    this.tasksChanged();
  }

  /** The agent reads a file: a tool call that is still going until the turn ends. */
  read(file: string): void {
    const id = this.toolUse("Read", { file_path: file });
    this.reading = { file, id };
  }

  private tasksChanged(): void {
    this.push({ type: "system", subtype: "background_tasks_changed",
      tasks: this.mine.filter((l) => l.how === "running").map((l) => ({ task_id: l.taskId, task_type: "local_bash", description: "Run a background step" })) });
  }

  /** The agent's turn ends with its result message: an error result on an interrupt or abort, else a success. */
  endTurn(ok: boolean, text = "done"): void {
    if (this.turnOver) return;
    this.turnOver = true;
    this.reading = null;
    const first = this.x.calls[0] === this.call;
    const r = first ? this.x.result : { costUsd: 0.05, tokensIn: 100, tokensOut: 10, session: this.session };
    this.push({ type: "result", subtype: ok ? "success" : "error_during_execution", is_error: !ok, ...(ok ? { result: text } : { errors: [this.interruptedHere ? "[Request interrupted by user]" : "aborted"] }),
      duration_ms: 0, duration_api_ms: 0, num_turns: 1, stop_reason: null, total_cost_usd: r.costUsd,
      usage: { input_tokens: r.tokensIn, output_tokens: r.tokensOut, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { [MODEL]: { inputTokens: r.tokensIn, outputTokens: r.tokensOut, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: r.costUsd, contextWindow: 200_000, maxOutputTokens: 32_000 } },
      permission_denials: [] });
    this.call.turnEndedAt = this.x.clock.now;
    this.call.resultSent = true;
    for (const l of this.mine) {
      if (l.how === "running" && l.afterTurnMs !== null) this.x.clock.at(this.x.clock.now + l.afterTurnMs, () => this.finish(l, "ended"));
    }
    this.maybeEnd();
  }

  private finish(l: Left, how: "ended" | "stopped"): void {
    if (l.how !== "running") return;
    l.how = how;
    l.endedAt = this.x.clock.now;
    l.endSeq = tick(this.x);
    this.push({ type: "system", subtype: "task_notification", task_id: l.taskId, status: how === "stopped" ? "stopped" : "completed",
      output_file: `/tmp/claude/tasks/${l.taskId}.output`, summary: how === "stopped" ? `Stopped: ${l.cmd}` : `Completed: ${l.cmd}` });
    this.tasksChanged();
    this.maybeEnd();
  }

  private maybeEnd(): void {
    if (this.turnOver && !this.mine.some((l) => l.how === "running")) this.end();
  }
}

// ---- the agent, the shell and the run ----

const isBrief = (a: any) => a.mode !== "judge" && !a.agent && !String(a.prompt).startsWith("# Definition of Done");

/** The stage's agent: the harness's scripted one for its side effects, then `runAgent` against the fake process. */
function agent(world: object, x: Ctx, c: CellCtx, m: RunCtx) {
  return async (a: any, base: (a: any) => Promise<any>) => {
    const r = await base(a);
    if (c.stage !== "green") return r;
    if (!isBrief(a)) { x.otherCost += r.costUsd; return r; }
    const first = x.calls.length === 0;
    if (first) m.wait = { how: "waiting", endedAt: null, callIndex: c.agentCalls.length - 1 };
    const call: Call = { prompt: String(a.prompt), resume: a.resume, startedAt: x.clock.now, leftAtStart: new Map(x.left.map((l) => [l.cmd, l.how])),
      interruptedAt: null, turnEndedAt: null, resultSent: false, returnedAt: null, returnSeq: null, returned: null };
    x.calls.push(call);
    const t = attempt517(world);
    if (first && t) t.interrupt = a.interrupt ?? null;
    const session = first ? x.result.session : (a.resume ?? x.result.session);
    const q = new FakeQuery(x, call, session, (reading) => {
      if (first && t) t.during = { reading };
      if (first) m.wait = { ...m.wait!, how: "aborted", endedAt: x.clock.now };
    });
    x.queries.push(q);
    const send = ({ options }: { prompt: string; options: any }) => {
      options.abortController?.signal.addEventListener("abort", () => q.aborted(), { once: true });
      void (first ? playFirst(world, x, m, q, options) : playNext(x, q)).catch((e) => q.end(e instanceof Error ? e : new Error(String(e))));
      return q;
    };
    const out = await runAgent(a, send as any);
    call.returnedAt = x.clock.now;
    call.returnSeq = tick(x);
    call.returned = out;
    return out;
  };
}

/** The stage's first call: its test runs, the commands it leaves running, then what PBI 517's steps say it does. */
async function playFirst(world: object, x: Ctx, m: RunCtx, q: FakeQuery, options: any): Promise<void> {
  q.init();
  const s = m.starter;
  for (const cmd of s?.cmds ?? (s ? [s.cmd] : [])) await q.background(cmd, options, null);
  for (const l of x.left) await q.background(l.cmd, options, l);
  q.say("I'll wait for the run's log to say how it went.", x.before);
  const doing = attempt517(world)?.doing ?? { kind: "log" as const, cmd: s?.cmd ?? "" };
  if (doing.kind === "read") q.read(doing.file);
  else if (doing.kind === "ends") {
    await x.clock.sleep(Math.max(0, (x.endsOnOwnMs ?? 0) - x.clock.now));
    q.say("The run is going in the background; I'm done for now.");
    q.endTurn(true);
  }
  // Otherwise the agent waits on the log for a line that never comes, until the cell interrupts its call.
}

/** The stage's next call: it runs for its time, then ends its turn with success. */
async function playNext(x: Ctx, q: FakeQuery): Promise<void> {
  q.init();
  if (x.nextMs > 0) await x.clock.sleep(x.nextMs);
  q.say("Carrying on with the stage: done.");
  q.endTurn(true);
}

/** The engine's `shell`: a planned command as a stand-in on the fake clock, anything else with `sh`. */
function shell(x: Ctx, m: RunCtx) {
  return (command: string, cwd: string, limitMs: number, signal?: AbortSignal) => new Promise<{ code: number; out: string; all: string; stopped: boolean }>((resolve) => {
    const k = [...m.plans.keys()].filter((p) => command.includes(p)).sort((a, b) => b.length - a.length)[0];
    if (k === undefined) {
      x.clock.busy++;
      const env: Record<string, string> = { CI: "true", PATH: process.env.PATH ?? "" };
      if (process.env.HOME) env.HOME = process.env.HOME;
      execFile("sh", ["-c", command], { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
        x.clock.busy--;
        x.clock.stir++;
        const all = `${stdout}${stderr}`;
        resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: all.slice(-2000), all, stopped: false });
      });
      return;
    }
    const p = m.plans.get(k)!;
    const limit = limitMs / MIN;
    const stopped = p.minutes > limit;
    x.clock.at(x.clock.now + (stopped ? limit : p.minutes) * MIN, () => resolve({ code: stopped ? 1 : p.exit, out: p.out.slice(-2000), all: p.out, stopped }));
    signal?.addEventListener("abort", () => resolve({ code: 1, out: p.out.slice(-2000), all: p.out, stopped: false }), { once: true });
  });
}

Before({ tags: "@pbi-1173" }, function ({ pickle }) {
  const m = setUp437(this);
  const c = cell(this);
  const x: Ctx = {
    clock: new Clock(), seq: 0, left: [], endsOnOwnMs: null,
    result: { costUsd: 0.1, tokensIn: 1000, tokensOut: 100, session: "sess-green-1" }, before: { tokensIn: 100, tokensOut: 10 }, nextMs: 0,
    calls: [], otherCost: 0, queries: [], ran: false, finished: false, recorded: null, message: null,
  };
  (this as { pbi1173?: Ctx }).pbi1173 = x;
  // PBI 517's step names the time a call ends on its own but keeps only that it does, so it's read here.
  for (const s of pickle.steps) {
    const own = /call ends on its own (\d+) (minutes?|seconds?) after/.exec(s.text);
    if (own) x.endsOnOwnMs = Number(own[1]) * (own[2]!.startsWith("minute") ? MIN : 1000);
  }
  c.now = () => new Date(T0 + x.clock.now);
  c.sleep = (ms: number) => x.clock.sleep(ms);
  c.agent = agent(this, x, c, m);
  c.deps = { shell: shell(x, m) };
});

After({ tags: "@pbi-1173" }, function () {
  const x = (this as { pbi1173?: Ctx }).pbi1173;
  for (const q of x?.queries ?? []) q.kill();
});

/** Runs the cell from `stage`, moving the fake clock on whenever the cell is quiet, until it finishes or is idle. */
async function run(world: object, stage: Stage): Promise<void> {
  const x = mine(world);
  const c = cell(world);
  const m = runCtx(world);
  assert.equal(x.ran, false, "the cell already ran in this scenario");
  x.ran = true;
  m.ran = stage;
  c.nextStage = stage;
  let finished = false;
  void runTheCell(world).finally(() => { finished = true; });
  let sig = "";
  let quietSince = Date.now();
  while (!finished) {
    await pause(20);
    const now = `${x.clock.stir}/${c.calls.length}/${c.agentCalls.length}/${x.clock.busy}`;
    if (now !== sig || x.clock.busy > 0) { sig = now; quietSince = Date.now(); continue; }
    const quiet = Date.now() - quietSince;
    if (quiet >= QUIET_MS && x.clock.next()) continue;
    if (quiet >= IDLE_MS) break;
  }
  x.finished = finished;
}

/** PBI 399's "When the cell runs Green" hands over here. */
export const pbi1173 = {
  active: (world: object) => (world as { pbi1173?: Ctx }).pbi1173 !== undefined,
  run: (world: object, stage: Stage) => run(world, stage),
};

// ---- Given ----

Given(/^Green's agent leaves "([^"]+)" running in the background, and it never ends$/, function (cmd: string) {
  mine(this).left.push({ cmd, never: true, afterTurnMs: null, taskId: "", how: "unstarted", endedAt: null, endSeq: null });
});

Given(/^Green's agent leaves "([^"]+)" running in the background, and it ends (\d+) minutes? after the agent's turn ends$/, function (cmd: string, n: string) {
  mine(this).left.push({ cmd, never: false, afterTurnMs: Number(n) * MIN, taskId: "", how: "unstarted", endedAt: null, endSeq: null });
});

Given(/^Green's next call ends its stage with success (\d+) minutes? after it starts$/, function (n: string) {
  mine(this).nextMs = Number(n) * MIN;
});

Given(/^the result message of Green's agent's interrupted call reports a cost of \$([\d.]+), (\d+) input tokens, (\d+) output tokens and session "([^"]+)"$/,
  function (cost: string, tin: string, tout: string, session: string) {
    mine(this).result = { costUsd: Number(cost), tokensIn: Number(tin), tokensOut: Number(tout), session };
  });

Given(/^the messages of Green's agent's interrupted call before its result report (\d+) input tokens and (\d+) output tokens$/, function (tin: string, tout: string) {
  mine(this).before = { tokensIn: Number(tin), tokensOut: Number(tout) };
});

// ---- When ----

// "When the cell runs Green" is PBI 399's step, which hands over to run() above.

When(/^the stall check runs (\d+) minutes after Green started$/, function (n: string) {
  // PBI 1247's feature shares it, and its steps run the stall check on their own clock.
  if (pbi1247.active(this)) return pbi1247.stallCheckAfterStart(this, Number(n));
  const x = mine(this);
  const c = cell(this);
  const start = greenStart(c);
  const at = start + Number(n) * MIN;
  x.clock.now = Math.max(x.clock.now, at - T0);
  const started = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started");
  assert.ok(started, "Green never started");
  const n0 = started.body.attempt;
  const mineOf = (k: { body: Record<string, any> }) => k.body.stageId === "green" && k.body.attempt === n0;
  const closing = c.calls.find((k) => k.route === "/stage" && mineOf(k) && k.body.status !== "started" && (k.at ?? 0) <= at);
  if (closing) {
    x.recorded = { status: String(closing.body.status), message: String(closing.body.message ?? closing.body.failureReason ?? "") };
    return;
  }
  // Progress is the attempt's `started` report, sent again as the meter reports progress, and each transcript upload.
  const progress = Math.max(...c.calls.filter((k) => (k.route === "/stage" && k.body.status === "started" || k.route === "/upload-url") && mineOf(k)).map((k) => k.at ?? 0));
  x.recorded = at - progress >= STALL_TIMEOUT_MS
    ? { status: "failed", message: stallMessage("stalled", STALL_TIMEOUT_MS, new Date(progress)) }
    : { status: "started", message: "" };
});

// ---- what reads the run ----

function greenStart(c: CellCtx): number {
  const s = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started");
  assert.ok(s?.at !== undefined, "Green never started");
  return s.at;
}

/** The stage's first call, the one the cell interrupts or doesn't. */
function firstCall(world: object): Call {
  const x = mine(world);
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const call = x.calls[0];
  assert.ok(call, "Green's agent was never called");
  return call;
}

function interruptedCall(world: object): Call {
  const call = firstCall(world);
  assert.notEqual(call.interruptedAt, null, "the cell didn't interrupt Green's agent's call");
  return call;
}

function returned(world: object): AgentResult {
  const call = interruptedCall(world);
  assert.ok(call.returned, `Green's interrupted call never returned: its agent's turn ${call.resultSent ? "ended with its result message, but the call was still waiting when the cell had nothing left to run" : "never ended"}`);
  return call.returned;
}

/** The stage's next call after its first. */
function nextCall(world: object): Call {
  const x = mine(world);
  const first = firstCall(world);
  const next = x.calls[1];
  const still = x.left.filter((l) => l.how === "running").map((l) => `"${l.cmd}"`);
  assert.ok(next, `Green's next call never started: its first call ${first.returned ? "returned" : "never returned"}`
    + `${still.length ? `, and ${still.join(" and ")} ${still.length > 1 ? "were" : "was"} still running` : ""}`);
  return next;
}

const minutesAfter = (c: CellCtx, at: number) => (T0 + at - greenStart(c)) / MIN;

function left(world: object, cmd: string): Left {
  const l = mine(world).left.find((k) => k.cmd === cmd);
  assert.ok(l, `Green's agent left no "${cmd}" running`);
  return l;
}

function recorded(world: object): { status: string; message: string } {
  // PBI 1247's feature shares the Thens that read the stall check.
  if (pbi1247.active(world)) return pbi1247.recorded(world);
  const r = mine(world).recorded;
  assert.ok(r, "the stall check never ran");
  return r;
}

const cellInterruptedRe = /\b(?:the )?cell\b[^.\n]*\binterrupt(?:ed|s)?\b|\binterrupt(?:ed|s)?\b[^.\n]*\bby the cell\b/i;
const stoppedRe = /\bstop(?:ped|s)?\b/i;

// ---- Then ----

Then(/^the cell interrupts Green's agent's call (\d+) minutes after Green started$/, function (n: string) {
  const call = interruptedCall(this);
  const at = minutesAfter(cell(this), call.interruptedAt!);
  assert.equal(at, Number(n), `the cell interrupted Green's agent's call ${at} minutes after Green started`);
});

Then("Green's agent's turn ends with its result message", function () {
  const call = interruptedCall(this);
  assert.ok(call.resultSent, "Green's agent's turn never ended with its result message");
});

Then(/^Green's next call starts by (\d+) minutes after Green started$/, function (n: string) {
  const next = nextCall(this);
  const at = minutesAfter(cell(this), next.startedAt);
  assert.ok(at <= Number(n), `Green's next call started ${at} minutes after Green started, not by ${n}`);
});

Then(/^Green's next call starts without waiting for "([^"]+)" to end$/, function (cmd: string) {
  const next = nextCall(this);
  const how = next.leftAtStart.get(left(this, cmd).cmd);
  assert.notEqual(how, "ended", `Green's next call started only once "${cmd}" had ended`);
});

Then(/^when Green's next call starts, "([^"]+)" is no longer running$/, function (cmd: string) {
  const next = nextCall(this);
  const how = next.leftAtStart.get(left(this, cmd).cmd);
  assert.ok(how === "stopped" || how === "ended", `"${cmd}" was still running when Green's next call started`);
});

Then("the message of Green's next call says the cell interrupted the agent", function () {
  const text = nextCall(this).prompt;
  mine(this).message = text;
  // PBI 517's "that message says ..." Thens read the same message.
  const t = attempt517(this);
  if (t) t.message = text;
  assert.ok(cellInterruptedRe.test(text), `the message of Green's next call doesn't say the cell interrupted the agent:\n${text}`);
});

Then(/^that message says the cell stopped "([^"]+)"$/, function (cmd: string) {
  const text = pbi1247.active(this) ? pbi1247.message(this) : mine(this).message;
  assert.ok(text !== null, "no step read the message");
  const own = text.split(/\n\s*\n/).filter((p) => p.includes(cmd));
  assert.ok(own.length, `the message doesn't name "${cmd}":\n${text}`);
  assert.ok(own.some((p) => stoppedRe.test(p) && /\bcell\b/i.test(p)), `the message doesn't say the cell stopped "${cmd}":\n${text}`);
});

Then(/^Green's interrupted call returns a cost of \$([\d.]+)$/, function (cost: string) {
  const r = returned(this);
  assert.ok(Math.abs(r.costUsd - Number(cost)) < 1e-9, `Green's interrupted call returned a cost of $${r.costUsd}, not $${cost}`);
});

Then(/^Green's interrupted call returns (\d+) input tokens and (\d+) output tokens$/, function (tin: string, tout: string) {
  const r = returned(this);
  assert.deepEqual({ in: r.tokensIn, out: r.tokensOut }, { in: Number(tin), out: Number(tout) }, "Green's interrupted call returned other token counts");
});

Then(/^Green's interrupted call returns session "([^"]+)"$/, function (session: string) {
  assert.equal(returned(this).sessionId, session, "Green's interrupted call returned another session");
});

Then(/^Green's next call resumes session "([^"]+)"$/, function (session: string) {
  assert.equal(nextCall(this).resume, session, "Green's next call doesn't resume that session");
});

Then(/^the stage's meter counts \$([\d.]+) for Green's interrupted call$/, function (cost: string) {
  const x = mine(this);
  const c = cell(this);
  returned(this);
  const started = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started")!;
  const closing = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.attempt === started.body.attempt && k.body.status !== "started");
  assert.ok(closing, "Green's attempt never ended, so its meter never reported");
  const others = x.otherCost + x.calls.slice(1).reduce((s, k) => s + (k.returned?.costUsd ?? 0), 0);
  const counted = Number(closing.body.costUsd) - others;
  assert.ok(Math.abs(counted - Number(cost)) < 1e-9, `the stage's meter counted $${counted} for Green's interrupted call, not $${cost}`);
});

Then(/^Green's agent's call returns only once "([^"]+)" has ended$/, function (cmd: string) {
  const call = firstCall(this);
  const l = left(this, cmd);
  assert.ok(call.returned && call.returnSeq !== null, "Green's agent's call never returned");
  assert.equal(l.how, "ended", `"${cmd}" didn't end by itself: it is ${l.how}`);
  assert.ok(l.endSeq! < call.returnSeq, `Green's agent's call returned before "${cmd}" had ended`);
});

Then("Green's attempt is not recorded as failed", function () {
  const r = recorded(this);
  assert.notEqual(r.status, "failed", `Green's attempt was recorded as failed: ${r.message}`);
});

Then("Green's attempt's message does not give a stall as the reason", function () {
  const r = recorded(this);
  assert.ok(!/\bstall(?:ed|s)?\b/i.test(r.message), `Green's attempt's message gives a stall as the reason: ${r.message}`);
});

Then("Green's attempt ends with success", function () {
  const r = recorded(this);
  assert.equal(r.status, "passed", `Green's attempt ended ${r.status}${r.message ? `: ${r.message}` : ""}`);
});
