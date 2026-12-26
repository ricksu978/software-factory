import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parse } from "yaml";
import { ciPendingCapMs, commandTimeoutLine, ConfigError, failedRecheckHours, liveEvidenceHours, mergeCheckName, parseRepoConfig } from "./repo-config.ts";
import { mergeCheckBranch } from "../watcher/merge-check.ts";

const valid = `bdd:\n  parse: npm run bdd -- --dry-run\n  run: npm run bdd\n  report: reports/bdd.ndjson\ncommands:\n  test: npm test\n  lint: npm run lint\n`;

describe("parseRepoConfig", () => {
  test("a repo with no config fails on bdd, since it can't run BDD", () => {
    assert.throws(() => parseRepoConfig(null), (e: unknown) => e instanceof ConfigError && e.key === "bdd");
  });

  test("a config without commands fails naming commands", () => {
    assert.throws(() => parseRepoConfig(valid.split("commands:")[0]), (e: unknown) => e instanceof ConfigError && e.key === "commands");
  });

  test("a blank command fails naming it", () => {
    assert.throws(() => parseRepoConfig(valid.replace("lint: npm run lint", "lint: ''")), (e: unknown) => e instanceof ConfigError && e.key === "commands.lint");
  });

  test("commands.lint may be left out, and commands.test may not (#918)", () => {
    const c = parseRepoConfig(valid.replace("  lint: npm run lint\n", ""));
    assert.deepEqual(c.commands, { test: "npm test" });
    assert.throws(() => parseRepoConfig(valid.replace("  test: npm test\n", "")), (e: unknown) => e instanceof ConfigError && e.key === "commands.test");
  });

  test("broken YAML is a ConfigError, not a crash", () => {
    assert.throws(() => parseRepoConfig("bdd: [unclosed"), ConfigError);
  });

  test("sensitive_paths and reviewers default to empty, and read through when set", () => {
    const c = parseRepoConfig(valid);
    assert.deepEqual([c.sensitivePaths, c.reviewers], [[], []]);
    const set = parseRepoConfig(`${valid}sensitive_paths: ["infra/**"]\nreviewers: [octo/team]\n`);
    assert.deepEqual([set.sensitivePaths, set.reviewers], [["infra/**"], ["octo/team"]]);
    assert.deepEqual(set.commands, { test: "npm test", lint: "npm run lint" });
  });

  test("commands.setup is optional, reads through when set, and can't be empty", () => {
    assert.equal(parseRepoConfig(valid).commands.setup, undefined);
    assert.equal(parseRepoConfig(valid.replace("lint: npm run lint", "lint: npm run lint\n  setup: npm ci")).commands.setup, "npm ci");
    assert.throws(() => parseRepoConfig(valid.replace("lint: npm run lint", "lint: npm run lint\n  setup: ''")),
      (e: unknown) => e instanceof ConfigError && e.key === "commands.setup");
  });

  test("commands.setup_cache is optional, reads through as a folder under the home folder, and refuses one outside it (PBI 1076)", () => {
    const withCache = (v: string) => parseRepoConfig(valid.replace("lint: npm run lint", `lint: npm run lint\n  setup_cache: ${v}`));
    assert.equal(parseRepoConfig(valid).commands.setupCache, undefined);
    assert.equal(withCache(".npm").commands.setupCache, ".npm");
    assert.equal(withCache("./cache/npm/").commands.setupCache, "cache/npm");
    for (const bad of ["''", "/var/cache", "../elsewhere", "a/../../b", "'.'", "3"]) {
      assert.throws(() => withCache(bad), (e: unknown) => e instanceof ConfigError && e.key === "commands.setup_cache", bad);
    }
  });

  test("web_tools defaults to none, takes the two known tools, and refuses anything else", () => {
    assert.deepEqual(parseRepoConfig(valid).webTools, []);
    assert.deepEqual(parseRepoConfig(`${valid}web_tools: [WebSearch]\n`).webTools, ["WebSearch"]);
    assert.throws(() => parseRepoConfig(`${valid}web_tools: [Bash]\n`), (e: unknown) => e instanceof ConfigError && e.key === "web_tools");
  });

  test("failed_recheck_hours is 8 when it's missing, and reads through when set (PBI 369)", () => {
    assert.equal(parseRepoConfig(valid).failedRecheckHours, 8);
    assert.equal(parseRepoConfig(`${valid}failed_recheck_hours: 2\n`).failedRecheckHours, 2);
    assert.equal(parseRepoConfig(`${valid}failed_recheck_hours: 0.5\n`).failedRecheckHours, 0.5);
    assert.equal(failedRecheckHours(null), 8);
    assert.equal(failedRecheckHours("failed_recheck_hours: 3\n"), 3);
  });

  test("command_timeout_minutes is 15 when it's missing, and reads through when set (PBI 399)", () => {
    assert.equal(parseRepoConfig(valid).commandTimeoutMinutes, 15);
    assert.equal(parseRepoConfig(`${valid}command_timeout_minutes: 40\n`).commandTimeoutMinutes, 40);
  });

  test("a command_timeout_minutes that isn't a whole number above zero makes the config invalid (PBI 399)", () => {
    for (const bad of ["0", "-5", "2.5", "'forty'", "'40'", "[40]", ".inf", "null"]) {
      assert.throws(() => parseRepoConfig(`${valid}command_timeout_minutes: ${bad}\n`),
        (e: unknown) => e instanceof ConfigError && e.key === "command_timeout_minutes" && e.message.includes("missing or invalid command_timeout_minutes"), bad);
    }
  });

  test("merge_check names a GitHub check, and is unset when it's missing (#1073)", () => {
    assert.equal(parseRepoConfig(valid).mergeCheck, undefined);
    assert.equal(parseRepoConfig(`${valid}merge_check: merge-check\n`).mergeCheck, "merge-check");
  });

  test("a merge_check that isn't a check's name makes the config invalid, naming it (#1073)", () => {
    for (const bad of ["''", "'  '", "3", "[merge-check]", "null"]) {
      assert.throws(() => parseRepoConfig(`${valid}merge_check: ${bad}\n`), (e: unknown) => e instanceof ConfigError && e.key === "merge_check", bad);
    }
  });

  test("mergeCheckName reads merge_check alone, null when it's missing or wrong or there's no config (#1073)", () => {
    assert.equal(mergeCheckName(null), null);
    assert.equal(mergeCheckName("merge_check: merge-check\n"), "merge-check");
    assert.equal(mergeCheckName("merge_check:  ci \n"), "ci");
    assert.equal(mergeCheckName("merge_check: ''\n"), null);
    assert.equal(mergeCheckName("merge_check: [\n"), null);
    assert.equal(mergeCheckName("commands:\n  test: npm test\n"), null);
  });

  test("ci_pending_minutes is 60 when it's missing, and reads through when set (PBI 853)", () => {
    assert.equal(parseRepoConfig(valid).ciPendingMinutes, 60);
    assert.equal(parseRepoConfig(`${valid}ci_pending_minutes: 90\n`).ciPendingMinutes, 90);
  });

  test("a ci_pending_minutes that isn't a whole number above zero makes the config invalid, naming it (PBI 853)", () => {
    for (const bad of ["0", "-5", "2.5", "'ninety'", "'90'", "[90]", ".inf", "null"]) {
      assert.throws(() => parseRepoConfig(`${valid}ci_pending_minutes: ${bad}\n`),
        (e: unknown) => e instanceof ConfigError && e.key === "ci_pending_minutes" && e.message.includes("ci_pending_minutes"), bad);
    }
  });

  test("ciPendingCapMs reads ci_pending_minutes alone, 60 minutes when it's missing or wrong (PBI 853)", () => {
    assert.equal(ciPendingCapMs(null), 60 * 60_000);
    assert.equal(ciPendingCapMs("ci_pending_minutes: 90\n"), 90 * 60_000);
    assert.equal(ciPendingCapMs("ci_pending_minutes: 0\n"), 60 * 60_000);
    assert.equal(ciPendingCapMs("ci_pending_minutes: [\n"), 60 * 60_000);
  });

  test("a failed_recheck_hours that isn't a number above zero counts as 8 and leaves the config valid (PBI 369)", () => {
    for (const bad of ["0", "-1", "'8'", "8h", "[8]", ".nan", ".inf"]) {
      assert.equal(parseRepoConfig(`${valid}failed_recheck_hours: ${bad}\n`).failedRecheckHours, 8, bad);
      assert.equal(failedRecheckHours(`failed_recheck_hours: ${bad}\n`), 8, bad);
    }
  });

  test("this repo's own .factory/config.yml parses", () => {
    const c = parseRepoConfig(readFileSync(join(import.meta.dirname, "..", "..", ".factory", "config.yml"), "utf8"));
    assert.equal(c.bdd.report, "reports/bdd.ndjson");
    // PBI 1031: the full BDD suite runs past 40 minutes in a cell.
    assert.equal(c.commandTimeoutMinutes, 90);
  });

  test("the merge check this repo's config names is a job that runs on the merge-check/ branches (#1073)", () => {
    // The poller waits for a check by that name, so with none every PR behind main would wait for good.
    const read = (...p: string[]) => readFileSync(join(import.meta.dirname, "..", "..", ...p), "utf8");
    const wf = parse(read(".github", "workflows", "merge-check.yml")) as { on: { push: { branches: string[] } }; jobs: Record<string, { name?: string }> };
    assert.deepEqual(Object.entries(wf.jobs).map(([id, job]) => job.name ?? id), [parseRepoConfig(read(".factory", "config.yml")).mergeCheck]);
    assert.ok(wf.on.push.branches.some((b) => mergeCheckBranch(1).startsWith(b.replace("**", ""))), String(wf.on.push.branches));
  });
});

