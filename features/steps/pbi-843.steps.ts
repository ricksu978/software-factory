// Step definitions for features/pbi-843-feature-change-in-any-result-of-a-session.feature.
//
// The scenarios run PBI 18's engine harness through PBI 152's and PBI 364's steps: item 482's feature files locked at a
// fresh lock commit, every push logged, and each stage's agent scripted call by call. "A run for item 482 that resumes
// at ..." is PBI 152's step, as are "the owner is asked no question" and the Thens on the branch. The agent's edit to a
// locked file, "the green agent's report asks to change ...", the move to FeatureChangeRequest, the request's files and
// the PBI comment are PBI 364's.
//
// On top of them, this file scripts a stage's session to end more than once, in either of the two ways the feature
// names:
// - Over several calls. A call that starts a test run in the background hands it to the cell by the call's
//   `backgroundRun` (src/agent/run.ts's AgentArgs), as PBI 437's agent does, and ends with its result. The cell runs the
//   test run, a stand-in that prints one line and exits 0, then resumes the session with a call that hands it the run's
//   result (src/cell/engine.ts's `ask`). The stage's nth call of the session ends with the session's nth result: the
//   result's text is what the scenario says, or the default agent's answer, with one `FEATURE CHANGE: <path>: <reason>`
//   line after it for each file the scenario has that result ask for. "The last result" is the call after the last test
//   run's.
// - In one call. The call's messages are SDK messages folded by src/agent/run.ts's foldMessages, as runAgent folds a
//   real call's: a first turn ending with a result, a task notification for a background task the cell didn't take
//   over, and a second turn ending with its own result. Whatever foldMessages gives back is the call's AgentResult. The
//   cell reads every result the fold keeps, so a fold that keeps only the last result loses the first turn's request.
//
// The contract these steps set up, which the code reads:
// - Each `FEATURE CHANGE: <path>: <reason>` line in any result of the stage's session asks for the change. A path named
//   in more than one result is asked for once, with the reason the later result gives.
// - The stage's message, `message` on its attempt's `/stage` report, is still the session's last result.
import { Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { foldMessages } from "../../src/agent/run.ts";
import type { FeatureChangeFile } from "../../src/core/feature-change.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ensure, ranClean } from "./pbi-152.steps.ts";

type Role = "red" | "green" | "address";
/** One result of a stage's session: what it says in place of the default answer, and its FEATURE CHANGE lines. */
type Result = { says?: string; lines: string[] };
/** Which result of the session: its place, from 1, or the last one, the call after the last test run's. */
type Which = number | "last";

type Ctx = {
  wrapped: boolean;
  /** How many test runs each role's session starts in the background, one on each of its first calls. */
  runs: Map<Role, number>;
  results: { role: Role; which: Which; result: Result }[];
  /** The single-call scenario: each turn of the role's one call, in order. */
  turns: Map<Role, Result[]>;
  /** Whether the single-call scenario's messages are folded the way runAgent folds a real call's. */
  folded: boolean;
};

const RUN = "echo '1 scenario (1 passed)'";

function mine(world: object): Ctx {
  const w = world as { pbi843?: Ctx };
  w.pbi843 ??= { wrapped: false, runs: new Map(), results: [], turns: new Map(), folded: false };
  return w.pbi843;
}

const roleOf = (stage: string): Role => {
  const r = ({ red: "red", green: "green", address: "address" } as Record<string, Role>)[stage];
  assert.ok(r, `no agent role for the ${stage} stage`);
  return r;
};

const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3 };

function whichOf(word: string): Which {
  if (word === "last") return "last";
  const n = ORDINALS[word];
  assert.ok(n, `no result is called "${word}"`);
  return n;
}

const ask = (path: string, reason: string) => `FEATURE CHANGE: ${path}: ${reason}`;

/** The text of a result: what it says, or the default agent's answer, then its FEATURE CHANGE lines. */
function textOf(base: string, r: Result): string {
  const said = r.says === undefined ? base : r.says;
  return r.lines.length ? [said, "", ...r.lines].join("\n") : said;
}

let sessions = 0;

