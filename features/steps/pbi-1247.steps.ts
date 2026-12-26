// Step definitions for features/pbi-1247-agent-waiting-on-background-command-not-stalled.feature.
//
// The scenarios run the cell engine on PBI 437's harness world (pbi-437.steps.ts), as PBI 1173's do, with three of its
// parts swapped:
//
// - The agent. A stage's call goes through the cell's own `runAgent` (src/agent/run.ts), handed a fake agent process
//   in place of the Agent SDK's `query`, and the fake clock's `sleep` as its clock. The harness's scripted agent still
//   runs first, so the call is recorded and Green's work is committed as a real Green's would be, but what the engine
//   gets back is what `runAgent` folded from the fake process's messages. The fake process plays the SDK's part, with
//   the messages the SDK's types describe: it calls the PreToolUse hooks the options carry for each Bash call; it emits
//   `task_started` for each command the agent starts in the background, `task_updated` with `is_backgrounded` when it
//   moves a foreground command to the background, as Claude Code does past its 600-second limit, `task_notification`
//   when one ends or `stopTask` stops it, `background_tasks_changed` after each, and `session_state_changed` as a turn
//   starts and ends. It reads the session's input, so a message the cell sends after the brief reaches the agent and
//   starts its next turn. A command that ends by itself after the agent's turn has ended wakes the agent, which starts
//   its next turn in the same session, as Claude Code's task notification does. As the real one does, it keeps its
//   message stream open after a result while a background command still runs or its input is still open. `close()`
//   ends the process, and each command it still runs with it.
// - The clock. Time passes on a fake clock of timers. The next timer fires only once the cell has no work in flight,
//   counted rather than guessed: no real command of the engine's `shell` running, no I/O request of the process's
//   pending (a file read or write, a child process such as git, a socket write, a DNS lookup, a zlib or crypto job),
//   as async_hooks reports them, and no I/O callback run, for QUIET_MS of real time. Promise chains need no counting:
//   they run to their end before the driver's own timer can fire. So what the cell awaits then can only be the fake
//   clock or the fake agent process's next message, and a slow machine only makes the wait longer. When the cell has
//   done no work of its own for IDLE_MS of real time, with no timer left to fire or work that never settles, "the cell
//   runs Green" ends anyway, so a call that never returns fails a scenario on a Then.
// - The shell. The engine's `shell` runs each command with `sh`, as the gate's are; the clock stays put meanwhile.
//
// The stall check is the rule of src/scheduler/stall.ts, applied to what the cell reported by the time of the check on
// the fake clock: an attempt with no closing report by then whose last progress by then, its `started` report or a
// transcript upload, is the stall timeout old is failed with stall.ts's message.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { runAgent, type AgentResult } from "../../src/agent/run.ts";
import { STALL_TIMEOUT_MS, stallMessage } from "../../src/scheduler/stall.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { setUp437, type Ctx as RunCtx } from "./pbi-437.steps.ts";

const T0 = Date.parse("2026-12-25T09:00:00Z");
const MIN = 60_000;
/** How long the cell has had no work in flight, in real time, before the fake clock moves on to its next timer. */
const QUIET_MS = 300;
/** How long the cell does no work of its own, in real time, before "the cell runs Green" ends without it having finished. */
const IDLE_MS = 60_000;
const MODEL = "claude-opus-5-5";
const SESSION = "sess-green-1";
/** The session a call that doesn't resume one starts in. */
const OTHER_SESSION = "sess-green-2";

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

// ---- the work in flight ----

/**
 * The async resources that are one piece of I/O each, live from its start until its callback has run: fs requests,
 * child processes, stream writes and shutdowns, DNS lookups, zlib and crypto jobs. Long-lived handles, such as a
 * socket or a pipe held open, and timers aren't counted: a timer is the driver's own or a wait, not work.
 */
const IO = /REQ|WRAP$|^ZLIB$|JOB$|REQUEST$/;
const NOT_IO = new Set(["TCPWRAP", "PIPEWRAP", "TTYWRAP", "UDPWRAP", "TCPSERVERWRAP", "PIPESERVERWRAP", "SIGNALWRAP", "FSEVENTWRAP", "STATWATCHER", "TIMERWRAP", "HTTPINCOMINGMESSAGE", "HTTPCLIENTREQUEST"]);
const inFlight = new Map<number, string>();
/** Bumped each time an I/O callback runs. */
let ioRuns = 0;
const ioHook = createHook({
  init(id, type) { if (IO.test(type) && !NOT_IO.has(type)) inFlight.set(id, type); },
  before(id) { if (inFlight.has(id)) ioRuns++; },
  destroy(id) { inFlight.delete(id); },
});

// ---- the scenario ----

/** How a background command ends by itself, if it does. */
type Ending =
  | { kind: "never" }
  | { kind: "runs"; ms: number; exit: number }
  | { kind: "afterTurn"; ms: number; exit: number };

