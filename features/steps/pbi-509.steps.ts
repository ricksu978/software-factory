// Step definitions for features/pbi-509-shell-wrapped-test-run-is-a-test-run.feature.
//
// The scenarios run PBI 437's harness: PBI 18's engine against a fake control plane, agent and repo, with the stand-in
// test runs first on PATH and the fake clock. Stand-ins answer for `npm`, `npx` and `pytest`; each follows the plan of
// the suite its command is or starts with, so a plan for "npx vitest" is the one `npx vitest run` follows. `bash` and
// `zsh` are stand-ins too, which run their `-c` string with `sh`, a login flag such as `-l` left out, so a login shell's
// profile can't take the stand-ins off PATH.
//
// The stage's agent, on its stage's first brief, makes the scenario's one Bash call through the cell's own PreToolUse
// hook, which src/agent/run.ts's agentOptions gives a call the cell hands its `backgroundRun`. What the hook answers is
// what the agent hears. A call the hook denies doesn't run in the agent's shell. A call the hook lets through runs in
// the agent's own shell: this file records it rather than run it, so a `tail -f` or a wait loop never holds the scenario.
// When the call started a test suite, by the cell or in the agent's own shell in the background, the agent then waits
// on that suite's log, as PBI 437's agent does, and the stage goes on when the cell aborts the call.
//
// A scenario with no "the cell runs Green" or "the cell runs Red" step runs the cell in its "calls Bash" step.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  setUp437, mine, cell, plan, entries, key, result, callsAfterWait, runEntry, saysExited, saysStopped, settled, pbi437,
  type Ctx as RunCtx, type Stage,
} from "./pbi-437.steps.ts";
import { agentOptions, BACKGROUND_RUN_TAKEN, SHELL_BACKGROUND_REFUSED } from "../../src/agent/run.ts";
import { stoppedFinding } from "../../src/cell/engine.ts";

const long = { timeout: 180_000 };

/** The suites the scenarios name, as this file's agent knows which one a command of its own starts. */
const SUITES = ["npm run bdd", "npm test", "npx vitest", "pytest"];

type Ctx = {
  /** Whether a later step runs the cell, so the "calls Bash" step leaves it to that step. */
  runsLater: boolean;
  /** The Bash call the agent makes. */
  input: { command: string; run_in_background?: boolean } | null;
  /** The hook's answer: "deny" or none, and the reason the agent hears with a denial. */
  decision: string | null;
  heard: string | null;
  /** The commands the hook handed the cell to run. */
  handed: string[];
  /** The commands the agent's own shell ran, and whether in the background. */
  own: { command: string; background: boolean }[];
  /** The refusal the Given's earlier, unwrapped call heard, and its command. */
  first: { command: string; heard: string } | null;
  /** The type of the step running now, as cucumber-js gives it: "Context", "Action" or "Outcome". */
  stepType: string | null;
};

function x(world: object): Ctx {
  const w = world as { pbi509?: Ctx };
  assert.ok(w.pbi509, "this isn't a PBI 509 scenario");
  return w.pbi509;
}

const stageOf = (s: string): Stage => (s === "Red" ? "red" : "green");
const suiteIn = (command: string) => SUITES.find((s) => command.includes(s)) ?? null;
/** Whether a command sends itself to the background in its own shell, as the agent's shell would run it. */
const ampersand = (command: string) => /(^|[^&])&\s*$/.test(command.replace(/\d*>&\d*/g, ""));

/** The cell's PreToolUse hook on Bash for an agent call, or null when the call has none. */
function hookOf(a: any): ((input: unknown, cwd: string) => Promise<any>) | null {
  const m = agentOptions(a).hooks?.PreToolUse?.find((h) => h.matcher === "Bash");
  if (!m) return null;
  return (tool_input, cwd) => m.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input, tool_use_id: "t509", session_id: "s509", transcript_path: "", cwd } as never,
    "t509", { signal: new AbortController().signal }) as Promise<any>;
}

// `sh` in place of bash and zsh, a login flag left out: `bash -lc "..."` runs as `sh -c "..."`.
const FAKE_SHELL = `#!/bin/sh
case "$1" in
  -*c) shift; exec /bin/sh -c "$@" ;;
esac
exec /bin/sh "$@"
`;

Before({ tags: "@pbi-509" }, function ({ pickle }) {
  const m = setUp437(this);
  for (const sh of ["bash", "zsh"]) {
    writeFileSync(join(m.bin, sh), FAKE_SHELL);
    chmodSync(join(m.bin, sh), 0o755);
  }
  (this as { pbi509?: Ctx }).pbi509 = {
    runsLater: pickle.steps.some((s) => /^the cell runs (Green|Red)$/.test(s.text)),
    input: null, decision: null, heard: null, handed: [], own: [], first: null, stepType: null,
  };
});

