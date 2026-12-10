// Step definitions for features/pbi-517-interrupted-agent-told-no-one-asked-it-to-stop.feature.
//
// The scenarios run on PBI 437's harness (pbi-437.steps.ts): PBI 18's engine with stand-in test runs, a fake `npm`
// whose plan says how long each runs, what it prints and how it ends, and a fake clock. Its Before sets the harness up
// for @pbi-517 too, and its steps set the stand-ins, run the cell and read the stopped run.
//
// What the agent does once it has its stage's brief, this file sets through PBI 437's `override`: it starts its runs
// through the call's `backgroundRun`, as the cell's hook hands them over, then either
//   - waits on a run's log for a line that never comes, until the cell interrupts the call,
//   - reads the run's output file, a tool call it is in the middle of when the cell interrupts the call, or
//   - ends its call on its own, before its run has ended.
// An interrupted call ends as the SDK ends one, with an error result and its session, and its text is the one Claude
// Code gives an interrupt: "[Request interrupted by user]", or "... for tool use]" during a tool call. That is the
// interrupt that looks to the agent like a person stopping it. Every call names its session, so the stage's next call
// resumes it and its prompt, "the next message the agent gets", is what the cell hands over after the wait.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pbi437 } from "./pbi-437.steps.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";

const long = { timeout: 180_000 };

type Stage = "red" | "green";
type Doing = { kind: "log"; cmd: string } | { kind: "read"; file: string } | { kind: "ends" };
/** One attempt's agent and what came of it. */
type Attempt = {
  stage: Stage; cmds: string[]; doing: Doing;
  /** The interrupt signal of the call that started the runs, read once the cell has run. */
  interrupt: AbortSignal | null;
  /** What the agent was in the middle of when the cell interrupted its call: a file it was reading, or null. */
  during: { reading: string | null } | null;
  /** The next message the agent got after its wait, read once the cell has run, or the reason there was none. */
  message: string | null; missing: string | null;
};
/** "one/another Green attempt" of the scenario that compares two attempts. */
type Planned = { doing: "log" | "read"; cmd: string };
type Ctx = { attempt: Attempt | null; both: Planned[]; bothPlan: { cmd: string; minutes: number; exit: number } | null; done: Attempt[] };

const stageOf = (s: string): Stage => (s === "Red" ? "red" : "green");

