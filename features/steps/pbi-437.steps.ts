// Step definitions for features/pbi-437-agent-test-run-ends-stage-goes-on.feature.
//
// The scenarios run PBI 18's engine harness: a real temporary git repo cloned from a bare origin, a recording cell API,
// a scripted agent and a fake repo host. The run is for item 482, whose scenarios were signed off, and starts at the
// stage the When names.
//
// The test runs are stand-ins: a fake `npm` this file puts first on PATH. Each one's plan says how many minutes it runs,
// what it prints, exactly, and how it ends. It writes what it prints to its log too, the file its agent waits on. Time
// passes on a fake clock, a file the stand-in adds its minutes to, which the engine's `now` reads, and which the
// engine's `sleep` adds to. No scenario waits for real minutes.
//
// The stage's agent, on its stage's first brief, starts the test run in the background and then waits on the run's log
// for a line that starts "passing" or "failing", which never comes. It hands the run to the cell by the call's
// `backgroundRun` (src/agent/run.ts's AgentArgs), and the cell runs it through the `shell` this file hands the engine
// (src/cell/engine.ts's `Shell`), which passes the cell's limit on to the stand-in. A stand-in still running at its
// limit is stopped there and exits 1, as a command the cell kills does. A call given no `backgroundRun` starts the run
// itself, as the agent's own shell would, and no limit reaches it.
//
// The agent's wait ends when the cell aborts the call, the stage "going on" at that time on the fake clock. An agent
// still waiting after WAIT_MS of real time is one the cell left waiting: it is taken as having waited out the stage, so
// its stage never went on. "The result the stage goes on with" is the prompt of the stage's next call after the wait.
import { Before, Given, Then } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setUp, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { stoppedFinding } from "../../src/cell/engine.ts";

const long = { timeout: 180_000 };
const T0 = Date.parse("2026-11-21T09:00:00Z");
/** How long in real time the agent waits on the log before it's taken as having waited out its stage. */
const WAIT_MS = 5_000;

export type Stage = "red" | "green";
/** One stand-in run: its minutes, what it prints, exactly, and its exit status when it ends by itself. */
export type Plan = { minutes: number; out: string; exit: number };
export type Entry = { cmd: string; event: "started" | "ended"; at: number; pid: number; minutes?: number; stopped?: boolean; limit?: number | null };

export type Ctx = {
  /**
   * The stage whose agent starts the run, and the run's command, the one its agent waits on. `cmds`, when set, are all
   * the runs the agent starts, in order, as PBI 517's steps set.
   */
  starter: { stage: Stage; cmd: string; cmds?: string[] } | null;
  /**
   * PBI 517: replaces what the agent does once it has its brief, after the wait is recorded, as PBI 517's steps do to
   * end the call on an interrupt. `r` is the harness's own result.
   */
  override?: (a: any, r: any) => Promise<any>;
  plans: Map<string, Plan>;
  timeout: number | null;
  bin: string; planFile: string; logFile: string; clockFile: string; outDir: string;
  ran: Stage | null;
  /** How the agent's wait on the log ended: the cell aborted its call, the line came, or it waited out the stage. */
  /** "none": the agent started no run of its own to wait on, as PBI 509's agent whose call was refused. */
  wait: { how: "waiting" | "aborted" | "line" | "waitedOut" | "none"; endedAt: number | null; callIndex: number } | null;
  /** The message the last "gets the message" step read. */
  message: string | null;
  own: ChildProcess[];
  /**
   * PBI 509: the agent's own Bash call in place of starting `starter.cmd`, made through the cell's hook. It says whether
   * the agent then waits on the run's log.
   */
  call?: (a: any) => Promise<boolean>;
};

export function mine(world: object): Ctx {
  const w = world as { pbi437?: Ctx };
  assert.ok(w.pbi437, "this isn't a PBI 437 scenario");
  return w.pbi437;
}

export function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

/**
 * How the log names a command: npm's arguments lose their quotes on the way in, and a redirect of its output, as in
 * PBI 517's "npm test > test-output.txt", never reaches npm.
 */
