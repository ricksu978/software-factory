import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mirroredStatus, splitStatus } from "./board.ts";

describe("the board status a Split parent mirrors to (PBI 227)", () => {
  test("is the status the field map names for Split, whatever its name", () => {
    assert.equal(splitStatus({ statusFor: { Split: "Done" } }), "Done");
    assert.equal(splitStatus({ statusFor: { Split: "Split up", Done: "Done" } }), "Split up");
  });

  test("is none when the field map names no status for Split, so the board status stays as it was", () => {
    assert.equal(splitStatus({ statusFor: { Eligible: "Backlog" } }), null);
    assert.equal(splitStatus({ statusFor: { Split: null } }), null);
    assert.equal(splitStatus({ statusFor: { Split: "" } }), null);
    assert.equal(splitStatus({}), null);
    assert.equal(splitStatus(null), null);
  });
});

describe("the board status a closed item mirrors to (PBI 451)", () => {
  const fieldMap = { statusFor: { Done: "Done", Abandoned: "Dropped", "Not Done": "Not Done", InReview: "In Review" } };

  test("is its final stage's, where the field map names one", () => {
    assert.equal(mirroredStatus(fieldMap, "Abandoned", "Not Done"), "Not Done");
    assert.equal(mirroredStatus(fieldMap, "Done", "Done"), "Done");
  });

  test("is its state's when the field map names none for the final stage, or the item is open", () => {
    assert.equal(mirroredStatus(fieldMap, "Done", "Partially Done"), "Done");
    assert.equal(mirroredStatus({ statusFor: { Abandoned: "Dropped" } }, "Abandoned", "Not Done"), "Dropped");
    assert.equal(mirroredStatus(fieldMap, "Abandoned", null), "Dropped");
    assert.equal(mirroredStatus(fieldMap, "InReview", "Done"), "In Review");
    assert.equal(mirroredStatus(null, "Done", "Done"), null);
  });
});
