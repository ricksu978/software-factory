// #1368: the module a unit-test run of features/steps/pbi-1368.steps.ts loads first, through NODE_OPTIONS, in every
// Node process of the run, the test file's process included, before any code of the repo's.
//
// PBI1368_STAND_IN holds the stand-in as JSON, `{ "file": <absolute path>, "edits": [[<text>, <replacement>], ...] }`,
// or nothing for sh as it is. A load hook hands back the named file's source with each text put back by its
// replacement. A text the file doesn't hold throws as the file loads, so a stand-in that no longer fits the code fails
// the run loudly rather than leaving sh as it is.
//
// The stand-in's replacements stop a process group through `globalThis.__pbi1368.killGroup(pgid, signal, kill)`, where
// `kill` is sh's own, so whatever watches process.kill sees the kill. What it does next is set by PBI1368_PROC:
// - "shown": `/proc` still shows each process of the group as running, for as long as the process reads it. Before the
//   kill the hook notes each process's `/proc/<pid>/stat` and `/proc/<pid>/status`, and from then on a read of either
//   through fs.readFileSync gives back the noted one with the state "S (sleeping)", and fs.existsSync of `/proc/<pid>`
//   or of either file is true. So the result never depends on how soon the system clears a killed process away.
// - "gone": the promise killGroup gives back settles only once no process of the group shows in `/proc` as running,
//   by the real reads, giving up after 60 seconds.
//
// Each read of `/proc/<pid>/stat` through fs.readFileSync is logged to the file PBI1368_PROC_LOG names, if it names one,
// as `{"pid":<pid>,"state":<the state the read gave back>,"killed":<whether the process or its group had been sent a
// signal other than 0 through process.kill by then>}`.
import { appendFileSync } from "node:fs";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";

type StandIn = { file: string; edits: [string, string][] };

const realRead = fs.readFileSync;
const realExists = fs.existsSync;
const realKill = process.kill.bind(process);

/** What `/proc` keeps showing for each killed process, by pid: its stat and status as noted before the kill. */
const ghosts = new Map<number, { stat: string; status: string | null }>();
/** Each pid, and each process group as its negative, sent a signal other than 0 through process.kill. */
const signalled = new Set<number>();

const readReal = (path: string): string | null => {
  try {
    return String(realRead(path, "utf8"));
  } catch {
    return null;
  }
};

/** The state field and the process group of a `/proc/<pid>/stat` line. */
function parseStat(stat: string): { state: string; pgrp: number } {
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { state: rest[0] ?? "", pgrp: Number(rest[2]) };
}

/** The pids of the processes now in group `pgid`, by `/proc`. */
function groupPids(pgid: number): number[] {
  const out: number[] = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readReal(`/proc/${name}/stat`);
    if (stat && parseStat(stat).pgrp === pgid) out.push(Number(name));
  }
  return out;
}

const showsRunning = (pid: number) => {
  const stat = readReal(`/proc/${pid}/stat`);
  if (!stat) return false;
  const { state } = parseStat(stat);
  return state !== "Z" && state !== "X";
};

async function killGroup(pgid: number | undefined, signal: NodeJS.Signals, kill: (s: NodeJS.Signals) => void): Promise<void> {
  if (pgid === undefined) return;
  const pids = groupPids(pgid);
  const mode = process.env.PBI1368_PROC;
  if (mode === "shown") {
    for (const pid of pids) {
      const stat = readReal(`/proc/${pid}/stat`);
      if (!stat) continue;
      const i = stat.lastIndexOf(")") + 2;
      const status = readReal(`/proc/${pid}/status`);
      ghosts.set(pid, { stat: `${stat.slice(0, i)}S${stat.slice(i + 1)}`, status: status?.replace(/^State:.*$/m, "State:\tS (sleeping)") ?? null });
    }
  }
  kill(signal);
  if (mode !== "gone") return;
  const end = performance.now() + 60_000;
  while (pids.some(showsRunning)) {
    if (performance.now() > end) throw new Error(`#1368's stand-in: the processes of group ${pgid} still showed in /proc 60 seconds after the kill`);
    await new Promise<void>((r) => {
      const t = setInterval(() => (clearInterval(t), r()), 20);
    });
  }
}

const PROC = /^\/proc\/(\d+)(?:\/(stat|status))?\/?$/;

if (process.env.PBI1368_HOOK === "1") {
  (globalThis as { __pbi1368?: unknown }).__pbi1368 = { killGroup };

  process.kill = ((pid: number, signal?: string | number) => {
    if (signal !== 0) signalled.add(pid);
    return realKill(pid, signal as NodeJS.Signals);
  }) as typeof process.kill;

  const log = process.env.PBI1368_PROC_LOG;
  fs.readFileSync = function (this: unknown, path: unknown, ...rest: unknown[]) {
    const m = typeof path === "string" ? PROC.exec(path) : null;
    if (!m || !m[2]) return (realRead as (...a: unknown[]) => unknown).call(this, path, ...rest);
    const pid = Number(m[1]);
    const ghost = ghosts.get(pid);
    const opt = rest[0];
    const encoding = typeof opt === "string" ? opt : (opt as { encoding?: string } | undefined)?.encoding;
    let text: string | null = null;
    if (ghost) text = m[2] === "stat" ? ghost.stat : ghost.status;
    if (text === null) {
      const real = (realRead as (...a: unknown[]) => unknown).call(this, path, ...rest);
      text = String(real);
      if (m[2] === "stat" && log) note(log, pid, text);
      return real;
    }
    if (m[2] === "stat" && log) note(log, pid, text);
    return encoding ? text : Buffer.from(text);
  } as typeof fs.readFileSync;

  fs.existsSync = function (path: fs.PathLike) {
    const m = typeof path === "string" ? PROC.exec(path) : null;
    if (m && ghosts.has(Number(m[1]))) return true;
    return realExists(path);
  };
  syncBuiltinESMExports();

  const raw = process.env.PBI1368_STAND_IN;
  if (raw) {
    const standIn = JSON.parse(raw) as StandIn;
    const url = pathToFileURL(standIn.file).href;
    registerHooks({
      load(u, context, nextLoad) {
        const loaded = nextLoad(u, context);
        if (u !== url) return loaded;
        let source = String(loaded.source);
        for (const [text, replacement] of standIn.edits) {
          if (!source.includes(text)) throw new Error(`#1368's stand-in for ${standIn.file} doesn't fit it: no ${JSON.stringify(text)} in it`);
          source = source.replace(text, replacement);
        }
        return { ...loaded, source };
      },
    });
  }
}

function note(log: string, pid: number, stat: string): void {
  const { state, pgrp } = parseStat(stat);
  const killed = signalled.has(pid) || signalled.has(-pgrp);
  appendFileSync(log, `${JSON.stringify({ pid, state, killed })}\n`);
}
