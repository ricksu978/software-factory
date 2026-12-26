// Step definitions for features/pbi-636-green-reads-its-background-test-output.feature.
//
// Rules 1 to 5 run the cell's record of background runs, src/cell/background-runs.ts's BackgroundRuns, as the cell
// keeps it for its agents' runs. The stand-in runs are the steps themselves: a step says what a run prints, on which
// stream, and how it ends, and hands that to the record as the cell's shell would. One record stands for every cell on
// the host, so a run another cell started is in it, under that cell's name. "Green's agent" is this cell's open Green
// attempt; a scenario with an earlier attempt makes the open one attempt 2. What an agent "is told" or "is given" is the
// text its read hears. The attempt's transcript is the lines the record writes for the attempt's reads, each a JSON
// `{"type":"background_output",...}` line.
//
// Rule 6 runs PBI 437's harness: PBI 18's engine against a fake control plane, agent and repo, with the stand-in `npm`
// first on PATH and the fake clock. Green's agent works through the scenario's script across its calls: it starts each
// run by the call's `backgroundRun`, reads it by the call's `readBackground` with the id `backgroundRun` gave back, and
// acts on what it read. An agent that can't read its run, or whose read is denied, can't see how the run went, so it
// neither fixes nor commits. The transcript is what the cell uploads for Green's attempts.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BackgroundRuns, type BackgroundRead, type Owner } from "../../src/cell/background-runs.ts";
import { cell, key, mine, pbi437, saysExited, saysStopped, setUp437, type Plan } from "./pbi-437.steps.ts";

const long = { timeout: 180_000 };
/** How long in real time the agent waits for its run to end before it gives up on reading it: 60 seconds or more, so a busy machine can't fail it. */
const READ_WAIT_MS = 60_000;
/** The exit code a run the cell stopped at its time limit ends with, as a process killed by SIGTERM does. */
const STOPPED_CODE = 143;
/** The file Green's agent changes in rule 6, and what it writes there. */
const CHANGED = "lib.txt";

const THIS_CELL = "cell-636";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

type Proc = { who: "own" | "earlier" | "other"; command: string; id: string; stdout: string[] };
type Read = { command: string; answer: BackgroundRead };

/** One step of the rule 6 agent's script. */
type Step =
  | { kind: "change"; content: string }
  | { kind: "start"; command: string; plan: Plan | null }
  | { kind: "read"; then: "commit" | "fix" };
/** What the rule 6 agent got when it asked to read a run: the cell's answer, or null when the call had no way to ask. */
type EngineRead = { command: string; answer: BackgroundRead | null };

type Ctx = {
  runs: BackgroundRuns;
  own: Owner; earlier: Owner; other: Owner;
  procs: Proc[];
  reads: Read[];
  limitMinutes: number | null;
  transcript: Record<string, any>[] | null;
  /** The transcript entry the last "has an entry" step found. */
  entry: Record<string, any> | null;
  /** Rule 6: the scripted agent, its place in its script, what it read, and the transcripts the cell uploaded for Green. */
  engine: {
    script: Step[]; at: number; stuck: boolean; ids: (string | null)[]; reads: EngineRead[];
    uploads: { stageId: string; attempt: number; body: string }[]; contents: string[];
  } | null;
};

function x(world: object): Ctx {
  const w = world as { pbi636?: Ctx };
  w.pbi636 ??= {
    runs: new BackgroundRuns(),
    own: { cell: THIS_CELL, stageId: "green", attempt: 1 },
    earlier: { cell: THIS_CELL, stageId: "green", attempt: 1 },
    other: { cell: "cell-482", stageId: "green", attempt: 1 },
    procs: [], reads: [], limitMinutes: null, transcript: null, entry: null, engine: null,
  };
  return w.pbi636;
}

function proc(me: Ctx, command: string, who?: Proc["who"]): Proc {
  const p = me.procs.filter((q) => q.command === command && (who === undefined || q.who === who)).at(-1);
  assert.ok(p, `no ${who ?? ""} background process "${command}" was started`);
  return p;
}

function start(me: Ctx, who: Proc["who"], command: string): Proc {
  if (who === "earlier") me.own = { ...me.own, attempt: me.earlier.attempt + 1 };
  const owner = who === "own" ? me.own : who === "earlier" ? me.earlier : me.other;
  const p: Proc = { who, command, id: me.runs.start(owner, command), stdout: [] };
  me.procs.push(p);
  return p;
}

