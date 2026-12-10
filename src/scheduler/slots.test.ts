import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shareSlots } from "./slots.ts";

// PBI 711: each item with an open factory PR keeps one slot until its PR closes, in claim order, and the open factory
// PRs at review_capacity leave no slot for any other item.
describe("shareSlots", () => {
  const pr = (id: string, keeps = true) => ({ id, pr: true, keeps });
  const dependency = (id: string, keeps = true) => ({ id, pr: false, keeps });

  test("below review capacity, a PR item keeps one slot and the rest take other work", () => {
    assert.deepEqual(shareSlots(2, [pr("P")], 2), { kept: ["P"], others: 1 });
  });

  test("a running PR item already holds its slot, so it keeps none of the free ones", () => {
    assert.deepEqual(shareSlots(3, [pr("P", false)], 2), { kept: [], others: 3 });
  });

  test("at review capacity, the PR items keep their slots and no other item gets one", () => {
    assert.deepEqual(shareSlots(4, [pr("P1"), pr("P2")], 2), { kept: ["P1", "P2"], others: 0 });
  });

  test("at review capacity, a PR item that keeps no slot still counts", () => {
    assert.deepEqual(shareSlots(4, [pr("P1", false), pr("P2")], 2), { kept: ["P2"], others: 0 });
  });

  test("with more PR items than free slots, the first in claim order keep them", () => {
    assert.deepEqual(shareSlots(2, ["P1", "P2", "P3", "P4"].map((x) => pr(x)), 2), { kept: ["P1", "P2"], others: 0 });
  });

  test("an item a PR item depends on takes a slot in claim order, and doesn't count toward review capacity", () => {
    assert.deepEqual(shareSlots(2, [pr("A", false), dependency("D")], 2), { kept: ["D"], others: 1 });
  });

  test("with no free slot, nothing is kept or shared", () => {
    assert.deepEqual(shareSlots(0, [pr("P")], 3), { kept: [], others: 0 });
    assert.deepEqual(shareSlots(-1, [], 3), { kept: [], others: 0 });
  });

  test("with no PR work, every free slot takes other work", () => {
    assert.deepEqual(shareSlots(3, [], 2), { kept: [], others: 3 });
  });
});
