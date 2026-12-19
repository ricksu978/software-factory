import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { processIdentity } from "./process-identity.ts";

test("the identity is the process id with its start time", () => {
  assert.match(processIdentity(), new RegExp(`^${process.pid}-\\d+$`));
});

test("every thread of the process has the same identity", async () => {
  const w = new Worker(
    `import { parentPort } from "node:worker_threads"; const { processIdentity } = await import(${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)}); parentPort.postMessage(processIdentity());`,
    { eval: true },
  );
  const theirs = await new Promise((resolve) => w.once("message", resolve));
  await w.terminate();
  assert.equal(theirs, processIdentity());
});

test("another process has an identity of its own", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import { processIdentity } from ${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)}; console.log(processIdentity());`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.stdout.trim(), processIdentity());
});
