// Starts and stops cells (plan Task 13): Docker locally, Container Apps jobs in Azure. A cell's env is the six
// Run contract 5 variables, the two model variables, and locally the egress variables. Nothing else, so the
// control plane's own secrets never reach a cell by name or by value.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { JobExecutionTemplate } from "@azure/arm-appcontainers";
import { cellModelEnv } from "../control/model-gateway.ts";

/** How a cell's container ended (PBI 719): its exit code, and what it printed, stdout and stderr together, oldest first. */
export type CellExit = { code: number; output: string };

export interface Launcher {
  start(env: Record<string, string>): Promise<string>;
  stop(executionName: string): Promise<void>;
  /**
   * PBI 719: how the cell named `executionName` ended, or null while it still runs or when the launcher can't tell.
   * The sweep reads it when it closes the attempts of a cell whose lease ran out.
   */
  exited?(executionName: string): Promise<CellExit | null>;
  /**
   * PBI 719: forgets how every cell ended but those named in `keep`, the cells of InProgress items, whose exits the
   * sweep may still read, and starts watching any kept cell it isn't watching yet, such as one started before a restart.
   */
  tidy?(keep: string[]): Promise<void>;
}

/** Runs a program and resolves with its stdout, and its stderr when it has one. It rejects as `execFile` does, with `stderr` on the error. */
export type Run = (file: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>;
const execFileAsync = promisify(execFile);
const defaultRun: Run = (file, args) => execFileAsync(file, args);

export const CELL_NETWORK = "factory-cells";
export const EGRESS = "factory-egress";
const LABEL = "factory.egress.config";
/** Every cell carries this label, so the worker's cap watch (src/worker/cell-caps.ts) reads only cells' events. */
export const CELL_LABEL = "factory.cell";
/**
 * PBI 519: each local cell's caps, the same for every cell, fresh or resumed. A full `npm run bdd` alone peaked at
 * 2,607 MiB anon at 2 BDD workers by #548's measurement, and 4 workers didn't fit 4 GiB, so the cell image sets
 * BDD_WORKERS=2 (cell/Dockerfile). The memory cap is 6 GiB, not Azure's 4 GiB (infra/main.bicep): at Red and Green the
 * stage's agent and the test runs it starts sit beside the gate's suite, and under 4 GiB the kernel killed #614's Red
 * three times and #550's once. Three cells at 6 GiB fit the local Docker VM. Swap is capped at the memory cap, so a
 * cell can't swap past it. The process cap leaves room for the suite's worker threads, its Postgres servers and nested runs.
 * PBI 548: each cell also gets 2 CPUs, a cell's CPUs in Azure, so one cell's suite can't take the Docker VM's CPUs from
 * the cells beside it. A Docker that refuses either limit fails the start; no cell starts without them.
 */
export const CELL_CAPS = { cpus: 2, memory: "6g", pids: 4096 } as const;
const capArgs = ["--cpus", String(CELL_CAPS.cpus), "--memory", CELL_CAPS.memory, "--memory-swap", CELL_CAPS.memory, "--pids-limit", String(CELL_CAPS.pids)];
const PROXY = `http://${EGRESS}:3128`;
const cellVars = ["RUN_ID", "ITEM_ID", "GENERATION", "RUN_TOKEN", "CONTROL_URL", "RESUME_FROM"];

// Both cases of each proxy variable, because curl, and so git, reads http_proxy only in lower case.
const egressEnv: Record<string, string> = {
  HTTPS_PROXY: PROXY,
  https_proxy: PROXY,
  HTTP_PROXY: PROXY,
  http_proxy: PROXY,
  // A test's fetch to its own server on loopback stays in the container. Through the proxy it hangs (PBI 96's run).
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
  NODE_USE_ENV_PROXY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

/** The six cell variables plus the gateway and the run's stand-in token. Any missing or extra name throws. */
function cellEnv(env: Record<string, string>): Record<string, string> {
  const extra = Object.keys(env).filter((k) => !cellVars.includes(k));
  if (extra.length) throw new Error(`cell env may not carry ${extra.join(", ")}`);
  for (const k of cellVars) if (!env[k]) throw new Error(`cell env is missing ${k}`);
  const credential = `${env.RUN_ID}.${env.GENERATION}.${env.RUN_TOKEN}`;
  return { ...env, ...cellModelEnv({ gatewayUrl: `${env.CONTROL_URL}/internal/model`, credential }) };
}

const stderrOf = (e: unknown) => String((e as { stderr?: unknown }).stderr ?? (e as Error).message ?? e);

/**
 * PBI 719: the lines `docker logs --timestamps` printed on stdout and on stderr, merged oldest first by their
 * timestamps, which Docker prints at a fixed width, with the timestamps taken off.
 */
export function mergeLogs(stdout: string, stderr: string): string {
  const lines = (text: string) => text.split("\n").filter((l) => l !== "").map((l) => {
    const space = l.indexOf(" ");
    return space < 0 ? { at: l, text: "" } : { at: l.slice(0, space), text: l.slice(space + 1) };
  });
  // Array.prototype.sort is stable, so lines with the same timestamp keep their stream's order.
  const all = [...lines(stdout), ...lines(stderr)].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return all.map((l) => `${l.text}\n`).join("");
}

/** How many of a cell's last lines a watch keeps per stream (PBI 719), as many as a closed attempt's message holds. */
const TAIL_LINES = 100;
/** The most characters a watch keeps of one line, the last ones, so a cell printing with no newline can't grow it. */
const TAIL_LINE_CHARS = 32_000;

/** The last TAIL_LINES whole lines of a stream fed in chunks, and the line still being printed. */
function lineTail() {
  const lines: string[] = [];
  let partial = "";
  return {
    push(chunk: string) {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop()!.slice(-TAIL_LINE_CHARS);
      for (const l of parts) {
        lines.push(l.slice(-TAIL_LINE_CHARS));
        if (lines.length > TAIL_LINES) lines.shift();
      }
    },
    text: () => lines.map((l) => `${l}\n`).join("") + (partial ? `${partial}\n` : ""),
  };
}

/** Runs `docker` with `args` until it exits, handing each chunk of its stdout and stderr to `onOut` and `onErr`. */
export type Follow = (args: string[], onOut: (chunk: string) => void, onErr: (chunk: string) => void) => Promise<void>;

const spawnFollow: Follow = (args, onOut, onErr) =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", onOut);
    child.stderr.setEncoding("utf8").on("data", onErr);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`docker ${args[0]} exited with ${code}`))));
  });

