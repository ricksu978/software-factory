// #1052: the commits an item's branch gained, read from a git repo, for the Retro's records (src/control/retro.ts).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BranchCommit } from "./retro.ts";

const run = promisify(execFile);

/**
 * The commits `branch` holds that `base` doesn't, in the git repo at `dir`, oldest first, following the branch's first
 * parents. A commit merged the base when one of its other parents is a commit `base` holds.
 */
export async function gitBranchCommits(dir: string, branch: string, base: string): Promise<BranchCommit[]> {
  const git = (args: string[]) => run("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  // The unit separator can't appear in a sha or a date, and a subject is one line.
  const { stdout } = await git(["log", "--first-parent", "--reverse", "--format=%H%x1f%P%x1f%cI%x1f%s", `${base}..${branch}`, "--"]);
  const out: BranchCommit[] = [];
  for (const line of stdout.split("\n").filter(Boolean)) {
    const [sha, parents, at, subject] = line.split("\x1f");
    let mergedBase = false;
    for (const p of parents.split(" ").filter(Boolean).slice(1)) {
      if (await holds(git, base, p)) {
        mergedBase = true;
        break;
      }
    }
    out.push({ sha, subject: subject ?? "", at: new Date(at), mergedBase });
  }
  return out;
}

/** Whether `ref` holds the commit `sha`. merge-base exits 1 when it doesn't, and with another code on an error. */
async function holds(git: (args: string[]) => Promise<unknown>, ref: string, sha: string): Promise<boolean> {
  try {
    await git(["merge-base", "--is-ancestor", sha, ref]);
    return true;
  } catch (e) {
    if ((e as { code?: unknown }).code === 1) return false;
    throw e;
  }
}
