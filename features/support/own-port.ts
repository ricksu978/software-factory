// A scenario's stand-in taking a port of its own (PBI 815), kept apart from features/steps/start-step.steps.ts so a
// support file can use it without loading a step file into every run. A nested run loads every support file, and
// PBI 681's nested runs load only the step files their feature needs.
import { freePort } from "../../src/bdd/ports.ts";

/** A scenario's own setup failed, as opposed to the step or hook the scenario tests (PBI 815). */
export class SetupError extends Error {
  override name = "SetupError";
}

/**
 * Takes a port of its own for a scenario's stand-in, the server a test starts to hold the port the program under test
 * is about to start on (PBI 815). A free port can be taken by another worker's server between its pick and the
 * stand-in's listen, so when `open` fails with EADDRINUSE the stand-in picks another free port and tries there, up to
 * `tries` ports, and gives back the port it holds. When it can't take any port, or `open` fails for another reason, it
 * throws a SetupError saying the scenario's setup failed.
 */
export async function takeOwnPort<T>(
  open: (port: number) => Promise<T>,
  o: { first?: number; picked?: (port: number) => Promise<void>; tries?: number } = {},
): Promise<{ port: number; held: T }> {
  const tries = o.tries ?? 5;
  const tried: string[] = [];
  for (let i = 0; i < tries; i++) {
    let port: number;
    try {
      port = i === 0 && o.first !== undefined ? o.first : await freePort();
    } catch (e) {
      throw new SetupError(`the scenario's setup failed: the stand-in couldn't take a port, since it found none to pick: ${(e as Error).message}`);
    }
    await o.picked?.(port);
    try {
      return { port, held: await open(port) };
    } catch (e) {
      tried.push(`${port} (${(e as Error).message})`);
      if ((e as { code?: unknown })?.code !== "EADDRINUSE") break;
    }
  }
  throw new SetupError(`the scenario's setup failed: the stand-in couldn't take a port; it tried ${tried.join(", ")}`);
}
