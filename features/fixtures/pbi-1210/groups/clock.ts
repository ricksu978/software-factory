// #1210's stand-ins and checks for #396, #944, #993 and src/bdd/scenario-processes.test.ts.
import type { Group } from "./types.ts";

export const group: Group = {
  standIns: {
    "a worker given no clock writes its heartbeat with a time it read from the real clock 3 seconds before its tick": {
      file: "src/worker/main.ts",
      edits: [["        await recordHeartbeat(d.pool, now);", "        await recordHeartbeat(d.pool, d.clock ? now : new Date(Date.now() - 3_000));"]],
    },
    "a move of the fake clock pauses for real once more for each minute it moves, besides once for each timer that falls due": {
      file: "features/support/worker-clocks.ts",
      edits: [[
        "export async function pass(world: object, ms: number): Promise<void> {\n",
        "export async function pass(world: object, ms: number): Promise<void> {\n  for (let i = 0; i < Math.floor(ms / 60_000); i++) {\n    clockStats(world).pauses++;\n    await sleep(PAUSE_MS);\n  }\n",
      ]],
    },
    "a move of the fake clock pauses for real once for every 250 milliseconds it moves, as it did before #944": {
      file: "features/support/worker-clocks.ts",
      edits: [
        ["const step = Math.min(left, Math.max(untilNextDue(world) ?? left, CHUNK_MS));", "const step = Math.min(left, CHUNK_MS);"],
        ["  if (!last && s.fired === fired) return;\n", ""],
      ],
    },
    "the liveness check waits out its whole deadline before it passes, even once the process is gone": {
      file: "src/bdd/scenario-processes.ts",
      edits: [["  const deadline = Date.now() + deadlineMs;\n", "  const deadline = Date.now() + deadlineMs;\n  await sleep(deadlineMs);\n"]],
    },
  },
  checks: {
    "396|that the heartbeat shows a time the real clock read during the worker's tick": /^the heartbeat shows a time the real clock read during the worker's tick$/,
    "944|the real pauses a move of the fake clock makes when few or no timers fall due": /^the move made no more than \d+ real pauses?\b/,
    "993|that the liveness check passes as soon as the process is gone":
      /^the check asked (?:at most once more|once) whether the process was running\b/,
  },
  tests: {
    "src/bdd/scenario-processes.test.ts|that the liveness check passes as soon as the process is gone": /^waitUntilGone settles\b/,
  },
};
