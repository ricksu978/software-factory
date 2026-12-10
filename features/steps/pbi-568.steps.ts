// Step definitions for features/pbi-568-judge-mode-writers-reference-issues-as-hash-n.feature.
//
// Each scenario builds one of the four judge-mode writers' prompts with the factory's own prompt builders, in process:
// the retro PBI writer's (writerPrompt), the Retro's (retroPrompt), the split's (splitPrompt) and the readiness
// rewrite's (rewritePrompt). No database, board or coding model is involved.
//
// The issue reference instruction is read as the prompt's lines that carry the literal "#N": a prompt that holds no such
// line carries no instruction. "The factory's own words, outside the data" means the instruction's lines name nothing of
// the data the prompt hands over, sit outside any fenced data block, and come out the same, word for word, when the same
// prompt is built over data that says nothing about an issue.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { FactoryItem } from "../../src/adapters/types.ts";
import { retroPrompt, type RetroImprovement, type RetroRecord } from "../../src/control/retro.ts";
import { writerPrompt, type RetroIssue, type RetroSource } from "../../src/control/retro-filing.ts";
import { rewritePrompt, type RewriteOf } from "../../src/gate/repair.ts";
import { splitPrompt, type SplitDor } from "../../src/gate/split.ts";
import type { Policy, Verdict } from "../../src/policy/policy.ts";

const HASH_N = "#N";

type Ctx = {
  imp?: RetroImprovement;
  closed: RetroIssue[];
  records?: RetroRecord[];
  item?: FactoryItem;
  dor?: SplitDor | null;
  failed?: Verdict[];
  of?: RewriteOf;
  /** The prompt the latest When built. */
  prompt?: string;
  /** The same prompt built over neutral data, for "outside the data". */
  neutral?: string;
  /** The text of the data handed over, which the instruction must not carry. */
  dataText?: string;
  retro?: string;
  writer?: string;
};

function ctx(world: object): Ctx {
  const w = world as { pbi568?: Ctx };
  w.pbi568 ??= { closed: [] };
  return w.pbi568;
}

const DOR_TEXT = [
  "# Definition of Ready",
  "",
  "1. The item says why the change is needed.",
  "2. Each acceptance criterion is testable.",
].join("\n");

const DOR_POLICY: Policy = {
  name: "dor", source: "default", sha: "0".repeat(40), text: DOR_TEXT,
  criteria: [
    { index: 1, text: "The item says why the change is needed.", run: null },
    { index: 2, text: "Each acceptance criterion is testable.", run: null },
  ],
};

const SPLIT_DOR: SplitDor = { text: DOR_TEXT, criteria: DOR_POLICY.criteria.map((c) => ({ index: c.index, text: c.text })) };

const SOURCE: RetroSource = { title: "Show the run's cost on the dashboard", repo: "acme/widgets", externalId: "42" };

const improvement = (about: RetroImprovement["about"], text = "The Red stage wrote a step that passed before any code changed."): RetroImprovement =>
  ({ text, kind: "mistake", stage: "red", record: "red attempt 1", about });

const item = (body: string): FactoryItem => ({
  sourceId: "src-1", externalId: "42", title: "Show the run's cost on the dashboard", body,
  acceptanceCriteria: [
    "Given a run, when the dashboard shows it, then its cost shows in dollars.",
    "Given a run with no cost, when the dashboard shows it, then its cost shows as a dash.",
    "Given two runs, when the dashboard shows them, then their costs add up in a total.",
  ],
  labels: [], status: "Backlog", rank: 1, repo: "acme/widgets", fields: {}, closed: false, updatedAt: "2026-12-01T00:00:00Z",
});

const NEUTRAL_BODY = "Owners want to see what each run cost.";

const FAILED: Verdict[] = [{ index: 1, criterion: "The item says why the change is needed.", status: "failed", reason: "The body doesn't say why." }];

const RECORDS: RetroRecord[] = [
  { stage: "red", record: "red attempt 1", detail: "a scenario passed before any code changed" },
  { stage: "green", record: "green attempt 1" },
];