function mine(world: object): Ctx {
  const w = world as { pbi517?: Ctx };
  w.pbi517 ??= { attempt: null, both: [], bothPlan: null, done: [] };
  return w.pbi517;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

/** The scenario's one attempt, made when a step first names it. */
function attempt(world: object, stage: Stage): Attempt {
  const x = mine(world);
  x.attempt ??= { stage, cmds: [], doing: { kind: "log", cmd: "" }, interrupt: null, during: null, message: null, missing: null };
  assert.equal(x.attempt.stage, stage, `the scenario's agent is ${x.attempt.stage}'s, not ${stage}'s`);
  return x.attempt;
}

/** Hands the attempt to PBI 437's harness: its starter, and the agent's behaviour once it has its brief. */
function wire(world: object, t: Attempt): void {
  const m = pbi437.ctx(world);
  const waited = t.doing.kind === "log" ? t.doing.cmd : t.cmds.at(-1)!;
  m.starter = { stage: t.stage, cmd: waited, cmds: t.cmds };
  m.override = async (a: any, r: any) => {
    assert.equal(typeof a.backgroundRun, "function", "the cell handed the agent's call no backgroundRun");
    for (const cmd of t.cmds) a.backgroundRun(cmd);
    t.interrupt = a.interrupt ?? null;
    const done = { ...r, sessionId: `s-${t.stage}` };
    const wait = m.wait!;
    if (t.doing.kind === "ends") {
      m.wait = { ...wait, how: "line", endedAt: pbi437.clock(world) };
      return done;
    }
    let reading: string | null = null;
    const until = Date.now() + pbi437.WAIT_MS;
    for (;;) {
      // The output file the run writes is there before the run ends, so before the cell can interrupt the call.
      if (t.doing.kind === "read" && reading === null && existsSync(join(a.cwd, t.doing.file))) {
        readFileSync(join(a.cwd, t.doing.file), "utf8");
        reading = t.doing.file;
      }
      if (a.interrupt?.aborted) {
        t.during = { reading };
        m.wait = { ...wait, how: "aborted", endedAt: pbi437.clock(world) };
        return { ...done, ok: false, text: reading === null ? "[Request interrupted by user]" : "[Request interrupted by user for tool use]" };
      }
      if (a.signal?.aborted) {
        m.wait = { ...wait, how: "aborted", endedAt: pbi437.clock(world) };
        return { ...done, ok: false, text: "" };
      }
      if (Date.now() > until) {
        m.wait = { ...wait, how: "waitedOut", endedAt: null };
        return done;
      }
      await new Promise((res) => setTimeout(res, 25));
    }
  };
}

/** Runs the cell at the attempt's stage, then reads the next message its agent got. */
async function runAttempt(world: object, t: Attempt): Promise<void> {
  wire(world, t);
  await pbi437.run(world, t.stage);
  try {
    t.message = pbi437.result(world, t.stage);
  } catch (e) {
    t.missing = e instanceof Error ? e.message : String(e);
  }
  pbi437.ctx(world).message = t.message;
}

// ---- what reads the message ----

const interruptedRe = /\binterrupt(?:ed|s|ing)?\b/i;
const cellInterruptedRe = /\b(?:the )?cell\b[^.\n]*\binterrupt(?:ed|s)?\b|\binterrupt(?:ed|s)?\b[^.\n]*\bby the cell\b/i;
const handOverRe = /\bresults?\b/i;
const noPersonRe = /\b(?:no (?:one|person|human|people)|nobody|not (?:a person|anyone|someone))\b[^.\n]*\b(?:asked|told|wanted|requested)\b[^.\n]*\bstop/gi;
const carriesOnRe = /\b(?:carr(?:y|ies)|go(?:es)? on|continue[s]?|keep[s]? going)\b[^.\n]*\b(?:stage)\b/i;

function message(world: object): string {
  const t = mine(world).attempt;
  assert.ok(t, "no step set up the agent");
  assert.ok(t.message !== null, `the agent got no next message: ${t.missing}`);
  return t.message;
}

const noPersonCount = (text: string) => [...text.matchAll(noPersonRe)].length;

function saysCellInterrupted(text: string, cmd: string): boolean {
  return text.includes(cmd) && cellInterruptedRe.test(text) && handOverRe.test(text);
}

/** The note on being interrupted: the message's paragraphs about the interrupt, with the run's command taken out. */
function note(t: Attempt): string {
  assert.ok(t.message !== null, `the agent got no next message: ${t.missing}`);
  return t.message.split(/\n\s*\n/)
    .filter((p) => interruptedRe.test(p) || new RegExp(noPersonRe.source, "i").test(p))
    .map((p) => t.cmds.reduce((s, cmd) => s.split(cmd).join("<the run>"), p).trim())
    .join("\n\n");
}

// ---- Given ----

Given(/^(Green|Red)'s agent starts "([^"]+)" and then "([^"]+)" in the background$/, function (stage: string, first: string, second: string) {
  attempt(this, stageOf(stage)).cmds = [first, second];
});

// PBI 437's step names the one run the agent starts; this one is the scenario's agent's.
Given(/^(Green|Red)'s agent then waits on the log of "([^"]+)" for a line that never comes$/, function (stage: string, cmd: string) {
  const t = attempt(this, stageOf(stage));
  if (!t.cmds.length) t.cmds = [pbi437.ctx(this).starter?.cmd ?? cmd];
  assert.ok(t.cmds.includes(cmd), `${stage}'s agent didn't start "${cmd}"`);
  t.doing = { kind: "log", cmd };
  wire(this, t);
});

Given(/^(Green|Red)'s agent is reading "([^"]+)" when the cell interrupts its call$/, function (stage: string, file: string) {
  const t = attempt(this, stageOf(stage));
  if (!t.cmds.length) t.cmds = [pbi437.ctx(this).starter!.cmd];
  t.doing = { kind: "read", file };
  wire(this, t);
});

// The call ends at once on the fake clock, which is before its run has ended: the run's own minutes move the clock on.
Given(/^(Green|Red)'s agent's call ends on its own (\d+) (?:minutes?|seconds?) after (?:Green|Red) started$/, function (stage: string, _after: string) {
  const t = attempt(this, stageOf(stage));
  if (!t.cmds.length) t.cmds = [pbi437.ctx(this).starter!.cmd];
  t.doing = { kind: "ends" };
  wire(this, t);
});

