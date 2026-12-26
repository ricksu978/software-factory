// Step definitions for features/pbi-827-agent-test-run-reports-suite-status-with-working-postgres.feature.
//
// The scenarios run PBI 437's harness: PBI 18's engine in a real temporary git repo cloned from a bare origin, against
// a recording cell API, a scripted agent and a fake repo host, with PBI 437's stand-in `npm` first on PATH and its fake
// clock. Two things differ from PBI 437's scenarios:
//
// - The cell runs each command, a background test run too, through the engine's own `sh` (src/cell/engine.ts), not a
//   shell of this file's, so a run the cell starts sees what the engine gives it.
// - Ahead of PBI 437's stand-in on PATH is this file's `npm`, which logs each test run: its command, whether the agent's
//   own shell or the cell ran it, FACTORY_PG_BIN and BDD_WORKERS as the run sees them, its output and its exit status.
//   It then runs PBI 437's stand-in, which prints and exits as the scenario says. In a Postgres scenario it runs a test
//   instead that starts its own Postgres with src/store/test-db.ts's startTestDb, as a test in this repo does, queries
//   it, and records whether it connected.
//
// "The cell image sets" FACTORY_PG_BIN and BDD_WORKERS in the environment the cell runs in, as cell/Dockerfile's ENV
// does: FACTORY_PG_BIN to the Postgres binaries installed here, BDD_WORKERS to "2" unless a step says otherwise. PBI
// 18's After puts both back. The Postgres scenarios need those binaries, so they are skipped where there are none.
//
// The stage's agent, on its first call in the stage, makes the scenario's Bash calls, in order, through the cell's own
// PreToolUse hook on Bash, which src/agent/run.ts's agentOptions gives the call. A call the hook denies doesn't run in
// the agent's shell: the cell took it, or refused it. A call the hook lets through runs in the agent's own shell, as
// Claude Code's Bash tool runs it: `bash -c` with the command, as the hook's `updatedInput` leaves it, in the call's
// working directory, with the environment agentOptions gives the agent's process, or the cell's own when it gives
// none. The exit status that shell ends with is the one the agent sees. "Starts ... in the background" is a call with
// `run_in_background: true`; "runs ... in its own shell, in the foreground" is one without. The call then ends.
//
// "What the agent is told" of a test run the cell ran is the prompt of the stage agent's next call after the call that
// started it, as the cell goes on with the run's result (PBI 437). The stage's agent is Red's or Green's own agent, the
// self-reviewer at self-review, and the PR reviewer at the PR review, which runs after open-pr with PBI 128's fake repo
// host and scripted PR reviewer.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { agentOptions } from "../../src/agent/run.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { planScriptedRun } from "./pbi-636.steps.ts";
import { exitedRe, pbi437, plan, setUp437, type Ctx as RunCtx, type Stage as RunStage } from "./pbi-437.steps.ts";

const LONG = { timeout: 300_000 };
const FEATURE = "pbi-827-agent-test-run-reports-suite-status-with-working-postgres.feature";
const REPO = process.cwd();

type Stage = "red" | "green" | "self-review" | "pr-review";
type Action = { command: string; background: boolean };
type Logged = { cmd: string; via: "cell" | "own"; FACTORY_PG_BIN: string | null; BDD_WORKERS: string | null; out: string; code: number };
type OwnRun = { command: string; ran: string; background: boolean; code: number | null; out: string };

type Ctx = {
  /** The stage whose agent makes the calls, once a step names it. */
  stage: Stage | null;
  /** The agent's Bash calls besides the background run PBI 437's step names, in order. */
  actions: Action[];
  /** What the cell image sets. */
  image: { FACTORY_PG_BIN: string; BDD_WORKERS: string };
  /** Each agent call, and whether it is the stage's agent's. */
  calls: { prompt: string; stages: boolean }[];
  /** The index in `calls` of the call that made the Bash calls. */
  actedAt: number | null;
  /** What the hook answered each call it denied. */
  denied: { command: string; reason: string }[];
  /** The calls the agent's own shell ran. */
  own: OwnRun[];
  logFile: string; pgFlag: string; pgResult: string;
};

