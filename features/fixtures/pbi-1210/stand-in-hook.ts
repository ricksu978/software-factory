// #1210: the stand-in a nested run or a unit-test run of features/steps/pbi-1210.steps.ts is given. The step file starts
// that run with NODE_OPTIONS importing this module, so every Node process of the run, the cucumber-js workers or the
// test files' processes included, loads it before any code of the repo's.
//
// PBI1210_STAND_IN holds the stand-in as JSON: `{ "file": <absolute path>, "edits": [[<text>, <replacement>], ...],
// "more": [<a stand-in of another file>, ...] }`, `more` optional. The module registers a load hook that hands back each
// named file's source with each text put back by its replacement, and every other module as it is. A text the file
// doesn't hold throws as the file loads, so a stand-in that no longer fits the code it breaks fails the run loudly
// rather than leaving the code unbroken.
//
// A stand-in that holds an outcome back (@ac-2) calls `globalThis.__pbi1210Hold(release)` in its replacement: the hook
// calls `release` PBI1210_HOLD_MS of real time later, 20 seconds when unset, and then appends the hold, as
// `{"from":<epoch ms>,"to":<epoch ms>,"pid":<pid>}`, to the file PBI1210_HELD_LOG names, if it names one. That is how
// the step file tells the stand-in held the outcome back in each scenario.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

type StandIn = { file: string; edits: [string, string][]; more?: StandIn[] };

const HOLD_MS = Number(process.env.PBI1210_HOLD_MS ?? 20_000);

/** Calls `release` HOLD_MS of real time from now, never sooner, and logs the hold. */
function hold(release: () => void): void {
  const from = Date.now();
  const due = () => {
    const left = from + HOLD_MS - Date.now();
    if (left > 0) {
      setTimeout(due, left);
      return;
    }
    release();
    const log = process.env.PBI1210_HELD_LOG;
    if (log) appendFileSync(log, `${JSON.stringify({ from, to: Date.now(), pid: process.pid })}\n`);
  };
  setTimeout(due, HOLD_MS);
}

const raw = process.env.PBI1210_STAND_IN;
if (raw) {
  const first = JSON.parse(raw) as StandIn;
  const byUrl = new Map<string, StandIn>([first, ...(first.more ?? [])].map((s) => [pathToFileURL(s.file).href, s]));
  (globalThis as { __pbi1210Hold?: typeof hold }).__pbi1210Hold = hold;
  registerHooks({
    load(u, context, nextLoad) {
      const loaded = nextLoad(u, context);
      const standIn = byUrl.get(u);
      if (!standIn) return loaded;
      let source = String(loaded.source);
      for (const [text, replacement] of standIn.edits) {
        if (!source.includes(text)) throw new Error(`#1210's stand-in for ${standIn.file} doesn't fit it: no ${JSON.stringify(text)} in it`);
        source = source.replace(text, replacement);
      }
      return { ...loaded, source };
    },
  });
}
