// Step definitions for features/pbi-1368-left-process-test-fails-on-killed-process.feature.
//
// A nested run is `node --test` on src/cell/engine.test.ts, picking the named test with --test-name-pattern, its result
// read from the TAP report. Every run loads features/fixtures/pbi-1368/stand-in-hook.ts through NODE_OPTIONS, which
// makes the scenario's stand-in's edits to sh in src/cell/engine.ts, keeps a killed process showing as running in
// `/proc` where the scenario says so, and logs each read of `/proc/<pid>/stat` the run makes. "sh as it is" is no edit.
//
// A stand-in stops a process through the hook's killGroup, handing it sh's own kill, so the kill goes through
// process.kill as sh's does. The stand-ins:
// - "answers only once the process the command left running has been killed": when the command's shell exits, sh
//   SIGKILLs the command's process group, which holds the process the command left running, and only then answers.
// - "sends SIGKILL in place of SIGTERM when it stops a command at its limit".
// "The unit tests that pass when they find a process still running" are those in src/cell/engine.test.ts whose body
// asserts that a call to a function named for running gives true. Each of them is run against the stand-in KILLS names
// for it, which kills that process before the test asks about it.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = process.cwd();
const HOOK = join(repo, "features/fixtures/pbi-1368/stand-in-hook.ts");
const ENGINE = "src/cell/engine.ts";
const TESTS = "src/cell/engine.test.ts";
const UNIT_LIMIT_MS = 10 * 60_000;
const unit = { timeout: UNIT_LIMIT_MS + 60_000 };

type StandIn = { file: string; edits: [string, string][] };

/** sh's handling of its shell's exit: the command ends then, after reading its output a moment. */
const ON_EXIT = "      if (child.pid !== undefined) leftGroups.add(child.pid);\n      setTimeout(() => {\n        child.stdout.destroy();\n        child.stderr.destroy();\n        end(code);\n      }, OUTPUT_DRAIN_MS).unref();";
const HOOKED = "(globalThis as unknown as { __pbi1368: { killGroup(pgid: number | undefined, s: NodeJS.Signals, k: (s: NodeJS.Signals) => void): Promise<void> } }).__pbi1368";

const STAND_INS: Record<string, StandIn> = {
  "answers only once the process the command left running has been killed": {
    file: ENGINE,
    edits: [[ON_EXIT,
      "      if (child.pid !== undefined) leftGroups.add(child.pid);\n" +
        `      void ${HOOKED}.killGroup(child.pid, "SIGKILL", kill).then(() => {\n` +
        "        child.stdout.destroy();\n        child.stderr.destroy();\n        end(code);\n      });"]],
  },
  "sends SIGKILL in place of SIGTERM when it stops a command at its limit": {
    file: ENGINE,
    edits: [["      if (grace) return;\n      kill(\"SIGTERM\");", `      if (grace) return;\n      void ${HOOKED}.killGroup(child.pid, "SIGKILL", kill);`]],
  },
};


/** The stand-in that kills, before the test asks about it, the process each test that passes on "still running" asks about. */
const KILLS: [RegExp, string][] = [
  [/^a command ends when its shell exits\b/, "answers only once the process the command left running has been killed"],
  [/^a process that ignores SIGTERM still gets the SIGKILL after a command is stopped at its limit\b/, "sends SIGKILL in place of SIGTERM when it stops a command at its limit"],
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A test named `name`, or by `name` followed by more, as the names in engine.test.ts run on past the feature's. */
const named = (name: string) => new RegExp(`^${escape(name)}(?!\\w)`);

// ---- the run ----

type Test = { name: string; ok: boolean; skipped: boolean; detail: string };
type Read = { pid: number; state: string; killed: boolean };
type Run = { pattern: RegExp; tests: Test[]; reads: Read[]; out: string };

/** Each test the TAP report names, with whether it passed, was skipped, and its YAML diagnostics. */
function tapTests(out: string): Test[] {
  const lines = out.split("\n");
  const tests: Test[] = [];
  lines.forEach((l, i) => {
    const m = /^(\s*)(not ok|ok) \d+ - (.*?)(\s+#\s*(?:SKIP|TODO)\b.*)?$/.exec(l);
    if (!m) return;
    const indent = m[1]!.length;
    const detail: string[] = [];
    if (lines[i + 1]?.trim() === "---") {
      for (let j = i + 2; j < lines.length; j++) {
        const d = lines[j]!;
        if (d.trim() === "..." && d.length - d.trimStart().length <= indent + 2) break;
        detail.push(d);
      }
    }
    tests.push({ name: m[3]!.replace(/\\#/g, "#"), ok: m[2] === "ok", skipped: Boolean(m[4]), detail: detail.join("\n") });
  });
  return tests;
}

/** Runs the test `name` of engine.test.ts against `standIn`, or sh as it is when none, with `/proc` as `proc` says. */
function runTest(name: string, standIn: StandIn | undefined, proc: "shown" | "gone" | undefined): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), "pbi-1368-"));
  const log = join(dir, "proc.ndjson");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_|BDD_WORKERS$)/.test(k)) delete env[k];
  env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--import=${HOOK}`].filter(Boolean).join(" ");
  env.PBI1368_HOOK = "1";
  env.PBI1368_PROC_LOG = log;
  if (proc) env.PBI1368_PROC = proc;
  if (standIn) env.PBI1368_STAND_IN = JSON.stringify({ file: join(repo, standIn.file), edits: standIn.edits });
  const pattern = named(name);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^${escape(name)}(?!\\w)`, TESTS], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: string[] = [];
    for (const s of [child.stdout, child.stderr]) s.on("data", (b: Buffer) => out.push(b.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), UNIT_LIMIT_MS);
    const finish = () => {
      const reads = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Read) : [];
      rmSync(dir, { recursive: true, force: true });
      const text = out.join("");
      resolve({ pattern, tests: tapTests(text).filter((t) => pattern.test(t.name)), reads, out: text });
    };
    child.on("error", (e) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      reject(e);
    });
    child.on("close", () => {
      clearTimeout(timer);
      finish();
    });
  });
}

