import assert from "node:assert/strict";
import { test } from "node:test";
import { WATCH_FILE, WATCH_PARENT } from "./watch-file.ts";
import { ownWatchFile, watched } from "./watch-plugin.ts";

test("a pickle and a test case are cut down to the ids, names and step texts the watchdog reads", () => {
  assert.deepEqual(
    watched({ pickle: { id: "p", name: "Holds the desk", uri: "f.feature", language: "en", tags: [], astNodeIds: [], steps: [{ id: "s", text: "it waits", type: "Action", astNodeIds: [] }] } as never }),
    { pickle: { id: "p", name: "Holds the desk", uri: "f.feature", steps: [{ id: "s", text: "it waits" }] } },
  );
  assert.deepEqual(
    watched({ testCase: { id: "c", pickleId: "p", testRunStartedId: "r", testSteps: [{ id: "h", hookId: "x" }, { id: "t", pickleStepId: "s", stepDefinitionIds: [] }] } as never }),
    { testCase: { id: "c", pickleId: "p", testSteps: [{ id: "h", pickleStepId: undefined }, { id: "t", pickleStepId: "s" }] } },
  );
});

test("a scenario or step starting and a scenario finishing are kept whole, and every other message is passed over", () => {
  const started = { testCaseStarted: { id: "1", testCaseId: "c", workerId: "0", attempt: 0 } };
  assert.deepEqual(watched(started), started);
  assert.deepEqual(watched({ testStepStarted: { testCaseStartedId: "1", testStepId: "t" } }), { testStepStarted: { testCaseStartedId: "1", testStepId: "t" } });
  assert.deepEqual(watched({ testCaseFinished: { testCaseStartedId: "1", willBeRetried: false } }), { testCaseFinished: { testCaseStartedId: "1", willBeRetried: false } });
  assert.equal(watched({ testStepFinished: {} }), null);
  assert.equal(watched({ source: {} }), null);
});

test("only a cucumber-js whose parent is the run that named the file writes to it", () => {
  const env = { [WATCH_FILE]: "/tmp/progress.ndjson", [WATCH_PARENT]: "41" };
  assert.equal(ownWatchFile(env, 41), "/tmp/progress.ndjson");
  assert.equal(ownWatchFile(env, 99), null);
  assert.equal(ownWatchFile({}, 41), null);
});