/** A command the agent starts, in the background or in the foreground until the fake process moves it there. */
type Bg = {
  cmd: string;
  /** When the agent starts it, after Green started, or null for as its call starts. */
  startAfterMs: number | null;
  /** For a foreground command: how long after it started the fake process moves it to the background. */
  movedAfterMs: number | null;
  ending: Ending;
  taskId: string;
  how: "unstarted" | "running" | "ended" | "stopped";
  startedAt: number | null;
  endedAt: number | null;
  /** How the cell stopped it, when it did. */
  stoppedBy: "stopTask" | "close" | "abort" | null;
};

/** One call of the stage's agent that went through `runAgent`. */
type Call = {
  prompt: string; resume: string | undefined; session: string; startedAt: number;
  turnEndedAt: number | null; returnedAt: number | null; returnSeq: number | null; returned: AgentResult | null;
};

/** One turn of the stage's agent, in whichever call. */
type Turn = { session: string; call: number; cause: "brief" | "heard" | "message" | "call"; startedAt: number; endedAt: number | null; endSeq: number | null };

type Ctx = {
  clock: Clock;
  seq: number;
  bgs: Bg[];
  /** When the agent's first turn ends with its result message, after Green started. */
  turnEndMs: number | null;
  /** When the agent goes silent, after Green started, sending nothing more. */
  silentMs: number | null;
  /** How long the agent's turn after it hears that a command ended runs before it ends its stage with success. */
  afterHear: { cmd: string; ms: number } | null;
  /** How long the agent's turn after its next message runs before it ends its stage with success. */
  afterMessageMs: number | null;
  calls: Call[];
  turns: Turn[];
  /** Each command whose end the agent heard of. */
  heard: { cmd: string; exit: number; at: number; session: string }[];
  /** Each message the agent got after its brief: one the cell sent into the session, or a later call's prompt. */
  got: { text: string; at: number; call: number; via: "input" | "call" }[];
  queries: FakeQuery[];
  ran: boolean; finished: boolean;
  /** Each stall check, at its time on the fake clock, with the attempt as it found it. */
  checks: { at: number; status: string; message: string }[];
  /** The attempt as the last stall check found it. */
  recorded: { status: string; message: string } | null;
  /** The message "that message" means. */
  message: string | null;
};