/**
 * PBI 719: follows the cell `id` until it exits, with `docker logs --follow` and `docker wait`, and resolves with its
 * exit code and its last lines from both streams, oldest first. Docker removes the cell under `--rm` once it exits, so
 * only a watch started while it runs can tell. Null when Docker can't wait on it, such as once it's gone. Logs that
 * fail leave the output empty but keep the code.
 */
export async function watchCell(id: string, run: Run = defaultRun, follow: Follow = spawnFollow): Promise<CellExit | null> {
  const out = lineTail();
  const err = lineTail();
  const logs = follow(["logs", "--follow", "--timestamps", "--tail", String(TAIL_LINES), id], out.push, err.push).catch(() => {});
  let code: number;
  try {
    code = Number((await run("docker", ["wait", id])).stdout.trim());
  } catch {
    await logs;
    return null;
  }
  await logs;
  if (!Number.isInteger(code)) return null;
  const output = mergeLogs(out.text(), err.text()).split("\n").slice(0, -1).slice(-TAIL_LINES).map((l) => `${l}\n`).join("");
  return { code, output };
}

/**
 * Phase 0a. `image` is CELL_IMAGE. Each cell runs on the internal network, reaching out only through factory-egress,
 * under CELL_CAPS, and Docker removes its container under `--rm` once it exits. With `watch`, such as `watchCell`, the
 * launcher watches each cell it starts, and keeps how it ended for `exited` until `tidy` forgets it (PBI 719).
 */
