// The local test servers a BDD run started (PBI 486). `npm run bdd` makes a registry directory for its run and names it
// in REGISTRY_ENV, which every process in the run inherits: its cucumber workers, and any program a scenario starts.
// startTestDb records each server it starts from the cell's binaries there before it starts it, and stop() takes the
// record out. Whatever is left when the run ends is a server nobody stopped, and stopRegistered stops it.
//
// A server started with no registry set, such as one a unit test or a person starts, is left to whoever started it.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const REGISTRY_ENV = "FACTORY_TEST_PG_REGISTRY";

/** A server's record: the Postgres binaries it runs from, the temp directory it lives in, and its data directory. */
type Record = { bin: string; dir: string; data: string };

/**
 * Records a server in the registry `env` names, and gives back what takes the record out. With no registry set it
 * records nothing.
 */
export function register(server: Record, env: NodeJS.ProcessEnv = process.env): () => Promise<void> {
  const registry = env[REGISTRY_ENV];
  if (!registry) return async () => undefined;
  const file = join(registry, `${randomBytes(8).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify(server));
  return () => rm(file, { force: true });
}

/** Stops every server recorded in `registry`, removes its directory, and takes its record out. */
export async function stopRegistered(registry: string): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(registry)).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  await Promise.all(names.map(async (name) => {
    const file = join(registry, name);
    try {
      await stopServer(JSON.parse(await readFile(file, "utf8")) as Record);
    } catch {
      // a record half written when its run was killed names no server that started
    }
    await rm(file, { force: true });
  }));
}

/** The postmaster's PID from its data directory, while it has one. */
function postmasterPid(data: string): number | null {
  try {
    const pid = Number(readFileSync(join(data, "postmaster.pid"), "utf8").split("\n")[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** True while `pid` is a live process whose command line names `data`. */
function serves(pid: number, data: string): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return false;
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(data);
  } catch {
    return false;
  }
}

/**
 * pg_ctl's immediate stop first, since a postmaster that exits that way removes its shared memory, and SIGKILL only for
 * one that is still running after it.
 */
async function stopServer(s: Record): Promise<void> {
  const pid = postmasterPid(s.data);
  if (pid !== null && existsSync(s.data)) {
    await run(join(s.bin, "pg_ctl"), ["-D", s.data, "-m", "immediate", "-w", "-t", "30", "stop"]).catch(() => undefined);
  }
  if (pid !== null && serves(pid, s.data)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
  await rm(s.dir, { recursive: true, force: true });
}
