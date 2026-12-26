// #1251: starts the agent's command, `sleep <args>`, in a group of its own with the environment in PBI1251_CHILD_ENV,
// writes its pid to the file argv[2] names, and then blocks its own event loop, so it never reaps the command: once
// the command is killed, it stays a zombie until this holder ends. It ends itself after 10 minutes at most.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

// cucumber-js imports every .mjs under features/ when no --import is given, so this runs only as a script of its own.
if (import.meta.main) {
  const [pidFile, ...args] = process.argv.slice(2);
  const child = spawn("sleep", args, { detached: process.platform !== "win32", stdio: "ignore", env: JSON.parse(process.env.PBI1251_CHILD_ENV ?? "{}") });
  writeFileSync(pidFile, String(child.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600_000);
  process.exit(0);
}