function print(me: Ctx, p: Proc, stream: "stdout" | "stderr", text: string): void {
  if (stream === "stdout") p.stdout.push(...text.split("\n").filter((l) => l !== ""));
  me.runs.write(p.id, stream, text);
}

function ask(me: Ctx, p: Proc): void {
  me.reads.push({ command: p.command, answer: me.runs.read(me.own, p.id) });
}

function lastRead(me: Ctx): Read {
  const r = me.reads.at(-1);
  assert.ok(r, "Green's agent asked for no background process's output");
  return r;
}

function allowed(r: Read): Extract<BackgroundRead, { denied: false }> {
  assert.equal(r.answer.denied, false, `the request for "${r.command}" was denied: ${r.answer.text}`);
  return r.answer as Extract<BackgroundRead, { denied: false }>;
}

const OWN_ONLY = /\bonly\b[\s\S]*\bbackground (process|run)(es|s)?\b[\s\S]*\b(your|its) own attempt\b[\s\S]*\bstarted\b/i;
const NOTHING_YET = /\b(printed nothing|nothing printed|no output|nothing yet|not printed anything|hasn't printed anything)\b/i;

function transcript(me: Ctx): Record<string, any>[] {
  assert.ok(me.transcript, "no step wrote the attempt's transcript");
  return me.transcript;
}

const parse = (lines: string[]) => lines.flatMap((l) => {
  try { const v = JSON.parse(l); return v && typeof v === "object" ? [v as Record<string, any>] : []; } catch { return []; }
});
const isDenial = (e: Record<string, any>) => e.type === "background_output" && e.denied === true;
const denials = (me: Ctx) => transcript(me).filter(isDenial);

// ---- Rules 1 to 5: the agent's runs and its reads ----

Given(/^Green's agent starts "([^"]+)" as a background process$/, function (command: string) {
  const me = x(this);
  if (me.engine) me.engine.script.push({ kind: "start", command, plan: null });
  else start(me, "own", command);
});

Given(/^a new Green attempt starts "([^"]+)" as a background process$/, function (command: string) {
  start(x(this), "own", command);
});

Given(/^Green's agent starts the full BDD suite with "([^"]+)" as a background process$/, function (command: string) {
  start(x(this), "own", command);
});

Given(/^an earlier Green attempt started "([^"]+)" as a background process$/, function (command: string) {
  start(x(this), "earlier", command);
});

Given(/^another cell(?:, working on item \d+,)? started "([^"]+)" as a background process$/, function (command: string) {
  start(x(this), "other", command);
});

Given("a new Green attempt has begun", function () {
  const me = x(this);
  assert.ok(me.own.attempt > me.earlier.attempt, "no earlier attempt started a background process");
});

Given(/^"([^"]+)" (?:then )?prints "([^"]*)" and (?:then )?keeps running$/, function (command: string, text: string) {
  const me = x(this);
  print(me, proc(me, command, "own"), "stdout", `${text}\n`);
});

Given(/^"([^"]+)" has printed nothing yet and keeps running$/, function (command: string) {
  proc(x(this), command, "own");
});

Given(/^that "([^"]+)" prints "([^"]*)"$/, function (command: string, text: string) {
  const me = x(this);
  const p = me.procs.filter((q) => q.command === command && q.who !== "own").at(-1);
  assert.ok(p, `no other attempt or cell started "${command}"`);
  print(me, p, "stdout", `${text}\n`);
});

Given(/^"([^"]+)" prints (\d+) lines to stdout, the last of them "([^"]*)"$/, function (command: string, n: string, last: string) {
  const me = x(this);
  const p = proc(me, command, "own");
  const count = Number(n);
  for (let i = 1; i < count; i++) print(me, p, "stdout", `${command} line ${i} of ${count}\n`);
  print(me, p, "stdout", `${last}\n`);
});

Given(/^"([^"]+)" prints "([^"]*)" to (stdout|stderr)( with no line end after it)?$/, function (command: string, text: string, stream: "stdout" | "stderr", bare?: string) {
  const me = x(this);
  print(me, proc(me, command, "own"), stream, bare ? text : `${text}\n`);
});

Given(/^"([^"]+)" (?:then )?exits (\d+)$/, function (command: string, code: string) {
  const me = x(this);
  me.runs.end(proc(me, command, "own").id, { code: Number(code) });
});