/** SDK messages of one call whose turns each end with a result, the turns after the first started by a task notification. */
function callMessages(texts: string[]): SDKMessage[] {
  const session = `pbi-843-session-${++sessions}`;
  const out: Record<string, unknown>[] = [{ type: "system", subtype: "init", session_id: session, uuid: `${session}-init` }];
  texts.forEach((text, i) => {
    if (i > 0) {
      out.push({
        type: "system", subtype: "task_notification", task_id: `task-${i}`, status: "completed", output_file: `/tmp/${session}-task-${i}.out`,
        summary: "The background task finished", session_id: session, uuid: `${session}-note-${i}`,
      });
    }
    out.push({
      type: "assistant", session_id: session, uuid: `${session}-a-${i}`, parent_tool_use_id: null,
      message: { id: `${session}-msg-${i}`, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } },
    });
    out.push({
      type: "result", subtype: "success", is_error: false, result: text, session_id: session, uuid: `${session}-r-${i}`,
      duration_ms: 1000, duration_api_ms: 900, num_turns: 1, total_cost_usd: 0.5 * (i + 1), stop_reason: "end_turn",
      usage: { input_tokens: 10 * (i + 1), output_tokens: 5 * (i + 1) },
      modelUsage: { "claude-test": { inputTokens: 10 * (i + 1), outputTokens: 5 * (i + 1), cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.5 * (i + 1) } },
      permission_denials: [],
    });
  });
  return out as unknown as SDKMessage[];
}

async function* stream(msgs: SDKMessage[]): AsyncIterable<SDKMessage> {
  for (const m of msgs) yield m;
}

/**
 * PBI 152's scripted agent, with each scripted role's calls starting the scenario's background test runs and ending
 * with the scenario's results. PBI 152's agent records each call's role and count, read just after it ran.
 */
function harness(world: object): { c: CellCtx; x: Ctx } {
  const { c, m } = ensure(world);
  const x = mine(world);
  if (x.wrapped) return { c, x };
  x.wrapped = true;
  const inner = c.agent!;
  c.agent = async (a, base) => {
    const r = await inner(a, base);
    const seen = m.seen.at(-1);
    if (!seen || !["red", "green", "address"].includes(seen.role)) return r;
    const role = seen.role as Role;
    const turns = x.turns.get(role);
    if (turns && seen.n === 1) {
      assert.ok(x.folded, "the single call's messages aren't read the way a real agent call reads them");
      const folded = await foldMessages(stream(callMessages(turns.map((t) => textOf(String(r.text ?? ""), t)))));
      return { ...folded, model: a.model };
    }
    const runs = x.runs.get(role) ?? 0;
    const scripted = x.results.filter((p) => p.role === role);
    if (!runs && !scripted.length) return r;
    // One session across the calls, as a real agent's, so the cell resumes it with the run's result, not the brief.
    if (runs) r.sessionId = `pbi-843-${role}-session`;
    if (seen.n <= runs) {
      assert.equal(typeof a.backgroundRun, "function", `the cell gave the ${role} agent's call no hand on a background test run`);
      a.backgroundRun(RUN);
    }
    const which = scripted.filter((p) => p.which === seen.n || (p.which === "last" && seen.n === runs + 1));
    if (which.length) {
      const result: Result = { says: which.map((p) => p.result.says).filter((s) => s !== undefined).at(-1), lines: which.flatMap((p) => p.result.lines) };
      r.text = textOf(String(r.text ?? ""), result);
    }
    return r;
  };
  return { c, x };
}

function script(world: object, stage: string, which: Which, result: Result) {
  harness(world).x.results.push({ role: roleOf(stage), which, result });
}

// ---- the session's results over several calls ----

Given("the {word} agent starts a test run in the background", function (stage: string) {
  harness(this).x.runs.set(roleOf(stage), 1);
});

Given("the {word} agent starts two test runs in the background, one after the other", function (stage: string) {
  harness(this).x.runs.set(roleOf(stage), 2);
});

Given("the {word} agent's {word} result asks to change {string} because {string}", function (stage: string, which: string, path: string, reason: string) {
  script(this, stage, whichOf(which), { lines: [ask(path, reason)] });
});

Given("the {word} agent's {word} result asks to change no feature file", function (stage: string, which: string) {
  script(this, stage, whichOf(which), { lines: [] });
});

Given("the {word} agent's last result, after the test run's result, asks to change no feature file", function (stage: string) {
  script(this, stage, "last", { lines: [] });
});

Given("the {word} agent's first result says {string} and asks to change no feature file", function (stage: string, says: string) {
  script(this, stage, 1, { says, lines: [] });
});

Given("the {word} agent's last result, after the test run's result, says {string} and asks to change no feature file", function (stage: string, says: string) {
  script(this, stage, "last", { says, lines: [] });
});

