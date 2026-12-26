// Step definitions for features/pbi-1347-cell-process-ending-before-claim-exits-with-error.feature.
//
// The cell scenarios run on PBI 503's cell (features/steps/pbi-503.steps.ts): the cell's entry point, src/cell/main.ts,
// as a process of its own, with PBI 503's stand-in cell API, stand-in agent and practice repo, and PBI 503's steps
// where the wording is the same, "a cell takes item" among them. This file adds the stages a run is at and what the
// stand-in agent does at one, through two variables features/fixtures/pbi-503/agent.ts reads:
//   PBI1347_NEVER     the stage whose call hands the cell a wait that never resolves or fails and holds nothing open;
//   PBI1347_RUN_TEST  the stage whose call first runs the practice repo's test command, `sh tools/bdd.sh`, as a
//                     background test run through the cell, and waits for it to end.
// "Nothing else keeps the cell's process running" is the scenario holding nothing in it: no timer, connection or
// server from PBI 503's Givens, and nothing the stand-in agent leaves.
//
// Red, when a run has it left, runs the practice repo's bdd.run, `sh tools/run.sh`, which writes a report of the
// practice scenario failing on its Then, made once per process by running cucumber-js on the practice feature with a
// Then that throws. With --dry-run it writes PBI 503's dry-run report, as bdd.parse does.
//
// The error output "says the claim hadn't ended" in a line that says the claim hadn't (or had not, or never) ended,
// and it "names a stage" in such a line, by the stage's id as a word of its own. A server "has been stopped" once no
// process runs under the pid it wrote, or the one there is a zombie, waiting for that for OUTCOME_MS, over 60 seconds.
//
// "The worker starts" is PBI 156's step, which runs `workerStart` when a scenario sets it. Here it runs the worker's real
// main through PBI 1083's start-worker.ts, in a process of its own, with settings that go no further than its startup
// lines, and its stdout is what it printed as it started.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryWaitFor } from "../../src/testing/wait.ts";
import { ctx, exited, FEATURE, FEATURE_TEXT, OUTCOME_MS, repo, SERVER_UP, slow, tail, type Ctx } from "./pbi-503.steps.ts";

const START_WORKER = join(repo, "features", "fixtures", "pbi-1083", "start-worker.ts");
const CLAIM_UNENDED = /claim (hadn't|had not|hasn't|has not|never) (yet )?ended/i;

// ---- the practice repo's Red report ----

let red: string | null = null;