function mine(world: object): Ctx {
  const w = world as { pbi1247?: Ctx };
  assert.ok(w.pbi1247, "this isn't a PBI 1247 scenario");
  return w.pbi1247;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const tick = (x: Ctx) => ++x.seq;
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const ms = (n: string) => Number(n) * MIN;

/** The fake clock's time Green started at, by its `started` report. */
function greenStartClock(c: CellCtx): number {
  const s = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started");
  return s?.at !== undefined ? s.at - T0 : 0;
}

// ---- the fake agent process ----

type Hook = (input: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<any>;
type Options = { cwd?: string; hooks?: Record<string, { matcher?: string; hooks: Hook[] }[]>; abortController?: AbortController };

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((b: any) => typeof b === "string" ? b : typeof b?.text === "string" ? b.text : typeof b?.content === "string" ? b.content : "").join("\n") : "";

/**
 * One Claude Code process, as the SDK's `query` hands it back: its messages, and `interrupt`, `stopTask` and `close`.
 * Its stream ends once the agent's turn has ended, no background command of its still runs and its input has closed.
 */
class FakeQuery implements AsyncIterable<any> {
  private queue: any[] = [];
  private waiters: (() => void)[] = [];
  private done = false;
  private error: Error | null = null;
  private n = 0;
  turnOver = true;
  private inputClosed = false;
  private turn: Turn | null = null;
  /** The commands this process runs as tasks. */
  readonly mine: Bg[] = [];
  /** Whether its first turn has ended, from which the commands that end "after the agent's turn ends" count. */
  private firstTurnOver = false;

  private x: Ctx;
  private call: Call;
  private index: number;
  readonly session: string;

  constructor(x: Ctx, call: Call, index: number, session: string) {
    this.x = x;
    this.call = call;
    this.index = index;
    this.session = session;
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
    this.push({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    this.endTurn(false);
    return undefined;
  }

  async stopTask(taskId: string): Promise<void> {
    const b = this.mine.find((t) => t.taskId === taskId);
    if (b) this.finish(b, "stopped", "stopTask");
  }

  /** Ends the process, and each command it still runs in the background with it. */
  close(): void {
    for (const b of this.mine) if (b.how === "running") { b.how = "stopped"; b.endedAt = this.x.clock.now; b.stoppedBy = "close"; }
    if (!this.turnOver) this.closeTurn();
    this.end();
  }

  /** The scenario is over: whatever still waits on this process stops waiting. */
  kill(): void {
    this.end(new Error("the scenario is over"));
  }

  /** The call's abort, the hard stop: it ends the turn, but the stream stays open while a background command runs. */
  aborted(): void {
    if (!this.turnOver) this.endTurn(false);
    if (!this.mine.some((b) => b.how === "running")) this.end(new Error("Claude Code process aborted by user"));
  }

  // ---- the session's input ----

  /** Reads the session's input: the brief, then each message the cell sends, which reaches the agent. */
  async read(prompt: string | AsyncIterable<any>): Promise<void> {
    if (typeof prompt !== "string") {
      let first = true;
      for await (const m of prompt) {
        if (first) { first = false; continue; }
        if (this.done) break;
        this.x.got.push({ text: textOf(m?.message?.content), at: this.x.clock.now, call: this.index, via: "input" });
        this.wake("message");
      }
    }
    this.inputClosed = true;
    this.maybeEnd();
  }

  // ---- what the process does ----

  init(): void {
    this.push({ type: "system", subtype: "init", model: MODEL, cwd: "", tools: ["Bash", "Read"], mcp_servers: [], permissionMode: "bypassPermissions", apiKeySource: "none", slash_commands: [], output_style: "default" });
  }

  /** A turn starts, as for the brief, a later call's prompt, a message the cell sent or a task's notification. */
  startTurn(cause: Turn["cause"]): void {
    this.turnOver = false;
    this.turn = { session: this.session, call: this.index, cause, startedAt: this.x.clock.now, endedAt: null, endSeq: null };
    this.x.turns.push(this.turn);
    this.push({ type: "system", subtype: "session_state_changed", state: "running" });
  }

  say(text: string): void {
    this.push({ type: "assistant", parent_tool_use_id: null, message: { id: `msg_${this.session}_${++this.n}`, type: "message", role: "assistant", model: MODEL,
      content: [{ type: "text", text }], usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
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

  /** A Bash call, through the PreToolUse hooks the call's options carry, as the SDK runs them, then its task. */
  async bash(b: Bg, options: Options): Promise<void> {
    // The CLI names a task by the Bash call's description input, not its command, so the description differs.
    const description = "Run a step of the stage";
    const background = b.movedAfterMs === null;
    const input = { command: b.cmd, description, ...(background ? { run_in_background: true } : { timeout: 600_000 }) };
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
    b.taskId = `b${randomUUID().slice(0, 8)}`;
    b.how = "running";
    b.startedAt = this.x.clock.now;
    this.mine.push(b);
    this.push({ type: "system", subtype: "task_started", task_id: b.taskId, tool_use_id: id, description, task_type: "local_bash", is_backgrounded: background });
    if (b.ending.kind === "runs") { const end = b.ending; this.x.clock.at(this.x.clock.now + end.ms, () => this.finish(b, "ended")); }
    if (background) {
      this.toolResult(id, `Command running in background with ID: ${b.taskId}. Output is being written to: /tmp/claude/tasks/${b.taskId}.output`);
      this.tasksChanged();
      return;
    }
    // Claude Code moves a foreground command past its limit to the background, and the tool call answers then.
    this.x.clock.at(this.x.clock.now + b.movedAfterMs!, () => {
      if (b.how !== "running") return;
      this.push({ type: "system", subtype: "task_updated", task_id: b.taskId, patch: { is_backgrounded: true } });
      this.toolResult(id, `Command was moved to the background with ID: ${b.taskId} after it ran past ${600} seconds. Output is being written to: /tmp/claude/tasks/${b.taskId}.output`);
      this.tasksChanged();
    });
  }

  private tasksChanged(): void {
    this.push({ type: "system", subtype: "background_tasks_changed",
      tasks: this.mine.filter((b) => b.how === "running").map((b) => ({ task_id: b.taskId, task_type: "local_bash", description: "Run a step of the stage" })) });
  }

  /** The agent's turn ends with its result message: an error result on an interrupt or abort, else a success. */
  endTurn(ok: boolean, text = "done"): void {
    if (this.turnOver) return;
    this.push({ type: "result", subtype: ok ? "success" : "error_during_execution", is_error: !ok, ...(ok ? { result: text } : { errors: ["[Request interrupted by user]"] }),
      duration_ms: 0, duration_api_ms: 0, num_turns: 1, stop_reason: null, total_cost_usd: 0.05,
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { [MODEL]: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.05, contextWindow: 200_000, maxOutputTokens: 32_000 } },
      permission_denials: [] });
    this.closeTurn();
    this.push({ type: "system", subtype: "session_state_changed", state: "idle" });
    if (!this.firstTurnOver) {
      this.firstTurnOver = true;
      for (const b of this.mine) {
        if (b.how === "running" && b.ending.kind === "afterTurn") { const end = b.ending; this.x.clock.at(this.x.clock.now + end.ms, () => this.finish(b, "ended")); }
      }
    }
    this.maybeEnd();
  }

  private closeTurn(): void {
    this.turnOver = true;
    if (this.call.turnEndedAt === null) this.call.turnEndedAt = this.x.clock.now;
    if (this.turn) { this.turn.endedAt = this.x.clock.now; this.turn.endSeq = tick(this.x); }
  }

  /** A command ends by itself, and the agent hears it, or the cell stops it. */
  finish(b: Bg, how: "ended" | "stopped", by: Bg["stoppedBy"] = null): void {
    if (b.how !== "running") return;
    b.how = how;
    b.endedAt = this.x.clock.now;
    b.stoppedBy = by;
    const exit = b.ending.kind === "never" ? 143 : b.ending.exit;
    this.push({ type: "system", subtype: "task_notification", task_id: b.taskId, status: how === "stopped" ? "stopped" : exit === 0 ? "completed" : "failed",
      output_file: `/tmp/claude/tasks/${b.taskId}.output`,
      summary: how === "stopped" ? `Background command "${b.cmd}" was stopped` : `Background command "${b.cmd}" ${exit === 0 ? "completed" : "failed"} (exit code ${exit})` });
    this.tasksChanged();
    if (how === "ended") {
      // Claude Code tells the agent of the command's end, which starts its next turn when its turn had ended.
      this.x.heard.push({ cmd: b.cmd, exit, at: this.x.clock.now, session: this.session });
      if (this.turnOver) this.wake("heard", b.cmd);
    }
    this.maybeEnd();
  }

  /** The agent's next turn, as a message or a task's notification starts it: it ends its stage with success. */
  private wake(cause: "heard" | "message", cmd?: string): void {
    if (!this.turnOver || this.done) return;
    this.startTurn(cause);
    const wait = cause === "heard" ? (this.x.afterHear && this.x.afterHear.cmd === cmd ? this.x.afterHear.ms : 0) : (this.x.afterMessageMs ?? 0);
    this.say(cause === "heard" ? `"${cmd}" has ended; carrying on with the stage.` : "Understood; carrying on with the stage.");
    void this.x.clock.sleep(wait).then(() => {
      if (this.turnOver || this.done) return;
      this.say("The stage is done.");
      this.endTurn(true);
    });
  }

  private maybeEnd(): void {
    if (this.turnOver && this.inputClosed && !this.mine.some((b) => b.how === "running")) this.end();
  }
}

// ---- the agent, the shell and the run ----

const isBrief = (a: any) => a.mode !== "judge" && !a.agent && !String(a.prompt).startsWith("# Definition of Done");

/** The stage's agent: the harness's scripted one for its side effects, then `runAgent` against the fake process. */
function agent(x: Ctx, c: CellCtx, m: RunCtx) {
  return async (a: any, base: (a: any) => Promise<any>) => {
    const r = await base(a);
    if (c.stage !== "green" || !isBrief(a)) return r;
    const first = x.calls.length === 0;
    if (first) m.wait = { how: "none", endedAt: null, callIndex: c.agentCalls.length - 1 };
    const index = x.calls.length;
    const session = first ? SESSION : (a.resume ?? OTHER_SESSION);
    const call: Call = { prompt: String(a.prompt), resume: a.resume, session, startedAt: x.clock.now, turnEndedAt: null, returnedAt: null, returnSeq: null, returned: null };
    x.calls.push(call);
    if (!first) x.got.push({ text: call.prompt, at: x.clock.now, call: index, via: "call" });
    const q = new FakeQuery(x, call, index, session);
    x.queries.push(q);
    const send = ({ prompt, options }: { prompt: string | AsyncIterable<any>; options: Options }) => {
      options.abortController?.signal.addEventListener("abort", () => q.aborted(), { once: true });
      void q.read(prompt).catch((e) => q.end(e instanceof Error ? e : new Error(String(e))));
      void (first ? playFirst(x, c, q, options) : playNext(x, q)).catch((e) => q.end(e instanceof Error ? e : new Error(String(e))));
      return q;
    };
    // The call gets only what the engine passes, so the scenarios show the engine gives it the cell's clock.
    const out = await runAgent(a, send as any);
    call.returnedAt = x.clock.now;
    call.returnSeq = tick(x);
    call.returned = out;
    return out;
  };
}

/** The stage's first call: the commands its agent starts, then its turn ends, or it goes silent. */
async function playFirst(x: Ctx, c: CellCtx, q: FakeQuery, options: Options): Promise<void> {
  const g0 = greenStartClock(c);
  q.init();
  q.startTurn("brief");
  q.say("I'll start what the stage needs.");
  for (const b of x.bgs.filter((k) => k.startAfterMs === null)) await q.bash(b, options);
  for (const b of x.bgs.filter((k) => k.startAfterMs !== null)) x.clock.at(g0 + b.startAfterMs!, () => void q.bash(b, options).catch((e) => q.end(e)));
  if (x.silentMs !== null) {
    await x.clock.sleep(g0 + x.silentMs - x.clock.now);
    q.say("Let me think about how to go on.");
    return; // and it sends nothing more
  }
  await x.clock.sleep(g0 + (x.turnEndMs ?? 0) - x.clock.now);
  q.say("What I started runs in the background; I'll wait for it.");
  q.endTurn(true);
}

/** A later call of the stage: it ends its stage with success once its time has passed. */
async function playNext(x: Ctx, q: FakeQuery): Promise<void> {
  q.init();
  q.startTurn("call");
  q.say("Carrying on with the stage.");
  await x.clock.sleep(x.afterMessageMs ?? 0);
  q.say("The stage is done.");
  q.endTurn(true);
}

/** The engine's `shell`: every command with `sh`, while the clock stays put. */
function shell(x: Ctx) {
  return (command: string, cwd: string) => new Promise<{ code: number; out: string; all: string; stopped: boolean }>((resolve) => {
    x.clock.busy++;
    const env: Record<string, string> = { CI: "true", PATH: process.env.PATH ?? "" };
    if (process.env.HOME) env.HOME = process.env.HOME;
    execFile("sh", ["-c", command], { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
      x.clock.busy--;
      x.clock.stir++;
      const all = `${stdout}${stderr}`;
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: all.slice(-2000), all, stopped: false });
    });
  });
}

Before({ tags: "@pbi-1247" }, function () {
  const m = setUp437(this);
  const c = cell(this);
  const x: Ctx = {
    clock: new Clock(), seq: 0, bgs: [], turnEndMs: null, silentMs: null, afterHear: null, afterMessageMs: null,
    calls: [], turns: [], heard: [], got: [], queries: [], ran: false, finished: false, checks: [], recorded: null, message: null,
  };
  (this as { pbi1247?: Ctx }).pbi1247 = x;
  c.now = () => new Date(T0 + x.clock.now);
  c.sleep = (t: number) => x.clock.sleep(t);
  c.agent = agent(x, c, m);
  c.deps = { shell: shell(x) };
});

After({ tags: "@pbi-1247" }, function () {
  const x = (this as { pbi1247?: Ctx }).pbi1247;
  for (const q of x?.queries ?? []) q.kill();
});

/** Runs the cell from Green, moving the fake clock on whenever the cell is quiet, until it finishes or is idle. */
async function run(world: object): Promise<void> {
  const x = mine(world);
  const c = cell(world);
  const m = (world as { pbi437?: RunCtx }).pbi437!;
  assert.equal(x.ran, false, "the cell already ran in this scenario");
  x.ran = true;
  m.ran = "green";
  c.nextStage = "green";
  let finished = false;
  void runTheCell(world).finally(() => { finished = true; });
  let sig = "";
  let apiCalls = c.calls.length;
  let quietSince = Date.now();
  // The last time the cell did work of its own. A call to the cell API holds the clock but doesn't count here: the cell
  // renews its lease and uploads its transcript on timers of real time, so a cell whose call never returns would
  // otherwise never be given up on. Nor does work in flight, so a request that never settles can't hold the driver.
  let workedAt = Date.now();
  ioHook.enable();
  try {
    while (!finished) {
      await pause(20);
      const now = `${x.clock.stir}/${c.agentCalls.length}/${ioRuns}`;
      if (now !== sig) { sig = now; workedAt = quietSince = Date.now(); continue; }
      if (c.calls.length !== apiCalls || x.clock.busy > 0 || inFlight.size > 0) { apiCalls = c.calls.length; quietSince = Date.now(); }
      else if (Date.now() - quietSince >= QUIET_MS) {
        if (x.clock.next()) continue;
        // An agent silent by design, with nothing in flight and no timer left, ends the run without waiting out IDLE_MS.
        if (x.silentMs !== null && x.clock.now >= greenStartClock(c) + x.silentMs) break;
      }
      if (Date.now() - workedAt >= IDLE_MS) break;
    }
  } finally {
    ioHook.disable();
    inFlight.clear();
  }
  x.finished = finished;
}

// ---- the stall check ----

function greenStart(c: CellCtx): number {
  const s = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started");
  assert.ok(s?.at !== undefined, "Green never started");
  return s.at;
}

/** Green's attempt's closing report, when it sent one. */
function closing(c: CellCtx): { at: number; status: string; message: string } | null {
  const started = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started");
  if (!started) return null;
  const k = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.attempt === started.body.attempt && k.body.status !== "started");
  return k ? { at: k.at ?? 0, status: String(k.body.status), message: String(k.body.message ?? k.body.failureReason ?? "") } : null;
}

/** The stall check at `at`, a time on the fake clock as a date's milliseconds, on what the cell had reported by then. */
function stallCheck(world: object, at: number): void {
  const x = mine(world);
  const c = cell(world);
  const started = c.calls.find((k) => k.route === "/stage" && k.body.stageId === "green" && k.body.status === "started");
  assert.ok(started, "Green never started");
  const n0 = started.body.attempt;
  const ofIt = (k: { body: Record<string, any> }) => k.body.stageId === "green" && k.body.attempt === n0;
  const end = c.calls.find((k) => k.route === "/stage" && ofIt(k) && k.body.status !== "started" && (k.at ?? 0) <= at);
  let r: { status: string; message: string };
  if (end) r = { status: String(end.body.status), message: String(end.body.message ?? end.body.failureReason ?? "") };
  else {
    // Progress is the attempt's `started` report, sent again as the meter reports progress, and each transcript upload.
    const progress = Math.max(...c.calls.filter((k) => (k.route === "/stage" && k.body.status === "started" || k.route === "/upload-url") && ofIt(k) && (k.at ?? 0) <= at).map((k) => k.at ?? 0));
    r = at - progress >= STALL_TIMEOUT_MS
      ? { status: "failed", message: stallMessage("stalled", STALL_TIMEOUT_MS, new Date(progress)) }
      : { status: "started", message: "" };
  }
  x.checks.push({ at, ...r });
  x.recorded = r;
}

/** The fake clock's time, as a date's milliseconds, Green's agent's first turn ended at. */
function turnEnded(world: object): number {
  const x = mine(world);
  const call = x.calls[0];
  assert.ok(call, "Green's agent was never called");
  assert.ok(call.turnEndedAt !== null, "Green's agent's turn never ended");
  return T0 + call.turnEndedAt;
}

/** Each minute from Green's start to `until`, both included. */
function everyMinute(world: object, until: number): void {
  const start = greenStart(cell(world));
  for (let at = start; at <= until; at += MIN) stallCheck(world, at);
}

/** PBI 399's "When the cell runs Green", and PBI 1173's steps this feature shares, hand over here. */
export const pbi1247 = {
  active: (world: object) => (world as { pbi1247?: Ctx }).pbi1247 !== undefined,
  run: (world: object) => run(world),
  stallCheckAfterStart: (world: object, n: number) => stallCheck(world, greenStart(cell(world)) + n * MIN),
  /** The attempt as the last stall check found it, or, in a scenario with no stall check, as its closing report left it. */
  recorded: (world: object): { status: string; message: string } => {
    const r = mine(world).recorded ?? closing(cell(world));
    assert.ok(r, "the stall check never ran, and Green's attempt sent no closing report");
    return r;
  },
  message: (world: object): string | null => mine(world).message,
  didntStop: (world: object, cmd: string) => {
    const b = bg(world, cmd);
    assert.equal(b.stoppedBy, null, `the cell stopped "${cmd}" ${minutesAfterTurn(world, b.endedAt!)} minutes after Green's agent's turn ended`);
  },
};

// ---- Given ----

function addBg(world: object, cmd: string, ending: Ending, startAfterMs: number | null = null, movedAfterMs: number | null = null): void {
  mine(world).bgs.push({ cmd, startAfterMs, movedAfterMs, ending, taskId: "", how: "unstarted", startedAt: null, endedAt: null, stoppedBy: null });
}

Given(/^Green's agent starts "([^"]+)" in the background, and it runs for (\d+) minutes?$/, function (cmd: string, n: string) {
  addBg(this, cmd, { kind: "runs", ms: ms(n), exit: 0 });
});

Given(/^Green's agent starts "([^"]+)" in the background, and it runs for (\d+) minutes? and exits (\d+)$/, function (cmd: string, n: string, exit: string) {
  addBg(this, cmd, { kind: "runs", ms: ms(n), exit: Number(exit) });
});

Given(/^Green's agent starts "([^"]+)" in the background, and it ends with exit (\d+) (\d+) minutes? after Green's agent's turn ends$/, function (cmd: string, exit: string, n: string) {
  addBg(this, cmd, { kind: "afterTurn", ms: ms(n), exit: Number(exit) });
});

Given(/^Green's agent starts "([^"]+)" in the background(?: (\d+) minutes? after Green started)?, and it never ends$/, function (cmd: string, at: string | null) {
  addBg(this, cmd, { kind: "never" }, at == null ? null : ms(at));
});