function mine(world: object): Ctx {
  const w = world as { pbi827runs?: Ctx };
  assert.ok(w.pbi827runs, "this isn't a PBI 827 test-run scenario");
  return w.pbi827runs;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const run437 = (world: object): RunCtx => pbi437.ctx(world);
const STAGES: Record<string, Stage> = { Red: "red", Green: "green", "self-review": "self-review", "PR review": "pr-review" };

/** The Postgres binaries installed here, as a cell's image names them, or null where there are none. */
function pgBin(): string | null {
  const own = process.env.FACTORY_PG_BIN;
  if (own && existsSync(join(own, "initdb"))) return own;
  const root = "/usr/lib/postgresql";
  if (!existsSync(root)) return null;
  const versions = readdirSync(root).filter((v) => existsSync(join(root, v, "bin", "initdb"))).sort((a, b) => Number(b) - Number(a));
  return versions.length ? join(root, versions[0]!, "bin") : null;
}

// This file's `npm`, in CommonJS so node runs it from a directory with no package.json. The paths are written in, since a
// command the cell runs sees only the environment the engine gives it.
function loggingNpm(x: Ctx, standIn: string, pgTest: string): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const cmd = ["npm", ...args].join(" ").replace(/["']/g, "").replace(/\\s+/g, " ").trim();
const pg = fs.existsSync(${JSON.stringify(x.pgFlag)});
const r = pg
  ? spawnSync(process.execPath, [${JSON.stringify(pgTest)}], { encoding: "utf8", env: process.env, maxBuffer: 64 * 1024 * 1024 })
  : spawnSync(${JSON.stringify(standIn)}, args, { encoding: "utf8", env: process.env, maxBuffer: 64 * 1024 * 1024 });
const out = (r.stdout || "") + (r.stderr || "") + (r.error ? String(r.error) : "");
const code = typeof r.status === "number" ? r.status : 1;
fs.appendFileSync(${JSON.stringify(x.logFile)}, JSON.stringify({
  cmd, via: process.env.PBI827_VIA === "own" ? "own" : "cell",
  FACTORY_PG_BIN: process.env.FACTORY_PG_BIN === undefined ? null : process.env.FACTORY_PG_BIN,
  BDD_WORKERS: process.env.BDD_WORKERS === undefined ? null : process.env.BDD_WORKERS,
  out, code,
}) + "\\n");
process.stdout.write(r.stdout || "");
process.stderr.write(r.stderr || "");
process.exit(code);
`;
}

// A test that starts its own Postgres, as this repo's tests do, and queries it. It records whether it connected.
function pgTest(x: Ctx): string {
  return `import { writeFileSync } from "node:fs";
import { startTestDb } from ${JSON.stringify(join(REPO, "src/store/test-db.ts"))};
try {
  const db = await startTestDb();
  try {
    const r = await db.pool.query("select 41 + 1 as answer");
    writeFileSync(${JSON.stringify(x.pgResult)}, JSON.stringify({ connected: r.rows[0].answer === 42 }));
    console.log("1 passing");
  } finally {
    await db.stop();
  }
  process.exit(0);
} catch (e) {
  writeFileSync(${JSON.stringify(x.pgResult)}, JSON.stringify({ connected: false, error: String(e && e.stack || e) }));
  console.error(e);
  console.log("1 failing");
  process.exit(1);
}
`;
}

Before({ tags: "@pbi-827" }, function ({ pickle }) {
  if (!pickle.uri.endsWith(FEATURE)) return;
  const bin = pgBin();
  if (!bin && pickle.steps.some((s) => /starts its own Postgres/.test(s.text))) return "skipped";
  const m = setUp437(this);
  const c = cell(this);
  // The engine's own `sh` runs every command, a background test run too.
  c.deps = {};
  c.secrets = { FACTORY_PG_BIN: process.env.FACTORY_PG_BIN, BDD_WORKERS: process.env.BDD_WORKERS, ...(c.secrets ?? {}) };
  const x: Ctx = {
    stage: null, actions: [], image: { FACTORY_PG_BIN: bin ?? "/usr/lib/postgresql/17/bin", BDD_WORKERS: "2" },
    calls: [], actedAt: null, denied: [], own: [],
    logFile: join(c.root, "pbi827-runs.jsonl"), pgFlag: join(c.root, "pbi827-pg"), pgResult: join(c.root, "pbi827-pg.json"),
  };
  (this as { pbi827runs?: Ctx }).pbi827runs = x;
  process.env.FACTORY_PG_BIN = x.image.FACTORY_PG_BIN;
  process.env.BDD_WORKERS = x.image.BDD_WORKERS;
  const own = join(c.root, "pbi827-bin");
  mkdirSync(own);
  const test = join(c.root, "pbi827-pg-test.ts");
  writeFileSync(test, pgTest(x));
  writeFileSync(join(own, "npm"), loggingNpm(x, join(m.bin, "npm"), test));
  chmodSync(join(own, "npm"), 0o755);
  process.env.PATH = `${own}${delimiter}${process.env.PATH ?? ""}`;
  c.agent = agent(this, x, c);
  return undefined;
});

/** The cell's PreToolUse hook on Bash for an agent call, or null when the call has none. */
function hookOf(a: any): ((input: unknown, cwd: string) => Promise<any>) | null {
  const h = agentOptions(a).hooks?.PreToolUse?.find((x) => x.matcher === "Bash");
  if (!h) return null;
  return (tool_input, cwd) => h.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input, tool_use_id: "t827", session_id: "s827", transcript_path: "", cwd } as never,
    "t827", { signal: new AbortController().signal }) as Promise<any>;
}

/** Runs `command` as the agent's own shell does, and records how it ended. A background one is awaited before the scenario reads it. */
function ownShell(world: object, x: Ctx, a: any, command: string, ran: string, background: boolean): Promise<void> {
  const env = { ...(agentOptions(a).env ?? process.env), PBI827_VIA: "own" } as Record<string, string>;
  const rec: OwnRun = { command, ran, background, code: null, out: "" };
  x.own.push(rec);
  const child = spawn("bash", ["-c", ran], { cwd: a.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (b: Buffer) => { rec.out += b.toString(); });
  child.stderr.on("data", (b: Buffer) => { rec.out += b.toString(); });
  const ended = new Promise<void>((resolve) => child.on("close", (code) => { rec.code = code ?? 1; resolve(); }));
  if (background) {
    run437(world).own.push(child);
    return Promise.resolve();
  }
  return ended;
}

/** The scenario's Bash calls, in order, through the cell's hook. */
async function act(world: object, x: Ctx, a: any): Promise<void> {
  const m = run437(world);
  const calls: Action[] = [...(m.starter ? [{ command: m.starter.cmd, background: true }] : []), ...x.actions];
  const hook = hookOf(a);
  for (const call of calls) {
    const input = call.background ? { command: call.command, run_in_background: true } : { command: call.command };
    const out = hook ? await hook(input, a.cwd) : {};
    const spec = out?.hookSpecificOutput;
    if (spec?.permissionDecision === "deny") {
      x.denied.push({ command: call.command, reason: String(spec.permissionDecisionReason ?? "") });
      continue;
    }
    const updated = spec?.updatedInput as { command?: unknown } | undefined;
    const ran = typeof updated?.command === "string" ? updated.command : call.command;
    await ownShell(world, x, a, call.command, ran, call.background);
  }
}

function stageOfCall(c: CellCtx, a: any): Stage | null {
  if (a.agent === "factory-self-reviewer") return "self-review";
  if (a.agent === "factory-pr-reviewer") return "pr-review";
  if (a.agent || a.mode === "judge" || String(a.prompt).startsWith("# Definition of Done")) return null;
  return c.stage === "red" || c.stage === "green" ? c.stage : null;
}

/** The agent: on the stage's agent's first call, the scenario's Bash calls, then the harness's own answer. */
function agent(world: object, x: Ctx, c: CellCtx) {
  return async (a: any, base: (a: any) => Promise<any>) => {
    const stage = x.stage ?? run437(world).starter?.stage ?? null;
    const stages = stage !== null && stageOfCall(c, a) === stage;
    x.calls.push({ prompt: String(a.prompt), stages });
    if (stages && x.actedAt === null && !a.resume) {
      x.actedAt = x.calls.length - 1;
      await act(world, x, a);
    }
    return base(a);
  };
}

async function runStage(world: object, stage: Stage): Promise<void> {
  const x = mine(world);
  if (x.stage === null) x.stage = stage;
  assert.equal(x.stage, stage, `the scenario's calls are ${x.stage}'s agent's, not ${stage}'s`);
  if (stage === "pr-review") {
    // The PR review runs after open-pr, with PBI 128's fake repo host and scripted PR reviewer.
    pr128(world);
    await pbi437.run(world, "open-pr" as RunStage);
    return;
  }
  await pbi437.run(world, stage as RunStage);
}

/** PBI 741's "the cell runs self-review" hands over here. */
export const pbi827TestRuns = {
  active: (world: object) => (world as { pbi827runs?: Ctx }).pbi827runs !== undefined,
  run: (world: object, stage: Stage) => runStage(world, stage),
};

// ---- Given ----

/** Whether the scenario's test run is the test that starts its own Postgres. */
function postgres(x: Ctx): void {
  writeFileSync(x.pgFlag, "on");
}

Given(/^(Green|Red)'s agent starts "(.*\\".*)" in the background$/, function (stage: string, quoted: string) {
  // PBI 437's step takes a command with no quote in it. This one has the feature's escaped quotes.
  const x = mine(this);
  x.stage = STAGES[stage]!;
  x.actions.push({ command: quoted.replace(/\\"/g, '"'), background: true });
});

Given(/^(self-review|PR review)'s agent starts "([^"]+)" in the background$/, function (stage: string, command: string) {
  const x = mine(this);
  x.stage = STAGES[stage]!;
  x.actions.push({ command, background: true });
});

Given(/^(Green|Red|self-review|PR review)'s agent runs "(.+)" in its own shell, in the foreground$/, function (stage: string, command: string) {
  const x = mine(this);
  x.stage = STAGES[stage]!;
  x.actions.push({ command, background: false });
});

Given("Green's agent starts a test run in the background whose test starts its own Postgres and queries it", function () {
  const x = mine(this);
  x.stage = "green";
  x.actions.push({ command: "npm test", background: true });
  postgres(x);
});

Given("Green's agent runs a test run in its own shell, in the foreground, whose test starts its own Postgres and queries it", function () {
  const x = mine(this);
  x.stage = "green";
  x.actions.push({ command: "npm test", background: false });
  postgres(x);
});

Given(/^"([^"]+)" prints "([^"]*)" and "([^"]*)" and exits (\d+)$/, function (cmd: string, a: string, b: string, exit: string) {
  plan(run437(this), cmd, { minutes: 1, out: `${a}\n${b}\n`, exit: Number(exit) });
});

// PBI 636's rule 6 has the same step, so this one definition serves both: a PBI 636 scenario's world takes it there.
Given(/^"([^"]+)" prints "([^"]*)" and exits (\d+)$/, function (cmd: string, line: string, exit: string) {
  if (planScriptedRun(this, cmd, line, Number(exit))) return;
  plan(run437(this), cmd, { minutes: 1, out: `${line}\n`, exit: Number(exit) });
});

// The filters are the real grep and tail. These steps check the scenario's claim about them: the scenario's command,
// with its suite swapped for one that prints the planned output and exits 0, ends 0 under pipefail, so every filter in
// the pipe exits 0, and what comes out is lines the suite printed. Without that, a filter that matched nothing would end
// the pipe non-zero by itself, and a Then on the exit status would pass whether or not the cell reports the suite's own.
function filtersExit0(world: object, filters: string[]): void {
  const x = mine(world);
  const m = run437(world);
  const all = [...(m.starter ? [m.starter.cmd] : []), ...x.actions.map((a) => a.command)];
  const action = all.length ? { command: all[all.length - 1]! } : undefined;
  assert.ok(action, "no step named the agent's command");
  for (const f of filters) assert.match(action.command, new RegExp(`\\|\\s*${f}\\b`), `"${action.command}" pipes nothing through ${f}`);
  const flat = action.command.replace(/["']/g, "").replace(/\s+/g, " ");
  const suite = [...m.plans.keys()].filter((k) => flat.includes(k)).sort((a, b) => b.length - a.length)[0];
  assert.ok(suite, `no step set what the suite in "${action.command}" prints`);
  const planned = m.plans.get(suite)!.out;
  const dir = mkdtempSync(join(tmpdir(), "pbi827-filter-"));
  try {
    const bin = join(dir, suite.split(" ")[0]!);
    writeFileSync(join(dir, "out"), planned);
    writeFileSync(bin, `#!/bin/sh\ncat ${JSON.stringify(join(dir, "out"))}\nexit 0\n`);
    chmodSync(bin, 0o755);
    const r = spawnSync("bash", ["-o", "pipefail", "-c", action.command], {
      encoding: "utf8", env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
    });
    assert.equal(r.status, 0, `with the suite exiting 0, "${action.command}" ended ${r.status}, so a filter in it doesn't exit 0:\n${r.stdout}${r.stderr}`);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    assert.ok(lines.length > 0, `the filters in "${action.command}" printed nothing of the suite's output`);
    const printed = planned.split("\n");
    for (const l of lines) assert.ok(printed.includes(l), `"${action.command}" printed "${l}", which the suite didn't`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

Given(/^"grep" (?:finds those lines|finds that line|finds lines to print) and exits 0$/, function () {
  filtersExit0(this, ["grep"]);
});

Given("\"grep\" and \"tail\" both exit 0", function () {
  filtersExit0(this, ["grep", "tail"]);
});

Given("the cell image sets BDD_WORKERS to {string}", function (n: string) {
  const x = mine(this);
  x.image.BDD_WORKERS = n;
  process.env.BDD_WORKERS = n;
});

// ---- When ----

When("the cell runs PR review", LONG, async function () {
  await runStage(this, "pr-review");
});

// "The cell runs Green" and "the cell runs Red" are PBI 399's steps, which hand over to PBI 437's run, and "the cell runs
// self-review" is PBI 741's, which hands over here.

// ---- what reads the run ----

function logged(x: Ctx): Logged[] {
  return existsSync(x.logFile) ? readFileSync(x.logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Logged) : [];
}

/** Why the cell failed, if it did, for a Then's message. */
function failure(world: object): string {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  return c?.error ? `; the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}` : "";
}

function acted(world: object): number {
  const x = mine(world);
  assert.ok(x.actedAt !== null, `${x.stage}'s agent was never called, so it started no test run${failure(world)}`);
  return x.actedAt;
}

/** What the stage's agent is told next, after the call that started its test run. */
function told(world: object): string {
  const x = mine(world);
  const at = acted(world);
  const next = x.calls.slice(at + 1).find((k) => k.stages);
  assert.ok(next, `${x.stage}'s agent was told nothing after the call that started its test run${failure(world)}`);
  return next.prompt;
}

/** The one call of the agent's own shell, in the foreground. */
function foreground(world: object): OwnRun {
  const x = mine(world);
  acted(world);
  const fg = x.own.filter((o) => !o.background);
  const asked = x.actions.filter((a) => !a.background).map((a) => a.command);
  const denied = x.denied.filter((d) => asked.includes(d.command));
  assert.equal(fg.length, 1, `the agent's own shell ran ${fg.length} calls in the foreground${denied.length ? `; the cell's hook denied ${JSON.stringify(denied)}` : ""}`);
  return fg[0]!;
}

/** The test runs the scenario's calls started, by the log. */
function runs(world: object, atLeast: number): Logged[] {
  const x = mine(world);
  acted(world);
  const all = logged(x);
  assert.ok(all.length >= atLeast, `${all.length} test runs started, not ${atLeast}${failure(world)}`);
  return all;
}

// ---- Then ----

Then(/^(Green|Red)'s agent is told the test run exited (\d+)$/, function (_stage: string, n: string) {
  const text = told(this);
  assert.match(text, exitedRe(Number(n)), `the agent isn't told the test run exited ${n}:\n${text}`);
});

Then(/^(Green|Red)'s agent isn't told the test run exited (\d+)$/, function (_stage: string, n: string) {
  const text = told(this);
  assert.doesNotMatch(text, exitedRe(Number(n)), `the agent is told the test run exited ${n}:\n${text}`);
});

Then(/^the exit status Green's agent sees for that (?:command|test run) is (\d+)$/, function (n: string) {
  const r = foreground(this);
  assert.equal(r.code, Number(n), `the agent's own shell ended \`${r.ran}\` with ${r.code}:\n${r.out}`);
});

Then(/^the environment of (?:that test run|each of those test runs) holds FACTORY_PG_BIN as the cell image sets it$/, function () {
  const x = mine(this);
  for (const r of runs(this, x.actions.length + (run437(this).starter ? 1 : 0))) {
    assert.equal(r.FACTORY_PG_BIN, x.image.FACTORY_PG_BIN, `\`${r.cmd}\`, which ${r.via === "own" ? "the agent's own shell" : "the cell"} ran, has FACTORY_PG_BIN ${JSON.stringify(r.FACTORY_PG_BIN)}`);
  }
});

Then(/^the environment of (?:that test run|each of those test runs) holds BDD_WORKERS "([^"]+)"$/, function (n: string) {
  const x = mine(this);
  for (const r of runs(this, x.actions.length + (run437(this).starter ? 1 : 0))) {
    assert.equal(r.BDD_WORKERS, n, `\`${r.cmd}\`, which ${r.via === "own" ? "the agent's own shell" : "the cell"} ran, has BDD_WORKERS ${JSON.stringify(r.BDD_WORKERS)}`);
  }
});

Then("that test connected to its Postgres", function () {
  const x = mine(this);
  runs(this, 1);
  assert.ok(existsSync(x.pgResult), "the test that starts its own Postgres never ran");
  const r = JSON.parse(readFileSync(x.pgResult, "utf8")) as { connected: boolean; error?: string };
  assert.ok(r.connected, `the test didn't connect to its Postgres: ${r.error ?? "its query gave the wrong answer"}`);
});

Then("that test run's output holds no ENOENT socket error", function () {
  for (const r of runs(this, 1)) {
    assert.doesNotMatch(r.out, /ENOENT/, `\`${r.cmd}\`'s output holds an ENOENT error:\n${r.out}`);
  }
});