Given(/^"([^"]+)" runs for (\d+) minutes? and exits (\d+)$/, function (cmd: string, min: string, exit: string) {
  pbi437.plan(this, cmd, { minutes: Number(min), out: "", exit: Number(exit) });
});

Given(/^"([^"]+)" runs for (\d+) minutes?, writes its output to "([^"]+)" and exits (\d+)$/, function (cmd: string, min: string, file: string, exit: string) {
  assert.ok(new RegExp(`>\\s*${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`).test(cmd), `"${cmd}" doesn't send its output to "${file}"`);
  pbi437.plan(this, cmd, { minutes: Number(min), out: "Totals add up ✔\n1 scenario (1 passed)\n", exit: Number(exit) });
});

Given(/^one Green attempt whose agent is interrupted while it waits on the log of "([^"]+)"$/, function (cmd: string) {
  mine(this).both.push({ doing: "log", cmd });
});

Given(/^another Green attempt whose agent is interrupted while it reads the output file of "([^"]+)"$/, function (cmd: string) {
  mine(this).both.push({ doing: "read", cmd });
});

Given(/^in both attempts "([^"]+)" runs for (\d+) minutes? and exits (\d+)$/, function (cmd: string, min: string, exit: string) {
  mine(this).bothPlan = { cmd, minutes: Number(min), exit: Number(exit) };
});

// ---- When ----

// Each attempt is a fresh run of the cell at Green, on a harness of its own; the one before is cleared away first.
When("the cell runs both attempts", long, async function () {
  const x = mine(this);
  assert.equal(x.both.length, 2, "the scenario didn't set up two attempts");
  const p = x.bothPlan;
  assert.ok(p, "no step set how the attempts' test run goes");
  for (const [i, planned] of x.both.entries()) {
    if (i > 0) {
      const c = cell(this);
      if (c.secrets) for (const [k, v] of Object.entries(c.secrets)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(c.root, { recursive: true, force: true });
      pbi437.prepare(this);
    }
    const file = "test-output.txt";
    const cmd = planned.doing === "read" ? `${planned.cmd} > ${file}` : planned.cmd;
    pbi437.plan(this, cmd, { minutes: p.minutes, out: "Totals add up ✔\n1 scenario (1 passed)\n", exit: p.exit });
    const t: Attempt = { stage: "green", cmds: [cmd], doing: planned.doing === "read" ? { kind: "read", file } : { kind: "log", cmd },
      interrupt: null, during: null, message: null, missing: null };
    await runAttempt(this, t);
    x.done.push(t);
  }
});

// "When the cell runs Green/Red" is PBI 399's step, which hands over to PBI 437's harness, wired above.

// ---- Then ----

/** The scenario's attempt once the cell has run, its next message read. */
function ran(world: object, stage: string): Attempt {
  const t = attempt(world, stageOf(stage));
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  if (t.message === null && t.missing === null) {
    try {
      t.message = pbi437.result(world, t.stage);
    } catch (e) {
      t.missing = e instanceof Error ? e.message : String(e);
    }
    pbi437.ctx(world).message = t.message;
  }
  return t;
}

Then(/^the cell interrupts (Green|Red)'s agent's call$/, function (stage: string) {
  const t = ran(this, stage);
  assert.ok(t.interrupt?.aborted, `the cell didn't interrupt ${stage}'s agent's call`);
  assert.ok(t.during, `${stage}'s agent's call didn't end on the interrupt`);
});

Then(/^the cell interrupts (Green|Red)'s agent's call during its read of "([^"]+)"$/, function (stage: string, file: string) {
  const t = ran(this, stage);
  assert.ok(t.interrupt?.aborted, `the cell didn't interrupt ${stage}'s agent's call`);
  assert.ok(t.during, `${stage}'s agent's call didn't end on the interrupt`);
  assert.equal(t.during.reading, file, `the cell interrupted ${stage}'s agent's call when it wasn't reading "${file}"`);
});

