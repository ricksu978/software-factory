// `npm run bdd:repeat -- --times <n> --name "<scenario name>"` (PBI 376) runs one scenario n times back to back, to
// prove it steady. It exits 0 only when every run passes, and names each run that failed with that run's output.
// Each run is its own cucumber-js process, run as `npm run bdd` runs it, so each starts its own test database and
// nothing one run leaves in memory reaches the next.
//
// Each run lists the processes its scenario starts, such as a BFF, in a directory of its own named in RUN_PROCESSES, as
// `npm run bdd` does (#468), and once its cucumber-js has ended, however it ended, a kill included, the processes
// still listed are killed and gone before the next run starts (#721). So a run doesn't find a BFF of the one before it
// running, or its port taken, except in the cases that follow. The wait for a killed process ends after KILL_MS, 10
// seconds: a run that leaves one running by then fails, naming it, and the next run still starts. A listed process the
// sweep skips, or leaves running because its start time can't be read, is named on stderr with the reason.
//
// A process that outlives its cucumber-js may hold its output open, so the sweep doesn't wait for that output to end: it
// starts once cucumber-js has exited and its output has ended or had a second to (src/bdd/drained.ts).
//
// Each run, and the dry run that counts the scenarios, loads from features/steps only the step files the scenario needs
// (#681, src/bdd/step-files.ts), not the few hundred others, so a run starts in a fraction of the time.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drained } from "./drained.ts";
import { endRunProcesses, type ProcessReader, RUN_PROCESSES } from "./scenario-processes.ts";
import { stepFilesFor } from "./step-files.ts";

export type RepeatArgs = { times: number; name: string };
export type RunResult = { passed: boolean; output: string };

const COUNT_ERROR = "The run count must be a whole number above zero: pass it as --times <n>.";

/** Reads `--times <n> --name "<scenario name>"`, either order, `--flag=value` too. */
export function parseRepeatArgs(argv: string[]): RepeatArgs | { error: string } {
  const values: Record<string, string | undefined> = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(times|name)(?:=(.*))?$/s.exec(argv[i]);
    if (!m) return { error: `bdd:repeat takes --times <n> and --name "<scenario name>", not ${argv[i]}.` };
    values[m[1]] = m[2] ?? argv[++i];
  }
  const times = values.times;
  if (times === undefined || !/^\d+$/.test(times) || Number(times) < 1) return { error: COUNT_ERROR };
  if (!values.name) return { error: 'bdd:repeat needs the scenario\'s name: pass it as --name "<scenario name>".' };
  return { times: Number(times), name: values.name };
}

/** A cucumber-js --name pattern that matches `name` exactly, so a scenario whose name merely contains it doesn't run. */
export function exactName(name: string): string {
  return `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

/**
 * The start of a line a run prints for its report (PBI 571). A passed run's output isn't printed, so its notes are said
 * under its line, the prefix dropped. A failed run's notes are in the output printed with it.
 */
export const NOTE = "bdd:repeat note: ";

/**
 * The notes in a run's output, in order, each without its prefix. A note can follow other output on its line, as
 * cucumber-js's progress dots, which end no line.
 */
export function notes(output: string): string[] {
  return output.split("\n").filter((l) => l.includes(NOTE)).map((l) => l.slice(l.indexOf(NOTE) + NOTE.length).trimEnd());
}

const list = (ns: number[]) => (ns.length === 1 ? String(ns[0]) : `${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`);

/**
 * Runs `run` for runs 1 to `times`, one after another, each whatever the last one did. A failed run is named as
 * "run <i> of <n> failed" with its output, a passed one with its notes. The last line says how many passed. True only when every run passed.
 */
export async function repeat(times: number, run: (i: number) => Promise<RunResult>, say: (line: string) => void): Promise<boolean> {
  const failed: number[] = [];
  for (let i = 1; i <= times; i++) {
    const started = Date.now();
    const r = await run(i);
    const took = `${((Date.now() - started) / 1000).toFixed(1)}s`;
    if (r.passed) {
      say(`run ${i} of ${times} passed (${took})`);
      for (const n of notes(r.output)) say(n);
      continue;
    }
    failed.push(i);
    say(`run ${i} of ${times} failed (${took}). Its output:`);
    say(r.output.trimEnd());
    say(`(end of run ${i}'s output)`);
  }
  const passed = times - failed.length;
  say(`${passed} of ${times} runs passed.${failed.length ? ` Run${failed.length > 1 ? "s" : ""} ${list(failed)} failed.` : ""}`);
  return failed.length === 0;
}

/** Where and how cucumber-js runs, and the step files it loads: every one under features/steps when `steps` is unset. */
export type Cucumber = { cwd: string; env: NodeJS.ProcessEnv; bin: string; steps?: string[] };

const ALL_STEPS = "features/steps/**/*.ts";

/**
 * The step files under `cwd`'s features/steps the scenarios named `name` need, or every one when the features can't be
 * read or no file is needed, so cucumber-js still has a file to load.
 */
export function stepsFor(cwd: string, name: string): string[] {
  try {
    const files = stepFilesFor({ cwd, paths: [], args: ["--name", exactName(name)] });
    return files.length ? files : [ALL_STEPS];
  } catch {
    return [ALL_STEPS];
  }
}

/**
 * Runs cucumber-js with the step definitions `c` names and `args`, and gives back its exit code and its output. It
 * settles `until` cucumber-js has exited and its output has drained, or its output has closed, however long that takes.
 * A run of a scenario takes "exit", as a process it left running may hold the output open until the sweep kills it.
 * The dry run starts no such process and needs the whole report, so it takes "close".
 */
function cucumber(c: Cucumber, args: string[], until: "exit" | "close"): Promise<{ code: number | null; output: string }> {
  const imports = (c.steps ?? [ALL_STEPS]).flatMap((f) => ["--import", f]);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [c.bin, ...imports, ...args], { cwd: c.cwd, env: c.env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => out.push(b));
    child.on("error", reject);
    child.on(until, (code: number | null) => {
      const settle = () => resolve({ code, output: Buffer.concat(out).toString() });
      if (until === "close") settle();
      else drained(child).then(settle, reject);
    });
  });
}

