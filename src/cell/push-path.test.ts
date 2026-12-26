// #713: the push-path guard. It fails when any stage or cell code pushes outside the shared push step. It reads the
// factory's own source, or the tree PUSH_GUARD_ROOT names, as the BDD steps use to show it failing.
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushSites, SHARED_PUSH_STEP } from "./push-path.ts";

const root = process.env.PUSH_GUARD_ROOT ?? join(import.meta.dirname, "..", "..");

test("no stage or cell code pushes outside the shared push step", async (t) => {
  const sites = await pushSites(root);
  for (const s of sites) t.diagnostic(`push site: ${s.file}:${s.line} (${s.how})`);
  const outside = sites.filter((s) => s.file !== SHARED_PUSH_STEP);
  assert.deepEqual(outside.map((s) => `${s.file}:${s.line} pushes by ${s.how}`), [],
    `stage or cell code pushes outside the shared push step, ${SHARED_PUSH_STEP}`);
});

test("the guard reads past comments and finds each way to push", async () => {
  const { pushSitesIn } = await import("./push-path.ts");
  const text = [
    "// a comment saying git push and git.push() is no push",
    'await run("git", ["push", "origin", "HEAD"]);',
    "await git.push(fence);",
    'await gh.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {});',
    "calls.push({ route: '/x' });",
    "await cellGit.pushRef(sha, ref);",
    "await run(`git -C ${dir} push origin HEAD`);",
    'await gh.request("POST /repos/{owner}/{repo}/merges", {});',
    'await gh.request("PUT /repos/{owner}/{repo}/contents/{path}", {});',
    "await gh.graphql(`mutation { createCommitOnBranch(input: $i) { commit { oid } } }`);",
    'await gh.request("PUT /repos/{owner}/{repo}/pulls/{n}/update-branch", {});',
    'await gh.request("GET /repos/{owner}/{repo}/contents/{path}", {});',
    'await run("git -C dir fetch origin");',
  ].join("\n");
  assert.deepEqual(pushSitesIn("x.ts", text).map((s) => `${s.line} ${s.how}`), ["2 git push", "3 git helper push", "4 ref update API", "6 git helper push",
    "7 git push", "8 ref update API", "9 ref update API", "10 ref update API", "11 ref update API"]);
});

test("the guard reads the cell's code outside src/cell too", async () => {
  const copy = await mkdtemp(join(tmpdir(), "push-guard-"));
  try {
    await cp(join(import.meta.dirname, "..", "bdd"), join(copy, "src", "bdd"), { recursive: true });
    assert.deepEqual(await pushSites(copy), []);
    await appendFile(join(copy, "src/bdd/lock.ts"), '\nexport const ship = (dir: string) => run("git", ["push", "origin", "HEAD:refs/heads/x"], { cwd: dir });\n');
    assert.deepEqual((await pushSites(copy)).map((s) => `${s.file} ${s.how}`), ["src/bdd/lock.ts git push"]);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});
