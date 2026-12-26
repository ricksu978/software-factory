// Step definitions for features/pbi-996-red-main-bug-item-brief-carries-failed-checks.feature.
//
// Every scenario runs the engine through PBI 18's harness (setUp and runTheCell), with its recording cell API, its
// scripted agent and its fake repo host. "The cell for item <n> runs from <stage>" sets up PBI 18's run at that stage:
// a fresh run for understand and specify, a run whose scenarios were signed off for red and later stages. The item
// number is only a name. On top of the harness:
//
// - The item. "Item 996 is the bug item the factory filed because commit <sha> broke <branch>, with these failed
//   checks" writes the bug item the factory files for a red main, with main-break's bugItem, from the table: each row
//   a check, its URL and its failing tests, comma-separated, none when the cell is empty. The item's title and
//   acceptance criteria are that bug item's, read from its body's "Acceptance criteria" section, and "item 996's only
//   acceptance criterion reads <text>" replaces them with that one. The cell's context names the checks as
//   `redMainChecks`, as the control plane hands a red main's bug item the failed checks its main_break row records. An
//   ordinary item, or a bug item a person filed, has its own title and criterion, and no `redMainChecks`: no main_break
//   row names it, whatever its body says. The body a person wrote isn't part of the cell's context.
// - "Green's agent fails its first attempt and passes its second": the first Green call's scenario run reports the
//   item's first scenario failing, so Green's gate fails that attempt and the cell tries again, as PBI 18's agent
//   then passes.
//
// What the Thens read:
// - A stage's brief is the prompt of the first call of the stage's own agent, the judge's calls aside: the first
//   that carries the item's data. The item's data is the JSON in the fenced block after the brief's line "The item
//   follows as JSON". Green's attempt n's brief is the prompt of the first such Green call after the n-th report that
//   Green started.
// - A brief "holds the check <c> with the URL <u>" when one of its lines names <c> as a word of its own and holds
//   <u>, or one value in its item data does: a string, or an object none of whose values is an object.
// - A brief "holds the failing test <t>" when it holds <t> outside the item's acceptance criteria, which name a check's
//   failing tests already. "Inside the item's data", both are read from the item's data alone, its acceptance criteria
//   aside.
// - "The brief's item data holds exactly the title <t> and the criterion <c> tagged <tag>": the item data is
//   `{ title, acceptanceCriteria: [{ tag, text }] }` and nothing more.
import { Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { bugItem } from "../../src/scheduler/main-break.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";

type Check = { name: string; url: string; tests: string[] };
type Item = { title: string; criteria: string[]; redMainChecks: Check[] | null; bodyUrls: string[] };
type Mine = { items: Map<number, Item>; item: Item | null; greenFailsFirst: boolean; greenCalls: number };

const CALL = { timeout: 120_000 };

function mine(world: object): Mine {
  const w = world as { pbi996?: Mine };
  w.pbi996 ??= { items: new Map(), item: null, greenFailsFirst: false, greenCalls: 0 };
  return w.pbi996;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no cell was set up");
  return w.pbi18;
}

function itemOf(world: object, n: number): Item {
  const it = mine(world).items.get(n);
  assert.ok(it, `item ${n} wasn't set up`);
  return it;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesWord = (t: string, word: string) => new RegExp(`(^|[^\\w-])${escapeRe(word)}([^\\w-]|$)`).test(t);

/** A report of PBI 18's three scenarios at a signed-off run, the first failing, in the shape classify reads. */
function failingReport(): string {
  return [1, 2, 3].flatMap((n, i) => [
    { pickle: { id: `p${i}`, name: `Criterion ${n} holds`, tags: [{ name: "@pbi-482" }, { name: `@ac-${n}` }],
      steps: [{ id: `s${i}a`, type: "Action", text: "the thing runs" }, { id: `s${i}b`, type: "Outcome", text: "it works" }] } },
    { testCase: { id: `c${i}`, pickleId: `p${i}`, testSteps: [{ id: `t${i}a`, pickleStepId: `s${i}a` }, { id: `t${i}b`, pickleStepId: `s${i}b` }] } },
    { testCaseStarted: { id: `r${i}`, testCaseId: `c${i}` } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}a`, testStepResult: { status: "PASSED" } } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}b`, testStepResult: n === 1 ? { status: "FAILED", message: "AssertionError" } : { status: "PASSED" } } },
  ].map((x) => JSON.stringify(x))).join("\n") + "\n";
}

// ---- the item ----

