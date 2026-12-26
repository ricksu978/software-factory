import assert from "node:assert/strict";
import { test } from "node:test";
import type { CellApi } from "../cell/api-client.ts";
import { cancelledCiQuestion, pendingCiQuestion } from "../cell/ci-cap.ts";
import { BACK_ON_BOARD, basePassedAnswer, CI_BACK_TO_GREEN, CI_TO_GREEN_SINCE, NO_REVIEW_TEXT, offBoardQuestion, olderCiFailedQuestion, onlyCiFailures, pendingCiAnswer, pendingCiShaOf } from "./questions.ts";

test("an \"Address failed\" question naming one CI failure is one the factory answers (PBI 317)", () => {
  assert.equal(onlyCiFailures("Address failed:\n- CI failed on m3rge01"), true);
});

test("one naming several CI failures, with what each commit was, is too (PBI 317)", () => {
  assert.equal(onlyCiFailures("Address failed:\n- CI failed on m3rge01\n- CI failed on m3rge01\n- CI failed on m3rge02, the PR addresser's fix for the PR review's findings"), true);
  assert.equal(onlyCiFailures("Address failed:\r\n- CI failed on abc1234, the PR addresser's fix: the check \"ci\" failed, https://x/1. Failing tests: \"a\".\r\n"), true);
});

test("one naming anything besides CI failures isn't (PBI 317)", () => {
  assert.equal(onlyCiFailures("Address failed:\n- CI failed on m3rge01\n- the locked scenario file \"features/pbi-12-poller.feature\" changed"), false);
  assert.equal(onlyCiFailures("Address failed:\n- Definition of Done failed: `npm test` exited 1"), false);
  assert.equal(onlyCiFailures("Address failed:"), false);
  assert.equal(onlyCiFailures("Address failed: CI failed on the PR"), false);
  assert.equal(onlyCiFailures("no CI ran on the PR"), false);
  assert.equal(onlyCiFailures("Green failed:\n- CI failed on m3rge01"), false);
});

test("the factory's answer says it sends the item back to Green to fix the CI failure (PBI 317)", () => {
  assert.match(CI_BACK_TO_GREEN, /\bGreen\b/);
  assert.match(CI_BACK_TO_GREEN, /CI failure/);
  assert.match(CI_BACK_TO_GREEN, /\bfix\b/);
});

test("only a CI-only question asked before #292 shipped is one the factory answers, since address still asks it (PBI 317)", () => {
  const body = "Address failed:\n- CI failed on abc1234, the PR addresser's fix: the check \"ci\" failed, https://x/1.";
  assert.equal(olderCiFailedQuestion(body, new Date(CI_TO_GREEN_SINCE.getTime() - 1)), true);
  assert.equal(olderCiFailedQuestion(body, CI_TO_GREEN_SINCE), false);
  assert.equal(olderCiFailedQuestion(body, new Date("2026-11-16T00:00:00Z")), false);
  assert.equal(olderCiFailedQuestion("Address failed:\n- Definition of Done failed", new Date("2026-11-10T00:00:00Z")), false);
});

test("the poller's answer after the base passed names both commits and the base (PBI 260)", () => {
  assert.equal(basePassedAnswer("b4se002", "main", "b4se001"), "CI passed on b4se002, a newer commit of the base main than b4se001, where the cell failed. The factory picks the item up again at its stage and merges the base first.");
});

test("the off-board question says the item left the board with its issue open and labelled, and names both ways out (PBI 583)", () => {
  const q = offBoardQuestion("factory");
  assert.match(q, /taken off the board while its issue is still open and labelled "factory"\./);
  assert.match(q, /Put it back on the board to carry on its run\./);
  assert.match(q, /Close the issue or remove its label "factory" to withdraw it\./);
});

test("the factory's answer once the item is back on the board says so (PBI 583)", () => {
  assert.match(BACK_ON_BOARD, /back on the board/);
});

test("the factory's answer to the pending-CI question names the commit and how CI ended there (#964)", () => {
  const passed = pendingCiAnswer("c0ffee1", "passed");
  const failed = pendingCiAnswer("c0ffee1", "failed");
  assert.match(passed, /^CI passed on c0ffee1\b/);
  assert.doesNotMatch(passed, /\bCI\b(?: on \S+)? failed\b/);
  assert.match(failed, /^CI failed on c0ffee1\b/);
  assert.match(failed, /Green/);
  assert.doesNotMatch(failed, /\bCI\b(?: on \S+)? passed\b/);
});

test("the commit a pending-CI question names is read from its body, whatever cap it was asked under (#964)", async () => {
  const api = { pendingChecks: async () => ["ci"] } as unknown as CellApi;
  for (const minutes of [60, 90]) {
    const body = await pendingCiQuestion(api, "c0ffee1", minutes * 60_000, minutes * 60_000);
    assert.equal(pendingCiShaOf(body!), "c0ffee1");
  }
  assert.equal(pendingCiShaOf(cancelledCiQuestion("c0ffee1", 60 * 60_000)!), null);
  assert.equal(pendingCiShaOf("Which currency should totals round in?"), null);
  assert.equal(pendingCiShaOf(NO_REVIEW_TEXT), null);
});
