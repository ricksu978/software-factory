// Step definitions for features/pbi-1312-timing-guard-block-sleep-and-shrinking-allowlist.feature.
//
// The scenarios run the guard, `elapsedGuard` from src/bdd/elapsed-guard.ts, over a scratch repo written to a temp
// directory, or over this repo, through #783's steps (pbi-783.steps.ts) and #1209's (pbi-1209.steps.ts): the scratch
// repo and its files "has:" a table of lines, the allowlist, empty or letting a file hold some breaks of the rule, "the
// guard test runs over" it, "fails" and "passes", "it names <file>", "at line <n>", and "it doesn't name <file> at line
// <n>". On top of them:
// - A file "holds 1 short wait, giving up after 10 seconds": line 10 is `const deadline0 = Date.now() + 10_000;`, as
//   #1209's file holding several short waits has, one a line.
// - A file "holds no break of the rule": it is written with filler lines that say nothing, line 1 an import for a step
//   definition or unit test, and a feature, a scenario and practice steps that bound no time for a feature file.
// - "The scratch repo holds no file <file>": the file isn't written, and any copy of it is removed.
// - "It names <file> at line <n> as a fixed sleep followed by an assertion": a finding names that file at that line and
//   says "fixed sleep followed by an assertion".
// - "It says to write <n> as the allowlist entry for <file>": a finding names the file and its message mentions the
//   allowlist and says "write <n>".
// - "It says to remove the allowlist entry for <file>": a finding names the file and its message mentions the allowlist
//   and says "remove".
import { Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { featureStep, guard, scratch, show, stepsCode, writeLines } from "./pbi-783.steps.ts";

const re = (s: string) => new RegExp(`^${s}$`);

const unitFiller = (n: number) => (n === 1 ? `import { test } from "node:test";` : `// practice line ${n}`);

/** Writes `lines`, by number, into the scratch repo's unit test or step definition file at `path`. */
function code(world: object, path: string, lines: Map<number, string>): void {
  if (path.startsWith("features/steps/")) stepsCode(world, path, lines);
  else writeLines(world, path, lines, unitFiller);
}

// ---- the scratch repo ----

Given(re(`the scratch repo's (?:step definitions|unit test) "([^"]+)" holds? 1 short wait, giving up after 10 seconds`), function (path: string) {
  code(this, path, new Map([[10, "const deadline0 = Date.now() + 10_000;"]]));
});

Given(re(`the scratch repo's (step definitions|unit test|feature file) "([^"]+)" holds no break of the rule`), function (kind: string, path: string) {
  if (kind === "feature file") {
    for (let i = 0; i < 3; i++) featureStep(this, path, 4 + i, `Then practice step ${i + 1} holds`);
    return;
  }
  code(this, path, new Map([[10, "assert.equal(world.calls, 1);"]]));
});

Given(re(`the scratch repo holds no file "([^"]+)"`), function (path: string) {
  rmSync(join(scratch(this), path), { force: true });
});

// ---- what the guard says ----

Then(re(`it names "([^"]+)" at line (\\d+) as a fixed sleep followed by an assertion`), function (path: string, n: string) {
  const g = guard(this);
  assert.ok(
    g.findings.some((f) => f.file === path && f.line === Number(n) && /\bfixed sleep followed by an assertion\b/i.test(f.message)),
    `the guard doesn't name ${path} at line ${n} as a fixed sleep followed by an assertion:\n${show(g)}`,
  );
});

Then(re(`it says to write (\\d+) as the allowlist entry for "([^"]+)"`), function (n: string, path: string) {
  const g = guard(this);
  const write = new RegExp(`\\bwrite ${n}\\b`, "i");
  assert.ok(
    g.findings.some((f) => f.file === path && /allowlist/i.test(f.message) && write.test(f.message)),
    `no finding says to write ${n} as the allowlist entry for ${path}:\n${show(g)}`,
  );
});

Then(re(`it says to remove the allowlist entry for "([^"]+)"`), function (path: string) {
  const g = guard(this);
  assert.ok(
    g.findings.some((f) => f.file === path && /allowlist/i.test(f.message) && /\bremove\b/i.test(f.message)),
    `no finding says to remove the allowlist entry for ${path}:\n${show(g)}`,
  );
});