Given(/^"([^"]+)" runs past the repo's time limit of (\d+) minutes$/, function (command: string, n: string) {
  const me = x(this);
  proc(me, command, "own");
  me.limitMinutes = Number(n);
});

When(/^the cell stops "([^"]+)" at its time limit$/, function (command: string) {
  const me = x(this);
  assert.ok(me.limitMinutes !== null, "no step set the repo's time limit");
  me.runs.end(proc(me, command, "own").id, { code: STOPPED_CODE, stoppedAtMinutes: me.limitMinutes });
});

When(/^Green's agent (?:asks for|has read) the output of "([^"]+)"(?: while it is still running| again| once)?$/, function (command: string) {
  const me = x(this);
  ask(me, proc(me, command, "own"));
});

When(/^the new attempt's agent asks for the output of its own "([^"]+)"$/, function (command: string) {
  const me = x(this);
  ask(me, proc(me, command, "own"));
});

When(/^(?:the new attempt's agent|a new Green attempt's agent) asks for the output of the earlier attempt's "([^"]+)"$/, function (command: string) {
  const me = x(this);
  ask(me, proc(me, command, "earlier"));
});

When(/^(?:a Green attempt for this item|a new Green attempt's agent) asks for the output of the other cell's "([^"]+)"$/, function (command: string) {
  const me = x(this);
  ask(me, proc(me, command, "other"));
});

When(/^the (?:new )?attempt's transcript is written$/, function () {
  const me = x(this);
  me.transcript = parse(me.runs.transcript(me.own));
});

Then("the request is not denied", function () {
  allowed(lastRead(x(this)));
});

Then("the request is denied", function () {
  const r = lastRead(x(this));
  assert.equal(r.answer.denied, true, `the request for "${r.command}" was not denied:\n${r.answer.text}`);
});

Then(/^the request for "([^"]+)" is (not )?denied$/, function (command: string, not?: string) {
  const r = x(this).reads.filter((q) => q.command === command).at(-1);
  assert.ok(r, `Green's agent never asked for the output of "${command}"`);
  if (not) allowed(r);
  else assert.equal(r.answer.denied, true, `the request for "${command}" was not denied:\n${r.answer.text}`);
});

Then(/^Green's agent is given output that includes "([^"]*)"$/, function (text: string) {
  const a = allowed(lastRead(x(this)));
  assert.ok(a.text.includes(text), `what Green's agent was given doesn't include "${text}":\n${a.text}`);
});

Then(/^that output includes "([^"]*)"(?: from stderr)?$/, function (text: string) {
  const a = allowed(lastRead(x(this)));
  assert.ok(a.text.includes(text), `what Green's agent was given doesn't include "${text}":\n${a.text}`);
});

Then(/^Green's agent is given all (\d+) lines "([^"]+)" printed to stdout, in the order they were printed$/, function (n: string, command: string) {
  const me = x(this);
  const p = proc(me, command, "own");
  assert.equal(p.stdout.length, Number(n), `"${command}" printed ${p.stdout.length} lines, not ${n}`);
  const a = allowed(lastRead(me));
  let from = 0;
  for (const [i, line] of p.stdout.entries()) {
    const at = a.text.indexOf(line, from);
    assert.ok(at >= 0, `what Green's agent was given lacks line ${i + 1} of "${command}", "${line}", in its place:\n${a.text.slice(0, 2000)}`);
    from = at + line.length;
  }
});

Then(/^Green's agent is told that "([^"]+)" is still running( and has printed nothing yet)?$/, function (command: string, nothing?: string) {
  const a = allowed(lastRead(x(this)));
  assert.ok(a.text.includes(command) && /\bstill running\b/i.test(a.text), `Green's agent wasn't told "${command}" is still running:\n${a.text}`);
  if (nothing) assert.match(a.text, NOTHING_YET, `Green's agent wasn't told "${command}" has printed nothing yet:\n${a.text}`);
});

Then(/^Green's agent is told that "([^"]+)" exited (\d+)$/, function (command: string, n: string) {
  const a = allowed(lastRead(x(this)));
  assert.ok(saysExited(a.text, command, Number(n)), `Green's agent wasn't told "${command}" exited ${n}:\n${a.text}`);
});

