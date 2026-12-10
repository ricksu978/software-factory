import assert from "node:assert/strict";
import { test } from "node:test";
import type { FactoryItem } from "../adapters/types.ts";
import { retroPrompt } from "../control/retro.ts";
import { writerPrompt } from "../control/retro-filing.ts";
import { rewritePrompt } from "../gate/repair.ts";
import { splitPrompt } from "../gate/split.ts";
import type { Policy } from "../policy/policy.ts";
import { ISSUE_REFERENCE_RULE } from "./issue-refs.ts";

test("the issue reference rule says #N, never PBI N, and no closing word in any tense before #N", () => {
  assert.match(ISSUE_REFERENCE_RULE, /Reference an issue as #N/);
  assert.match(ISSUE_REFERENCE_RULE, /never as "PBI N"/);
  assert.match(ISSUE_REFERENCE_RULE, /no closing word/);
  for (const w of ["fix", "close", "resolve", "any tense"]) assert.match(ISSUE_REFERENCE_RULE, new RegExp(`\\b${w}\\b`));
  assert.ok(!ISSUE_REFERENCE_RULE.includes("\n"), "the rule is one line");
});

const item: FactoryItem = {
  externalId: "1", sourceId: "fake", title: "T", body: "Fixes PBI 376", acceptanceCriteria: ["A", "B"], labels: [],
  status: "Backlog", rank: 1, repo: "o/r", fields: {}, closed: false, updatedAt: "2026-11-09T00:00:00Z",
};
const dor: Policy = { name: "dor", source: "default", sha: "0".repeat(40), text: "# DoR", criteria: [{ index: 1, text: "Why", run: null }] };

test("each judge-mode writer's prompt carries the rule as a line of its own", () => {
  const prompts = {
    writer: writerPrompt({
      source: { title: "T", repo: "o/r", externalId: "1" }, repo: "o/r", dor, closed: [],
      imp: { text: "PBI 376 broke again", kind: "mistake", stage: "red", record: "r", about: "process" },
    }),
    retro: retroPrompt("T", []),
    split: splitPrompt(item),
    splitWithDor: splitPrompt(item, { text: "# DoR", criteria: [{ index: 1, text: "Why" }] }),
    rewriteChild: rewritePrompt(item, dor, [], "child"),
    rewriteItem: rewritePrompt(item, dor, [], "item"),
  };
  for (const [name, p] of Object.entries(prompts)) assert.ok(p.split("\n").includes(ISSUE_REFERENCE_RULE), `${name} lacks the rule`);
});
