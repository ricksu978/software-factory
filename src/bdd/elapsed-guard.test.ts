import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ALLOWLIST_FILE, clockChecks, elapsedGuard, evalMs, featureChecks, readAllowlist, shortWaits, sleepAsserts } from "./elapsed-guard.ts";

function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "elapsed-guard-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("a step that bounds how long something takes is a check of elapsed time", () => {
  const text = [
    "Feature: x",
    "  Scenario: y",
    "    Then it finishes in under 1.5 seconds",
    "    Then the Floor's data arrives in under 500 ms",
    "    And the tick finishes in less than 2 seconds",
    "    Then the Floor's data arrives within 500 ms",
    "    Then the command ends within 30 seconds",
    "    Then it takes less than 2 seconds",
    "    And the cell waited at most 1 minute",
    "    And it answered no more than 35 seconds after it asked",
    "    Given item 701's stage began waiting on CI 5 minutes ago",
    "    Then the step's time limit is 60 seconds",
    '    Given the step "Then it finishes in under 1.5 seconds"',
    "  A description that says it loads in under 1.5 seconds",
    "    | Then it finishes in under 1.5 seconds |",
  ].join("\n");
  assert.deepEqual(featureChecks(text), [3, 4, 5, 6, 7, 8, 9, 10]);
});

test("a time on a fake clock, or inside a quote with escaped quotes, bounds no elapsed time", () => {
  const text = [
    "Feature: x",
    "  Scenario: y",
    "    And the second worker's fake clock moves at most 30 seconds on",
    "    And each tick came at most 1 second after the one before, on its clock",
    '    And the step "When it runs on \\"takes over within 30 seconds\\"" holds',
  ].join("\n");
  assert.deepEqual(featureChecks(text), []);
});

test("a Scenario Outline step whose time limit comes from its Examples table is a check", () => {
  const text = [
    "Feature: x",
    "  Scenario Outline: y",
    "    Then it finishes in under <limit>",
    "    And the data arrives within <ms> ms",
    "    And it shows <state>",
    "",
    "    Examples:",
    "      | limit       | ms   | state |",
    "      | 1.5 seconds | 1500 | green |",
    "",
    "  Scenario Outline: z",
    "    Then it shows <state> in under <what>",
    "    Examples:",
    "      | state | what       |",
    "      | green | two items  |",
    "  Scenario: w",
    "    Then it shows <limit>",
    "    Examples:",
    "      | limit       |",
    "      | in under 1 second |",
  ].join("\n");
  assert.deepEqual(featureChecks(text), [3, 4]);
});

test("a step definition comparing a clock difference to a limit, inline or kept in a name, is a check", () => {
  const code = [
    "assert.ok(performance.now() - from < 1500);",
    'assert.ok(Date.now() - started <= 2_000, "too slow");',
    "if (Date.now() - t0 > LIMIT_MS) throw new Error();",
    "const ms = performance.now() - from;",
    'assert.ok(ms < 1500, "took too long");',
    "const since = new Date(Date.now() - 5 * 60_000);",
    "const took = performance.now() - from;",
    "console.log(`the read took ${took} ms`);",
    "while (Date.now() - start < limit) await sleep(10);",
    "const f = (x: number) => x;",
  ].join("\n");
  assert.deepEqual(clockChecks(code), [1, 2, 3, 5]);
});

test("a check written over several lines, kept in a property, rounded, or from a stored end reading is a check", () => {
  assert.deepEqual(clockChecks("assert.ok(\n  Date.now() - from < 1500,\n  'slow');"), [2]);
  assert.deepEqual(clockChecks("const end = performance.now();\nassert.ok(end - from < 1500);"), [2]);
  assert.deepEqual(clockChecks("c.ran = { ms: Date.now() - from };\nassert.ok(c.ran.ms < 1500);"), [2]);
  assert.deepEqual(clockChecks("c.ms = Date.now() - from;\nassert.ok(c.ms <= 1500);"), [2]);
  assert.deepEqual(clockChecks("const took = Math.round(performance.now() - from);\nassert.ok(took < 1500);"), [2]);
  assert.deepEqual(clockChecks("const s = (Date.now() - from) / 1000;\nif (s > 5) {\n  throw new Error('slow');\n}"), [2]);
});