Then(/^Green's agent is told that "([^"]+)" was stopped at its time limit of (\d+) minutes$/, function (command: string, n: string) {
  const a = allowed(lastRead(x(this)));
  assert.ok(saysStopped(a.text, command, Number(n)), `Green's agent wasn't told the cell stopped "${command}" at its time limit of ${n} minutes:\n${a.text}`);
});

Then(/^Green's agent is told the exit code "([^"]+)" ended with$/, function (command: string) {
  const a = allowed(lastRead(x(this)));
  assert.ok(saysExited(a.text, command, STOPPED_CODE), `Green's agent wasn't told "${command}" ended with exit code ${STOPPED_CODE}:\n${a.text}`);
});

Then(/^(?:the new attempt's agent|Green's agent) is told it can only read background processes its own attempt started$/, function () {
  const denied = x(this).reads.filter((r) => r.answer.denied);
  assert.ok(denied.length > 0, "no request of Green's agent was denied");
  for (const r of denied) assert.match(r.answer.text, OWN_ONLY, `Green's agent wasn't told it can only read background processes its own attempt started, for "${r.command}":\n${r.answer.text}`);
});

Then(/^(?:the new attempt's agent|Green's agent) is not given "([^"]*)"$/, function (text: string) {
  for (const r of x(this).reads) {
    assert.ok(!r.answer.text.includes(text), `Green's agent was given "${text}" for "${r.command}":\n${r.answer.text}`);
    if (!r.answer.denied) assert.ok(!r.answer.output.includes(text), `Green's agent was given "${text}" for "${r.command}"`);
  }
});

Then("the transcript has an entry saying a request to read a background process's output was denied", function () {
  const me = x(this);
  const found = denials(me);
  assert.ok(found.length > 0, `the transcript has no entry saying a read was denied:\n${JSON.stringify(transcript(me))}`);
  me.entry = found[0]!;
});

Then(/^the transcript has (\d+) entries saying a request to read a background process's output was denied$/, function (n: string) {
  const me = x(this);
  assert.equal(denials(me).length, Number(n), `the transcript's denial entries:\n${JSON.stringify(denials(me))}`);
});

Then(/^that entry names the command "([^"]+)"$/, function (command: string) {
  const e = x(this).entry;
  assert.ok(e, "no step found the entry");
  assert.equal(e.command, command, `the entry names ${JSON.stringify(e.command)}, not "${command}"`);
});

Then("that entry says why the request was denied", function () {
  const e = x(this).entry;
  assert.ok(e, "no step found the entry");
  assert.ok(typeof e.reason === "string" && e.reason.trim() !== "", `the entry says no reason: ${JSON.stringify(e)}`);
});

Then(/^(?:one of those entries|the other) names the command "([^"]+)"$/, function (command: string) {
  const found = denials(x(this));
  assert.ok(found.some((e) => e.command === command), `no denial entry names "${command}":\n${JSON.stringify(found)}`);
});

Then(/^the transcript shows Green's agent was given the output of "([^"]+)"$/, function (command: string) {
  const me = x(this);
  const t = transcript(me);
  assert.ok(t.some((e) => e.type === "background_output" && e.denied === false && e.command === command),
    `the transcript doesn't show Green's agent was given the output of "${command}":\n${JSON.stringify(t)}`);
});

Then("the transcript has no entry saying a request to read a background process's output was denied", function () {
  const me = x(this);
  assert.deepEqual(denials(me), [], "the transcript has an entry saying a read was denied");
});

// ---- Rule 6: Green in the factory ----

function engine(me: Ctx) {
  assert.ok(me.engine, "no run was set up for the factory");
  return me.engine;
}

/** The last run the script starts, which a following "prints ... and exits" step sets the plan of. */
function lastStart(me: Ctx): Extract<Step, { kind: "start" }> {
  const s = engine(me).script.filter((q) => q.kind === "start").at(-1);
  assert.ok(s && s.kind === "start", "Green's agent starts no run");
  return s;
}

const ended = (a: BackgroundRead | null) => a !== null && !a.denied && !a.running;
const passed = (a: BackgroundRead | null) => ended(a) && !a!.denied && a!.exitCode === 0 && /\bpassing\b/.test(a!.text) && !/\bfailing\b/.test(a!.text);
const failed = (a: BackgroundRead | null) => ended(a) && !a!.denied && a!.exitCode !== 0 && /\bfailing\b/.test(a!.text);

