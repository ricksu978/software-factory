// The cell's entry point (plan Task 14 Step 5). The scheduler starts it with the six variables in Run contract 5.
// Run as `main.ts credential get`, it is the git credential helper, which asks the cell API for a fresh token.
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { cellRepoHost } from "../adapters/github/repo-host.ts";
import { runAgent } from "../agent/run.ts";
import { loadSop } from "../config/sop.ts";
import { httpCellApi } from "./api-client.ts";
import { contextOrHandBack } from "./context-claim.ts";
import { loadInputs, runCell } from "./engine.ts";
import { fail, finish, watchClaim, type ClaimWatch } from "./exit.ts";
import { cloneRun, shellGit } from "./git.ts";
import { RateLimitedCall, rateLimitedLine } from "./retry.ts";
import { block, resumeOnImageSop } from "./sop-move.ts";
import { SETUP_CACHE_ENV } from "./setup-cache.ts";

const exec = promisify(execFile);

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

const api = () => httpCellApi({ controlUrl: env("CONTROL_URL"), runId: env("RUN_ID"), runToken: env("RUN_TOKEN"), generation: Number(env("GENERATION")) });

async function credential(action: string | undefined) {
  if (action !== "get") return; // git also calls store and erase, and the cell keeps nothing
  process.stdout.write(`username=x-access-token\npassword=${await api().githubToken()}\n`);
}

/** The cell's claim from start to end, and its outcome, which `finish` prints as the cell's last line. */
async function main(claim: ClaimWatch): Promise<string> {
  const cell = api();
  // #950: a context request that fails on every try hands the claim back, so the item waits Queued with no death counted.
  const ctx = await contextOrHandBack(cell);
  // #1347: the claim is at the run's next stage from here, before the engine begins an attempt of it.
  claim.stage(ctx.nextStage);
  const dir = join(await mkdtemp(join(tmpdir(), "cell-")), "repo");
  const helper = `!"${process.execPath}" "${import.meta.filename}" credential`;
  await cloneRun(`https://github.com/${ctx.repo}.git`, ctx.branch, ctx.base, dir, helper);

  // Policy files at the run's pinned commit (Run contract 11). A path missing there reads as absent, but a pinned
  // commit the clone lacks is a read error, which never falls back to a default.
  if (!ctx.configSha) throw new Error("the run has no pinned config_sha yet");
  await exec("git", ["cat-file", "-e", `${ctx.configSha}^{commit}`], { cwd: dir });
  const read = async (path: string) => {
    try {
      await exec("git", ["cat-file", "-e", `${ctx.configSha}:${path}`], { cwd: dir });
    } catch {
      return null;
    }
    return (await exec("git", ["show", `${ctx.configSha}:${path}`], { cwd: dir, maxBuffer: 16 * 1024 * 1024 })).stdout;
  };
  const inputs = await loadInputs(read, ctx.configSha);
  const sop = loadSop(await readFile(join(import.meta.dirname, "..", "..", "sop", "default.yml"), "utf8"));
  if ("blocked" in inputs) {
    await block(cell, inputs.blocked);
    return "waiting";
  }
  // PBI 173: a run pinned to an older SOP moves to this image's SOP, unless the image's SOP lacks its next stage.
  const run = await resumeOnImageSop(cell, ctx, sop);
  if (!run) {
    return "waiting";
  }
  const outcome = await runCell({
    api: cell, ctx: run, agent: runAgent, git: shellGit(dir, ctx.branch), dir,
    // #1166: the cell's own GitHub calls keep to the factory's rate-limit holds, through the cell API.
    repoHost: cellRepoHost(() => cell.githubToken(), { api: cell }),
    sop, config: inputs.config, policies: inputs.policies, now: () => new Date(), onStage: claim.stage,
    // PBI 1076: where the launcher mounted the repo's package cache, read-only, when the repo has a filled one.
    ...(process.env[SETUP_CACHE_ENV] ? { setupCache: process.env[SETUP_CACHE_ENV] } : {}),
  });
  return outcome;
}

if (import.meta.main) {
  if (process.argv[2] === "credential") {
    credential(process.argv[3]).catch((e) => {
      console.error(e);
      // #1167: git's stderr is all the cell sees of this process, so a rate-limit refusal goes there as one fixed line.
      if (e instanceof RateLimitedCall) console.error(rateLimitedLine(e));
      process.exit(1);
    });
  } else {
    // PBI 503: once the claim ends the process exits, whatever the run left open in it, so a finished cell stops.
    // #1347: a claim left waiting on something that never settles, with nothing holding the process open, exits 1 and
    // names its stage, instead of ending in silence with status 0.
    const claim = watchClaim();
    main(claim).then((outcome) => { claim.ended(); finish(outcome); }, (e) => { claim.ended(); fail(e); });
  }
}
