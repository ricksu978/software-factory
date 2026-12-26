// #1210's stand-ins and checks for #503 and src/cell/engine.test.ts.
import type { Group } from "./types.ts";

/** sh's handling of its shell's exit, in src/cell/engine.ts: the command ends then, after reading its output a moment. */
const ON_EXIT = "      if (child.pid !== undefined) leftGroups.add(child.pid);\n      setTimeout(() => {\n        child.stdout.destroy();\n        child.stderr.destroy();\n        end(code);\n      }, OUTPUT_DRAIN_MS).unref();";

/**
 * A call 3 seconds on, by the real clock: setInterval's, which src/cell/engine.test.ts doesn't fake where it fakes
 * setTimeout to move sh's limit. Each engine stand-in puts it first in sh.
 */
const LATER = "const later = (f: () => void) => { const t = setInterval(() => (clearInterval(t), f()), 3_000); };\n";
const SH = "  return new Promise((resolve) => {\n    const child = spawn(";
const withLater: [string, string] = [SH, `  ${LATER}${SH}`];

export const group: Group = {
  standIns: {
    "the cell waits, before it exits, for a process its run left running, which ends by itself 3 seconds later": {
      // The cell's exit waits for a process the run left running, which ends by itself 3 seconds on and notes so in
      // the scenario's PBI503_ENDED directory, as every leftover of features/fixtures/pbi-503 does when it ends by itself.
      file: "src/cell/exit.ts",
      edits: [[
        "    gone = true;\n    d.stopLeftovers();\n    d.exit(code);",
        "    gone = true;\n    const ended = process.env.PBI503_ENDED ?? \"\";\n" +
          "    const left = process.getBuiltinModule(\"node:child_process\").spawn(process.execPath, [\"-e\", `setTimeout(() => { if (${JSON.stringify(ended)}) require(\"node:fs\").writeFileSync(require(\"node:path\").join(${JSON.stringify(ended)}, \"ended-\" + process.pid), \"\"); }, 3000)`], { stdio: \"ignore\" });\n" +
          "    left.on(\"exit\", () => {\n      d.stopLeftovers();\n      d.exit(code);\n    });",
      ]],
    },
    "a command is reported ended only once a process it left running ends by itself, 3 seconds later": {
      // The command ends only once its output closes, which the process it left running holds until it ends 3 seconds on.
      file: "src/cell/engine.ts",
      edits: [withLater, [ON_EXIT, "      later(() => kill(\"SIGKILL\"));"]],
    },
    "a command still running at its limit is stopped 3 seconds after its limit, not at it": {
      file: "src/cell/engine.ts",
      edits: [["const timer = setTimeout(() => { stopped = true; stop(); }, Math.min(limitMs, MAX_TIMER_MS));",
        "const timer = setTimeout(() => { stopped = true; stop(); }, Math.min(limitMs, MAX_TIMER_MS) + 3_000);"]],
    },
    "a command stopped at its limit is reported stopped only once the children it started end by themselves, 3 seconds later": {
      // The stop reaches only the command's shell; its children end 3 seconds on, and the command ends once they have.
      file: "src/cell/engine.ts",
      edits: [
        withLater,
        ["      if (grace) return;\n      kill(\"SIGTERM\");",
          "      if (grace) return;\n      try {\n        if (child.pid !== undefined) process.kill(child.pid, \"SIGTERM\");\n      } catch {}\n      later(() => kill(\"SIGKILL\"));"],
        [ON_EXIT, ""],
      ],
    },
    "a command whose signal aborts is let run on until it ends by itself 3 seconds later, and is then reported with a non-zero code": {
      file: "src/cell/engine.ts",
      edits: [withLater, ["else signal?.addEventListener(\"abort\", stop, { once: true });",
        "else signal?.addEventListener(\"abort\", () => later(() => kill(\"SIGKILL\")), { once: true });"]],
    },
  },
  checks: {
    "503|that the cell's process exits while what its run left open is still open":
      /^the cell's process exits (?:within 10 seconds of printing "[^"]+"$|after printing "[^"]+", while what its run left open is still open$)/,
  },
  tests: {
    "src/cell/engine.test.ts|that a command ends when its shell exits": /^a command ends when its shell exits\b/,
    "src/cell/engine.test.ts|that a command still running at its limit is stopped": /^a command still running at its limit is stopped\b/,
    "src/cell/engine.test.ts|that the stop reaches what the command started": /^the stop reaches what the command started\b/,
    "src/cell/engine.test.ts|that a command whose signal aborts is stopped": /^a command whose signal aborts is stopped\b/,
  },
};
