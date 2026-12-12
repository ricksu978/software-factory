import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { gitNetworkFault, PushRejected, shellGit, type GitExec } from "./git.ts";
import { NetworkError } from "./retry.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function commit(dir: string, path: string, text: string): string {
  writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", path);
  return git(dir, "rev-parse", "HEAD");
}

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

/** An origin with main, a pusher clone on main and a work clone on a branch that changed a.txt. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), "git-test-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const pusher = join(root, "pusher");
  git(root, "clone", "-q", origin, pusher);
  for (const d of [pusher]) { git(d, "config", "user.email", "t@example.com"); git(d, "config", "user.name", "t"); }
  git(pusher, "checkout", "-q", "-b", "main");
  commit(pusher, "a.txt", "start\n");
  git(pusher, "push", "-q", "origin", "main");
  const work = join(root, "work");
  git(root, "clone", "-q", "-b", "main", origin, work);
  git(work, "config", "user.email", "t@example.com");
  git(work, "config", "user.name", "t");
  git(work, "checkout", "-q", "-b", "feature");
  commit(work, "a.txt", "branch\n");
  return { origin, pusher, work };
}

describe("shellGit", () => {
  test("branchHead reads the branch's head on origin without fetching, and null when origin has no such branch (PBI 423)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    assert.equal(await g.branchHead(), null);
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const pushed = git(work, "rev-parse", "HEAD");
    commit(work, "c.txt", "not pushed\n");
    assert.equal(await g.branchHead(), pushed);
  });

  test("onTopOf puts reworded work back on the branch's tip, with its files unchanged, for one new commit (PBI 614)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    const first = commit(work, "b.txt", "tests\n");
    assert.equal(await g.pushedTip(), null);
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const tip = git(work, "rev-parse", "HEAD");
    assert.equal(await g.pushedTip(), tip);
    git(work, "commit", "-q", "--amend", "-m", "b.txt, reworded");
    commit(work, "c.txt", "pass\n");
    writeFileSync(join(work, "d.txt"), "not committed\n");
    const tree = git(work, "rev-parse", "HEAD^{tree}");
    const lost = await g.onTopOf(tip);
    assert.deepEqual(lost, [{ sha: first, subject: "b.txt" }]);
    assert.equal(git(work, "rev-parse", "HEAD"), tip);
    assert.equal(git(work, "write-tree"), tree);
    await g.commitAll("green: implementation");
    assert.equal(git(work, "log", "--format=%s", `${tip}..HEAD`), "green: implementation");
    assert.equal(git(work, "diff", "--name-only", tip, "HEAD"), "c.txt\nd.txt");
  });

  test("onTopOf adds no commit that deletes later pushed work when an earlier pushed commit was reworded (PBI 614)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    commit(work, "a.txt", "red\n");
    commit(work, "b.txt", "green\n");
    commit(work, "c.txt", "review fix\n");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const tip = git(work, "rev-parse", "HEAD");
    const [c, b, a] = git(work, "rev-list", "HEAD").split("\n");
    const a2 = git(work, "commit-tree", `${a}^{tree}`, "-p", `${a}^`, "-m", "a.txt, reworded");
    const b2 = git(work, "commit-tree", `${b}^{tree}`, "-p", a2, "-m", "b.txt");
    const c2 = git(work, "commit-tree", `${c}^{tree}`, "-p", b2, "-m", "c.txt");
    git(work, "reset", "-q", "--soft", c2);
    assert.equal((await g.onTopOf(tip)).length, 3);
    await g.commitAll("self-review: fixes");
    assert.equal(git(work, "rev-parse", "HEAD"), tip);
  });

  test("onTopOf names every commit a squash rewrote and leaves HEAD at the tip when the files match it (PBI 614)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    const a = commit(work, "b.txt", "one\n");
    const b = commit(work, "c.txt", "two\n");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    git(work, "reset", "-q", "--soft", "HEAD~2");
    git(work, "commit", "-q", "-m", "squashed");
    assert.deepEqual((await g.onTopOf(b)).map((c) => c.sha), [a, b]);
    assert.equal(git(work, "rev-parse", "HEAD"), b);
  });

  test("onTopOf changes nothing when the agent only added commits (PBI 614)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const tip = git(work, "rev-parse", "HEAD");
    commit(work, "b.txt", "one\n");
    git(work, "commit", "-q", "--amend", "-m", "b.txt, amended");
    const head = git(work, "rev-parse", "HEAD");
    assert.deepEqual(await g.onTopOf(tip), []);
    assert.equal(git(work, "rev-parse", "HEAD"), head);
  });

  test("historyFrom says a branch that only adds commits on top of the pushed tip adds (PBI 741)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const tip = git(work, "rev-parse", "HEAD");
    assert.equal(await g.historyFrom(tip), "adds");
    commit(work, "b.txt", "one\n");
    assert.equal(await g.historyFrom(tip), "adds");
  });

  test("historyFrom says an amend that keeps the pushed commit's message amends (PBI 741)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    commit(work, "b.txt", "one\n");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const tip = git(work, "rev-parse", "HEAD");
    writeFileSync(join(work, "c.txt"), "the fix\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "--amend", "--no-edit");
    assert.equal(await g.historyFrom(tip), "amends");
  });

  test("historyFrom says a reword, a squash or a dropped pushed commit rewrites (PBI 741)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    commit(work, "b.txt", "one\n");
    commit(work, "c.txt", "two\n");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const tip = git(work, "rev-parse", "HEAD");
    git(work, "commit", "-q", "--amend", "-m", "c.txt, reworded");
    assert.equal(await g.historyFrom(tip), "rewrites");
    git(work, "reset", "-q", "--hard", tip);
    git(work, "reset", "-q", "--soft", "HEAD~2");
    git(work, "commit", "-q", "-m", "squashed");
    assert.equal(await g.historyFrom(tip), "rewrites");
    git(work, "reset", "-q", "--hard", `${tip}~1`);
    assert.equal(await g.historyFrom(tip), "rewrites");
  });

  test("fetchBase fetches the base and returns the commit it fetched", async () => {
    const { pusher, work } = repos();
    const b1 = commit(pusher, "b.txt", "base\n");
    git(pusher, "push", "-q", "origin", "main");
    assert.equal(await shellGit(work, "feature").fetchBase("main"), b1);
  });

  test("mergeAt merges the commit it's given without fetching, so a base that moved since isn't merged", async () => {
    const { pusher, work } = repos();
    const b1 = commit(pusher, "b.txt", "base\n");
    git(pusher, "push", "-q", "origin", "main");
    const g = shellGit(work, "feature");
    const at = await g.fetchBase("main");
    const b2 = commit(pusher, "a.txt", "base moved on\n");
    git(pusher, "push", "-q", "origin", "main");
    assert.deepEqual(await g.mergeAt("main", at), []);
    git(work, "merge-base", "--is-ancestor", b1, "HEAD");
    assert.throws(() => git(work, "merge-base", "--is-ancestor", b2, "HEAD"));
    assert.throws(() => git(work, "cat-file", "-e", b2), "the cell fetched the base again");
    assert.match(git(work, "log", "-1", "--format=%s"), /main/);
  });

  test("mergeAt returns the conflicting paths, and a merge left half done is still a conflict", async () => {
    const { pusher, work } = repos();
    commit(pusher, "a.txt", "base\n");
    git(pusher, "push", "-q", "origin", "main");
    const g = shellGit(work, "feature");
    const at = await g.fetchBase("main");
    assert.deepEqual(await g.mergeAt("main", at), ["a.txt"]);
    assert.deepEqual(await g.mergeAt("main", at), ["a.txt"]);
  });

  test("mergeAt finds nothing to merge once the commit is merged", async () => {
    const { pusher, work } = repos();
    commit(pusher, "b.txt", "base\n");
    git(pusher, "push", "-q", "origin", "main");
    const g = shellGit(work, "feature");
    const at = await g.fetchBase("main");
    assert.deepEqual(await g.mergeAt("main", at), []);
    const head = await g.head();
    assert.deepEqual(await g.mergeAt("main", at), []);
    assert.equal(await g.head(), head);
  });
});

const failed = (stderr: string, code: number | null = 128, killed = false) =>
  Object.assign(new Error(`Command failed: git push\n${stderr}`), { code, killed, signal: killed ? "SIGTERM" : null, stderr, stdout: "" });

const NETWORK = [
  "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
  "fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443 after 3 ms: Couldn't connect to server",
  "error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: the remote end hung up unexpectedly",
  "fatal: unable to access 'https://github.com/a/b.git/': CONNECT tunnel failed, response 502",
  "error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503",
  "fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 504",
  "fatal: unable to access 'https://github.com/a/b.git/': Operation timed out after 300000 milliseconds",
];
const NOT = [
  " ! [rejected]        HEAD -> b (fetch first)\nerror: failed to push some refs",
  "fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403",
  "fatal: couldn't find remote ref nope",
];

test("git failures on the network, a proxy 5xx or a timeout are network faults", () => {
  for (const s of NETWORK) assert.ok(gitNetworkFault(failed(s)), s);
  assert.ok(gitNetworkFault(failed("", null, true)), "killed by its time limit");
});

test("a rejected push, a 403 or a missing ref isn't", () => {
  for (const s of NOT) assert.ok(!gitNetworkFault(failed(s, s.includes("rejected") ? 1 : 128)), s);
  assert.ok(!gitNetworkFault(new Error("boom")));
});

function scripted(faults: (string | null)[]) {
  const runs: string[][] = [];
  const slept: number[] = [];
  const exec: GitExec = async (args) => {
    runs.push(args);
    if (args[0] === "push" || args[0] === "fetch") {
      const n = runs.filter((a) => a[0] === args[0]).length - 1;
      const f = faults[Math.min(n, faults.length - 1)];
      if (f) throw failed(f, f.includes("rejected") ? 1 : 128);
    }
    return { stdout: "", stderr: "" };
  };
  return { runs, slept, git: shellGit("/nowhere", "b", { exec, sleep: async (ms) => void slept.push(ms) }) };
}

test("a push that fails on the network is tried again and goes through", async () => {
  const s = scripted([NETWORK[2], null]);
  await s.git.push();
  assert.equal(s.runs.filter((a) => a[0] === "push").length, 2);
  assert.equal(s.slept.length, 1);
});

test("a fetch that fails on the network every time ends with NetworkError naming git fetch and the tries", async () => {
  const s = scripted([NETWORK[4]]);
  await assert.rejects(s.git.fetchBase("main"), (e: unknown) => e instanceof NetworkError && /^git fetch failed on a network or GitHub error after 5 tries/.test(e.message));
  assert.ok(s.slept.reduce((a, b) => a + b, 0) >= 120_000);
});

test("a push rejected after a network failure isn't tried again", async () => {
  const s = scripted([NETWORK[2], NOT[0]]);
  await assert.rejects(s.git.push(), (e: unknown) => !(e instanceof NetworkError) && /rejected/.test(String(e)));
  assert.equal(s.runs.filter((a) => a[0] === "push").length, 2);
});

test("a push whose fence aborts while it waits to retry stops there and pushes no more", async () => {
  const fence = new AbortController();
  const runs: string[][] = [];
  const exec: GitExec = async (args) => { runs.push(args); throw failed(NETWORK[2]); };
  const lost = new Error("lease lost");
  const git = shellGit("/nowhere", "b", { exec, sleep: async () => { fence.abort(lost); } });
  await assert.rejects(git.push({ signal: fence.signal }), (e: unknown) => e === lost);
  assert.equal(runs.length, 1);
});

test("a push in flight gets the fence's signal, and a try it kills isn't retried", async () => {
  const fence = new AbortController();
  const lost = new Error("lease lost");
  let n = 0;
  const exec: GitExec = (_args, opts) => new Promise((_r, reject) => {
    n++;
    assert.equal(opts.signal, fence.signal);
    opts.signal!.addEventListener("abort", () => reject(failed("", null, true)), { once: true });
    fence.abort(lost);
  });
  const git = shellGit("/nowhere", "b", { exec, sleep: async () => {} });
  await assert.rejects(git.push({ signal: fence.signal }), (e: unknown) => e === lost);
  assert.equal(n, 1);
});

test("a push checks the lease before each retry, and a lease check that fails pushes no more", async () => {
  const runs: string[][] = [];
  const exec: GitExec = async (args) => { runs.push(args); throw failed(NETWORK[2]); };
  const lost = new Error("409 lease lost");
  let checks = 0;
  const git = shellGit("/nowhere", "b", { exec, sleep: async () => {} });
  await assert.rejects(git.push({ beforeRetry: async () => { if (++checks === 2) throw lost; } }), (e: unknown) => e === lost);
  assert.equal(runs.length, 2);
  assert.equal(checks, 2);
});

// PBI 734: a push the repo host rejects fails with PushRejected, which holds git's line for the rejected ref.
describe("a push the repo host rejects (PBI 734)", () => {
  test("a push someone else's commit made non-fast-forward throws PushRejected with git's line, naming it non-fast-forward, tried once", async () => {
    const { work } = repos();
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const other = join(work, "..", "other");
    git(join(work, ".."), "clone", "-q", "-b", "feature", join(work, "..", "origin.git"), other);
    git(other, "config", "user.email", "o@example.com");
    git(other, "config", "user.name", "o");
    commit(other, "o.txt", "someone else\n");
    git(other, "push", "-q", "origin", "feature");
    commit(work, "w.txt", "the cell's work\n");
    let pushes = 0;
    const real: GitExec = (args, opts) => new Promise((resolve, reject) =>
      execFile("git", args, { cwd: opts.cwd }, (e, stdout, stderr) => (e ? reject(Object.assign(e, { stderr })) : resolve({ stdout, stderr }))));
    const g = shellGit(work, "feature", { exec: (args, opts) => { if (args[0] === "push") pushes++; return real(args, opts); }, sleep: async () => {} });
    await assert.rejects(g.push(), (e: unknown) => {
      assert.ok(e instanceof PushRejected, String(e));
      assert.match(e.line, /^! \[rejected\]\s+HEAD -> feature \(fetch first\)$/);
      assert.ok(e.message.includes(e.line), e.message);
      assert.match(e.message, /\bnon-fast-forward\b/);
      return true;
    });
    assert.equal(pushes, 1);
  });

  test("a rejection names non-fast-forward for git's fetch first and non-fast-forward, and keeps a hook's reason as git gave it", async () => {
    const cases: [string, RegExp][] = [
      [" ! [rejected]        HEAD -> b (fetch first)\nerror: failed to push some refs\nhint: Updates were rejected", /non-fast-forward.*! \[rejected\]\s+HEAD -> b \(fetch first\)/s],
      [" ! [rejected]        HEAD -> b (non-fast-forward)\nerror: failed to push some refs", /non-fast-forward.*! \[rejected\]\s+HEAD -> b \(non-fast-forward\)/s],
      [" ! [remote rejected] HEAD -> b (protected branch hook declined)\nerror: failed to push some refs", /^(?!.*non-fast-forward).*! \[remote rejected\] HEAD -> b \(protected branch hook declined\)/s],
    ];
    for (const [stderr, message] of cases) {
      const s = scripted([stderr]);
      await assert.rejects(s.git.push(), (e: unknown) => e instanceof PushRejected && message.test(e.message));
      assert.equal(s.runs.filter((a) => a[0] === "push").length, 1);
    }
  });

  test("a push that fails without a rejected ref throws git's error as it was", async () => {
    const s = scripted(["fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403"]);
    await assert.rejects(s.git.push(), (e: unknown) => !(e instanceof PushRejected) && /403/.test(String(e)));
  });
});
