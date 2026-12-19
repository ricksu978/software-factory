// Each cucumber-js worker says which thread it is, for `npm run bdd`'s watchdog (#649, src/bdd/watchdog.ts): it writes
// its worker id beside its thread id to the file the run names, so a blocked worker's stack, which Node's diagnostic
// report keys by thread id, is put beside the scenario that worker was running.
import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
import { ownWatchFile } from "../../src/bdd/watch-plugin.ts";

const file = ownWatchFile();
const worker = process.env.CUCUMBER_WORKER_ID;
if (file && worker !== undefined) appendFileSync(file, JSON.stringify({ thread: { workerId: worker, threadId } }) + "\n");
