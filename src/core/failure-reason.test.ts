import assert from "node:assert/strict";
import { test } from "node:test";
import { exitCodeOf, FALLBACK_REASON, failureReason, limitText, storedFailureReason } from "./failure-reason.ts";

test("the agent's last message is the reason when nothing else is known", () => {
  assert.equal(failureReason({ message: "Could not rebase" }), "Could not rebase");
});

test("a message of blank space, or none, gives the fallback", () => {
  assert.equal(failureReason({ message: "   " }), FALLBACK_REASON);
  assert.equal(failureReason({}), FALLBACK_REASON);
  assert.equal(FALLBACK_REASON, "unknown: no message captured");
});

test("an exit code before any message names the code", () => {
  const r = failureReason({ exitCode: 137, lastMessage: "Claude Code process exited with code 137" });
  assert.equal(r, "the agent's process ended with exit code 137 before it sent any message");
});

test("a failed call's last message wins over the findings, and a blank one falls through to them", () => {
  assert.equal(failureReason({ lastMessage: "Giving up", findings: ["bdd.run failed"], message: "Giving up" }), "Giving up");
  assert.equal(failureReason({ lastMessage: "", findings: ["commands.lint failed"], message: "" }), "commands.lint failed");
  assert.equal(failureReason({ lastMessage: " ", message: " " }), FALLBACK_REASON);
});

test("a gate's findings are the reason over the agent's reply, which passed", () => {
  assert.equal(failureReason({ findings: ["bdd.run: 2 failed", "commands.lint failed"], message: "Done." }), "bdd.run: 2 failed\ncommands.lint failed");
  assert.equal(failureReason({ findings: [" "], message: "Done." }), "Done.");
});

test("a time limit says the attempt timed out and names the limit, over any message", () => {
  assert.equal(failureReason({ timeoutMinutes: 30, message: "Reading the review comments" }), "timed out: the attempt was still running at its time limit of 30 minutes");
  assert.match(failureReason({ timeoutMinutes: 1 }), /timed out.*1 minute$/);
});

test("an unexpected error's text is the reason, and one with no text falls through", () => {
  assert.equal(failureReason({ error: "connection reset" }), "connection reset");
  assert.equal(failureReason({ error: "" }), FALLBACK_REASON);
  assert.equal(failureReason({ error: " ", message: "said" }), "said");
});

test("a long reason keeps its start, cut at 2000 characters", () => {
  const long = `Address failed because ${"x".repeat(5000)}`;
  const r = failureReason({ message: long });
  assert.ok(r.startsWith("Address failed because"));
  assert.equal(Array.from(r).length, 2000);
});

test("reads the exit code from the SDK's error text", () => {
  assert.equal(exitCodeOf("Claude Code process exited with code 1"), 1);
  assert.equal(exitCodeOf("something else"), undefined);
  assert.equal(exitCodeOf("Giving up: npm test failed, process exited with code 1"), undefined);
});

test("names a time limit in minutes", () => {
  assert.equal(limitText(1), "1 minute");
  assert.equal(limitText(90), "90 minutes");
});

test("a failed record is never stored without a reason, and any other status keeps none", () => {
  assert.equal(storedFailureReason("failed", undefined), FALLBACK_REASON);
  assert.equal(storedFailureReason("failed", "  "), FALLBACK_REASON);
  assert.equal(storedFailureReason("failed", "why"), "why");
  assert.equal(storedFailureReason("passed", "why"), null);
  assert.equal(storedFailureReason("started", undefined), null);
});
