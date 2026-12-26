// #713: the shared push step, against a fake git whose pushes answer as scripted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shellGit, type Git } from "./git.ts";
import { keepReviewed, PushFailure, pushBranch, rejection, reviewedRef, type PushEvent } from "./push.ts";

const L = "1".repeat(40);
const R = "2".repeat(40);
const K = "4".repeat(40);
const M = "3".repeat(40);
const nff = () => Object.assign(new Error("Command failed: git push"), { stderr: " ! [rejected]        HEAD -> b (fetch first)\nerror: failed to push some refs" });
const rule = () => Object.assign(new Error("Command failed: git push"), { stderr: " ! [remote rejected] HEAD -> b (pre-receive hook declined)\nerror: failed to push some refs" });

function fake(answers: (Error | null)[], opts: { clean?: boolean; holds?: boolean; at?: string } = {}) {
  let head = L;
  const calls: string[] = [];
  const git = {
    head: async () => head,
    push: async () => { calls.push("push"); const a = answers.shift(); if (a) throw a; },
    fetchBase: async (b: string) => { calls.push(`fetch ${b}`); return R; },
    holds: async (commit: string, ancestor: string) => { assert.deepEqual([commit, ancestor], [R, K]); return opts.holds ?? true; },
    mergesCleanly: async () => { calls.push("mergesCleanly"); return opts.clean ?? true; },
    mergeAt: async () => { calls.push("merge"); head = M; return []; },
    branchHead: async () => opts.at ?? K,
  } as unknown as Git;
  return { git, calls };
}

test("a push that lands is made once, with no integration", async () => {
  const f = fake([null]);
  const events: PushEvent[] = [];
  assert.equal(await pushBranch({ git: f.git, branch: "b", knownTip: K, onEvent: (e) => events.push(e) }), L);
  assert.deepEqual(f.calls, ["push"]);
  assert.deepEqual(events, [{ kind: "push", branch: "b", sha: L, outcome: "pushed" }]);
});

test("a non-fast-forward push takes in the remote's commits once and pushes the merge", async () => {
  const f = fake([nff(), null]);
  const events: PushEvent[] = [];
  assert.equal(await pushBranch({ git: f.git, branch: "b", knownTip: K, onEvent: (e) => events.push(e) }), M);
  assert.deepEqual(f.calls, ["push", "fetch b", "mergesCleanly", "merge", "push"]);
  assert.deepEqual(events.map((e) => `${e.kind} ${e.outcome}`), ["push non-fast-forward", "integrate clean", "push pushed"]);
});

test("a clashing remote merges nothing, pushes nothing more, and names the branch and both commits", async () => {
  const f = fake([nff()], { clean: false });
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K }), (e) =>
    e instanceof PushFailure && e.clash && e.message.includes("b") && e.message.includes(L.slice(0, 7)) && e.message.includes(R.slice(0, 7)));
  assert.deepEqual(f.calls, ["push", "fetch b", "mergesCleanly"]);
});

test("a second rejection after the integration ends the step: it never pushes a third time", async () => {
  const f = fake([nff(), nff(), null]);
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K }), (e) => e instanceof PushFailure && !e.clash);
  assert.equal(f.calls.filter((c) => c === "push").length, 2);
});

test("the lease is checked before the push after the integration, and a lost one stops it", async () => {
  const lost = new Error("lease lost");
  const f = fake([nff(), null]);
  const taken: string[] = [];
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K, onTaken: (r) => taken.push(r), fence: { beforeRetry: async () => { f.calls.push("lease"); throw lost; } } }), (e) => e === lost);
  assert.deepEqual(f.calls, ["push", "fetch b", "mergesCleanly", "merge", "lease"]);
  assert.deepEqual(taken, [R], "the caller wasn't told of the remote commit HEAD now holds");
});

test("a branch that no longer holds the known tip is not merged in, and nothing more is pushed", async () => {
  const f = fake([nff(), null], { holds: false });
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K }), (e) =>
    e instanceof PushFailure && e.dropped && !e.clash && e.message.includes(`no longer holds ${K.slice(0, 7)}`));
  assert.deepEqual(f.calls, ["push", "fetch b"]);
});

test("a branch already seen to have moved on is fetched, and the lease checked again, before the first push", async () => {
  const f = fake([nff(), null], { at: R });
  assert.equal(await pushBranch({ git: f.git, branch: "b", knownTip: K, fence: { beforeRetry: async () => { f.calls.push("lease"); } } }), M);
  assert.deepEqual(f.calls, ["fetch b", "lease", "push", "fetch b", "mergesCleanly", "merge", "lease", "push"]);
});

