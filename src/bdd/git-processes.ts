// #1136's check of how many git processes a scenario starts, shared by its step file and #1232's (#1232).
//
// A test puts a stand-in `git` first on PATH, the script gitStandInScript gives, which features/steps/pbi-1136.steps.ts
// writes. The stand-in writes one line to a log for each git process it starts, then runs the real git. parseGitLog
// reads that log back, countedGitProcesses picks out the processes counted for one scenario, and checkGitProcessLimit
// fails when there are more than its limit.
//
// A log line is fields split by the unit separator, \x1f: the time the process started, in milliseconds since the
// epoch, then the name of the practice scenario that left the process running that started it, empty for any other,
// then the scenario the process came from ($PBI1136_SCENARIO), then the directory it ran in, its physical path, then
// each of the process's arguments.
//
// Each practice scenario sets $PBI1136_SCENARIO to its own name as it begins, so every process its setup and the cell
// engine start inherits it, and the git processes they start log it. A process a scenario leaves running keeps that
// scenario's name, so the git processes it starts while a later scenario runs log the earlier one's, and aren't
// counted for the later one (#1232). That makes a scenario's count the same however many git processes others start
// in its time window. A git process whose environment was cleaned, such as one that a command the engine runs through
// src/cell/engine.ts's commandEnv starts, logs no scenario, and is counted for whichever scenario's window it falls in.
//
// The directory a process ran in isn't used to count it. It's listed with each process in the failure message, so a
// count over its limit shows where each process ran.

/** One git process the stand-in started. */
export type GitStart = {
  /** When it started, in milliseconds since the epoch. */
  at: number;
  /** Its arguments, without the leading `git`. */
  args: string[];
  /** The practice scenario whose left-running process started it, a test's marker; null for any other. */
  leftRunningBy: string | null;
  /** The scenario the process came from, as its inherited $PBI1136_SCENARIO says; null when that wasn't passed on. */
  scenario: string | null;
  /** The directory it ran in, its physical path; null when the log doesn't say. */
  cwd: string | null;
};

/** The span of one scenario's setup and cell engine. */
export type GitWindow = {
  /** The scenario's name. */
  scenario: string;
  /** When its first step began, in milliseconds since the epoch. */
  start: number;
  /** When its setup and the cell engine were done. */
  end: number;
};

const SEP = "\x1f";

/**
 * The stand-in `git` script, for `sh`, that writes a line to $PBI1136_GIT_LOG, as parseGitLog reads it, then runs
 * `realGit`, the real git's path. The whole line goes in one write, so lines that git processes started at once write
 * don't run into each other.
 *
 * The milliseconds are cut from `date +%s%N`, never read from `%3N`: the `date` of Ubuntu 26.04, uutils 0.10.0, drops
 * the leading zeros of `%3N`, so a process that started 4 ms into a second was logged at 421 ms, up to 0.9 s late, and
 * fell in the wrong scenario's window (#1232).
 */
export function gitStandInScript(realGit: string): string {
  return [
    "#!/bin/sh",
    'ns="$(date +%s%N)"',
    `line="\${ns%??????}$(printf '\\037%s' "\${PBI1232_LEFT_RUNNING:-}" "\${PBI1136_SCENARIO:-}" "$(pwd -P)" "$@")"`,
    `printf '%s\\n' "$line" >> "$PBI1136_GIT_LOG"`,
    `exec ${JSON.stringify(realGit)} "$@"`,
    "",
  ].join("\n");
}

/** The git processes a stand-in's log holds, in the order they were written. */
export function parseGitLog(text: string): GitStart[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [at, left, scenario, cwd, ...args] = line.split(SEP);
      return { at: Number(at), args, leftRunningBy: left ? left : null, scenario: scenario ? scenario : null, cwd: cwd ? cwd : null };
    });
}

/**
 * The git processes counted for the scenario of `window`, in the order they started: those that started within the
 * window and that came from that scenario, or from no scenario that's known. One that another scenario's process
 * started isn't counted.
 */
export function countedGitProcesses(starts: GitStart[], window: GitWindow): GitStart[] {
  return starts
    .filter((s) => s.at >= window.start && s.at <= window.end && (s.scenario === null || s.scenario === window.scenario))
    .sort((a, b) => a.at - b.at);
}

/** A git process as a shell would run it: `git`, then its arguments, one with whitespace in it in double quotes. */
export function showGitProcess(s: GitStart): string {
  return ["git", ...s.args.map((a) => (/\s/.test(a) || a === "" ? `"${a}"` : a))].join(" ");
}

/**
 * Fails when `counted`, the git processes counted for the scenario `name`, are more than `limit`. The message gives
 * the count and the limit, then lists each counted process with its arguments, one to a line, in the order they
 * started, each followed by a line naming the directory it ran in.
 */
export function checkGitProcessLimit(name: string, counted: GitStart[], limit: number): void {
  if (counted.length <= limit) return;
  const lines = counted.map((s) => `  ${showGitProcess(s)}\n    in ${s.cwd ?? "a directory the log doesn't give"}`).join("\n");
  throw new Error(`"${name}" counted ${counted.length} git processes, more than its limit of ${limit}:\n${lines}`);
}
