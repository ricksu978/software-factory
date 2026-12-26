import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { gitNetworkFault, shellGit, type GitExec } from "./git.ts";
import { NetworkError, RateLimitedCall, rateLimitedLine } from "./retry.ts";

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

  test("uncommitted lists every modified, deleted, staged, renamed and untracked path, and no ignored one (PBI 535)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    assert.deepEqual(await g.uncommitted(), []);
    writeFileSync(join(work, ".gitignore"), "dist/\n");
    commit(work, "b.txt", "b\n");
    commit(work, "c.txt", "c\n");
    commit(work, "e.txt", "e\n");
    assert.deepEqual(await g.uncommitted(), []);
    writeFileSync(join(work, "a.txt"), "edited\n");
    rmSync(join(work, "b.txt"));
    writeFileSync(join(work, "c.txt"), "staged\n");
    git(work, "add", "c.txt");
    git(work, "mv", "e.txt", "moved name.txt");
    mkdirSync(join(work, "notes"));
    writeFileSync(join(work, "notes", "todo.md"), "new\n");
    mkdirSync(join(work, "dist"));
    writeFileSync(join(work, "dist", "out.js"), "built\n");
    const head = git(work, "rev-parse", "HEAD");
    assert.deepEqual((await g.uncommitted()).sort(), ["a.txt", "b.txt", "c.txt", "e.txt", "moved name.txt", "notes/todo.md"]);
    // It only reads: nothing is staged, committed or stashed.
    assert.equal(git(work, "rev-parse", "HEAD"), head);
    assert.equal(git(work, "diff", "--cached", "--no-renames", "--name-only"), "c.txt\ne.txt\nmoved name.txt");
    assert.equal(git(work, "stash", "list"), "");
  });

  test("uncommitted names both paths of a rename in the worktree column, as after git add -N (PBI 535)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    commit(work, "e.txt", "e\n");
    renameSync(join(work, "e.txt"), join(work, "moved.txt"));
    git(work, "add", "-N", "moved.txt");
    assert.deepEqual((await g.uncommitted()).sort(), ["e.txt", "moved.txt"]);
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

  test("pushRef keeps a commit on a side ref, and fetchRef in a fresh clone returns it without moving a branch (#713)", async () => {
    const { origin, work } = repos();
    const reviewed = git(work, "rev-parse", "HEAD");
    const ref = "refs/factory/feature/self-review-1";
    await shellGit(work, "feature").pushRef(reviewed, ref);
    assert.equal(git(origin, "rev-parse", ref), reviewed);
    assert.equal(git(origin, "branch", "--list", "feature"), "", "the side ref push moved the run's branch");
    const fresh = join(origin, "..", "fresh");
    git(join(origin, ".."), "clone", "-q", "-b", "main", origin, fresh);
    const before = git(fresh, "rev-parse", "HEAD");
    assert.equal(await shellGit(fresh, "feature").fetchRef(ref), reviewed);
    assert.equal(git(fresh, "rev-parse", "HEAD"), before);
  });

  test("dropSkipMarkers rewords only the commits origin doesn't hold, keeping their files, authors and merges (#1132)", async () => {
    const { pusher, work } = repos();
    const g = shellGit(work, "feature");
    git(work, "commit", "-q", "--allow-empty", "-m", "Pushed already [skip ci]");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
    const pushed = git(work, "rev-parse", "HEAD");
    const onMain = commit(pusher, "m.txt", "main\n");
    git(pusher, "commit", "-q", "--amend", "-m", "Add refund rules [skip ci]");
    git(pusher, "push", "-q", "origin", "main");
    const mainSha = git(pusher, "rev-parse", "HEAD");
    assert.notEqual(onMain, mainSha);
    await g.mergeAt("main", await g.fetchBase("main"));
    writeFileSync(join(work, "b.txt"), "b\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "--author", "Ann <ann@example.com>", "-m", "Add b [skip ci]\n\nRefs #482\nskip-checks: true");
    commit(work, "c.txt", "c\n");
    const tree = git(work, "rev-parse", "HEAD^{tree}");
    const head = await g.dropSkipMarkers(pushed);
    assert.equal(head, git(work, "rev-parse", "HEAD"));
    assert.equal(git(work, "rev-parse", "HEAD^{tree}"), tree);
    assert.equal(git(work, "status", "--porcelain"), "");
    assert.equal(git(work, "log", "-1", "--format=%B", "HEAD~1"), "Add b skip ci\n\nRefs #482");
    assert.equal(git(work, "log", "-1", "--format=%an <%ae>", "HEAD~1"), "Ann <ann@example.com>");
    assert.equal(git(work, "log", "-1", "--format=%s", "HEAD"), "c.txt");
    git(work, "merge-base", "--is-ancestor", pushed, "HEAD");
    git(work, "merge-base", "--is-ancestor", mainSha, "HEAD");
    assert.equal(git(work, "rev-list", "--count", "--merges", "HEAD"), "1");
  });

  test("dropSkipMarkers leaves HEAD as it was when no commit to push holds a marker (#1132)", async () => {
    const { work } = repos();
    const g = shellGit(work, "feature");
    const head = commit(work, "b.txt", "b\n");
    assert.equal(await g.dropSkipMarkers(null), head);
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

  test("mergesCleanly says whether the commit merges into HEAD without a conflict, and leaves the checkout as it was (PBI 928)", async () => {
    const { pusher, work } = repos();
    commit(pusher, "b.txt", "base\n");
    git(pusher, "push", "-q", "origin", "main");
    const g = shellGit(work, "feature");
    const clean = await g.fetchBase("main");
    const head = await g.head();
    assert.equal(await g.mergesCleanly(clean), true);
    commit(pusher, "a.txt", "base moved on\n");
    git(pusher, "push", "-q", "origin", "main");
    const conflicting = await g.fetchBase("main");
    assert.equal(await g.mergesCleanly(conflicting), false);
    assert.equal(await g.head(), head);
    assert.equal(git(work, "status", "--porcelain"), "");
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

// #1167: the credential helper runs as its own process, so its refusal for the rate limit reaches the cell as a line
// in git's stderr, which comes back as the RateLimitedCall it was and isn't tried again.
for (const [what, call] of [["push", (g: ReturnType<typeof scripted>["git"]) => g.push()], ["fetch", (g: ReturnType<typeof scripted>["git"]) => g.fetchBase("main")]] as const) {
  test(`a ${what} whose token the rate limit refused throws the helper's RateLimitedCall, untried again`, async () => {
    const helper = new RateLimitedCall("POST /github-token", 5, new Date("2026-12-25T10:00:00.000Z"));
    const s = scripted([`RateLimitedCall: ${helper.message}\n${rateLimitedLine(helper)}\nfatal: could not read Username for 'https://github.com': terminal prompts disabled`]);
    await assert.rejects(call(s.git), (e: unknown) =>
      e instanceof RateLimitedCall && e.what === "POST /github-token" && e.tries === 5 && e.resetAt.toISOString() === "2026-12-25T10:00:00.000Z");
    assert.equal(s.runs.filter((a) => a[0] === what).length, 1);
    assert.equal(s.slept.length, 0);
  });
}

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

describe("head without a git process (PBI 1136)", () => {
  /** A repo whose HEAD is read by `shellGit`, behind an exec that records each git command it runs. */
  function counted(dir: string) {
    const ran: string[][] = [];
    const exec: GitExec = async (args, opts) => {
      ran.push(args);
      return { stdout: execFileSync("git", args, { cwd: opts.cwd, encoding: "utf8" }), stderr: "" };
    };
    return { g: shellGit(dir, "feature", { exec }), ran };
  }

  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "git-head-"));
    roots.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "t");
    return dir;
  }

  test("head reads a branch's loose ref, then its packed ref, starting no git process", async () => {
    const dir = repo();
    const first = commit(dir, "a.txt", "a\n");
    const { g, ran } = counted(dir);
    assert.equal(await g.head(), first);
    git(dir, "pack-refs", "--all");
    assert.equal(await g.head(), first);
    const second = commit(dir, "b.txt", "b\n");
    assert.equal(await g.head(), second);
    assert.deepEqual(ran, []);
  });

  test("dropSkipMarkers starts no git process when nothing is to push, and one when no message to push holds a marker (#1132)", async () => {
    const dir = repo();
    const tip = commit(dir, "a.txt", "a\n");
    const { g, ran } = counted(dir);
    assert.equal(await g.dropSkipMarkers(tip), tip);
    assert.deepEqual(ran, []);
    const head = commit(dir, "b.txt", "b\n");
    assert.equal(await g.dropSkipMarkers(tip), head);
    assert.equal(ran.length, 1);
  });

  test("head reads a detached HEAD, starting no git process", async () => {
    const dir = repo();
    const first = commit(dir, "a.txt", "a\n");
    commit(dir, "b.txt", "b\n");
    git(dir, "checkout", "-q", "--detach", first);
    const { g, ran } = counted(dir);
    assert.equal(await g.head(), first);
    assert.deepEqual(ran, []);
  });

  test("commitAll returns the new HEAD, read from the files", async () => {
    const dir = repo();
    commit(dir, "a.txt", "a\n");
    writeFileSync(join(dir, "c.txt"), "c\n");
    const { g, ran } = counted(dir);
    const sha = await g.commitAll("c");
    assert.equal(sha, git(dir, "rev-parse", "HEAD"));
    assert.ok(!ran.some((a) => a[0] === "rev-parse"), `commitAll ran ${JSON.stringify(ran)}`);
  });

  test("onTopOf the commit HEAD already is changes nothing, starting no git process", async () => {
    const dir = repo();
    const tip = commit(dir, "a.txt", "a\n");
    const { g, ran } = counted(dir);
    assert.deepEqual(await g.onTopOf(tip), []);
    assert.deepEqual(ran, []);
  });

  test("historyFrom the commit HEAD already is only adds, starting no git process", async () => {
    const dir = repo();
    const tip = commit(dir, "a.txt", "a\n");
    const { g, ran } = counted(dir);
    assert.equal(await g.historyFrom(tip), "adds");
    assert.deepEqual(ran, []);
  });

  test("head asks git when the files don't say it plainly, as on a branch with no commit yet", async () => {
    const dir = repo();
    const { g, ran } = counted(dir);
    await assert.rejects(g.head());
    assert.deepEqual(ran, [["rev-parse", "HEAD"]]);
  });

  test("head asks git in a checkout whose .git is a file, as a worktree's is", async () => {
    const dir = repo();
    const sha = commit(dir, "a.txt", "a\n");
    const wt = join(dir, "..", `${dir.split(/[\\/]/).pop()}-wt`);
    roots.push(wt);
    git(dir, "worktree", "add", "-q", "--detach", wt);
    const { g, ran } = counted(wt);
    assert.equal(await g.head(), sha);
    assert.deepEqual(ran, [["rev-parse", "HEAD"]]);
  });
});
