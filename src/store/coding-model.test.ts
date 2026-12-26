import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { codingModelInUse, currentCodingModel, isModelId, withCodingModel } from "./coding-model.ts";
import { dbTest, startTestDb } from "./test-db.ts";

describe("isModelId", () => {
  test("takes claude- and then only lowercase letters, digits and hyphens", () => {
    for (const v of ["claude-opus-5-6", "claude-sonnet-5-5", "claude-x"]) assert.ok(isModelId(v), v);
    for (const v of ["", "claude-", "gpt-5", "Claude-opus-5-6", "claude-Opus-5-6", "claude_opus_5_6", "claude-opus 5.6", "claude-opus-5.6", "opus", " claude-opus-5-6", null, 5]) {
      assert.ok(!isModelId(v), String(v));
    }
  });
});

describe("the coding model in use", () => {
  const sop = { version: "1", models: { coding: "claude-opus-5-5", triage: "claude-haiku-5-5" } };
  test("is the one set, or the SOP's while none is", () => {
    assert.equal(codingModelInUse("claude-opus-5-6", sop), "claude-opus-5-6");
    assert.equal(codingModelInUse(null, sop), "claude-opus-5-5");
    assert.equal(codingModelInUse(undefined, sop), "claude-opus-5-5");
  });
  test("replaces only the SOP's coding model", () => {
    assert.deepEqual(withCodingModel(sop, "claude-opus-5-6"), { version: "1", models: { coding: "claude-opus-5-6", triage: "claude-haiku-5-5" } });
    assert.equal(withCodingModel(sop, null), sop);
    assert.equal(sop.models.coding, "claude-opus-5-5");
  });
});

describe("currentCodingModel", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => { db = await startTestDb(); });
  after(async () => { await db.stop(); });

  test("starts with none set and reads the setting as it is now", async () => {
    assert.equal(await currentCodingModel(db.pool), null);
    await db.pool.query("update wip_policy set coding_model = 'claude-opus-5-6'");
    assert.equal(await currentCodingModel(db.pool), "claude-opus-5-6");
    await db.pool.query("update wip_policy set coding_model = null");
    assert.equal(await currentCodingModel(db.pool), null);
  });
});
