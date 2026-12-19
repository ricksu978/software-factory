import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_IDLE_SECONDS, IDLE_SETTING, idleWindow, IdleClock, Progress, stopReport, workerStacks } from "./watchdog.ts";

test("the idle window is the setting's whole seconds, and the default when it's unset or empty", () => {
  assert.deepEqual(idleWindow({}), { seconds: DEFAULT_IDLE_SECONDS });
  assert.deepEqual(idleWindow({ [IDLE_SETTING]: " " }), { seconds: DEFAULT_IDLE_SECONDS });
  assert.deepEqual(idleWindow({ [IDLE_SETTING]: "3" }), { seconds: 3 });
  assert.deepEqual(idleWindow({ [IDLE_SETTING]: " 10 " }), { seconds: 10 });
});

test("an idle window that isn't a whole number of seconds above zero is refused", () => {
  for (const bad of ["0", "-3", "2.5", "soon", "3s"]) {
    const w = idleWindow({ [IDLE_SETTING]: bad });
    assert.ok("error" in w, bad);
    assert.match(w.error, new RegExp(IDLE_SETTING));
  }
});

test("the default idle window is minutes long, well inside a cell's 40-minute command timeout", () => {
  assert.ok(DEFAULT_IDLE_SECONDS >= 120 && DEFAULT_IDLE_SECONDS <= 15 * 60);
});

test("the idle clock is idle once the window passes with no activity, and activity starts it again", () => {
  let now = 1_000;
  const clock = new IdleClock(3_000, () => now);
  now += 2_999;
  assert.equal(clock.idle(), false);
  clock.activity();
  now += 2_999;
  assert.equal(clock.idle(), false);
  now += 1;
  assert.equal(clock.idle(), true);
});

const pickle = (id: string, name: string, steps: string[]) => ({ pickle: { id, name, uri: `features/${id}.feature`, steps: steps.map((text, i) => ({ id: `${id}-s${i}`, text })) } });
const testCase = (id: string, pickleId: string, n: number) => ({
  testCase: { id, pickleId, testSteps: [{ id: `${id}-hook` }, ...Array.from({ length: n }, (_, i) => ({ id: `${id}-t${i}`, pickleStepId: `${pickleId}-s${i}` }))] },
});

function progress(): Progress {
  const p = new Progress();
  p.add(pickle("p1", "Counts to one", ["it begins", "it works", "it ends"]));
  p.add(pickle("p2", "Holds the desk", ["it begins", "it waits for the desk key", "it ends"]));
  p.add(testCase("c1", "p1", 3));
  p.add(testCase("c2", "p2", 3));
  return p;
}

test("a worker running a scenario is named with the scenario and the step it's in", () => {
  const p = progress();
  p.add({ testCaseStarted: { id: "s1", testCaseId: "c1", workerId: "0" } });
  p.add({ testCaseStarted: { id: "s2", testCaseId: "c2", workerId: "1" } });
  p.add({ testStepStarted: { testCaseStartedId: "s2", testStepId: "c2-hook" } });
  p.add({ testStepStarted: { testCaseStartedId: "s2", testStepId: "c2-t0" } });
  p.add({ testStepStarted: { testCaseStartedId: "s2", testStepId: "c2-t1" } });
  p.add({ testCaseFinished: { testCaseStartedId: "s1" } });
  assert.deepEqual(p.running(), [
    { workerId: "1", scenario: "Holds the desk", uri: "features/p2.feature", step: { index: 2, of: 3, text: "it waits for the desk key" } },
  ]);
});

test("a worker in a hook rather than a step is named with its scenario and no step", () => {
  const p = progress();
  p.add({ testCaseStarted: { id: "s1", testCaseId: "c1", workerId: "0" } });
  p.add({ testStepStarted: { testCaseStartedId: "s1", testStepId: "c1-hook" } });
  assert.deepEqual(p.running(), [{ workerId: "0", scenario: "Counts to one", uri: "features/p1.feature", step: null }]);
});

test("a finished scenario is reported as activity, and a started one isn't", () => {
  const p = progress();
  assert.equal(p.add({ testCaseStarted: { id: "s1", testCaseId: "c1", workerId: "0" } }), false);
  assert.equal(p.add({ testCaseFinished: { testCaseStartedId: "s1" } }), true);
});

test("a run with no worker ids, as one worker in the main thread, names its worker as 0", () => {
  const p = progress();
  p.add({ testCaseStarted: { id: "s1", testCaseId: "c1" } });
  assert.equal(p.running()[0]?.workerId, "0");
});

test("a worker thread's own section of a diagnostic report gives its stack, keyed by its thread id", () => {
  const report = {
    javascriptStack: { message: "Signal", stack: ["at main"] },
    workers: [
      { header: { threadId: 2 }, javascriptStack: { message: "Signal", stack: ["at waitForTheDoorKey (file:///x.ts:3:5)", "at step (file:///x.ts:9:1)"] } },
      { header: { threadId: 1 }, javascriptStack: { message: "Signal", stack: ["at waitForTheDeskKey (file:///x.ts:2:5)"] } },
    ],
  };
  const stacks = workerStacks(report);
  assert.deepEqual(stacks.get(1), ["at waitForTheDeskKey (file:///x.ts:2:5)"]);
  assert.deepEqual(stacks.get(2), ["at waitForTheDoorKey (file:///x.ts:3:5)", "at step (file:///x.ts:9:1)"]);
});

test("the stop report says why, then names each blocked worker with its scenario, step and stack", () => {
  const text = stopReport({
    seconds: 3,
    running: [
      { workerId: "1", scenario: "Holds the desk", uri: "features/p2.feature", step: { index: 2, of: 3, text: "it waits for the desk key" } },
      { workerId: "0", scenario: "Holds the door", uri: "features/p3.feature", step: null },
    ],
    stacks: new Map([[2, ["at waitForTheDeskKey (file:///x.ts:2:5)"]]]),
    threads: new Map([["1", 2], ["0", 1]]),
  });
  assert.match(text, /stopped the run because no worker produced output and no scenario finished for 3 seconds/);
  const [, desk, door] = text.split(/(?=blocked worker )/);
  assert.match(desk!, /^blocked worker 1: running "Holds the desk" \(features\/p2\.feature\)/);
  assert.match(desk!, /step 2 of 3 \(its second step\): "it waits for the desk key"/);
  assert.match(desk!, /at waitForTheDeskKey/);
  assert.match(door!, /^blocked worker 0: running "Holds the door"/);
  assert.match(door!, /in a hook/);
  assert.match(door!, /no stack/);
});

test("a stop with no scenario running says so", () => {
  const text = stopReport({ seconds: 300, running: [], stacks: new Map(), threads: new Map() });
  assert.match(text, /for 300 seconds/);
  assert.match(text, /no worker was running a scenario/);
  assert.doesNotMatch(text, /blocked worker/);
});
