// #1173: Claude Code starts each Bash command `detached`, outside its own process group, so a CLI the cell had to kill
// leaves it running unless the cell finds it by the mark in its environment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { runAgent } from "./run.ts";
import { tryWaitFor, waitFor } from "../testing/wait.ts";
// Counts a killed process no parent has reaped yet (a zombie) as gone.
import { running } from "../bdd/scenario-processes.ts";

// #1251: a busy machine can be slow to start the stand-in's command, so a test interrupts the cell only once the
// command's pid is written, however long that takes.
async function commandStarted(PID: string): Promise<number> {
  await waitFor("the stand-in started its command and wrote its pid", () => existsSync(PID) && readFileSync(PID, "utf8").trim() !== "");
  return Number(readFileSync(PID, "utf8"));
}

// A process that is exiting loses its environment before its pid goes, so the call can return just before that.
async function commandGone(pid: number): Promise<boolean> {
  const gone = await tryWaitFor(`the command ${pid} is gone`, () => !running(pid));
  if (!gone) try { process.kill(pid, "SIGKILL"); } catch { /* gone after all */ }
  return gone;
}

// A stand-in CLI that starts its background command as Claude Code's Bash tool does, `detached`, and is stuck: it
// answers no stop_task and ignores SIGTERM.
const CLI = `
import { createInterface } from "node:readline"; import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const raw = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const out = (m) => raw({ ...m, uuid: crypto.randomUUID(), session_id: "s1" });
process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);
createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l);
  if (m.type === "control_request" && m.request.subtype !== "stop_task") raw({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
  if (m.type !== "user") return;
  writeFileSync(process.env.PID, String(spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).pid)); // stands in for Claude Code's Bash tool, on Linux only
  out({ type: "system", subtype: "task_started", task_id: "b1", description: "sleep 300" });
  out({ type: "result", subtype: "success", is_error: false, result: "done", modelUsage: {}, permission_denials: [] });
});`;

test("a left command is gone when the call returns, even when its CLI had to be killed (#1173)", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-group-"));
  const cli = join(dir, "cli.mjs"), PID = join(dir, "pid");
  writeFileSync(cli, CLI);
  const interrupt = new AbortController();
  const ran = runAgent({ prompt: "go", model: "claude-opus-5-5", effort: "low", cwd: dir, mode: "cell", signal: new AbortController().signal, interrupt: interrupt.signal, backgroundRun: () => {} },
    ({ prompt, options }) => query({ prompt, options: { ...options, pathToClaudeCodeExecutable: cli, env: { ...process.env, PID } } }), { turnMs: 1000, stopMs: 1000, closeMs: 1000, termMs: 1000 });
  // Aborts when the wait fails too, so the call ends its stand-in and the test file can exit.
  const pid = await commandStarted(PID).finally(() => interrupt.abort());
  const r = await ran;
  assert.ok(await commandGone(pid), `the call returned, naming ${JSON.stringify(r.stoppedTasks)} as stopped, but the command still runs`);
});

// A stand-in CLI whose agent ran `sleep 300 &` in a foreground Bash call, so it has no task for it. Its turn ends on the
// interrupt.
const UNTRACKED_CLI = `
import { createInterface } from "node:readline"; import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const raw = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const out = (m) => raw({ ...m, uuid: crypto.randomUUID(), session_id: "s1" });
const rl = createInterface({ input: process.stdin }); rl.on("close", () => process.exit(0));
rl.on("line", (l) => { const m = JSON.parse(l);
  if (m.type === "user") { const p = spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); p.unref(); writeFileSync(process.env.PID, String(p.pid)); } // stands in for Claude Code's Bash tool, on Linux only
  if (m.type !== "control_request") return;
  raw({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
  if (m.request.subtype === "interrupt") out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["interrupted"], modelUsage: {}, permission_denials: [] });
});`;

test("a command the cell stopped is named, even one the agent sent to the background with & (#1173)", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-group-"));
  const cli = join(dir, "cli.mjs"), PID = join(dir, "pid");
  writeFileSync(cli, UNTRACKED_CLI);
  const interrupt = new AbortController();
  const ran = runAgent({ prompt: "go", model: "claude-opus-5-5", effort: "low", cwd: dir, mode: "cell", signal: new AbortController().signal, interrupt: interrupt.signal, backgroundRun: () => {} },
    ({ prompt, options }) => query({ prompt, options: { ...options, pathToClaudeCodeExecutable: cli, env: { ...process.env, PID } } }), { turnMs: 1000, stopMs: 1000, closeMs: 1000, termMs: 1000 });
  // Aborts when the wait fails too, so the call ends its stand-in and the test file can exit.
  const pid = await commandStarted(PID).finally(() => interrupt.abort());
  const r = await ran;
  assert.ok(await commandGone(pid), "the command still runs");
  assert.deepEqual(r.stoppedTasks, ["sleep 300"]);
});
