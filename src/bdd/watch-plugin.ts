// A cucumber-js plugin that `npm run bdd` loads (src/bdd/run.ts) for its watchdog (#649, src/bdd/watchdog.ts): it
// appends the Cucumber Messages that say which scenario and step each worker is in, one JSON line each, to the file the
// run names in WATCH_FILE, as they happen. Only the cucumber-js process `npm run bdd` itself started writes there, so
// a cucumber-js a scenario starts, which inherits the setting, writes nothing to its outer run's file.
import { appendFileSync } from "node:fs";
import { WATCH_FILE, WATCH_PARENT } from "./watch-file.ts";

type Envelope = Record<string, unknown> & {
  pickle?: { id: string; name: string; uri: string; steps: { id: string; text: string }[] };
  testCase?: { id: string; pickleId: string; testSteps: { id: string; pickleStepId?: string }[] };
};
type Context = { on: (event: "message", handler: (e: Envelope) => void) => void };

/** The envelope cut down to what the watchdog reads, or null for one it doesn't. */
export function watched(e: Envelope): object | null {
  if (e.pickle) {
    const p = e.pickle;
    return { pickle: { id: p.id, name: p.name, uri: p.uri, steps: p.steps.map((s) => ({ id: s.id, text: s.text })) } };
  }
  if (e.testCase) {
    const t = e.testCase;
    return { testCase: { id: t.id, pickleId: t.pickleId, testSteps: t.testSteps.map((s) => ({ id: s.id, pickleStepId: s.pickleStepId })) } };
  }
  for (const k of ["testCaseStarted", "testStepStarted", "testCaseFinished"]) if (e[k]) return { [k]: e[k] };
  return null;
}

/** The file this process writes to: the run's, when the run that names it is this process's parent. */
export function ownWatchFile(env: NodeJS.ProcessEnv = process.env, ppid = process.ppid): string | null {
  const file = env[WATCH_FILE];
  return file && env[WATCH_PARENT] === String(ppid) ? file : null;
}

export default {
  type: "plugin",
  coordinator: ({ on }: Context) => {
    const file = ownWatchFile();
    if (!file) return;
    on("message", (e) => {
      const w = watched(e);
      if (w) appendFileSync(file, JSON.stringify(w) + "\n");
    });
  },
};
