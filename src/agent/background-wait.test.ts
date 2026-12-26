// #1247: a call whose agent's turn has ended while a background command it started still runs waits on that command on
// its own clock, tells the cell it's waiting every WAIT_BEAT_MS, and stops a command still running BACKGROUND_WAIT_MS
// after the turn ended, telling the agent in the same session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_STOPPED, BACKGROUND_WAIT_MS, runAgent, WAIT_BEAT_MS, type Send } from "./run.ts";

const ids = { uuid: "00000000-0000-0000-0000-000000000000", session_id: "s1" };
const base = { prompt: "p", model: "claude-opus-5-5", effort: "medium" as const, cwd: ".", mode: "cell" as const, signal: new AbortController().signal };
const turn = () => new Promise<void>((r) => setImmediate(r));

/** A clock whose sleeps resolve only when `advance` moves it past them. */
function clock() {
  let now = 0;
  const timers: { at: number; fire: () => void }[] = [];
  return {
    get now() { return now; },
    sleep: (ms: number) => new Promise<void>((res) => { timers.push({ at: now + ms, fire: res }); }),
    pending: () => timers.length,
    async advance(ms: number) {
      const to = now + ms;
      for (;;) {
        await turn();
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0]!.at > to) break;
        const t = timers.shift()!;
        now = t.at;
        t.fire();
      }
      now = to;
      await turn();
    },
  };
}

