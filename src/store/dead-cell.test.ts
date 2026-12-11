import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEAD_CELL_CHARS, deadCellMessage, LEASE_RAN_OUT, saysLeaseRanOut } from "./items.ts";

const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

describe("deadCellMessage (PBI 719)", () => {
  test("says the lease ran out, gives the exit code and holds what the cell printed", () => {
    assert.equal(deadCellMessage({ code: 1, output: "starting green\nboom\n" }),
      `${LEASE_RAN_OUT} The cell exited with code 1. Its last 2 lines of output:\nstarting green\nboom`);
  });

  test("says so when the cell printed nothing", () => {
    assert.equal(deadCellMessage({ code: 137, output: "" }), `${LEASE_RAN_OUT} The cell exited with code 137. It printed nothing.`);
  });

  test("holds one line as a line, with or without its newline", () => {
    for (const output of ["boom", "boom\n", "boom\r\n"]) {
      assert.equal(deadCellMessage({ code: 1, output }), `${LEASE_RAN_OUT} The cell exited with code 1. Its last line of output:\nboom`);
    }
  });

  test("holds the last 100 lines, oldest first", () => {
    const message = deadCellMessage({ code: 1, output: lines(1, 150).join("\n") + "\n" });
    assert.ok(message.endsWith(`Its last 100 lines of output:\n${lines(51, 150).join("\n")}`), message);
    assert.ok(!message.includes("line 50\n"));
  });

  test("keeps only the tail of lines too long to hold", () => {
    const message = deadCellMessage({ code: 1, output: `${"x".repeat(DEAD_CELL_CHARS * 2)}\nboom\n` });
    assert.ok(message.endsWith("boom"));
    assert.ok(message.length < DEAD_CELL_CHARS + 200, `${message.length} characters`);
  });

  test("its message still says the lease ran out, as the plain lease message does", () => {
    assert.ok(saysLeaseRanOut(deadCellMessage({ code: 1, output: "boom" })));
    assert.ok(saysLeaseRanOut(LEASE_RAN_OUT));
    assert.ok(!saysLeaseRanOut("work in progress"));
    assert.ok(!saysLeaseRanOut(null));
  });
});
