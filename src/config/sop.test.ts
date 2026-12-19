import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { loadSop, SopError, stageAfter, timeoutMinutes } from "./sop.ts";

describe("stageAfter", () => {
  const def = loadSop(readFileSync(new URL("../../sop/default.yml", import.meta.url), "utf8"));
  test("gives the next listed stage, and null for merge, open-pr, pr-review, address and a stage the SOP doesn't list", () => {
    assert.equal(stageAfter(def, "understand"), "specify");
    assert.equal(stageAfter(def, "specify"), "sign-off");
    assert.equal(stageAfter(def, "self-review"), "open-pr");
    for (const s of ["merge", "open-pr", "pr-review", "address", "deploy"]) assert.equal(stageAfter(def, s), null, s);
  });

  test("lists pr-review after open-pr, run by the factory's PR reviewer for at most 5 rounds", () => {
    const ids = def.stages.map((s) => s.id);
    assert.equal(ids.indexOf("pr-review"), ids.indexOf("open-pr") + 1);
    const stage = def.stages.find((s) => s.id === "pr-review")!;
    assert.equal(stage.agent, "factory-pr-reviewer");
    assert.equal(stage.max_rounds, 5);
    assert.equal(stage.max_replies, 2);
  });
});

const sop = (stages: string, models = "  coding: claude-opus-5-5\n  triage: claude-haiku-5-5\n") =>
  `sop: default\nversion: 0.1.0\nmodels:\n${models}stages:\n${stages}`;

describe("loadSop", () => {
  test("a valid SOP loads, with its models and stages", () => {
    const s = loadSop(sop("  - id: specify\n    model: coding\n  - id: sign-off\n  - id: red\n    model: coding\n"));
    assert.equal(s.models.triage, "claude-haiku-5-5");
    assert.deepEqual(s.stages.map((x) => x.id), ["specify", "sign-off", "red"]);
  });

  test("an unknown stage id is refused", () => {
    assert.throws(() => loadSop(sop("  - id: deploy\n")), (e: unknown) => e instanceof SopError && /unknown stage id deploy/.test(e.message));
  });

  test("a stage listed twice is refused", () => {
    assert.throws(() => loadSop(sop("  - id: red\n  - id: red\n")), /appears twice/);
  });

  test("models.coding and models.triage are both required", () => {
    assert.throws(() => loadSop(sop("  - id: red\n", "  coding: claude-opus-5-5\n")), /models\.triage is missing/);
  });

  test("a stage model must name a key in models", () => {
    assert.throws(() => loadSop(sop("  - id: green\n    model: claude-opus-5-5\n")), /isn't in models/);
  });

  test("a stage model that only an inherited property matches is refused", () => {
    assert.throws(() => loadSop(sop("  - id: green\n    model: constructor\n")), /isn't in models/);
  });
});

describe("timeoutMinutes", () => {
  const def = loadSop(readFileSync(new URL("../../sop/default.yml", import.meta.url), "utf8"));
  test("reads a stage's time limit in minutes or hours, and none for a stage without one (#756)", () => {
    assert.equal(timeoutMinutes(def.stages.find((s) => s.id === "green")!), 90);
    assert.equal(timeoutMinutes(def.stages.find((s) => s.id === "address")!), null);
    assert.equal(timeoutMinutes({ id: "red", timeout: "2h" }), 120);
    assert.equal(timeoutMinutes({ id: "red", timeout: "1m" }), 1);
  });

  test("turns down a time limit it can't read", () => {
    const sop = (timeout: string) => `sop: s\nversion: "1"\nmodels: { coding: a, triage: b }\nstages:\n  - id: red\n    timeout: ${timeout}\n`;
    assert.throws(() => loadSop(sop("soon")), SopError);
    assert.throws(() => loadSop(sop("0m")), SopError);
    assert.doesNotThrow(() => loadSop(sop("30m")));
  });
});