BeforeStep({ tags: "@pbi-509" }, function ({ pickleStep }) {
  x(this).stepType = pickleStep.type ?? null;
});

/** The agent's Bash call, made through the cell's hook. It says whether the agent then waits on a suite's log. */
function bashCall(me: Ctx, m: RunCtx) {
  return async (a: any): Promise<boolean> => {
    const input = me.input!;
    // The checkout has the folder a `cd web && ...` command changes to.
    mkdirSync(join(a.cwd, "web"), { recursive: true });
    const handed = typeof a.backgroundRun === "function"
      ? { ...a, backgroundRun: (command: string, cwd?: string) => { me.handed.push(command); a.backgroundRun(command, cwd); } }
      : a;
    const hook = hookOf(handed);
    const out = hook ? await hook(input, a.cwd) : {};
    const spec = out?.hookSpecificOutput;
    me.decision = spec?.permissionDecision ?? null;
    me.heard = spec?.permissionDecisionReason ?? null;
    const suite = suiteIn(input.command);
    if (me.decision === "deny") return me.handed.length > 0 && suite !== null && m.starter?.cmd === suite;
    const background = input.run_in_background === true || ampersand(input.command);
    me.own.push({ command: input.command, background });
    return background && suite !== null;
  };
}

async function calls(world: object, stage: string, command: string, inBackground: boolean | undefined): Promise<void> {
  const me = x(world);
  const m = mine(world);
  assert.equal(me.input, null, "the agent already made its call in this scenario");
  me.input = { command, ...(inBackground === undefined ? {} : { run_in_background: inBackground }) };
  m.starter = { stage: stageOf(stage), cmd: suiteIn(command) ?? command };
  m.call = bashCall(me, m);
  if (!me.runsLater) await pbi437.run(world, stageOf(stage));
}

// ---- Given ----

Given(/^the stand-in for "([^"]+)" runs for (\d+) minutes?, prints "(.*)" as its last line and exits (\d+)$/, function (cmd: string, min: string, line: string, exit: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: `${line}\n`, exit: Number(exit) });
});

Given(/^the stand-in for "([^"]+)" runs for (\d+) minutes?, prints these lines last and exits (\d+):$/, function (cmd: string, min: string, exit: string, table: DataTable) {
  const lines = table.hashes().map((r) => r.line!.trim());
  plan(mine(this), cmd, { minutes: Number(min), out: ["Running the suite", ...lines].join("\n") + "\n", exit: Number(exit) });
});

Given(/^the stand-in for "([^"]+)" runs for (\d+) minutes?, printing only "(.*)" with no line end after it$/, function (cmd: string, min: string, dots: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: dots });
});

Given(/^the stand-in for "([^"]+)" runs for (\d+) minutes?, prints "(.*)" with no line end after it and exits (\d+)$/, function (cmd: string, min: string, text: string, exit: string) {
  plan(mine(this), cmd, { minutes: Number(min), out: text, exit: Number(exit) });
});

Given(/^the stand-in for "([^"]+)" runs for (\d+) minutes?$/, function (cmd: string, min: string) {
  plan(mine(this), cmd, { minutes: Number(min) });
});

Given(/^(Green|Red)'s agent called Bash with the command `(.+)` and heard the cell's refusal$/, async function (_stage: string, command: string) {
  const c = cell(this);
  const handed: string[] = [];
  const hook = hookOf({ prompt: "p", model: "claude-haiku-5-5", effort: "medium", cwd: c.dir, mode: "cell", signal: new AbortController().signal, backgroundRun: (cmd: string) => handed.push(cmd) });
  assert.ok(hook, "the cell gives an agent call no hook on Bash");
  const spec = (await hook({ command }, c.dir))?.hookSpecificOutput;
  assert.equal(spec?.permissionDecision, "deny", `the cell didn't refuse \`${command}\``);
  assert.deepEqual(handed, [], `the cell took \`${command}\` to run`);
  x(this).first = { command, heard: String(spec.permissionDecisionReason) };
});

// ---- When ----

When(/^(Green|Red)'s agent calls Bash with `run_in_background: (true|false)` and the command `(.+)`$/, long, async function (stage: string, bg: string, command: string) {
  await calls(this, stage, command, bg === "true");
});

When(/^(Green|Red)'s agent calls Bash with the command `(.+)`$/, long, async function (stage: string, command: string) {
  await calls(this, stage, command, undefined);
});

