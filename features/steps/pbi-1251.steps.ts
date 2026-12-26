// Step definitions for features/pbi-1251-own-group-tests-count-killed-command-as-gone.feature.
//
// Each scenario runs the unit tests in `src/agent/own-group.test.ts` in a scratch copy of the repo (src/, package.json
// and tsconfig.json, with the repo's node_modules linked), with the TAP reporter, and reads the run's outcome and
// messages. The copy is removed after the scenario.
//
// The stand-in CLI a scenario describes is the test's own stand-in, changed by features/fixtures/pbi-1251/stand-in.mjs,
// which the run loads through NODE_OPTIONS into the test process, and that process into each stand-in. PBI1251_MODE picks
// what it changes, and each stand-in logs to PBI1251_LOG when it starts its command and when the cell first acts to
// stop it (an interrupt or stop_task request, or its stdin closing, which is how "the cell was interrupted" reads):
//   - "unreaped": the command is started by a holder that never reaps it, so once killed it stays a zombie until the
//     scenario ends the holder, after the test run. Just before that, the steps read each command's state in /proc.
//   - "slow": the stand-in starts its command 5 seconds after the SDK sends it the prompt.
//   - "today": the stand-in as the test has it.
//
// "A cell that leaves the agent's command running" is the copy's `src/agent/run.ts` with `signalMarked` sending no
// signal, so the cell never stops a command the agent started in a group of its own. "Each test's wait for the command
// to be gone runs out" makes the copy's shared wait helper, `src/testing/wait.ts`, give up at once, after one check, on
// a wait whose `what` says the command is gone, stopped, exited or ended; a test's other waits, such as its wait for the
// command to start, wait as before. A test that keeps a wait of its own under 60 seconds runs that out by itself.
//
// After each scenario, every holder and every command the stand-ins logged gets SIGKILL.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = join(import.meta.dirname, "..", "..");
const UNIT_TEST = "src/agent/own-group.test.ts";
const STAND_IN = pathToFileURL(join(REPO, "features", "fixtures", "pbi-1251", "stand-in.mjs")).href;
const KILLED_TEST = "a left command is gone when the call returns, even when its CLI had to be killed (#1173)";
const BACKGROUND_TEST = "a command the cell stopped is named, even one the agent sent to the background with & (#1173)";
const long = { timeout: 600_000 };

type Mode = "today" | "unreaped" | "slow";
type Run = { code: number; stdout: string; stderr: string };
type Entry = { event: "spawn" | "interrupt"; test: string; at: number; pid?: number; holder?: number; how?: string };
type TestResult = { name: string; ok: boolean; skipped: boolean; body: string };
type Ctx = {
  scratch?: string;
  mode?: Mode;
  leavesRunning?: boolean;
  waitRunsOut?: boolean;
  run?: Run;
  log?: Entry[];
  /** Each logged command's state letter in /proc/<pid>/stat at the end of the test run, or "gone". */
  states?: Map<number, string>;
};

const ctxs = new WeakMap<object, Ctx>();
function ctx(world: object): Ctx {
  let c = ctxs.get(world);
  if (!c) ctxs.set(world, c = {});
  return c;
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<Run> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 540_000 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) + (e && !stderr ? String(e.message) : "") });
    });
  });
}

async function scratch(world: object): Promise<string> {
  const c = ctx(world);
  if (c.scratch) return c.scratch;
  const root = mkdtempSync(join(tmpdir(), "pbi-1251-"));
  c.scratch = root;
  const listed = await run("git", ["ls-files", "-co", "--exclude-standard", "--", "src", "package.json", "tsconfig.json"], REPO);
  assert.equal(listed.code, 0, `git ls-files failed: ${listed.stderr}`);
  for (const path of listed.stdout.split("\n").filter(Boolean)) {
    const from = join(REPO, path);
    if (!existsSync(from)) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(from, join(root, path));
  }
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"), "dir");
  return root;
}

/** Replaces `from` with `to` in the copy's file at `path`, failing when the file no longer holds `from`. */
function patch(root: string, path: string, from: string | RegExp, to: string) {
  const file = join(root, path);
  const text = readFileSync(file, "utf8");
  const next = text.replace(from, to);
  assert.notEqual(next, text, `${path} in the scratch copy no longer holds ${String(from)}, so the scenario can't change it`);
  writeFileSync(file, next);
}

/** The state letter of a process in /proc/<pid>/stat, such as "S" or "Z", or "gone". */
function state(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "gone";
  } catch {
    return "gone";
  }
}

function readLog(file: string): Entry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry);
}

