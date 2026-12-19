// The watchdog `npm run bdd` keeps over its cucumber-js run (#649). Before it, a run whose workers had all blocked
// produced no more output and stayed blocked until the cell's command timeout killed it, with nothing to say what it
// was waiting on.
//
// The run has an idle window, BDD_IDLE_SECONDS seconds, DEFAULT_IDLE_SECONDS when unset or empty. Each time cucumber-js
// writes to stdout or stderr, or a scenario finishes, the window starts again. Once it passes with neither, the runner
// (src/bdd/run.ts) says the run was stopped and why, names each worker that was running a scenario, with the scenario,
// the step it was in and its thread's JavaScript stack, then kills cucumber-js and every process under it, and exits
// non-zero. A run whose workers keep printing or finishing scenarios is never stopped, however long it takes.
//
// Where what it says comes from:
// - Which scenario and step each worker is in: src/bdd/watch-plugin.ts, a plugin the run loads into cucumber-js, writes
//   the Cucumber Messages that say so, as they happen, to a file of the run's own, and Progress reads them.
// - Each worker thread's stack: cucumber-js runs with Node's --report-on-signal, so on SIGUSR2 it writes a diagnostic
//   report. That report holds the JavaScript stack of every worker thread, even one blocked for good in Atomics.wait or
//   a lock, since Node interrupts each thread to take it. workerStacks reads them by thread id.
// - Which thread is which worker: features/support/watch-threads.ts, which each worker loads, writes its cucumber worker
//   id beside its thread id to the same file. cucumber-js starts its workers in order, so worker n is thread n + 1 when
//   that line is missing.

import type { ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { running as alive } from "./scenario-processes.ts";

/** The idle window setting, in whole seconds. */
export const IDLE_SETTING = "BDD_IDLE_SECONDS";
/**
 * Ten minutes: far inside the 40 minutes a cell gives the command, and well past the longest the suite goes quiet when
 * nothing is wrong. Loading the suite prints nothing, and took nearly 2 minutes on a loaded machine, and a step that
 * runs a nested copy of the suite may wait several minutes on it, printing nothing, while the other worker is idle.
 */
export const DEFAULT_IDLE_SECONDS = 600;
/** The exit status of a run the watchdog stopped, as timeout(1) gives one it stopped. */
export const STOPPED_EXIT = 124;
/** What a stopped run's output says, before the seconds. Tests look for it to tell a stopped run. */
export const STOP_LINE = "stopped the run because no worker produced output and no scenario finished for";

/** The idle window `env` sets, or the refusal when it sets one that isn't a whole number of seconds above zero. */
export function idleWindow(env: NodeJS.ProcessEnv): { seconds: number } | { error: string } {
  const raw = env[IDLE_SETTING]?.trim();
  if (raw === undefined || raw === "") return { seconds: DEFAULT_IDLE_SECONDS };
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    return { error: `${IDLE_SETTING} is ${JSON.stringify(env[IDLE_SETTING])}: the idle window must be a whole number of seconds above zero. Set it to one, such as 600, or leave it unset for ${DEFAULT_IDLE_SECONDS}.` };
  }
  return { seconds: Number(raw) };
}

/** When the run last showed it was alive, and whether a whole window has passed since. */
export class IdleClock {
  private last: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  constructor(windowMs: number, now: () => number = Date.now) {
    this.windowMs = windowMs;
    this.now = now;
    this.last = now();
  }

  activity(): void {
    this.last = this.now();
  }

  idle(): boolean {
    return this.now() - this.last >= this.windowMs;
  }
}

/** A worker running a scenario: its cucumber worker id, the scenario, and the step it's in, null while in a hook. */
export type Running = { workerId: string; scenario: string; uri: string; step: { index: number; of: number; text: string } | null };

type Pickle = { id: string; name: string; uri: string; steps: { id: string; text: string }[] };
type TestCase = { id: string; pickleId: string; testSteps: { id: string; pickleStepId?: string }[] };
/** The Cucumber Messages Progress reads; any other envelope is passed over. */
export type Envelope = {
  pickle?: Pickle;
  testCase?: TestCase;
  testCaseStarted?: { id: string; testCaseId: string; workerId?: string };
  testStepStarted?: { testCaseStartedId: string; testStepId: string };
  testCaseFinished?: { testCaseStartedId: string };
};

/** Which scenario, and which step of it, each worker is in, from the run's Cucumber Messages as they come. */
export class Progress {
  private readonly pickles = new Map<string, Pickle>();
  private readonly cases = new Map<string, TestCase>();
  /** The scenarios started and not yet finished, by testCaseStarted id. */
  private readonly started = new Map<string, { workerId: string; testCaseId: string; testStepId?: string }>();

  /** Reads one envelope, and gives whether it was a scenario finishing. */
  add(e: Envelope): boolean {
    if (e.pickle) this.pickles.set(e.pickle.id, e.pickle);
    if (e.testCase) this.cases.set(e.testCase.id, e.testCase);
    if (e.testCaseStarted) this.started.set(e.testCaseStarted.id, { workerId: e.testCaseStarted.workerId ?? "0", testCaseId: e.testCaseStarted.testCaseId });
    if (e.testStepStarted) {
      const s = this.started.get(e.testStepStarted.testCaseStartedId);
      if (s) s.testStepId = e.testStepStarted.testStepId;
    }
    if (e.testCaseFinished) {
      this.started.delete(e.testCaseFinished.testCaseStartedId);
      return true;
    }
    return false;
  }