describe("live_evidence_hours (PBI 960)", () => {
  test("24 when the key is missing", () => {
    assert.equal(parseRepoConfig(valid).liveEvidenceHours, 24);
    assert.equal(liveEvidenceHours(null), 24);
  });

  test("a whole number above zero is taken", () => {
    assert.equal(parseRepoConfig(`${valid}live_evidence_hours: 6\n`).liveEvidenceHours, 6);
    assert.equal(liveEvidenceHours(`${valid}live_evidence_hours: 6\n`), 6);
  });

  for (const bad of ["0", "-3", "2.5", '"a day"']) {
    test(`${bad} makes the config invalid, naming the key`, () => {
      assert.throws(() => parseRepoConfig(`${valid}live_evidence_hours: ${bad}\n`),
        (e: unknown) => e instanceof ConfigError && e.key === "live_evidence_hours" && e.message.includes("live_evidence_hours"));
      assert.equal(liveEvidenceHours(`${valid}live_evidence_hours: ${bad}\n`), 24);
    });
  }
});

describe("commandTimeoutLine (#1031)", () => {
  test("names the minutes the config gives each command a cell runs", () => {
    assert.equal(commandTimeoutLine(`${valid}command_timeout_minutes: 90\n`),
      "worker: the factory's own .factory/config.yml gives each command a cell runs 90 minutes (#1031)");
  });

  test("names the default 15 when the key is missing or there's no config", () => {
    for (const text of [valid, null]) assert.match(commandTimeoutLine(text), / 15 minutes /);
  });

  test("names the error, not a limit, when the value is wrong, since a cell blocks its run on that config", () => {
    for (const bad of ["-3", "90m"]) {
      assert.equal(commandTimeoutLine(`${valid}command_timeout_minutes: ${bad}\n`),
        "worker: .factory/config.yml: missing or invalid command_timeout_minutes, so a cell blocks its run (#1031)");
    }
  });

  test("this repo's own config gives 90 minutes", () => {
    const own = readFileSync(join(import.meta.dirname, "..", "..", ".factory", "config.yml"), "utf8");
    assert.match(commandTimeoutLine(own), / 90 minutes /);
  });
});