export function dockerLauncher(cfg: { image: string; run?: Run; watch?: (id: string) => Promise<CellExit | null> }): Launcher {
  const run = cfg.run ?? defaultRun;
  const watching = new Set<string>();
  const exits = new Map<string, CellExit>();
  const watch = (id: string) => {
    if (!cfg.watch || watching.has(id)) return;
    watching.add(id);
    cfg.watch(id).then(
      (exit) => {
        if (exit && watching.has(id)) exits.set(id, exit);
      },
      () => {},
    );
  };
  return {
    async start(env) {
      const vars = Object.entries({ ...cellEnv(env), ...egressEnv }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const id = (await run("docker", ["run", "-d", "--rm", "--network", CELL_NETWORK, "--label", `${CELL_LABEL}=1`, ...capArgs, ...vars, cfg.image])).stdout.trim();
      watch(id);
      return id;
    },
    async stop(id) {
      try {
        await run("docker", ["stop", id]);
      } catch (e) {
        // A cell that already exited was removed by --rm, so it's stopped already.
        if (!/no such container/i.test(stderrOf(e))) throw e;
      }
    },
    async exited(id) {
      return exits.get(id) ?? null;
    },
    async tidy(keep) {
      for (const id of watching) {
        if (keep.includes(id)) continue;
        watching.delete(id);
        exits.delete(id);
      }
      for (const id of keep) watch(id);
    },
  };
}

type Poller<T> = { pollUntilDone(): Promise<T> };
/** The two calls the launcher makes on `ContainerAppsAPIClient.jobs`. A real client satisfies it. */
export type JobsClient = {
  jobs: {
    beginStart(resourceGroup: string, job: string, options: { template: JobExecutionTemplate }): Promise<Poller<{ name?: string }>>;
    beginStopExecution(resourceGroup: string, job: string, execution: string): Promise<Poller<unknown>>;
  };
};

/** Phase 0b. Each cell is one execution of the manual-trigger job, and its name is the execution's name. */
export function containerAppsLauncher(cfg: { client: JobsClient; resourceGroup: string; job: string; image: string }): Launcher {
  const { jobs } = cfg.client;
  return {
    async start(env) {
      const vars = Object.entries(cellEnv(env)).map(([name, value]) => ({ name, value }));
      const poller = await jobs.beginStart(cfg.resourceGroup, cfg.job, { template: { containers: [{ name: "cell", image: cfg.image, env: vars }] } });
      const { name } = await poller.pollUntilDone();
      if (!name) throw new Error(`job ${cfg.job} started an execution with no name`);
      return name;
    },
    async stop(name) {
      await (await jobs.beginStopExecution(cfg.resourceGroup, cfg.job, name)).pollUntilDone();
    },
  };
}

/** For tests: records what was started and stopped, and names each start `cell-<n>`. */
export function fakeLauncher(): Launcher & { started: Record<string, string>[]; stopped: string[] } {
  const started: Record<string, string>[] = [];
  const stopped: string[] = [];
  return {
    started,
    stopped,
    async start(env) {
      started.push({ ...env });
      return `cell-${started.length}`;
    },
    async stop(name) {
      stopped.push(name);
    },
  };
}

/** The BFF's port, where the dashboard is, and the API's, which cells never reach. egress-proxy.mjs refuses them too. */
const REFUSED_PORTS = ["7400", "7402"];

const proxyScript = readFileSync(new URL("./egress-proxy.mjs", import.meta.url), "utf8");

/**
 * What the proxy admits, as `kind:host:port` (see egress-proxy.mjs): tunnels to GitHub and npm on 443, plain HTTP to
 * the cell API, and SAS-signed plain HTTP to Azurite, each on its pinned port. A cell API address on 7400 or 7402,
 * the BFF's port or the API's, throws.
 */
export function egressAllow(cfg: { controlUrl: string; blob: string }): string[] {
  const controlPort = new URL(cfg.controlUrl).port;
  if (REFUSED_PORTS.includes(controlPort)) {
    throw new Error(`refusing to let cells through to port ${controlPort}: CELL_CONTROL_URL must name the cell API on 7401, not the BFF on 7400 or the API on 7402`);
  }
  const endpoint = /(?:^|;)\s*BlobEndpoint=([^;]+)/i.exec(cfg.blob)?.[1];
  const blobPort = endpoint ? new URL(endpoint).port : "";
  if (!controlPort || !blobPort) throw new Error("the control plane and Azurite need explicit ports for the egress allowlist");
  return ["tls:github.com:443", "tls:api.github.com:443", "tls:registry.npmjs.org:443", `http:host.docker.internal:${controlPort}`, `sas:host.docker.internal:${blobPort}`];
}

/**
 * Local boot step: the internal network `factory-cells` and the `factory-egress` proxy on it and on the default
 * bridge. `image` is CELL_IMAGE, which has Node; `controlUrl` is CELL_CONTROL_URL and `blob` is FACTORY_BLOB.
 * A running proxy whose label matches this configuration stays, so live cells keep their connections.
 */
export async function ensureEgress(cfg: { image: string; controlUrl: string; blob: string; run?: Run }): Promise<void> {
  const run = cfg.run ?? defaultRun;
  // Before any docker command, so an address on a refused port starts nothing.
  const allow = egressAllow(cfg).join(",");
  try {
    await run("docker", ["network", "create", "--internal", CELL_NETWORK]);
  } catch (e) {
    if (!stderrOf(e).includes("already exists")) throw e;
  }
  const label = createHash("sha256").update(JSON.stringify({ image: cfg.image, allow, proxyScript })).digest("hex");
  let current: string | null = null;
  try {
    current = (await run("docker", ["inspect", "--format", `{{.State.Running}} {{index .Config.Labels "${LABEL}"}}`, EGRESS])).stdout.trim();
  } catch (e) {
    if (!/no such (object|container)/i.test(stderrOf(e))) throw e;
  }
  if (current === `true ${label}`) return;
  if (current !== null) await run("docker", ["rm", "-f", EGRESS]);
  await run("docker", [
    "run", "-d", "--name", EGRESS, "--restart", "unless-stopped", "--label", `${LABEL}=${label}`,
    "--network", "bridge", "--network", CELL_NETWORK, "-e", `EGRESS_ALLOW=${allow}`,
    "--entrypoint", "node", cfg.image, "--input-type=module", "-e", proxyScript,
  ]);
}
