// Step definitions for features/pbi-511-start-on-port-reads-output-after-exit.feature.
//
// "The start step" is startOnPort in src/bdd/start-on-port.ts, the start step PBI 418's BFF and PBI 466's egress proxy
// share. "The server" is a fake process the scenario controls through startOnPort's `start`: on each try, by when it
// was started, the fake writes what the scenario says, exits, and says it listens on its port, each at the moment the
// scenario sets. Nothing listens on a real port; `answers` answers for a port only while the fake started there says
// it listens on it and is still running.
// The fake's exit (exited()) and its output (output()) reach the start step separately, as a child process's "exit"
// and its streams' data do. The fake says all of its output has arrived (outputComplete()) only once it has exited and
// its last piece of output has arrived, as a child process's "close" does.
// The @ac-3 scenarios run the start step's unit tests, src/bdd/start-on-port.test.ts as it is in the working tree,
// with node --test in a scratch directory beside either the start step from a commit or the working tree's. A unit
// test "drives a server whose exit reaches the start step before its output" when its name says the server (or
// program, or process) exits before its output, such as "a program that exits before its output arrives ...".
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOnPort, type Started } from "../../src/bdd/start-on-port.ts";

/** One piece of output: what it says, which stream, and how long after the try starts it reaches the start step. */
type Piece = { text: string; at: number; stream: "out" | "err" };
/** How the server behaves on one try. */
type Plan = { pieces: Piece[]; exitAt?: number; listen: boolean };

type Fake = Started & { port: number };

type Ctx = {
  /** The plan for the try with each index, the first try 0; tries past the end use `rest`. */
  plans: Plan[];
  rest?: Plan;
  tries?: number;
  ports: number[];
  starts: number[];
  result?: { port: number; started: Fake };
  units?: { tests: { name: string; ok: boolean }[]; output: string };
};

function ctx(world: object): Ctx {
  const w = world as { pbi511?: Ctx };
  w.pbi511 ??= { plans: [], ports: [], starts: [] };
  return w.pbi511;
}

const EXIT_AT = 20;
const LATE = 200;

function plan(c: Ctx, i: number): Plan {
  c.plans[i] ??= { pieces: [], listen: false };
  return c.plans[i];
}

/** The plan for try i, or the plan every try past the planned ones follows. */
const planFor = (c: Ctx, i: number): Plan | undefined => c.plans[i] ?? c.rest;

function exitWriting(p: Plan, texts: string[]): void {
  p.exitAt = EXIT_AT;
  // Until a later step says when, the output arrives before the exit, as it does with a well-behaved process.
  p.pieces = texts.map((text, n) => ({ text, at: 5 + n, stream: "out" }));
}

/** Starts the fake server for try `i` on `port`. */
function fake(c: Ctx, i: number, port: number): Fake {
  const p = planFor(c, i) ?? { pieces: [], listen: false };
  const t0 = Date.now();
  const since = () => Date.now() - t0;
  const exited = () => p.exitAt !== undefined && since() >= p.exitAt;
  const arrived = () => [...p.pieces].sort((a, b) => a.at - b.at).filter((x) => since() >= x.at);
  const last = Math.max(p.exitAt ?? Infinity, ...p.pieces.map((x) => x.at));
  return {
    port,
    output: () => arrived().map((x) => x.text).join(""),
    exited,
    outputComplete: () => exited() && since() >= last,
    listeningOn: () => (p.listen && !exited() ? port : undefined),
  };
}

