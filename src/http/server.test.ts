import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { startServer } from "./server.ts";

test("starting a server on a port already taken rejects with EADDRINUSE instead of ending the process", async () => {
  const held = createServer();
  await new Promise<void>((resolve) => held.listen(0, "127.0.0.1", () => resolve()));
  const port = (held.address() as { port: number }).port;
  await assert.rejects(startServer([], { port }), { code: "EADDRINUSE" });
  await new Promise((resolve) => held.close(resolve));
});

test("a server started on a free port answers", async () => {
  const server = await startServer([], { port: 0 });
  const port = (server.address() as { port: number }).port;
  const r = await fetch(`http://127.0.0.1:${port}/nothing`);
  assert.equal(r.status, 404);
  await new Promise((resolve) => server.close(resolve));
});
