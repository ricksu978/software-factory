// What the "keeps its port" scenarios share: PBI 418's for the BFF's start step and PBI 466's for the egress proxy's.
// Both record here how their start step ended, and the other programs their scenario started, so the Thens worded
// alike for both ("the start step passes", "the start step fails", "the other program received no call") are defined
// once.
// An "other program" is an HTTP server in this process that listens on every address of a port the start step picked.
// It records every call it gets and answers each one 200 with the header x-pbi-418-other, so a call it answered can't
// pass for the server's own, whatever that server would answer.
import { Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";

export const MARK = "x-pbi-418-other";

export type Other = { port: number; server: Server; calls: { method: string; path: string }[] };

export type StartStep = {
  /** How the start step ended: undefined while it hasn't run, null when it passed, the error when it failed. */
  start?: Error | null;
  others: Other[];
};

export function startStep(world: object): StartStep {
  const w = world as { startStep?: StartStep };
  w.startStep ??= { others: [] };
  return w.startStep;
}

/** Takes `port` with an HTTP server that records every call it gets. */
export async function takePort(s: StartStep, port: number): Promise<void> {
  const o: Other = { port, server: createServer(), calls: [] };
  o.server.on("request", (req, res) => {
    o.calls.push({ method: req.method ?? "", path: req.url ?? "" });
    req.resume();
    res.writeHead(200, { [MARK]: "1", "content-type": "application/json" }).end("{}");
  });
  const err = await new Promise<Error | null>((resolve) => {
    o.server.once("error", resolve);
    o.server.listen({ port, exclusive: true }, () => resolve(null));
  });
  assert.ok(!err, `the other program couldn't take port ${port}: ${err?.message}`);
  s.others.push(o);
}

/** Stops every other program the scenario started. */
export async function stopOthers(world: object): Promise<void> {
  const s = (world as { startStep?: StartStep }).startStep;
  for (const o of s?.others ?? []) {
    o.server.closeAllConnections();
    await new Promise<void>((resolve) => o.server.close(() => resolve()));
  }
}

export const takenPorts = (s: StartStep) => s.others.map((o) => o.port);

export function startResult(s: StartStep): Error | null {
  assert.ok(s.start !== undefined, "the start step never ran");
  return s.start;
}

export function startFailure(s: StartStep): Error {
  const e = startResult(s);
  assert.ok(e, "the start step passed");
  return e;
}

Then("the start step passes", function () {
  const e = startResult(startStep(this));
  assert.equal(e, null, `the start step failed: ${e?.message}`);
});

Then("the start step fails", function () {
  startFailure(startStep(this));
});

Then("the other program received no call", function () {
  const s = startStep(this);
  assert.ok(s.others.length > 0, "no other program took a port");
  const called = s.others.filter((o) => o.calls.length > 0).map((o) => `port ${o.port}: ${o.calls.map((x) => `${x.method} ${x.path}`).join(", ")}`);
  assert.deepEqual(called, [], "the other program received calls");
});