export const key = (cmd: string) => cmd.replace(/\s*>.*$/, "").trim().replace(/["']/g, "").replace(/\s+/g, " ");
export const clock = (m: Ctx) => Number(readFileSync(m.clockFile, "utf8"));
const stageOf = (s: string): Stage => (s === "Red" ? "red" : "green");

// ---- the stand-ins ----

// The fake npm, npx and pytest, in CommonJS so node runs them from a directory with no package.json. The paths are
// written in, since a command the cell runs sees only PATH, HOME and CI. PBI437_LIMIT_MS is the limit this file's shell
// passes on. A stand-in is named by its plan's command, the longest that its own command is or starts with, so a plan
// for "npx vitest" is the one `npx vitest run` follows (PBI 509).
const STAND_INS = ["npm", "npx", "pytest"];
function fakeNpm(m: Ctx): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const full = [path.basename(process.argv[1]), ...process.argv.slice(2)].join(" ").replace(/["']/g, "").replace(/\\s+/g, " ").trim();
const plans = JSON.parse(fs.readFileSync(${JSON.stringify(m.planFile)}, "utf8"));
const cmd = Object.keys(plans).filter((k) => full === k || full.startsWith(k + " ")).sort((a, b) => b.length - a.length)[0] || full;
const plan = plans[cmd] || { minutes: 0, out: "", exit: 0 };
const clockFile = ${JSON.stringify(m.clockFile)};
const logFile = ${JSON.stringify(m.logFile)};
const limit = process.env.PBI437_LIMIT_MS === undefined ? null : Number(process.env.PBI437_LIMIT_MS) / 60000;
const stopped = limit !== null && plan.minutes > limit;
const ran = stopped ? limit : plan.minutes;
const at = Number(fs.readFileSync(clockFile, "utf8"));
fs.appendFileSync(logFile, JSON.stringify({ cmd, event: "started", at, pid: process.pid }) + "\\n");
fs.writeFileSync(path.join(${JSON.stringify(m.outDir)}, encodeURIComponent(cmd) + ".log"), plan.out);
fs.writeFileSync(clockFile, String(at + ran * 60000));
process.stdout.write(plan.out, () => {
  fs.appendFileSync(logFile, JSON.stringify({ cmd, event: "ended", at, pid: process.pid, minutes: ran, stopped, limit }) + "\\n");
  process.exit(stopped ? 1 : plan.exit);
});
`;
}

export function entries(m: Ctx): Entry[] {
  return existsSync(m.logFile) ? readFileSync(m.logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry) : [];
}

/** The engine's `shell`: `sh -c` in the checkout, as `sh` runs a command, with the limit passed on to the stand-ins. */
function timedShell(m: Ctx) {
  return (command: string, cwd: string, limitMs: number) => new Promise<{ code: number; out: string; all: string; stopped: boolean }>((resolve) => {
    const before = entries(m).length;
    const env: Record<string, string> = { CI: "true", PATH: process.env.PATH ?? "", PBI437_LIMIT_MS: String(limitMs) };
    if (process.env.HOME) env.HOME = process.env.HOME;
    execFile("sh", ["-c", command], { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e ? (typeof e.code === "number" ? e.code : 1) : 0;
      const all = `${stdout}${stderr}`;
      resolve({ code, out: all.slice(-2000), all, stopped: entries(m).slice(before).some((x) => x.event === "ended" && x.stopped === true) });
    });
  });
}

export function plan(m: Ctx, cmd: string, p: Partial<Plan> & { minutes: number }): void {
  m.plans.set(key(cmd), { out: "", exit: 0, ...p });
}

/** Every line the stand-in printed, its last unterminated one too. */
function printed(m: Ctx, cmd: string): string[] {
  const p = m.plans.get(key(cmd));
  assert.ok(p, `no step set what "${cmd}" prints`);
  return p.out.split("\n").filter((l) => l !== "");
}

/** The agent: the harness's own, and on its stage's first brief, the test run in the background and the wait on its log. */
function agent(m: Ctx, c: CellCtx) {
  return async (a: any, base: (a: any) => Promise<any>) => {
    const r = await base(a);
    const s = m.starter;
    const brief = a.mode !== "judge" && !a.agent && !String(a.prompt).startsWith("# Definition of Done");
    if (!s || m.wait || !brief || c.stage !== s.stage) return r;
    m.wait = { how: "waiting", endedAt: null, callIndex: c.agentCalls.length - 1 };
    if (m.override) return m.override(a, r);
    if (m.call) {
      if (!(await m.call(a))) { m.wait = { ...m.wait, how: "none", endedAt: clock(m) }; return r; }
    } else if (typeof a.backgroundRun === "function") a.backgroundRun(s.cmd);
    else {
      // No hand from the cell: the agent's own shell starts it, and no limit reaches it.
      const env = { ...process.env } as Record<string, string>;
      delete env.PBI437_LIMIT_MS;
      m.own.push(execFile("sh", ["-c", s.cmd], { cwd: a.cwd, env, maxBuffer: 64 * 1024 * 1024 }, () => {}));
    }
    const log = join(m.outDir, `${encodeURIComponent(key(s.cmd))}.log`);
    const until = Date.now() + WAIT_MS;
    for (;;) {
      if (a.signal?.aborted) { m.wait = { ...m.wait, how: "aborted", endedAt: clock(m) }; return { ...r, ok: false, text: "" }; }
      if (existsSync(log) && /^(passing|failing)/m.test(readFileSync(log, "utf8"))) { m.wait = { ...m.wait, how: "line", endedAt: clock(m) }; return r; }
      if (Date.now() > until) { m.wait = { ...m.wait, how: "waitedOut", endedAt: null }; return r; }
      await new Promise((res) => setTimeout(res, 25));
    }
  };
}

Before({ tags: "@pbi-437 or @pbi-517" }, function () {
  setUp437(this);
});

/** A fresh run for item 482: the engine harness with the stand-ins first on PATH, the fake clock and the agent that waits on a log, as PBI 437's and PBI 517's scenarios use. */
export function setUp437(world: object): Ctx {
  const c = setUp(world, "green", true);
  const m: Ctx = {
    starter: null, plans: new Map(), timeout: null,
    bin: join(c.root, "pbi437-bin"), planFile: join(c.root, "pbi437-plan.json"), logFile: join(c.root, "pbi437-runs.jsonl"),
    clockFile: join(c.root, "pbi437-clock"), outDir: join(c.root, "pbi437-out"), ran: null, wait: null, message: null, own: [],
  };
  (world as { pbi437?: Ctx }).pbi437 = m;
  mkdirSync(m.bin);
  mkdirSync(m.outDir);
  for (const prog of STAND_INS) {
    writeFileSync(join(m.bin, prog), fakeNpm(m));
    chmodSync(join(m.bin, prog), 0o755);
  }
  writeFileSync(m.clockFile, "0");
  // PBI 18's After puts PATH back.
  c.secrets = { ...(c.secrets ?? {}), PATH: process.env.PATH };
  process.env.PATH = `${m.bin}${delimiter}${process.env.PATH ?? ""}`;
  c.now = () => new Date(T0 + clock(m));
  c.sleep = async (ms: number) => { writeFileSync(m.clockFile, String(clock(m) + ms)); };
  c.editConfig = (config) => { if (m.timeout !== null) config.commandTimeoutMinutes = m.timeout; };
  c.agent = agent(m, c);
  c.deps = { shell: timedShell(m) };
  return m;
}

async function runStage(world: object, stage: Stage): Promise<void> {
  const m = mine(world);
  const c = cell(world);
  assert.equal(m.ran, null, "the cell already ran in this scenario");
  m.ran = stage;
  c.nextStage = stage;
  const out: Record<string, Plan> = {};
  for (const [k, p] of m.plans) out[k] = p;
  writeFileSync(m.planFile, JSON.stringify(out));
  await runTheCell(world);
  await Promise.all(m.own.map((p) => new Promise((res) => (p.exitCode !== null ? res(null) : p.on("exit", res)))));
}

/** PBI 399's shared steps hand over here. */
export const pbi437 = {
  active: (world: object) => (world as { pbi437?: Ctx }).pbi437 !== undefined,
  timeout(world: object, value: string) {
    mine(world).timeout = Number(value);
  },
  run: (world: object, stage: Stage) => runStage(world, stage),
  // PBI 517's steps build on these.
  ctx: (world: object) => mine(world),
  prepare: (world: object) => setUp437(world),
  plan: (world: object, cmd: string, p: Partial<Plan> & { minutes: number }) => plan(mine(world), cmd, p),
  clock: (world: object) => clock(mine(world)),
  /** The next message the stage's agent gets after its wait: the stage's next call's prompt. */
  result: (world: object, stage: Stage) => result(world, stage),
  saysExited: (text: string, cmd: string, n: number) => saysExited(text, cmd, n),
  WAIT_MS,
};

// ---- Given ----

Given(/^(Green|Red)'s agent starts "([^"]+)" in the background$/, function (stage: string, cmd: string) {
  mine(this).starter = { stage: stageOf(stage), cmd };
});

Given(/^"([^"]+)" runs for (\d+) minutes?, prints "(.*)" as its last line and exits (\d+)$/, function (cmd: string, min: string, line: string, exit: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: `${line}\n`, exit: Number(exit) });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, prints (?:only )?"(.*)" with no line end after it and exits (\d+)$/, function (cmd: string, min: string, text: string, exit: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: text, exit: Number(exit) });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, prints nothing and exits (\d+)$/, function (cmd: string, min: string, exit: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: "", exit: Number(exit) });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, prints these lines last and exits (\d+):$/, function (cmd: string, min: string, exit: string, table: DataTable) {
  const lines = table.hashes().map((r) => r.line!.trim());
  plan(mine(this), cmd, { minutes: Number(min), out: ["Running the suite", ...lines].join("\n") + "\n", exit: Number(exit) });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, prints (\d+) lines ending with "(.*)" and exits (\d+)$/, function (cmd: string, min: string, n: string, last: string, exit: string) {
  const count = Number(n);
  const lines = Array.from({ length: count - 1 }, (_, i) => `line ${i + 1} of ${count}`);
  plan(mine(this), cmd, { minutes: Number(min), out: [...lines, last].join("\n") + "\n", exit: Number(exit) });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, printing "(.*)" and then "(.*)" with no line end after it$/, function (cmd: string, min: string, line: string, dots: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: `${line}\n${dots}` });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, printing only "(.*)" with no line end after it$/, function (cmd: string, min: string, dots: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: dots });
});

Given(/^"([^"]+)" runs for (\d+) minutes?$/, function (cmd: string, min: string) {
  plan(mine(this), cmd, { minutes: Number(min) });
});

// "When the cell runs Green/Red" and the config's `command_timeout_minutes` are PBI 399's steps, which hand over here.

// ---- what reads the run ----

export function settled(c: CellCtx): void {
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
}

/** When the stage started, by the run's clock. */
export function startedAt(world: object, stage: Stage): number {
  const c = cell(world);
  settled(c);
  const s = c.calls.find((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status === "started");
  assert.ok(s?.at !== undefined, `${stage} never started`);
  return s.at;
}

/** When the stage went on from its agent's wait, by the run's clock. */
function wentOnAt(world: object, stage: Stage): number | null {
  const m = mine(world);
  assert.equal(m.starter?.stage, stage, `${stage}'s agent started no test run`);
  assert.ok(m.wait, `${stage}'s agent never started its test run`);
  return m.wait.how === "waiting" || m.wait.how === "waitedOut" ? null : T0 + (m.wait.endedAt ?? 0);
}

/** The stage's own calls after its agent's wait, oldest first. */
export function callsAfterWait(world: object, stage: Stage): string[] {
  const m = mine(world);
  const c = cell(world);
  settled(c);
  assert.ok(m.wait, `${stage}'s agent never started its test run`);
  return c.agentCalls.slice(m.wait.callIndex + 1)
    .filter((a) => a.stage === stage && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done"))
    .map((a) => a.prompt);
}

/** The result the stage goes on with: its next call's prompt after its agent's wait. */
export function result(world: object, stage: Stage): string {
  const next = callsAfterWait(world, stage)[0];
  assert.ok(next !== undefined, `${stage} went on with no result: no call of ${stage} came after its agent's wait on the run's log`);
  return next;
}

export const exitedRe = (n: number) => new RegExp(`\\bexit(?:ed| status| code)(?: with)?:? ${n}\\b`, "i");
export const saysExited = (text: string, cmd: string, n: number) => text.includes(cmd) && exitedRe(n).test(text);
const stopLimitRe = /\bstop(ped|s)?\b[\s\S]*\btime limit\b/i;
export const saysStopped = (text: string, cmd: string, n?: number) =>
  text.includes(cmd) && stopLimitRe.test(text) && (n === undefined || new RegExp(`\\b${n} minutes?\\b`).test(text));

/** `text` holds `tail`, and no other line the run printed comes after its last showing. */
function endsWith(m: Ctx, text: string, cmd: string, tail: string): void {
  const at = text.lastIndexOf(tail);
  assert.ok(at >= 0, `the result doesn't hold "${tail}":\n${text}`);
  const after = text.slice(at + tail.length);
  const later = printed(m, cmd).filter((l) => l !== tail && !tail.includes(l)).find((l) => after.split("\n").some((x) => x.trim() === l.trim()));
  assert.equal(later, undefined, `the result has "${later}" after "${tail}":\n${text}`);
}

export function runEntry(m: Ctx, cmd: string): { started: Entry; ended: Entry | null } {
  const all = entries(m).filter((e) => e.cmd === key(cmd));
  const started = all.find((e) => e.event === "started");
  assert.ok(started, `"${cmd}" never started`);
  return { started, ended: all.find((e) => e.event === "ended" && e.pid === started.pid) ?? null };
}

// ---- Then ----

Then(/^(Green|Red) has gone on by (\d+) minutes after it started$/, function (stage: string, n: string) {
  const s = stageOf(stage);
  const start = startedAt(this, s);
  const at = wentOnAt(this, s);
  assert.notEqual(at, null, `${stage} never went on: its agent was still waiting on the log of "${mine(this).starter!.cmd}" when the stage ran out`);
  const minutes = (at! - start) / 60_000;
  assert.ok(minutes <= Number(n), `${stage} went on ${minutes} minutes after it started, not by ${n}`);
});

Then(/^(Green|Red) has not gone on at (\d+) minutes after it started$/, function (stage: string, n: string) {
  const s = stageOf(stage);
  const start = startedAt(this, s);
  const at = wentOnAt(this, s);
  if (at !== null) assert.ok((at - start) / 60_000 > Number(n), `${stage} went on ${(at - start) / 60_000} minutes after it started`);
});

Then(/^(Green|Red) is no longer waiting on the log of "([^"]+)"$/, function (stage: string, cmd: string) {
  const m = mine(this);
  assert.equal(m.starter?.cmd, cmd, `${stage}'s agent didn't start "${cmd}"`);
  assert.ok(m.wait && m.wait.how !== "waiting" && m.wait.how !== "waitedOut", `${stage}'s agent is still waiting on the log of "${cmd}"`);
});

Then(/^the result (Green|Red) goes on with says "([^"]+)" exited (\d+)$/, function (stage: string, cmd: string, n: string) {
  const text = result(this, stageOf(stage));
  assert.ok(saysExited(text, cmd, Number(n)), `the result ${stage} goes on with doesn't say "${cmd}" exited ${n}:\n${text}`);
});

