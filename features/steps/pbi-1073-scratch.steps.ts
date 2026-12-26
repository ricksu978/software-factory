// Step definitions for features/pbi-1073-merge-check-names-ambiguous-steps.feature: `npm run merge-check` in a
// scratch tree.
//
// The contract these steps set up, which the code reads:
// - The scratch tree holds only the merge check's files: the repo's package.json, the files its `merge-check` script
//   names that exist in the repo, and every file those import through a relative path, each a link to the repo's
//   file, so Node loads it from the repo's path. Its node_modules is a link to the repo's. A file the script needs
//   must be reachable that way.
// - The feature files go under features/, one scenario each, with a `Given` for each step the scenario names. The step
//   files go where the scenario names them, each defining its steps with cucumber-js's `Given`, so the merge check
//   finds them under features/steps/. Each step, and a `Before` hook in each step file, appends a line to
//   STEPS_RAN in the tree when it runs, so a scenario sees whether the merge check ran any of the tree's step code
//   rather than only a dry run of its scenarios, which runs no step or hook (#1210).
// - The merge check exits non-zero when a step matches more than one definition, and its output names each such step
//   with the two files that define it, in one paragraph of the output, lines with no blank line between them, that says
//   the step is ambiguous. With every step defined once, it exits 0 and
//   names no step as ambiguous.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const LIMIT_MS = 120_000;
/** The file in the scratch tree each of its steps and hooks appends a line to when it runs. */
const STEPS_RAN = ".scratch-steps-ran";

type Ctx = { dir?: string; steps: Map<string, string[]>; ran?: { status: number | null; output: string } };

function ctx(world: object): Ctx {
  const w = world as { pbi1073Scratch?: Ctx };
  w.pbi1073Scratch ??= { steps: new Map() };
  return w.pbi1073Scratch;
}

After(function () {
  const dir = (this as { pbi1073Scratch?: Ctx }).pbi1073Scratch?.dir;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** The repo's files the merge check needs: those its script names, and what they import by relative path. */
function mergeCheckFiles(): string[] {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const script = pkg.scripts?.["merge-check"] ?? "";
  const queue = script.split(/\s+/).map((w) => w.replace(/^["']|["']$/g, "")).filter((w) => w && existsSync(join(repo, w)) && /\.[cm]?[jt]s$/.test(w));
  const seen = new Set<string>();
  while (queue.length) {
    const file = normalize(queue.shift()!);
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(join(repo, file), "utf8");
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = relative(repo, resolve(repo, dirname(file), m[1]));
      if (existsSync(join(repo, target))) queue.push(target);
    }
  }
  return [...seen];
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function scratchTree(world: object, steps: string[]): void {
  const c = ctx(world);
  assert.ok(!c.dir, "the scratch tree was set up twice");
  const dir = mkdtempSync(join(tmpdir(), "pbi1073-"));
  c.dir = dir;
  copyFileSync(join(repo, "package.json"), join(dir, "package.json"));
  for (const f of mergeCheckFiles()) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    symlinkSync(join(repo, f), join(dir, f));
  }
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
  steps.forEach((step, i) => {
    write(dir, `features/scratch-${i + 1}.feature`, `Feature: Scratch ${i + 1}\n\n  Scenario: Uses a step\n    Given ${step}\n`);
  });
}

function define(world: object, file: string, step: string): void {
  const c = ctx(world);
  assert.ok(c.dir, "no scratch tree was set up");
  const list = [...(c.steps.get(file) ?? []), step];
  c.steps.set(file, list);
  const ran = (what: string) => `appendFileSync(${JSON.stringify(STEPS_RAN)}, ${JSON.stringify(`${file}: ${what}\n`)})`;
  const body = [`Before(function () { ${ran("Before hook")}; });`, ...list.map((s) => `Given(${JSON.stringify(s)}, function () { ${ran(s)}; });`)].join("\n");
  write(c.dir, file, `import { Before, Given } from "@cucumber/cucumber";\nimport { appendFileSync } from "node:fs";\n\n${body}\n`);
}

Given("a scratch tree with only the merge check's files, where a feature file uses the step {string}", function (step: string) {
  scratchTree(this, [step]);
});

Given("a scratch tree with only the merge check's files, where feature files use the steps {string} and {string}", function (a: string, b: string) {
  scratchTree(this, [a, b]);
});

Given("the step files {string} and {string} both define the step {string}", function (a: string, b: string, step: string) {
  define(this, a, step);
  define(this, b, step);
});

Given("only the step file {string} defines the step {string}", function (file: string, step: string) {
  define(this, file, step);
});

When("{string} runs in the scratch tree", { timeout: LIMIT_MS + 30_000 }, function (command: string) {
  assert.equal(command, "npm run merge-check");
  const c = ctx(this);
  assert.ok(c.dir, "no scratch tree was set up");
  const r = spawnSync("npm", ["run", "merge-check"], { cwd: c.dir, encoding: "utf8", timeout: LIMIT_MS, env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } });
  c.ran = { status: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
});

function ran(world: object) {
  const r = ctx(world).ran;
  assert.ok(r, "the merge check didn't run");
  return r;
}

Then("the merge check exits with a non-zero code", function () {
  assert.notEqual(ran(this).status, 0, `the merge check exited 0:\n${ran(this).output}`);
});

Then("the merge check exits with code {int}", function (code: number) {
  assert.equal(ran(this).status, code, `the merge check exited ${ran(this).status}:\n${ran(this).output}`);
});

/** The paragraphs of the output that say a step is ambiguous. */
const ambiguousLines = (output: string) => output.split(/\n\s*\n/).filter((p) => /ambiguous/i.test(p));

Then("its output names the ambiguous step {string}", function (step: string) {
  const lines = ambiguousLines(ran(this).output).filter((l) => l.includes(step));
  assert.ok(lines.length > 0, `the output names no ambiguous step "${step}":\n${ran(this).output}`);
});

Then("its output names the file {string}", function (file: string) {
  assert.ok(ran(this).output.includes(file), `the output doesn't name "${file}":\n${ran(this).output}`);
});

Then("its output names the ambiguous step {string} with the files {string} and {string}", function (step: string, a: string, b: string) {
  const lines = ambiguousLines(ran(this).output).filter((l) => l.includes(step));
  assert.ok(lines.some((l) => l.includes(a) && l.includes(b)), `no paragraph of the output names the ambiguous step "${step}" with "${a}" and "${b}":\n${ran(this).output}`);
});

Then("its output names no ambiguous step", function () {
  const r = ran(this);
  const named = [...ctx(this).steps.values()].flat().filter((s) => ambiguousLines(r.output).some((l) => l.includes(s)));
  assert.deepEqual(named, [], `the output names an ambiguous step:\n${r.output}`);
});

Then("the merge check ran none of the scratch tree's steps, only a dry run of its scenarios", function () {
  const r = ran(this);
  const dir = ctx(this).dir!;
  const steps = existsSync(join(dir, STEPS_RAN)) ? readFileSync(join(dir, STEPS_RAN), "utf8").trim() : "";
  assert.equal(steps, "", `the merge check ran the scratch tree's step code:\n${steps}`);
  // The dry run's report: a line that says every step matches one definition, or one naming a step that doesn't.
  assert.match(r.output, /^merge-check: (?:every step the feature files use|\d+ (?:ambiguous|undefined) steps?)/m, `the merge check printed no dry run's report:\n${r.output}`);
});
