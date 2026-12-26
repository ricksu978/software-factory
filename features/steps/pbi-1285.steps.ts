// #1285: CI runs a named sample of the nested-run scenarios together, and the run of all of them is left to the owner.
//
// "The sample list" is NESTED_RUN_SAMPLE in src/bdd/memory.ts, and "the scenarios the harness lists as starting a
// nested run" are NESTED_RUN_SCENARIOS there.
//
// "The scenarios CI runs" are the pickles `npm run bdd -- --tags "not @local"` selects, read as src/bdd/step-files.ts's
// selectedPickles reads them, and "the scenarios tagged @local" are the ones `--tags @local` selects. A practice run of
// nested-run scenarios is a scenario whose step starts a practice run on one of the harness's lists of them, which a
// scenario names in one of two steps:
// - "a practice run runs every scenario that starts a nested run, except this one" (#661), which holds every scenario
//   on NESTED_RUN_SCENARIOS but its own;
// - "a practice run runs the scenarios on the sample list", which holds the scenarios on NESTED_RUN_SAMPLE.
// A practice run on one named scenario, "a practice run runs the scenario {string}", holds that scenario, and counts
// toward "no practice run holds more than four", but it isn't a run of a list.
//
// "The unit tests that check the sample list" are the test files under the copy's src that name NESTED_RUN_SAMPLE, or
// src/bdd/memory.test.ts, which checks NESTED_RUN_SCENARIOS, when none does. They run with `node --test` and the spec
// reporter, in a scratch copy of this checkout: its src, features and scripts copied, so a Given can change the copy's
// sample list, and its node_modules linked.
import { After, Given, Then, When } from "@cucumber/cucumber";
import type { Pickle } from "@cucumber/messages";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as harness from "../../src/bdd/memory.ts";
import { selectedPickles } from "../../src/bdd/step-files.ts";
import { assertSelectedReported, cleanUpPracticeRuns, lastRunReportedNames, practiceRunOfSuiteScenarios } from "./pbi-661.steps.ts";

