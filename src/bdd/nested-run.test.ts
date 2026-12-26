// The shared nested-run helper (#681): the arguments it gives cucumber-js, and its coordinator time limit (#695).
// Each time-limit test runs a small stand-in for cucumber-js: a script whose main
// thread starts worker threads, as cucumber-js's coordinator does with --parallel, and then ends, or keeps running.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { DEFAULT_COORDINATOR_MS, NESTED_RUN_LIMITS, nestedArgs, nestedRun, nestedRunToEnd, NestedRunUnfinished, SUITE_RUN_CAP_MS, suiteRunMs, WITHOUT_HELPER } from "./nested-run.ts";
import { DEFAULT_IDLE_SECONDS, IDLE_SETTING } from "./watchdog.ts";
import { running } from "./scenario-processes.ts";
import { REGISTRY_ENV } from "../store/test-db-registry.ts";

const scratch = mkdtempSync(join(tmpdir(), "nested-run-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  NESTED_RUN_LIMITS.coordinatorMs = DEFAULT_COORDINATOR_MS;
});

/**
 * A stand-in coordinator: it starts `workers` worker threads that each run `workerMs`, and once they've all exited it
 * ends after `afterMs`, or never with "never". With `child`, it first starts a process of its own that sleeps for good,
 * and prints that process's pid.
 */
function coordinator(o: { workers: number; workerMs: number; afterMs: number | "never"; child?: boolean }): string {
  const file = join(scratch, `bin-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    file,
    `
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
${o.child ? `const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" }); console.log("child " + c.pid);` : ""}
let left = ${o.workers};
for (let i = 0; i < ${o.workers}; i++) {
  const w = new Worker("setTimeout(() => {}, ${o.workerMs})", { eval: true });
  w.on("exit", () => {
    if (--left > 0) return;
    ${o.afterMs === "never" ? "setInterval(() => {}, 60000);" : `setTimeout(() => process.exit(0), ${o.afterMs});`}
  });
}
`,
  );
  return file;
}

/** A nested run of the stand-in `bin` over `files`, outside the suite's nested-run slots. */
const run = (bin: string, files: string[], tags?: string) =>
  nestedRun({ bin, cwd: scratch, paths: files, args: tags ? ["--tags", tags] : [], env: process.env, slot: false });

test("a coordinator that ends within the time limit once its workers have exited isn't killed", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 1_000;
  const r = await run(coordinator({ workers: 2, workerMs: 50, afterMs: 200 }), ["a.feature"]);
  assert.equal(r.status, 0);
  assert.equal(r.signal, null);
});

test("workers that run past the time limit aren't cut short", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 200;
  const r = await run(coordinator({ workers: 1, workerMs: 800, afterMs: 0 }), ["a.feature"]);
  assert.equal(r.status, 0);
});

test("a coordinator still running past the time limit after its workers have exited is killed, and the run named", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 300;
  const began = Date.now();
  const error = await run(coordinator({ workers: 2, workerMs: 50, afterMs: "never" }), ["one.feature", "two.feature"], "not @local").then(
    () => assert.fail("nestedRun returned"),
    (e: unknown) => e,
  );
  assert.ok(error instanceof NestedRunUnfinished, String(error));
  assert.ok(Date.now() - began >= 300);
  assert.match(error.message, /one\.feature/);
  assert.match(error.message, /two\.feature/);
  assert.match(error.message, /not @local/);
  assert.match(error.message, /didn't finish/);
  assert.match(error.message, /workers had all exited and its coordinator was still running after 0\.3 seconds/);
  assert.equal(error.result.signal, "SIGKILL");
});

test("the processes the coordinator started are killed with it", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 200;
  const error = (await run(coordinator({ workers: 1, workerMs: 50, afterMs: "never", child: true }), ["a.feature"]).catch((e: unknown) => e)) as NestedRunUnfinished;
  assert.ok(error instanceof NestedRunUnfinished, String(error));
  const pid = Number(/child (\d+)/.exec(error.result.out)?.[1]);
  assert.ok(pid > 0, error.result.out);
  for (let i = 0; i < 40 && running(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(running(pid), false, `the coordinator's child ${pid} is still running`);
});

