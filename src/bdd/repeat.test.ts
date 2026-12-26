import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { keepProcess, type ProcessReader, running, RUN_PROCESSES } from "./scenario-processes.ts";
import { exactName, notes, parseRepeatArgs, repeat, runArgs, runResult, runScenario, sweepingRun, type RunResult } from "./repeat.ts";

test("--times and --name are read in either order", () => {
  assert.deepEqual(parseRepeatArgs(["--times", "3", "--name", "Counts to three"]), { times: 3, name: "Counts to three" });
  assert.deepEqual(parseRepeatArgs(["--name", "Counts to three", "--times", "3"]), { times: 3, name: "Counts to three" });
  assert.deepEqual(parseRepeatArgs(["--times=3", "--name=Counts to three"]), { times: 3, name: "Counts to three" });
});

for (const times of ["0", "-2", "three", "1.5", "2x", ""]) {
  test(`a run count of ${JSON.stringify(times)} is refused`, () => {
    const r = parseRepeatArgs(["--times", times, "--name", "A"]);
    assert.ok("error" in r);
    assert.match(r.error, /run count must be a whole number above zero/);
  });
}

test("a missing run count is refused", () => {
  const r = parseRepeatArgs(["--name", "A"]);
  assert.ok("error" in r && /run count must be a whole number above zero/.test(r.error));
});

test("a missing or empty name is refused", () => {
  for (const args of [["--times", "2"], ["--times", "2", "--name", ""]]) {
    const r = parseRepeatArgs(args);
    assert.ok("error" in r && /--name/.test(r.error));
  }
});

test("an unknown argument is refused", () => {
  const r = parseRepeatArgs(["--times", "2", "--name", "A", "--fast"]);
  assert.ok("error" in r && /--fast/.test(r.error));
});

test("the name pattern matches the whole name only, its regex characters taken literally", () => {
  const re = new RegExp(exactName("Counts (to) three? $1.50"));
  assert.ok(re.test("Counts (to) three? $1.50"));
  assert.ok(!re.test("Counts (to) three? $1.50 again"));
  assert.ok(!re.test("Counts to three $1.50"));
  assert.ok(!new RegExp(exactName("Counts to three")).test("Counts to thirty three"));
});

const runner = (outcomes: boolean[]) => {
  const calls: number[] = [];
  return {
    calls,
    run: async (i: number): Promise<RunResult> => {
      calls.push(i);
      return { passed: outcomes[i - 1], output: `output of run ${i}\n` };
    },
  };
};

test("every run passing reports n of n and succeeds", async () => {
  const r = runner([true, true, true]);
  const lines: string[] = [];
  const ok = await repeat(3, r.run, (l) => lines.push(l));
  assert.equal(ok, true);
  assert.deepEqual(r.calls, [1, 2, 3]);
  assert.equal(lines.at(-1), "3 of 3 runs passed.");
  assert.ok(!lines.some((l) => /failed/.test(l)));
});

test("failed runs are named with their output, later runs still go ahead, and the count says how many passed", async () => {
  const r = runner([true, false, true, false, true]);
  const lines: string[] = [];
  const ok = await repeat(5, r.run, (l) => lines.push(l));
  assert.equal(ok, false);
  assert.deepEqual(r.calls, [1, 2, 3, 4, 5]);
  const out = lines.join("\n");
  assert.deepEqual([...out.matchAll(/run (\d+) of 5 failed/g)].map((m) => Number(m[1])), [2, 4]);
  assert.match(out, /output of run 2/);
  assert.doesNotMatch(out, /output of run 3/);
  assert.equal(lines.at(-1), "3 of 5 runs passed. Runs 2 and 4 failed.");
});

test("a run selects the scenario by its exact name and exits once cucumber-js has finished, without waiting on idle handles", () => {
  const args = runArgs("Counts to three");
  assert.deepEqual(args.slice(args.indexOf("--name"), args.indexOf("--name") + 2), ["--name", exactName("Counts to three")]);
  assert.ok(args.includes("--force-exit"), JSON.stringify(args));
});

// PBI 571: a passed run's output isn't printed, so what the run says of itself for its report comes through as notes.
test("a passed run's notes follow its line, and a failed run's are in the output printed with it", async () => {
  const outputs = [
    "progress\n....bdd:repeat note: the first worker heard of its lost lock by the end of its lock connection\nmore progress\n",
    "bdd:repeat note: the first worker never heard of its lost lock\nAssertionError: kept running\n",
  ];
  const lines: string[] = [];
  await repeat(2, async (i) => ({ passed: i === 1, output: outputs[i - 1] }), (l) => lines.push(l));
  const out = lines.join("\n");
  assert.equal(lines[0], "run 1 of 2 passed (" + lines[0].split("(")[1]);
  assert.equal(lines[1], "the first worker heard of its lost lock by the end of its lock connection");
  assert.doesNotMatch(out, /progress/);
  assert.match(lines[2], /^run 2 of 2 failed/);
  assert.equal(out.match(/never heard/g)?.length, 1, out);
  assert.equal(notes(outputs[1]).join(), "the first worker never heard of its lost lock");
});

