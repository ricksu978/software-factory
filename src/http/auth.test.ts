import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { requireRole } from "./auth.ts";

describe("requireRole", () => {
  test("a role covers itself and every lower one", () => {
    assert.equal(requireRole({ role: "owner" }, "operator"), true);
    assert.equal(requireRole({ role: "operator" }, "operator"), true);
    assert.equal(requireRole({ role: "viewer" }, "operator"), false);
  });
});
