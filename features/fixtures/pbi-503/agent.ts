// PBI 503: the stand-in agent, swapped in by preload.ts for src/agent/run.ts's runAgent. It answers each call at once,
// as the stage it serves expects: Specify's writes the item's feature file, the PR reviewer approves, the PR addresser finishes, and any other
// call changes nothing. Then it leaves behind what PBI503_AGENT names, as a real agent's Claude Code process might:
//   server       a server inside the cell's process that keeps listening;
//   claude       its Claude Code process, a child of the cell's process, still running;
//   test-run     a test run, started through a shell as Claude Code's Bash tool does, whose server keeps running and
//                holds the run's output open.
// #1347 adds two, each naming a stage by its brief's first heading, such as `green`:
//   PBI1347_NEVER     the stage whose call hands the cell a wait that never settles and holds nothing open, so once
//                     nothing else keeps the cell's process running, it ends with its claim unended;
//   PBI1347_RUN_TEST  the stage whose call first runs the practice repo's test command, `sh tools/bdd.sh`, through
//                     the cell's background run, as a test run its agent starts in the background, and waits for it
//                     to end.
// Each process it starts writes its pid to PBI503_PIDS, so the scenario can stop it once it ends. What it leaves in the
// cell's process it adds to preload.ts's list, which notes as the cell exits whether each is still open (#1210).
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

type Read = { denied: boolean; running?: boolean };
type Args = {
  prompt: string; model: string; cwd: string; agent?: string;
  backgroundRun?: (command: string, cwd?: string) => string | void;
  readBackground?: (id: string, offset?: number) => Read | Promise<Read>;
};

const leave = new Set((process.env.PBI503_AGENT ?? "").split(",").filter(Boolean));
const pids = process.env.PBI503_PIDS;

function track(pid: number | undefined) {
  if (pids && pid !== undefined) writeFileSync(join(pids, `agent-${pid}`), String(pid));
}

/** The stage a call serves, by its brief's first heading, `# Green` being green's, lower-cased. */
function stageOf(prompt: string): string {
  return (/^# (\S+)/m.exec(prompt)?.[1] ?? "").toLowerCase();
}

/** #1347: runs the practice repo's test command as a background test run of the call's, and waits for it to end. */
async function runTest(a: Args): Promise<void> {
  if (!a.backgroundRun || !a.readBackground) throw new Error("the cell gave the stand-in agent's call no background run");
  const id = a.backgroundRun("sh tools/bdd.sh");
  if (!id) throw new Error("the cell's background run gave no id");
  for (;;) {
    const r = await a.readBackground(id);
    if (r.denied || !r.running) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function runAgent(a: Args) {
  const stage = stageOf(a.prompt);
  if (stage && stage === process.env.PBI1347_RUN_TEST) await runTest(a);
  // #1347: a wait that never resolves or fails, with no timer, server, connection or process behind it.
  if (stage && stage === process.env.PBI1347_NEVER) return new Promise<never>(() => {});
  let text = "Nothing to change.";
  if (a.prompt.includes("## The team's guide to writing scenarios")) {
    const id = /The item's tag is `@pbi-([^`]+)`/.exec(a.prompt)?.[1] ?? "0";
    mkdirSync(join(a.cwd, "features"), { recursive: true });
    writeFileSync(join(a.cwd, "features", `pbi-${id}.feature`),
      `@pbi-${id}\nFeature: Practice\n\n  @ac-1\n  Scenario: It works\n    Given a thing\n    Then it works\n`);
    text = "Wrote the scenarios.";
  }
  if (a.agent === "factory-pr-reviewer") text = "APPROVED";
  // The addresser ends with the address stage's completion result, as a finished one does (PBI 545).
  if (a.agent === "factory-pr-addresser") text = "Replied on each thread.\nADDRESS DONE";

  const left = (globalThis as { pbi503Left?: { name: string; open: () => boolean }[] }).pbi503Left ?? [];
  if (leave.has("server")) {
    const server = createServer().listen(0, "127.0.0.1");
    left.push({ name: "agent server", open: () => server.listening });
  }
  if (leave.has("claude")) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "pipe"] });
    track(child.pid);
    left.push({ name: "Claude Code process", open: () => child.exitCode === null && child.signalCode === null });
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
