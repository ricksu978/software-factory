import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContainerAppsAPIClient } from "@azure/arm-appcontainers";
import { containerAppsLauncher, dockerLauncher, ensureEgress, fakeLauncher, mergeLogs, watchCell, type CellExit, type Follow, type JobsClient, type Run } from "./launcher.ts";

const token = "a".repeat(64);
const runId = "00000000-0000-4000-8000-000000000001";
const cell = { RUN_ID: runId, ITEM_ID: "item-1", GENERATION: "3", RUN_TOKEN: token, CONTROL_URL: "http://host.docker.internal:7400", RESUME_FROM: "understand" };
// The control plane's own secrets, as Aspire hands them to `control`.
const secrets = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-OWNER-SECRET", GITHUB_APP_KEY: "APP-KEY-SECRET", GITHUB_PROJECT_TOKEN: "gho_PROJECT_SECRET", CELL_SECRET: "CELL-SECRET", GITHUB_WEBHOOK_SECRET: "HOOK-SECRET" };
const proxy = "http://factory-egress:3128";

/** A stubbed `execFile`: records each call and answers from `reply`, which may throw like a failed command. */
function stub(reply: (args: string[]) => string | { stdout: string; stderr: string } = () => "") {
  const calls: string[][] = [];
  const run: Run = async (file, args) => {
    calls.push([file, ...args]);
    const r = reply(args);
    return typeof r === "string" ? { stdout: r } : r;
  };
  return { calls, run };
}
const fail = (stderr: string) => Object.assign(new Error("Command failed"), { stderr });

