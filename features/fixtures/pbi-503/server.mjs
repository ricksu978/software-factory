// PBI 503: a server a practice repo's command or a test run leaves running. It listens on a free port and never stops
// on its own. Its first argument is a directory it writes its pid to, so the scenario can stop it. --ignore-term makes
// it ignore SIGTERM; --chatter makes it write a line to its output every 200 ms, until that output is gone. Should it
// ever end by itself, it notes so in PBI503_ENDED, a directory the scenario reads once the cell has exited (#1210);
// stopped by a signal, it notes nothing.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [pids, ...flags] = process.argv.slice(2);
if (pids) writeFileSync(join(pids, `server-${process.pid}`), String(process.pid));
const ended = process.env.PBI503_ENDED;
if (ended) process.on("exit", () => writeFileSync(join(ended, `ended-server-${process.pid}`), ""));
if (flags.includes("--ignore-term")) process.on("SIGTERM", () => {});
if (flags.includes("--chatter")) {
  const chatter = setInterval(() => process.stdout.write("still here\n"), 200);
  // Once the cell lets the command's output go, a write fails with EPIPE. The server stops writing and keeps running, so
  // the scenario's check doesn't depend on whether the cell exits before the next write (#1210).
  process.stdout.on("error", () => clearInterval(chatter));
}
createServer((_req, res) => res.end("ok")).listen(0, "127.0.0.1");
