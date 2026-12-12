import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shareSlots } from "./slots.ts";

// PBI 711: each item with an open factory PR keeps one slot until its PR closes, in claim order, and the open factory
// PRs at review_capacity leave no slot for any other item.
describe("shareSlots", () => {
  const pr = (id: string, keeps = true, ready = true) => ({ id, pr: true, keeps, ready, lending: false });
  const dependency = (id: string, keeps = true) => ({ id, pr: false, keeps, ready: true, lending: false });
  const onCi = (id: string) => ({ id, pr: true, keeps: true, ready: true, lending: true });

  test("below review capacity, a PR item keeps one slot and the rest take other work", () => {
    assert.deepEqual(shareSlots(2, [pr("P")], 2), { lent: [], kept: ["P"], others: 1 });
  });

  test("a running PR item already holds its slot, so it keeps none of the free ones", () => {
    assert.deepEqual(shareSlots(3, [pr("P", false)], 2), { lent: [], kept: [], others: 3 });
  });

  test("at review capacity, the PR items keep their slots and no other item gets one", () => {
    assert.deepEqual(shareSlots(4, [pr("P1"), pr("P2")], 2), { lent: [], kept: ["P1", "P2"], others: 0 });
  });

  test("at review capacity, a PR item that keeps no slot still counts", () => {
    assert.deepEqual(shareSlots(4, [pr("P1", false), pr("P2")], 2), { lent: [], kept: ["P2"], others: 0 });
  });

  test("with more PR items than free slots, the first in claim order keep them", () => {
    assert.deepEqual(shareSlots(2, ["P1", "P2", "P3", "P4"].map((x) => pr(x)), 2), { lent: [], kept: ["P1", "P2"], others: 0 });
  });

  test("an item a PR item depends on takes a slot in claim order, and doesn't count toward review capacity", () => {
    assert.deepEqual(shareSlots(2, [pr("A", false), dependency("D")], 2), { lent: [], kept: ["D"], others: 1 });
  });

  test("with no free slot, nothing is kept or shared", () => {
    assert.deepEqual(shareSlots(0, [pr("P")], 3), { lent: [], kept: [], others: 0 });
    assert.deepEqual(shareSlots(-1, [], 3), { lent: [], kept: [], others: 0 });
  });

  test("with no PR work, every free slot takes other work", () => {
    assert.deepEqual(shareSlots(3, [], 2), { lent: [], kept: [], others: 3 });
  });

  test("with more PR items than slots, the ready ones go first, and one waiting on a reviewer keeps none from them", () => {
    assert.deepEqual(shareSlots(1, [pr("R", true, false), pr("Q")], 3), { lent: [], kept: ["Q"], others: 0 });
    assert.deepEqual(shareSlots(2, [pr("R1", true, false), pr("Q1"), pr("R2", true, false), pr("Q2")], 2), { lent: [], kept: ["Q1", "Q2"], others: 0 });
    assert.deepEqual(shareSlots(3, [pr("R1", true, false), pr("Q1"), pr("R2", true, false)], 2), { lent: [], kept: ["Q1", "R1", "R2"], others: 0 });
  });

  test("when the slots cover every PR item, one waiting on a reviewer keeps its slot all the same", () => {
    assert.deepEqual(shareSlots(4, [pr("R", true, false)], 2), { lent: [], kept: ["R"], others: 3 });
  });

});

// PBI 735: a PR item waiting on CI lends its kept slot to the next item in claim order, below review capacity and at it.
describe("shareSlots lends the slot of a PR item waiting on CI", () => {
  const pr = (id: string, keeps = true, ready = true) => ({ id, pr: true, keeps, ready, lending: false });
  const onCi = (id: string) => ({ id, pr: true, keeps: true, ready: true, lending: true });

  test("below review capacity, the slot kept for a PR item waiting on CI is lent", () => {
    assert.deepEqual(shareSlots(1, [onCi("P")], 3), { kept: [], others: 0, lent: ["P"] });
    assert.deepEqual(shareSlots(2, [onCi("P1"), onCi("P2")], 4), { kept: [], others: 0, lent: ["P1", "P2"] });
  });

  test("a slot left free beside the lent one takes other work as a free slot, not on loan", () => {
    assert.deepEqual(shareSlots(2, [onCi("A")], 3), { kept: [], others: 1, lent: ["A"] });
  });

  test("at review capacity, the lent slots still take other work, and no free slot does", () => {
    assert.deepEqual(shareSlots(2, [onCi("P1"), onCi("P2")], 2), { kept: [], others: 0, lent: ["P1", "P2"] });
  });

  test("a slot kept for a PR item waiting on a reviewer isn't lent", () => {
    assert.deepEqual(shareSlots(2, [onCi("P1"), pr("P2", true, false)], 4), { kept: ["P2"], others: 0, lent: ["P1"] });
    assert.deepEqual(shareSlots(2, [onCi("P1"), pr("P2", true, false)], 2), { kept: ["P2"], others: 0, lent: ["P1"] });
  });

  test("a PR item with work to do takes a slot before any is lent", () => {
    assert.deepEqual(shareSlots(1, [onCi("P1"), pr("P2")], 2), { kept: ["P2"], others: 0, lent: [] });
    assert.deepEqual(shareSlots(2, [onCi("P1"), onCi("P2"), pr("P3")], 2), { kept: ["P3"], others: 0, lent: ["P1"] });
  });

  test("with more PR items waiting on CI than free slots, the first in claim order lend theirs", () => {
    assert.deepEqual(shareSlots(1, [onCi("P1"), onCi("P2")], 2), { kept: [], others: 0, lent: ["P1"] });
  });

  test("a running PR item lends nothing, since it holds its own slot", () => {
    assert.deepEqual(shareSlots(1, [{ ...onCi("P"), keeps: false }], 3), { kept: [], others: 1, lent: [] });
  });
});
