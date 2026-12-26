// checkDefinitionOfDone's CI-check cases (PBI 229) that the scenarios don't already pin. Each runs line 1's command in a
// temporary checkout, where the command leaves a mark file so a test can tell whether it ran.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { parseCriteria, type Answer, type Criterion, type Judged, type Policy, type Verdict } from "../policy/policy.ts";
import { checkDefinitionOfDone, ciGateBriefNote, gateCover, gateLines, gateNote, handBackNote, suitePassedAt, type CiCheck, type GateRun } from "./engine.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const URL = "https://github.com/acme/widgets/actions/runs/7001";

async function check(lines: string[], ci: CiCheck[] | null | "no-pr", judge?: (j: Criterion[], earlier?: Answer[]) => Promise<(Verdict | Judged)[]>) {
  const dir = mkdtempSync(join(tmpdir(), "dod-check-"));
  dirs.push(dir);
  const text = lines.map((l) => `- [ ] ${l}`).join("\n");
  const dod: Policy = { name: "dod", source: "repo", sha: "s", text, criteria: parseCriteria(text) };
  const asked: string[] = [];
  const r = await checkDefinitionOfDone({
    dir, head: "abc1234", dod,
    ciChecks: ci === "no-pr" ? null : async (sha) => { asked.push(sha); return ci; },
    judge: judge ?? (async (j) => { throw new Error(`judged ${j.map((x) => x.index)}`); }),
    store: async () => {},
  });
  return { ...r, asked, ran: existsSync(join(dir, "ran")) };
}

const mark = (code: number) => `node -e "require('fs').writeFileSync('ran', '');process.exit(${code})"`;

describe("checkDefinitionOfDone with a ci: line", () => {
  test("asks CI about the commit being judged, once, however many lines name checks", async () => {
    const r = await check([`A. \`run: ${mark(0)}\` \`ci: ci\``, `B. \`run: ${mark(0)}\` \`ci: lint\``], [
      { name: "ci", conclusion: "success", url: URL }, { name: "lint", conclusion: "success", url: URL },
    ]);
    assert.deepEqual(r.asked, ["abc1234"]);
    assert.equal(r.ran, false);
  });

  test("doesn't ask CI when no line names a check", async () => {
    const r = await check([`A. \`run: ${mark(0)}\``], []);
    assert.deepEqual(r.asked, []);
    assert.equal(r.ran, true);
  });

  test("a check still running stands in for nothing and isn't missing, so the command runs", async () => {
    const r = await check([`A. \`run: ${mark(0)}\` \`ci: ci\``], [{ name: "ci", conclusion: "pending", url: URL }]);
    assert.equal(r.ran, true);
    assert.equal(r.verdicts[0].reason, "exit 0");
    assert.deepEqual(r.findings, []);
  });

  test("a check that ran twice fails the line when either run failed", async () => {
    const r = await check([`A. \`run: ${mark(0)}\` \`ci: ci\``], [
      { name: "ci", conclusion: "success", url: URL }, { name: "ci", conclusion: "failure", url: `${URL}-2` },
    ]);
    assert.equal(r.verdicts[0].status, "failed");
    assert.ok(r.verdicts[0].reason.includes(`${URL}-2`));
  });

  test("a check whose only run was cancelled neither fails nor passes the line, so its command runs, and the notes say why (PBI 423)", async () => {
    const r = await check([`A. \`run: ${mark(0)}\` \`ci: ci\``], [{ name: "ci", conclusion: "cancelled", url: URL }]);
    assert.equal(r.ran, true);
    assert.equal(r.verdicts[0].reason, "exit 0");
    assert.ok(r.missing.some((m) => /"ci".*cancelled on abc1234.*neither fails nor passes/.test(m)), r.missing.join("\n"));
  });

  test("a cancelled run beside a passed run of the same check passes the line on the passed one (PBI 423)", async () => {
    const r = await check([`A. \`run: ${mark(1)}\` \`ci: ci\``], [
      { name: "ci", conclusion: "cancelled", url: URL }, { name: "ci", conclusion: "success", url: `${URL}-2` },
    ]);
    assert.equal(r.ran, false);
    assert.equal(r.verdicts[0].status, "passed");
    assert.ok(r.verdicts[0].reason.includes(`${URL}-2`), r.verdicts[0].reason);
  });

  test("a line with a check and no command goes to the judge when the check is missing", async () => {
    const r = await check(["Docs read well. `ci: docs`"], [], async (j) => j.map((c) => ({ index: c.index, criterion: c.text, status: "passed", reason: "judged" })));
    assert.equal(r.verdicts[0].reason, "judged");
    assert.ok(r.findings.some((f) => /"docs".*missing on abc1234/.test(f)), r.findings.join("\n"));
  });

  test("a line with a check and no command passes on the check, and the judge never sees it", async () => {
    const r = await check(["Docs read well. `ci: docs`"], [{ name: "docs", conclusion: "success", url: URL }]);
    assert.equal(r.verdicts[0].status, "passed");
  });

  test("with no PR, the command runs and no check is called missing", async () => {
    const r = await check([`A. \`run: ${mark(1)}\` \`ci: ci\``], "no-pr");
    assert.equal(r.ran, true);
    assert.match(r.verdicts[0].reason, /^exit 1/);
    assert.deepEqual(r.findings, [`Definition of Done line 1 failed: A. \`run: ${mark(1)}\` \`ci: ci\`: ${r.verdicts[0].reason}`]);
  });
});