Given("item {int} is the bug item the factory filed because commit {string} broke {string}, with these failed checks:", function (n: number, sha: string, branch: string, table: DataTable) {
  const checks: Check[] = table.hashes().map((r) => ({
    name: r.check, url: r.url, tests: (r["failing tests"] ?? "").split(",").map((t) => t.trim()).filter(Boolean),
  }));
  const filed = bugItem({ sha, branch, prNumber: 41, prUrl: "https://github.com/acme/widgets/pull/41", itemExternalId: "940", checks });
  const section = filed.body.split("## Acceptance criteria")[1].split("\n## ")[0];
  const criteria = section.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  assert.ok(criteria.length > 0, "the bug item has no acceptance criterion");
  mine(this).items.set(n, { title: filed.title, criteria, redMainChecks: checks, bodyUrls: checks.map((c) => c.url) });
});

Given("item {int}'s only acceptance criterion reads {string}", function (n: number, text: string) {
  itemOf(this, n).criteria = [text];
});

Given("item {int} is an ordinary item titled {string} with the acceptance criterion {string}", function (n: number, title: string, text: string) {
  mine(this).items.set(n, { title, criteria: [text], redMainChecks: null, bodyUrls: [] });
});

Given("item {int} is a bug item a person filed, titled {string}, with the acceptance criterion {string}", function (n: number, title: string, text: string) {
  mine(this).items.set(n, { title, criteria: [text], redMainChecks: null, bodyUrls: [] });
});

Given("item {int}'s body has a {string} section listing the check {string} with the URL {string}", function (n: number, section: string, _check: string, url: string) {
  assert.equal(section, "Failed checks");
  // The body a person wrote stays on the issue: no main_break row names the item, so the cell's context has no checks.
  itemOf(this, n).bodyUrls.push(url);
});

Given("the cell for item {int} runs from {word}", function (n: number, stage: string) {
  const it = itemOf(this, n);
  mine(this).item = it;
  const c = setUp(this, stage, !["understand", "specify"].includes(stage));
  c.context = {
    ...c.context, externalId: String(n), title: it.title, acceptanceCriteria: it.criteria,
    ...(it.redMainChecks ? { redMainChecks: it.redMainChecks } : {}),
  };
  // The address stage briefs the PR addresser only when the PR has a trusted comment to address.
  if (stage === "address") c.trusted.push({ author: "owner", body: "Please name the check in the error message." });
});

Given("Green's agent fails its first attempt and passes its second", function () {
  const m = mine(this);
  m.greenFailsFirst = true;
  const c = cell(this);
  const prev = c.agent;
  c.agent = async (a: { prompt: string; agent?: string; mode: string }, base: (a: any) => Promise<any>) => {
    const r = prev ? await prev(a, base) : await base(a);
    if (c.stage === "green" && isOwn(a)) {
      m.greenCalls++;
      if (m.greenFailsFirst && m.greenCalls === 1) writeFileSync(join(c.fixtures, "run.ndjson"), failingReport());
    }
    return r;
  };
});

When("the cell builds the {word} brief", CALL, async function (_stage: string) {
  // The item's context reaches the cell through runTheCell's `...c.context`, so the title and criteria are the item's.
  await runTheCell(this);
});

// ---- reading the briefs ----

function isOwn(a: { prompt: string; agent?: string; mode: string }): boolean {
  return a.mode !== "judge" && !String(a.prompt).startsWith("# Definition of Done") && a.agent !== "factory-self-reviewer" && a.agent !== "factory-pr-reviewer";
}

function hasItem(prompt: string): boolean {
  return prompt.includes("The item follows as JSON");
}

function briefOf(world: object, stage: string): string {
  const c = cell(world);
  const call = c.agentCalls.find((x) => x.stage === stage && isOwn(x) && hasItem(x.prompt));
  assert.ok(call, `the cell built no ${stage} brief that carries the item${c.error ? `: the cell failed: ${String(c.error)}` : ""}`);
  return call.prompt;
}

/** The prompt of the first Green call in attempt n. */
function attemptBrief(world: object, n: number): string {
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  const own = c.agentCalls.filter((x) => x.stage === "green" && isOwn(x) && hasItem(x.prompt));
  // Each Green attempt's own call carries the brief once; a retry's call comes after the attempt before it.
  const starts = c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
  assert.ok(starts.length >= n, `Green ran ${starts.length} attempt(s), not ${n}`);
  assert.ok(own.length >= n, `Green's agent was briefed ${own.length} time(s), not ${n}`);
  return own[n - 1].prompt;
}