function buildWriter(c: Ctx, imp = c.imp ?? improvement("process"), closed = c.closed): string {
  const repo = imp.about === "process" ? "acme/factory" : "acme/widgets";
  return writerPrompt({ source: SOURCE, imp, repo, dor: DOR_POLICY, closed });
}

/** The prompt's lines that carry "#N": its issue reference instruction, or none. */
function instruction(prompt: string): string[] {
  return prompt.split("\n").filter((l) => l.includes(HASH_N));
}

function carried(prompt: string | undefined): string[] {
  assert.ok(prompt, "no prompt was built");
  const lines = instruction(prompt);
  assert.ok(lines.length > 0, `the prompt carries no issue reference instruction: no line of it says "${HASH_N}"\n---\n${prompt}`);
  return lines;
}

/** The line numbers inside a fenced block, fences included. */
function fencedLines(prompt: string): Set<number> {
  const inside = new Set<number>();
  let open = false;
  prompt.split("\n").forEach((l, i) => {
    const fence = /^\s*(```|~~~)/.test(l);
    if (fence || open) inside.add(i);
    if (fence) open = !open;
  });
  return inside;
}

function assertOwnWords(c: Ctx): void {
  const lines = carried(c.prompt);
  assert.ok(c.dataText, "no data text was set up");
  for (const l of lines) {
    assert.ok(!l.includes(c.dataText), `the instruction carries the data's text ${JSON.stringify(c.dataText)}: ${l}`);
    assert.ok(!/\b376\b/.test(l), `the instruction carries the data's issue number: ${l}`);
  }
  const fenced = fencedLines(c.prompt!);
  c.prompt!.split("\n").forEach((l, i) => {
    if (l.includes(HASH_N)) assert.ok(!fenced.has(i), `the instruction sits inside the fenced data: ${l}`);
  });
  assert.ok(c.neutral, "no neutral prompt was built");
  assert.deepEqual(lines, instruction(c.neutral), "the instruction changes with the data the prompt hands over");
}

// ---- the retro PBI writer ----

Given(/^a Retro on a closed item found a (process|code) problem$/, function (about: "process" | "code") {
  ctx(this).imp = improvement(about);
});

Given("two earlier retro PBIs for that problem were closed", function () {
  const c = ctx(this);
  const repo = (c.imp?.about ?? "process") === "process" ? "acme/factory" : "acme/widgets";
  c.closed = [
    { repo, number: 101, title: "Red checks a scenario fails before Green", body: "", open: false, labels: ["retro"] },
    { repo, number: 117, title: "Red runs the scenario once more before it commits", body: "", open: false, labels: ["retro"] },
  ];
});

Given("a Retro on a closed item found a problem whose text says {string}", function (text: string) {
  const c = ctx(this);
  c.imp = improvement("process", text);
  c.dataText = text;
});

When("the factory builds the prompt for the retro PBI writer", function () {
  const c = ctx(this);
  c.prompt = buildWriter(c);
  c.writer = c.prompt;
  c.neutral = buildWriter(c, improvement(c.imp?.about ?? "process"), []);
});

// ---- the Retro ----

Given("an item the factory has just closed, with records from its run", function () {
  ctx(this).records = RECORDS;
});

Given("an item the factory has just closed, with no records from its run", function () {
  ctx(this).records = [];
});

When("the factory builds the Retro's prompt", function () {
  const c = ctx(this);
  c.prompt = retroPrompt(SOURCE.title, c.records ?? RECORDS);
  c.retro = c.prompt;
});

Then("both prompts carry the same issue reference instruction, word for word", function () {
  const c = ctx(this);
  const retro = carried(c.retro);
  const writer = carried(c.writer);
  assert.deepEqual(retro, writer, "the Retro's issue reference instruction differs from the retro PBI writer's");
});

// ---- the split ----

Given("an oversized item with three acceptance criteria", function () {
  const c = ctx(this);
  c.item = item(NEUTRAL_BODY);
  c.dataText = NEUTRAL_BODY;
});

Given("an oversized item whose body says {string}", function (body: string) {
  const c = ctx(this);
  c.item = item(body);
  c.dataText = body;
});

Given("the team's Definition of Ready", function () {
  ctx(this).dor = SPLIT_DOR;
});

Given("no Definition of Ready", function () {
  ctx(this).dor = null;
});

When("the factory builds the split prompt for the item", function () {
  const c = ctx(this);
  assert.ok(c.item, "no item was set up");
  const dor = c.dor === null ? undefined : (c.dor ?? SPLIT_DOR);
  c.prompt = splitPrompt(c.item, dor);
  c.neutral = splitPrompt(item(NEUTRAL_BODY), dor);
});

// ---- the readiness rewrite ----

Given("a split child that failed a criterion of the team's Definition of Ready", function () {
  const c = ctx(this);
  c.item = item(NEUTRAL_BODY);
  c.dataText = NEUTRAL_BODY;
  c.of = "child";
  c.failed = FAILED;
});

Given("an item a person wrote that failed a criterion of the team's Definition of Ready", function () {
  const c = ctx(this);
  c.item = item(NEUTRAL_BODY);
  c.dataText = NEUTRAL_BODY;
  c.of = "item";
  c.failed = FAILED;
});

Given("an item a person wrote whose body says {string}", function (body: string) {
  const c = ctx(this);
  c.item = item(body);
  c.dataText = body;
  c.of = "item";
});

Given("it failed a criterion of the team's Definition of Ready", function () {
  ctx(this).failed = FAILED;
});

When(/^the factory builds the readiness rewrite prompt for the (child|item)$/, function (_which: string) {
  const c = ctx(this);
  assert.ok(c.item, "no item was set up");
  const of = c.of ?? "item";
  const failed = c.failed ?? FAILED;
  c.prompt = rewritePrompt(c.item, DOR_POLICY, failed, of);
  c.neutral = rewritePrompt(item(NEUTRAL_BODY), DOR_POLICY, failed, of);
});

// ---- what the prompt says ----

Then("the prompt tells the agent to reference an issue as {string}", function (ref: string) {
  const lines = carried(ctx(this).prompt);
  assert.ok(lines.some((l) => l.includes(ref) && /\breferenc/i.test(l)), `no line tells the agent to reference an issue as ${ref}:\n${lines.join("\n")}`);
});

Then("the prompt tells the agent never to write {string}", function (bad: string) {
  const lines = carried(ctx(this).prompt);
  assert.ok(lines.some((l) => l.includes(bad) && /\bnever\b/i.test(l)), `no line tells the agent never to write ${bad}:\n${lines.join("\n")}`);
});

Then("the prompt tells the agent to put no closing word right before {string}", function (ref: string) {
  const lines = carried(ctx(this).prompt);
  assert.ok(
    lines.some((l) => l.includes(ref) && /\bclosing word/i.test(l) && /\b(no|never)\b/i.test(l)),
    `no line tells the agent to put no closing word right before ${ref}:\n${lines.join("\n")}`,
  );
});

Then("the prompt names {string}, {string} and {string} as closing words", function (a: string, b: string, d: string) {
  const text = carried(ctx(this).prompt).join("\n");
  assert.match(text, /closing word/i, "the instruction doesn't speak of closing words");
  for (const w of [a, b, d]) assert.match(text, new RegExp(`\\b${w}\\b`, "i"), `the instruction doesn't name "${w}" as a closing word:\n${text}`);
});

Then("the prompt says a closing word counts in any tense", function () {
  const text = carried(ctx(this).prompt).join("\n");
  assert.match(text, /\bany tense\b/i, `the instruction doesn't say a closing word counts in any tense:\n${text}`);
});

Then("that instruction stands in the factory's own words, outside the problem's text", function () {
  assertOwnWords(ctx(this));
});

Then("that instruction stands in the factory's own words, outside the item's data", function () {
  assertOwnWords(ctx(this));
});

Then("it is the same instruction the retro PBI writer gets, word for word", function () {
  const c = ctx(this);
  const own = carried(c.prompt);
  const writer = carried(buildWriter({ closed: [] }));
  assert.deepEqual(own, writer, "the instruction differs from the retro PBI writer's");
});
