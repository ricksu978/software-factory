// Step definitions for features/pbi-1091-scenarios-hold-on-the-default-branch-after-merge.feature.
//
// The cell scenarios run PBI 18's engine harness: a real temporary git repo cloned from a bare origin, a recording cell
// API, a scripted agent and a fake repo host. A brief is the prompt of the engine's agent call: Specify's is each call
// the engine makes at the specify stage with no named agent, the self-reviewer's each call naming
// "factory-self-reviewer", and the PR reviewer's each call naming "factory-pr-reviewer", as PBI 128's harness records it.
//
// Other features' steps are reused, and hand a @pbi-1091 scenario to this file through `pbi1091` on the world, which
// this file's Before sets: PBI 173's "the cell runs the <stage> stage", PBI 358's "item <n> waits for sign-off on
// scenarios at <sha>", "item <n> was unlocked from InReview by <login> with the reason <r>" and "a cell runs the
// <stage> stage for item <n>", and PBI 500's "a cell next claims item <n> and runs the <stage> stage". Here they need
// no control plane: sign-off with /changes and an unlock are the claim's decision, of kind "changes" or "unlocked",
// on a run whose branch already holds the signed-off feature file, as the control plane hands them to the cell. PBI
// 152's "a run for item 482 that resumes at self-review" and its self-reviewer's rounds, and PBI 433's "the item's
// text appears only inside the fenced item data", are reused as they are.
//
// The contract these steps set up, which the code reads:
// - A rule "says" something when one block of the brief says it: a bullet, or a paragraph between blank lines. So the
//   four things a scenario may not ask about sit in the same block as the words that forbid asking.
// - Specify's agent reports a criterion only the item's own branch, diff, PR or merge base can show as a line of its
//   reply, `CRITERION CHANGE: @ac-N: <why>`, one line per criterion. The engine then asks the Product Owner, in a
//   needs_input question, to change each criterion so reported, naming its tag and quoting its text, and asks for no
//   sign-off and locks no feature file in that claim.
// - The scripted Specify agent writes only the scenarios a step names. When a retry's brief says "no scenario carries
//   @ac-N", it gives in and writes a scenario for @ac-N that checks the item's diff, as an agent pressed by the
//   traceability check would, and as the scenarios of #997 and #1072 came to be.
// - The readiness scenarios read this repo's own `.factory/dor.md`: its line 1 is its first `- [ ] ` line, which the
//   readiness judge's prompt lists as criterion index 1.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeBacklog } from "../../src/adapters/fake.ts";
import type { FactoryItem } from "../../src/adapters/types.ts";
import { judgePrompt } from "../../src/agent/run.ts";
import { gate, type GateResult } from "../../src/gate/readiness.ts";
import { loadPolicy, parseCriteria, type Policy, type PolicyName } from "../../src/policy/policy.ts";
import { ctx as pr128, REVIEWER } from "./pbi-128.steps.ts";
import { commitWork, runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const FEATURE = "features/pbi-482.feature";
const BRANCH = "factory/pbi-482-r1";
const PR = 57;
const SELF_REVIEWER = "factory-self-reviewer";
const DOR = ".factory/dor.md";

type Written = { tag: string; name: string };

type Mine = {
  /** The scenarios Specify's agent writes, by criterion tag. */
  writes: Written[];
  /** What Specify's agent reports, by criterion tag: why only the item's own branch, diff or PR can show it. */
  reports: Map<string, string>;
  /** The item's acceptance criteria, when a step set them, in order. */
  criteria?: string[];
  /** The item's title, when a step set it. */
  title?: string;
  /** The repo's own .factory/scenarios.md, when it has one. */
  scenariosGuide?: string;
  /** The claim's decision, as sign-off or an unlock leaves it. */
  decision?: { kind: "changes" | "unlocked"; text: string };
  /** Commits by the labels the feature gives them. */
  labels: Map<string, string>;
  /** The readiness scenarios. */
  item?: FactoryItem;
  judgeReply?: (dor: Policy) => string;
  outcome?: GateResult;
  gateError?: unknown;
  runStage(stage: string): Promise<void>;
  signOffWaits(n: string, sha: string): void;
  unlocked(n: string, by: string | undefined, reason: string): void;
  claimAndRun(n: string, stage: string): Promise<void>;
  prReviewRuns(n: string): Promise<void>;
};

function mine(world: object): Mine {
  const m = (world as { pbi1091?: Mine }).pbi1091;
  assert.ok(m, "not a @pbi-1091 scenario");
  return m;
}

function cell(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

Before({ tags: "@pbi-1091" }, function () {
  enterCell(this, ["specify", "self-review"]);
});

/**
 * Hands the shared steps of a scenario to this file's cell, which runs the stages `stages` names through PBI 173's
 * "the cell runs the <stage> stage". #1209's brief scenarios run on it too, with Red and Green as well.
 */
export function enterCell(world: object, stages: string[]): void {
  const m: Mine = {
    writes: [], reports: new Map(), labels: new Map(),
    async runStage(stage) {
      const s = stage.replace(/^"|"$/g, "");
      if (stages.includes(s)) return run(world);
      throw new Error(`no @pbi-1091 cell runs the "${s}" stage this way`);
    },
    signOffWaits(_n, sha) {
      const c = setUp(world, "specify", true);
      m.labels.set(sha, c.lockSha!);
    },
    unlocked(_n, _by, reason) {
      setUp(world, "specify", true);
      m.decision = { kind: "unlocked", text: reason };
    },
    async claimAndRun(_n, stage) {
      assert.equal(stage, "specify", `no @pbi-1091 claim runs the "${stage}" stage`);
      await run(world);
    },
    async prReviewRuns() {
      await run(world);
    },
  };
  (world as { pbi1091?: Mine }).pbi1091 = m;
}

// ---- the run ----

/** Report lines as PBI 18's harness writes them, one Action and one Outcome step per scenario. */
function report(scenarios: Written[]): string {
  return scenarios.flatMap((s, i) => [
    { pickle: { id: `p${i}`, name: s.name, tags: [{ name: "@pbi-482" }, { name: s.tag }],
      steps: [{ id: `s${i}a`, type: "Action", text: "the thing runs" }, { id: `s${i}b`, type: "Outcome", text: "it works" }] } },
    { testCase: { id: `c${i}`, pickleId: `p${i}`, testSteps: [{ id: `t${i}a`, pickleStepId: `s${i}a` }, { id: `t${i}b`, pickleStepId: `s${i}b` }] } },
    { testCaseStarted: { id: `r${i}`, testCaseId: `c${i}` } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}a`, testStepResult: { status: "PASSED" } } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}b`, testStepResult: { status: "FAILED", message: "AssertionError" } } },
  ].map((x) => JSON.stringify(x))).join("\n") + "\n";
}