describe("dockerLauncher", () => {
  test("runs the cell with exactly its variables, on the internal network, and none of the control plane's secrets", async () => {
    Object.assign(process.env, secrets);
    const { calls, run } = stub(() => "abc123\n");
    const id = await dockerLauncher({ image: "factory-cell:local", run }).start(cell);
    assert.equal(id, "abc123");
    const env = {
      ...cell,
      ANTHROPIC_BASE_URL: "http://host.docker.internal:7400/internal/model",
      CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${runId}.3.${token}`,
      HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy,
      NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    };
    const e = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    assert.deepEqual(calls, [["docker", "run", "-d", "--rm", "--network", "factory-cells", "--label", "factory.cell=1",
      "--cpus", "2", "--memory", "6g", "--memory-swap", "6g", "--pids-limit", "4096", ...e, "factory-cell:local"]]);
    const argv = calls[0]!;
    assert.ok(!argv.includes("CLAUDE_CODE_OAUTH_TOKEN"), "no bare -e that would copy the owner's token by name");
    for (const secret of Object.values(secrets)) assert.ok(argv.every((w) => !w.includes(secret)), secret);
  });

  test("refuses an env with a missing or an extra variable", async () => {
    const { calls, run } = stub();
    const launcher = dockerLauncher({ image: "i", run });
    const { RESUME_FROM: _, ...missing } = cell;
    await assert.rejects(launcher.start(missing), /missing RESUME_FROM/);
    await assert.rejects(launcher.start({ ...cell, CELL_SECRET: "x" }), /may not carry CELL_SECRET/);
    assert.equal(calls.length, 0);
  });

  test("stop runs docker stop, and a cell already gone counts as stopped", async () => {
    const { calls, run } = stub((args) => {
      if (args[1] === "gone") throw fail("Error response from daemon: No such container: gone");
      return "";
    });
    const launcher = dockerLauncher({ image: "i", run });
    await launcher.stop("abc123");
    await launcher.stop("gone");
    assert.deepEqual(calls, [["docker", "stop", "abc123"], ["docker", "stop", "gone"]]);
  });
});

describe("dockerLauncher's exits (PBI 719)", () => {
  /** A watch the test settles by hand, per cell. */
  function watches() {
    const settle = new Map<string, (exit: CellExit | null) => void>();
    const watched: string[] = [];
    const watch = (id: string) => {
      watched.push(id);
      return new Promise<CellExit | null>((resolve) => settle.set(id, resolve));
    };
    return { settle, watched, watch };
  }
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  test("still starts a cell with --rm, and watches it from the start", async () => {
    const { calls, run } = stub(() => "abc123\n");
    const w = watches();
    await dockerLauncher({ image: "i", run, watch: w.watch }).start(cell);
    assert.ok(calls[0]!.includes("--rm"));
    assert.deepEqual(w.watched, ["abc123"]);
  });

  test("exited is null while the cell runs, and gives what the watch saw once it exits", async () => {
    const { run } = stub(() => "abc123\n");
    const w = watches();
    const launcher = dockerLauncher({ image: "i", run, watch: w.watch });
    await launcher.start(cell);
    assert.equal(await launcher.exited!("abc123"), null);
    w.settle.get("abc123")!({ code: 1, output: "boom\n" });
    await tick();
    assert.deepEqual(await launcher.exited!("abc123"), { code: 1, output: "boom\n" });
  });

  test("exited is null for a cell it never watched, and for one whose watch couldn't tell", async () => {
    const { run } = stub(() => "abc123\n");
    const launcher = dockerLauncher({ image: "i", run, watch: async () => null });
    await launcher.start(cell);
    await tick();
    assert.equal(await launcher.exited!("abc123"), null);
    assert.equal(await launcher.exited!("other"), null);
  });

  test("a watch that fails leaves exited null", async () => {
    const { run } = stub(() => "abc123\n");
    const launcher = dockerLauncher({ image: "i", run, watch: async () => { throw new Error("docker went away"); } });
    await launcher.start(cell);
    await tick();
    assert.equal(await launcher.exited!("abc123"), null);
  });

  test("tidy forgets the cells it isn't told to keep, and watches a kept cell it doesn't watch yet, once", async () => {
    let n = 0;
    const { run } = stub(() => `cell${++n}\n`);
    const w = watches();
    const launcher = dockerLauncher({ image: "i", run, watch: w.watch });
    await launcher.start(cell);
    await launcher.start(cell);
    w.settle.get("cell1")!({ code: 1, output: "a\n" });
    w.settle.get("cell2")!({ code: 2, output: "b\n" });
    await tick();
    // cell9 was started before a restart, so no watch follows it yet.
    await launcher.tidy!(["cell2", "cell9"]);
    await launcher.tidy!(["cell2", "cell9"]);
    assert.equal(await launcher.exited!("cell1"), null);
    assert.deepEqual(await launcher.exited!("cell2"), { code: 2, output: "b\n" });
    assert.deepEqual(w.watched, ["cell1", "cell2", "cell9"]);
  });
});

describe("watchCell (PBI 719)", () => {
  test("follows the cell's logs and waits for its exit code, merging both streams' last lines oldest first", async () => {
    const { calls, run } = stub((args) => (args[0] === "wait" ? "1\n" : ""));
    const follows: string[][] = [];
    const follow: Follow = async (args, onOut, onErr) => {
      follows.push(args);
      onOut("2026-12-11T05:00:00.000000001Z starting green\n2026-12-11T05:00:00.0");
      onErr("2026-12-11T05:00:00.000000002Z boom\n");
      onOut("00000003Z still going\n");
    };
    assert.deepEqual(await watchCell("abc123", run, follow), { code: 1, output: "starting green\nboom\nstill going\n" });
    assert.deepEqual(follows, [["logs", "--follow", "--timestamps", "--tail", "100", "abc123"]]);
    assert.deepEqual(calls, [["docker", "wait", "abc123"]]);
  });

  test("keeps only the last 100 lines", async () => {
    const { run } = stub(() => "1\n");
    const ts = (i: number) => `2026-12-11T05:00:00.${String(i).padStart(9, "0")}Z`;
    const follow: Follow = async (_args, onOut) => {
      for (let i = 1; i <= 150; i++) onOut(`${ts(i)} line ${i}\n`);
    };
    const exit = await watchCell("abc123", run, follow);
    const lines = exit!.output.trimEnd().split("\n");
    assert.equal(lines.length, 100);
    assert.equal(lines[0], "line 51");
    assert.equal(lines.at(-1), "line 150");
  });

  test("is null when Docker can't wait on the cell, and keeps the code when its logs fail", async () => {
    const gone = stub(() => { throw fail("Error response from daemon: No such container: abc123"); });
    assert.equal(await watchCell("abc123", gone.run, async () => {}), null);
    const ok = stub(() => "137\n");
    assert.deepEqual(await watchCell("abc123", ok.run, async () => { throw new Error("logs failed"); }), { code: 137, output: "" });
  });

  test("mergeLogs keeps a line's text after its timestamp, spaces and all", () => {
    assert.equal(mergeLogs("2026-12-11T05:00:00.000000001Z a  b\n", "2026-12-11T05:00:00.000000000Z \n"), "\na  b\n");
  });
});

describe("ensureEgress", () => {
  const cfg = { image: "factory-cell:local", controlUrl: "http://host.docker.internal:7401", blob: "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=KEY;BlobEndpoint=http://127.0.0.1:7410/devstoreaccount1;" };
  const allow = "EGRESS_ALLOW=tls:github.com:443,tls:api.github.com:443,tls:registry.npmjs.org:443,http:host.docker.internal:7401,sas:host.docker.internal:7410";
  const verbs = (calls: string[][]) => calls.map((c) => c.slice(1, 3).join(" "));

  /** Boots once against an empty Docker to learn this configuration's label. */
  async function freshLabel(): Promise<string> {
    const { calls, run } = stub((args) => {
      if (args[0] === "inspect") throw fail("Error: No such object: factory-egress");
      return "";
    });
    await ensureEgress({ ...cfg, run });
    const started = calls.find((c) => c[1] === "run")!;
    assert.ok(started.includes(allow), "the proxy gets the allowlist");
    assert.deepEqual(started.slice(started.indexOf("--network"), started.indexOf("--network") + 4), ["--network", "bridge", "--network", "factory-cells"]);
    return started[started.indexOf("--label") + 1]!.split("=")[1]!;
  }

  test("an existing network counts as success", async () => {
    const label = await freshLabel();
    const { calls, run } = stub((args) => {
      if (args[0] === "network") throw fail("Error response from daemon: network with name factory-cells already exists");
      return `true ${label}\n`;
    });
    await ensureEgress({ ...cfg, run });
    assert.deepEqual(calls[0], ["docker", "network", "create", "--internal", "factory-cells"]);
  });

  test("a running proxy with this configuration's label stays as it is", async () => {
    const label = await freshLabel();
    const { calls, run } = stub((args) => (args[0] === "inspect" ? `true ${label}\n` : ""));
    await ensureEgress({ ...cfg, run });
    assert.deepEqual(verbs(calls), ["network create", "inspect --format"]);
  });

  test("a proxy with another label is removed and restarted with the new one", async () => {
    const label = await freshLabel();
    const { calls, run } = stub((args) => (args[0] === "inspect" ? "true 0ld\n" : ""));
    await ensureEgress({ ...cfg, run });
    assert.deepEqual(verbs(calls), ["network create", "inspect --format", "rm -f", "run -d"]);
    assert.ok(calls[3]!.includes(`factory.egress.config=${label}`));
    // A changed pinned port changes the label.
    const moved = stub((args) => (args[0] === "inspect" ? `true ${label}\n` : ""));
    await ensureEgress({ ...cfg, controlUrl: "http://host.docker.internal:7404", run: moved.run });
    assert.deepEqual(verbs(moved.calls), ["network create", "inspect --format", "rm -f", "run -d"]);
  });

  test("refuses a cell API address on the dashboard's port 7400 or the API's port 7402, before running any docker command", async () => {
    for (const port of [7400, 7402]) {
      const { calls, run } = stub(() => "");
      await assert.rejects(ensureEgress({ ...cfg, controlUrl: `http://host.docker.internal:${port}`, run }), new RegExp(`\\b${port}\\b`));
      assert.deepEqual(calls, []);
    }
  });

  test("any other Docker failure is thrown", async () => {
    const { run } = stub(() => {
      throw fail("Cannot connect to the Docker daemon");
    });
    await assert.rejects(ensureEgress({ ...cfg, run }), /Command failed/);
  });
});

