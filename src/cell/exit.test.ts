import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ClaimUnreported } from "./engine.ts";
import { CLAIM_UNENDED_LINE, fail, finish, watchClaim, type ExitDeps } from "./exit.ts";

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

  test("a claim whose end the cell API turned down prints one line, no stack trace, and exits non-zero (#806)", () => {
    const { d, seen } = deps();
    fail(new ClaimUnreported("the cell API turned down the block"), d);
    assert.deepEqual(seen, ["err:ClaimUnreported: the cell API turned down the block\n", "stop", "exit 1"]);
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

describe("a cell whose process ends before its claim (#1347)", () => {
  function watched() {
    const { d, seen } = deps();
    let hook: (() => void) | undefined;
    const claim = watchClaim({ ...d, onBeforeExit: (fn) => { hook = fn; } });
    return { claim, seen, end: () => hook!() };
  }

  test("says the claim hadn't ended, names the stage it was at, stops what its run left running, and exits 1", () => {
    const { claim, seen, end } = watched();
    claim.stage("red");
    claim.stage("green");
    end();
    assert.equal(seen.length, 3);
    assert.match(seen[0]!, /^err:.*claim hadn't ended.*\bgreen\b/);
    assert.doesNotMatch(seen[0]!, /\bred\b/);
    assert.deepEqual(seen.slice(1), ["stop", "exit 1"]);
  });

  test("before any stage starts, it still says the claim hadn't ended", () => {
    const { seen, end } = watched();
    end();
    assert.match(seen[0]!, /^err:.*claim hadn't ended.*before any stage/);
    assert.deepEqual(seen.slice(1), ["stop", "exit 1"]);
  });

  test("a claim that ended does nothing as the process ends, so finish or fail decides how it exits", () => {
    const { claim, seen, end } = watched();
    claim.stage("green");
    claim.ended();
    end();
    assert.deepEqual(seen, []);
  });

  test("the startup line says a cell whose process ends before its claim exits with an error", () => {
    assert.match(CLAIM_UNENDED_LINE, /cell.*process ends before its claim.*exits with an error/);
  });
});
