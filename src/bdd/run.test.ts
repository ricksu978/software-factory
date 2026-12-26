import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cucumberArgs, DEFAULT_WORKERS, main, workerCount } from "./run.ts";
import { waitUntilGone } from "./scenario-processes.ts";
import { WATCH_FILE } from "./watch-file.ts";
import { descendants, IDLE_SETTING, STOPPED_EXIT } from "./watchdog.ts";

test("with no worker count set, or an empty one, the suite runs in the default, which is more than one", () => {
  assert.ok(DEFAULT_WORKERS > 1);
  assert.deepEqual(workerCount({}), { workers: DEFAULT_WORKERS });
  assert.deepEqual(workerCount({ BDD_WORKERS: "" }), { workers: DEFAULT_WORKERS });
});

// PBI 559: a machine that sets no count, such as CI, still runs in 4; the cell image sets its own 2.
test("the default worker count is 4", () => {
  assert.equal(DEFAULT_WORKERS, 4);
});

test("the cell image sets the worker count to 2, so a run fits in the cell's memory cap", () => {
  const dockerfile = readFileSync(join(import.meta.dirname, "..", "..", "cell", "Dockerfile"), "utf8");
  const sets = [...dockerfile.matchAll(/^ENV\s+BDD_WORKERS=(\S+)\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(sets, ["2"]);
  assert.deepEqual(workerCount({ BDD_WORKERS: sets[0] }), { workers: 2 });
});

test("BDD_WORKERS sets the worker count", () => {
  assert.deepEqual(workerCount({ BDD_WORKERS: "1" }), { workers: 1 });
  assert.deepEqual(workerCount({ BDD_WORKERS: " 3 " }), { workers: 3 });
});

for (const bad of ["0", "-2", "three", "1.5", "2x", "00"]) {
  test(`a worker count of ${JSON.stringify(bad)} is refused`, () => {
    const r = workerCount({ BDD_WORKERS: bad });
    assert.ok("error" in r);
    assert.match(r.error, /the worker count must be a whole number above zero/);
    assert.match(r.error, /BDD_WORKERS/);
  });
}

test("cucumber-js runs the support code and steps in that many workers, writing the report, with the extra arguments last", () => {
  assert.deepEqual(cucumberArgs(3, ["--tags", "not @local"]), [
    "--import", "features/support/**/*.ts",
    "--import", "features/steps/**/*.ts",
    "--format", "message:reports/bdd.ndjson",
    "--plugin", new URL("./serial-last.ts", import.meta.url).href,
    "--parallel", "3",
    "--tags", "not @local",
  ]);
});

test("an explicit --parallel among the extra arguments wins", () => {
  assert.ok(!cucumberArgs(3, ["--parallel", "5"]).includes("3"));
  assert.ok(!cucumberArgs(3, ["--parallel=5"]).includes("3"));
});

// PBI 468: a stand-in for cucumber-js starts a process that ignores being asked to stop, lists it where the run says, as
// keepProcess does, writes its process id where the test can read it, and exits without ending it.
const STANDIN = `import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const child = spawn(process.execPath, ["-e", "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {}); setInterval(() => {}, 60000)"], { detached: true, stdio: "ignore" }); // its test runs on Linux only
const stat = readFileSync("/proc/" + child.pid + "/stat", "utf8");
writeFileSync(join(process.env.BDD_RUN_PROCESSES, String(child.pid)), stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
writeFileSync("started.pid", String(child.pid));
child.unref();
process.exit(1);
`;

test("a process a run's scenario started and left running is gone once the run ends", { skip: process.platform !== "linux" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "bdd-run-test-"));
  try {
    mkdirSync(join(cwd, "node_modules", "@cucumber", "cucumber", "bin"), { recursive: true });
    writeFileSync(join(cwd, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js"), STANDIN);
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
    assert.equal(await main([], cwd, { ...process.env, BDD_WORKERS: "1" }), 1);
    const pid = Number(readFileSync(join(cwd, "started.pid"), "utf8"));
    // #993: a killed process can take a moment to go on a loaded runner, so wait for it rather than ask once.
    await waitUntilGone(pid);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** A directory holding a stand-in for cucumber-js whose code is `code`, for `main` to run. */
function standIn(code: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "bdd-run-test-"));
  mkdirSync(join(cwd, "node_modules", "@cucumber", "cucumber", "bin"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js"), code);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
  return cwd;
}

test("an idle window that isn't a whole number of seconds above zero is refused before anything runs", async () => {
  const cwd = standIn(`require("node:fs").writeFileSync("ran", "");`);
  try {
    assert.equal(await main([], cwd, { ...process.env, BDD_WORKERS: "1", [IDLE_SETTING]: "0" }), 2);
    assert.throws(() => readFileSync(join(cwd, "ran")));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// #649: a stand-in that starts a process of its own, says a scenario started, as src/bdd/watch-plugin.ts does, so the
// idle window applies rather than the loading window, then prints nothing and never ends.
const SILENT = `import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
writeFileSync("started.pid", String(child.pid));
appendFileSync(process.env.${WATCH_FILE}, JSON.stringify({ testCaseStarted: { id: "s1", testCaseId: "c1", workerId: "0" } }) + "\\n");
setInterval(() => {}, 60000);
`;

/** How long the test waits for a run that should stop itself before it gives up on it: a limit on the wait, not on the run. */
const GIVE_UP_MS = 90_000;

test("a run that goes quiet for the idle window is stopped, with every process under it, and exits non-zero", { skip: process.platform !== "linux" }, async () => {
  const cwd = standIn(SILENT);
  let giveUp: NodeJS.Timeout | undefined;
  try {
    // The stand-in never ends by itself, so the run ends only when the watchdog stops it. The test shows that by the
    // run's exit, not by how long it took: a busy machine can make the stop late, but not make it not happen (#1210).
    const stillRunning = new Promise<"still running">((resolve) => {
      giveUp = setTimeout(() => resolve("still running"), GIVE_UP_MS);
    });
    const outcome = await Promise.race([main([], cwd, { ...process.env, BDD_WORKERS: "1", [IDLE_SETTING]: "1" }), stillRunning]);
    if (outcome === "still running") {
      for (const pid of descendants(process.pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone already
        }
      }
    }
    assert.equal(outcome, STOPPED_EXIT, `the run was ${outcome === "still running" ? `still running ${GIVE_UP_MS / 1000} seconds on, so the watchdog never stopped it` : `ended with ${outcome}`}`);
    const pid = Number(readFileSync(join(cwd, "started.pid"), "utf8"));
    await waitUntilGone(pid);
  } finally {
    clearTimeout(giveUp);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a run that keeps printing is never stopped, however long past the idle window it runs, and gives its own exit", async () => {
  const cwd = standIn(`let n = 0; const t = setInterval(() => { console.log("tick " + ++n); if (n === 8) { clearInterval(t); process.exitCode = 1; } }, 300);`);
  try {
    assert.equal(await main([], cwd, { ...process.env, BDD_WORKERS: "1", [IDLE_SETTING]: "1" }), 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a run that is quiet for the idle window before its first scenario starts is still loading, and isn't stopped", async () => {
  const cwd = standIn(`setTimeout(() => { process.exitCode = 1; }, 2500);`);
  try {
    assert.equal(await main([], cwd, { ...process.env, BDD_WORKERS: "1", [IDLE_SETTING]: "1" }), 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