describe("containerAppsLauncher", () => {
  test("starts an execution of the job with the cell's variables and stops it by name", async () => {
    const seen: unknown[][] = [];
    const client: JobsClient = {
      jobs: {
        async beginStart(...args) {
          seen.push(["start", ...args]);
          return { pollUntilDone: async () => ({ name: "caj-factory-cell-x1y2z" }) };
        },
        async beginStopExecution(...args) {
          seen.push(["stop", ...args]);
          return { pollUntilDone: async () => undefined };
        },
      },
    };
    const launcher = containerAppsLauncher({ client, resourceGroup: "rg-factory", job: "caj-factory-cell", image: "acr.io/cell:1" });
    assert.equal(await launcher.start(cell), "caj-factory-cell-x1y2z");
    await launcher.stop("caj-factory-cell-x1y2z");
    const env = Object.entries({ ...cell, ANTHROPIC_BASE_URL: "http://host.docker.internal:7400/internal/model", CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${runId}.3.${token}` }).map(([name, value]) => ({ name, value }));
    assert.deepEqual(seen, [
      ["start", "rg-factory", "caj-factory-cell", { template: { containers: [{ name: "cell", image: "acr.io/cell:1", env }] } }],
      ["stop", "rg-factory", "caj-factory-cell", "caj-factory-cell-x1y2z"],
    ]);
  });

  test("a real ContainerAppsAPIClient fits JobsClient", () => {
    const fits = (c: ContainerAppsAPIClient): JobsClient => c;
    assert.equal(typeof fits, "function");
  });
});

test("fakeLauncher records starts and stops", async () => {
  const f = fakeLauncher();
  assert.equal(await f.start(cell), "cell-1");
  await f.stop("cell-1");
  assert.deepEqual(f.started, [cell]);
  assert.deepEqual(f.stopped, ["cell-1"]);
});