  /** Each worker that is running a scenario now, in the order they started it. */
  running(): Running[] {
    return [...this.started.values()].map((s) => {
      const tc = this.cases.get(s.testCaseId);
      const pickle = tc ? this.pickles.get(tc.pickleId) : undefined;
      const pickleStepId = tc?.testSteps.find((t) => t.id === s.testStepId)?.pickleStepId;
      const index = pickle && pickleStepId ? pickle.steps.findIndex((p) => p.id === pickleStepId) : -1;
      return {
        workerId: s.workerId,
        scenario: pickle?.name ?? `(test case ${s.testCaseId})`,
        uri: pickle?.uri ?? "",
        step: index >= 0 ? { index: index + 1, of: pickle!.steps.length, text: pickle!.steps[index]!.text } : null,
      };
    });
  }
}

type Report = { workers?: { header?: { threadId?: number }; javascriptStack?: { stack?: string[] } }[] };

/** Each worker thread's JavaScript stack in a Node diagnostic report, by thread id. */
export function workerStacks(report: unknown): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const w of (report as Report)?.workers ?? []) {
    const id = w.header?.threadId;
    if (typeof id === "number") out.set(id, w.javascriptStack?.stack ?? []);
  }
  return out;
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/**
 * What a stopped run says: why it was stopped, then, for each worker running a scenario, a section that starts
 * "blocked worker <id>" and names the scenario, the step it was in and its thread's stack. `threads` gives each
 * worker's thread id; a worker missing from it is taken to be thread id + 1.
 */
export function stopReport(o: { seconds: number; running: Running[]; stacks: Map<number, string[]>; threads: Map<string, number>; why?: string }): string {
  const lines = [`npm run bdd: ${STOP_LINE} ${o.seconds} seconds.`];
  if (o.running.length === 0) {
    lines.push("npm run bdd: no worker was running a scenario, so the run was blocked before, between or after its scenarios.");
  }
  for (const r of o.running) {
    lines.push("", `blocked worker ${r.workerId}: running "${r.scenario}"${r.uri ? ` (${r.uri})` : ""}`);
    lines.push(r.step ? `  in step ${r.step.index} of ${r.step.of} (its ${ORDINALS[r.step.index - 1] ?? `${r.step.index}th`} step): "${r.step.text}"` : "  in a hook, before or after its steps");
    const thread = o.threads.get(r.workerId) ?? Number(r.workerId) + 1;
    const stack = o.stacks.get(thread);
    if (stack && stack.length > 0) {
      lines.push(`  its thread (${thread}) was waiting here:`);
      for (const f of stack) lines.push(`    ${f}`);
    } else {
      lines.push(`  no stack could be taken from its thread (${thread})${o.why ? `: ${o.why}` : ""}`);
    }
  }
  return lines.join("\n") + "\n";
}

/** The lines appended to a file since the last call, each whole: a line not yet ended waits for its end. */
export class FileTail {
  private offset = 0;
  private rest = "";
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  lines(): string[] {
    let fd: number;
    try {
      fd = openSync(this.file, "r");
    } catch {
      return [];
    }
    const chunks: Buffer[] = [];
    try {
      const buf = Buffer.alloc(1 << 16);
      for (let n = readSync(fd, buf, 0, buf.length, this.offset); n > 0; n = readSync(fd, buf, 0, buf.length, this.offset)) {
        chunks.push(Buffer.from(buf.subarray(0, n)));
        this.offset += n;
      }
    } finally {
      closeSync(fd);
    }
    const parts = (this.rest + Buffer.concat(chunks).toString("utf8")).split("\n");
    this.rest = parts.pop() ?? "";
    return parts.filter((l) => l.trim());
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends `child`, a node started with --report-on-signal --report-signal=SIGUSR2 --report-directory=`dir`, the signal,
 * and gives the diagnostic report it writes into `dir`, or why there is none within `waitMs`.
 */
export async function takeReport(child: ChildProcess, dir: string, waitMs = 10_000): Promise<{ report?: unknown; why?: string }> {
  rmSync(dir, { recursive: true, force: true });
  // Node writes its report into a directory that is there, and makes none.
  mkdirSync(dir, { recursive: true });
  if (!child.kill("SIGUSR2")) return { why: "cucumber-js couldn't be sent the signal that asks it for a diagnostic report" };
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    await sleep(100);
    for (const name of readdirSync(dir)) {
      try {
        return { report: JSON.parse(readFileSync(join(dir, name), "utf8")) };
      } catch {
        // still being written
      }
    }
  }
  return { why: `cucumber-js wrote no diagnostic report within ${waitMs / 1000} seconds` };
}

/** The running processes under `pid`, from /proc, each before its own children. */
export function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  let names: string[];
  try {
    names = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return [];
  }
  for (const n of names) {
    try {
      const stat = readFileSync(`/proc/${n}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(n)]);
    } catch {
      // gone
    }
  }
  const out: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    for (const c of children.get(queue.shift()!) ?? []) {
      if (!alive(c)) continue;
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}