async function run(c: Ctx): Promise<Error | null> {
  let next = 31_000 + Math.floor(Math.random() * 1000) * 10;
  const live = new Map<number, Fake>();
  try {
    c.result = await startOnPort<Fake>({
      name: "the server",
      wait: 3_000,
      poll: 5,
      ...(c.tries !== undefined ? { tries: c.tries } : {}),
      pick: async () => {
        const port = ++next;
        c.ports.push(port);
        return port;
      },
      start: (port) => {
        const f = fake(c, c.starts.length, port);
        c.starts.push(port);
        live.set(port, f);
        return f;
      },
      answers: async (port) => {
        const f = live.get(port);
        return !!f && f.listeningOn() === port && !f.exited();
      },
    });
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

// ---- Givens: what the server writes, and whether it exits or listens ----

Given("the server will exit on the first port it is given, writing {string}", function (text: string) {
  exitWriting(plan(ctx(this), 0), [text]);
});

Given("the server will exit on the first port it is given, writing {string} and then {string}", function (a: string, b: string) {
  exitWriting(plan(ctx(this), 0), [a, b]);
});

Given("the server will exit on each of the first {int} ports it is given, writing {string}", function (n: number, text: string) {
  const c = ctx(this);
  for (let i = 0; i < n; i++) exitWriting(plan(c, i), [text]);
});

Given("the server will exit on every port it is given, writing {string}", function (text: string) {
  const c = ctx(this);
  c.rest = { pieces: [], listen: false };
  exitWriting(c.rest, [text]);
});

Given(
  "the server will exit on the first port it is given, writing {string} to its output and {string} to its error output",
  function (out: string, err: string) {
    const p = plan(ctx(this), 0);
    exitWriting(p, [out, err]);
    p.pieces[1]!.stream = "err";
  },
);

Given("the server will write {string} and then exit on the first port it is given, writing {string}", function (a: string, b: string) {
  exitWriting(plan(ctx(this), 0), [a, b]);
});

Given("the server will listen on the second port it is given", function () {
  plan(ctx(this), 1).listen = true;
});

Given("the server will listen on the third port it is given", function () {
  plan(ctx(this), 2).listen = true;
});

Given("the start step tries {int} ports at most", function (n: number) {
  ctx(this).tries = n;
});

// ---- Givens: when the exit and the output reach the start step ----

function exitFirst(p: Plan | undefined, gap: number): void {
  assert.ok(p?.exitAt !== undefined, "no earlier step says the server exits");
  p.pieces.forEach((x) => (x.at = p.exitAt! + gap));
}

Given("the start step will see the server's exit {int} milliseconds before the server's output reaches it", function (ms: number) {
  exitFirst(ctx(this).plans[0], ms);
});

Given("the start step will see the server's exit before either piece of the server's output reaches it", function () {
  const p = ctx(this).plans[0];
  assert.ok(p?.exitAt !== undefined && p.pieces.length === 2, "no earlier step says the server exits writing two pieces");
  p.pieces[0]!.at = p.exitAt + LATE / 2;
  p.pieces[1]!.at = p.exitAt + LATE;
});

Given("the start step will see each of those exits {int} milliseconds before that try's output reaches it", function (ms: number) {
  const c = ctx(this);
  assert.ok(c.plans.length > 0, "no earlier step says the server exits");
  for (const p of c.plans) if (p.exitAt !== undefined) exitFirst(p, ms);
});

Given("the start step will see each exit {int} milliseconds before that try's output reaches it", function (ms: number) {
  const c = ctx(this);
  assert.ok(c.rest, "no earlier step says the server exits on every port");
  exitFirst(c.rest, ms);
});

Given("the start step will see the server's exit before either output reaches it, the error output last", function () {
  const p = ctx(this).plans[0];
  assert.ok(p?.exitAt !== undefined && p.pieces.length === 2, "no earlier step says the server exits writing to both outputs");
  const out = p.pieces.find((x) => x.stream === "out")!;
  const err = p.pieces.find((x) => x.stream === "err")!;
  out.at = p.exitAt + LATE / 2;
  err.at = p.exitAt + LATE;
});

Given(
  "the start step will see {string} before the server's exit, and {string} {int} milliseconds after it",
  function (before: string, after: string, ms: number) {
    const p = ctx(this).plans[0];
    assert.ok(p?.exitAt !== undefined, "no earlier step says the server exits");
    const a = p.pieces.find((x) => x.text === before);
    const b = p.pieces.find((x) => x.text === after);
    assert.ok(a && b, `the server isn't set to write ${JSON.stringify(before)} and ${JSON.stringify(after)}`);
    a.at = 5;
    b.at = p.exitAt + ms;
  },
);

Given("the start step will see the server's output before the server's exit", function () {
  const p = ctx(this).plans[0];
  assert.ok(p?.exitAt !== undefined, "no earlier step says the server exits");
  p.pieces.forEach((x, n) => (x.at = 5 + n));
});

// ---- When and Thens for the start step ----

When("the start step starts the server", async function () {
  const c = ctx(this);
  const w = this as { startStep?: { start?: Error | null; others: unknown[] } };
  w.startStep ??= { others: [] };
  w.startStep.start = await run(c);
});

function failure(world: object): Error {
  const e = (world as { startStep?: { start?: Error | null } }).startStep?.start;
  assert.ok(e !== undefined, "the start step never ran");
  assert.ok(e, "the start step passed");
  return e;
}

Then("the start step started the server twice", function () {
  const c = ctx(this);
  assert.equal(c.starts.length, 2, `the start step started the server on ports ${c.starts.join(", ")}`);
});

Then("the start step started the server {int} times", function (n: number) {
  const c = ctx(this);
  assert.equal(c.starts.length, n, `the start step started the server on ports ${c.starts.join(", ")}`);
});

Then("the start step started the server only once", function () {
  const c = ctx(this);
  assert.equal(c.starts.length, 1, `the start step started the server on ports ${c.starts.join(", ")}`);
});

function upOn(world: object, nth: number): void {
  const c = ctx(world);
  const want = c.starts[nth - 1];
  assert.ok(want !== undefined, `the start step gave the server only ${c.starts.length} port(s): ${c.starts.join(", ")}`);
  assert.ok(c.result, "the start step didn't bring the server up");
  assert.equal(c.result.port, want, `the server is up on port ${c.result.port}, not the port it was given on try ${nth}`);
  assert.equal(c.result.started.port, want, "the start step gave back a server it started on another port");
  assert.ok(!c.result.started.exited(), "the server the start step gave back has exited");
}

Then("the server is up on the second port it was given", function () {
  upOn(this, 2);
});

Then("the server is up on the third port it was given", function () {
  upOn(this, 3);
});

Then("the failure says every port it tried was taken", function () {
  const e = failure(this);
  assert.match(e.message, /found every port it tried taken/, `the failure doesn't say every port was taken: ${e.message}`);
});

Then("the failure names each of the {int} ports the server was given", function (n: number) {
  const c = ctx(this);
  const e = failure(this);
  assert.equal(c.starts.length, n, `the server was given ${c.starts.length} ports: ${c.starts.join(", ")}`);
  for (const port of c.starts) assert.ok(e.message.includes(String(port)), `the failure doesn't name port ${port}: ${e.message}`);
});

Then("the failure says the server exited before it answered", function () {
  const e = failure(this);
  assert.match(e.message, /the server exited before it answered/, `the failure doesn't say the server exited: ${e.message}`);
});

Then("the failure carries {string}", function (text: string) {
  const e = failure(this);
  assert.ok(e.message.includes(text), `the failure doesn't carry ${JSON.stringify(text)}: ${e.message}`);
});

// ---- @ac-3: the start step's unit tests ----

const STEP = join("src", "bdd", "start-on-port.ts");
const TESTS = join("src", "bdd", "start-on-port.test.ts");

/** A unit test whose name says its server exits before its output arrives. */
const EXITS_FIRST = /\b(exits?|exit arrives|exit reaches)\b.*\bbefore\b.*\boutput\b/i;

/** Runs the working tree's unit tests beside `step`, the start step's source, and reads each top test's result. */
function runUnits(step: string): Ctx["units"] {
  const dir = mkdtempSync(join(tmpdir(), "pbi-511-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(dir, "start-on-port.ts"), step);
    writeFileSync(join(dir, "start-on-port.test.ts"), readFileSync(TESTS, "utf8"));
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "start-on-port.test.ts"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 120_000,
    });
    const output = `${r.stdout}${r.stderr}`;
    const tests: { name: string; ok: boolean }[] = [];
    for (const m of output.matchAll(/^\s*(not ok|ok) \d+ - (.+?)(?: # .*)?$/gm)) tests.push({ ok: m[1] === "ok", name: m[2]!.trim() });
    assert.ok(tests.length > 0, `node --test reported no unit tests: ${output}`);
    return { tests, output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

Given("the start step's unit tests as they are on the item's branch", function () {
  const src = readFileSync(TESTS, "utf8");
  assert.match(src, /startOnPort/, `${TESTS} doesn't test startOnPort`);
});

When("those unit tests run against the start step as it was at commit {string}", { timeout: 180_000 }, function (sha: string) {
  const r = spawnSync("git", ["show", `${sha}:${STEP.split("\\").join("/")}`], { encoding: "utf8" });
  assert.equal(r.status, 0, `git couldn't show ${STEP} at ${sha}: ${r.stderr}`);
  ctx(this).units = runUnits(r.stdout);
});

When("those unit tests run against the start step as it is on the item's branch", { timeout: 180_000 }, function () {
  ctx(this).units = runUnits(readFileSync(STEP, "utf8"));
});

function units(world: object): NonNullable<Ctx["units"]> {
  const u = ctx(world).units;
  assert.ok(u, "the unit tests never ran");
  return u;
}

Then("at least one of those unit tests fails", function () {
  const u = units(this);
  assert.ok(u.tests.some((t) => !t.ok), `every unit test passed: ${u.tests.map((t) => t.name).join("; ")}`);
});

Then("a test that fails is one whose server exits before its output reaches the start step", function () {
  const u = units(this);
  const failed = u.tests.filter((t) => !t.ok).map((t) => t.name);
  assert.ok(
    failed.some((n) => EXITS_FIRST.test(n)),
    `no failing unit test's name says its server exits before its output arrives; these failed: ${failed.join("; ")}`,
  );
});

Then("every one of those unit tests passes", function () {
  const u = units(this);
  const failed = u.tests.filter((t) => !t.ok).map((t) => t.name);
  assert.deepEqual(failed, [], `unit tests failed:\n${u.output}`);
});

Then("one of those unit tests drives a server whose exit reaches the start step before its output does", function () {
  const u = units(this);
  assert.ok(
    u.tests.some((t) => EXITS_FIRST.test(t.name)),
    `no unit test's name says its server exits before its output arrives: ${u.tests.map((t) => t.name).join("; ")}`,
  );
});