Given(/^Green's agent runs "([^"]+)" in the foreground, and the fake agent process moves it to the background after (\d+) minutes, as Claude Code does$/, function (cmd: string, n: string) {
  addBg(this, cmd, { kind: "never" }, null, ms(n));
});

Given(/^"([^"]+)" ends with exit (\d+) (\d+) minutes? after Green's agent's turn ends$/, function (cmd: string, exit: string, n: string) {
  const b = mine(this).bgs.find((k) => k.cmd === cmd);
  assert.ok(b, `no step started "${cmd}"`);
  b.ending = { kind: "afterTurn", ms: ms(n), exit: Number(exit) };
});

Given("Green's agent starts no command in the background", function () {
  assert.deepEqual(mine(this).bgs, [], "a step already started a command");
});

Given(/^Green's agent's turn ends with its result message (\d+) minutes? after Green started(?:, while (?:"([^"]+)" still runs|both commands still run))?$/, function (n: string, cmd: string | null) {
  const x = mine(this);
  if (cmd != null) assert.ok(x.bgs.some((b) => b.cmd === cmd), `no step started "${cmd}"`);
  x.turnEndMs = ms(n);
});

Given(/^Green's agent goes silent (\d+) minutes? after Green started, with no tool call open, and sends nothing more$/, function (n: string) {
  mine(this).silentMs = ms(n);
});