/** The top-level tests in a TAP report, each with its result and its report from its `ok` line, YAML block and all. */
function results(tap: string): TestResult[] {
  const lines = tap.split("\n");
  const out: TestResult[] = [];
  lines.forEach((line, at) => {
    const m = /^(not ok|ok) \d+ - (.*?)(\s+#\s*SKIP.*)?$/.exec(line);
    if (!m) return;
    const next = lines.findIndex((l, i) => i > at && (l.startsWith("# Subtest: ") || /^(not ok|ok) \d+ - /.test(l)));
    out.push({ name: m[2]!.replace(/\\(.)/g, "$1"), ok: m[1] === "ok", skipped: !!m[3], body: lines.slice(at, next === -1 ? undefined : next).join("\n") });
  });
  return out;
}

function test(world: object, name: string): TestResult {
  const c = ctx(world);
  assert.ok(c.run, "the tests haven't run");
  const r = results(c.run.stdout).find((t) => t.name === name);
  assert.ok(r, `the run reported no test "${name}":\n${c.run.stdout}\n${c.run.stderr}`);
  return r;
}

After({ tags: "@pbi-1251" }, function () {
  const c = ctx(this);
  for (const e of c.log ?? []) {
    for (const pid of [e.holder, e.pid]) {
      if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  if (c.scratch) rmSync(c.scratch, { recursive: true, force: true });
});

Given("a stand-in CLI whose agent's command is killed when the cell stops it, but isn't reaped until the test ends", async function () {
  await scratch(this);
  ctx(this).mode = "unreaped";
});

Given("a stand-in CLI that takes 5 seconds to start its agent's command", async function () {
  await scratch(this);
  ctx(this).mode = "slow";
});

Given("the stand-in CLI that `own-group.test.ts` uses today", async function () {
  const root = await scratch(this);
  const c = ctx(this);
  assert.ok(!c.mode || c.mode === "today", `the scenario already picked the "${c.mode}" stand-in CLI`);
  // The copy's unit test must be the repo's as it is, so its own stand-ins, CLI and UNTRACKED_CLI, run unchanged.
  const copied = readFileSync(join(root, UNIT_TEST), "utf8");
  assert.equal(copied, readFileSync(join(REPO, UNIT_TEST), "utf8"), `the scratch copy's ${UNIT_TEST} differs from the repo's`);
  for (const standIn of ["const CLI = `", "const UNTRACKED_CLI = `"]) {
    assert.ok(copied.includes(standIn), `${UNIT_TEST} no longer defines its stand-in with ${standIn}`);
  }
  assert.match(copied, /join\(dir, "cli\.mjs"\)/, `${UNIT_TEST} no longer writes its stand-in to cli.mjs, which stand-in.mjs changes`);
  // And stand-in.mjs leaves the stand-in as it is in "today" mode: it changes `sleep` only when unreaped, and the
  // prompt only when slow.
  const fixture = readFileSync(new URL(STAND_IN), "utf8");
  assert.match(fixture, /if \(MODE !== "unreaped"\) \{/, "stand-in.mjs no longer starts the command as the test's stand-in does outside unreaped mode");
  assert.match(fixture, /if \(MODE === "slow" && /, "stand-in.mjs no longer delays the prompt only in slow mode");
  c.mode = "today";
});

Given("a cell that leaves the agent's command running when it is stopped", async function () {
  const root = await scratch(this);
  patch(root, "src/agent/run.ts", /function signalMarked\(mark: string, sig: NodeJS\.Signals\) \{/, "$& return; // #1251's scenario: the cell leaves the command running\n");
  ctx(this).leavesRunning = true;
});

async function runTests(world: object) {
  const c = ctx(world);
  const root = await scratch(world);
  const logFile = join(root, "pbi-1251.log");
  const env = {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${STAND_IN}`].filter(Boolean).join(" "),
    PBI1251_MODE: c.mode ?? "today",
    PBI1251_LOG: logFile,
  };
  c.run = await run(process.execPath, ["--test", "--test-reporter=tap", UNIT_TEST], root, env);
  c.log = readLog(logFile);
  c.states = new Map(c.log.filter((e) => e.event === "spawn" && e.pid).map((e) => [e.pid!, state(e.pid!)]));
  const names = results(c.run.stdout).map((t) => t.name);
  for (const name of [KILLED_TEST, BACKGROUND_TEST]) {
    assert.ok(names.includes(name), `the run of ${UNIT_TEST} reported no test "${name}":\n${c.run.stdout}\n${c.run.stderr}`);
  }
}

When("the tests in `own-group.test.ts` run against that stand-in CLI", long, async function () {
  await runTests(this);
});

When("the tests in `own-group.test.ts` run against that cell", async function () {
  // The run waits for the next step, which says how each test's wait for the command to be gone ends.
  const c = ctx(this);
  assert.ok(c.leavesRunning, "no cell that leaves the agent's command running was set up");
  const runTs = readFileSync(join(await scratch(this), "src/agent/run.ts"), "utf8");
  assert.match(runTs, /#1251's scenario: the cell leaves the command running/, "the scratch copy's cell still stops the command");
  c.waitRunsOut = false;
});

When("each test's wait for the command to be gone runs out", long, async function () {
  const c = ctx(this);
  const root = await scratch(this);
  patch(root, "src/testing/wait.ts", "const realLeft = start + limitMs - clock.now().getTime();",
    "const realLeft = /\\b(gone|stopped|exited|ended)\\b/i.test(what) ? 0 : start + limitMs - clock.now().getTime(); // #1251's scenario");
  c.waitRunsOut = true;
  await runTests(this);
});

Then("the test {string} passes", function (name: string) {
  const r = test(this, name);
  assert.ok(!r.skipped, `the test "${name}" was skipped`);
  assert.ok(r.ok, `the test "${name}" failed:\n${r.body}`);
});

Then("the test {string} fails", function (name: string) {
  const r = test(this, name);
  assert.ok(!r.skipped, `the test "${name}" was skipped`);
  assert.ok(!r.ok, `the test "${name}" passed:\n${r.body}`);
});

Then("the command was still waiting to be reaped when each test checked it", function () {
  const c = ctx(this);
  const spawns = (c.log ?? []).filter((e) => e.event === "spawn");
  assert.equal(new Set(spawns.map((e) => e.test)).size, 2, `expected each of the 2 tests to start a command, but the stand-ins logged ${JSON.stringify(c.log)}`);
  for (const e of spawns) {
    assert.ok(e.holder, `the command ${e.pid} wasn't started by a holder that keeps it unreaped`);
    assert.equal(c.states?.get(e.pid!), "Z", `the command ${e.pid} was ${c.states?.get(e.pid!)} when the tests ended, not killed and waiting to be reaped`);
  }
});

Then("every test in `own-group.test.ts` passes", function () {
  const c = ctx(this);
  assert.ok(c.run, "the tests haven't run");
  const all = results(c.run.stdout);
  assert.ok(all.length >= 2, `the run reported ${all.length} tests:\n${c.run.stdout}\n${c.run.stderr}`);
  const failed = all.filter((t) => !t.ok || t.skipped);
  assert.deepEqual(failed.map((t) => t.name), [], `tests failed or were skipped:\n${failed.map((t) => t.body).join("\n\n")}`);
  assert.equal(c.run.code, 0, `the test run exited ${c.run.code}:\n${c.run.stderr}`);
});

Then("no test failed for want of the command's process id", function () {
  const c = ctx(this);
  assert.ok(c.run, "the tests haven't run");
  for (const t of results(c.run.stdout)) {
    assert.ok(!/ENOENT[^\n]*pid|no such file[^\n]*pid/i.test(t.body), `the test "${t.name}" failed for want of the command's process id:\n${t.body}`);
    assert.ok(!/\bNaN\b/.test(t.body), `the test "${t.name}" read no process id:\n${t.body}`);
    assert.ok(!/waiting until the stand-in started its command/.test(t.body), `the test "${t.name}" timed out waiting for the command's process id:\n${t.body}`);
  }
});

Then("in each test the cell was interrupted after the command had started", function () {
  const c = ctx(this);
  const log = c.log ?? [];
  const tests = [...new Set(log.map((e) => e.test))];
  assert.equal(tests.length, 2, `expected the stand-ins of 2 tests to log, but they logged ${JSON.stringify(log)}`);
  for (const t of tests) {
    const started = log.find((e) => e.test === t && e.event === "spawn");
    const interrupted = log.find((e) => e.test === t && e.event === "interrupt");
    assert.ok(started, `in the test whose PID file is ${t}, the command never started; it logged ${JSON.stringify(log.filter((e) => e.test === t))}`);
    assert.ok(interrupted, `in the test whose PID file is ${t}, the cell never interrupted the call`);
    assert.ok(interrupted.at >= started.at, `in the test whose PID file is ${t}, the cell was interrupted ${started.at - interrupted.at} ms before the command started`);
  }
});

Then("each failure message says the command still runs", function () {
  for (const name of [KILLED_TEST, BACKGROUND_TEST]) {
    const r = test(this, name);
    assert.ok(!r.ok, `the test "${name}" passed`);
    assert.match(r.body, /still runs/, `the failure of "${name}" doesn't say the command still runs:\n${r.body}`);
  }
});