Given("the green agent's report asks to change no feature file", function () {
  // The green agent's one answer is the default one, which names no feature change, and no earlier step queued one.
  const { x } = harness(this);
  const w = this as { pbi364?: { reports: { role: string; line: string }[] } };
  const queued = [...(w.pbi364?.reports ?? []).filter((p) => p.role === "green").map((p) => p.line), ...x.results.filter((p) => p.role === "green").flatMap((p) => p.result.lines)];
  assert.deepEqual(queued, [], `the green agent's report already asks for a feature change: ${queued.join("; ")}`);
  assert.equal(x.runs.get("green") ?? 0, 0, "the green agent's session ends more than once");
});

// ---- the session's results in one call ----

Given("the green agent's one call ends its first turn with a result that asks to change {string} because {string}", function (path: string, reason: string) {
  const { x } = harness(this);
  x.turns.set("green", [{ lines: [ask(path, reason)] }]);
});

Given("a background task the cell didn't take over then finishes, and its notification starts a second turn in the same call", function () {
  const turns = harness(this).x.turns.get("green");
  assert.ok(turns?.length === 1, "the green agent's call has no first turn");
  turns.push({ lines: [] });
});

Given("that second turn's result asks to change no feature file", function () {
  const turns = harness(this).x.turns.get("green");
  assert.ok(turns?.length === 2, "the green agent's call has no second turn");
  turns[1] = { lines: [] };
});

Given("the call's messages are read the way a real agent call reads them", function () {
  harness(this).x.folded = true;
});

// ---- the request ----

function transitions(c: CellCtx): Record<string, any>[] {
  return c.calls.filter((y) => y.route === "/transition").map((y) => y.body);
}

function requestFiles(world: object): FeatureChangeFile[] {
  const { c } = harness(world);
  ranClean(c);
  const t = transitions(c).find((b) => b.event === "feature_change_requested");
  assert.ok(t, `the cell sent no feature change request; its transitions: ${transitions(c).map((b) => b.event).join(", ") || "none"}`);
  assert.ok(Array.isArray(t.featureChange) && t.featureChange.length > 0, `the request names no file: ${JSON.stringify(t)}`);
  return t.featureChange;
}

Then("the request names {string} exactly once", function (path: string) {
  const files = requestFiles(this);
  const named = files.filter((f) => f.path === path).length;
  assert.equal(named, 1, `the request names ${path} ${named} times; it names ${files.map((f) => f.path).join(", ")}`);
});

Then("the request does not give the reason {string}", function (reason: string) {
  const files = requestFiles(this);
  const giving = files.filter((f) => f.reason === reason || f.reason.includes(reason));
  assert.deepEqual(giving.map((f) => f.path), [], `the request gives the reason "${reason}"`);
});

// ---- the comment on the PBI ----

async function theComment(world: object): Promise<string> {
  const board = (world as { pbi364?: { board?: { comments(id: string): Promise<string[]> } } }).pbi364?.board;
  assert.ok(board, "the factory never handled the move");
  const all = await board.comments("482");
  const found = all.filter((body) => /\bfeatures\/\S+\.feature\b/.test(body) || /feature change/i.test(body));
  assert.equal(found.length, 1, `item 482 has ${found.length} comments for the feature change request`);
  return found[0]!;
}

Then("the comment names {string} exactly once", async function (path: string) {
  const comment = await theComment(this);
  const named = comment.split(path).length - 1;
  assert.equal(named, 1, `the comment names ${path} ${named} times:\n${comment}`);
});

Then("the comment does not give the reason {string}", async function (reason: string) {
  const comment = await theComment(this);
  assert.ok(!comment.includes(reason), `the comment gives the reason "${reason}":\n${comment}`);
});

// ---- the stage's message ----

function greenMessage(world: object): string {
  const { c } = harness(world);
  ranClean(c);
  const reports = c.calls.filter((y) => y.route === "/stage" && y.body.stageId === "green" && y.body.status !== "started").map((y) => y.body);
  assert.ok(reports.length > 0, "the green stage reported no attempt");
  return String(reports.at(-1)!.message ?? "");
}

Then("the green attempt's message holds {string}", function (text: string) {
  const message = greenMessage(this);
  assert.ok(message.includes(text), `the green attempt's message doesn't hold "${text}": ${message}`);
});

Then("the green attempt's message doesn't hold {string}", function (text: string) {
  const message = greenMessage(this);
  assert.ok(!message.includes(text), `the green attempt's message holds "${text}": ${message}`);
});