/** A stand-in whose own body is `source`, written to a file of its own. */
function stand(source: string): string {
  const file = join(scratch, `bin-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, source);
  return file;
}

test("a worker's exit is seen even when cucumber-js's own exit listener, added first, blocks the coordinator", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 300;
  const bin = stand(`
import { Worker } from "node:worker_threads";
new Worker("", { eval: true }).on("exit", () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });
`);
  const error = await nestedRun({ bin, cwd: scratch, paths: ["a.feature"], slot: false, timeoutMs: 15_000 }).catch((e: unknown) => e);
  assert.ok(error instanceof NestedRunUnfinished, String(error));
  // The coordinator time limit ended the run, not the run's own: its message says the workers had all exited.
  assert.match(error.message, /its workers had all exited and its coordinator was still running/, "the run lasted until its own time limit");
});

test("a coordinator that has exited isn't reported as still running while a process it left holds its output", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 300;
  const bin = stand(`
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
spawn("sleep", ["2"], { stdio: ["ignore", "inherit", "inherit"], detached: process.platform !== "win32" }).unref();
new Worker("", { eval: true }).on("exit", () => setImmediate(() => process.exit(0)));
`);
  const r = await nestedRun({ bin, cwd: scratch, paths: ["a.feature"], slot: false });
  assert.equal(r.status, 0);
});

test("worker threads that block never start the coordinator time limit; the run's own limit stops it, and its failure names it", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 100;
  const bin = stand(`
import { Worker } from "node:worker_threads";
for (let i = 0; i < 2; i++) new Worker("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)", { eval: true });
`);
  const options = { bin, cwd: scratch, paths: ["b.feature"], args: ["--tags", "not @local"], slot: false, timeoutMs: 800 };
  const error = await nestedRunToEnd(options).then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof NestedRunUnfinished, `the run that was stopped at its time limit didn't fail: ${String(error)}`);
  assert.equal(error.result.stopped, true);
  assert.match(error.message, /the nested cucumber run of b\.feature with --tags "not @local" didn't finish: it was still running after 0\.8 seconds/);
});

test("a suite run's time limit stays a minute under the watchdog's idle window, and under 25 minutes", () => {
  assert.equal(suiteRunMs({}), DEFAULT_IDLE_SECONDS * 1_000 - 60_000);
  assert.ok(suiteRunMs({}) < DEFAULT_IDLE_SECONDS * 1_000);
  for (const seconds of [5, 60, 300, 600, 1_200, 3_600]) {
    const ms = suiteRunMs({ [IDLE_SETTING]: String(seconds) });
    assert.ok(ms > 0 && ms < seconds * 1_000, `${ms} ms isn't under an idle window of ${seconds} seconds`);
    assert.ok(ms <= SUITE_RUN_CAP_MS && SUITE_RUN_CAP_MS < 30 * 60_000, `${ms} ms is over 25 minutes`);
  }
});

test("a nested run that ends within its time limit is given back by nestedRunToEnd", async () => {
  const bin = join(scratch, "quick.mjs");
  writeFileSync(bin, "process.exit(0);");
  const r = await nestedRunToEnd({ bin, cwd: scratch, paths: ["a.feature"], slot: false, timeoutMs: 15_000 });
  assert.equal(r.stopped, false);
  assert.equal(r.status, 0);
});

test("a coordinator that starts no worker has no time limit", async () => {
  NESTED_RUN_LIMITS.coordinatorMs = 100;
  const r = await run(coordinator({ workers: 0, workerMs: 0, afterMs: 0 }), ["a.feature"]);
  // With no worker, nothing ends the stand-in but its own event loop running dry.
  assert.equal(r.status, 0);
});

test("a nested run records its test servers in a registry of its own inside the run's, removed once it ends", async () => {
  const outer = mkdtempSync(join(scratch, "registry-"));
  const bin = join(scratch, "registry.mjs");
  writeFileSync(bin, `console.log("registry " + process.env.${REGISTRY_ENV});`);
  const r = await nestedRun({ bin, cwd: scratch, paths: ["a.feature"], env: { ...process.env, [REGISTRY_ENV]: outer }, slot: false });
  const nested = /registry (\S+)/.exec(r.out)?.[1] ?? "";
  assert.ok(nested.startsWith(`${outer}/`), r.out);
  assert.equal(existsSync(nested), false);
});

test("a nested run loads features/support and the chosen step files, in one worker, with its report in the file given", () => {
  const args = nestedArgs({ cwd: "/repo", paths: ["features/a.feature"], args: ["--name", "^A$"] }, ["features/steps/a.steps.ts"], "/tmp/r.ndjson");
  assert.deepEqual(args, [
    "--import", "features/support/**/*.ts",
    "--import", "features/steps/a.steps.ts",
    "--format", "message:/tmp/r.ndjson",
    "--format", "progress",
    "--parallel", "1",
    "--force-exit",
    "--name", "^A$",
    "features/a.feature",
  ]);
});

test("a caller's own --parallel and stdout --format win, and its further imports are loaded", () => {
  const args = nestedArgs({ cwd: "/repo", paths: [], args: ["--parallel", "2", "--format", "summary"], imports: ["/tmp/practice.steps.mjs"] }, [], "/tmp/r.ndjson");
  assert.deepEqual(args, [
    "--import", "features/support/**/*.ts",
    "--import", "/tmp/practice.steps.mjs",
    "--format", "message:/tmp/r.ndjson",
    "--force-exit",
    "--parallel", "2", "--format", "summary",
  ]);
});

test("every place the helper's list names is a step file, with a reason", () => {
  for (const w of WITHOUT_HELPER) {
    assert.match(w.file, /^features\/steps\/[\w.-]+\.ts$/);
    assert.ok(w.reason.split(/\s+/).length >= 5, `${w.file} gives no reason`);
  }
});