// ---- what reads the call ----

function made(world: object): Ctx & { input: NonNullable<Ctx["input"]> } {
  const me = x(world);
  assert.ok(me.input, "the agent made no Bash call");
  settled(cell(world));
  return me as Ctx & { input: NonNullable<Ctx["input"]> };
}

function refused(me: Ctx): void {
  assert.equal(me.decision, "deny", `the cell didn't refuse \`${me.input!.command}\`: it ${me.own.length > 0 ? "ran in the agent's own shell" : "let it through"}`);
  assert.deepEqual(me.handed, [], `the cell took \`${me.input!.command}\` to run, rather than refuse it`);
}

/** Whether the suite ran, by the cell or in the agent's own shell. */
function ran(world: object, suite: string): string | null {
  const me = made(world);
  const own = me.own.find((o) => o.command.includes(suite));
  if (own) return `the agent's own shell ran \`${own.command}\``;
  if (entries(mine(world)).some((e) => e.cmd === key(suite) && e.event === "started")) return "the cell ran it";
  return null;
}

// ---- Then ----

Then("the cell refuses the call", function () {
  const me = made(this);
  // As an Action, after the call, it names what happens; the Thens after it read what came of it.
  if (me.stepType === "Action") return;
  refused(me);
});

Then("the cell does not refuse the call", function () {
  const me = made(this);
  assert.notEqual(me.decision, "deny", `the cell refused \`${me.input.command}\`:\n${me.heard}`);
});

Then(/^the cell runs the test run "([^"]+)" itself$/, function (suite: string) {
  const me = made(this);
  assert.deepEqual(me.handed, [me.input.command], `the cell didn't take \`${me.input.command}\` to run: ${me.own.length > 0 ? "it ran in the agent's own shell" : `the cell ${me.decision === "deny" ? "refused it" : "let it through"}`}`);
  assert.ok(entries(mine(this)).some((e) => e.cmd === key(suite) && e.event === "started"), `the cell took \`${me.input.command}\`, but "${suite}" never started`);
});

Then(/^the cell does not run `(.+)` itself$/, function (command: string) {
  const me = made(this);
  assert.ok(!me.handed.includes(command), `the cell took \`${command}\` to run`);
});

Then(/^the agent's own shell does not run `(.+)`$/, function (command: string) {
  const me = made(this);
  assert.ok(!me.own.some((o) => o.command === command), `the agent's own shell ran \`${command}\``);
});

Then(/^the agent's own shell runs `(.+)` in the background$/, function (command: string) {
  const me = made(this);
  assert.ok(me.own.some((o) => o.command === command && o.background), `the agent's own shell didn't run \`${command}\` in the background${me.decision === "deny" ? `: the cell said\n${me.heard}` : ""}`);
});

Then(/^the agent's own shell runs `(.+)`$/, function (command: string) {
  const me = made(this);
  assert.ok(me.own.some((o) => o.command === command), `the agent's own shell didn't run \`${command}\`${me.decision === "deny" ? `: the cell said\n${me.heard}` : ""}`);
});

Then(/^the agent hears that the cell runs `(.+)` for it, in the words an unwrapped background test run gets$/, function (command: string) {
  const me = made(this);
  assert.equal(me.heard, BACKGROUND_RUN_TAKEN(command), `the agent didn't hear that the cell runs \`${command}\` for it`);
});

Then(/^the agent hears no message from the cell about `(.+)`$/, function (command: string) {
  const me = made(this);
  assert.equal(me.heard, null, `the agent heard from the cell about \`${command}\`:\n${me.heard}`);
});

Then(/^"([^"]+)" does not run(?:, in the agent's shell or by the cell)?$/, function (suite: string) {
  const how = ran(this, suite);
  assert.equal(how, null, `"${suite}" ran: ${how}`);
});

Then(/^the agent hears the message a test run sent to the background with "&" or "nohup" gets, for `(.+)`$/, function (command: string) {
  const me = made(this);
  assert.equal(me.heard, SHELL_BACKGROUND_REFUSED(command), `the agent didn't hear the refusal a test run sent to the background gets, for \`${command}\`:\n${me.heard}`);
});

Then(/^that message tells the agent to call Bash again with `run_in_background: true` and no "&" or "nohup"$/, function () {
  const me = made(this);
  const text = me.heard ?? "";
  assert.ok(/call Bash again with `run_in_background: true`/.test(text) && /without the `&` or `nohup`/.test(text),
    `the message doesn't tell the agent to call Bash again with \`run_in_background: true\` and no "&" or "nohup":\n${text}`);
});