for (const [how, spec] of [["reset to an older commit", "HEAD~1:refs/heads/b"], ["deleted", ":refs/heads/b"]] as const) {
  test(`a branch someone ${how}, with no commit in its place, is pushed nothing`, async () => {
    const root = mkdtempSync(join(tmpdir(), "push-713-"));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const [origin, dir, other] = [join(root, "origin"), join(root, "cell"), join(root, "other")];
      git(root, "init", "-q", "--bare", origin);
      git(root, "init", "-q", "-b", "b", dir);
      git(dir, "remote", "add", "origin", origin);
      const commit = (text: string) => {
        writeFileSync(join(dir, "a.txt"), text);
        git(dir, "add", "-A");
        git(dir, "-c", "user.name=c", "-c", "user.email=c@example.com", "commit", "-q", "-m", text);
        return git(dir, "rev-parse", "HEAD");
      };
      const kept = commit("kept");
      const dropped = commit("dropped");
      git(dir, "push", "-q", "origin", "HEAD:refs/heads/b");
      git(root, "clone", "-q", "-b", "b", origin, other);
      git(other, "push", "-q", "--force", "origin", spec);
      const local = commit("the cell's work");
      const events: PushEvent[] = [];
      await assert.rejects(pushBranch({ git: shellGit(dir, "b"), branch: "b", knownTip: dropped, onEvent: (e) => events.push(e) }), (e) =>
        e instanceof PushFailure && e.dropped && e.message.includes(local.slice(0, 7)) && e.message.includes(`no longer holds ${dropped.slice(0, 7)}`));
      assert.deepEqual(events, []);
      assert.equal(git(origin, "for-each-ref", "--format=%(objectname)", "refs/heads/b"), spec.startsWith("HEAD") ? kept : "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a push GitHub declines keeps GitHub's reason within the 500 characters an attempt's message stores, and git's error as its cause", async () => {
  const branch = "factory/pbi-713-r2";
  const declined = Object.assign(new Error("Command failed: git push"), { stderr: [
    `remote: error: GH013: Repository rule violations found for refs/heads/${branch}.        `,
    "remote: ",
    "remote: - GITHUB PUSH PROTECTION        ",
    "remote:   —————————————————————————————————————————        ",
    "remote:     Resolve the following violations before pushing again        ",
    "remote: ",
    "remote:     - Push cannot contain secrets        ",
    "remote: ",
    "remote:      (?) Learn how to resolve a blocked push        ",
    "remote:      https://docs.github.com/code-security/secret-scanning/working-with-push-protection        ",
    "remote: ",
    "remote:       —— GitHub Personal Access Token ——————————————————————        ",
    "remote:        locations:        ",
    `remote:          - commit: ${L}        `,
    "remote:            path: src/__tests__/my--config.ts:4        ",
    "To https://github.com/o/r",
    ` ! [remote rejected] HEAD -> ${branch} (push declined due to repository rule violations)`,
    "error: failed to push some refs to 'https://github.com/o/r'",
  ].join("\n") });
  const f = fake([declined]);
  await assert.rejects(pushBranch({ git: f.git, branch, knownTip: K }), (e) => {
    assert.ok(e instanceof PushFailure);
    assert.equal(e.cause, declined);
    const stored = e.message.slice(0, 500);
    for (const part of ["[remote rejected]", "GH013", "Push cannot contain secrets", "GitHub Personal Access Token", `commit: ${L}`, "path: src/__tests__/my--config.ts:4"]) {
      assert.ok(stored.includes(part), `the stored message lacks "${part}": ${stored}`);
    }
    assert.match(e.message, /Learn how to resolve a blocked push/);
    return true;
  });
});

test("a declined push's message names the rule GitHub sent", async () => {
  const f = fake([Object.assign(new Error("x"), { stderr: "remote: error: GH013: Repository rule violations found for refs/heads/b.\nremote: \nremote: - Changes must be made through a pull request.\n ! [remote rejected] HEAD -> b (push declined due to repository rule violations)" })]);
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K }), /Changes must be made through a pull request\./);
});

test("a rejection other than non-fast-forward fails at once, with no integration", async () => {
  const f = fake([rule()]);
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K }), (e) => e instanceof PushFailure && !e.clash && /declined/.test(e.message));
  assert.deepEqual(f.calls, ["push"]);
});

test("with the integration turned off, a non-fast-forward push fails as rejected", async () => {
  const f = fake([nff(), null]);
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K, integrate: false }), (e) => e instanceof PushFailure && /rejected/.test(e.message));
  assert.deepEqual(f.calls, ["push"]);
});

test("a failure GitHub didn't answer, such as the network's, is rethrown as it is", async () => {
  const boom = new Error("git push failed on a network or GitHub error after 5 tries");
  const f = fake([boom]);
  await assert.rejects(pushBranch({ git: f.git, branch: "b", knownTip: K }), (e) => e === boom);
});

test("rejection tells a non-fast-forward from another rejection and from no answer", () => {
  assert.equal(rejection(nff()), "non-fast-forward");
  assert.equal(rejection(rule()), "rejected");
  assert.equal(rejection(new Error("Connection reset")), null);
});

test("keepReviewed pushes the reviewed commit to the attempt's side ref, not to the branch (#713)", async () => {
  const pushed: string[] = [];
  const git = {
    push: async () => { pushed.push("branch"); },
    pushRef: async (sha: string, ref: string) => { pushed.push(`${sha} ${ref}`); },
  } as unknown as Git;
  assert.equal(await keepReviewed({ git, branch: "factory/pbi-7-r1", attempt: 2, sha: L }), "refs/factory/factory/pbi-7-r1/self-review-2");
  assert.deepEqual(pushed, [`${L} ${reviewedRef("factory/pbi-7-r1", 2)}`]);
});
