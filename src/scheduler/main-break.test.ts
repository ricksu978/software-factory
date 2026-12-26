import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bugItem, causeStandsComment, compareWithParent, failedOnlyOnMerge, filedAsIs } from "./main-break.ts";

describe("compareWithParent (PBI 255)", () => {
  const run = (name: string, status: "success" | "failure" | "pending" | "cancelled") => ({ name, status, url: `u/${name}` });

  test("a merge that fails a check its first parent passed broke main, and every failed check is listed", () => {
    const got = compareWithParent([run("test", "failure"), run("lint", "failure"), run("bdd", "success")], [run("test", "success"), run("lint", "failure")]);
    assert.equal(got.verdict, "broke");
    assert.deepEqual(got.failed.map((r) => r.name), ["test", "lint"]);
  });

  test("a merge that fails only checks its first parent failed found main already red", () => {
    assert.equal(compareWithParent([run("test", "failure")], [run("test", "failure"), run("bdd", "success")]).verdict, "already red");
  });

  test("a check its first parent never ran counts as passed there, so the merge broke main", () => {
    assert.equal(compareWithParent([run("test", "failure")], []).verdict, "broke");
  });

  test("a check still running on the first parent leaves it undecided", () => {
    assert.equal(compareWithParent([run("test", "failure")], [run("test", "pending")]).verdict, "undecided");
  });

  test("a check cancelled on the first parent counts as never run there, so the merge broke main", () => {
    assert.equal(compareWithParent([run("test", "failure")], [run("test", "cancelled")]).verdict, "broke");
  });

  test("a merge whose only unpassed runs were cancelled failed nothing, so it reads as cancelled", () => {
    assert.equal(compareWithParent([run("test", "cancelled"), run("lint", "success")], [run("test", "failure")]).verdict, "cancelled");
  });

  test("a matrix's jobs count as one check, since a test can move between them", () => {
    assert.equal(compareWithParent([run("tests (4)", "failure"), run("ci", "failure")], [run("tests (3)", "failure"), run("tests (4)", "success"), run("ci", "failure")]).verdict, "already red");
    assert.equal(compareWithParent([run("tests (4)", "failure")], [run("tests (3)", "success"), run("tests (4)", "success")]).verdict, "broke");
    assert.equal(compareWithParent([run("tests (4)", "failure")], [run("tests (3)", "pending"), run("tests (4)", "success")]).verdict, "undecided");
  });

  test("with no failed check run, nothing can be compared", () => {
    assert.equal(compareWithParent([run("test", "success")], []).verdict, "no checks");
  });
});

