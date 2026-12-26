// #1251: turns the stand-in CLI that src/agent/own-group.test.ts writes, `cli.mjs`, into the one a scenario describes.
// The scenario loads it into the test run through NODE_OPTIONS. The SDK drops NODE_OPTIONS from the CLI's environment,
// so in the test's own process it changes `spawn` to load itself, with `--import`, into each `cli.mjs` it starts.
//
// PBI1251_MODE picks the stand-in:
//   - "today": the test's stand-in as it is.
//   - "unreaped": the agent's `sleep 300` is started by a holder process (holder.mjs) that never reaps it, so once the
//     cell kills it, it stays a zombie until the scenario ends the holder after the test run. The holder carries no
//     part of the cell's mark, so the cell doesn't kill it.
//   - "slow": the stand-in gets the agent's prompt 5 seconds after the SDK sends it, so it starts its command 5
//     seconds late. Control requests, such as the interrupt, still reach it at once.
//
// Each stand-in appends one JSON line per event to the file PBI1251_LOG names, with `test` the stand-in's PID file (one
// per test) and `at` the time in ms: { event: "spawn", pid, holder? } as it starts its `sleep`, and
// { event: "interrupt", how } as the cell first acts to stop it: an interrupt or stop_task control request, or its stdin
// closing, whichever comes first. A stand-in whose turn ended before the interrupt gets no interrupt request, only the rest. (It logs no
// SIGTERM: a listener would keep a stand-in that has none of its own from exiting on it.)
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

const MODE = process.env.PBI1251_MODE ?? "today";
const LOG = process.env.PBI1251_LOG;

const isCli = (a) => typeof a === "string" && a.endsWith("cli.mjs");

if (LOG && !isCli(process.argv[1])) {
  const require = createRequire(import.meta.url);
  const cp = require("node:child_process");
  const spawn = cp.spawn;
  cp.spawn = function (command, args, ...rest) {
    const at = Array.isArray(args) ? args.findIndex(isCli) : -1;
    if (at === -1) return spawn.call(this, command, args, ...rest);
    return spawn.call(this, command, [...args.slice(0, at), `--import=${import.meta.url}`, ...args.slice(at)], ...rest);
  };
  syncBuiltinESMExports();
}

if (LOG && isCli(process.argv[1])) {
  const require = createRequire(import.meta.url);
  const cp = require("node:child_process");
  const log = (entry) => appendFileSync(LOG, JSON.stringify({ ...entry, test: process.env.PID, at: Date.now() }) + "\n");
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  const spawn = cp.spawn;
  cp.spawn = function (command, args, options) {
    if (command !== "sleep") return spawn.apply(this, arguments);
    if (MODE !== "unreaped") {
      const child = spawn.apply(this, arguments);
      log({ event: "spawn", pid: child.pid });
      return child;
    }
    const pidFile = `${process.env.PID}.held`;
    const holder = spawn(process.execPath, [new URL("./holder.mjs", import.meta.url).pathname, pidFile, ...args], {
      detached: process.platform !== "win32", stdio: "ignore", env: { PATH: process.env.PATH, PBI1251_CHILD_ENV: JSON.stringify(options?.env ?? process.env) },
    });
    holder.unref();
    for (const by = Date.now() + 60_000; !existsSync(pidFile) || !readFileSync(pidFile, "utf8").trim(); pause(10)) {
      if (Date.now() > by) throw new Error("the holder never started the command");
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    log({ event: "spawn", pid, holder: holder.pid });
    return { pid, unref() {}, ref() {}, on() { return this; }, once() { return this; }, kill() { return true; } };
  };
  syncBuiltinESMExports();

  /** The control requests the cell sends a stand-in to stop it: to end its turn, or to stop a task it left. */
  const STOPS = ["interrupt", "stop_task"];
  const real = process.stdin;
  const delayed = new PassThrough();
  let closed = false;
  Object.defineProperty(process, "stdin", { value: delayed, configurable: true, writable: true });
  const lines = createInterface({ input: real });
  lines.on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { /* not ours to read */ }
    if (m?.type === "control_request" && STOPS.includes(m.request?.subtype)) log({ event: "interrupt", how: m.request.subtype });
    if (MODE === "slow" && m?.type === "user") setTimeout(() => { if (!closed) delayed.write(line + "\n"); }, 5000);
    else delayed.write(line + "\n");
  });
  lines.on("close", () => { log({ event: "interrupt", how: "stdin closed" }); closed = true; delayed.end(); });
}
