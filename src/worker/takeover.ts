// The worker's takeover log (PBI 435). A standby that takes over logs one line, with the time on its own clock, for
// each step of the takeover: the retry that found the worker lock free, the take, and the launch of a cell. A takeover
// that hasn't launched a cell 30 seconds after the lock loss, while an item is queued, logs the last step it reached,
// so a run that failed shows where the standby stopped.
//
// The standby can't see the moment the holder's session ended. It sees the holder at each try for the lock, so it
// counts the 30 seconds from the last time it saw the old holder still holding the lock. The lock loss came after
// that, so the line comes no later than 30 seconds after the loss, but it can come up to one retry earlier. The line
// says the time it counts from, so a reader can tell how far before the loss that was.
import type { Clock } from "../clock.ts";

/** How long after the lock loss a takeover should have launched a cell for a queued item. */
export const TAKEOVER_DEADLINE_MS = 30_000;

export type TakeoverDeps = {
  clock: Clock;
  log: Pick<Console, "log" | "error">;
  /** Whether an item is queued, read at the deadline. A takeover with nothing to launch has nothing to report. */
  queued: () => Promise<boolean>;
};

export type TakeoverWatch = {
  /**
   * The standby tried for the lock and found that the session `pid` holds it, or none when `pid` is null. A holder
   * other than the one it saw first means the old holder lost the lock, and another session took it.
   */
  held(pid: number | null): void;
  /** The standby retried the lock and found it free. */
  retriedFree(): void;
  /** The worker took the lock. */
  took(): void;
  /** The worker launched the cell for item `itemId`. */
  launched(itemId: string): void;
  /** Clears the deadline, as the worker stops. */
  stop(): void;
};

export function takeoverWatch(d: TakeoverDeps): TakeoverWatch {
  const at = () => d.clock.now().toISOString();
  /** The session the standby first saw holding the lock, and when it last saw that session still holding it. */
  let holder: number | undefined;
  let lastSeen: number | undefined;
  let lost = false;
  let step: "retrying" | "taking" | "launched" = "retrying";
  let timer: unknown;
  /** The time the deadline counts from, the last time the standby saw the old holder, if it saw it at all. */
  let from: number | undefined;

  /** The old holder lost the lock: the deadline starts from when the standby last saw it holding the lock. */
  const loss = () => {
    if (lost) return;
    lost = true;
    from = lastSeen;
    const start = lastSeen ?? d.clock.now().getTime();
    timer = d.clock.setTimeout(deadline, Math.max(start + TAKEOVER_DEADLINE_MS - d.clock.now().getTime(), 0));
  };
  const deadline = async () => {
    timer = undefined;
    if (step === "launched") return;
    let queued: boolean;
    try {
      queued = await d.queued();
    } catch (e) {
      d.log.error("The worker couldn't read whether an item is queued, 30 seconds after the lock loss:", e);
      return;
    }
    if (!queued || (step as string) === "launched") return;
    const since = from === undefined ? "" : `, counted from ${new Date(from).toISOString()}, when it last saw the old holder holding the lock`;
    d.log.log(`The worker hasn't launched a cell 30 seconds after the lock loss${since}, at ${at()}: `
      + `the last step it reached was ${step} the worker lock.`);
  };

  return {
    held(pid) {
      if (lost) return;
      holder ??= pid ?? undefined;
      if (pid !== null && pid === holder) lastSeen = d.clock.now().getTime();
      else loss();
    },
    retriedFree() {
      loss();
      d.log.log(`The worker retried the worker lock at ${at()} and found it free.`);
    },
    took() {
      if (step === "retrying") step = "taking";
      d.log.log(`The worker took the worker lock at ${at()}, so it starts work.`);
    },
    launched(itemId) {
      step = "launched";
      d.clock.clearTimeout(timer);
      timer = undefined;
      d.log.log(`The worker launched the cell for item ${itemId} at ${at()}.`);
    },
    stop() {
      d.clock.clearTimeout(timer);
      timer = undefined;
    },
  };
}