// PBI 389: a passing Green gate at the commit being checked stands in for the run: lines its commands cover.
describe("checkDefinitionOfDone with Green's gate run", () => {
  const gate = (over: Partial<GateRun> = {}): GateRun => ({ sha: "abc1234ffff", commands: ["npm test", `npm run bdd -- --tags "not @local"`, "npm run lint"], passed: 12, failed: 0, ...over });
  const run = async (lines: string[], g: GateRun | null, repo = true, setup?: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "dod-check-"));
    dirs.push(dir);
    if (repo) execFileSync("git", ["init", "-q", dir]);
    setup?.(dir);
    const text = lines.map((l) => `- [ ] ${l}`).join("\n");
    const dod: Policy = { name: "dod", source: "repo", sha: "s", text, criteria: parseCriteria(text) };
    const r = await checkDefinitionOfDone({ dir, head: "abc1234ffff", dod, ciChecks: null, gate: g, judge: async () => [], store: async () => {} });
    return { ...r, ran: existsSync(join(dir, "ran")) };
  };

  test("a line whose command is one of the gate's passes on the gate's run, naming the commit and the counts", async () => {
    const r = await run(["Tests pass. `run: npm  test`"], gate());
    assert.equal(r.verdicts[0].status, "passed");
    assert.match(r.verdicts[0].reason, /Green's gate passed/);
    assert.match(r.verdicts[0].reason, /abc1234/);
    assert.match(r.verdicts[0].reason, /12 scenarios passed and 0 failed/);
  });

  test("a line joined with && runs only the parts the gate didn't run", async () => {
    // A part that writes no file, as `tsc --noEmit` writes none.
    const quiet = `node -e "process.exit(0)"`;
    const r = await run([`Types and tests. \`run: ${quiet} && npm test\``], gate());
    assert.equal(r.verdicts[0].status, "passed");
    assert.match(r.verdicts[0].reason, /Green's gate passed `npm test`/);
    assert.ok(r.verdicts[0].reason.includes(`\`${quiet}\` exited 0`), r.verdicts[0].reason);
  });

  // A build that writes a file, and a test that fails once the fresh build is there.
  const build = `node -e "require('fs').writeFileSync('dist.txt','new')"`;
  const freshFails = `node -e "process.exit(require('fs').existsSync('dist.txt') ? 1 : 0)"`;

  test("a part before a gate command that changes the checkout's files runs the line whole", async () => {
    const r = await run([`Builds and tests pass. \`run: ${build} && ${freshFails}\``], gate({ commands: ["npm run bdd", freshFails, "true"] }));
    assert.equal(r.verdicts[0].status, "failed");
    assert.match(r.verdicts[0].reason, /^exit 1/);
    assert.doesNotMatch(r.verdicts[0].reason, /Green's gate/);
  });

  test("a part before a gate command that rewrites files under an existing ignored folder runs the line whole", async () => {
    // A Green retry: dist/ is ignored and already built by an earlier run, and the rebuild only rewrites what's there.
    const rebuild = `node -e "require('fs').writeFileSync('dist/out.js','fresh')"`;
    const staleOnly = `node -e "process.exit(require('fs').readFileSync('dist/out.js','utf8') === 'fresh' ? 1 : 0)"`;
    const r = await run([`Builds and tests pass. \`run: ${rebuild} && ${staleOnly}\``], gate({ commands: ["npm run bdd", staleOnly, "true"] }), true, (dir) => {
      writeFileSync(join(dir, ".gitignore"), "dist/\n");
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "out.js"), "stale");
    });
    assert.equal(r.verdicts[0].status, "failed");
    assert.match(r.verdicts[0].reason, /^exit 1/);
    assert.doesNotMatch(r.verdicts[0].reason, /Green's gate/);
  });

  test("a part after the gate commands that changes files still runs alone", async () => {
    const r = await run([`Tests pass. \`run: npm test && ${mark(0)}\``], gate());
    assert.equal(r.ran, true);
    assert.equal(r.verdicts[0].status, "passed");
    assert.match(r.verdicts[0].reason, /Green's gate passed `npm test`/);
  });

  test("outside a git checkout, a part before a gate command that writes a file runs the line whole", async () => {
    const r = await run([`Builds and tests pass. \`run: ${build} && ${freshFails}\``], gate({ commands: ["npm run bdd", freshFails, "true"] }), false);
    assert.equal(r.verdicts[0].status, "failed");
  });

  test("an uncovered part that fails fails the line with its exit code first", async () => {
    const r = await run([`Tests and types. \`run: npm test && ${mark(3)}\``], gate());
    assert.equal(r.verdicts[0].status, "failed");
    assert.match(r.verdicts[0].reason, /^exit 3/);
  });

  test("a gate run at another commit stands in for nothing", async () => {
    const r = await run([`Tests. \`run: ${mark(0)}\``], gate({ sha: "fffffff", commands: [mark(0)] }));
    assert.equal(r.ran, true);
    assert.equal(r.verdicts[0].reason, "exit 0");
  });
});

describe("gateCover", () => {
  const cmds = ["npm test", `npm run bdd -- --tags "not @local"`, "node lint.mjs $(git ls-files '*.md')"];
  test("a command identical to a gate command is covered whole, even with a substitution", () => {
    assert.deepEqual(gateCover("node lint.mjs  $(git ls-files '*.md')", cmds), { covered: ["node lint.mjs $(git ls-files '*.md')"], rest: [] });
  });
  test("&& parts split outside quotes", () => {
    assert.deepEqual(gateCover(`npm run typecheck && npm run bdd -- --tags "not @local"`, cmds), { covered: [`npm run bdd -- --tags "not @local"`], rest: ["npm run typecheck"] });
  });
  test("a line with no covered part, or joined any other way, isn't covered", () => {
    for (const c of ["npm run typecheck", "npm test | tee test.log", "npm run typecheck || npm test", "npm run typecheck; npm test", "(npm run typecheck && npm test)", "npm run typecheck && npm test || true", "npm test && echo $(npm test)", "npm test &"]) {
      assert.equal(gateCover(c, cmds), null, c);
    }
  });
  test("a line with a part that changes the shell's state runs whole", () => {
    for (const c of ["cd web && npm test", "npm run typecheck && cd web && npm test", "export X=1 && npm test", "FOO=1 && npm test", "pushd web && npm test", "source env.sh && npm test", ". ./env.sh && npm test", "set -e && npm test"]) {
      assert.equal(gateCover(c, cmds), null, c);
    }
  });
  test("a gate command repeated in a line is named once", () => {
    assert.deepEqual(gateCover("npm test && npm run typecheck && npm test", cmds), { covered: ["npm test"], rest: ["npm run typecheck"] });
  });
  test("an && inside quotes doesn't split", () => {
    assert.equal(gateCover(`echo "a && npm test"`, cmds), null);
  });
});

describe("gateNote", () => {
  const g: GateRun = { sha: "abc1234ffff", commands: [`npm run bdd -- --tags "not @local"`, "npm test", "npm run lint"], passed: 12, failed: 0 };
  test("says where the full suite passed, with the command and counts, and to run no full suite", () => {
    const n = gateNote(g, "@pbi-7");
    assert.ok(n.includes("The full suite passed in Green's gate at abc1234"), n);
    assert.ok(n.includes(`\`npm run bdd -- --tags "not @local"\` reported 12 scenarios passed and 0 failed`), n);
    assert.match(n, /Don't run the full suite/);
    assert.ok(n.includes(`\`npm run bdd -- --tags "not @local" --tags "@pbi-7 and @ac-1"\``), n);
    assert.match(n, /single test files/);
  });
  test("names no lint command for a repo that sets none, here and in the gate's lines (#918)", () => {
    const noLint = { ...g, commands: g.commands.slice(0, 2) };
    for (const run of [noLint, { ...noLint, ci: [{ name: "ci", url: "https://ci/1" }] }]) {
      assert.doesNotMatch(gateNote(run, "@pbi-7"), /undefined|lint/);
      assert.deepEqual(gateLines(run).map((l) => l.line), ["bdd.run", "commands.test"]);
    }
  });
  test("is empty with no gate run", () => {
    assert.equal(gateNote(null, "@pbi-7"), "");
  });
});

// PBI 958: with a Definition of Done that names a CI check, Green's brief leaves the full suite to CI.
describe("ciGateBriefNote", () => {
  const cmds = [`npx cucumber-js --tags "not @wip"`, "pnpm vitest run", "pnpm eslint ."];
  test("names each command as config gives it, and that CI runs them after Green hands over", () => {
    const n = ciGateBriefNote(["ci"], cmds);
    const p = n.split(/\n\s*\n/).find((x) => /\bCI\b/.test(x) && /\bafter you hand over\b/.test(x));
    assert.ok(p, n);
    for (const c of cmds) assert.ok(p.includes(`\`${c}\``), p);
    assert.ok(p.includes(`"ci"`), p);
  });
  test("says a scenario CI finds failing elsewhere comes back on Green's next claim, as CI reported it", () => {
    const n = ciGateBriefNote(["ci"], cmds);
    assert.ok(/failing elsewhere comes back on your next claim, named as CI reported it/.test(n), n);
  });
  test("tells Green to run only the scenarios and unit tests its change touches, not the full suite", () => {
    const n = ciGateBriefNote(["ci", "build"], cmds);
    assert.ok(n.split("\n").some((l) => /Run only the scenarios and unit tests your change touches/.test(l) && /not the full suite/.test(l)), n);
    assert.ok(n.includes(`"ci" or "build"`), n);
  });
  test("is empty when the Definition of Done names no CI check", () => {
    assert.equal(ciGateBriefNote([], cmds), "");
  });
});

// PBI 680: a self-review claim with no gate run of its own finds where the full suite passed at the commit under review.
describe("suitePassedAt", () => {
  const head = "c0ffee1aaaa";
  const g: GateRun = { sha: head, commands: ["npm run bdd", "npm test", "npm run lint"], passed: 12, failed: 0 };
  const dodOf = (...lines: string[]): Policy => {
    const text = lines.map((l) => `- [ ] ${l}`).join("\n");
    return { name: "dod", source: "repo", sha: "s", text, criteria: parseCriteria(text) };
  };
  const named = dodOf("Tests pass. `run: npm test` `ci: ci`");
  const passed: CiCheck = { name: "ci", conclusion: "success", url: URL };

  test("takes the last earlier gate run at the head before a passed check", () => {
    const later = { ...g, passed: 13 };
    assert.deepEqual(suitePassedAt(head, [g, { ...g, sha: "other" }, later], named, [passed]), { gate: later });
  });
  test("a gate run at another commit stands in for nothing", () => {
    assert.equal(suitePassedAt(head, [{ ...g, sha: "beef002" }], dodOf("Tests pass. `run: npm test`"), null), null);
  });
  test("takes the check a ci: line names when it passed on the head", () => {
    assert.deepEqual(suitePassedAt(head, [], named, [passed]), { check: { name: "ci", url: URL }, line: 1 });
  });
  for (const conclusion of ["failure", "pending", "cancelled"] as const) {
    test(`a check that is ${conclusion} doesn't stand in`, () => {
      assert.equal(suitePassedAt(head, [], named, [{ ...passed, conclusion }]), null);
    });
  }
  test("a check run twice whose other run failed doesn't stand in", () => {
    assert.equal(suitePassedAt(head, [], named, [passed, { ...passed, conclusion: "failure" }]), null);
  });
  test("a passed check no ci: line names doesn't stand in", () => {
    assert.equal(suitePassedAt(head, [], named, [{ ...passed, name: "lint" }]), null);
    assert.equal(suitePassedAt(head, [], dodOf("Tests pass. `run: npm test`"), [passed]), null);
  });
});

describe("handBackNote", () => {
  const sha = "c0ffee1aaaa";
  const bdd = `npm run bdd -- --tags "not @local"`;
  const g: GateRun = { sha, commands: [bdd, "npm test", "npm run lint"], passed: 12, failed: 0 };
  const common = (n: string) => {
    assert.ok(n.includes(`\`${bdd} --tags "@pbi-7 and @ac-1"\``), n);
    assert.match(n, /single test files/);
  };
  test("names an earlier claim's gate run, its command and counts, and says to run no full suite", () => {
    const n = handBackNote({ gate: g }, sha, bdd, "@pbi-7");
    assert.ok(n.includes("The full suite passed in Green's gate at c0ffee1, in an earlier claim of this run"), n);
    assert.ok(n.includes(`\`${bdd}\` reported 12 scenarios passed and 0 failed`), n);
    assert.match(n, /Don't run the full suite\./);
    common(n);
  });
  test("names the checks of an earlier claim's gate run on CI, with their URLs, and no counts", () => {
    const n = handBackNote({ gate: { ...g, passed: 0, failed: 0, ci: [{ name: "ci", url: URL }] } }, sha, bdd, "@pbi-7");
    assert.ok(n.includes(`The full suite passed in Green's gate on CI, in an earlier claim of this run: the CI check "ci" passed at c0ffee1: ${URL}.`), n);
    assert.ok(!n.includes("0 scenarios passed"), n);
    assert.match(n, /Don't run the full suite\./);
    common(n);
  });
  test("names a passed CI check, its line and URL", () => {
    const n = handBackNote({ check: { name: "ci", url: URL }, line: 1 }, sha, bdd, "@pbi-7");
    assert.ok(n.includes(`The full suite passed in the CI check "ci" at c0ffee1, which Definition of Done line 1 names: ${URL}`), n);
    assert.match(n, /Don't run the full suite\./);
    common(n);
  });
  test("with no suite passed, says to run none and that the Definition of Done check will", () => {
    const n = handBackNote(null, sha, bdd, "@pbi-7");
    assert.match(n, /Don't run the full suite: the Definition of Done check will run it/);
    assert.ok(!n.includes("c0ffee1"), n);
    common(n);
  });
});

// PBI 321: a failed run: line's reason names the failing tests its output lists, so Green's retry brief says which.
describe("checkDefinitionOfDone with a failed run: line", () => {
  const prints = (out: string, code: number) => `node -e "process.stdout.write(${JSON.stringify(out).replace(/"/g, '\\"')});process.exit(${code})"`;

  test("names the failing tests the output lists on a line of their own, before the output", async () => {
    const out = "Pending scenarios:\n  1) A discount is shown on the invoice # features/invoices.feature:15\n\n6 scenarios (1 pending, 5 passed)\n";
    const r = await check([`Scenarios pass. \`run: ${prints(out, 1)}\``], null);
    const [first, ...rest] = r.verdicts[0].reason.split("\n");
    assert.equal(first, `exit 1. Failing tests: "A discount is shown on the invoice".`);
    assert.equal(rest.join("\n"), out.trim());
  });

  test("keeps `exit N: <output>` when the output names no test", async () => {
    const r = await check([`Types check. \`run: ${prints("src/a.ts(3,1): error TS2304", 2)}\``], null);
    assert.equal(r.verdicts[0].reason, "exit 2: src/a.ts(3,1): error TS2304");
  });
});

// PBI 382: a judged line that fails is asked about once more, alone, naming the earlier answers, before it fails.
describe("checkDefinitionOfDone with a failed judged line", () => {
  const judged = (c: Criterion, status: Verdict["status"], reason: string, answers: Answer[] = [{ status, reason }]): Judged =>
    ({ index: c.index, criterion: c.text, status, reason, answers });

  test("asks about a failed line alone with its earlier answers, and a passed second answer passes it", async () => {
    const asks: { lines: number[]; earlier?: Answer[] }[] = [];
    const r = await check(["A.", "B."], null, async (j, earlier) => {
      asks.push({ lines: j.map((c) => c.index), earlier });
      if (asks.length === 1) return [judged(j[0], "failed", "no"), judged(j[1], "passed", "fine")];
      return [judged(j[0], "passed", "yes")];
    });
    assert.deepEqual(asks, [{ lines: [1, 2], earlier: undefined }, { lines: [1], earlier: [{ status: "failed", reason: "no" }] }]);
    assert.deepEqual(r.verdicts.map((v) => [v.index, v.status, v.reason]), [[1, "passed", "yes"], [2, "passed", "fine"]]);
    assert.ok(r.verdicts.every((v) => !("answers" in v)), "the stored verdicts carry no answers");
  });

  test("a line failed again quotes every answer and says it was judged, not run", async () => {
    const r = await check(["A."], null, async (j, earlier) => earlier
      ? [judged(j[0], "failed", "still no")]
      : [judged(j[0], "failed", "no", [{ status: "passed", reason: "ok" }, { status: "failed", reason: "no" }])]);
    const v = r.verdicts[0];
    assert.equal(v.status, "failed");
    assert.match(v.reason, /judged, not run/);
    for (const q of [`"passed": "ok"`, `"failed": "no"`, `"failed": "still no"`]) assert.ok(v.reason.includes(q), v.reason);
  });

  test("a judge that gives no verdicts on the second ask leaves the line failed, not judged", async () => {
    const r = await check(["A."], null, async (j, earlier) => earlier ? [] : [judged(j[0], "failed", "no")]);
    assert.equal(r.verdicts[0].status, "failed");
    assert.match(r.verdicts[0].reason, /"failed": "no"/);
  });

  test("a passed or person line isn't asked again", async () => {
    let n = 0;
    await check(["A.", "B."], null, async (j) => { n++; return [judged(j[0], "passed", "ok"), judged(j[1], "person", "after merge")]; });
    assert.equal(n, 1);
  });
});
