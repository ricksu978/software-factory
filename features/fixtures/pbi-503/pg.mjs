// PBI 503: a Postgres server a practice repo's BDD run leaves running. With FACTORY_PG_BIN set, as in a cell, it starts
// the server from those binaries in a temp directory, in the foreground of this process's child, which keeps the
// run's output; otherwise it starts one through the factory's startTestDb, as CI does, and holds it. Its first argument
// is the pid directory, its second the factory checkout's src/store/test-db.ts, for the second way. Once the server is
// up it writes tools/.pg-ready, which the BDD run waits for, so a server that never starts fails the run.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [pids, testDb] = process.argv.slice(2);
const note = (name, pid) => pids && writeFileSync(join(pids, `${name}-${pid}`), String(pid));
note("pg-holder", process.pid);
// #1210: should it ever end by itself, it notes so in PBI503_ENDED; stopped by a signal, it notes nothing.
const ended = process.env.PBI503_ENDED;
if (ended) process.on("exit", () => writeFileSync(join(ended, `ended-pg-holder-${process.pid}`), ""));
const bin = process.env.FACTORY_PG_BIN;
if (bin) {
  const dir = mkdtempSync(join(tmpdir(), "pg-"));
  const data = join(dir, "data");
  spawnSync(join(bin, "initdb"), ["-D", data, "--auth=trust", "-U", userInfo().username, "--no-sync"], { stdio: "ignore" });
  const pg = spawn(join(bin, "postgres"), ["-D", data, "-c", "listen_addresses=", "-c", `unix_socket_directories=${dir}`, "-c", "fsync=off"], { stdio: "inherit" });
  note("postgres", pg.pid);
  for (let i = 0; i < 300 && !existsSync(join(dir, ".s.PGSQL.5432")); i++) await new Promise((r) => setTimeout(r, 100));
  writeFileSync("tools/.pg-ready", "");
} else {
  const { startTestDb } = await import(pathToFileURL(testDb).href);
  await startTestDb();
  writeFileSync("tools/.pg-ready", "");
  setInterval(() => {}, 60_000);
}