Given(/^Green's agent ends its stage with success (\d+) minutes? after it hears that "([^"]+)" ended$/, function (n: string, cmd: string) {
  mine(this).afterHear = { cmd, ms: ms(n) };
});

Given(/^Green's agent ends its stage with success (\d+) minutes? after its next message arrives$/, function (n: string) {
  mine(this).afterMessageMs = ms(n);
});

// ---- When ----

// "When the cell runs Green" is PBI 399's step, which hands over to run() above, and "the stall check runs N minutes
// after Green started" is PBI 1173's, which hands over to stallCheckAfterStart.

When(/^the stall check runs (\d+) minutes after Green's agent's turn ended$/, function (n: string) {
  stallCheck(this, turnEnded(this) + ms(n));
});

When(/^the stall check runs every minute from Green's start until (\d+) minutes after Green's agent's turn ended$/, function (n: string) {
  everyMinute(this, turnEnded(this) + ms(n));
});

When("the stall check runs every minute until Green ends", function () {
  const end = closing(cell(this));
  // A Green that never ended leaves its attempt open, and the factory's checks go on past the fake clock's last time.
  everyMinute(this, end ? end.at : T0 + mine(this).clock.now + STALL_TIMEOUT_MS);
});

// ---- what reads the run ----

function firstCall(world: object): Call {
  const x = mine(world);
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const call = x.calls[0];
  assert.ok(call, "Green's agent was never called");
  return call;
}

