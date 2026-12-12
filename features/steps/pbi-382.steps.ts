// Step definitions for features/pbi-382-judged-dod-line-asked-again.feature.
//
// Every scenario runs PBI 18's engine harness from Green: a real temporary git repo cloned from a bare origin, a
// recording cell API, a scripted agent and a fake repo host. The Definition of Done is the Background's table, which
// PBI 18's step writes. The cell runs each `run:` command through a fake shell this file hands the engine: `npm test`
// and `npm run lint` exit with the code the scenario gives line 1's or line 2's command, 0 unless a step says
// otherwise, and every other command, such as Green's gate, runs in `sh` as the engine's own shell runs it.
//
// The fake judge. An ask to the judge is an agent call with no named agent that lists lines to judge as JSON lines,
// one per line, each starting `{"index":<n>,` and carrying a "criterion", as the engine's Definition of Done ask lists
// them today. The lines an ask names are those indexes. The judge answers an ask in this order:
//  - an ask about one line alone, with that line's "when asked about it alone" or "on every ask" answer;
//  - an ask about lines 3 and 4, with the "on every ask about lines 3 and 4" answers;
//  - the first ask of the run, with "the judge's first reply", and the second, with "the judge's second reply";
//  - any other ask, "passed" for each line it names.
// A reply is one JSON line per answer, {"index":<n>,"status":<status>,"reason":<reason>}, in the order the steps gave.
//
// "The cell checks the Definition of Done" reads the cell's first check: the asks before the cell first stored
// Definition of Done results through /policy-results, and those results. At "c0ffee1" the check is the same, with the
// item's PR, set up through PBI 229's steps, standing for the run's: the cell's context names PR 7, and the cell API's
// /ci-checks answers the checks PBI 229's steps reported on the PR's commit for the commit the cell checks.
//
// "The stage's findings" are the ones Green's second attempt is told its last attempt failed on, as PBI 389 reads
// them, and "that finding" is the one among them that says Definition of Done line <n> failed, up to the next one.
// "The question" is the question a transition of the cell carries. An answer is quoted when its reason appears with
// its status as the nearest status word before it on the same line, or, with none before it, just after it. The
// "Definition of Done line <n> failed" a finding starts with is no answer, so it's left out of that reading.
//
// PBI 229's and PBI 389's steps own some of this feature's words, such as "the cell checks the Definition of Done at
// Green" and "Definition of Done line {int} passes". In a @pbi-382 scenario they hand over to the functions this file
// exports.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sh, type Shell } from "../../src/cell/engine.ts";
import type { CiCheck } from "../../src/cell/engine.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";

type Status = "passed" | "failed";
type Answer = { index: number; status: Status; reason: string };
type Ask = { prompt: string; lines: number[]; /** Definition of Done results the cell had stored when it asked. */ stored: number };
type PolicyCall = { file: string; stageId: string; checkedSha: string; verdicts: { index: number; criterion: string; status: string; reason: string }[] };

type Ctx = {
  /** Exit codes of line 1's and line 2's commands, by command, and of any command another item's steps fake (PBI 408). */
  codes: Record<string, number>;
  /** Every command the cell's shell was handed, in order. */
  shellLog: string[];
  /** The answer, by status and reason, for a line no other step scripts, or null for "passed" with "judged". */
  otherwise: { status: Status; reason: string } | null;
  first: Answer[];
  second: Answer[];
  /** The answer for an ask about one line alone, by line. */
  alone: Map<number, Answer>;
  /** The answers for an ask about lines 3 and 4. */
  both: Answer[] | null;
  asks: Ask[];
  /** True once the check is at the item's PR's commit, as at "c0ffee1", rather than at Green before any PR. */
  atPr: boolean;
  ran: boolean;
  /** True when the scenario says every scenario of the item passes: each Green report is checked to say so. */
  allPass: boolean;
  /** How many Green reports were checked to have every scenario of the item passed. */
  greenReports: number;
};