function dataOf(prompt: string): Record<string, unknown> {
  const after = prompt.split("The item follows as JSON")[1];
  assert.ok(after, "the brief carries no item data");
  const m = /```json\n([\s\S]*?)\n```/.exec(after);
  assert.ok(m, "the brief's item data isn't a fenced JSON block");
  return JSON.parse(m[1]) as Record<string, unknown>;
}

/** Every value in the data, nested ones included, the acceptance criteria aside. */
function values(v: unknown, out: unknown[] = []): unknown[] {
  out.push(v);
  if (Array.isArray(v)) for (const x of v) values(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (k !== "acceptanceCriteria") values(x, out);
  return out;
}

const isLeaf = (v: unknown) => typeof v === "string" || (!!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x !== "object" || x === null || (Array.isArray(x) && x.every((y) => typeof y !== "object"))));

function dataHoldsCheck(prompt: string, check: string, url: string): boolean {
  const data = dataOf(prompt);
  const top = Object.fromEntries(Object.entries(data).filter(([k]) => k !== "acceptanceCriteria"));
  return values(top).filter((v) => v !== top && isLeaf(v)).some((v) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.includes(url) && namesWord(s, check);
  });
}

function holdsCheck(prompt: string, check: string, url: string): boolean {
  return prompt.split("\n").some((l) => l.includes(url) && namesWord(l, check)) || dataHoldsCheck(prompt, check, url);
}

/** The brief without the item's acceptance criteria, as they stand raw and as JSON writes them. */
function withoutCriteria(world: object, prompt: string): string {
  let out = prompt;
  for (const text of mine(world).item?.criteria ?? []) out = out.split(JSON.stringify(text).slice(1, -1)).join("").split(text).join("");
  return out;
}

function dataHoldsTest(prompt: string, test: string): boolean {
  const data = dataOf(prompt);
  const top = Object.fromEntries(Object.entries(data).filter(([k]) => k !== "acceptanceCriteria"));
  return JSON.stringify(top).includes(test);
}

function assertCheck(prompt: string, who: string, check: string, url: string, inside: boolean) {
  const ok = inside ? dataHoldsCheck(prompt, check, url) : holdsCheck(prompt, check, url);
  assert.ok(ok, `${who} doesn't hold the check "${check}" with the URL ${url}${inside ? " inside the item's data" : ""}:\n${prompt}`);
}

function assertTest(world: object, prompt: string, who: string, test: string, inside: boolean) {
  const ok = inside ? dataHoldsTest(prompt, test) : withoutCriteria(world, prompt).includes(test);
  assert.ok(ok, `${who} doesn't hold the failing test "${test}"${inside ? " inside the item's data" : " outside the item's acceptance criteria"}:\n${prompt}`);
}

Then(/^the (\S+) brief holds the check "([^"]*)" with the URL "([^"]*)"( inside the item's data)?$/, function (stage: string, check: string, url: string, inside?: string) {
  assertCheck(briefOf(this, stage), `the ${stage} brief`, check, url, !!inside);
});

Then(/^the (\S+) brief holds the failing test "([^"]*)"( inside the item's data)?$/, function (stage: string, test: string, inside?: string) {
  assertTest(this, briefOf(this, stage), `the ${stage} brief`, test, !!inside);
});

Then("the {word} brief holds the criterion {string}", function (stage: string, text: string) {
  const data = dataOf(briefOf(this, stage));
  const criteria = (data.acceptanceCriteria as { text: string }[] | undefined) ?? [];
  assert.ok(criteria.some((x) => x.text === text), `the ${stage} brief doesn't hold the criterion "${text}": ${JSON.stringify(criteria)}`);
});

Then("the brief of Green's attempt {int} holds the check {string} with the URL {string}", function (n: number, check: string, url: string) {
  assertCheck(attemptBrief(this, n), `the brief of Green's attempt ${n}`, check, url, false);
});

Then("the brief of Green's attempt {int} holds the failing test {string}", function (n: number, test: string) {
  assertTest(this, attemptBrief(this, n), `the brief of Green's attempt ${n}`, test, false);
});

Then("the {word} brief's item data holds exactly the title {string} and the criterion {string} tagged {string}", function (stage: string, title: string, text: string, tag: string) {
  assert.deepEqual(dataOf(briefOf(this, stage)), { title, acceptanceCriteria: [{ tag, text }] });
});

Then("the {word} brief doesn't hold the URL {string}", function (stage: string, url: string) {
  const prompt = briefOf(this, stage);
  assert.ok(!prompt.includes(url), `the ${stage} brief holds the URL ${url}:\n${prompt}`);
});