test("a difference less a method's reading of the earlier time is a check", () => {
  assert.deepEqual(clockChecks("assert.ok(Date.now() - since.getTime() < 2000);"), [1]);
  assert.deepEqual(clockChecks("assert.ok(Date.now() - start.valueOf() < 2000);"), [1]);
  assert.deepEqual(clockChecks("const el = Date.now() - c.since.getTime();\nassert.ok(el < 2000);"), [2]);
});

test("an if whose block throws after other statements is a check, and one whose block only logs is not", () => {
  const code = 'const el = performance.now() - t0;\nif (el > 1500) {\n  console.log(el);\n  throw new Error("slow");\n}';
  assert.deepEqual(clockChecks(code), [2]);
  assert.deepEqual(clockChecks("const el = performance.now() - t0;\nif (el > 1500) {\n  console.log(el);\n}\nthrow x;"), []);
});

test("a check in a string, a comment or a polling loop is no check", () => {
  const code = [
    "// assert.ok(Date.now() - from < 1500);",
    "/* assert.ok(Date.now() - from < 1500); */",
    "write(`assert.ok(Date.now() - from < 1500);",
    "assert.ok(Date.now() - from < 1500);`);",
    "while (Date.now() - start < limit) {",
    "  await sleep(10);",
    "}",
    "const end = Date.now() + 5000;",
    "assert.ok(end > 0);",
  ].join("\n");
  assert.deepEqual(clockChecks(code), []);
});

test("a regex literal holding a quote, a backtick or a `/*` hides no check after it", () => {
  const check = "assert.ok(Date.now() - from < 1500);";
  assert.deepEqual(clockChecks(`const plain = (s) => s.replace(/\`/g, "");\n${check}`), [2]);
  assert.deepEqual(clockChecks(`const bare = /done/i;\n${check}`), [2]);
  assert.deepEqual(clockChecks(`const ok = !/^a:\\/\\/[^/*]+\\//i.test(u);\n${check}`), [2]);
  assert.deepEqual(clockChecks(`const q = /it's/;\nif (x) return /"/.test(y);\n${check}`), [3]);
  assert.deepEqual(clockChecks(`const half = a / 2 / 3;\n${check}`), [2]);
});

test("a template nested in another's `${...}` hides no check after it, and its text is still no check", () => {
  const check = "assert.ok(Date.now() - from < 1500);";
  const quote = "const q = (s) => `'${s.replace(/'/g, `'\\\\''`)}'`;";
  assert.deepEqual(clockChecks(`${quote}\n${check}`), [2]);
  assert.deepEqual(clockChecks("write(`a ${`b ${'it\\'s'} assert.ok(Date.now() - from < 1500);`} c`);"), []);
  assert.deepEqual(clockChecks("write(`${ {a: 1}.a } x`);\n" + check), [2]);
});