const COMMANDS: Record<number, string> = { 1: "npm test", 2: "npm run lint" };
const STATUS = /\b(passed|failed|person)\b/gi;

function fresh(): Ctx {
  return { codes: {}, shellLog: [], otherwise: null, first: [], second: [], alone: new Map(), both: null, asks: [], atPr: false, ran: false, allPass: false, greenReports: 0 };
}

function mine(world: object): Ctx {
  const w = world as { pbi382?: Ctx };
  assert.ok(w.pbi382, "this isn't a PBI 382 scenario");
  return w.pbi382;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

Before({ tags: "@pbi-382" }, function () {
  (this as { pbi382?: Ctx }).pbi382 = fresh();
});

/** The lines an agent call asks the judge about, or null when it isn't an ask to the judge. */
function judgedLines(a: { prompt: string; agent?: string; mode?: string }): number[] | null {
  if (a.agent || a.mode === "judge") return null;
  const lines = [...String(a.prompt).matchAll(/^\{"index":(\d+),.*"criterion"/gm)].map((m) => Number(m[1]));
  return lines.length ? lines : null;
}

function reply(m: Ctx, lines: number[], k: number): Answer[] {
  const sorted = [...lines].sort((a, b) => a - b);
  if (sorted.length === 1 && m.alone.has(sorted[0]!)) return [m.alone.get(sorted[0]!)!];
  if (m.both && sorted.join(",") === "3,4") return m.both;
  if (k === 0 && m.first.length) return m.first;
  if (k === 1 && m.second.length) return m.second;
  return sorted.map((index) => ({ index, status: m.otherwise?.status ?? "passed", reason: m.otherwise?.reason ?? "judged" }));
}

function policyCalls(c: CellCtx): PolicyCall[] {
  return c.calls.filter((x) => x.route === "/policy-results" && x.body.file === "dod").map((x) => x.body as PolicyCall);
}

function install(world: object): void {
  const m = mine(world);
  const c = cell(world);
  c.nextStage = "green";
  // PBI 18's table step reads a "line" column as the line's text. This feature's table numbers its lines there, and
  // gives the text in "text".
  if (c.dodRows?.every((r) => r.text !== undefined)) c.dod = c.dodRows.map((r) => `- [ ] ${r.text}`).join("\n") + "\n";
  const shell: Shell = async (command, cwd, limitMs) => {
    m.shellLog.push(command);
    const own = Object.values(COMMANDS).includes(command.trim()) || command.trim() in m.codes;
    if (!own) return sh(command, cwd, limitMs);
    const code = m.codes[command.trim()] ?? 0;
    const out = `${command.trim()} ${code ? "failed" : "passed"}`;
    return { code, out, all: out };
  };
  c.deps = { ...(c.deps ?? {}), shell };
  if (m.atPr) {
    const pr = (world as { pbi229?: { pr: string[] | null; ci: Map<string, CiCheck[]> } }).pbi229;
    const at = pr?.pr?.at(-1) ?? null;
    c.context = { ...(c.context ?? {}), prNumber: 7 };
    c.prNumber = 7;
    c.apiExtra = { ...(c.apiExtra ?? {}), async ciChecks(_sha: string) { return at ? pr!.ci.get(at) ?? null : null; } };
  }
  c.agent = async (a, base) => {
    const lines = judgedLines(a);
    if (!lines) {
      const out = await base(a);
      if (m.allPass && c.stage === "green" && a.agent !== "factory-self-reviewer") {
        allPassed(c);
        m.greenReports++;
      }
      return out;
    }
    const k = m.asks.length;
    m.asks.push({ prompt: String(a.prompt), lines, stored: policyCalls(c).length });
    c.agentCalls.push({ stage: c.stage, prompt: a.prompt, agent: a.agent, mode: a.mode, webTools: a.webTools });
    const text = reply(m, lines, k).map((x) => JSON.stringify(x)).join("\n");
    return { ok: true, text, costUsd: 0.1, tokensIn: 10, tokensOut: 5, model: a.model, limit: null, usage: null, transcript: "{}\n" };
  };
}

async function runIt(world: object): Promise<void> {
  const m = mine(world);
  assert.ok(!m.ran, "the cell already ran in this scenario");
  m.ran = true;
  install(world);
  await runTheCell(world);
  if (m.allPass) assert.ok(m.greenReports > 0, "Green wrote no report to check every scenario of the item passed");
}

// ---- what reads the run ----

/** The asks of the cell's first Definition of Done check. */
function firstAsks(world: object): Ask[] {
  const m = mine(world);
  assert.ok(m.ran, "the cell didn't run");
  return m.asks.filter((a) => a.stored === 0);
}

function firstStored(world: object): PolicyCall {
  const m = mine(world);
  const c = cell(world);
  assert.ok(m.ran, "the cell didn't run");
  const stored = policyCalls(c)[0];
  assert.ok(stored, `the cell stored no Definition of Done results${c.error ? `, and failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}` : ""}`);
  return stored;
}

function verdict(world: object, n: number) {
  const v = firstStored(world).verdicts.find((x) => x.index === n);
  assert.ok(v, `the stored results have no line ${n}`);
  return v;
}

function secondAsk(world: object): Ask {
  const asks = firstAsks(world);
  assert.ok(asks.length >= 2, `the judge was asked ${asks.length} time(s) in the check`);
  return asks[1]!;
}

/** Green's implementation calls: each of its attempts makes one. */
function greenAttempts(c: CellCtx) {
  return c.agentCalls.filter((a) => a.stage === "green" && !a.agent && a.mode !== "judge" && judgedLines(a) === null);
}

function findings(world: object): string {
  const c = cell(world);
  assert.ok(mine(world).ran, "the cell didn't run");
  const tries = greenAttempts(c);
  assert.ok(tries.length >= 2, `Green ran ${tries.length} attempt(s), so no attempt was told what the first failed on`);
  return tries[1]!.prompt.split("## Your last attempt failed")[1] ?? "";
}

/** The finding in `text` that says line `n` failed, up to the next finding, without its opening words. */
function findingIn(text: string, n: number): string | null {
  const start = text.search(new RegExp(`Definition of Done line ${n} failed`));
  if (start < 0) return null;
  const rest = text.slice(start);
  const end = rest.search(/\n- /);
  return (end < 0 ? rest : rest.slice(0, end)).replace(new RegExp(`^Definition of Done line ${n} failed`), "");
}

function questions(c: CellCtx): string[] {
  return [...(c.earlierCalls ?? []), ...c.calls].filter((x) => x.route === "/transition" && x.body.question).map((x) => String(x.body.question.body ?? ""));
}

/** True when `text` quotes `reason` with `status` as the nearest status word before it on its line, or just after it. */
function quotes(text: string, status: string, reason: string): boolean {
  for (const line of text.split("\n")) {
    let from = 0;
    for (;;) {
      const at = line.indexOf(reason, from);
      if (at < 0) break;
      from = at + 1;
      const before = [...line.slice(0, at).matchAll(STATUS)].at(-1);
      if (before) {
        if (before[1]!.toLowerCase() === status && at - before.index! <= 80) return true;
        continue;
      }
      const after = new RegExp(STATUS.source, "i").exec(line.slice(at + reason.length, at + reason.length + 30));
      if (after && after[1]!.toLowerCase() === status) return true;
    }
  }
  return false;
}

const saysJudged = (text: string) => /\bjudged\b/i.test(text) && /\bnot run\b|\bwasn't run\b|\bwas not run\b|\bno command\b|\bnot by a command\b/i.test(text);

// ---- the functions PBI 229's and PBI 389's shared steps hand over to ----

export const pbi382 = {
  active: (world: object) => (world as { pbi382?: Ctx }).pbi382 !== undefined,
  /** PBI 408 runs its scenarios through this file's harness: this starts its context, as a @pbi-382 scenario's Before does. */
  start(world: object) {
    (world as { pbi382?: Ctx }).pbi382 ??= fresh();
  },
  /** The fake shell answers `command` with `code`, as it does line 1's and line 2's commands. */
  commandCode(world: object, command: string, code: number) {
    mine(world).codes[command.trim()] = code;
  },
  /** The judge answers any line no other step scripts with `status` and `reason`. */
  answerOtherwise(world: object, status: string, reason: string) {
    const a = answer(0, status, reason);
    mine(world).otherwise = { status: a.status, reason: a.reason };
  },
  /** The asks of the cell's first Definition of Done check. */
  firstAsks: (world: object) => firstAsks(world),
  /** Every command the cell's shell was handed. */
  shellLog(world: object) {
    const m = mine(world);
    assert.ok(m.ran, "the cell didn't run");
    return [...m.shellLog];
  },
  lineCode(world: object, n: number, code: number) {
    const cmd = COMMANDS[n];
    assert.ok(cmd, `line ${n} has no command`);
    mine(world).codes[cmd] = code;
  },
  /** PBI 399's "the cell runs Green" hands over here. */
  async runGreen(world: object) {
    await runIt(world);
  },
  async checkAt(world: object, label: string | null) {
    const m = mine(world);
    if (label !== null) {
      const pr = (world as { pbi229?: { pr: string[] | null } }).pbi229?.pr;
      assert.ok(pr?.includes(label), `the item's PR isn't at commit "${label}"`);
      m.atPr = true;
    }
    await runIt(world);
  },
  passes(world: object, n: number, reason?: string) {
    const v = verdict(world, n);
    assert.equal(v.status, "passed", `line ${n} ${v.status}: ${v.reason}`);
    if (reason !== undefined) assert.equal(v.reason, reason);
  },
  fails(world: object, n: number) {
    const v = verdict(world, n);
    assert.equal(v.status, "failed", `line ${n} ${v.status}: ${v.reason}`);
  },
  failsWith(world: object, n: number, start: string) {
    const v = verdict(world, n);
    assert.equal(v.status, "failed", `line ${n} ${v.status}: ${v.reason}`);
    assert.ok(v.reason.startsWith(start), `line ${n}'s reason doesn't start "${start}": ${v.reason}`);
  },
  reasonNamesCheck(world: object, n: number, name: string, url: string) {
    const v = verdict(world, n);
    assert.ok(new RegExp(`(^|[^\\w-])${name.replace(/[-.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`).test(v.reason), `line ${n}'s reason doesn't name the check "${name}": ${v.reason}`);
    assert.ok(v.reason.includes(url), `line ${n}'s reason doesn't give ${url}: ${v.reason}`);
  },
  findingsDontName(world: object, n: number) {
    firstStored(world);
    const c = cell(world);
    const tries = greenAttempts(c);
    const told = tries.slice(1).map((t) => t.prompt.split("## Your last attempt failed")[1] ?? "").join("\n");
    assert.ok(!new RegExp(`Definition of Done line ${n}\\b`).test(told), `the stage's findings name Definition of Done line ${n}:\n${told}`);
  },
  findingsSayFailed(world: object, n: number) {
    const f = findings(world);
    assert.ok(findingIn(f, n) !== null, `Green's second attempt wasn't told Definition of Done line ${n} failed:\n${f || "(no findings)"}`);
  },
};

// ---- Given: the judge's replies ----

const answer = (index: number, status: string, reason: string): Answer => {
  assert.ok(status === "passed" || status === "failed", `"${status}" isn't a status the judge gives`);
  return { index, status, reason };
};

Given("the judge's first reply answers line {int} {string} with the reason {string}", function (n: number, status: string, reason: string) {
  mine(this).first.push(answer(n, status, reason));
});

Given("the judge's first reply also answers line {int} {string} with the reason {string}", function (n: number, status: string, reason: string) {
  const m = mine(this);
  assert.ok(m.first.some((a) => a.index === n), `the judge's first reply doesn't answer line ${n} yet`);
  m.first.push(answer(n, status, reason));
});

Given("the judge's second reply answers line {int} {string} with the reason {string}", function (n: number, status: string, reason: string) {
  mine(this).second.push(answer(n, status, reason));
});

Given("the judge answers line {int} {string} with the reason {string} when asked about it alone", function (n: number, status: string, reason: string) {
  mine(this).alone.set(n, answer(n, status, reason));
});

Given("on every ask about line {int} alone the judge answers {string} with the reason {string}", function (n: number, status: string, reason: string) {
  mine(this).alone.set(n, answer(n, status, reason));
});

Given("on every ask about lines {int} and {int} the judge answers line {int} {string} with the reason {string} and line {int} {string}", function (a: number, b: number, n: number, status: string, reason: string, n2: number, status2: string) {
  assert.deepEqual([a, b], [3, 4], "the fake judge scripts asks about lines 3 and 4");
  mine(this).both = [answer(n, status, reason), answer(n2, status2, "judged")];
});

Given("every scenario of the item passes", function () {
  // PBI 18's scripted Green writes the report Green's gate reads. Each time it does, the agent call this file wraps
  // checks that report has every scenario of the item passed (allPassed), and the run checks there was such a report.
  const m = mine(this);
  const c = cell(this);
  assert.ok(c.scenarios.length > 0, "the item has no scenarios");
  assert.ok(!c.greenAtRed, "the run is set up with a scenario that passes at Red");
  m.allPass = true;
});

/** Asserts the cucumber report holds every one of the item's scenarios, with every step passed. */
function allPassed(c: CellCtx): void {
  const msgs = readFileSync(join(c.fixtures, "run.ndjson"), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const named = new Set(msgs.filter((x) => x.pickle).map((x) => String(x.pickle.name)));
  for (const s of c.scenarios) assert.ok(named.has(s.name), `Green's report has no scenario "${s.name}"`);
  const steps = msgs.filter((x) => x.testStepFinished).map((x) => String(x.testStepFinished.testStepResult?.status));
  assert.ok(steps.length > 0, "Green's report has no steps");
  assert.ok(steps.every((st) => st === "PASSED"), `Green's report has a step that didn't pass: ${steps.join(", ")}`);
}

// ---- Then: the asks ----

Then("the judge was asked once", function () {
  const asks = firstAsks(this);
  assert.equal(asks.length, 1, `the judge was asked ${asks.length} times in the check:\n${asks.map((a) => a.lines.join(", ")).join("\n")}`);
});

Then("the judge was asked twice", function () {
  const asks = firstAsks(this);
  assert.equal(asks.length, 2, `the judge was asked ${asks.length} time(s) in the check, about lines: ${asks.map((a) => `[${a.lines.join(", ")}]`).join(" ")}`);
});

Then("the judge was asked about line {int} alone once", function (n: number) {
  const asks = firstAsks(this);
  const alone = asks.filter((a) => a.lines.length === 1 && a.lines[0] === n);
  assert.equal(alone.length, 1, `the judge was asked about line ${n} alone ${alone.length} time(s); it was asked about lines: ${asks.map((a) => `[${a.lines.join(", ")}]`).join(" ")}`);
});

Then("the second ask names Definition of Done line {int}", function (n: number) {
  const a = secondAsk(this);
  assert.ok(a.lines.includes(n), `the second ask names lines [${a.lines.join(", ")}], not line ${n}`);
});

Then("the second ask doesn't name Definition of Done line {int}", function (n: number) {
  const a = secondAsk(this);
  assert.ok(!a.lines.includes(n), `the second ask names line ${n}: [${a.lines.join(", ")}]`);
});

Then("the second ask quotes the earlier answer for line {int}, {string} with the reason {string}", function (n: number, status: string, reason: string) {
  const a = secondAsk(this);
  assert.ok(a.lines.includes(n), `the second ask isn't about line ${n}`);
  assert.ok(quotes(a.prompt, status, reason), `the second ask doesn't quote the answer "${status}" with the reason "${reason}":\n${a.prompt}`);
});

Then("no ask to the judge names Definition of Done line {int}", function (n: number) {
  const m = mine(this);
  assert.ok(m.ran, "the cell didn't run");
  const naming = m.asks.filter((a) => a.lines.includes(n));
  assert.deepEqual(naming.map((a) => a.lines), [], `an ask to the judge names line ${n}`);
});

// ---- Then: the finding ----

function thatFinding(world: object, n = 3): string {
  const f = findings(world);
  const hit = findingIn(f, n);
  assert.ok(hit !== null, `no finding says Definition of Done line ${n} failed:\n${f || "(no findings)"}`);
  return hit;
}

Then(/^that finding quotes (?:the first|the second|an earlier) answer, "([^"]+)" with the reason "([^"]+)"$/, function (status: string, reason: string) {
  const f = thatFinding(this);
  assert.ok(quotes(f, status, reason), `the finding doesn't quote the answer "${status}" with the reason "${reason}":\n${f}`);
});

Then("that finding says the line was judged, not run", function () {
  const f = thatFinding(this);
  assert.ok(saysJudged(f), `the finding doesn't say the line was judged, not run:\n${f}`);
});

// ---- Then: Green ----

Then("Green passes on its first attempt", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const ends = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started");
  assert.ok(ends.length, "Green never ended an attempt");
  assert.deepEqual(ends.map((x) => `${x.body.attempt}: ${x.body.status}`), [`${ends[0]!.body.attempt}: passed`],
    `Green's attempts ended: ${ends.map((x) => `${x.body.attempt}: ${x.body.status}${x.body.message ? ` (${String(x.body.message).slice(0, 200)})` : ""}`).join("; ")}`);
  assert.equal(greenAttempts(c).length, 1, `Green made ${greenAttempts(c).length} attempts`);
});

Then("Green fails after its attempts", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const ends = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started");
  assert.ok(ends.length > 1 && ends.every((x) => x.body.status === "failed"), `Green's attempts ended: ${ends.map((x) => x.body.status).join(", ")}`);
  const t = c.calls.filter((x) => x.route === "/transition").at(-1);
  assert.ok(t, "the cell sent no transition");
  const q = String(t.body.question?.body ?? "");
  assert.ok(t.body.event === "retries_exhausted" || /Green failed after/i.test(q), `the cell's last transition, ${t.body.event}, doesn't say Green failed after its attempts`);
});

// ---- Then: the question ----

function theQuestion(world: object, n = 3): string {
  const c = cell(world);
  assert.ok(mine(world).ran, "the cell didn't run");
  const qs = questions(c);
  const q = qs.find((x) => new RegExp(`Definition of Done line ${n}\\b`).test(x));
  assert.ok(q, `no question the stage asked names Definition of Done line ${n}; its questions: ${JSON.stringify(qs)}`);
  return findingIn(q, n) ?? q;
}

Then("the stage asks a question that names Definition of Done line {int}", function (n: number) {
  theQuestion(this, n);
});

Then("the question quotes the answer {string} with the reason {string}", function (status: string, reason: string) {
  const q = theQuestion(this);
  assert.ok(quotes(q, status, reason), `the question doesn't quote the answer "${status}" with the reason "${reason}":\n${q}`);
});

Then("the question says the line was judged, not run", function () {
  const q = theQuestion(this);
  assert.ok(saysJudged(q), `the question doesn't say the line was judged, not run:\n${q}`);
});
