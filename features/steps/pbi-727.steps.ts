// Step definitions for features/pbi-727-pr-review-diffs-a-pushed-commit.feature.
//
// The @engine scenarios run the engine through PBI 18's harness, with PBI 128's fake repo host (PR 57 on "acme/app"),
// scripted PR reviewer and PR addresser, on a run whose claim starts at pr-review with PR 57 open. On top of them:
// - The repo host's copy of the PR's branch is the bare origin's item branch. Before each diffLines, the fake's
//   `branches` entry for the PR's branch (`acme/app@<branch>`) is set to origin's first-parent line of that branch,
//   oldest first, less any commit a step says the host lost. The fake then answers, so a commit the cell hasn't pushed
//   is one the fake's branch doesn't hold, and the fake refuses its diff as GitHub does.
// - Every diffLines call and every posted review is recorded in order, with origin's head of the item branch when it
//   came, and whether the commit asked about was on the branch the host held then.
// - "main gained a commit since the branch last merged it" pushes a commit to origin's main, so the claim's base merge
//   makes a merge commit only the cell's clone holds. With a conflict, the item's branch first gets its own
//   "src/app.ts", pushed, and main changes it too; the merge agent, the scripted agent while the engine reports the
//   `merge` stage started, writes a resolution, adds it and commits the merge.
// - "the PR review attempt" is the claim's pr-review attempts: it failed when one ended failed, and its message is the
//   failed report's message.
//
// The @adapter scenario runs the factory's own GitHub adapter, githubRepoHost on TimedOctokit, against a stand-in for
// GitHub on a free port: PR 57's base is "main", and a compare of "main...c0ffee1" answers 404 {"message":"Not Found"}.
//
// The @ac-3 scenarios read the fake repo host itself. The first holds PR 57 with its branch's commits in `branches`
// and a diff for each in `diffs`, and asks for the diff of a commit the branch doesn't hold. The second runs the
// factory's unit tests that use the fake repo host's diffLines: every src test file that names both `fakeRepoHost`
// and `diffLines`, each with `node --test`, loaded behind features/fixtures/pbi-727-fake-hook.ts. The hook records each
// diffLines call the fake refuses, with its commit and message. "One of them asks the fake for a diff at a commit it
// doesn't know" is a file in which the fake refused a call. "That test checks the failure's message" is that the file
// fails when the hook swaps the refusal's message for one that names no commit and gives no reason. "That test passes"
// is that the file passes as it is.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRepoHost } from "../../src/adapters/fake.ts";
import { githubRepoHost, type AppLike } from "../../src/adapters/github/repo-host.ts";
import { TimedOctokit } from "../../src/adapters/github/rate-limit.ts";
import { ctx as pr128, posted, raise, review, type Ctx as ReviewCtx } from "./pbi-128.steps.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const REPO = "acme/app";
const BRANCH = "factory/pbi-482-r1";
const PR = 57;
const LONG = { timeout: 180_000 };
const repoRoot = process.cwd();
const HOOK = join(repoRoot, "features/fixtures/pbi-727-fake-hook.ts");

type DiffCall = { order: number; commitSha: string; originHead: string; held: boolean; failed: string | null };
type PostCall = { order: number; commitSha: string; originHead: string };
type UnitRun = { file: string; passed: boolean; refusals: { commitSha: string; message: string }[]; mutantPassed: boolean | null; output: string };

type Ctx = {
  run?: CellCtx;
  order: number;
  diffCalls: DiffCall[];
  posts: PostCall[];
  /** Commits the repo host has lost, which its copy of the branch leaves out. */
  lost: Set<string>;
  /** The finding the scenario named, which "that finding" means. */
  finding: string | null;
  server?: Server;
  url?: string;
  /** The question a scenario asked of a repo host, and how it ended. */
  result?: unknown;
  error?: unknown;
  asked: boolean;
  units?: UnitRun[];
  scratch?: string;
};