Then(/^the cell does not interrupt (Green|Red)'s agent's call$/, function (stage: string) {
  const t = ran(this, stage);
  assert.ok(t.interrupt, `${stage}'s agent's call had no interrupt signal`);
  assert.ok(!t.interrupt.aborted, `the cell interrupted ${stage}'s agent's call`);
});

Then(/^the next message (Green|Red)'s agent gets says the cell interrupted it to hand over the result of "([^"]+)"$/, function (stage: string, cmd: string) {
  ran(this, stage);
  const text = message(this);
  assert.ok(saysCellInterrupted(text, cmd), `the next message ${stage}'s agent gets doesn't say the cell interrupted it to hand over the result of "${cmd}":\n${text}`);
});

Then(/^the next message (Green|Red)'s agent gets says no person asked the agent to stop exactly once$/, function (stage: string) {
  ran(this, stage);
  const text = message(this);
  const n = noPersonCount(text);
  assert.equal(n, 1, `the next message ${stage}'s agent gets says no person asked it to stop ${n} times, not once:\n${text}`);
});

Then(/^the next message (Green|Red)'s agent gets says "([^"]+)" exited (\d+)$/, function (stage: string, cmd: string, n: string) {
  ran(this, stage);
  const text = message(this);
  assert.ok(pbi437.saysExited(text, cmd, Number(n)), `the next message ${stage}'s agent gets doesn't say "${cmd}" exited ${n}:\n${text}`);
});

Then("that message says no person asked the agent to stop", function () {
  const text = message(this);
  assert.ok(noPersonCount(text) > 0, `the message doesn't say no person asked the agent to stop:\n${text}`);
});

Then("that message says the agent carries on with its stage", function () {
  const text = message(this);
  assert.ok(carriesOnRe.test(text), `the message doesn't say the agent carries on with its stage:\n${text}`);
});

Then(/^that message says "([^"]+)" exited (\d+)$/, function (cmd: string, n: string) {
  const text = message(this);
  // Two runs' results share one message, so the exit status is read from the command's own paragraph on.
  const quoted = text.indexOf(`\`${cmd}\``);
  const at = quoted >= 0 ? quoted : text.indexOf(cmd);
  assert.ok(at >= 0, `the message doesn't name "${cmd}":\n${text}`);
  const own = text.slice(at).split(/\n\s*\n/)[0]!;
  assert.ok(pbi437.saysExited(own, cmd, Number(n)), `the message doesn't say "${cmd}" exited ${n}:\n${text}`);
});

Then(/^that message includes the line "(.*)"$/, function (line: string) {
  const text = message(this);
  assert.ok(text.split("\n").some((l) => l.trim() === line), `the message has no line "${line}":\n${text}`);
});

Then("that message does not say the cell interrupted the agent", function () {
  const text = message(this);
  assert.ok(!interruptedRe.test(text), `the message says the agent was interrupted:\n${text}`);
});

Then("that message does not say no person asked the agent to stop", function () {
  const text = message(this);
  assert.equal(noPersonCount(text), 0, `the message says no person asked the agent to stop:\n${text}`);
});

Then("the note on being interrupted in the next message each agent gets is the same in both attempts", function () {
  const done = mine(this).done;
  assert.equal(done.length, 2, "the cell didn't run both attempts");
  for (const [i, t] of done.entries()) {
    assert.ok(t.interrupt?.aborted && t.during, `the cell didn't interrupt attempt ${i + 1}'s agent's call`);
    assert.ok(note(t) !== "", `the next message attempt ${i + 1}'s agent gets has no note on being interrupted:\n${t.message}`);
  }
  assert.equal(done[1]!.during?.reading, "test-output.txt", "the second attempt's agent wasn't reading the run's output file when interrupted");
  assert.equal(note(done[1]!), note(done[0]!), "the note on being interrupted differs between the attempts");
});

Then("in both attempts that note says no person asked the agent to stop and that it carries on with its stage", function () {
  for (const [i, t] of mine(this).done.entries()) {
    const n = note(t);
    assert.ok(noPersonCount(n) > 0, `attempt ${i + 1}'s note doesn't say no person asked the agent to stop:\n${t.message}`);
    assert.ok(carriesOnRe.test(n), `attempt ${i + 1}'s note doesn't say the agent carries on with its stage:\n${t.message}`);
  }
});