const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, modelUsage: {}, permission_denials: [], ...ids });
const sys = (subtype: string, m: object = {}) => ({ type: "system", subtype, ...ids, ...m });
const bash = (id: string, command: string) => ({ type: "assistant", parent_tool_use_id: null, message: { id: `m${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] }, ...ids });
const say = (text: string) => ({ type: "assistant", parent_tool_use_id: null, message: { id: `m${text}`, role: "assistant", content: [{ type: "text", text }] }, ...ids });

/**
 * A session as Claude Code plays it: the first turn starts each command in the background and ends; a message in the
 * session's input, or a command that ends by itself, starts another turn that ends at once. `stopTask` stops a command.
 */
function session(commands: string[], got: string[], stopped: string[]) {
  const queue: object[] = [];
  let wake = () => {};
  let over = false;
  let turnOver = false;
  const running = new Map<string, string>();
  const push = (...m: object[]) => { queue.push(...m); wake(); };
  const nextTurn = (why: string) => { turnOver = false; push(sys("session_state_changed", { state: "running" }), say(why), result(why)); turnOver = true; push(sys("session_state_changed", { state: "idle" })); };
  const end = (id: string, status: string) => {
    if (!running.delete(id)) return;
    push(sys("task_notification", { task_id: id, status, output_file: "", summary: status }), sys("background_tasks_changed", { tasks: [...running.keys()].map((task_id) => ({ task_id, task_type: "local_bash", description: "d" })) }));
  };
  const send: Send = ({ prompt }) => {
    const it = (prompt as AsyncIterable<{ message: { content: string } }>)[Symbol.asyncIterator]();
    void (async () => {
      await it.next();
      for (;;) {
        const m = await it.next();
        if (m.done) break;
        got.push(m.value.message.content);
        if (turnOver) nextTurn("heard the cell");
      }
      over = true;
      wake();
    })();
    commands.forEach((c, i) => {
      running.set(`b${i}`, c);
      push(bash(`t${i}`, c), sys("task_started", { task_id: `b${i}`, tool_use_id: `t${i}`, description: "d", is_backgrounded: true }));
    });
    push(result("turn 1"));
    turnOver = true;
    push(sys("session_state_changed", { state: "idle" }));
    const stream = (async function* () {
      for (;;) {
        if (queue.length) { yield queue.shift(); continue; }
        if (over && running.size === 0) return;
        await new Promise<void>((r) => { wake = r; });
      }
    })();
    return Object.assign(stream, {
      stopTask: async (id: string) => { stopped.push(running.get(id) ?? id); end(id, "stopped"); },
    }) as never;
  };
  /** The command ends by itself, and the agent hears it. */
  const ends = (i: number) => { end(`b${i}`, "completed"); if (turnOver) nextTurn("heard it ended"); };
  return { send, ends };
}

test("a command still running BACKGROUND_WAIT_MS after the turn ended is stopped, the agent is told in its session, and the call returns after its next turn", async () => {
  const c = clock();
  const got: string[] = [], stopped: string[] = [];
  let beats = 0;
  const s = session(["tail -f build.log", "while true; do sleep 10; done"], got, stopped);
  let done = false;
  const call = runAgent({ ...base, sleep: c.sleep, onWaiting: () => { beats++; } }, s.send).finally(() => { done = true; });
  await c.advance(BACKGROUND_WAIT_MS - WAIT_BEAT_MS);
  assert.deepEqual(stopped, [], "nothing is stopped before BACKGROUND_WAIT_MS");
  assert.equal(done, false, "the call waits on its commands");
  assert.equal(beats, BACKGROUND_WAIT_MS / WAIT_BEAT_MS, "the cell hears the call wait as it starts and every WAIT_BEAT_MS");
  await c.advance(WAIT_BEAT_MS);
  assert.deepEqual(stopped, ["tail -f build.log", "while true; do sleep 10; done"]);
  assert.deepEqual(got, [BACKGROUND_STOPPED(["tail -f build.log", "while true; do sleep 10; done"])]);
  const r = await call;
  assert.equal(r.text, "heard the cell", "the call returns once the agent's next turn has ended");
  assert.equal(r.sessionId, "s1");
});

test("the message names each command the cell stopped, says the cell stopped it, and that the stage goes on", () => {
  const text = BACKGROUND_STOPPED(["tail -f build.log", "npm run build"]);
  assert.ok(text.includes("`tail -f build.log`") && text.includes("`npm run build`"));
  assert.match(text, /The cell stopped/);
  assert.match(text, /stage goes on/);
});

test("a command that ends before BACKGROUND_WAIT_MS isn't stopped, and the call returns after the turn it starts", async () => {
  const c = clock();
  const got: string[] = [], stopped: string[] = [];
  const s = session(["npm run build"], got, stopped);
  const call = runAgent({ ...base, sleep: c.sleep }, s.send);
  await c.advance(BACKGROUND_WAIT_MS - WAIT_BEAT_MS);
  s.ends(0);
  const r = await call;
  await c.advance(BACKGROUND_WAIT_MS);
  assert.deepEqual(stopped, []);
  assert.deepEqual(got, []);
  assert.equal(r.text, "heard it ended");
});

test("a turn that ends with no background command returns at once and waits on no clock", async () => {
  const c = clock();
  let beats = 0;
  const r = await runAgent({ ...base, sleep: c.sleep, onWaiting: () => { beats++; } }, session([], [], []).send);
  assert.equal(r.text, "turn 1");
  assert.equal(beats, 0);
});

test("a call waiting on an open tool call tells the cell every WAIT_BEAT_MS, and a silent call with none open doesn't", async () => {
  const c = clock();
  let beats = 0;
  let release = () => {};
  const send: Send = () => (async function* () {
    yield bash("t1", "npm test");
    await new Promise<void>((r) => { release = r; });
    yield { type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }, ...ids };
    yield say("thinking");
    await new Promise<void>((r) => { release = r; });
    yield result("done");
  })() as never;
  const call = runAgent({ ...base, mode: "judge", sleep: c.sleep, onWaiting: () => { beats++; } }, send);
  await c.advance(5 * WAIT_BEAT_MS);
  assert.equal(beats, 5, "every WAIT_BEAT_MS while the tool call is open");
  release();
  await c.advance(10 * WAIT_BEAT_MS);
  assert.equal(beats, 5, "nothing once the tool has answered and the call is silent");
  release();
  assert.equal((await call).text, "done");
});

/**
 * A first turn that starts `tail -f build.log` in the background and ends, then a session that stays open until `close`,
 * with `stopTask` as given. What the agent hears in its input goes into `heard`.
 */
function stuck(stopTask: (id: string) => Promise<void>, heard: string[]): Send {
  return ({ prompt }) => {
    let end = () => {};
    void (async () => { for await (const m of prompt as AsyncIterable<{ message: { content: string } }>) heard.push(m.message.content); })();
    return Object.assign((async function* () {
      yield bash("t1", "tail -f build.log");
      yield sys("task_started", { task_id: "b1", tool_use_id: "t1", description: "d", is_backgrounded: true });
      yield result("I'll wait for the build.");
      await new Promise<void>((res) => { end = res; });
    })(), { stopTask, close: () => end() }) as never;
  };
}

for (const [how, stopTask] of [
  ["rejects", () => Promise.reject(new Error("stop failed"))],
  ["is answered but no notification comes", () => Promise.resolve()],
  ["never settles", () => new Promise<void>(() => {})],
] as const) {
  test(`a stop that ${how} ends the agent's process, and the call returns naming the command as stopped, with no report after the 30 minutes`, async () => {
    const c = clock();
    const heard: string[] = [];
    let beats = 0;
    let r = null as Awaited<ReturnType<typeof runAgent>> | null;
    void runAgent({ ...base, sleep: c.sleep, onWaiting: () => { beats++; } }, stuck(stopTask, heard)).then((x) => { r = x; });
    await c.advance(BACKGROUND_WAIT_MS);
    const at30 = beats;
    await c.advance(60 * WAIT_BEAT_MS);
    assert.ok(r, "the call returned");
    assert.deepEqual(r!.backgroundStopped, ["tail -f build.log"]);
    assert.equal(beats, at30, "no progress report once the cell has stopped the command");
  });
}