/** How many scenarios, an outline's examples each counted, have exactly this name. A dry run, so nothing runs. The report holds a pickle for every scenario parsed, but a test case only for each one the name selects. */
export async function countScenarios(c: Cucumber, name: string): Promise<number> {
  const r = await cucumber(c, ["--dry-run", "--name", exactName(name), "--format", "message"], "close");
  if (r.code !== 0) throw new Error(`cucumber-js couldn't list the scenarios:\n${r.output}`);
  return r.output.split("\n").filter((line) => line.startsWith('{"testCase":')).length;
}

/**
 * The arguments of one run. --force-exit ends the process once cucumber-js has run every hook and reported, so a run
 * doesn't sit out the 10 seconds an idle pg pool client keeps the event loop alive. Over the 15 inner runs PBI 376's
 * scenarios make, that wait alone would cost two and a half minutes of the 15 a cell gives `npm run bdd`.
 */
export function runArgs(name: string): string[] {
  return ["--name", exactName(name), "--force-exit"];
}

/**
 * Runs `fn` with `env` naming a directory of its own in RUN_PROCESSES, where the processes its scenarios start are
 * listed. Once `fn` has settled, however it settled, kills every process still listed and waits until each is gone, up to
 * `waitMs`, or KILL_MS when unset.
 * Gives `fn`'s value and the process ids of any still running when it gave up on them. Writes to `write`, stderr when
 * unset, why it skipped each listed process and which it left running because their start time couldn't be read.
 */
export async function sweepingRun<T>(
  env: NodeJS.ProcessEnv,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
  o: { waitMs?: number; reader?: ProcessReader; write?: (text: string) => void } = {},
): Promise<{ value: T; left: number[] }> {
  const write = o.write ?? ((text: string) => void process.stderr.write(text));
  const listed = mkdtempSync(join(tmpdir(), "bdd-repeat-processes-"));
  const ran = await fn({ ...env, [RUN_PROCESSES]: listed }).then((value) => ({ value }), (error: unknown) => ({ error }));
  const { left, unread } = await endRunProcesses(listed, { waitMs: o.waitMs, reader: o.reader, log: (line) => write(`bdd:repeat: ${line}`) });
  for (const pid of unread) write(`bdd:repeat: left process ${pid} running, as its start time couldn't be read to tell it's the one the run started\n`);
  if ("error" in ran) throw ran.error;
  return { value: ran.value, left };
}

/**
 * What a run came to, from cucumber-js's exit code and output and the processes the sweep gave up on. It passes when
 * cucumber-js exits 0 and nothing it started is `left` running, as `npm run bdd` fails when it leaves a BFF (#1180).
 */
export function runResult(r: { code: number | null; output: string }, left: number[]): RunResult {
  if (left.length === 0) return { passed: r.code === 0, output: r.output };
  return { passed: false, output: `${r.output}\nbdd:repeat: processes ${left.join(", ")} the run started were still running when it gave up on them\n` };
}

/** One run of the scenario, and the sweep of the processes it started, which waits up to `waitMs` for them to go, or KILL_MS when unset. */
export async function runScenario(c: Cucumber, name: string, o: { waitMs?: number } = {}): Promise<RunResult> {
  const { value, left } = await sweepingRun(c.env, (env) => cucumber({ ...c, env }, runArgs(name), "exit"), { waitMs: o.waitMs });
  return runResult(value, left);
}

/** The script: exits 0 only when the scenario exists and every run of it passed. */
export async function main(argv: string[], repo: string, env: NodeJS.ProcessEnv): Promise<number> {
  const args = parseRepeatArgs(argv);
  if ("error" in args) {
    console.error(args.error);
    return 2;
  }
  // BDD_REPEAT_CWD runs the scenarios of another cucumber project, as PBI 376's own scenarios do with practice ones.
  const cwd = env.BDD_REPEAT_CWD || repo;
  const c: Cucumber = { cwd, env, bin: join(repo, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js"), steps: stepsFor(cwd, args.name) };
  const found = await countScenarios(c, args.name);
  if (found === 0) {
    console.error(`No run passed: no scenario is named "${args.name}".`);
    return 1;
  }
  console.log(`Running "${args.name}" ${args.times} time${args.times > 1 ? "s" : ""}, one run after another.`);
  const ok = await repeat(args.times, () => runScenario(c, args.name), (line) => console.log(line));
  return ok ? 0 : 1;
}
