import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { format } from "node:util";
import { fakeClock } from "../clock.ts";
import { takeoverWatch, TAKEOVER_DEADLINE_MS } from "./takeover.ts";

function watch(o: { queued?: boolean } = {}) {
  const clock = fakeClock(new Date("2026-01-01T09:00:00Z"));
  const lines: string[] = [];
  const log = { log: (...a: unknown[]) => void lines.push(format(...a)), error: (...a: unknown[]) => void lines.push(format(...a)) };
  const w = takeoverWatch({ clock, log, queued: async () => o.queued ?? true });
  return { clock, lines, w };
}

describe("the standby's takeover watch (PBI 435)", () => {
  test("a takeover logs one timed line each for the retry that found the lock free, the take and the launch", async () => {
    const { clock, lines, w } = watch();
    w.held(11);
    await clock.advance(15_000);
    w.retriedFree();
    w.took();
    await clock.advance(2_000);
    w.launched("item-1");
    assert.deepEqual(lines, [
      "The worker retried the worker lock at 2026-01-01T09:00:15.000Z and found it free.",
      "The worker took the worker lock at 2026-01-01T09:00:15.000Z, so it starts work.",
      "The worker launched the cell for item item-1 at 2026-01-01T09:00:17.000Z.",
    ]);
    await clock.advance(TAKEOVER_DEADLINE_MS);
    assert.equal(lines.length, 3, "a takeover that launched a cell in time logs nothing at the deadline");
  });

  test("a standby that took the lock but launched nothing says so 30 seconds after it last saw the old holder", async () => {
    const { clock, lines, w } = watch();
    w.held(11);
    await clock.advance(15_000);
    w.retriedFree();
    w.took();
    await clock.advance(14_999);
    assert.equal(lines.length, 2);
    await clock.advance(1);
    assert.equal(lines.at(-1), "The worker hasn't launched a cell 30 seconds after the lock loss, counted from 2026-01-01T09:00:00.000Z, "
      + "when it last saw the old holder holding the lock, at 2026-01-01T09:00:30.000Z: "
      + "the last step it reached was taking the worker lock.");
  });

  test("a standby that sees another session take the freed lock says its last step was retrying the lock", async () => {
    const { clock, lines, w } = watch();
    w.held(11);
    await clock.advance(15_000);
    w.held(11);
    await clock.advance(15_000);
    // The old holder was last seen at 09:00:15, so the deadline is 09:00:45.
    w.held(22);
    await clock.advance(15_000);
    assert.deepEqual(lines, ["The worker hasn't launched a cell 30 seconds after the lock loss, counted from 2026-01-01T09:00:15.000Z, "
      + "when it last saw the old holder holding the lock, at 2026-01-01T09:00:45.000Z: "
      + "the last step it reached was retrying the worker lock."]);
  });

  test("with no queued item, a standby that launched nothing logs nothing at the deadline", async () => {
    const { clock, lines, w } = watch({ queued: false });
    w.held(11);
    await clock.advance(15_000);
    w.retriedFree();
    w.took();
    await clock.advance(TAKEOVER_DEADLINE_MS);
    assert.equal(lines.length, 2);
  });

  test("a worker that took the lock at once, with no takeover, logs no retry and sets no deadline", async () => {
    const { clock, lines, w } = watch();
    w.took();
    w.launched("item-1");
    w.launched("item-2");
    await clock.advance(TAKEOVER_DEADLINE_MS * 2);
    assert.equal(lines.length, 3);
    assert.equal(clock.pending(), 0);
  });

  test("stop() clears the deadline", async () => {
    const { clock, lines, w } = watch();
    w.held(11);
    w.retriedFree();
    w.took();
    w.stop();
    assert.equal(clock.pending(), 0);
    await clock.advance(TAKEOVER_DEADLINE_MS);
    assert.equal(lines.length, 2);
  });
});