// ---- the scenario's state ----

type Ctx = {
  standIn?: StandIn;
  asItIs?: boolean;
  proc?: "shown" | "gone";
  /** @ac-3: the tests that pass on "still running", each with the stand-in that kills its process, if one does. */
  stillRunning?: { name: string; standIn?: string }[];
  runs: Run[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi1368?: Ctx };
  w.pbi1368 ??= { runs: [] };
  return w.pbi1368;
}

const tail = (s: string) => s.split("\n").slice(-40).join("\n");

// ---- the stand-ins and /proc ----

Given(/^a stand-in for sh that (answers only once the process the command left running has been killed|sends SIGKILL in place of SIGTERM when it stops a command at its limit)$/, function (what: string) {
  const s = STAND_INS[what];
  assert.ok(s, `no stand-in for sh is built that ${what}`);
  ctx(this).standIn = s;
});

Given("sh as it is", function () {
  const c = ctx(this);
  assert.equal(c.standIn, undefined, "the scenario already names a stand-in for sh");
  c.asItIs = true;
});

/** The stand-in's `/proc` modes read `/proc/<pid>/stat`, so a machine without it can't run them. */
const procReadable = () => assert.ok(existsSync(`/proc/${process.pid}/stat`), "this machine has no /proc to show a process in");

Given(/^`\/proc` still shows (?:that|the) killed process as running when (?:sh answers|the test asks whether it outlived the SIGTERM|the test asks)$/, function () {
  procReadable();
  ctx(this).proc = "shown";
});

Given(/^`\/proc` no longer shows that process when sh answers$/, function () {
  procReadable();
  ctx(this).proc = "gone";
});

// ---- which tests pass on "still running" ----

