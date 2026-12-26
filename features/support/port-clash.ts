// Starting a test step's server on a free port, and the "other program" PBI 1198's scenarios use to take that port in
// the gap between the pick and the listen (features/pbi-1198-server-start-steps-move-off-a-taken-port.feature).
//
// A step that starts a server picks a free port and then starts the server on it. In between, another program can
// take the port. startOnFreePort is the one way the named steps start their server: PBI 284's "the API starts from
// src/api/main.ts", PBI 223's orchestrator API and cell API services, PBI 224's orchestrator API, PBI 468's test's
// own BFF and PBI 829's practice scenarios' BFFs, whose child processes start through startChildOnFreePort. When the
// server's start fails because the port is taken (EADDRINUSE), it picks another free port and starts it there, 5 ports
// at most, and the step's message then says the port was in use. Any other failure fails at once with its own reason.
// No retry loop of its own: an in-process server moves through ScenarioPorts.listen (src/bdd/ports.ts), and a child
// process through startOnPort (src/bdd/start-on-port.ts), which reads a process's output only once all of it has
// arrived (PBI 511). A planned failure for another reason is the server's start failing, so those two decide whether
// to try another port.
//
// The scenario's plan, kept on its world, says which picks the other program takes and on which try a server fails
// for another reason. Each pick is recorded, so a scenario can count them. The other program is an HTTP server of the
// test's own on every address of the picked port. It records each request it gets and answers 503 with the header
// x-port-taker, so a request meant for the server that reaches it instead shows.
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { freePort, ScenarioPorts } from "../../src/bdd/ports.ts";
import { startOnPort } from "../../src/bdd/start-on-port.ts";
import { LEAST_LIMIT_MS } from "../../src/testing/wait.ts";
import { takeOwnPort } from "./own-port.ts";

export type ClashPlan = {
  /** How many of the server's first picks the other program takes, Infinity for every one. */
  take: number;
  /** The try (1 for the first port) on which the server fails for a reason other than a taken port. */
  failOnTry?: number;
};

export type PortClash = {
  /** The plan for each server, by its name in the scenario. */
  plans: Map<string, ClashPlan>;
  /** Every port picked for a server, in order. */
  picks: { server: string; instance: string; port: number; attempt: number }[];
  /** The ports the other program took. */
  taken: number[];
  takers: Server[];
  /** Every request the other program received. */
  received: { port: number; method: string; path: string }[];
  /** The ports each server started on, by its name. */
  started: Map<string, number[]>;
  /** The reason a planned failure gives. */
  reason: string;
  /** Whether the step under test ran, and what it failed with. */
  stepRan: boolean;
  stepError?: unknown;
};

export function portClash(world: object): PortClash {
  const w = world as { portClash?: PortClash };
  w.portClash ??= {
    plans: new Map(), picks: [], taken: [], takers: [], received: [], started: new Map(),
    reason: "its database refused the connection, as the test arranged",
    stepRan: false,
  };
  return w.portClash;
}

/** Whether the scenario planned anything for a server's port, so a step that starts one is under PBI 1198's test. */
export const clashPlanned = (world: object): boolean => !!(world as { portClash?: PortClash }).portClash?.plans.size;

/** Runs the step under test, keeping what it failed with for the scenario's Then steps rather than failing the When. */
export async function asStep(world: object, step: () => Promise<void>): Promise<void> {
  const c = portClash(world);
  c.stepRan = true;
  try {
    await step();
  } catch (e) {
    c.stepError = e;
  }
}

/** The other program's server, not yet listening: it records each request it gets and answers 503. */
function taker(c: PortClash, port: number): Server {
  return createServer((req, res) => {
    c.received.push({ port, method: req.method ?? "", path: req.url ?? "/" });
    req.resume();
    res.writeHead(503, { "content-type": "text/plain", "x-port-taker": "1" }).end("another program holds this port\n");
  });
}

/**
 * The other program: a server of the test's own that takes `port` on every address and records what reaches it. When
 * another worker's server has taken `port` already, it takes another free port instead (takeOwnPort, PBI 815), and
 * gives back the port it holds.
 */
export async function takePort(world: object, port: number): Promise<number> {
  const c = portClash(world);
  const { port: held, held: server } = await takeOwnPort(
    (p) =>
      new Promise<Server>((resolve, reject) => {
        const s = taker(c, p);
        s.once("error", reject);
        s.listen({ port: p, exclusive: true }, () => {
          s.off("error", reject);
          resolve(s);
        });
      }),
    { first: port },
  );
  c.takers.push(server);
  c.taken.push(held);
  return held;
}

/** Closes every server the other program opened. */
export async function releaseTaken(world: object): Promise<void> {
  const c = (world as { portClash?: PortClash }).portClash;
  if (!c) return;
  for (const s of c.takers) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
  c.takers = [];
}

/**
 * Does what the plan asks between the pick and the listen, records the pick, and gives back the port to offer the
 * server: the one the other program took when it takes one, which can differ from `port` when another worker's server
 * held that.
 */
