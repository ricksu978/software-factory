import assert from "node:assert/strict";
import { test } from "node:test";
import { retryCarryOf } from "./cell-api.ts";

const REFUSED = { message: "retryCarry must be { tried, findings }" };

test("a carry of zero tries, from a first try briefed with findings, is read back unchanged (PBI 784)", () => {
  assert.deepEqual(retryCarryOf({ tried: 0, findings: ["Totals omit VAT"] }), { tried: 0, findings: ["Totals omit VAT"] });
});

test("a carry of tries spent before this one is read back unchanged", () => {
  assert.deepEqual(retryCarryOf({ tried: 2, findings: [] }), { tried: 2, findings: [] });
});

test("a carry whose tries are negative or not a whole number is refused", () => {
  for (const tried of [-1, 1.5, "1", null]) assert.throws(() => retryCarryOf({ tried, findings: [] }), REFUSED, String(tried));
});

test("a carry whose findings aren't all strings is refused", () => {
  assert.throws(() => retryCarryOf({ tried: 0, findings: [1] }), REFUSED);
  assert.throws(() => retryCarryOf({ tried: 0 }), REFUSED);
  assert.throws(() => retryCarryOf(null), REFUSED);
});
