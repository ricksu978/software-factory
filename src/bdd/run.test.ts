import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cucumberArgs, DEFAULT_WORKERS, main, workerCount } from "./run.ts";
import { running } from "./scenario-processes.ts";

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
const child = spawn(process.execPath, ["-e", "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {}); setInterval(() => {}, 60000)"], { detached: true, stdio: "ignore" });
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
    assert.ok(!running(pid), `the process ${pid} the run started is still running`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
