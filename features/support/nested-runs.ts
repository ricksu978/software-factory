// How many of the suite's own scenarios may run a nested copy of the suite at once. PBI 283's, PBI 376's and PBI 419's
// steps each start cucumber-js over the whole suite, and every such run loads all the step files again, a few hundred
// MB each. With 4 workers each running one, beside the suite's own process, a cell's 4 GiB ran out, the kernel killed
// a process, and `npm run bdd` either never ended or died without a verdict. So a step takes one of NESTED_SLOTS slots
// for as long as its nested run lasts, and waits for one when they're all taken.
//
// cucumber-js runs its workers as threads of one process, each with its own module state, so the slots are
// directories under a temp directory of the process's own: making one with mkdir takes it, since only one mkdir of a
// path can succeed, and removing it gives it back. A nested run is another process, so its own nested runs, if any,
// count against its own slots, and a step never waits on a slot its own run holds.
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const NESTED_SLOTS = 2;
const SLOTS = join(tmpdir(), `bdd-nested-slots-${process.pid}`);

/** Runs `run` once one of the NESTED_SLOTS slots is free, holding it until `run` settles. */
export async function inNestedSlot<T>(run: () => Promise<T>): Promise<T> {
  mkdirSync(SLOTS, { recursive: true });
  for (;;) {
    for (let i = 0; i < NESTED_SLOTS; i++) {
      const slot = join(SLOTS, String(i));
      try {
        mkdirSync(slot);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      try {
        return await run();
      } finally {
        rmSync(slot, { recursive: true, force: true });
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}