const repo = process.cwd();
const SAMPLE_DECLARATION = /export const NESTED_RUN_SAMPLE\s*:\s*readonly string\[\]\s*=\s*\[/;
const EVERY = /^a practice run runs every scenario that starts a nested run\b/;
const SAMPLE = /^a practice run runs the scenarios on the sample list$/;
const ONE = /^a practice run runs the scenario "(.*)"$/;
const UNIT_TEST_MS = 5 * 60_000;
/** Room for #661's practice run of suite scenarios, and its wait for a nested-run slot. */
const SAMPLE_RUN = { timeout: 2 * 60 * 60_000 };

/** The sample list as the harness reads it now. */
const sampleList = (): readonly string[] => harness.NESTED_RUN_SAMPLE;

type PracticeRun = { scenario: string; ofList: "every" | "sample" | undefined; holds: string[] };

type Ctx = {
  sample?: readonly string[];
  listed?: PracticeRun[];
  copy?: string;
  changedName?: string;
  tests?: { status: number | null; out: string; files: string[] };
};

function ctx(world: object): Ctx {
  const w = world as { pbi1285?: Ctx };
  w.pbi1285 ??= {};
  return w.pbi1285;
}

After({ tags: "@pbi-1285", timeout: 120_000 }, function () {
  const c = (this as { pbi1285?: Ctx }).pbi1285;
  if (c?.copy) rmSync(c.copy, { recursive: true, force: true });
  // @ac-3's practice run is #661's, whose After doesn't fire for a @pbi-1285 scenario: kill what it left and delete its folders.
  cleanUpPracticeRuns(this);
});

const pickleCache = new Map<string, Pickle[]>();
function pickles(tags: string): Pickle[] {
  let p = pickleCache.get(tags);
  if (!p) pickleCache.set(tags, (p = selectedPickles({ cwd: repo, paths: ["features"], args: tags ? ["--tags", tags] : [] })));
  return p;
}

/** The practice runs of the suite's own scenarios among `ps`, with the scenarios each holds. */
function practiceRuns(ps: Pickle[]): PracticeRun[] {
  const out: PracticeRun[] = [];
  for (const p of ps) {
    for (const s of p.steps) {
      if (EVERY.test(s.text)) out.push({ scenario: p.name, ofList: "every", holds: harness.NESTED_RUN_SCENARIOS.filter((n) => n !== p.name) });
      else if (SAMPLE.test(s.text)) out.push({ scenario: p.name, ofList: "sample", holds: [...sampleList()] });
      else {
        const m = ONE.exec(s.text);
        if (m) out.push({ scenario: p.name, ofList: undefined, holds: [m[1]!] });
      }
    }
  }
  return out;
}

const listed = (world: object): PracticeRun[] => {
  const l = ctx(world).listed;
  assert.ok(l, "no scenarios were listed");
  return l;
};

const nestedCount = (r: PracticeRun) => r.holds.filter((n) => harness.NESTED_RUN_SCENARIOS.includes(n)).length;

// ---- @ac-1 ----

When("the harness's sample list is read", function () {
  ctx(this).sample = sampleList();
});

const sample = (world: object): readonly string[] => {
  const s = ctx(world).sample;
  assert.ok(s, "the sample list wasn't read");
  return s;
};

Then("it names at least one scenario", function () {
  assert.ok(sample(this).length >= 1, "the sample list names no scenario");
});

Then("it names at most four scenarios", function () {
  const s = sample(this);
  assert.ok(s.length <= 4, `the sample list names ${s.length} scenarios: ${JSON.stringify(s)}`);
});

Then("every scenario it names is one the harness lists as starting a nested run", function () {
  const s = sample(this);
  assert.ok(s.length > 0, "the sample list names no scenario");
  const others = s.filter((n) => !harness.NESTED_RUN_SCENARIOS.includes(n));
  assert.deepEqual(others, [], "these names on the sample list aren't on the harness's list of scenarios that start a nested run");
});

When("the scenarios CI runs are listed", function () {
  ctx(this).listed = practiceRuns(pickles("not @local"));
});

When("the scenarios tagged @local are listed", function () {
  ctx(this).listed = practiceRuns(pickles("@local"));
});

Then("exactly one of them is a practice run of nested-run scenarios", function () {
  const ofLists = listed(this).filter((r) => r.ofList !== undefined);
  assert.equal(ofLists.length, 1, `these scenarios are practice runs of nested-run scenarios: ${JSON.stringify(ofLists.map((r) => r.scenario))}`);
});

Then("the scenarios that practice run holds are exactly the scenarios on the sample list", function () {
  const ofLists = listed(this).filter((r) => r.ofList !== undefined);
  assert.equal(ofLists.length, 1, `there isn't exactly one practice run of nested-run scenarios: ${JSON.stringify(ofLists.map((r) => r.scenario))}`);
  const s = sampleList();
  assert.ok(s.length > 0, "the sample list names no scenario");
  assert.deepEqual([...ofLists[0]!.holds].sort(), [...s].sort(), `"${ofLists[0]!.scenario}" doesn't hold exactly the scenarios on the sample list`);
});

Then("none of them is a practice run of every scenario that starts a nested run", function () {
  const every = listed(this).filter((r) => r.ofList === "every");
  assert.deepEqual(every.map((r) => r.scenario), [], "these scenarios are practice runs of every scenario that starts a nested run");
});

Then("no practice run among them holds more than four scenarios that start a nested run", function () {
  const big = listed(this).filter((r) => nestedCount(r) > 4);
  assert.deepEqual(big.map((r) => `${r.scenario}: ${nestedCount(r)}`), [], "these practice runs hold more than four scenarios that start a nested run");
});

// ---- @ac-4 ----

Then("one of them is a practice run of every scenario that starts a nested run", function () {
  const every = listed(this).filter((r) => r.ofList === "every");
  assert.equal(every.length, 1, `these scenarios tagged @local are practice runs of every scenario that starts a nested run: ${JSON.stringify(every.map((r) => r.scenario))}`);
});

// ---- @ac-2 ----

Given("a scratch copy of this checkout", function () {
  const dir = mkdtempSync(join(tmpdir(), "pbi1285-copy-"));
  ctx(this).copy = dir;
  for (const d of ["src", "features", "scripts"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) cpSync(join(repo, f), join(dir, f));
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
});

const copy = (world: object): string => {
  const d = ctx(world).copy;
  assert.ok(d, "there is no scratch copy");
  return d;
};

/** Writes `names` as the copy's sample list, in place of the list its src/bdd/memory.ts holds. */
function writeSample(dir: string, names: readonly string[]): void {
  const file = join(dir, "src", "bdd", "memory.ts");
  const text = readFileSync(file, "utf8");
  const m = SAMPLE_DECLARATION.exec(text);
  assert.ok(m, "the copy's src/bdd/memory.ts declares no NESTED_RUN_SAMPLE");
  const open = m.index + m[0].length;
  const close = text.indexOf("];", open);
  assert.ok(close >= 0, "the copy's NESTED_RUN_SAMPLE has no end");
  writeFileSync(file, `${text.slice(0, open)}\n${names.map((n) => `  ${JSON.stringify(n)},\n`).join("")}${text.slice(close)}`);
}

Given("the copy's sample list also names {string}", function (name: string) {
  writeSample(copy(this), [...sampleList(), name]);
});

// With no name on the list there's none to change, so the copy keeps its list, and the Thens fail on tests that pass.
Given("the copy's sample list has its first name changed by one word to a name no scenario has", function () {
  const s = sampleList();
  if (s.length === 0) return;
  const words = s[0]!.split(" ");
  const at = words.findIndex((w) => /^[A-Za-z]{3,}$/.test(w));
  assert.ok(at >= 0, `the sample list's first name, "${s[0]}", has no word to change`);
  words[at] = words[at] === "Nowhere" ? "Elsewhere" : "Nowhere";
  const changed = words.join(" ");
  assert.ok(!pickles("").some((p) => p.name === changed), `a scenario is named "${changed}"`);
  ctx(this).changedName = changed;
  writeSample(copy(this), [changed, ...s.slice(1)]);
});

When("the unit tests that check the sample list run in that copy", { timeout: UNIT_TEST_MS + 30_000 }, function () {
  const dir = copy(this);
  const named = (readdirSync(join(dir, "src"), { recursive: true, encoding: "utf8" }) as string[])
    .filter((f) => f.endsWith(".test.ts"))
    .filter((f) => readFileSync(join(dir, "src", f), "utf8").includes("NESTED_RUN_SAMPLE"))
    .map((f) => join("src", f));
  const files = named.length ? named : [join("src", "bdd", "memory.test.ts")];
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...files], { cwd: dir, encoding: "utf8", timeout: UNIT_TEST_MS, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
  ctx(this).tests = { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, files };
});

const tests = (world: object) => {
  const t = ctx(world).tests;
  assert.ok(t, "the unit tests didn't run");
  return t;
};

Then("they ran a check of the sample list", function () {
  const t = tests(this);
  assert.match(t.out, /^\s*[✔✖].*\bsample list\b/im, `no test of ${t.files.join(", ")} is a check of the sample list:\n${t.out.slice(-4000)}`);
});

Then("they pass", function () {
  const t = tests(this);
  assert.equal(t.status, 0, `the unit tests failed:\n${t.out.slice(-4000)}`);
});

Then("they fail", function () {
  const t = tests(this);
  assert.notEqual(t.status, 0, `the unit tests passed:\n${t.out.slice(-4000)}`);
});

Then("their output gives the name {string}", function (name: string) {
  const t = tests(this);
  assert.ok(t.out.includes(name), `the unit tests' output doesn't give "${name}":\n${t.out.slice(-4000)}`);
});

Then("their output gives the changed name", function () {
  const name = ctx(this).changedName;
  assert.ok(name, "the sample list names no scenario, so no name was changed");
  const t = tests(this);
  assert.ok(t.out.includes(name), `the unit tests' output doesn't give "${name}":\n${t.out.slice(-4000)}`);
});

// ---- @ac-3 ----

// With no name on the list there's nothing to run, so nothing runs and the Thens fail on the empty list.
When("a practice run runs the scenarios on the sample list", SAMPLE_RUN, async function () {
  await practiceRunOfSuiteScenarios(this, sampleList());
});

Then("each scenario on the sample list reports a result", function () {
  assertSelectedReported(this, "the sample list names no scenario, so the practice run ran none");
  // What the practice run's report shows it ran, not the names the When passed in, so a run that starts other scenarios fails.
  assert.deepEqual(lastRunReportedNames(this), [...new Set(sampleList())].sort(), "the practice run didn't run exactly the scenarios on the sample list");
});