function featureOf(scenarios: Written[]): string {
  return ["@pbi-482", "Feature: Item 482", "",
    ...scenarios.flatMap((s) => [`  ${s.tag}`, `  Scenario: ${s.name}`, "    When the thing runs", "    Then it works", ""])].join("\n");
}

function policy(name: PolicyName, text: string): Policy {
  return { name, source: "repo", sha: name, text, criteria: name === "scenarios" || name === "risk" ? [] : parseCriteria(text) };
}

/** Runs PBI 18's engine with what this scenario's steps set up. */
async function run(world: object): Promise<void> {
  const c = cell(world);
  const m = mine(world);
  if (m.decision) c.decision = m.decision;
  if (m.criteria) c.criteria = m.criteria.length;
  c.context = { ...c.context, ...(m.criteria ? { acceptanceCriteria: m.criteria } : {}), ...(m.title ? { title: m.title } : {}) };
  if (m.scenariosGuide !== undefined) {
    c.deps = { ...c.deps, policies: { scenarios: policy("scenarios", m.scenariosGuide), prReview: policy("pr-review", "- [ ] Code is readable.\n"),
      risk: policy("risk", "Low by default.\n"), dod: policy("dod", c.dod) } };
  }
  if (m.writes.length || m.reports.size) {
    const scripted = c.agent;
    c.agent = async (a: { prompt: string; agent?: string; mode: string; cwd: string }, base) => {
      const r = scripted ? await scripted(a, base) : await base(a);
      if (c.stage !== "specify" || a.agent || /^\{"index":\d+,"criterion":/m.test(a.prompt)) return r;
      // A retry pressed by the traceability check gives in, and writes a scenario for each criterion it names.
      const pressed = [...a.prompt.matchAll(/no scenario carries (@ac-\d+)/g)].map((x) => x[1]!);
      for (const tag of pressed) if (!m.writes.some((w) => w.tag === tag)) m.writes.push({ tag, name: `The item's diff shows ${tag}` });
      const writes = [...m.writes].sort((x, y) => x.tag.localeCompare(y.tag, undefined, { numeric: true }));
      mkdirSync(join(a.cwd, "features"), { recursive: true });
      writeFileSync(join(a.cwd, FEATURE), featureOf(writes));
      writeFileSync(join(c.fixtures, "parse.ndjson"), report(writes));
      writeFileSync(join(c.fixtures, "run.ndjson"), report(writes));
      const lines = [...m.reports].map(([tag, why]) => `CRITERION CHANGE: ${tag}: ${why}`);
      return { ...r, text: [...lines, "done"].join("\n") };
    };
  }
  await runTheCell(world);
}

Given("a run for item {int} that starts at specify", function (_item: number) {
  setUp(this, "specify", false);
});

Given("item {int}'s text says {string}", function (_item: number, text: string) {
  mine(this).title = text;
});

Given("the owner replied {string} to the sign-off", function (reply: string) {
  const m = /^\/changes\s+(.*)$/.exec(reply);
  assert.ok(m, `"${reply}" isn't a /changes reply`);
  mine(this).decision = { kind: "changes", text: m[1]! };
});

Given("the repo has its own {string} that says nothing about branches", function (path: string) {
  assert.equal(path, ".factory/scenarios.md");
  const guide = "# Writing scenarios\n\n- Write in the customer's words.\n- One behaviour per scenario.\n";
  mine(this).scenariosGuide = guide;
  const c = cell(this);
  mkdirSync(join(c.dir, ".factory"), { recursive: true });
  writeFileSync(join(c.dir, path), guide);
  commitWork(c.dir, "the team's scenario guide", path);
});

Given("item {int} has these acceptance criteria:", function (_item: number, table: DataTable) {
  const rows = table.hashes();
  rows.forEach((r, i) => assert.equal(r.criterion, `@ac-${i + 1}`, "the criteria are numbered in order"));
  mine(this).criteria = rows.map((r) => r.text!.trim());
});

Given("item {int} also has the acceptance criterion {string} {string}", function (_item: number, tag: string, text: string) {
  const m = mine(this);
  assert.ok(m.criteria, "the item has no acceptance criteria yet");
  assert.equal(tag, `@ac-${m.criteria.length + 1}`, "the criteria are numbered in order");
  m.criteria.push(text);
});

Given("item {int}'s criterion {string} reads {string}", function (_item: number, tag: string, text: string) {
  const m = mine(this);
  assert.ok(m.criteria, "the item has no acceptance criteria yet");
  const i = Number(/^@ac-(\d+)$/.exec(tag)?.[1]) - 1;
  assert.ok(i >= 0 && i < m.criteria.length, `the item has no criterion ${tag}`);
  m.criteria[i] = text;
});

Given("Specify's agent writes a scenario tagged {string}", function (tag: string) {
  mine(this).writes.push({ tag, name: `Criterion ${tag} holds` });
});

Given("Specify's agent writes a scenario tagged {string} that checks the item's diff", function (tag: string) {
  mine(this).writes.push({ tag, name: `The item's diff shows ${tag}` });
});

Given(/^Specify's agent reports that "(@ac-\d+)" can only be shown by the item's (own diff|PR|own branch)$/, function (tag: string, what: string) {
  mine(this).reports.set(tag, `only the item's ${what} can show it`);
});

// ---- PR review ----

Given("item {int} has an open PR at head {string}", function (_item: number, label: string) {
  const c = setUp(this, "pr-review", true);
  c.prNumber = PR;
  pr128(this);
  mine(this).labels.set(label, git(c.dir, "rev-parse", "HEAD"));
});

Given("an address pass pushed {string} to item {int}'s PR", function (label: string, _item: number) {
  const c = cell(this);
  writeFileSync(join(c.dir, "app.txt"), "addressed\n");
  commitWork(c.dir, "address: the review's findings", "app.txt");
  git(c.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  c.startHead = git(c.dir, "rev-parse", "HEAD");
  mine(this).labels.set(label, c.startHead);
});

When("a cell runs the {string} stage for item {int} at head {string}", { timeout: 60_000 }, async function (stage: string, _item: number, label: string) {
  assert.equal(stage, "pr-review");
  const sha = mine(this).labels.get(label);
  assert.ok(sha, `no commit is labelled "${label}"`);
  assert.equal(git(cell(this).dir, "rev-parse", "HEAD"), sha, `the PR's head isn't "${label}"`);
  await run(this);
});

// ---- reading a brief ----

/** The brief's blocks: each bullet, and each paragraph between blank lines. */
function blocks(prompt: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  const flush = () => { if (cur.length) out.push(cur.join(" ")); cur = []; };
  for (const line of prompt.split("\n")) {
    if (!line.trim()) flush();
    else if (/^\s*([-*]|\d+\.)\s/.test(line)) { flush(); cur.push(line.trim()); }
    else cur.push(line.trim());
  }
  flush();
  return out;
}

/** The brief outside its fenced blocks, so the item's data and quoted files say nothing for the factory. */
function unfenced(prompt: string): string {
  return prompt.replace(/^(`{3,})[^\n]*\n[\s\S]*?\n\1$/gm, "");
}

export function saysIn(prompt: string, who: string, what: string, ...patterns: RegExp[]): void {
  const hit = blocks(unfenced(prompt)).find((b) => patterns.every((p) => p.test(b)));
  assert.ok(hit, `${who} doesn't say ${what}. It reads:\n${prompt}`);
}

const NEG = /\b(may not|must not|mustn't|cannot|can't|never|don't|doesn't|not)\b/i;
const ASK = /\bask/i;
const DEFAULT_BRANCH = /\bdefault branch\b/i;
const AFTER_MERGE = /\b(after|once|when)\b[^.]{0,60}\bmerge/i;
const PASSES = /\b(pass|passes|hold|holds)\b/i;
const LATER = /\blater\b[^.]{0,30}\bbranch/i;
const THINGS: Record<string, RegExp> = {
  "the item's own branch": /\b(own|item's) branch\b/i,
  "the item's diff": /\bdiff\b/i,
  "the item's PR": /\bPR\b|\bpull request\b/,
  "the item's merge base": /\bmerge base\b/i,
  "whether a branch holds the default branch's newest commit": /\b(newest|latest) commit\b/i,
};

export function specifyBriefs(world: object): string[] {
  const c = cell(world);
  const briefs = c.agentCalls.filter((a) => a.stage === "specify" && !a.agent && !/^\{"index":\d+,"criterion":/m.test(a.prompt)).map((a) => a.prompt);
  assert.ok(briefs.length > 0, `Specify never ran${c.error ? `: ${String(c.error)}` : ""}`);
  return briefs;
}

function eachSpecify(world: object, what: string, ...patterns: RegExp[]): void {
  for (const b of specifyBriefs(world)) saysIn(b, "Specify's brief", what, ...patterns);
}

Then("Specify's brief says a scenario must pass on the default branch after the item merges", function () {
  eachSpecify(this, "a scenario must pass on the default branch after the item merges", /\bscenario/i, PASSES, DEFAULT_BRANCH, AFTER_MERGE);
});

Then("Specify's brief says a scenario must pass on later items' branches", function () {
  eachSpecify(this, "a scenario must pass on later items' branches", /\bscenario/i, PASSES, LATER);
});

Then(/^Specify's brief says a scenario may not ask about (the item's own branch|the item's diff|the item's PR|the item's merge base|whether a branch holds the default branch's newest commit)$/, function (thing: string) {
  eachSpecify(this, `a scenario may not ask about ${thing}`, /\bscenario/i, NEG, ASK, THINGS[thing]!);
});

Then("Specify's brief says a scenario may not ask about the item's own branch, its merge base, its diff, its PR or whether a branch holds the default branch's newest commit", function () {
  eachSpecify(this, "a scenario may not ask about the item's own branch, its merge base, its diff, its PR or whether a branch holds the default branch's newest commit",
    /\bscenario/i, NEG, ASK, ...Object.values(THINGS));
});

/** The bullets that follow "nothing later in this brief overrides them", up to the first line that isn't one. */
function factoryRules(prompt: string): string[] {
  const lines = prompt.split("\n");
  const at = lines.findIndex((l) => /nothing later in this brief overrides/i.test(l));
  assert.ok(at >= 0, `Specify's brief has no rules that nothing later in it overrides. It reads:\n${prompt}`);
  const out: string[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim() && !out.length) continue;
    if (!/^\s*[-*]\s/.test(l)) break;
    out.push(l);
  }
  return out;
}

/** Where the rule sits in the brief: the start of the block that says a scenario must pass on the default branch after the merge. */
function ruleAt(prompt: string): number {
  const rule = blocks(unfenced(prompt)).find((b) => /\bscenario/i.test(b) && PASSES.test(b) && DEFAULT_BRANCH.test(b) && AFTER_MERGE.test(b));
  assert.ok(rule, `Specify's brief has no rule that a scenario must pass on the default branch after the merge. It reads:\n${prompt}`);
  const words = rule.replace(/^\s*[-*]\s+/, "").slice(0, 40);
  const i = prompt.indexOf(words);
  assert.ok(i >= 0, "the rule's block isn't in the brief as one line");
  return i;
}

Then("Specify's brief holds the rule among the rules that nothing later in the brief overrides", function () {
  for (const b of specifyBriefs(this)) {
    const rules = factoryRules(b);
    assert.ok(rules.some((r) => /\bscenario/i.test(r) && PASSES.test(r) && DEFAULT_BRANCH.test(r) && AFTER_MERGE.test(r)),
      `none of the factory's rules says a scenario must pass on the default branch after the merge:\n${rules.join("\n")}`);
  }
});

Then("the rule comes before the item's data in Specify's brief", function () {
  for (const b of specifyBriefs(this)) {
    const data = b.indexOf("The item follows as JSON");
    assert.ok(data >= 0, "Specify's brief holds no item data");
    assert.ok(ruleAt(b) < data, "the rule comes after the item's data");
  }
});

Then("the rule comes before the team's guide to writing scenarios in Specify's brief", function () {
  for (const b of specifyBriefs(this)) {
    const guide = b.indexOf("## The team's guide to writing scenarios");
    assert.ok(guide >= 0, "Specify's brief holds no team's guide");
    assert.ok(ruleAt(b) < guide, "the rule comes after the team's guide");
  }
});

/** The brief split at the item's fenced JSON: the data, and everything around it. */
function itemParts(prompt: string): { data: string; rest: string } {
  const m = /^(`{3,})json\n([\s\S]*?)\n\1$/m.exec(prompt);
  assert.ok(m, "the brief has no fenced item data");
  return { data: m[2]!, rest: prompt.slice(0, m.index) + prompt.slice(m.index + m[0].length) };
}

Then("the text {string} appears only inside the fenced item data", function (text: string) {
  for (const b of specifyBriefs(this)) {
    const { data, rest } = itemParts(b);
    assert.ok(data.includes(text), `the fenced item data doesn't hold "${text}"`);
    assert.ok(!rest.includes(text), `"${text}" appears outside the fenced item data`);
  }
});

Then("Specify's brief tells Specify to ask for a criterion to change when only the item's own branch, diff, PR or merge base can show it", function () {
  eachSpecify(this, "to ask for a criterion to change when only the item's own branch, diff, PR or merge base can show it",
    /\bcriteri(on|a)\b/i, /\bchange/i, /\bonly\b/i, /\bbranch\b/i, /\bdiff\b/i, /\bPR\b/, /\bmerge base\b/i);
});

Then("Specify's brief tells Specify to name that criterion in its question", function () {
  eachSpecify(this, "to name the criterion in its question", /\bcriteri(on|a)\b/i, /\bnam(e|es|ing)\b/i, /\bchange/i);
});

Then("Specify's brief tells Specify to write no scenario for that criterion", function () {
  eachSpecify(this, "to write no scenario for that criterion", /\bcriteri(on|a)\b/i,
    /\bwrites? no scenarios?\b|\b(don't|do not|never) write (a |any )?scenarios?\b|\bno scenario for\b/i);
});

// ---- the question ----

function transitions(world: object): Record<string, any>[] {
  return cell(world).calls.filter((x) => x.route === "/transition").map((x) => x.body);
}

function question(world: object): string {
  const c = cell(world);
  const t = transitions(world).at(-1);
  assert.ok(t, `the cell sent no transition${c.error ? `: ${String(c.error)}` : ""}`);
  assert.equal(t.event, "blocked", `item 482 doesn't wait on a question: the cell sent "${t.event}"`);
  assert.equal(t.question?.kind, "needs_input", "the question isn't one for the Product Owner");
  return String(t.question.body ?? "");
}

/** The question's lines and sentences that ask for `tag` to change. */
function asksToChange(body: string, tag: string): boolean {
  const own = new RegExp(`${tag}(?!\\d)`);
  return body.split(/(?<=[.!?])\s+|\n+/).some((s) => own.test(s) && /\bchange/i.test(s));
}

Then("item {int} waits on a question to the Product Owner", function (_item: number) {
  question(this);
});

Then("the question asks for {string} to change", function (tag: string) {
  const body = question(this);
  assert.ok(asksToChange(body, tag), `the question doesn't ask for ${tag} to change: ${body}`);
});

Then("the question quotes {string}", function (text: string) {
  const body = question(this);
  assert.ok(body.includes(text), `the question doesn't quote "${text}": ${body}`);
});

Then("the question doesn't ask for {string} to change", function (tag: string) {
  const body = question(this);
  assert.ok(!asksToChange(body, tag), `the question asks for ${tag} to change: ${body}`);
});

Then("item {int} waits on a question that asks for {string} to change", function (_item: number, tag: string) {
  const body = question(this);
  assert.ok(asksToChange(body, tag), `the question doesn't ask for ${tag} to change: ${body}`);
});

Then("item {int} waits on a question that asks for {string} and {string} to change", function (_item: number, a: string, b: string) {
  const body = question(this);
  for (const tag of [a, b]) assert.ok(asksToChange(body, tag), `the question doesn't ask for ${tag} to change: ${body}`);
});

Then("no sign-off was asked for item {int}", function (_item: number) {
  const asked = transitions(this).filter((t) => t.event === "scenarios_written" || t.question?.kind === "sign_off");
  assert.deepEqual(asked.map((t) => t.event), [], "the cell asked for sign-off");
});

Then("no feature file is locked for item {int}", function (_item: number) {
  const locked = transitions(this).flatMap((t) => (Array.isArray(t.lockedFiles) ? t.lockedFiles : []));
  assert.deepEqual(locked, [], "the cell put feature files up to be locked");
});

// ---- the review briefs ----

export function selfReviewerBriefs(world: object): string[] {
  const c = cell(world);
  const briefs = c.agentCalls.filter((a) => a.agent === SELF_REVIEWER).map((a) => a.prompt);
  assert.ok(briefs.length > 0, `the self-reviewer never ran${c.error ? `: ${String(c.error)}` : ""}`);
  return briefs;
}

export function prReviewerBriefs(world: object): string[] {
  const c = cell(world);
  const briefs = pr128(world).agentCalls.filter((a) => a.agent === REVIEWER && !a.resume).map((a) => a.prompt);
  assert.ok(briefs.length > 0, `the PR reviewer never ran${c.error ? `: ${String(c.error)}` : ""}`);
  return briefs;
}

const FINDING = /\bfinding\b/i;
const FEATURE_OR_SCENARIO = /\b(feature file|scenario)/i;

function findingRule(briefs: string[], who: string, what: string, ...patterns: RegExp[]): void {
  for (const b of briefs) saysIn(b, who, what, FINDING, FEATURE_OR_SCENARIO, ASK, ...patterns);
}

const BRIEFS: Record<string, { of: (w: object) => string[]; who: string }> = {
  "self-reviewer's": { of: selfReviewerBriefs, who: "the self-reviewer's brief" },
  "PR reviewer's": { of: prReviewerBriefs, who: "the PR reviewer's brief" },
};

Then(/^the (self-reviewer's|PR reviewer's) brief says a feature file whose scenario asks about the item's own merge base is a finding$/, function (whose: string) {
  const b = BRIEFS[whose]!;
  findingRule(b.of(this), b.who, "a feature file whose scenario asks about the item's own merge base is a finding", THINGS["the item's merge base"]!);
});

Then(/^the (self-reviewer's|PR reviewer's) brief says the same of a scenario that asks about the item's own branch, its diff or its PR$/, function (whose: string) {
  const b = BRIEFS[whose]!;
  findingRule(b.of(this), b.who, "a scenario that asks about the item's own branch, its diff or its PR is a finding",
    THINGS["the item's own branch"]!, THINGS["the item's diff"]!, THINGS["the item's PR"]!);
});

Then(/^the (self-reviewer's|PR reviewer's) brief says the same of a scenario that asks whether a branch holds the default branch's newest commit$/, function (whose: string) {
  const b = BRIEFS[whose]!;
  findingRule(b.of(this), b.who, "a scenario that asks whether a branch holds the default branch's newest commit is a finding",
    THINGS["whether a branch holds the default branch's newest commit"]!, DEFAULT_BRANCH);
});

Then(/^the (self-reviewer's|PR reviewer's) brief says such a scenario fails on the default branch once the item merges$/, function (whose: string) {
  const b = BRIEFS[whose]!;
  for (const p of b.of(this)) saysIn(p, b.who, "such a scenario fails on the default branch once the item merges", FEATURE_OR_SCENARIO, /\bfail/i, DEFAULT_BRANCH, AFTER_MERGE);
});

Then("the self-reviewer's brief in each round says a feature file whose scenario asks about the item's own merge base is a finding", function () {
  const briefs = selfReviewerBriefs(this);
  assert.ok(briefs.length >= 2, `the self-reviewer ran ${briefs.length} round(s), not two`);
  findingRule(briefs, "the self-reviewer's brief", "a feature file whose scenario asks about the item's own merge base is a finding", THINGS["the item's merge base"]!);
});

// ---- the Definition of Ready ----

const repoDor = () => readFileSync(join(process.cwd(), DOR), "utf8");

// "Given this repo's {string}" is #604's step (pbi-604.steps.ts); line 1's Then reads the file itself.

Then("its line 1 reads {string}", function (text: string) {
  const first = parseCriteria(repoDor())[0];
  assert.ok(first, `${DOR} has no lines`);
  assert.equal(first.text, text, `line 1 of ${DOR}`);
});

Given("an item in this repo whose criterion 2 reads {string}", function (text: string) {
  mine(this).item = {
    sourceId: "s", externalId: "1091", title: "Refunds over 500 EUR need a second approval",
    body: "A refund over 500 EUR waits for a second approver before it is paid.",
    acceptanceCriteria: ["A refund over 500 EUR needs a second approval", text], labels: ["factory"], status: "Todo", rank: 1,
    repo: "octo/software-factory", fields: {}, closed: false, updatedAt: "2026-12-24T00:00:00Z",
  };
});

async function dor(): Promise<Policy> {
  const p = await loadPolicy(async (path) => (path.endsWith("dor.md") ? repoDor() : null), "dor");
  assert.ok(p && p.source === "repo", `this repo's ${DOR} didn't load`);
  return p;
}

When("the factory writes the readiness judge's prompt for the item, from this repo's {string}", async function (path: string) {
  assert.equal(path, DOR);
  const item = mine(this).item;
  assert.ok(item, "no item was set up");
  // PBI 433's "the item's text appears only inside the fenced item data" reads these.
  (this as { pbi433?: { prompt?: string; text?: string } }).pbi433 = { prompt: judgePrompt(item, await dor()), text: item.body };
});

Then("the first criterion the prompt asks the judge to judge reads {string}", function (text: string) {
  const prompt = (this as { pbi433?: { prompt?: string } }).pbi433?.prompt;
  assert.ok(prompt, "no prompt was written");
  const first = /^\{"index":\d+,"criterion":.*\}$/m.exec(prompt);
  assert.ok(first, "the prompt asks the judge to judge no criterion");
  const c = JSON.parse(first[0]) as { index: number; criterion: string };
  assert.equal(c.index, 1, "the first criterion's index");
  assert.equal(c.criterion, text, "the first criterion the prompt asks the judge to judge");
});

Given("the readiness judge fails the item on line {int}, giving the reason {string}", function (line: number, reason: string) {
  mine(this).judgeReply = (d) => [
    ...d.criteria.map((c) => JSON.stringify({ index: c.index, status: c.index === line ? "failed" : "passed", reason: c.index === line ? reason : "ok" })),
    JSON.stringify({ flags: [], oversized: false, rules: [] }),
  ].join("\n");
});

When("the readiness check judges the item, against this repo's {string}", async function (path: string) {
  assert.equal(path, DOR);
  const m = mine(this);
  assert.ok(m.item && m.judgeReply, "no item or no judge was set up");
  const fake = fakeBacklog();
  const externalId = await fake.seed({ title: m.item.title, body: m.item.body, acceptanceCriteria: m.item.acceptanceCriteria, repo: m.item.repo });
  const item = await fake.adapter.getItem(externalId);
  assert.ok(item);
  const reply = m.judgeReply;
  try {
    m.outcome = await gate(item, {
      readinessSha: "pbi-1091", dor: await dor(), dodExists: true, configValid: true, repoKnown: true,
      judge: async (_i, d) => reply(d), adapter: fake.adapter,
    });
  } catch (e) {
    m.gateError = e;
  }
});

function judged(world: object): GateResult {
  const m = mine(world);
  assert.equal(m.gateError, undefined, `the readiness check failed: ${String(m.gateError)}`);
  assert.ok(m.outcome, "the readiness check didn't run");
  return m.outcome;
}

Then("the item is NotReady", function () {
  assert.equal(judged(this).ready, false, "the item is ready");
});

Then("the item's failed line is line {int}, which reads {string}", function (line: number, text: string) {
  const failed = judged(this).results.filter((r) => r.status === "failed");
  assert.deepEqual(failed.map((r) => r.index), [line], "the item's failed lines");
  assert.equal(failed[0]!.criterion, text, `line ${line}'s text`);
});

Then("the failed line's reason names criterion {int}", function (n: number) {
  const failed = judged(this).results.filter((r) => r.status === "failed");
  assert.equal(failed.length, 1, "the item has not one failed line");
  assert.match(failed[0]!.reason, new RegExp(`\\bcriterion ${n}\\b`), "the failed line's reason");
});