Then(/^the result (Green|Red) goes on with does not say "([^"]+)" exited 0 or exited 1$/, function (stage: string, cmd: string) {
  const text = result(this, stageOf(stage));
  for (const n of [0, 1]) assert.ok(!exitedRe(n).test(text), `the result ${stage} goes on with says "${cmd}" exited ${n}:\n${text}`);
});

Then(/^the result (Green|Red) goes on with ends with the line "(.*)"$/, function (stage: string, line: string) {
  const m = mine(this);
  const text = result(this, stageOf(stage));
  assert.ok(text.split("\n").some((l) => l.trim() === line), `the result ${stage} goes on with has no line "${line}":\n${text}`);
  endsWith(m, text, m.starter!.cmd, line);
});

Then(/^the result (Green|Red) goes on with ends with "(.*)"$/, function (stage: string, tail: string) {
  const m = mine(this);
  endsWith(m, result(this, stageOf(stage)), m.starter!.cmd, tail);
});

Then(/^the result (Green|Red) goes on with includes the line "(.*)"$/, function (stage: string, line: string) {
  const text = result(this, stageOf(stage));
  assert.ok(text.split("\n").some((l) => l.trim() === line), `the result ${stage} goes on with has no line "${line}":\n${text}`);
});

Then(/^the result (Green|Red) goes on with does not include the first line "([^"]+)" printed$/, function (stage: string, cmd: string) {
  const first = printed(mine(this), cmd)[0]!;
  const text = result(this, stageOf(stage));
  assert.ok(!text.split("\n").some((l) => l.trim() === first), `the result ${stage} goes on with holds "${cmd}"'s first line, "${first}"`);
});

