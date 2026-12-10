// PBI 503: the stand-in agent, swapped in by preload.ts for src/agent/run.ts's runAgent. It answers each call at once,
// as the stage it serves expects: Specify's writes the item's feature file, the PR reviewer approves, and any other
// call changes nothing. Then it leaves behind what PBI503_AGENT names, as a real agent's Claude Code process might:
//   server       a server inside the cell's process that keeps listening;
//   claude       its Claude Code process, a child of the cell's process, still running;
//   test-run     a test run, started through a shell as Claude Code's Bash tool does, whose server keeps running and
//                holds the run's output open.
// Each process it starts writes its pid to PBI503_PIDS, so the scenario can stop it once it ends.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

type Args = { prompt: string; model: string; cwd: string; agent?: string };

const leave = new Set((process.env.PBI503_AGENT ?? "").split(",").filter(Boolean));
const pids = process.env.PBI503_PIDS;

function track(pid: number | undefined) {
  if (pids && pid !== undefined) writeFileSync(join(pids, `agent-${pid}`), String(pid));
}

export async function runAgent(a: Args) {
  let text = "Nothing to change.";
  if (a.prompt.includes("## The team's guide to writing scenarios")) {
    const id = /The item's tag is `@pbi-([^`]+)`/.exec(a.prompt)?.[1] ?? "0";
    mkdirSync(join(a.cwd, "features"), { recursive: true });
    writeFileSync(join(a.cwd, "features", `pbi-${id}.feature`),
      `@pbi-${id}\nFeature: Practice\n\n  @ac-1\n  Scenario: It works\n    Given a thing\n    Then it works\n`);
    text = "Wrote the scenarios.";
  }
  if (a.agent === "factory-pr-reviewer") text = "APPROVED";

  if (leave.has("server")) createServer().listen(0, "127.0.0.1");
  if (leave.has("claude")) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "pipe"] });
    track(child.pid);
  }
  if (leave.has("test-run")) {
    const server = join(a.cwd, "tools", "server.mjs");
    const pidDir = pids ?? "";
    const run = spawn("sh", ["-c", `node "${server}" "${pidDir}" &`], { cwd: a.cwd, stdio: ["ignore", "pipe", "pipe"] });
    run.stdout.resume();
    run.stderr.resume();
    await new Promise((r) => run.on("exit", r));
  }
  return { ok: true, text, costUsd: 0, tokensIn: 0, tokensOut: 0, model: a.model, limit: null, usage: null, transcript: "" };
}