function bg(world: object, cmd: string): Bg {
  const b = mine(world).bgs.find((k) => k.cmd === cmd);
  assert.ok(b, `Green's agent started no "${cmd}"`);
  return b;
}

const minutesAfterTurn = (world: object, at: number) => (T0 + at - turnEnded(world)) / MIN;
const minutesAfterStart = (world: object, at: number) => (T0 + at - greenStart(cell(world))) / MIN;
const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;

/** Whether a command was running at `at`, a time on the fake clock as a date's milliseconds. */
function runningAt(b: Bg, at: number): boolean {
  return b.startedAt !== null && T0 + b.startedAt <= at && (b.endedAt === null || T0 + b.endedAt > at);
}

/** The agent's turn after its first. */
function nextTurn(world: object): Turn {
  const x = mine(world);
  firstCall(world);
  const t = x.turns[1];
  const still = x.bgs.filter((b) => b.how === "running").map((b) => `"${b.cmd}"`);
  assert.ok(t, `Green's agent never had a next turn${still.length ? `: ${still.join(" and ")} ${still.length > 1 ? "were" : "was"} still running when the cell had nothing left to run` : ""}`);
  return t;
}

/** The first message the agent got after its first turn ended, which "that message" then means. */
function nextMessage(world: object): string {
  const x = mine(world);
  const call = firstCall(world);
  const g = x.got.find((k) => call.turnEndedAt !== null && k.at >= call.turnEndedAt);
  assert.ok(g, `Green's agent got no message after its turn ended${call.returnedAt === null ? ", and its call never returned" : ""}`);
  x.message = g.text;
  return g.text;
}

