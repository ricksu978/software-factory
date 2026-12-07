import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { leaseAnswer } from "./cell-api.ts";

// PBI 379: a drain ends cells as a restart being prepared does (PBI 301). The cell carries on, finishes the stage it's
// in and ends its claim at that stage boundary. A pause, the kill switch or an operator's stop still stops it.
describe("leaseAnswer", () => {
  const none = { kill: false, pause: false, restart: false, stopRun: false, drain: false };

  test("tells a cell to carry on with nothing set", () => {
    assert.deepEqual(leaseAnswer(none), { stop: false, restarting: false, mainRed: false });
  });

  test("under a drain, tells the cell to carry on and end its claim at the next stage boundary", () => {
    assert.deepEqual(leaseAnswer({ ...none, drain: true }), { stop: false, restarting: true, mainRed: false });
  });

  test("under a drain and a restart being prepared, gives the same word", () => {
    assert.deepEqual(leaseAnswer({ ...none, drain: true, restart: true }), { stop: false, restarting: true, mainRed: false });
  });

  for (const k of ["pause", "kill", "stopRun"] as const) {
    test(`under a drain, ${k} still tells the cell to stop`, () => {
      assert.deepEqual(leaseAnswer({ ...none, drain: true, [k]: true }), { stop: true, restarting: false, mainRed: false });
    });
  }
});

// PBI 562: while a break on main stands, a cell other than the bug item's ends its claim at its next stage boundary,
// Specify's end included, and one whose open attempt is Open PR's is told to stop now.
describe("leaseAnswer while main is red", () => {
  const none = { kill: false, pause: false, restart: false, stopRun: false, drain: false };

  test("tells a cell outside Open PR to carry on and end its claim at the next stage boundary", () => {
    assert.deepEqual(leaseAnswer({ ...none, mainRed: true, atOpenPr: false }), { stop: false, restarting: true, mainRed: true });
  });

  test("tells a cell in Open PR to stop", () => {
    assert.deepEqual(leaseAnswer({ ...none, mainRed: true, atOpenPr: true }), { stop: true, restarting: false, mainRed: false });
  });

  test("tells the bug item's cell, which isn't red-bound, to carry on even in Open PR", () => {
    assert.deepEqual(leaseAnswer({ ...none, mainRed: false, atOpenPr: true }), { stop: false, restarting: false, mainRed: false });
  });

  test("a pause still stops a cell outside Open PR", () => {
    assert.deepEqual(leaseAnswer({ ...none, pause: true, mainRed: true }), { stop: true, restarting: false, mainRed: false });
  });
});
