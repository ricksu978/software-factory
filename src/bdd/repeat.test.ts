import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exactName, main, notes, parseRepeatArgs, repeat, runArgs, type RunResult } from "./repeat.ts";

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

// #874: the caller's environment, process.env in the script, can change while the runs go on.
test("a run gets the environment main was called with, whatever changes in it after that", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repeat-env-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "repeat-env", private: true, type: "module" }));
    symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"), "dir");
    mkdirSync(join(dir, "features", "steps"), { recursive: true });
    writeFileSync(join(dir, "features", "a.feature"), "Feature: A\n\n  Scenario: A\n    Given it notes its environment\n");
    writeFileSync(join(dir, "features", "steps", "a.steps.ts"), `import { Given } from "@cucumber/cucumber";
import { writeFileSync } from "node:fs";
Given("it notes its environment", () => {
  const { PATH, REPEAT_CHANGED, REPEAT_REMOVED, REPEAT_SET } = process.env;
  writeFileSync("seen.json", JSON.stringify({ PATH, REPEAT_CHANGED, REPEAT_REMOVED, REPEAT_SET }));
});
`);
    const env: NodeJS.ProcessEnv = { ...process.env, BDD_REPEAT_CWD: dir, REPEAT_CHANGED: "as started", REPEAT_REMOVED: "as started" };
    const path = env.PATH;
    const ended = main(["--times", "1", "--name", "A"], process.cwd(), env);
    // main is still counting the scenarios, so no run has started yet.
    env.PATH = `/fake-npm:${path}`;
    env.REPEAT_CHANGED = "changed";
    env.REPEAT_SET = "leaked";
    delete env.REPEAT_REMOVED;
    assert.equal(await ended, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "seen.json"), "utf8")), { PATH: path, REPEAT_CHANGED: "as started", REPEAT_REMOVED: "as started" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