const cellStoppedRe = /\bcell\b[^.\n]*\bstop(?:ped|s)?\b|\bstop(?:ped|s)?\b[^.\n]*\bby the cell\b/i;
const goesOnRe = /\bstage\b[^.\n]*\b(?:goes on|go on|going on|continues|carr(?:y|ies) on)\b|\b(?:go(?:es)? on|continue|carry on)\b[^.\n]*\bstage\b/i;

// ---- Then ----

// "Green's attempt is not recorded as failed", "... does not give a stall as the reason", "Green's attempt ends with
// success" and "that message says the cell stopped ..." are PBI 1173's steps, and "the cell didn't stop ..." is PBI
// 399's, which read this scenario's stall check, message and commands through pbi1247 above.

Then("no stall check recorded Green's attempt as failed", function () {
  const x = mine(this);
  assert.ok(x.checks.length > 0, "the stall check never ran");
  const failed = x.checks.find((k) => k.status === "failed");
  assert.equal(failed, undefined, failed ? `the stall check ${minutesAfterStart(this, failed.at - T0)} minutes after Green started recorded Green's attempt as failed: ${failed.message}` : "");
});

Then("Green's attempt is recorded as failed", function () {
  const r = pbi1247.recorded(this);
  assert.equal(r.status, "failed", `Green's attempt was recorded as ${r.status}`);
});

Then("Green's attempt's message gives a stall as the reason, naming the 10-minute stall timeout", function () {
  const r = pbi1247.recorded(this);
  assert.ok(/\bstall(?:ed|s)?\b/i.test(r.message), `Green's attempt's message doesn't give a stall as the reason: ${r.message}`);
  assert.ok(/\b10[- ]minutes?\b/.test(r.message), `Green's attempt's message doesn't name the 10-minute stall timeout: ${r.message}`);
});

