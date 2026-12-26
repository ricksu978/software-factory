import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { checkGitProcessLimit, countedGitProcesses, gitStandInScript, parseGitLog, type GitStart } from "./git-processes.ts";

const line = (at: number, left: string, scenario: string, ...args: string[]) => [String(at), left, scenario, "/tmp/r/work", ...args].join("\x1f");
const start = (at: number, scenario: string | null, ...args: string[]): GitStart => ({ at, leftRunningBy: null, scenario, cwd: "/tmp/r/work", args });
const window = { scenario: "Green once", start: 100, end: 200 };

test("a log line gives the time, the left-running marker, the scenario the process came from and its arguments", () => {
  const text = `${line(150, "", "Green once", "status", "--short")}\n${line(160, "Leaves git running", "Leaves git running", "--version")}\n`;
  assert.deepEqual(parseGitLog(text), [
    { at: 150, leftRunningBy: null, scenario: "Green once", cwd: "/tmp/r/work", args: ["status", "--short"] },
    { at: 160, leftRunningBy: "Leaves git running", scenario: "Leaves git running", cwd: "/tmp/r/work", args: ["--version"] },
  ]);
});

test("a log line with no directory reads as a null cwd", () => {
  assert.equal(parseGitLog([String(150), "", "A", "", "status"].join("\x1f"))[0].cwd, null);
});

test("an argument with spaces in it stays one argument", () => {
  assert.deepEqual(parseGitLog(line(150, "", "A", "commit", "-m", "two words"))[0].args, ["commit", "-m", "two words"]);
});

test("a git process that another scenario's process started isn't counted, even within the window", () => {
  const starts = [start(120, "Green once", "status"), start(130, "Leaves git running", "--version"), start(140, "Green once", "push")];
  assert.deepEqual(countedGitProcesses(starts, window).map((s) => s.args[0]), ["status", "push"]);
});

test("a git process outside the window isn't counted, even the scenario's own", () => {
  const starts = [start(99, "Green once", "a"), start(100, "Green once", "b"), start(200, "Green once", "c"), start(201, "Green once", "d")];
  assert.deepEqual(countedGitProcesses(starts, window).map((s) => s.args[0]), ["b", "c"]);
});

test("a git process whose scenario wasn't passed on, such as one a cleaned environment started, is counted within the window", () => {
  assert.equal(countedGitProcesses([start(150, null, "status")], window).length, 1);
});

test("counting the same starts in any order gives them in the order they started", () => {
  const starts = [start(150, "Green once", "b"), start(120, "Green once", "a")];
  assert.deepEqual(countedGitProcesses(starts, window).map((s) => s.args[0]), ["a", "b"]);
});

test("a count within its limit passes", () => {
  assert.doesNotThrow(() => checkGitProcessLimit("A", [start(1, "A", "status")], 1));
});

test("a count one over its limit fails, saying the count and the limit and listing each process with its arguments", () => {
  const counted = [start(1, "A", "status", "--short"), start(2, "A", "commit", "--allow-empty", "-m", "two words")];
  assert.throws(
    () => checkGitProcessLimit("A", counted, 1),
    (e: Error) => {
      assert.match(e.message, /"A" counted 2 git processes, more than its limit of 1/);
      const listed = e.message.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("git "));
      assert.deepEqual(listed, ["git status --short", 'git commit --allow-empty -m "two words"']);
      return true;
    },
  );
});

test("the failure message names the directory each counted process ran in, on the line after it", () => {
  const counted = [start(1, "A", "status"), { ...start(2, "A", "push"), cwd: null }];
  assert.throws(
    () => checkGitProcessLimit("A", counted, 1),
    (e: Error) => {
      assert.deepEqual(e.message.split("\n").slice(1), ["  git status", "    in /tmp/r/work", "  git push", "    in a directory the log doesn't give"]);
      return true;
    },
  );
});

// #1232: the stand-in reads the milliseconds from %N, since uutils' date drops the leading zeros of %3N. A stub date
// answers both, so the test gives the same result on any machine, whatever its own date does.
test("the stand-in git logs the millisecond cut from %N, not the one %3N gives, then runs the real git", () => {
  const dir = mkdtempSync(join(tmpdir(), "git-stand-in-test-"));
  try {
    const stub = join(dir, "date");
    writeFileSync(stub, '#!/bin/sh\ncase "$1" in\n  +%s%N) echo 1766700000004215140 ;;\n  +%s%3N) echo 1766700000421 ;;\n  *) exit 1 ;;\nesac\n');
    chmodSync(stub, 0o755);
    const real = join(dir, "real-git");
    writeFileSync(real, '#!/bin/sh\nprintf \'ran %s\\n\' "$*"\n');
    chmodSync(real, 0o755);
    const standIn = join(dir, "git");
    writeFileSync(standIn, gitStandInScript(real));
    chmodSync(standIn, 0o755);
    const log = join(dir, "git.log");
    writeFileSync(log, "");
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`, PBI1136_GIT_LOG: log, PBI1136_SCENARIO: "Green once", PBI1232_LEFT_RUNNING: "" };
    const out = execFileSync(standIn, ["commit", "-m", "two words"], { cwd: dir, env, encoding: "utf8" });
    assert.equal(out, "ran commit -m two words\n");
    assert.deepEqual(parseGitLog(readFileSync(log, "utf8")), [
      { at: 1766700000004, leftRunningBy: null, scenario: "Green once", cwd: realpathSync(dir), args: ["commit", "-m", "two words"] },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
