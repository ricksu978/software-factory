// Step definitions for features/pbi-1409-tests-start-no-detached-program-on-windows.feature.
//
// "The detached-start unit test runs over" a repo: `detachedStarts` from src/bdd/detached-start.ts, the check that unit
// test makes, reads that repo. The scratch repo is a temp directory holding only the files the scenario gives. An error
// the check throws is kept, and the `Then` steps fail on it, since a check that broke neither passed nor failed.
// - "Its failure names only these places": the findings are those files and lines, no more and no fewer, and the
//   failure's text names the same places, each as `<file>:<line>`.
//
// The `sh()` scenarios run `sh` from src/cell/engine.ts on real processes. Each process writes its pid to a file, the one
// that ignores SIGTERM only once it does ignore it.
// - "The command's time limit passes once ... running": no real time limit is waited for, so nothing hangs on how fast
//   the processes start. The step keeps the callback `sh` gives setTimeout for the limit, and calls it once every pid is
//   written and every process runs.
// - "Left running": the process is in `/proc` with the start time it had, and isn't a zombie. Each wait for one to go
//   gives up after 60 seconds, far past the grace `sh` leaves between SIGTERM and SIGKILL.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detachedStarts, type DetachedStartResult } from "../../src/bdd/detached-start.ts";
import { running, startTime } from "../../src/bdd/scenario-processes.ts";
import { sh } from "../../src/cell/engine.ts";
import { waitFor, waitForSettled } from "../../src/testing/wait.ts";

type Table = { hashes(): Record<string, string>[] };
type Proc = { name: string; pid: number; started: string };
type Ctx = {
  dirs: string[];
  scratch?: string;
  result?: DetachedStartResult;
  error?: unknown;
  command?: { text: string; cwd: string; names: string[] };
  procs: Proc[];
  ran?: ReturnType<typeof sh>;
};

const worlds = new WeakMap<object, Ctx>();
function mine(world: object): Ctx {
  let c = worlds.get(world);
  if (!c) worlds.set(world, (c = { dirs: [], procs: [] }));
  return c;
}

function tempDir(c: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "pbi-1409-"));
  c.dirs.push(dir);
  return dir;
}

const alive = (p: Proc) => running(p.pid) && startTime(p.pid) === p.started;

After({ tags: "@pbi-1409" }, function () {
  const c = mine(this);
  for (const p of c.procs) {
    try {
      if (alive(p)) process.kill(p.pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  for (const dir of c.dirs) rmSync(dir, { recursive: true, force: true });
});

// ---- the detached-start unit test ----

Given(/^(?:a scratch repo whose|the scratch repo's) (?:step )?file "([^"]+)" reads:$/, function (path: string, text: string) {
  const c = mine(this);
  const file = join((c.scratch ??= tempDir(c)), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${text}\n`);
});

function runOver(c: Ctx, root: string): void {
  try {
    c.result = detachedStarts(root);
  } catch (e) {
    c.error = e;
  }
}

When(/^the detached-start unit test runs over the scratch repo$/, function () {
  const c = mine(this);
  assert.ok(c.scratch, "the scenario gave no scratch repo");
  runOver(c, c.scratch);
});

When(/^the detached-start unit test runs over this repo$/, function () {
  runOver(mine(this), process.cwd());
});

function result(c: Ctx): DetachedStartResult {
  assert.ok(c.result, `the detached-start unit test gave no result: ${String(c.error)}`);
  return c.result;
}

Then(/^the detached-start unit test (fails|passes)$/, function (what: string) {
  const r = result(mine(this));
  assert.equal(r.ok, what === "passes", `the detached-start unit test ${r.ok ? "passed" : "failed"}:\n${r.report}`);
});

Then(/^its failure names only these places:$/, function (table: Table) {
  const r = result(mine(this));
  const want = table.hashes().map((h) => `${h.file}:${h.line}`).sort();
  assert.deepEqual(r.findings.map((f) => `${f.file}:${f.line}`).sort(), want);
  const named = new Set(r.report.match(/(?:src|features)\/[\w./-]+\.(?:ts|mjs|js):\d+/g));
  assert.deepEqual([...named].sort(), want, `the failure's text doesn't name those places and no others:\n${r.report}`);
});

// ---- sh() at its time limit ----

const unit = { timeout: 5 * 60_000 };
/** The limit `sh` is given, which no other timer it sets shares, and which never passes on the real clock here. */
const LIMIT_MS = 47 * 60_000;

/** Skips the scenario on Windows, where the pid Git Bash gives as `$$` isn't Windows' own, so nothing here could end it. */
function command(world: object, text: string, names: string[]): "skipped" | undefined {
  if (process.platform === "win32") return "skipped";
  const c = mine(world);
  c.command = { text, cwd: tempDir(c), names };
}

Given(/^a command for `sh\(\)` on Linux that starts another process and waits for it$/, function () {
  return command(this, `sh -c 'echo $$ > child; exec sleep 600' & echo $$ > command; wait`, ["command", "child"]);
});

Given(/^a command for `sh\(\)` on Linux that starts a process in the background, which starts another of its own$/, function () {
  return command(this, `sh -c 'sleep 600 & echo $! > grandchild; echo $$ > child; wait' & echo $$ > command; exec sleep 600`, ["command", "child", "grandchild"]);
});

Given(/^a command for `sh\(\)` on Linux that starts a process which ignores SIGTERM$/, function () {
  return command(this, `sh -c 'trap "" TERM; echo $$ > child; exec sleep 600' & echo $$ > command; wait`, ["command", "child"]);
});

/** Starts `sh` on the command, and gives what makes its time limit pass. */
function startSh(c: Ctx): () => void {
  const { text, cwd } = c.command!;
  const real = globalThis.setTimeout;
  let limit: (() => void) | undefined;
  // sh sets its limit's timer before it returns, so setTimeout is watched for this one call only.
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === LIMIT_MS) limit = fn;
    return (real as (...a: unknown[]) => unknown)(fn, ms, ...args);
  }) as unknown as typeof setTimeout;
  try {
    c.ran = sh(text, cwd, LIMIT_MS);
  } finally {
    globalThis.setTimeout = real;
  }
  assert.ok(limit, "sh() set no timer for its time limit");
  return limit;
}

/** The pid a process wrote, once its whole line is there. */
function pidIn(file: string): number | undefined {
  try {
    const text = readFileSync(file, "utf8");
    return text.endsWith("\n") ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}

When(/^the command's time limit passes once (?:both|all of them) are running$/, unit, async function () {
  const c = mine(this);
  const passLimit = startSh(c);
  for (const name of c.command!.names) {
    const file = join(c.command!.cwd, name);
    await waitFor(`the ${name} has written its pid`, () => pidIn(file) !== undefined);
    const pid = pidIn(file)!;
    const started = startTime(pid);
    assert.ok(started, `the ${name} (${pid}) ended before the time limit passed: it has no start time to read`);
    c.procs.push({ name, pid, started });
  }
  for (const p of c.procs) assert.ok(alive(p), `the ${p.name} (${p.pid}) ended before the time limit passed`);
  passLimit();
});

Then(/^`sh\(\)` answers that it stopped the command$/, unit, async function () {
  const c = mine(this);
  await waitForSettled("sh() answers", c.ran);
  const r = await c.ran!;
  assert.equal(r.stopped, true);
  assert.notEqual(r.code, 0);
});

Then(/^neither the command nor (?:the process it started|any process under it) is left running$/, unit, async function () {
  for (const p of mine(this).procs) await waitFor(`the ${p.name} (${p.pid}) is gone`, () => !alive(p));
});