Then(/^Green's agent hears that "([^"]+)" ended(?: with exit (\d+))?$/, function (cmd: string, exit: string | null) {
  firstCall(this);
  const b = bg(this, cmd);
  const h = mine(this).heard.find((k) => k.cmd === cmd);
  assert.ok(h, `Green's agent never heard that "${cmd}" ended: it is ${b.how}${b.stoppedBy ? `, by ${b.stoppedBy}` : ""}`);
  if (exit != null) assert.equal(h.exit, Number(exit), `Green's agent heard that "${cmd}" ended with exit ${h.exit}`);
});

Then(/^Green's agent's next turn is in session "([^"]+)"$/, function (session: string) {
  const t = nextTurn(this);
  assert.equal(t.session, session, `Green's agent's next turn is in session "${t.session}"`);
});

Then("Green's agent's call returns only once its next turn has ended", function () {
  const call = firstCall(this);
  const t = nextTurn(this);
  assert.equal(t.call, 0, "Green's agent's next turn came in another call");
  assert.ok(call.returned && call.returnSeq !== null, "Green's agent's call never returned");
  assert.ok(t.endSeq !== null && t.endSeq < call.returnSeq, "Green's agent's call returned before its next turn had ended");
});

Then(/^Green's agent's call returns (\d+) minutes after Green started$/, function (n: string) {
  const call = firstCall(this);
  assert.ok(call.returnedAt !== null, `Green's agent's call never returned${call.turnEndedAt !== null ? ", though its turn ended" : ""}`);
  const at = minutesAfterStart(this, call.returnedAt);
  assert.ok(same(at, Number(n)), `Green's agent's call returned ${at} minutes after Green started`);
});

Then(/^the cell stops "([^"]+)" (\d+) minutes after Green's agent's turn ended$/, function (cmd: string, n: string) {
  firstCall(this);
  const b = bg(this, cmd);
  assert.ok(b.stoppedBy !== null, `the cell never stopped "${cmd}": it is ${b.how}${b.endedAt !== null ? ` since ${minutesAfterTurn(this, b.endedAt)} minutes after Green's agent's turn ended` : ""}`);
  const at = minutesAfterTurn(this, b.endedAt!);
  assert.ok(same(at, Number(n)), `the cell stopped "${cmd}" ${at} minutes after Green's agent's turn ended`);
});

Then(/^"([^"]+)" is still running (\d+) minutes after Green's agent's turn ended$/, function (cmd: string, n: string) {
  firstCall(this);
  assert.ok(runningAt(bg(this, cmd), turnEnded(this) + ms(n)), `"${cmd}" wasn't running ${n} minutes after Green's agent's turn ended`);
});

Then(/^"([^"]+)" is still running (\d+) minutes after Green started$/, function (cmd: string, n: string) {
  firstCall(this);
  assert.ok(runningAt(bg(this, cmd), greenStart(cell(this)) + ms(n)), `"${cmd}" wasn't running ${n} minutes after Green started`);
});

Then("the cell stops no command", function () {
  firstCall(this);
  const stopped = mine(this).bgs.filter((b) => b.stoppedBy !== null).map((b) => b.cmd);
  assert.deepEqual(stopped, [], `the cell stopped ${stopped.map((s) => `"${s}"`).join(" and ")}`);
});

Then(/^the next message Green's agent gets names "([^"]+)"(?: and "([^"]+)")?$/, function (a: string, b: string | null) {
  const text = nextMessage(this);
  for (const cmd of [a, b].filter((k): k is string => k != null)) assert.ok(text.includes(cmd), `the next message Green's agent gets doesn't name "${cmd}":\n${text}`);
});

Then("that message says the agent's stage goes on", function () {
  const text = mine(this).message;
  assert.ok(text !== null, "no step read the message");
  assert.ok(goesOnRe.test(text), `the message doesn't say the agent's stage goes on:\n${text}`);
});

Then(/^the message that tells Green's agent the cell stopped a command names "([^"]+)"$/, function (cmd: string) {
  const x = mine(this);
  firstCall(this);
  const g = x.got.find((k) => cellStoppedRe.test(k.text));
  assert.ok(g, `no message told Green's agent the cell stopped a command${x.got.length ? `; it got:\n${x.got.map((k) => k.text).join("\n---\n")}` : ""}`);
  x.message = g.text;
  assert.ok(g.text.includes(cmd), `the message that tells Green's agent the cell stopped a command doesn't name "${cmd}":\n${g.text}`);
});

Then("that message does not name {string}", function (cmd: string) {
  const text = mine(this).message;
  assert.ok(text !== null, "no step read the message");
  assert.ok(!text.includes(cmd), `the message names "${cmd}":\n${text}`);
});
