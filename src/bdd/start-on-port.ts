// Starting a server a scenario runs as a child process on a free port (PBI 418). Between a step picking a free port
// and the server binding it, another worker's server can take the port. Then the server exits on EADDRINUSE, and a
// step that only waited for an answer on the port would take the other server's answer for its own. startOnPort
// counts the server as up only when the process it started says it listens on the port it was given, is still
// running, and the port answers. When the process exits because the port is taken, it picks another port and starts
// the server there. When it exits for any other reason, it fails with the process's output. A process's exit and its
// output reach startOnPort separately, and the exit can arrive first, so startOnPort reads the output of a process that
// exited only once all of it has arrived (PBI 511).

/** What startOnPort needs to see of a process it started. */
export type Started = {
  /** Everything the process has written to stdout and stderr so far. */
  output(): string;
  exited(): boolean;
  /**
   * Whether all of the process's output has arrived, which is only after it has exited (PBI 511). A process's exit and
   * its output reach startOnPort separately, and the exit can arrive first, so output() read on the exit alone can be
   * empty or cut short. A child process's "close" event says so.
   */
  outputComplete(): boolean;
  /** The port the process has said it listens on, or undefined while it hasn't said. */
  listeningOn(): number | undefined;
};

export type StartOnPortOptions<S extends Started> = {
  /** What the failures call the server, such as "the BFF". */
  name: string;
  /** Picks the port for the next try. */
  pick: () => Promise<number>;
  /** Starts the server on `port`. */
  start: (port: number) => S;
  /** Whether anything answers on `port`. */
  answers: (port: number) => Promise<boolean>;
  /** How many ports to try before giving up. 5 unless set. */
  tries?: number;
  /** How long, in milliseconds, to wait on one try for the server to come up. 30 seconds unless set. */
  wait?: number;
  /** How often, in milliseconds, to look. 100 unless set. */
  poll?: number;
  /**
   * How long, in milliseconds, to wait after the process exits for the rest of its output, should it never say all of
   * it has arrived. 10 seconds unless set.
   */
  drain?: number;
};

/** Whether a process's output says it exited because its port was taken. */
export const portTaken = (output: string): boolean => /EADDRINUSE/.test(output);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the server, moving to another picked port each time its port is taken, and gives back where it's up. */
export async function startOnPort<S extends Started>(o: StartOnPortOptions<S>): Promise<{ port: number; started: S }> {
  const tries = o.tries ?? 5;
  const wait = o.wait ?? 30_000;
  const poll = o.poll ?? 100;
  const drain = o.drain ?? 10_000;
  const taken: number[] = [];
  for (let i = 0; i < tries; i++) {
    const port = await o.pick();
    const started = o.start(port);
    const end = Date.now() + wait;
    for (;;) {
      if (started.exited()) break;
      if (started.listeningOn() === port && (await o.answers(port)) && !started.exited()) return { port, started };
      if (Date.now() >= end) {
        throw new Error(`${o.name} never answered on port ${port} after ${wait / 1000} seconds: ${started.output()}`);
      }
      await sleep(poll);
    }
    // The exit can arrive before the output that says why, so wait for the rest of it, unless it already says the port
    // is taken.
    const drained = Date.now() + drain;
    while (!started.outputComplete() && !portTaken(started.output()) && Date.now() < drained) await sleep(poll);
    if (!portTaken(started.output())) throw new Error(`${o.name} exited before it answered: ${started.output()}`);
    taken.push(port);
  }
  throw new Error(`${o.name} found every port it tried taken, each one in use (EADDRINUSE): ${taken.join(", ")}`);
}