/**
 * Green's agent: on each of Green's own calls it goes on with its script from where it got to. A call the cell aborts
 * ends there, and the next call picks the script up again. Every call runs the harness's own agent first, which commits
 * its own file, app.txt, as a Green agent does, and leaves the script's file to the script.
 */
function scriptedAgent(world: object) {
  const me = x(world);
  const c = cell(world);
  const m = mine(world);
  const e = engine(me);
  return async (a: any, base: (a: any) => Promise<any>) => {
    const r = await base(a);
    const own = a.mode !== "judge" && !a.agent && !String(a.prompt).startsWith("# Definition of Done");
    if (!own || c.stage !== "green" || e.stuck) return r;
    while (e.at < e.script.length) {
      if (a.signal?.aborted) return { ...r, ok: false, text: "" };
      const s = e.script[e.at]!;
      if (s.kind === "change") {
        writeFileSync(join(a.cwd, CHANGED), s.content);
        e.contents.push(s.content);
      } else if (s.kind === "start") {
        if (s.plan) writeFileSync(m.planFile, JSON.stringify({ [key(s.command)]: s.plan }));
        const id = typeof a.backgroundRun === "function" ? a.backgroundRun(s.command, a.cwd) : undefined;
        e.ids.push(typeof id === "string" ? id : null);
      } else {
        const id = e.ids.at(-1) ?? null;
        const command = [...e.script.slice(0, e.at)].reverse().find((q) => q.kind === "start")!;
        const cmd = (command as Extract<Step, { kind: "start" }>).command;
        if (typeof a.readBackground !== "function" || id === null) {
          e.reads.push({ command: cmd, answer: null });
          e.stuck = true;
          return r;
        }
        let answer: BackgroundRead = await a.readBackground(id);
        const until = Date.now() + READ_WAIT_MS;
        while (!answer.denied && answer.running && Date.now() < until) {
          if (a.signal?.aborted) return { ...r, ok: false, text: "" };
          await new Promise((res) => setTimeout(res, 25));
          answer = await a.readBackground(id);
        }
        e.reads.push({ command: cmd, answer });
        if (s.then === "commit" && passed(answer)) {
          git(a.cwd, "add", "--", CHANGED);
          git(a.cwd, "commit", "-q", "-m", "green: the change, once the background run passed");
        } else if (s.then === "fix" && failed(answer)) {
          const fix = "pbi-636 fix\n";
          writeFileSync(join(a.cwd, CHANGED), fix);
          e.contents.push(fix);
        } else {
          // The agent can't see the run passed, or failed as it expects to fix: it ends its turn here.
          e.stuck = true;
          return r;
        }
      }
      e.at++;
    }
    return r;
  };
}

Given("a run for an item whose scenarios were signed off", function () {
  const me = x(this);
  setUp437(this);
  const c = cell(this);
  const e = { script: [] as Step[], at: 0, stuck: false, ids: [] as (string | null)[], reads: [] as EngineRead[],
    uploads: [] as { stageId: string; attempt: number; body: string }[], contents: [] as string[] };
  me.engine = e;
  c.agent = scriptedAgent(this);
  c.apiExtra = {
    ...c.apiExtra,
    async upload(b: { kind: string; stageId: string; attempt: number; body: string }) {
      c.calls.push({ route: "/upload-url", body: { kind: b.kind, stageId: b.stageId, attempt: b.attempt }, at: c.now ? c.now().getTime() : Date.now() });
      if (b.kind === "transcript") e.uploads.push({ stageId: b.stageId, attempt: b.attempt, body: b.body });
    },
  };
});

Given("Green's agent changes a file in the repo", function () {
  engine(x(this)).script.push({ kind: "change", content: "pbi-636 change\n" });
});

/**
 * The step `"<command>" prints "<text>" and exits <code>` reads the same in PBI 827's feature, so PBI 827's steps hold
 * its one definition, which hands it here first. In a rule 6 scenario it sets the plan of the last run Green's agent's
 * script starts, and returns true; anywhere else it returns false and leaves the step to PBI 827.
 */