/** A Cucumber Messages report of the practice scenario failing on its Then, made once per process. */
function redReport(): string {
  if (red !== null) return red;
  const dir = mkdtempSync(join(tmpdir(), "pbi1347-report-"));
  try {
    mkdirSync(join(dir, "features"));
    writeFileSync(join(dir, FEATURE), FEATURE_TEXT);
    writeFileSync(join(dir, "features", "steps.mjs"), [
      `import { Given, Then } from "@cucumber/cucumber";`,
      `Given("a thing", () => {});`,
      `Then("it works", () => { throw new Error("it doesn't work yet"); });`,
      "",
    ].join("\n"));
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
    const out = join(dir, "report.ndjson");
    spawnSync(process.execPath, [join(repo, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js"),
      "--import", "features/steps.mjs", "--format", `message:${out}`, FEATURE],
    { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
    assert.ok(existsSync(out), "the run of the practice feature file wrote no report");
    red = readFileSync(out, "utf8");
    return red;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Gives the practice repo a bdd.run whose report has its scenario failing on its Then, so Red passes. */
function redPasses(c: Ctx): void {
  c.files["tools/red.ndjson"] = redReport();
  c.files["tools/run.sh"] = [
    "mkdir -p reports",
    `case " $* " in *" --dry-run "*) cp tools/report.ndjson reports/bdd.ndjson ;; *) cp tools/red.ndjson reports/bdd.ndjson ;; esac`,
    "",
  ].join("\n");
  c.bddConfig = { parse: "sh tools/run.sh --dry-run", run: "sh tools/run.sh" };
}

// ---- Givens ----

const BEFORE: Record<string, Record<string, number>> = {
  red: { understand: 1, specify: 1 },
  green: { understand: 1, specify: 1, red: 1 },
};

Given("item {string} is at its {word} stage", function (_item: string, stage: string) {
  const c = ctx(this);
  if (stage === "specify") {
    c.stage = "specify";
    return;
  }
  assert.ok(BEFORE[stage], `no setup for an item at its ${stage} stage`);
  c.stage = "last";
  c.nextStage = stage;
  c.stageAttempts = BEFORE[stage];
});

Given("item {string} has the stages red and green left", function (_item: string) {
  const c = ctx(this);
  c.stage = "last";
  c.nextStage = "red";
  c.stageAttempts = BEFORE.red;
  redPasses(c);
});

Given("the stand-in agent's {word} stage waits on something that never settles", function (stage: string) {
  ctx(this).env.PBI1347_NEVER = stage;
});

Given("the stand-in agent's {word} stage ends normally", function (stage: string) {
  const c = ctx(this);
  assert.notEqual(c.env.PBI1347_NEVER, stage, `the stand-in agent's ${stage} stage already waits on something that never settles`);
});

Given("the stand-in agent's {word} stage runs the test command, then waits on something that never settles", function (stage: string) {
  const c = ctx(this);
  c.env.PBI1347_RUN_TEST = stage;
  c.env.PBI1347_NEVER = stage;
});

Given("the practice repo's test command starts a server that ignores being asked to stop and keeps running after the command ends", function () {
  ctx(this).bdd.push(`node tools/server.mjs "$PIDS" --ignore-term "--token=$TOKEN" > /dev/null 2>&1 &`, SERVER_UP);
});

// ---- When ----

When("nothing else keeps the cell's process running", function () {
  const c = ctx(this);
  assert.deepEqual(c.hold, [], "the scenario holds something open in the cell's process");
  assert.deepEqual(c.agent, [], "the stand-in agent leaves something running");
});

// ---- Thens ----

/** The lines of the cell's error output that say its claim hadn't ended. */
const unended = (c: Ctx) => c.err.split("\n").filter((l) => CLAIM_UNENDED.test(l));

const namesStage = (lines: string[], stage: string) => lines.some((l) => new RegExp(`\\b${stage}\\b`).test(l));

Then("the cell's error output says the claim hadn't ended", slow, async function () {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  assert.ok(unended(c).length > 0, `the cell's error output doesn't say the claim hadn't ended; ${tail(c)}`);
});

Then("the cell's error output names the stage {string}", slow, async function (stage: string) {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  const lines = unended(c);
  assert.ok(lines.length > 0, `the cell's error output doesn't say the claim hadn't ended; ${tail(c)}`);
  assert.ok(namesStage(lines, stage), `the cell's error output says the claim hadn't ended without naming the stage "${stage}": ${lines.join("\n")}`);
});

Then("the cell's error output doesn't name the stage {string}", slow, async function (stage: string) {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  const lines = unended(c);
  assert.ok(lines.length > 0, `the cell's error output doesn't say the claim hadn't ended; ${tail(c)}`);
  assert.ok(!namesStage(lines, stage), `the cell's error output names the stage "${stage}" where it says the claim hadn't ended: ${lines.join("\n")}`);
});

Then("the cell's error output doesn't say the claim hadn't ended", slow, async function () {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  assert.deepEqual(unended(c), [], "the cell's error output says the claim hadn't ended");
});

Then("the cell printed neither {string} nor {string}", slow, async function (a: string, b: string) {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  const printed = c.out.filter((l) => l.text === a || l.text === b).map((l) => l.text);
  assert.deepEqual(printed, [], `the cell printed ${printed.join(" and ")}`);
});

Then("the stand-in cell API didn't record the run as done", slow, async function () {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  const done = c.calls.filter((x) => x.path === "/transition" && x.body.event === "pr_opened");
  assert.equal(done.length, 0, "the stand-in cell API recorded the run as done");
});

/** Whether a process runs under `pid` that isn't a zombie. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // The field after the command, which is in parentheses, is the process's state: Z for a zombie.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

Then("the server the test command started has been stopped", slow, async function () {
  const c = ctx(this);
  assert.ok(await exited(c), `the cell's process hasn't exited; ${tail(c)}`);
  const pids = readdirSync(c.pids).filter((f) => f.startsWith("server-")).map((f) => Number(readFileSync(join(c.pids, f), "utf8")));
  assert.ok(pids.length > 0, `the test command started no server; ${tail(c)}`);
  const stopped = await tryWaitFor("the test command's server stops", () => pids.every((p) => !running(p)), { limitMs: OUTCOME_MS });
  assert.ok(stopped, `the server the test command started, pid ${pids.filter(running).join(", ")}, was still running ${OUTCOME_MS / 1000}s after the cell's process exited`);
});

// ---- the worker's startup lines ----

type Started = { stdout: string[] };

function started(world: object): Started | undefined {
  return (world as { pbi1347Started?: Started }).pbi1347Started;
}

Before({ tags: "@pbi-1347" }, function () {
  const w = this as { workerStart?: () => Promise<void>; pbi1347Started?: Started };
  w.workerStart = () => new Promise((resolve) => {
    execFile(process.execPath, [START_WORKER, join(repo, "src", "worker", "main.ts")],
      { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 240_000 },
      (_e, stdout) => {
        w.pbi1347Started = { stdout: stdout.split("\n").filter((l) => l !== "") };
        resolve();
      });
  });
});

/** Whether a line says that a cell whose process ends before its claim exits with an error. */
const saysEarlyEndIsAnError = (l: string) =>
  /\bcell\b/i.test(l) && /\bclaim\b/i.test(l) && /\bbefore\b/i.test(l) && /\bexit/i.test(l) && /error|non-?zero|other than 0|status 1\b|exits 1\b/i.test(l);

Then("exactly one line it prints as it starts says that a cell whose process ends before its claim exits with an error", function () {
  const s = started(this);
  assert.ok(s, "the worker wasn't started");
  const saying = s.stdout.filter(saysEarlyEndIsAnError);
  assert.equal(saying.length, 1, `the worker printed ${saying.length} lines saying a cell whose process ends before its claim exits with an error:\n${s.stdout.join("\n")}`);
});