describe("bugItem (PBI 255)", () => {
  const base = { sha: "m3rg0010123456789", branch: "main", prNumber: 57, prUrl: "https://github.com/acme/widgets/pull/57", itemExternalId: "482" };

  test("names the merge commit, its PR and item, and each failed check with its URL on one line", () => {
    const { title, body } = bugItem({ ...base, checks: [{ name: "test", url: "https://x/runs/901", tests: ["parses the config"] }, { name: "bdd", url: "https://x/runs/902", tests: [] }] });
    assert.match(title, /m3rg001/);
    assert.match(body, /m3rg0010123456789/);
    assert.match(body, /PR #57/);
    assert.match(body, /item #482/);
    assert.ok(body.split("\n").includes("- test: https://x/runs/901"));
    assert.ok(body.split("\n").includes("- bdd: https://x/runs/902"));
    assert.match(body, /Failing tests[^\n]*\n- parses the config$/m);
    assert.match(body, /^## Acceptance criteria\n\n- /m);
  });

  test("says no log names a failing test, and lists none, when none does", () => {
    const { body } = bugItem({ ...base, checks: [{ name: "build", url: "u", tests: [] }] });
    assert.doesNotMatch(body, /^Failing tests/m);
    assert.match(body, /No check's log names a failing test\./);
  });

  test("says on one line of its own that it implements the design spec's §10 \"Red main\" rule (PBI 354)", () => {
    const { body } = bugItem({ ...base, checks: [{ name: "test", url: "https://x/runs/901", tests: ["parses the config"] }, { name: "bdd", url: "https://x/runs/902", tests: [] }] });
    const lines = body.split("\n").filter((l) => /§\s*10\b/.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^Implements: .*§10 .*Red main/);
    assert.equal((body.match(/§/g) ?? []).length, 1);
  });
  const criteria = (body: string) => {
    const lines = body.split("\n");
    const at = lines.indexOf("## Acceptance criteria");
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => l.startsWith("#"));
    return (end < 0 ? rest : rest.slice(0, end)).filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  };

  const gwt = /\bGiven\b.*\bWhen\b.*\bThen\b/is;

  test("#1185: gives each failed check one Given/When/Then criterion, naming the tests its log names", () => {
    const { body } = bugItem({ ...base, checks: [{ name: "test", url: "u1", tests: ["parses the config", "reads the board"] }, { name: "bdd", url: "u2", tests: ["a red merge files a bug item"] }] });
    const got = criteria(body);
    assert.equal(got.length, 2, JSON.stringify(got));
    const [test, bdd] = got;
    assert.match(test, gwt);
    assert.ok(test.includes("`test`") && !test.includes("`bdd`"), test);
    assert.ok(test.includes('"parses the config"') && test.includes('"reads the board"'), test);
    assert.ok(bdd.includes("`bdd`") && bdd.includes('"a red merge files a bug item"') && !bdd.includes("parses the config"), bdd);
  });

  test("#1185: a check whose log names no test gets a criterion naming the check and the merge commit", () => {
    const [only, ...rest] = criteria(bugItem({ ...base, checks: [{ name: "build", url: "u2", tests: [] }] }).body);
    assert.deepEqual(rest, []);
    assert.match(only, gwt);
    assert.ok(only.includes("`build`") && only.includes("m3rg0010123456789"), only);
  });

  test("#1185: no criterion says \"on every run\", and with no failed check one criterion asks for every check to pass", () => {
    const tests = Array.from({ length: 22 }, (_, i) => `t${i}`);
    for (const checks of [[], [{ name: "build", url: "u", tests: [] }], [{ name: "test", url: "u", tests }]]) {
      const got = criteria(bugItem({ ...base, checks }).body);
      assert.ok(got.length > 0);
      assert.deepEqual(got.filter((c) => /every\s+run/i.test(c)), []);
      for (const c of got) assert.match(c, gwt);
    }
  });

  test("#1058: says, below the criteria, that a CI run passing on a re-run doesn't meet them and the same cause can't break main again", () => {
    const { body } = bugItem({ ...base, checks: [{ name: "test", url: "u1", tests: ["parses the config"] }] });
    const got = criteria(body);
    const section = body.slice(body.indexOf("## Acceptance criteria"), body.indexOf("## Failed checks")).split("\n");
    assert.ok(section.some((l) => /re-run/.test(l) && /doesn't meet/.test(l) && /can't break `main` again/.test(l) && !l.startsWith("- ")), section.join("\n"));
    assert.ok(!got.some((c) => /re-run/.test(c)), JSON.stringify(got));
  });

  test("a check with more failing tests than are listed names the first 20 and says how many more failed", () => {
    const tests = Array.from({ length: 23 }, (_, i) => `t${i}`);
    const got = criteria(bugItem({ ...base, checks: [{ name: "test", url: "u1", tests }] }).body);
    assert.equal(got.length, 1);
    assert.ok(got[0].includes('"t19"') && !got[0].includes('"t20"'), got[0]);
    assert.match(got[0], /\b3 more\b/);
  });

  test("each failed check gets one criterion, however many tests fail", () => {
    const tests = Array.from({ length: 22 }, (_, i) => `t${i}`);
    const checks = [1, 2, 3, 4].map((n) => ({ name: `tests (${n})`, url: `u${n}`, tests })).concat([{ name: "ci", url: "u5", tests: [] }]);
    assert.equal(criteria(bugItem({ ...base, checks }).body).length, 5);
  });
});

describe("filedAsIs (#1185)", () => {
  test("holds for the body as filed, whatever its line endings or trailing space, and not for an edited one", () => {
    const body = "Line one\n\n## Acceptance criteria\n\n- Given a, when b, then c.";
    assert.equal(filedAsIs(body, body), true);
    assert.equal(filedAsIs(body, `${body.replace(/\n/g, "\r\n")}\r\n`), true);
    assert.equal(filedAsIs(body, `${body}\n\nAlso check the config loader.`), false);
    assert.equal(filedAsIs(null, body), false);
  });

  test("holds for the body with the GitHub adapter's dedupe marker line above it", () => {
    const body = "Line one\n\n## Acceptance criteria\n\n- Given a, when b, then c.";
    assert.equal(filedAsIs(body, `<!-- factory:main-break:m3rg001 -->\n${body}`), true);
    assert.equal(filedAsIs(body, `<!-- factory:main-break:m3rg001 -->\r\n${body}`), true);
    assert.equal(filedAsIs(body, `<!-- someone else -->\n${body}`), false);
  });
});

describe("causeStandsComment (#1058)", () => {
  test("names the commit main is green at, the merge that broke it, and says the cause still stands", () => {
    const body = causeStandsComment({ branch: "main", greenSha: "l4ter01abc", mergeSha: "m3rg001def" });
    assert.match(body, /green at commit `l4ter01abc`/);
    assert.match(body, /m3rg001def/);
    assert.match(body, /cause that broke `main` still stands/);
    assert.equal(body.match(/green at/g)?.length, 1);
  });
});

describe("failedOnlyOnMerge (#1019)", () => {
  const run = (name: string, status: "success" | "failure" | "pending" | "cancelled") => ({ name, status, url: `u/${name}` });

  test("lists the failed checks the first parent passed, never ran or still runs, and leaves out one it failed too", () => {
    const got = failedOnlyOnMerge(
      [run("test", "failure"), run("lint", "failure"), run("bdd", "failure"), run("e2e", "failure"), run("ok", "success")],
      [run("test", "success"), run("lint", "failure"), run("e2e", "pending")],
    );
    assert.deepEqual(got.map((r) => r.name), ["test", "bdd", "e2e"]);
  });

  test("a matrix job counts as its check, so one the first parent failed on another machine is left out", () => {
    assert.deepEqual(failedOnlyOnMerge([run("tests (1)", "failure")], [run("tests (2)", "failure")]), []);
  });
});