export function planScriptedRun(world: object, command: string, text: string, code: number): boolean {
  const me = (world as { pbi636?: Ctx }).pbi636;
  if (!me?.engine) return false;
  const s = lastStart(me);
  assert.equal(s.command, command, `the last run Green's agent starts is "${s.command}", not "${command}"`);
  s.plan = { minutes: 1, out: `${text}\n`, exit: code };
  return true;
}

Given(/^Green's agent starts "([^"]+)"(?: again)? as a background process, which prints "([^"]*)" and exits (\d+)$/, function (command: string, text: string, code: string) {
  engine(x(this)).script.push({ kind: "start", command, plan: { minutes: 1, out: `${text}\n`, exit: Number(code) } });
});

Given(/^Green's agent reads the output of (?:the second )?"([^"]+)" and commits once it sees the run passed$/, function (_command: string) {
  engine(x(this)).script.push({ kind: "read", then: "commit" });
});

Given(/^Green's agent reads the output of "([^"]+)" and changes a file to fix the failure$/, function (_command: string) {
  engine(x(this)).script.push({ kind: "read", then: "fix" });
});

When("the cell runs Green in the factory", long, async function () {
  const me = x(this);
  const m = mine(this);
  for (const s of engine(me).script) if (s.kind === "start" && s.plan) m.plans.set(key(s.command), s.plan);
  await pbi437.run(this, "green");
});

function engineRead(me: Ctx, command: string, out: string, code: number): EngineRead | undefined {
  return engine(me).reads.find((r) => r.command === command && r.answer !== null && !r.answer.denied
    && r.answer.text.includes(out) && saysExited(r.answer.text, command, code));
}

function describeReads(me: Ctx): string {
  const reads = engine(me).reads;
  return reads.length === 0 ? "Green's agent read nothing"
    : reads.map((r) => r.answer === null ? `"${r.command}": the call had no way to read the run` : `"${r.command}": ${r.answer.denied ? "denied: " : ""}${r.answer.text}`).join("\n");
}

Then(/^Green's agent is given the output of "([^"]+)", including "([^"]*)" and exit code (\d+)$/, function (command: string, out: string, code: string) {
  const me = x(this);
  assert.ok(engineRead(me, command, out, Number(code)), `Green's agent wasn't given "${command}"'s output with "${out}" and exit code ${code}:\n${describeReads(me)}`);
});

Then(/^Green's agent is given the output of both runs of "([^"]+)"$/, function (command: string) {
  const me = x(this);
  const runs = engine(me).script.filter((s): s is Extract<Step, { kind: "start" }> => s.kind === "start" && s.command === command);
  assert.equal(runs.length, 2, `Green's agent starts "${command}" ${runs.length} times`);
  for (const [i, s] of runs.entries()) {
    const line = s.plan!.out.trim();
    assert.ok(engineRead(me, command, line, s.plan!.exit), `Green's agent wasn't given run ${i + 1} of "${command}", with "${line}" and exit code ${s.plan!.exit}:\n${describeReads(me)}`);
  }
});

Then("the attempt's transcript has no entry saying a request was denied", function () {
  const me = x(this);
  const ups = engine(me).uploads.filter((u) => u.stageId === "green");
  assert.ok(ups.length > 0, "the cell uploaded no transcript for Green");
  const found = parse(ups.flatMap((u) => u.body.split("\n"))).filter((e) => isDenial(e) || e.permissionDecision === "deny");
  assert.deepEqual(found, [], "Green's transcript has an entry saying a request was denied");
});

Then(/^Green makes a commit holding its (change|fix)$/, function (what: string) {
  const me = x(this);
  const c = cell(this);
  const e = engine(me);
  const want = e.contents.at(-1);
  assert.ok(want, `Green's agent made no ${what}`);
  const commits = git(c.dir, "log", "--format=%H", `${c.startHead}..HEAD`, "--", CHANGED);
  assert.ok(commits !== "", `Green made no commit holding its ${what} to ${CHANGED}`);
  const held = git(c.dir, "show", `HEAD:${CHANGED}`);
  assert.equal(`${held}\n`, want, `Green's commit holds ${JSON.stringify(held)} in ${CHANGED}, not its ${what}`);
  assert.equal(git(c.dir, "status", "--porcelain", "--", CHANGED), "", `Green's ${what} to ${CHANGED} is still uncommitted`);
});