async function picked(world: object, server: string, instance: string, port: number, attempt: number): Promise<number> {
  const c = portClash(world);
  const plan = c.plans.get(server);
  if (plan && attempt <= plan.take && plan.failOnTry !== attempt) port = await takePort(world, port);
  c.picks.push({ server, instance, port, attempt });
  return port;
}

/** The planned failure for `server`'s try `attempt` on `port`, when the plan has it fail for another reason there. */
function plannedFailure(world: object, server: string, attempt: number, port: number): string | undefined {
  const c = portClash(world);
  return c.plans.get(server)?.failOnTry === attempt ? `${server} couldn't start on port ${port}: ${c.reason}` : undefined;
}

/** The port for try `attempt` (1 for the first): `first` when the step picked it already, as apiPort does, else freePort's. */
const pickFor = (attempt: number, first: number | undefined) => (attempt === 1 && first !== undefined ? Promise.resolve(first) : freePort());

function recordStarted(world: object, server: string, port: number): void {
  const c = portClash(world);
  c.started.set(server, [...(c.started.get(server) ?? []), port]);
}

/**
 * Starts the in-process `server` with `start` on a free port: `first` when the step picked it already (as apiPort
 * does), else one freePort picks. When the port is taken, ScenarioPorts.listen starts it on another free port, 5 ports
 * at most, and rethrows the last EADDRINUSE when every one was taken. Answers what `start` answered and the port it
 * started on.
 */
export async function startOnFreePort<T>(
  world: object, server: string, start: (port: number) => Promise<T>, opts: { first?: number; instance?: string } = {},
): Promise<{ value: T; port: number }> {
  const instance = opts.instance ?? server;
  let attempt = 0;
  let port = 0;
  const ports = new ScenarioPorts(async () => {
    attempt++;
    return picked(world, server, instance, await pickFor(attempt, opts.first), attempt);
  });
  const value = await ports.listen(0, async (p) => {
    port = p;
    // The planned failure is the server's start failing, so ScenarioPorts.listen decides whether to try again.
    const failure = plannedFailure(world, server, attempt, p);
    if (failure !== undefined) throw new Error(failure);
    return start(p);
  });
  recordStarted(world, server, port);
  return { value, port };
}

/**
 * Starts `server` as the child process `spawn` starts on a free port, through startOnPort (src/bdd/start-on-port.ts):
 * it counts the server up once the process says "listening on port <port>", is still running and the port answers,
 * and moves to another free port when the process exits on EADDRINUSE, 5 ports at most. It reads the output of a
 * process that exited only after its "close" event, since the exit can arrive before the output that says why
 * (PBI 511). It waits LEAST_LIMIT_MS on each try, and as long for a process's output after it exits, as the steps'
 * waits for something real do (#1211).
 */
export async function startChildOnFreePort(
  world: object,
  server: string,
  spawn: (port: number) => ChildProcess,
  answers: (port: number) => Promise<boolean>,
  opts: { instance?: string } = {},
): Promise<{ value: ChildProcess; port: number }> {
  const instance = opts.instance ?? server;
  let attempt = 0;
  const { port, started } = await startOnPort({
    name: server === instance ? server : `${server} for ${instance}`,
    pick: async () => {
      attempt++;
      return picked(world, server, instance, await pickFor(attempt, undefined), attempt);
    },
    start: (port) => {
      // The planned failure is a process that exited for another reason, so startOnPort decides whether to try again.
      const failure = plannedFailure(world, server, attempt, port);
      if (failure !== undefined) {
        return { child: undefined as unknown as ChildProcess, output: () => failure, exited: () => true, outputComplete: () => true, listeningOn: () => undefined };
      }
      const child = spawn(port);
      let out = "";
      let exited = false;
      let closed = false;
      const seen = (b: Buffer) => {
        out += b.toString();
      };
      child.stdout?.on("data", seen);
      child.stderr?.on("data", seen);
      child.once("exit", () => {
        exited = true;
      });
      child.once("close", () => {
        closed = true;
      });
      return {
        child,
        output: () => out,
        exited: () => exited || child.exitCode !== null || child.signalCode !== null,
        outputComplete: () => closed,
        listeningOn: () => {
          const m = /listening on port (\d+)/.exec(out);
          return m ? Number(m[1]) : undefined;
        },
      };
    },
    answers,
    wait: LEAST_LIMIT_MS,
    drain: LEAST_LIMIT_MS,
  });
  recordStarted(world, server, port);
  return { value: started.child, port };
}

/** What the step under test failed with, or undefined when it passed or didn't run: PBI 284's API start keeps its own. */
export function stepFailure(world: object): unknown {
  const c = portClash(world);
  if (c.stepError !== undefined) return c.stepError;
  const api = (world as { pbi284?: { started: boolean; startError?: unknown } }).pbi284;
  return api?.started ? api.startError : undefined;
}

/** "the step passes" under PBI 1198's test: the step under test ran and didn't fail. */
export function clashStepPassed(world: object): void {
  const c = portClash(world);
  const api = (world as { pbi284?: { started: boolean } }).pbi284;
  if (!c.stepRan && !api?.started) throw new Error("the step under test didn't run");
  const e = stepFailure(world);
  if (e !== undefined) throw new Error(`the step failed: ${(e as Error)?.message ?? String(e)}`);
}