test("a process a run listed and left running is gone once the run settles, and the listing is named to the run only", async () => {
  let pid = 0;
  let seen: string | undefined;
  const { value, left } = await sweepingRun({ KEEP: "yes" }, async (env) => {
    seen = env[RUN_PROCESSES];
    assert.equal(env.KEEP, "yes");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    keepProcess(child, env);
    pid = child.pid!;
    return "done";
  }, { waitMs: 60_000 });
  assert.equal(value, "done");
  assert.deepEqual(left, []);
  assert.ok(seen);
  assert.ok(!running(pid), `process ${pid} still runs`);
});

test("a run that throws still has its listed processes killed, and the error comes back", async () => {
  let pid = 0;
  await assert.rejects(
    sweepingRun({}, async (env) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      keepProcess(child, env);
      pid = child.pid!;
      throw new Error("the run broke");
    }, { waitMs: 60_000 }),
    /the run broke/,
  );
  assert.ok(!running(pid), `process ${pid} still runs`);
});

// The leftover writes `expired` if it lives out its own two minutes, which it does when the sweep waits for the output it
// holds. That is longer than the minute the sweep may wait for the killed leftover to go.
test("a listed process that holds a killed cucumber-js's output open is killed, not waited for, and the output so far is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bdd-repeat-held-output-"));
  const pidFile = join(dir, "pid");
  const expired = join(dir, "expired");
  const leftover = `setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(expired)}, ""); process.exit(); }, 120_000)`;
  const bin = join(dir, "cucumber.mjs");
  writeFileSync(bin, `
import { spawn } from "node:child_process";
import { writeFileSync, writeSync } from "node:fs";
import { keepProcess } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "scenario-processes.ts")).href)};
const child = spawn(process.execPath, ["-e", ${JSON.stringify(leftover)}], { stdio: ["ignore", "inherit", "inherit"] });
keepProcess(child);
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
writeSync(1, "said before the kill\\n");
process.kill(process.pid, "SIGKILL");
`);
  try {
    const r = await runScenario({ cwd: dir, env: process.env, bin }, "Leaves a process", { waitMs: 60_000 });
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(!existsSync(expired), "the sweep waited for the process to end by itself");
    assert.ok(!running(pid), `process ${pid} still runs`);
    assert.deepEqual(r, { passed: false, output: "said before the kill\n" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a process the run didn't list is left running", async () => {
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await sweepingRun({}, async () => undefined);
    assert.ok(running(other.pid!));
  } finally {
    other.kill("SIGKILL");
  }
});

test("a listed process whose start time can't be read is left running and named in what the sweep writes", async () => {
  const unreadable: ProcessReader = { platform: "win32", procStat: () => undefined, windowsStartTime: () => undefined };
  let pid = 0;
  let out = "";
  try {
    const { value, left } = await sweepingRun({}, async (env) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      keepProcess(child, env);
      pid = child.pid!;
      return "done";
    }, { waitMs: 60_000, reader: unreadable, write: (t) => void (out += t) });
    assert.equal(value, "done");
    assert.deepEqual(left, []);
    assert.ok(running(pid), `process ${pid} was killed`);
    assert.match(out, new RegExp(`^bdd:repeat: left process ${pid} running, as its start time couldn't be read`));
  } finally {
    if (pid) process.kill(pid, "SIGKILL");
  }
});

test("a run that leaves a process running fails, naming it, even when its scenario passed", () => {
  const r = runResult({ code: 0, output: "1 scenario (1 passed)" }, [41, 42]);
  assert.equal(r.passed, false);
  assert.match(r.output, /^1 scenario \(1 passed\)\n/);
  assert.match(r.output, /processes 41, 42 .*still running when it gave up on them/);
});

test("a run that leaves nothing running passes or fails as cucumber-js did, its output unchanged", () => {
  assert.deepEqual(runResult({ code: 0, output: "ok" }, []), { passed: true, output: "ok" });
  assert.deepEqual(runResult({ code: 1, output: "no" }, []), { passed: false, output: "no" });
  assert.deepEqual(runResult({ code: null, output: "" }, []), { passed: false, output: "" });
});