Then(/^"([^"]+)" is stopped at (\d+) minutes after it started$/, function (cmd: string, n: string) {
  const { ended } = runEntry(mine(this), cmd);
  assert.ok(ended, `"${cmd}" never ended`);
  assert.ok(ended.stopped, `the cell didn't stop "${cmd}": it ran ${ended.minutes} minutes and ended by itself`);
  assert.equal(ended.minutes, Number(n), `the cell stopped "${cmd}" at ${ended.minutes} minutes`);
});

Then(/^"([^"]+)" is still running at (\d+) minutes after it started$/, function (cmd: string, n: string) {
  const { ended } = runEntry(mine(this), cmd);
  assert.ok(ended, `"${cmd}" never ended`);
  assert.ok(ended.minutes! > Number(n), `"${cmd}" ended at ${ended.minutes} minutes`);
});

Then(/^"([^"]+)" is no longer running$/, function (cmd: string) {
  const { started, ended } = runEntry(mine(this), cmd);
  assert.ok(ended, `"${cmd}" is still running`);
  let alive = true;
  try { process.kill(started.pid, 0); } catch { alive = false; }
  assert.ok(!alive, `"${cmd}" is still running, as process ${started.pid}`);
});

Then(/^"([^"]+)" is not stopped by the cell$/, function (cmd: string) {
  const { ended } = runEntry(mine(this), cmd);
  assert.ok(ended, `"${cmd}" never ended`);
  assert.ok(!ended.stopped, `the cell stopped "${cmd}" at ${ended.minutes} minutes`);
});

