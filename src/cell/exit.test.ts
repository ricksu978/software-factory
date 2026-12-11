import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fail, finish, type ExitDeps } from "./exit.ts";

function deps(flush = true) {
  const seen: string[] = [];
  const d: ExitDeps = {
    write: (stream, text, cb) => {
      seen.push(`${stream}:${text}`);
      if (flush) cb();
    },
    stopLeftovers: () => void seen.push("stop"),
    exit: (code) => void seen.push(`exit ${code}`),
  };
  return { d, seen };
}

describe("how the cell's process ends (PBI 503)", () => {
  test("a finished cell prints its outcome last, stops what its run left running, and exits 0", () => {
    const { d, seen } = deps();
    finish("done", d);
    assert.deepEqual(seen, ["out:done\n", "stop", "exit 0"]);
  });

  test("a cell that waits exits 0 too", () => {
    const { d, seen } = deps();
    finish("waiting", d);
    assert.deepEqual(seen, ["out:waiting\n", "stop", "exit 0"]);
  });

  test("a cell that fails says why and exits non-zero", () => {
    const { d, seen } = deps();
    fail(new Error("/context: 401"), d);
    assert.match(seen[0], /^err:Error: \/context: 401/);
    assert.deepEqual(seen.slice(1), ["stop", "exit 1"]);
  });

  test("a cell whose last line never goes out still exits", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { d, seen } = deps(false);
    finish("done", d);
    assert.deepEqual(seen, ["out:done\n"]);
    t.mock.timers.tick(2_000);
    assert.deepEqual(seen, ["out:done\n", "stop", "exit 0"]);
  });
});
