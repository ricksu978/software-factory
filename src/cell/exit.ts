// PBI 503: how the cell's process ends once its claim does. Its outcome line is the last thing it prints, and then it
// exits at once, whatever its run left open in it: a timer, a server, a connection, the agent's Claude Code process,
// or a process a command started. The factory starts every cell with --rm, so Docker then removes its container.
import { inspect } from "node:util";
import { ClaimUnreported, stopLeftovers } from "./engine.ts";

export type ExitDeps = {
  /** Writes to stdout or stderr and calls back once the write has gone out. */
  write: (stream: "out" | "err", text: string, cb: () => void) => void;
  stopLeftovers: () => void;
  exit: (code: number) => void;
};

const real: ExitDeps = {
  write: (stream, text, cb) => {
    (stream === "out" ? process.stdout : process.stderr).write(text, () => cb());
  },
  stopLeftovers,
  exit: (code) => process.exit(code),
};

/** How long the cell waits for its last line to go out before it exits without it, so a stuck output can't hold it. */
export const FLUSH_MS = 2_000;

function leave(stream: "out" | "err", text: string, code: number, d: ExitDeps): void {
  let gone = false;
  const go = () => {
    if (gone) return;
    gone = true;
    d.stopLeftovers();
    d.exit(code);
  };
  setTimeout(go, FLUSH_MS).unref();
  d.write(stream, text, go);
}

/** Prints the claim's outcome, `done` or `waiting` or another, then stops what the run left running and exits 0. */
export function finish(outcome: string, d: ExitDeps = real): void {
  leave("out", `${outcome}\n`, 0, d);
}

/**
 * Prints why the cell failed, as console.error would, then stops what the run left running and exits 1, as a failed cell
 * always has. A claim whose end the cell API turned down (#806) isn't a crash: its refusals are logged already, so it
 * prints one line, without a stack trace.
 */
export function fail(e: unknown, d: ExitDeps = real): void {
  leave("err", e instanceof ClaimUnreported ? `${e.name}: ${e.message}\n` : `${inspect(e)}\n`, 1, d);
}

/** #1347: the worker's startup line for a cell whose process ends before its claim. */
export const CLAIM_UNENDED_LINE =
  "A cell whose process ends before its claim exits with an error that says the claim hadn't ended and names its stage, after stopping what its run left running (#1347)";

export type ClaimWatch = {
  /** The stage the claim is at now, by its id, such as `green`. */
  stage: (id: string) => void;
  /** The claim has ended, so `finish` or `fail` decides how the process exits. */
  ended: () => void;
};

/**
 * #1347: watches for the cell's process ending before its claim does. A claim that waits on something that never
 * settles, and that holds nothing open, lets the event loop empty, and Node would then exit 0 in silence. Node emits
 * `beforeExit` at that point, never after `process.exit`, so a claim that ended normally never sees it. The cell then
 * says on its error output that the claim hadn't ended and at which stage, stops what its run left running, and exits 1.
 */
export function watchClaim(d: ExitDeps & { onBeforeExit: (fn: () => void) => void } = { ...real, onBeforeExit: (fn) => void process.once("beforeExit", fn) }): ClaimWatch {
  let stage: string | null = null;
  let over = false;
  d.onBeforeExit(() => {
    if (over) return;
    over = true;
    const at = stage === null ? "before any stage had started" : `at its ${stage} stage`;
    leave("err", `The cell's claim hadn't ended ${at}: its process was about to end with nothing left to keep it running, so the cell exits with an error.\n`, 1, d);
  });
  return {
    stage: (id) => { stage = id; },
    ended: () => { over = true; },
  };
}