test("the guard names each check with its file, its line and the alternative", () => {
  const root = repoWith({
    "features/pbi-900-quick.feature": "Feature: x\n  Scenario: y\n    Then it finishes in under 1.5 seconds\n",
    "features/steps/pbi-900.steps.ts": "// a\nassert.ok(performance.now() - from < 1500);\n",
    "features/steps/pbi-901.steps.ts": "// nothing\n",
  });
  try {
    const g = elapsedGuard(root);
    assert.equal(g.ok, false);
    assert.deepEqual(g.findings.map((f) => `${f.file}:${f.line}`), ["features/pbi-900-quick.feature:3", "features/steps/pbi-900.steps.ts:2"]);
    for (const f of g.findings) assert.match(f.message, /fake timers.*in flight/);
    assert.match(g.report, /features\/pbi-900-quick\.feature:3/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file on the allowlist may hold as many checks as it lets, and no more", () => {
  const slow = "Feature: x\n  Scenario: y\n    Then a finishes in under 1 second\n    Then b finishes in under 2 seconds\n";
  const root = repoWith({ "features/pbi-900-slow.feature": slow, [ALLOWLIST_FILE]: JSON.stringify({ "features/pbi-900-slow.feature": { checks: 2, reason: "real processes" } }) });
  try {
    assert.deepEqual(readAllowlist(root), new Map([["features/pbi-900-slow.feature", { checks: 2, reason: "real processes" }]]));
    assert.equal(elapsedGuard(root).ok, true);
    writeFileSync(join(root, "features/pbi-900-slow.feature"), `${slow}    Then c finishes in under 3 seconds\n`);
    const g = elapsedGuard(root);
    assert.equal(g.ok, false);
    assert.equal(g.findings.length, 1);
    assert.equal(g.findings[0].file, "features/pbi-900-slow.feature");
    assert.match(g.findings[0].message, /holds 3 .* allowlist lets it hold 2/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an allowlist entry without a written reason, or a bare count, is an error", () => {
  for (const entry of [2, { checks: 2 }, { checks: 2, reason: "  " }]) {
    const root = repoWith({ [ALLOWLIST_FILE]: JSON.stringify({ "features/a.feature": entry }) });
    try {
      assert.throws(() => readAllowlist(root), /features\/a\.feature/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a repo without an allowlist has an empty one", () => {
  const root = repoWith({ "features/a.feature": "Feature: a\n" });
  try {
    assert.equal(readAllowlist(root), null);
    assert.equal(elapsedGuard(root).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #783, #1209: the guard itself, over this repo. A new test whose result depends on how busy the machine is fails here.
test("no test in this repo depends on how busy the machine is, beyond the allowlist", () => {
  const g = elapsedGuard(process.cwd());
  assert.equal(g.ok, true, g.report);
});

test("the allowlist names no file of #728's", () => {
  const a = readAllowlist(process.cwd()) ?? new Map();
  assert.ok(!a.has("features/pbi-728-floor-reads-ci-at-once.feature"));
  assert.ok(!a.has("features/steps/pbi-728.steps.ts"));
});

// #1209: no test's result depends on how busy the machine is.

test("a check that something took at least a given time is no upper limit, in an assertion or an if that throws", () => {
  const code = [
    "assert.ok(Date.now() - t0 >= 500, 'retried too soon');",
    "assert.ok(500 <= Date.now() - t0);",
    "if (Date.now() - t0 < 500) throw new Error('too soon');",
    "assert.ok(Date.now() - t1 < 2_000);",
    "assert.ok(2_000 > Date.now() - t1);",
    "if (Date.now() - t1 > 2_000) throw new Error('slow');",
  ].join("\n");
  assert.deepEqual(clockChecks(code), [4, 5, 6]);
});

test("number literal expressions give their milliseconds, and anything else gives none", () => {
  assert.equal(evalMs("10_000"), 10_000);
  assert.equal(evalMs(" 5 * 1000 "), 5_000);
  assert.equal(evalMs("5 * 60_000"), 300_000);
  assert.equal(evalMs("(2 + 1) * 1000"), 3_000);
  assert.equal(evalMs("LIMIT_MS"), undefined);
  assert.equal(evalMs("ms * 2"), undefined);
  assert.equal(evalMs("(1000"), undefined);
});

test("a wait that gives up after less than 60 seconds is short, with its line and its time", () => {
  const code = [
    "const deadline = Date.now() + 10_000;",
    "setTimeout(() => reject(new Error('timed out')), 5_000);",
    "await once(child, 'exit', { signal: AbortSignal.timeout(5 * 1000) });",
    "await Promise.race([done, new Promise((r) => setTimeout(r, 2_000))]);",
    "const until = Date.now() + 60_000;",
    "setTimeout(() => reject(new Error('timed out')), 120_000);",
    "const later = Date.now() + 5 * 60_000;",
    "const d = new Date(Date.now() + 5_000);",
    "setTimeout(() => res.socket?.destroy(), 30);",
    "const limit = Date.now() + LIMIT_MS;",
    "await clock.tickAsync(5_000);",
    "t.mock.timers.tick(5_000);",
    "// const deadline = Date.now() + 1_000;",
    "write(`const deadline = Date.now() + 1_000;`);",
  ].join("\n");
  assert.deepEqual(shortWaits(code), [{ line: 1, ms: 10_000 }, { line: 2, ms: 5_000 }, { line: 3, ms: 5_000 }, { line: 4, ms: 2_000 }]);
});

test("a timeout passed as an option, or a deadline in a polling loop's condition, is a wait that gives up", () => {
  const code = [
    "execFileSync('node', ['w.js'], { timeout: 5_000 });",
    "test('x', { timeout: 2_000 }, async () => {});",
    "while (Date.now() < start + 10_000) await sleep(50);",
    "const r = await nestedRun({ cwd, timeoutMs: 800, slot: false });",
    "while (!done && Date.now() - t0 < 3 * 1000) await sleep(50);",
    "When('y', { timeout: 60_000 }, async function () {});",
    "spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });",
    "const long = { timeout: RUN_TIMEOUT_MS };",
    "const r = flag ? timeout : 5_000;",
    "while (Date.now() < start + 60_000) await sleep(50);",
    "write(`{ timeout: 1_000 }`);",
  ].join("\n");
  assert.deepEqual(shortWaits(code), [{ line: 1, ms: 5_000 }, { line: 2, ms: 2_000 }, { line: 3, ms: 10_000 }, { line: 4, ms: 800 }, { line: 5, ms: 3_000 }]);
});

test("a fixed sleep followed by an assertion in its block is named, and a sleep in a polling loop or on a fake clock isn't", () => {
  assert.deepEqual(sleepAsserts("await sleep(500);\nassert.equal(world.calls, 1);"), [1]);
  assert.deepEqual(sleepAsserts("await new Promise((r) => setTimeout(r, 200));\nassert.ok(world.done);"), [1]);
  assert.deepEqual(sleepAsserts("await setTimeout(1_000);\nexpect(world.rows).toHaveLength(3);"), [1]);
  assert.deepEqual(sleepAsserts("Then('x', async function () {\n  await sleep(2_000);\n  const rows = await read();\n  assert.equal(rows.length, 0);\n});"), [2]);
  assert.deepEqual(sleepAsserts("await sleep(SETTLE_MS);\nassert.ok(x);"), [1]);
  assert.deepEqual(sleepAsserts("while (!done && Date.now() < end) await sleep(100);\nassert.ok(done);"), []);
  assert.deepEqual(sleepAsserts("for (let w = 0; !done && w < 5_000; w += 50) await sleep(50);\nassert.ok(done);"), []);
  assert.deepEqual(sleepAsserts("while (!done) {\n  await sleep(100);\n}\nassert.ok(done);"), []);
  assert.deepEqual(sleepAsserts("await clock.tickAsync(5_000);\nassert.equal(world.calls, 1);"), []);
  assert.deepEqual(sleepAsserts("await sleep(500);\nconsole.log('done');"), []);
});

test("the guard reads unit tests under src/ and web/src/ for upper limits and short waits, and step definitions for sleeps too", () => {
  const root = repoWith({
    "src/worker/a.test.ts": "// a\nassert.ok(Date.now() - started < 2_000);\nconst deadline = Date.now() + 2_000;\nawait sleep(500);\nassert.ok(x);\n",
    "web/src/b.test.ts": "// b\nassert.ok(Date.now() - started < 300);\n",
    "src/worker/c.ts": "assert.ok(Date.now() - started < 2_000);\n",
    "features/steps/d.steps.ts": "// d\nconst deadline = Date.now() + 10_000;\nawait sleep(500);\nassert.ok(x);\n",
  });
  try {
    const g = elapsedGuard(root);
    assert.equal(g.ok, false);
    assert.deepEqual(g.findings.map((f) => `${f.file}:${f.line}`), [
      "features/steps/d.steps.ts:2", "features/steps/d.steps.ts:3", "src/worker/a.test.ts:2", "src/worker/a.test.ts:3", "web/src/b.test.ts:2",
    ]);
    for (const f of g.findings.filter((x) => /gives up/.test(x.message))) assert.match(f.message, /60 seconds.*fake clock/);
    assert.match(g.findings[1].message, /fixed sleep followed by an assertion/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an allowlisted file counts every kind of break together", () => {
  const steps = "// d\nconst deadline = Date.now() + 10_000;\nconst until = Date.now() + 10_000;\nawait sleep(500);\nassert.ok(x);\n";
  const root = repoWith({ "features/steps/d.steps.ts": steps, [ALLOWLIST_FILE]: JSON.stringify({ "features/steps/d.steps.ts": { checks: 2, reason: "real processes" } }) });
  try {
    const g = elapsedGuard(root);
    assert.deepEqual(g.findings.map((f) => f.file), ["features/steps/d.steps.ts"]);
    assert.match(g.findings[0].message, /holds 3 breaks of the rule, on lines 2, 3, 4, where its allowlist lets it hold 2/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a race against a sleep, or a function that wraps one, a wait helper's short limit, a named deadline and a loop that counts its sleeps are short waits", () => {
  const forms: [string, number][] = [
    ["await Promise.race([exited, sleep(5_000)]);", 1],
    ["const late = () => sleep(5_000);\nawait Promise.race([exited, late()]);", 2],
    ["await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('late'), 10_000))]);", 1],
    ["const done = await Promise.race([calls, new Promise((r) => { timer = setTimeout(r, 15_000, 'late'); })]);", 1],
    ["await waitFor(() => done, 10_000);", 1],
    ["const WAIT_MS = 5_000;\nconst until = Date.now() + WAIT_MS;", 2],
    ["for (let i = 0; i < 50 && !done; i++) await sleep(100);\nassert.ok(done);", 1],
  ];
  for (const [code, line] of forms) assert.deepEqual(shortWaits(code).map((w) => w.line), [line], code);
});

test("a date built from the clock, a time compared with the clock, a wait helper's name nothing awaits, a loop that runs its count through, or a retry around a polling loop is no short wait", () => {
  for (const code of [
    "const at = new Date(Date.now() + 1000);",
    "assert.ok(ended.getTime() <= Date.now() + slack);",
    "assert.ok(waitBefore(2) > 0);",
    "for (let i = 0; i < 3; i++) await sleep(100);",
    "for (let i = 0; i < 1000 && !done; i++) await sleep(100);",
    "for (let attempt = 0; attempt < 5; attempt++) {\n  for (let i = 0; i < 1000 && !up; i++) await sleep(100);\n  if (up) return;\n}",
  ]) assert.deepEqual(shortWaits(code), [], code);
});

test("a wait helper's pause between checks beside a long limit, a count, or a race against a fake clock's sleep is no short wait", () => {
  for (const code of [
    "await waitFor(() => done, 90_000, 50);",
    "await waitFor('the row', () => done, { limitMs: 90_000, pollMs: 50 });",
    "await waitForCalls(2);",
    "await Promise.race([answer, clock.sleep(5_000)]);",
  ]) assert.deepEqual(shortWaits(code), [], code);
  assert.deepEqual(shortWaits("await waitFor(() => done, 10_000, 50);"), [{ line: 1, ms: 10_000 }]);
});

test("a timer that resolves through an arrow, sits in a block, or comes from timers/promises under another name, then an assertion, is a fixed sleep", () => {
  const assertAfter = (sleep: string) => sleepAsserts(`${sleep}\nassert.ok(world.done);`);
  assert.deepEqual(assertAfter("await new Promise((r) => setTimeout(r, 500));"), [1]);
  assert.deepEqual(assertAfter("await new Promise((resolve) => setTimeout(() => resolve(), 500));"), [1]);
  assert.deepEqual(assertAfter("await new Promise((r) => { setTimeout(r, 500); });"), [1]);
  assert.deepEqual(assertAfter("import { setTimeout as pause } from 'node:timers/promises';\nawait pause(500);"), [2]);
  // A timer that resolves one side of a race is the race's limit, not a sleep.
  assert.deepEqual(assertAfter("const code = await Promise.race([exited, new Promise((resolve) =>\n  setTimeout(() => resolve('late'), 10_000))]);"), []);
});

test("a polling loop that sleeps and then asserts it is still inside its 60 second deadline is no fixed sleep", () => {
  const poll = 'const end = Date.now() + 60_000;\nwhile (!done) {\n  await sleep(100);\n  assert.ok(Date.now() < end, "gave up after 60 seconds");\n}';
  assert.deepEqual(sleepAsserts(poll), []);
  assert.deepEqual(shortWaits(poll), []);
  assert.deepEqual(sleepAsserts("do {\n  await sleep(100);\n  assert.ok(Date.now() < end);\n} while (!done);"), []);
  assert.deepEqual(sleepAsserts("for (let i = 0; !done; i++) {\n  await sleep(100);\n  assert.ok(i < 600);\n}"), []);
  // A loop over items runs no polls: a sleep in it, then an assertion, is a fixed sleep.
  assert.deepEqual(sleepAsserts("for (const x of items) {\n  await sleep(100);\n  assert.ok(x.done);\n}"), [2]);
});

test("TypeScript's non-null `!` or an index on the earlier reading, or a `!` before a division, hides no clock check", () => {
  assert.deepEqual(clockChecks("assert.ok(Date.now() - c.startedAt! < 5_000);"), [1]);
  assert.deepEqual(clockChecks("assert.ok(Date.now() - times[0] < 5_000);"), [1]);
  assert.deepEqual(clockChecks("assert.ok(Date.now() - times[0]!.at < 5_000);"), [1]);
  assert.deepEqual(clockChecks("const s = d.timeoutMs! / 1_000;\nassert.ok(Date.now() - from < 1500);"), [2]);
  assert.deepEqual(clockChecks("assert.ok(Date.now() - a !== b);"), []);
});

// #1312: a fixed sleep written with blocks, a wait helper's limit imported, and an allowlist that can only shrink.

test("a timer whose callback resolves inside a block, then an assertion, is a fixed sleep, on one line or several", () => {
  const assertAfter = (sleep: string) => sleepAsserts(`${sleep}\nassert.ok(world.done);`);
  assert.deepEqual(assertAfter("await new Promise((resolve) => { setTimeout(() => { resolve(); }, 500); });"), [1]);
  assert.deepEqual(assertAfter("await new Promise((resolve) => { setTimeout(() => { resolve() }, 500) });"), [1]);
  assert.deepEqual(assertAfter("await new Promise((resolve) => {\n  setTimeout(() => {\n    resolve();\n  }, 500);\n});"), [2]);
  assert.deepEqual(sleepAsserts("When('x', async function () {\n  await new Promise((resolve) => { setTimeout(() => { resolve(); }, 500); });\n});"), []);
  // A callback that does more than resolve may be the behaviour under test, and isn't read as a sleep.
  assert.deepEqual(assertAfter("await new Promise((resolve) => { setTimeout(() => { world.go(); resolve(); }, 500); });"), []);
  // A callback that calls anything but the promise's own resolver isn't a sleep: the promise resolves on the event.
  assert.deepEqual(sleepAsserts('await new Promise((resolve) => { child.once("exit", resolve); setTimeout(() => { stop(); }, 500); });\nassert.equal(child.exitCode, 0);'), []);
  assert.deepEqual(sleepAsserts('await new Promise((resolve) => { child.once("exit", resolve); setTimeout(() => stop(), 500); });\nassert.equal(child.exitCode, 0);'), []);
  // A callback that only resolves, as a function expression, an async arrow, or after `return` or `void`, is one.
  for (const cb of ["function () { resolve(); }", "function later() { resolve(); }", "async () => { resolve(); }", "() => { return resolve(); }", "() => void resolve()"]) {
    assert.deepEqual(assertAfter(`await new Promise((resolve) => { setTimeout(${cb}, 500); });`), [1], cb);
  }
  assert.deepEqual(assertAfter("await new Promise<void>(function (done) { setTimeout(done, 500); });"), [1]);
  // A resolver typed as a function, or a promise with nested type arguments, is still read.
  assert.deepEqual(assertAfter("await new Promise((resolve: () => void) => setTimeout(resolve, 500));"), [1]);
  assert.deepEqual(assertAfter("await new Promise((resolve: (v?: unknown) => void) => setTimeout(resolve, 500));"), [1]);
  assert.deepEqual(assertAfter("await new Promise<Map<string, number>>((r) => setTimeout(r, 500));"), [1]);
  assert.deepEqual(assertAfter("await new Promise((resolve: () => void) => {\n  setTimeout(() => {\n    resolve();\n  }, 500);\n});"), [2]);
});

test("a timer written in blocks that is a polling loop's pause is no fixed sleep", () => {
  assert.deepEqual(sleepAsserts("while (!done()) {\n  await new Promise((resolve) => { setTimeout(() => { resolve(); }, 50); });\n  assert.ok(Date.now() < deadline);\n}"), []);
  assert.deepEqual(sleepAsserts("while (!done()) await new Promise((resolve) => { setTimeout(() => { resolve(); }, 50); });\nassert.ok(x);"), []);
  assert.deepEqual(sleepAsserts("while (!done()) {\n  await new Promise((r) => { setTimeout(r, 50); });\n  assert.ok(Date.now() < deadline);\n}"), []);
});

test("a wait helper whose limit is an imported name gives up at that limit, not at its pause between checks", () => {
  const head = 'import { WAIT_LIMIT_MS } from "../support/limits.ts";\n';
  assert.deepEqual(shortWaits(`${head}await waitUntil(() => done, { limitMs: WAIT_LIMIT_MS, intervalMs: 50 });`), []);
  assert.deepEqual(shortWaits(`${head}await waitUntil(() => done, WAIT_LIMIT_MS, 50);`), []);
  assert.deepEqual(shortWaits(`${head}await waitUntil(() => done, { limitMs: 10_000, intervalMs: 50 });`), [{ line: 2, ms: 10_000 }]);
  // A limit through a namespace, as a shorthand option, multiplied, or a parameter, is one the guard can't tell.
  assert.deepEqual(shortWaits(`import * as limits from "./limits.ts";\nawait waitUntil(ok, limits.WAIT_LIMIT_MS, 50);`), []);
  assert.deepEqual(shortWaits(`import { limitMs } from "./limits.ts";\nawait waitUntil(ok, { limitMs, intervalMs: 50 });`), []);
  assert.deepEqual(shortWaits(`${head}await waitUntil(ok, WAIT_LIMIT_MS * 2, 50);`), []);
  assert.deepEqual(shortWaits("async function settled(limitMs: number) { await waitUntil(ok, limitMs, 50); }"), []);
  // A name that doesn't read as a limit, a predicate, a table or a pause, leaves a written short limit to be read.
  assert.deepEqual(shortWaits(`import { isIdle } from "./x.ts";\nawait waitFor("the worker is idle", isIdle, { limitMs: 10_000 });`), [{ line: 2, ms: 10_000 }]);
  assert.deepEqual(shortWaits(`import { TABLE } from "./x.ts";\nawait waitForRow(db, TABLE, 10_000);`), [{ line: 2, ms: 10_000 }]);
  assert.deepEqual(shortWaits(`import { POLL_MS } from "./x.ts";\nawait waitFor(ok, POLL_MS, 10_000);`), [{ line: 2, ms: 10_000 }]);
  assert.deepEqual(shortWaits(`import { MSG } from "./x.ts";\nawait waitFor(ok, 10_000, { timeoutMessage: MSG });`), [{ line: 2, ms: 10_000 }]);
  // A name that holds "limit" or "timeout" without ending in it isn't a limit, and a written limit option always wins.
  assert.deepEqual(shortWaits('await waitFor("the rate limit lifts", rateLimitLifted, { limitMs: 10_000 });'), [{ line: 1, ms: 10_000 }]);
  assert.deepEqual(shortWaits('await waitFor("the rate limit lifts", rateLimitLifted, 10_000);'), [{ line: 1, ms: 10_000 }]);
  assert.deepEqual(shortWaits("await waitForRow(db, rateLimits, 10_000);"), [{ line: 1, ms: 10_000 }]);
  assert.deepEqual(shortWaits(`${head}await waitFor(ok, WAIT_LIMIT_MS, { limitMs: 10_000 });`), [{ line: 2, ms: 10_000 }]);
  // A local constant is worked out, whatever its name.
  assert.deepEqual(shortWaits("const LIMIT_MS = 10_000;\nawait waitUntil(ok, LIMIT_MS, 50);"), [{ line: 2, ms: 10_000 }]);
});

test("an allowlist entry above the file's breaks says the number to write, and one for a file with none or gone says to remove it", () => {
  const entry = (checks: number) => ({ checks, reason: "real processes" });
  const root = repoWith({
    "src/worker/a.test.ts": "// a\nconst deadline = Date.now() + 10_000;\n",
    "src/worker/b.test.ts": "// b\nconst one = Date.now() + 10_000;\nconst two = Date.now() + 10_000;\n",
    "src/worker/c.test.ts": "// c\nassert.ok(true);\n",
    "features/pbi-900-quick.feature": "Feature: x\n  Scenario: y\n    Then it holds\n",
    [ALLOWLIST_FILE]: JSON.stringify({
      "src/worker/a.test.ts": entry(2),
      "src/worker/b.test.ts": entry(2),
      "src/worker/c.test.ts": entry(1),
      "features/pbi-900-quick.feature": entry(1),
      "src/worker/gone.test.ts": entry(1),
    }),
  });
  try {
    const g = elapsedGuard(root);
    assert.equal(g.ok, false);
    const said = new Map(g.findings.map((f) => [f.file, f.message]));
    assert.deepEqual([...said.keys()].sort(), ["features/pbi-900-quick.feature", "src/worker/a.test.ts", "src/worker/c.test.ts", "src/worker/gone.test.ts"]);
    assert.match(said.get("src/worker/a.test.ts") ?? "", /holds 1 break of the rule, on line 2, where its allowlist lets it hold 2: write 1 as its allowlist entry/);
    for (const f of ["src/worker/c.test.ts", "features/pbi-900-quick.feature", "src/worker/gone.test.ts"]) assert.match(said.get(f) ?? "", /remove its allowlist entry/, f);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