/** Each test of engine.test.ts, by name, with its body: the lines up to the next test. */
function testsIn(source: string): { name: string; body: string }[] {
  const lines = source.split("\n");
  const out: { name: string; body: string[] }[] = [];
  for (const l of lines) {
    const m = /^\s*test\(\s*(["'`])((?:\\.|(?!\1).)*)\1/.exec(l);
    if (m) out.push({ name: m[2]!.replace(/\\(.)/g, "$1"), body: [] });
    out.at(-1)?.body.push(l);
  }
  return out.map((t) => ({ name: t.name, body: t.body.join("\n") }));
}

/** A body that passes only when a process is found still running: it asserts a running-check's call gives true. */
const ASSERTS_RUNNING = /assert\.(?:equal|strictEqual)\(\s*\w*[Rr]unning\w*\([^()]*\)\s*,\s*true\b|assert\.ok\(\s*\w*[Rr]unning\w*\([^()]*\)\s*[,)]/;

Given(/^the unit tests in `src\/cell\/engine\.test\.ts` that pass when they find a process still running$/, function () {
  const found = testsIn(readFileSync(join(repo, TESTS), "utf8")).filter((t) => ASSERTS_RUNNING.test(t.body));
  ctx(this).stillRunning = found.map((t) => ({ name: t.name, standIn: KILLS.find(([re]) => re.test(t.name))?.[1] }));
});

Given("for each of them a stand-in for sh that kills that process before the test asks about it", function () {
  const c = ctx(this);
  assert.ok(c.stillRunning, "no tests were gathered");
  const without = c.stillRunning.filter((t) => !t.standIn).map((t) => t.name);
  assert.deepEqual(without, [], "no stand-in is built that kills the process these tests ask about");
});

// ---- the nested runs ----

When(/^a nested run runs the unit test "([^"]+)"$/, unit, async function (name: string) {
  const c = ctx(this);
  assert.ok(c.standIn || c.asItIs, "the scenario describes no stand-in and not sh as it is");
  c.runs = [await runTest(name, c.asItIs ? undefined : c.standIn, c.proc)];
});

When("a nested run runs each of those tests against its stand-in", { timeout: 4 * UNIT_LIMIT_MS }, async function () {
  const c = ctx(this);
  assert.ok(c.stillRunning, "no tests were gathered");
  c.runs = [];
  for (const t of c.stillRunning) c.runs.push(await runTest(t.name, STAND_INS[t.standIn!], c.proc));
});

function only(world: object): { run: Run; test?: Test } {
  const runs = ctx(world).runs;
  assert.equal(runs.length, 1, "no nested run ran");
  const run = runs[0]!;
  return { run, test: run.tests.find((t) => !t.skipped) };
}

Then("the nested run ran that test", function () {
  const { run, test } = only(this);
  assert.ok(test, `the nested run ran no test named ${run.pattern}:\n${tail(run.out)}`);
});

Then("the test failed", function () {
  const { run, test } = only(this);
  assert.ok(test, `the nested run ran no test named ${run.pattern}`);
  assert.equal(test.ok, false, `the test "${test.name}" passed:\n${tail(run.out)}`);
});

Then("the test passed", function () {
  const { run, test } = only(this);
  assert.ok(test, `the nested run ran no test named ${run.pattern}`);
  assert.equal(test.ok, true, `the test "${test.name}" failed:\n${test.detail || tail(run.out)}`);
});

/** The `error:` of a failed test's diagnostics, the assertion's message. */
function failureOf(test: Test): string {
  const m = /^\s*error:\s*([\s\S]*?)(?=^\s*(?:code|name|expected|actual|operator|stack|failureType|location|duration_ms):|$(?![\s\S]))/m.exec(test.detail);
  return (m?.[1] ?? "").trim();
}

Then("its failure says the process the command left running was no longer running when sh answered", function () {
  const { run, test } = only(this);
  assert.ok(test && !test.ok, `the test didn't fail:\n${tail(run.out)}`);
  const why = failureOf(test);
  assert.match(why, /left running/, `the test's failure doesn't name the process the command left running: ${JSON.stringify(why)}\n${test.detail}`);
  assert.match(why, /\b(?:no longer running|not running|had ended|ended|killed|gone)\b/, `the test's failure doesn't say that process was no longer running: ${JSON.stringify(why)}`);
});

Then("its failure says the process had not outlived the SIGTERM", function () {
  const { run, test } = only(this);
  assert.ok(test && !test.ok, `the test didn't fail:\n${tail(run.out)}`);
  const why = failureOf(test);
  assert.match(why, /outliv\w* the SIGTERM/, `the test's failure doesn't say the process had not outlived the SIGTERM: ${JSON.stringify(why)}\n${test.detail}`);
});

Then("the process the command left running was still running when the test checked it", function () {
  const { run } = only(this);
  const live = run.reads.filter((r) => r.state !== "Z" && r.state !== "X" && !r.killed);
  assert.ok(live.length > 0, `the test read no process in /proc as running that hadn't been killed; its reads: ${JSON.stringify(run.reads)}`);
});

Then(/^the nested run ran at least (\d+) such tests$/, function (n: string) {
  const c = ctx(this);
  const ran = c.runs.flatMap((r) => r.tests.filter((t) => !t.skipped));
  assert.ok(ran.length >= Number(n), `the nested run ran ${ran.length} such tests: ${JSON.stringify(ran.map((t) => t.name))}`);
});

Then(/^among them were "([^"]+)" and "([^"]+)"$/, function (a: string, b: string) {
  const ran = ctx(this).runs.flatMap((r) => r.tests.filter((t) => !t.skipped).map((t) => t.name));
  for (const name of [a, b]) assert.ok(ran.some((t) => named(name).test(t)), `the nested run didn't run "${name}"; it ran ${JSON.stringify(ran)}`);
});

Then("each of them failed", function () {
  const ran = ctx(this).runs.flatMap((r) => r.tests.filter((t) => !t.skipped).map((t) => ({ t, out: r.out })));
  assert.ok(ran.length > 0, "the nested run ran no test");
  const passed = ran.filter(({ t }) => t.ok).map(({ t }) => t.name);
  assert.deepEqual(passed, [], "these tests passed on a killed process that /proc still showed as running");
});