function mine(world: object): Ctx {
  const w = world as { pbi727?: Ctx };
  w.pbi727 ??= { order: 0, diffCalls: [], posts: [], lost: new Set(), finding: null, asked: false };
  return w.pbi727;
}

/** True when a PBI 727 engine scenario set up the run, so steps it shares with PBI 331 act on it. */
export const pbi727 = {
  active(world: object): boolean {
    return !!(world as { pbi727?: Ctx }).pbi727?.run;
  },
  async runClaim(world: object): Promise<void> {
    await runTheCell(world);
  },
  resolves(world: object, path: string): void {
    resolves(world, path);
  },
};

After(async function () {
  const m = (this as { pbi727?: Ctx }).pbi727;
  if (!m) return;
  if (m.server) await new Promise<void>((r) => m.server!.close(() => r()));
  if (m.scratch) rmSync(m.scratch, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const short = (sha: string) => sha.slice(0, 7);

function cell(world: object): CellCtx {
  const run = mine(world).run;
  assert.ok(run, "no run was set up");
  return run;
}

function originHead(run: CellCtx): string {
  return git(run.root, "--git-dir", run.origin, "rev-parse", BRANCH);
}

/** The commits the repo host holds on the PR's branch: origin's first-parent line, oldest first, less any it lost. */
function hostBranch(world: object): string[] {
  const run = cell(world);
  const line = git(run.root, "--git-dir", run.origin, "rev-list", "--reverse", "--first-parent", BRANCH).split("\n").filter(Boolean);
  return line.filter((s) => !mine(world).lost.has(s));
}

// ---- the engine's run ----

Given("item 727's run resumes at the PR review, with open PR {int}", function (n: number) {
  assert.equal(n, PR);
  resumeAtPrReview(this);
});

/**
 * Sets up a run whose claim starts at pr-review with PR 57 open, on PBI 128's fake repo host, scripted PR reviewer and
 * PR addresser, with this file's repo host wrapper. PBI 838's engine scenarios start from it too, so this file's Thens
 * about the PR review attempt and "the cell runs the claim" act on their run.
 */
export function resumeAtPrReview(world: object): CellCtx {
  const m = mine(world);
  const run = setUp(world, "pr-review", true);
  run.prNumber = PR;
  m.run = run;
  const c = pr128(world);
  const host = c.host;
  const inner = run.repoHost!;
  run.repoHost = new Proxy(inner, {
    get(target, key, receiver) {
      if (key === "diffLines") {
        return async (repo: string, prNumber: number, commitSha: string) => {
          const branch = hostBranch(world);
          host.branches.set(`${REPO}@${BRANCH}`, branch);
          const call: DiffCall = { order: ++m.order, commitSha, originHead: originHead(run), held: branch.includes(commitSha), failed: null };
          m.diffCalls.push(call);
          try {
            return await host.diffLines(repo, prNumber, commitSha);
          } catch (e) {
            call.failed = e instanceof Error ? e.message : String(e);
            throw e;
          }
        };
      }
      if (key === "postReview") {
        const post = Reflect.get(target, key, receiver) as (p: { commitSha: string }) => Promise<unknown>;
        return async (p: { commitSha: string }) => {
          m.posts.push({ order: ++m.order, commitSha: p.commitSha, originHead: originHead(run) });
          return post(p);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  }) as unknown as Record<string, unknown>;
  return run;
}

/** Pushes a commit with `files` to origin's main from a clone of its own. */
function moveMain(run: CellCtx, files: Record<string, string>) {
  const tmp = mkdtempSync(join(run.root, "main-"));
  git(run.root, "clone", "-q", "-b", "main", run.origin, tmp);
  git(tmp, "config", "user.email", "someone@example.com");
  git(tmp, "config", "user.name", "someone");
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(tmp, p, ".."), { recursive: true });
    writeFileSync(join(tmp, p), t);
  }
  git(tmp, "add", "-A");
  git(tmp, "commit", "-q", "-m", "main moves on");
  git(tmp, "push", "-q", "origin", "main");
}

Given("{string} gained a commit since the branch last merged it, so the claim's base merge makes a new commit", function (base: string) {
  assert.equal(base, "main");
  moveMain(cell(this), { "base.txt": "moved on\n" });
});

Given("the base merge doesn't conflict", function () {
  const run = cell(this);
  const r = spawnSync("git", ["--git-dir", run.origin, "merge-tree", "--write-tree", BRANCH, "main"], { cwd: run.root, encoding: "utf8" });
  assert.equal(r.status, 0, `merging main into the item's branch conflicts: ${r.stdout}${r.stderr}`);
});

Given("{string} gained a commit since the branch last merged it, which conflicts with the branch in {string}", function (base: string, path: string) {
  assert.equal(base, "main");
  const run = cell(this);
  // The branch's own version of the file, pushed before the claim.
  mkdirSync(join(run.dir, path, ".."), { recursive: true });
  writeFileSync(join(run.dir, path), "export const side = 'branch';\n");
  git(run.dir, "add", "-A");
  git(run.dir, "commit", "-q", "-m", "the branch's work");
  git(run.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  run.startHead = git(run.dir, "rev-parse", "HEAD");
  moveMain(run, { [path]: "export const side = 'base';\n" });
  const r = spawnSync("git", ["--git-dir", run.origin, "merge-tree", "--write-tree", "--name-only", "--no-messages", BRANCH, "main"], { cwd: run.root, encoding: "utf8" });
  assert.equal(r.status, 1, `merging main into the item's branch doesn't conflict: ${r.stdout}${r.stderr}`);
  assert.deepEqual(r.stdout.split("\n").slice(1).filter(Boolean), [path]);
});

function resolves(world: object, path: string) {
  const run = cell(world);
  const prev = run.agent;
  run.agent = async (a, base) => {
    if (run.stage === "merge") {
      writeFileSync(join(a.cwd, path), "export const side = 'branch and base';\n");
      git(a.cwd, "add", "-A");
      git(a.cwd, "commit", "-q", "--no-edit");
      return base(a);
    }
    return prev ? prev(a, base) : base(a);
  };
}

Given("{string} hasn't moved since the branch last merged it", function (base: string) {
  assert.equal(base, "main");
  const run = cell(this);
  const main = git(run.root, "--git-dir", run.origin, "rev-parse", "main");
  assert.ok(spawnSync("git", ["--git-dir", run.origin, "merge-base", "--is-ancestor", main, BRANCH]).status === 0, "the item's branch doesn't hold main");
});

Given("the repo host has lost the commit at the head of PR {int}'s branch, so it can't give that commit's diff", function (n: number) {
  assert.equal(n, PR);
  const m = mine(this);
  m.lost.add(originHead(cell(this)));
});

Given("the PR reviewer reports a finding {string} on line {int} of {string}", function (body: string, line: number, path: string) {
  raise(pr128(this), 1, { path, line, body });
  mine(this).finding = body;
});

Given("the PR reviewer reports no finding", function () {
  review(pr128(this), 1).clean = true;
});

// ---- the engine's Thens ----

function reviews(world: object) {
  return posted(pr128(world));
}

/** The first posted review that carries the scenario's finding, as a line comment or in its summary. */
function thatReview(world: object) {
  const m = mine(world);
  assert.ok(m.finding, "no finding was named");
  const i = reviews(world).findIndex((r) => r.body.includes(m.finding!) || r.comments.some((x) => x.body.includes(m.finding!)));
  assert.ok(i >= 0, `the factory posted no review with "${m.finding}" on PR ${PR}${failure(world)}`);
  return { review: reviews(world)[i], post: m.posts[i] };
}

function failure(world: object): string {
  const run = cell(world);
  const failed = prReviewEnds(run).filter((b) => b.status === "failed");
  return [
    failed.length ? `; a pr-review attempt failed: ${failed.map((b) => b.message).join(" | ")}` : "",
    run.error ? `; the cell failed: ${run.error instanceof Error ? run.error.message : String(run.error)}` : "",
  ].join("");
}

function prReviewEnds(run: CellCtx): Record<string, any>[] {
  return run.calls.filter((x) => x.route === "/stage" && x.body.stageId === "pr-review" && x.body.status !== "started").map((x) => x.body);
}

Then("the factory posted a review with that finding on PR {int}", function (n: number) {
  assert.equal(n, PR);
  thatReview(this);
});

Then("the factory posted a review on PR {int}", function (n: number) {
  assert.equal(n, PR);
  assert.ok(reviews(this).length > 0, `the factory posted no review on PR ${PR}${failure(this)}`);
});

Then("the commit that review is at is the head of PR {int}'s branch on the repo host", function (n: number) {
  assert.equal(n, PR);
  const m = mine(this);
  const at = m.finding ? thatReview(this) : { review: reviews(this)[0], post: m.posts[0] };
  assert.ok(at.review && at.post, `the factory posted no review on PR ${PR}${failure(this)}`);
  assert.equal(at.post.commitSha, at.review.commitSha);
  assert.equal(short(at.review.commitSha), short(at.post.originHead),
    `the review is at ${short(at.review.commitSha)}, but the head of PR ${PR}'s branch on the repo host was ${short(at.post.originHead)} when it was posted`);
});

Then("the PR reviewer was asked to review that same commit", function () {
  const { review: r } = thatReview(this);
  const first = pr128(this).reviewerCalls[0];
  assert.ok(first, "the PR reviewer never ran");
  assert.ok(first.prompt.includes(r.commitSha), `the PR reviewer was asked to review ${first.head.slice(0, 7)}, not ${short(r.commitSha)}`);
});

Then("the PR review attempt didn't fail", function () {
  const run = cell(this);
  const failed = prReviewEnds(run).filter((b) => b.status === "failed");
  assert.deepEqual(failed.map((b) => b.message), [], "a pr-review attempt failed");
  assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
});

Then("before posting its review the factory read PR {int}'s diff at the head of PR {int}'s branch on the repo host", function (n: number, n2: number) {
  assert.equal(n, PR);
  assert.equal(n2, PR);
  const m = mine(this);
  const post = m.posts[0];
  assert.ok(post, `the factory posted no review on PR ${PR}${failure(this)}`);
  const before = m.diffCalls.filter((d) => d.order < post.order);
  assert.ok(before.length > 0, "the factory read no diff before posting its review");
  const at = before.at(-1)!;
  assert.equal(short(at.commitSha), short(at.originHead),
    `the factory read the diff at ${short(at.commitSha)}, but the head of PR ${PR}'s branch on the repo host was ${short(at.originHead)}`);
  assert.equal(at.commitSha, post.commitSha, `the factory read the diff at ${short(at.commitSha)} and posted its review at ${short(post.commitSha)}`);
});

Then("it never asked the repo host for the diff of a commit the repo host doesn't have", function () {
  const missing = mine(this).diffCalls.filter((d) => !d.held);
  assert.deepEqual(missing.map((d) => short(d.commitSha)), [], "the factory asked the repo host for the diff of a commit it doesn't have");
});

Then("the PR review attempt fails", function () {
  const failed = prReviewEnds(cell(this)).filter((b) => b.status === "failed");
  assert.ok(failed.length > 0, `no pr-review attempt failed: they ended ${JSON.stringify(prReviewEnds(cell(this)).map((b) => b.status))}`);
});

function failedMessage(world: object): string {
  const failed = prReviewEnds(cell(world)).filter((b) => b.status === "failed");
  assert.ok(failed.length > 0, "no pr-review attempt failed");
  return String(failed.at(-1)!.message ?? "");
}

Then("the attempt's message names the commit whose diff the factory asked for", function () {
  const asked = mine(this).diffCalls.at(-1);
  assert.ok(asked, "the factory asked the repo host for no diff");
  const message = failedMessage(this);
  assert.ok(message.includes(short(asked.commitSha)), `the attempt's message doesn't name ${short(asked.commitSha)}: ${message}`);
});

const DOESNT_HAVE = /\b(doesn't|does not|don't|do not) have\b/i;

Then("the attempt's message says the repo host doesn't have that commit", function () {
  const message = failedMessage(this);
  assert.match(message, DOESNT_HAVE, `the attempt's message doesn't say the repo host doesn't have the commit: ${message}`);
});

Then("the factory posted no review on PR {int}", function (n: number) {
  assert.equal(n, PR);
  assert.deepEqual(reviews(this).map((r) => short(r.commitSha)), [], `the factory posted a review on PR ${PR}`);
});

// ---- the GitHub adapter against a stand-in ----

Given("GitHub doesn't have commit {string}, so it answers 404 {string} to a compare of {string}", async function (sha: string, text: string, basehead: string) {
  const m = mine(this);
  assert.equal(basehead, `main...${sha}`);
  m.server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "").split("?")[0]);
    const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && path === `/repos/${REPO}/pulls/${PR}`) {
      return json(200, { number: PR, state: "open", base: { ref: "main" }, head: { ref: "factory/pbi-727-r1", sha: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d" } });
    }
    if (req.method === "GET" && path === `/repos/${REPO}/compare/${basehead}`) {
      return json(404, { message: text, documentation_url: "https://docs.github.com/rest/commits/commits#compare-two-commits", status: "404" });
    }
    json(404, { message: "Not Found", status: "404" });
  });
  await new Promise<void>((r) => m.server!.listen(0, "127.0.0.1", () => r()));
  m.url = `http://127.0.0.1:${(m.server.address() as AddressInfo).port}`;
});

When("the factory asks GitHub for PR {int}'s diff at commit {string}", async function (n: number, sha: string) {
  const m = mine(this);
  assert.ok(m.url, "no stand-in for GitHub was started");
  const app: AppLike = {
    octokit: new TimedOctokit({ baseUrl: m.url }),
    getInstallationOctokit: async () => new TimedOctokit({ baseUrl: m.url, auth: "ghs_standin" }),
  };
  await ask(m, () => githubRepoHost(app, 4242).diffLines(REPO, n, sha));
});

async function ask(m: Ctx, q: () => Promise<unknown>) {
  m.asked = true;
  try {
    m.result = await q();
  } catch (e) {
    m.error = e;
  }
}

Then("the question fails", function () {
  const m = mine(this);
  assert.ok(m.asked, "no question was asked");
  assert.ok(m.error !== undefined, `the question didn't fail: it answered ${JSON.stringify(m.result)}`);
});

function errorMessage(world: object): string {
  const e = mine(world).error;
  assert.ok(e !== undefined, "the question didn't fail");
  return e instanceof Error ? e.message : String(e);
}

Then("the failure's message names commit {string}", function (sha: string) {
  const message = errorMessage(this);
  assert.ok(message.includes(sha), `the failure's message doesn't name ${sha}: ${message}`);
});

Then("the failure's message says GitHub doesn't have that commit", function () {
  const message = errorMessage(this);
  assert.match(message, /GitHub\b.*\b(doesn't|does not) have\b/i, `the failure's message doesn't say GitHub doesn't have the commit: ${message}`);
});

Then("the failure's message says the repo host doesn't have that commit", function () {
  const message = errorMessage(this);
  assert.match(message, DOESNT_HAVE, `the failure's message doesn't say the repo host doesn't have the commit: ${message}`);
});

// ---- the fake repo host ----

Given("the fake repo host holds PR {int}, whose branch has no commit {string}", function (n: number, sha: string) {
  const host = fakeRepoHost();
  const branch = "factory/pbi-727-r1";
  host.prs.push({
    number: n, repo: REPO, branch, base: "main", title: "Item 727", body: "", headSha: "b2b2b2b", open: true, merged: false,
    mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
  });
  const commits = ["a1a1a1a", "b2b2b2b"];
  assert.ok(!commits.includes(sha));
  host.branches.set(`${REPO}@${branch}`, commits);
  for (const c of commits) host.diffs.set(`${REPO}#${n}@${c}`, [{ path: "src/totals.ts", from: 1, to: 20 }]);
  (this as { pbi727Host?: typeof host }).pbi727Host = host;
});

When("a test asks the fake repo host for PR {int}'s diff at commit {string}", async function (n: number, sha: string) {
  const host = (this as { pbi727Host?: ReturnType<typeof fakeRepoHost> }).pbi727Host;
  assert.ok(host, "no fake repo host was set up");
  await ask(mine(this), () => host.diffLines(REPO, n, sha));
});

// ---- the factory's unit tests ----

/** The src test files that use the fake repo host's diffLines. */
function unitTestFiles(): string[] {
  const src = join(repoRoot, "src");
  return (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => join(src, f))
    .filter((f) => {
      const text = readFileSync(f, "utf8");
      return text.includes("fakeRepoHost") && text.includes("diffLines");
    })
    .sort();
}

function runUnit(file: string, log: string, mutant: boolean): { passed: boolean; output: string } {
  if (existsSync(log)) rmSync(log);
  const r = spawnSync(process.execPath, ["--import", HOOK, "--test", file], {
    cwd: repoRoot, encoding: "utf8", timeout: 300_000,
    env: { ...process.env, PBI727_LOG: log, PBI727_MUTANT: mutant ? "1" : "0" },
  });
  return { passed: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) };
}

Given("the factory's unit tests", function () {
  const m = mine(this);
  m.scratch = mkdtempSync(join(tmpdir(), "pbi727-"));
});

When("they run", { timeout: 900_000 }, function () {
  const m = mine(this);
  assert.ok(m.scratch, "no unit tests were set up");
  const log = join(m.scratch, "refusals.jsonl");
  m.units = unitTestFiles().map((file) => {
    const first = runUnit(file, log, false);
    const refusals = existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { commitSha: string; message: string })
      : [];
    const mutantPassed = refusals.length ? runUnit(file, log, true).passed : null;
    return { file, passed: first.passed, refusals, mutantPassed, output: first.output };
  });
});

function refusing(world: object): UnitRun[] {
  const units = mine(world).units;
  assert.ok(units, "the unit tests didn't run");
  return units.filter((u) => u.refusals.length > 0);
}

Then("one of them asks the fake repo host for a PR's diff at a commit the fake doesn't know", function () {
  const units = mine(this).units ?? [];
  assert.ok(refusing(this).length > 0,
    `no unit test asked the fake repo host for a diff it refused; the test files that use its diffLines: ${JSON.stringify(units.map((u) => u.file.slice(repoRoot.length + 1)))}`);
});

Then("that test checks the failure's message names the commit and says the repo host doesn't have it", function () {
  const units = refusing(this);
  assert.ok(units.length > 0, "no unit test asked the fake repo host for a diff it refused");
  const named = units.filter((u) => u.refusals.some((r) => r.message.includes(r.commitSha) && DOESNT_HAVE.test(r.message)));
  assert.ok(named.length > 0, `the fake's refusals don't name the commit and say it doesn't have it: ${JSON.stringify(units.flatMap((u) => u.refusals))}`);
  assert.ok(named.some((u) => u.mutantPassed === false),
    `${named.map((u) => u.file.slice(repoRoot.length + 1)).join(", ")} still passes when the fake's refusal names no commit and gives no reason`);
});

Then("that test passes", function () {
  const units = refusing(this).filter((u) => u.mutantPassed === false);
  assert.ok(units.length > 0, "no unit test checks the fake's refusal");
  const failed = units.filter((u) => !u.passed);
  assert.ok(failed.length < units.length, `the unit tests failed:\n${failed.map((u) => `${u.file}\n${u.output}`).join("\n")}`);
});
