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
import type { Server as NetServer } from "node:net";
import { probe } from "../support/pbi-815-probe.ts";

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

import { SetupError, takeOwnPort } from "../support/own-port.ts";

export { SetupError, takeOwnPort };

/** An HTTP stand-in on `port` that records every call it gets, PBI 466's and PBI 418's other program. Not yet listening. */
export function httpOther(port: number): Other {
  const o: Other = { port, server: createServer(), calls: [] };
  o.server.on("request", (req, res) => {
    o.calls.push({ method: req.method ?? "", path: req.url ?? "" });
    req.resume();
    res.writeHead(200, { [MARK]: "1", "content-type": "application/json" }).end("{}");
  });
  return o;
}

/**
 * Takes a port with a stand-in that `make` builds for it, and gives back the port it took. It tries `port` first. When
 * another worker's server takes that port between its pick and the listen, it picks another free port and tries there
 * (PBI 815), so the caller must offer the program under test the port this gives back. When it can't take any port, it
 * throws a SetupError, which the step or hook under test passes on rather than counting as its own failure. PBI 466 and
 * PBI 418 pass httpOther; PBI 876 passes a TCP server that counts connections.
 */
export async function takePort<O extends { port: number; server: NetServer }>(
  owner: { others: O[] },
  port: number,
  make: (port: number) => O,
): Promise<number> {
  const standIn = owner.others.length;
  const { port: took, held } = await takeOwnPort(
    async (p) => {
      const o = make(p);
      await new Promise<void>((resolve, reject) => {
        o.server.once("error", reject);
        o.server.listen({ port: p, exclusive: true }, () => resolve());
      });
      return o;
    },
    { first: port, picked: (p) => probe.standInPicked(owner, standIn, p) },
  );
  owner.others.push(held);
  await probe.standInTook(owner, standIn, took);
  return took;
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
