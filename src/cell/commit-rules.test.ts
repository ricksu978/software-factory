import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commitRulesNote, commitRulesOf } from "./commit-rules.ts";

describe("commitRulesOf", () => {
  test("finds a paragraph that sets a rule for commit messages (PBI 741)", () => {
    assert.deepEqual(commitRulesOf("# acme/app\n\nIn commit messages, write `#N`, never `PBI N`.\n"), ["In commit messages, write `#N`, never `PBI N`."]);
  });

  test("finds a rule under its own heading further down, and a list item over several lines, joined (PBI 741)", () => {
    const md = "# app\n\n## Layout\n\nSee `src/`.\n\n## Commits\n\nReference issues as `#N` in commit messages.\n\n- Write `#N`\n  in commit messages too.\n- Run the tests.\n";
    assert.deepEqual(commitRulesOf(md), ["Reference issues as `#N` in commit messages.", "Write `#N` in commit messages too."]);
  });

  test("finds none where the repo sets no rule, and none in fenced code or headings (PBI 741)", () => {
    assert.deepEqual(commitRulesOf("# app\n\nRun `npm test` before you push.\n"), []);
    assert.deepEqual(commitRulesOf("## Commit messages\n\n```\nfix commit messages\n```\n"), []);
    assert.equal(commitRulesNote("Run `npm test`.\n"), "");
  });

  test("keeps a wrapped line that starts with an issue reference, since only `#` and a space make a heading (PBI 741)", () => {
    const md = "When you reference an item, never write PBI 515; write\n#515 in commit messages.\n";
    assert.deepEqual(commitRulesOf(md), ["When you reference an item, never write PBI 515; write #515 in commit messages."]);
    assert.deepEqual(commitRulesOf("#Commit messages\n"), ["#Commit messages"]);
    assert.deepEqual(commitRulesOf("###### Commit messages\n   ## Commit messages\n"), []);
  });

  test("the note names each rule on its own line (PBI 741)", () => {
    const note = commitRulesNote("Write `#N` in commit messages, never `PBI N`.\n");
    assert.ok(note.split("\n").includes("- Write `#N` in commit messages, never `PBI N`."), note);
  });

  test("the note names rules AGENTS.md sets, and a rule both files hold once (PBI 741)", () => {
    const rule = "Write `#N` in commit messages, never `PBI N`.";
    const note = commitRulesNote("Run `npm test`.\n", `${rule}\n`);
    assert.ok(note.includes("The repo's CLAUDE.md or AGENTS.md sets this rule"), note);
    assert.ok(note.split("\n").includes(`- ${rule}`), note);
    const both = commitRulesNote(`${rule}\n`, `${rule}\n`);
    assert.equal(both.split("\n").filter((l) => l === `- ${rule}`).length, 1, both);
    assert.equal(commitRulesNote("", ""), "");
  });
});
