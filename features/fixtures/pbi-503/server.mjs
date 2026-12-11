// PBI 503: a server a practice repo's command or a test run leaves running. It listens on a free port and never stops
// on its own. Its first argument is a directory it writes its pid to, so the scenario can stop it. --ignore-term makes
// it ignore SIGTERM; --chatter makes it write a line to its output every 200 ms.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [pids, ...flags] = process.argv.slice(2);
if (pids) writeFileSync(join(pids, `server-${process.pid}`), String(process.pid));
if (flags.includes("--ignore-term")) process.on("SIGTERM", () => {});
if (flags.includes("--chatter")) setInterval(() => process.stdout.write("still here\n"), 200);
createServer((_req, res) => res.end("ok")).listen(0, "127.0.0.1");
