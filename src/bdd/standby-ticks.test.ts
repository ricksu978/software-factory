import assert from "node:assert/strict";
import { test } from "node:test";
import { describeTicks } from "./standby-ticks.ts";

const at = (s: string) => new Date(`2026-01-01T09:00:${s}Z`);
const names = { "id-g": "G", "id-h": "H" };

test("a standby that never took the lock says so and that it ran no tick", () => {
  const out = describeTicks({ ticks: [], launched: [], names });
  assert.match(out, /never took the worker lock/);
  assert.match(out, /ran no scheduler tick/);
  assert.doesNotMatch(out, /claimed/);
});

test("a standby that took the lock names when, and one line per tick with its time and what it claimed", () => {
  const out = describeTicks({
    tookAt: at("01.500"),
    ticks: [{ at: at("02.000"), launchedFrom: 0 }, { at: at("03.000"), launchedFrom: 1 }, { at: at("04.000"), launchedFrom: 1 }],
    launched: ["id-g"],
    names,
  });
  const lines = out.split("\n");
  assert.match(lines[0], /took the worker lock at 2026-01-01T09:00:01\.500Z/);
  assert.doesNotMatch(out, /never took/);
  assert.deepEqual(lines.slice(1), [
    "  tick 1 at 2026-01-01T09:00:02.000Z claimed item G",
    "  tick 2 at 2026-01-01T09:00:03.000Z claimed nothing",
    "  tick 3 at 2026-01-01T09:00:04.000Z claimed nothing",
  ]);
});

test("a standby that took the lock and ran no tick says so", () => {
  const out = describeTicks({ tookAt: at("01.000"), ticks: [], launched: [], names });
  assert.match(out, /took the worker lock at/);
  assert.match(out, /ran no scheduler tick/);
});

test("an item with no name is named by its id, and a tick that claimed two names both", () => {
  const out = describeTicks({ tookAt: at("01.000"), ticks: [{ at: at("02.000"), launchedFrom: 0 }], launched: ["id-h", "id-x"], names });
  assert.match(out, /tick 1 at \S+ claimed item H and item id-x$/);
});
