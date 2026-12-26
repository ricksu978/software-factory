// What the harness records of each scenario's memory, and the checks it makes as the scenario finishes (#661). The
// rules are src/bdd/memory.ts's and src/bdd/nested-runs.ts's.
//
// cucumber-js loads the support files in name order, before the step files, and runs Before hooks in the order they
// were defined and After hooks in the reverse. So this file's Before runs before every other Before hook, and its After
// after every other After hook: the test process's resident memory is read just before the scenario and just after it.
// The After hook:
// - ends the scenario's nested runs, killing any still running, which fails the scenario, naming each;
// - fails a scenario that started a nested run and grew the test process's resident memory by more than the harness's
//   threshold, naming the threshold, the increase and the scenario, where the run is held to its budget. On GitHub
//   Actions, unless the run is given a budget of its own, it writes the same to stderr and the scenario keeps its result
//   (growthVerdict in src/bdd/memory.ts). The other worker threads' scenarios grow the same process at the same time, so
//   the increase leaves out what their own isolates grew by over the scenario: each thread tells the others its
//   isolate's size every second, on a BroadcastChannel, with the time it measured it. This hook takes each thread's
//   first report measured at or after the scenario's start, and its last report, and counts the growth between them
//   (othersGrowth in src/bdd/memory.ts). A report measured before the start, however late it arrives, is never the
//   starting point, so memory a thread held before the start isn't taken away from the scenario's increase (#1317).
//   Before asks every other thread for its size at once, and each answers on its next turn of its event loop, so what a
//   thread takes just after the start is still in its growth. A thread whose event loop is blocked from the start until
//   after it takes memory answers late, and that memory is charged to the scenario;
// - writes what it recorded of the scenario to the run's directory, which `npm run bdd` names in RUN_MEMORY, for the
//   run's memory record.
import { After, Before } from "@cucumber/cucumber";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { BroadcastChannel, threadId } from "node:worker_threads";
import { grewTooMuch, growthVerdict, isolateBytes, othersGrowth, runMemoryDir, SCENARIO_LINES, type ScenarioLine } from "../../src/bdd/memory.ts";
import { beginScenario, endScenario } from "../../src/bdd/nested-runs.ts";

type Open = { id: string; name: string; startedAt: number; rssBeforeBytes: number; othersFrom: Map<number, number> };
let open: Open | undefined;

/** What each other worker thread last said its isolate holds, by thread id. */
const others = new Map<number, number>();
const channel = new BroadcastChannel("bdd-memory-isolates");
channel.onmessage = (e) => {
  const { thread, bytes, at, ask } = (e as MessageEvent<{ thread: number; bytes: number; at: number; ask?: boolean }>).data;
  if (ask) return tell();
  others.set(thread, bytes);
  if (open && at >= open.startedAt && !open.othersFrom.has(thread)) open.othersFrom.set(thread, bytes);
};
channel.unref();
const tell = () => channel.postMessage({ thread: threadId, bytes: isolateBytes(), at: Date.now() });
setInterval(tell, 1_000).unref();
tell();

function write(line: ScenarioLine): void {
  const dir = runMemoryDir(process.env);
  if (!dir) return;
  try {
    appendFileSync(join(dir, SCENARIO_LINES), `${JSON.stringify(line)}\n`);
  } catch {
    // The run's directory is gone, so the run has ended.
  }
}

Before(function ({ pickle, testCaseStartedId }) {
  open = { id: testCaseStartedId, name: pickle.name, startedAt: Date.now(), rssBeforeBytes: process.memoryUsage.rss(), othersFrom: new Map() };
  // Asks the other threads for their size now, so each one's starting point is measured one turn of its event loop after
  // the start, not up to a second later, which would leave out of othersGrowth what it took in that gap.
  channel.postMessage({ ask: true });
  beginScenario(pickle.name);
  write({ event: "start", id: open.id, name: open.name, startedAt: open.startedAt });
});

After({ timeout: 30_000 }, async function () {
  const o = open;
  open = undefined;
  const ended = await endScenario();
  if (!o) return;
  const rssAfterBytes = process.memoryUsage.rss();
  const othersGrowthBytes = othersGrowth(o.othersFrom, others);
  const finishedAt = Date.now();
  write({
    event: "finish",
    id: o.id,
    scenario: {
      name: o.name, startedAt: o.startedAt, finishedAt, rssBeforeBytes: o.rssBeforeBytes, rssAfterBytes,
      ...(othersGrowthBytes > 0 ? { othersGrowthBytes } : {}), nestedRuns: ended.nestedRuns,
    },
    oomKills: ended.oomKills,
  });
  const grew = ended.nestedRuns.length ? grewTooMuch(o.name, o.rssBeforeBytes, rssAfterBytes, undefined, othersGrowthBytes) : undefined;
  const verdict = growthVerdict(process.env, grew);
  if (verdict.report) process.stderr.write(`${verdict.report}\n`);
  const failures = [ended.failure, verdict.failure].filter(Boolean);
  if (failures.length) throw new Error(failures.join("\n"));
});