Then("the refusal it hears says the same as the first, with only the command changed", function () {
  const me = made(this);
  assert.ok(me.first, "no earlier call heard a refusal");
  assert.equal(me.heard, me.first.heard.split(me.first.command).join(me.input.command), "the refusal isn't the first's with only the command changed");
});

Then(/^no "([^"]+)" is running$/, function (suite: string) {
  const me = made(this);
  const own = me.own.find((o) => o.background && o.command.includes(suite));
  assert.equal(own, undefined, `"${suite}" is running in the agent's own shell, from \`${own?.command}\`, where no limit reaches it`);
  for (const e of entries(mine(this)).filter((e) => e.cmd === key(suite) && e.event === "started")) {
    const { ended } = runEntry(mine(this), suite);
    assert.ok(ended, `"${suite}" is still running`);
    let alive = true;
    try { process.kill(e.pid, 0); } catch { alive = false; }
    assert.ok(!alive, `"${suite}" is still running, as process ${e.pid}`);
  }
});

Then(/^(Green|Red) is not waiting on the log of "([^"]+)"$/, function (stage: string, suite: string) {
  made(this);
  const w = mine(this).wait;
  assert.ok(!w || w.how === "none" || w.how === "aborted" || w.how === "line", `${stage}'s agent is waiting on the log of "${suite}", which its own shell runs, and the stage never went on`);
});

/** The suite the agent's call runs, whose stand-in the run Thens read. */
const suiteOf = (world: object) => {
  const me = made(world);
  const s = suiteIn(me.input.command);
  assert.ok(s, `\`${me.input.command}\` runs no suite this file knows`);
  return s;
};

Then(/^the run is stopped at (\d+) minutes after it started$/, function (n: string) {
  const suite = suiteOf(this);
  const { ended } = runEntry(mine(this), suite);
  assert.ok(ended, `"${suite}" never ended`);
  assert.ok(ended.stopped, `the cell didn't stop "${suite}": it ran ${ended.minutes} minutes and ended by itself, with no limit on it`);
  assert.equal(ended.minutes, Number(n), `the cell stopped "${suite}" at ${ended.minutes} minutes`);
});

Then(/^the run is still running at (\d+) minutes after it started$/, function (n: string) {
  const suite = suiteOf(this);
  const { ended } = runEntry(mine(this), suite);
  assert.ok(ended, `"${suite}" never ended`);
  assert.ok(ended.minutes! > Number(n), `"${suite}" ended at ${ended.minutes} minutes`);
});

Then("the run is not stopped by the cell", function () {
  const suite = suiteOf(this);
  const { ended } = runEntry(mine(this), suite);
  assert.ok(ended, `"${suite}" never ended`);
  assert.ok(!ended.stopped, `the cell stopped "${suite}" at ${ended.minutes} minutes`);
});

Then(/^the result (Green|Red) goes on with says `(.+)` exited (\d+)$/, function (stage: string, command: string, n: string) {
  made(this);
  const text = result(this, stageOf(stage));
  assert.ok(saysExited(text, command, Number(n)), `the result ${stage} goes on with doesn't say \`${command}\` exited ${n}:\n${text}`);
});

Then(/^(Green|Red) gets the message a gate command gets when the cell stops it at its time limit of (\d+) minutes$/, function (stage: string, n: string) {
  const me = made(this);
  const text = result(this, stageOf(stage));
  // The gate's message, stoppedFinding's, with whatever it names the command's setting, up to the last of its output.
  const marker = "\u0000what\u0000";
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const gate = escape(stoppedFinding(marker, me.input.command, Number(n))).replace(escape(marker), ".*?");
  assert.match(text, new RegExp(gate, "s"), `${stage} didn't get the gate's message for \`${me.input.command}\` stopped at ${n} minutes:\n${text}`);
});

Then(/^(Green|Red) gets the message that says the cell stopped the run at its time limit of (\d+) minutes$/, function (stage: string, n: string) {
  const me = made(this);
  const text = result(this, stageOf(stage));
  assert.ok(saysStopped(text, me.input.command, Number(n)), `${stage} got no message that says the cell stopped \`${me.input.command}\` at its time limit of ${n} minutes:\n${text}`);
});

Then(/^(Green|Red) gets no message that says the cell stopped the run at its time limit$/, function (stage: string) {
  const me = made(this);
  const said = callsAfterWait(this, stageOf(stage)).find((p) => saysStopped(p, me.input.command));
  assert.equal(said, undefined, `${stage} got a message that says the cell stopped \`${me.input.command}\` at its time limit:\n${said}`);
});