Then(/^(Green|Red) gets the message a gate command gets when the cell stops it at its time limit of (\d+) minutes, for "([^"]+)"$/, function (stage: string, n: string, cmd: string) {
  const m = mine(this);
  const text = result(this, stageOf(stage));
  // The gate's message, stoppedFinding's, with whatever it names the command's setting, up to the last of its output.
  const marker = "\u0000what\u0000";
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const gate = escape(stoppedFinding(marker, cmd, Number(n))).replace(escape(marker), ".*?");
  assert.match(text, new RegExp(gate, "s"), `${stage} didn't get the gate's message for "${cmd}" stopped at ${n} minutes:\n${text}`);
  m.message = text;
});

Then(/^that message says the cell stopped "([^"]+)" at its time limit of (\d+) minutes$/, function (cmd: string, n: string) {
  const text = mine(this).message;
  assert.ok(text !== null, "no step read the message");
  assert.ok(saysStopped(text, cmd, Number(n)), `the message doesn't say the cell stopped "${cmd}" at its time limit of ${n} minutes:\n${text}`);
});

Then(/^that message carries the last of "([^"]+)"'s output, "(.*)"$/, function (_cmd: string, tail: string) {
  const text = mine(this).message;
  assert.ok(text !== null, "no step read the message");
  const at = text.indexOf("The last of its output:");
  assert.ok(at >= 0, `the message carries none of the run's output:\n${text}`);
  assert.ok(text.slice(at).includes(tail), `the message's output doesn't hold "${tail}":\n${text}`);
});

Then(/^(Green|Red) gets the message that says the cell stopped "([^"]+)" at its time limit of (\d+) minutes$/, function (stage: string, cmd: string, n: string) {
  const text = result(this, stageOf(stage));
  assert.ok(saysStopped(text, cmd, Number(n)), `${stage} got no message that says the cell stopped "${cmd}" at its time limit of ${n} minutes:\n${text}`);
});

Then(/^(Green|Red) gets no message that says the cell stopped "([^"]+)" at its time limit$/, function (stage: string, cmd: string) {
  const said = callsAfterWait(this, stageOf(stage)).find((p) => saysStopped(p, cmd));
  assert.equal(said, undefined, `${stage} got a message that says the cell stopped "${cmd}" at its time limit:\n${said}`);
});
