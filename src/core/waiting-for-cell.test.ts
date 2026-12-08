import assert from "node:assert/strict";
import { test } from "node:test";
import { queuedState, waitingForCell } from "./waiting-for-cell.ts";

test("an approved SignOff item reads as approved and waiting for a cell, with the stage it resumes at", () => {
  assert.equal(waitingForCell({ state: "SignOff", answered: true, resumesAt: "red" }), "Approved, waiting for a cell, resumes at red");
});

test("an answered NeedsInput item reads as answered and waiting for a cell, with the stage it resumes at", () => {
  assert.equal(waitingForCell({ state: "NeedsInput", answered: true, resumesAt: "open-pr" }), "Answered, waiting for a cell, resumes at open-pr");
});

test("an answered item whose resume point isn't known still reads as waiting for a cell", () => {
  assert.equal(waitingForCell({ state: "NeedsInput", answered: true, resumesAt: null }), "Answered, waiting for a cell");
});

test("an item still waiting on a person, or in another state, gets no label", () => {
  assert.equal(waitingForCell({ state: "SignOff", answered: false, resumesAt: "red" }), null);
  assert.equal(waitingForCell({ state: "NeedsInput", answered: false, resumesAt: "green" }), null);
  assert.equal(waitingForCell({ state: "Queued", answered: true, resumesAt: "green" }), null);
});

test("a queued row reads as waiting for a cell when it's SignOff or NeedsInput, and by its state otherwise", () => {
  assert.equal(queuedState({ state: "SignOff", resumes_at: "red" }), "Approved, waiting for a cell, resumes at red");
  assert.equal(queuedState({ state: "NeedsInput", resumes_at: "green" }), "Answered, waiting for a cell, resumes at green");
  assert.equal(queuedState({ state: "Queued", resumes_at: "understand" }), "Queued");
  assert.equal(queuedState({ state: "Queued" }), "Queued");
});

test("a SignOff item whose scenarios were sent back for changes reads as sent back, not as approved", () => {
  const label = waitingForCell({ state: "SignOff", answered: true, decision: "changes", resumesAt: "specify" });
  assert.equal(label, "Sent back for changes, waiting for a cell, resumes at specify");
  assert.equal(queuedState({ state: "SignOff", resumes_at: "specify", decision: "changes" }), "Sent back for changes, waiting for a cell, resumes at specify");
});

test("the decision words the label: approve as approved, answer as answered", () => {
  assert.equal(waitingForCell({ state: "SignOff", answered: true, decision: "approve", resumesAt: "red" }), "Approved, waiting for a cell, resumes at red");
  assert.equal(waitingForCell({ state: "NeedsInput", answered: true, decision: "answer", resumesAt: "green" }), "Answered, waiting for a cell, resumes at green");
  assert.equal(waitingForCell({ state: "SignOff", answered: false, decision: "changes", resumesAt: "specify" }), null);
});

test("a Queued row the factory passes over while CI still runs reads as waiting on CI, not as Queued (PBI 515)", () => {
  assert.equal(queuedState({ state: "Queued", resumes_at: "open-pr", waiting_on_ci: true }), "Waiting on CI, resumes at open-pr");
  assert.equal(queuedState({ state: "Queued", resumes_at: "open-pr", waiting_on_ci: false }), "Queued");
});
