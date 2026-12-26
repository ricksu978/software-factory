// Step definitions for features/pbi-1073-merge-check-before-merging-pr-behind-base.feature, the poller's merge check.
// The scratch-tree scenarios of pbi-1073-merge-check-names-ambiguous-steps.feature are in pbi-1073-scratch.steps.ts.
//
// Every scenario runs as PBI 985's do: PBI 89's control plane on PBI 4's test database, with its fake board and fake
// repo host, and "the poller" is PBI 12's harness, the real pollOnce, on that board and host. PBI 181's merge harness
// puts each item's PR on the host, with its approvals, checks, body and merge state, and PBI 985's and PBI 168's item
// steps, PBI 317's "PR <n>'s head is commit", PBI 260's "the poller has run once" and PBI 181's and PBI 985's merge
// Thens are reused. The repo is "acme/widgets", and the PR's base is "main".
//
// The contract these steps set up, which the code reads:
// - A repo's config names its merge check with the key `merge_check` in `.factory/config.yml`, read at the tip of the
//   PR's base, which is the repo host's default branch head (`defaultBranchSha`). The value is the name of a GitHub
//   check. With no `merge_check`, a PR behind its base merges as today.
// - The repo host answers four more calls, which this file adds to the scenario's fake host until the fake and the
//   GitHub adapter have them:
//   - `holdsCommit(repo, sha, ancestor)`: whether commit `sha` holds commit `ancestor` in its history. A commit holds
//     itself, and the commits a step says it holds.
//   - `mergeIntoBranch({ repo, branch, baseSha, headSha })`: GitHub's API makes `branch` point at `baseSha`, creating
//     it if it doesn't exist, then merges `headSha` into it (`POST /repos/{repo}/merges`) and answers the merge
//     commit's sha. The PR's own branch isn't touched. The temporary branch for PR N is "merge-check/pr-N".
//   - `branchMerge(repo, branch)`: the branch's tip and, when that tip is a merge, the base and head it merged:
//     `{ sha, baseSha, headSha }`, with the two null for a tip that is no merge, or null when the branch doesn't exist.
//     The poller tells which pair the branch checks from this, so a merge for an older head or an older base doesn't
//     count.
//   - `deleteBranch(repo, branch)`: deletes the branch. Deleting one that doesn't exist changes nothing.
// - A check's output in a step's text holds "[NUL]" for a NUL character and "[U+FFFD]" for a replacement character
//   (#1249, `decodeLogMarkers`). No other text changes.
// - The check on the merged commit is read as any other: `checkRuns(repo, sha)` names it with its status, and
//   `checkLog(repo, sha, check)` gives its output. A failed check is re-run once with `rerunChecksOnSha`. A re-run is
//   one entry in the host's `reruns`. A check that fails after its re-run sends the item back to Queued, and the
//   poller deletes the temporary branch once it has read the check's final result, passed or failed.
// - The item sent back to Queued resumes at green. The cell API's context for its next claim hands Green, in `retry`
//   for the green stage, a finding that names the check, holds its output and names the PR's head and the base's tip
//   the merge checked. That claim merges the base before Green begins.
// - "No process of the factory checked out or ran PR 57's code": the factory asked for no cell token, read no file at
//   the PR's head or at the merged commit outside `.factory/`, and committed nothing.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { withTx } from "../../src/store/db.ts";
import { claimNext } from "../../src/store/items.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { ctx as pollCtx, polled, stateOf } from "./pbi-12.steps.ts";
import { call } from "./pbi-140.steps.ts";
import { prOf } from "./pbi-181.steps.ts";
import { decodeLogMarkers } from "./pbi-1249.steps.ts";
import { pbi754 } from "./pbi-754.steps.ts";
import { ctx as p89, startControlPlane } from "./pbi-89.steps.ts";

const REPO = "acme/widgets";
const BASE = "main";
const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const BASE_CONFIG = "bdd:\n  parse: npm run bdd -- --dry-run\n  run: npm run bdd\n  report: reports/bdd.ndjson\ncommands:\n  test: npm test\n";

type HostCall = { name: string; args: unknown[]; poll: number };
type BranchMerge = { sha: string; baseSha: string | null; headSha: string | null };
type Ctx = {
  /** The repo's config.yml, written at every tip of the base a step sets. */
  config: string | null;
  /** Every call the factory made to the repo host, with the number of polls run before it. */
  calls: HostCall[];
  /** Each commit's history beyond itself, by sha, as the steps say it. */
  holds: Map<string, Set<string>>;
  /** The merge commit GitHub would make of a head into a base, by `head>base`. */
  mergeAs: Map<string, string>;
  /** Each merge commit GitHub holds, with what it merged. */
  merges: Map<string, { baseSha: string; headSha: string }>;
  /** The last merge-check branch push a Then confirmed, for "the factory made that merge through GitHub's API". */
  lastPush?: { branch: string; sha: string };
  /** The output of the merge check's last failure, by sha. */
  output: Map<string, string>;
  /** The cell's claim of the item, or why no cell could claim it. */
  claim?: { refused: string } | { context: Record<string, any> };
};

function ctx(world: object): Ctx {
  const w = world as { pbi1073?: Ctx };
  w.pbi1073 ??= { config: null, calls: [], holds: new Map(), mergeAs: new Map(), merges: new Map(), output: new Map() };
  return w.pbi1073;
}

const host = (world: object) => pollCtx(world).host!;
const branchKey = (branch: string) => `${REPO}@${branch}`;
const ranPolls = (world: object) => pollCtx(world).polls;

/** The calls GitHub's merge check needs, on the scenario's fake host, as the contract above says. */
function addMergeCheckCalls(world: object): void {
  const c = ctx(world);
  const h = host(world) as unknown as Record<string, unknown>;
  const branches = host(world).branches;
  const add = (name: string, fn: (...args: any[]) => Promise<unknown>) => { if (typeof h[name] !== "function") h[name] = fn; };
  add("holdsCommit", async (repo: string, sha: string, ancestor: string) => {
    assert.equal(repo, REPO);
    if (sha === ancestor) return true;
    const merged = c.merges.get(sha);
    if (merged && (merged.baseSha === ancestor || merged.headSha === ancestor)) return true;
    return c.holds.get(sha)?.has(ancestor) ?? false;
  });
  add("mergeIntoBranch", async (p: { repo: string; branch: string; baseSha: string; headSha: string }) => {
    assert.equal(p.repo, REPO);
    const sha = c.mergeAs.get(`${p.headSha}>${p.baseSha}`);
    if (!sha) throw new Error(`GitHub has no merge of ${p.headSha} into ${p.baseSha} in this scenario`);
    c.merges.set(sha, { baseSha: p.baseSha, headSha: p.headSha });
    branches.set(branchKey(p.branch), [p.baseSha, sha]);
    return sha;
  });
  add("branchMerge", async (repo: string, branch: string): Promise<BranchMerge | null> => {
    assert.equal(repo, REPO);
    const tip = branches.get(branchKey(branch))?.at(-1);
    if (!tip) return null;
    const merged = c.merges.get(tip);
    return { sha: tip, baseSha: merged?.baseSha ?? null, headSha: merged?.headSha ?? null };
  });
  add("deleteBranch", async (repo: string, branch: string) => {
    assert.equal(repo, REPO);
    branches.delete(branchKey(branch));
  });
}

/** Records every call to the host from now on, so the Thens can read what the factory asked GitHub for. */
function recordCalls(world: object): void {
  const c = ctx(world);
  const h = host(world) as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(h)) {
    if (typeof value !== "function") continue;
    const fn = value as (...args: unknown[]) => unknown;
    h[name] = (...args: unknown[]) => {
      c.calls.push({ name, args, poll: ranPolls(world) });
      return fn.apply(h, args);
    };
  }
}

Before({ tags: "(@pbi-1073 or @pbi-1249) and @db", ...long }, async function () {
  await begin(this);
});

/** Sets the scenario up on PBI 89's control plane, with the poller on its board and host. #1137's merge check scenarios begin so too. */
async function begin(world: object): Promise<void> {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await startControlPlane(world);
  // The poller polls the control plane's board and repo host, so the cell API's context reads what it left.
  const control = p89(world);
  const poll = pollCtx(world);
  poll.fake = control.fake as never;
  poll.host = control.host as never;
  poll.sourceId = control.sourceId;
  await d.pool.query("insert into repo (host_adapter, url) values ('fake', $1) on conflict do nothing", [`https://github.com/${REPO}`]);
  const w = world as Record<string, unknown>;
  // PBI 317's "PR <n>'s head is commit" moves the PR's head on the fake host.
  w.prHeadIs = (n: number, sha: string) => {
    prOf(world, n).headSha = sha;
  };
  addMergeCheckCalls(world);
  recordCalls(world);
}

async function end(world: object): Promise<void> {
  const c = p89(world);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
}

After({ tags: "(@pbi-1073 or @pbi-1249) and @db", ...long }, async function () {
  await end(this);
});

/** The polls the Givens ran end where the scenario's first `When` begins. */
function markGivens(world: object, type: string | undefined): void {
  const w = world as { pbi1073Given?: number };
  if (type === "Action" && w.pbi1073Given === undefined) w.pbi1073Given = pollCtx(world).polls;
}

BeforeStep({ tags: "(@pbi-1073 or @pbi-1249) and @db" }, function ({ pickleStep }) {
  markGivens(this, pickleStep.type);
});

/** #1137's merge check scenarios run on this file's harness: its setup, its end and its count of the Givens' polls. */
export const pbi1073 = { begin, end, markGivens };

/** The calls the factory made while the scenario's `When` polls ran: those after the polls the Givens ran. */
function callsSince(world: object, from: number): HostCall[] {
  return ctx(world).calls.filter((x) => x.poll >= from);
}

/** The polls the scenario's Givens ran before its `When`, so a Then reads only what the `When` asked for. */
function givenPolls(world: object): number {
  return (world as { pbi1073Given?: number }).pbi1073Given ?? 0;
}

const named = (x: HostCall, text: string) => JSON.stringify(x.args).includes(JSON.stringify(text));

// ---- the repo's config and the base ----

function writeConfig(world: object, sha: string): void {
  const text = ctx(world).config;
  if (text !== null) host(world).files.set(`${REPO}@${sha}:.factory/config.yml`, text);
}

function setTip(world: object, sha: string): void {
  const h = host(world);
  h.heads.set(REPO, sha);
  const line = h.branches.get(branchKey(BASE)) ?? [];
  if (!line.includes(sha)) line.push(sha);
  h.branches.set(branchKey(BASE), line);
  writeConfig(world, sha);
}

Given("the repo's config names the merge check {string}", function (check: string) {
  ctx(this).config = `${BASE_CONFIG}merge_check: ${check}\n`;
  const tip = host(this).heads.get(REPO);
  if (tip) writeConfig(this, tip);
});

Given("the repo's config names no merge check", function () {
  ctx(this).config = BASE_CONFIG;
  const tip = host(this).heads.get(REPO);
  if (tip) writeConfig(this, tip);
});

Given("the tip of {string} is commit {string}", function (base: string, sha: string) {
  assert.equal(base, BASE);
  setTip(this, sha);
});

Given("{string} has since moved on to commit {string}", function (base: string, sha: string) {
  assert.equal(base, BASE);
  assert.notEqual(host(this).heads.get(REPO), sha, `"${base}" is already at ${sha}`);
  setTip(this, sha);
});

Given(re(`PR (\\d+)'s head holds commit "([^"]+)" of "([^"]+)"`), function (n: string, sha: string, base: string) {
  assert.equal(base, BASE);
  const head = prOf(this, Number(n)).headSha;
  assert.ok(head, `PR ${n} has no head`);
  const c = ctx(this);
  c.holds.set(head, new Set([...(c.holds.get(head) ?? []), sha]));
});

Given(re(`PR (\\d+)'s head doesn't hold commit "([^"]+)" of "([^"]+)"`), function (n: string, sha: string, base: string) {
  assert.equal(base, BASE);
  const head = prOf(this, Number(n)).headSha;
  assert.ok(head, `PR ${n} has no head`);
  ctx(this).holds.get(head)?.delete(sha);
});

Given("GitHub would merge {string} into {string} as commit {string}", function (head: string, base: string, sha: string) {
  ctx(this).mergeAs.set(`${head}>${base}`, sha);
});

// ---- the merge check branch ----

const PUSHED = `the factory has pushed commit "([^"]+)", the merge of "([^"]+)" into "([^"]+)", to the branch "([^"]+)"`;

// One step for both: Cucumber ignores the keyword. Before a poll ran it's the setup, a push an earlier poll made, and
// after, the outcome. #1137: once an item came back to InReview after the scenario's poll, it's the setup again, until
// the next poll.
Given(re(PUSHED), function (sha: string, head: string, base: string, branch: string) {
  const c = ctx(this);
  const h = host(this);
  const w = this as { pbi1073Given?: number; pbi1137SetUpAgain?: boolean };
  if (w.pbi1073Given === undefined || w.pbi1137SetUpAgain) {
    c.mergeAs.set(`${head}>${base}`, sha);
    c.merges.set(sha, { baseSha: base, headSha: head });
    h.branches.set(branchKey(branch), [base, sha]);
    return;
  }
  polled(pollCtx(this));
  const made = callsSince(this, givenPolls(this)).filter((x) => x.name === "mergeIntoBranch" && named(x, branch));
  assert.ok(made.length > 0, `the factory never asked GitHub to merge into the branch "${branch}"`);
  const p = made.at(-1)!.args[0] as { baseSha: string; headSha: string };
  assert.deepEqual({ head: p.headSha, base: p.baseSha }, { head, base }, `the factory merged ${p.headSha} into ${p.baseSha} on "${branch}"`);
  assert.equal(h.branches.get(branchKey(branch))?.at(-1), sha, `the branch "${branch}" isn't at ${sha}`);
  c.lastPush = { branch, sha };
});

Then("the factory made that merge through GitHub's API", function () {
  const c = ctx(this);
  assert.ok(c.lastPush, "no push to a merge check branch was confirmed");
  const made = callsSince(this, givenPolls(this)).filter((x) => x.name === "mergeIntoBranch" && named(x, c.lastPush!.branch));
  assert.ok(made.length > 0, `the merge on "${c.lastPush.branch}" wasn't made through GitHub's API`);
  const local = c.calls.filter((x) => x.name === "cellToken");
  assert.deepEqual(local, [], "the factory asked for a token to push from a clone of its own");
});

Then("the factory never asked GitHub to create the branch {string}", function (branch: string) {
  polled(pollCtx(this));
  const asked = ctx(this).calls.filter((x) => (x.name === "mergeIntoBranch" || /create/i.test(x.name)) && named(x, branch));
  assert.deepEqual(asked.map((x) => x.name), [], `the factory asked GitHub to create the branch "${branch}"`);
});

Then("the factory pushed nothing more to the branch {string}", function (branch: string) {
  polled(pollCtx(this));
  const asked = callsSince(this, givenPolls(this)).filter((x) => x.name === "mergeIntoBranch" && named(x, branch));
  assert.deepEqual(asked.map((x) => x.args), [], `the factory pushed again to "${branch}"`);
});

Then("the branch {string} still exists on GitHub", function (branch: string) {
  polled(pollCtx(this));
  assert.ok(host(this).branches.has(branchKey(branch)), `the branch "${branch}" no longer exists`);
});

Then("the branch {string} no longer exists on GitHub", function (branch: string) {
  polled(pollCtx(this));
  assert.ok(!host(this).branches.has(branchKey(branch)), `the branch "${branch}" still exists`);
  const deleted = ctx(this).calls.filter((x) => x.name === "deleteBranch" && named(x, branch));
  assert.ok(deleted.length > 0, `the factory never asked GitHub to delete "${branch}"`);
});

// ---- the merge check on GitHub ----

const runUrl = (sha: string) => `https://github.com/${REPO}/actions/runs/${sha}`;

/** GitHub reports the check `check` on `sha`, as every read of a check answers it. */
function report(world: object, check: string, sha: string, status: "pending" | "success" | "failure", output?: string, at = new Date()): void {
  const h = host(world);
  const key = `${REPO}@${sha}`;
  h.runs.set(key, [...(h.runs.get(key) ?? []).filter((r) => r.name !== check), { name: check, status, url: runUrl(sha) }]);
  h.checks.set(key, status);
  h.pendingChecks.set(key, status === "pending" ? [check] : []);
  const others = (h.ciChecks.get(key) ?? []).filter((x) => x.name !== check);
  h.ciChecks.set(key, status === "pending" ? others : [...others, { name: check, conclusion: status, url: runUrl(sha), completedAt: at.toISOString() }]);
  if (status === "failure") {
    const text = output ?? `${check} failed`;
    h.logs.set(`${key}:${check}`, text);
    h.failedChecks.set(key, [{ name: check, url: runUrl(sha) } as never]);
    ctx(world).output.set(sha, text);
  } else {
    h.failedChecks.set(key, []);
  }
}

/** An earlier poll asked GitHub to re-run the check, and the re-run finished later than the first run. */
function rerun(world: object, check: string, sha: string, status: "success" | "failure", output?: string): void {
  const h = host(world);
  h.reruns.push({ key: `${REPO}@${sha}`, checks: [check] });
  report(world, check, sha, status, output, new Date(Date.now() + 60_000));
}

/** The merge commit the scenario's merge check branch holds: the one an earlier poll pushed. */
function checkedSha(world: object): string {
  const shas = [...ctx(world).merges.keys()];
  assert.ok(shas.length > 0, "no merge check commit was pushed");
  return shas.at(-1)!;
}

Given("the check {string} on commit {string} is still running", function (check: string, sha: string) {
  report(this, check, sha, "pending");
});

Given("the check {string} has passed on commit {string}", function (check: string, sha: string) {
  report(this, check, sha, "success");
});

When("the check {string} passes on commit {string}", function (check: string, sha: string) {
  report(this, check, sha, "success");
});

Given("the check {string} has failed once on commit {string}", function (check: string, sha: string) {
  report(this, check, sha, "failure");
});

Given("the check {string} has failed on commit {string} with the output {string}", function (check: string, sha: string, output: string) {
  report(this, check, sha, "failure", decodeLogMarkers(output));
});

Given("its one re-run on GitHub has failed with the output {string}", function (output: string) {
  const sha = checkedSha(this);
  const check = host(this).runs.get(`${REPO}@${sha}`)?.find((r) => r.status === "failure")?.name;
  assert.ok(check, `no check failed on ${sha}`);
  rerun(this, check, sha, "failure", decodeLogMarkers(output));
});

Given("its one re-run on GitHub has passed", function () {
  const sha = checkedSha(this);
  const check = host(this).runs.get(`${REPO}@${sha}`)?.find((r) => r.status === "failure")?.name;
  assert.ok(check, `no check failed on ${sha}`);
  rerun(this, check, sha, "success");
});

const READS = new Set(["checkRuns", "checkLog", "ciChecksOnSha", "checksOnSha", "pendingChecksOnSha", "failedChecksOnSha"]);

Then("the factory has read the check {string} on commit {string}", function (_check: string, sha: string) {
  polled(pollCtx(this));
  const read = callsSince(this, givenPolls(this)).filter((x) => READS.has(x.name) && x.args[1] === sha);
  assert.ok(read.length > 0, `the factory read no check on ${sha}`);
});

const reruns = (world: object, check: string, sha: string) =>
  host(world).reruns.filter((r) => r.key === `${REPO}@${sha}` && r.checks.includes(check));

Then("the factory has asked GitHub to re-run the check {string} on commit {string} once", function (check: string, sha: string) {
  polled(pollCtx(this));
  assert.equal(reruns(this, check, sha).length, 1, `the factory asked GitHub to re-run "${check}" on ${sha} ${reruns(this, check, sha).length} time(s)`);
});

Then("the factory didn't ask GitHub to re-run the check {string} on commit {string} a second time", function (check: string, sha: string) {
  polled(pollCtx(this));
  assert.ok(reruns(this, check, sha).length <= 1, `the factory asked GitHub to re-run "${check}" on ${sha} ${reruns(this, check, sha).length} times`);
});

// ---- the PR's own branch ----

Then("PR {int}'s head is still commit {string}", function (n: number, sha: string) {
  polled(pollCtx(this));
  const p = prOf(this, n);
  // A PR left as it is while its merge check runs is still open, at the head it had.
  assert.ok(p.open && !p.merged, `PR ${n} is no longer open: it ${p.merged ? "merged" : "was closed"}`);
  assert.equal(p.headSha, sha);
});

const branchOf = (world: object, n: number) => prOf(world, n).branch;

Then("the factory never asked GitHub to update PR {int}'s branch", function (n: number) {
  polled(pollCtx(this));
  const branch = branchOf(this, n);
  const asked = ctx(this).calls.filter((x) => /update.*branch|branch.*update/i.test(x.name) && (named(x, branch) || x.args.includes(n)));
  assert.deepEqual(asked.map((x) => x.name), [], `the factory asked GitHub to update PR ${n}'s branch`);
});

Then("nothing was pushed to PR {int}'s branch", function (n: number) {
  polled(pollCtx(this));
  const branch = branchOf(this, n);
  const pushed = ctx(this).calls.filter((x) => (x.name === "commitFiles" || x.name === "mergeIntoBranch") && named(x, branch));
  assert.deepEqual(pushed.map((x) => x.name), [], `the factory pushed to PR ${n}'s branch "${branch}"`);
  assert.ok(!host(this).branches.has(branchKey(branch)), `PR ${n}'s branch "${branch}" gained commits on GitHub`);
});

Then("no process of the factory checked out or ran PR {int}'s code", function (n: number) {
  polled(pollCtx(this));
  const c = ctx(this);
  const head = prOf(this, n).headSha;
  const code = new Set([head, ...[...c.merges].filter(([, m]) => m.headSha === head).map(([sha]) => sha)]);
  const tokens = c.calls.filter((x) => x.name === "cellToken");
  assert.deepEqual(tokens.map((x) => x.args), [], "the factory asked for a token to clone the repo");
  const read = c.calls.filter((x) => x.name === "readFile" && code.has(x.args[1] as string) && !String(x.args[2]).startsWith(".factory/"));
  assert.deepEqual(read.map((x) => x.args), [], `the factory read PR ${n}'s code`);
  assert.deepEqual(c.calls.filter((x) => x.name === "commitFiles").map((x) => x.args), [], "the factory committed files");
});

// ---- the next claim ----

// "The poller has run once" is PBI 260's. Its polls are the Givens', so a Then reads only what the When's poll did.
When("the cell claims item {int}", long, async function (n: number) {
  const c = ctx(this);
  const poll = pollCtx(this);
  const ext = String(n);
  const state = await stateOf(poll, ext);
  // Only a Queued item can be claimed. One the poller left elsewhere has no claim, which the Thens report.
  if (state !== "Queued") {
    c.claim = { refused: `item ${n} is in state ${state}, so no cell could claim it` };
    (this as { claimRefused?: string }).claimRefused = c.claim.refused;
    return;
  }
  const id = (await pool().query<{ id: string }>("select id from item where source_id = $1 and external_id = $2", [poll.sourceId, ext])).rows[0].id;
  const claim = await withTx(pool(), (tx) => claimNext(tx, "pbi-1073-cell", new Date(), { only: [id] }));
  assert.ok(claim, `item ${n} is Queued but couldn't be claimed`);
  const r = await call(this, { runId: claim.runId, generation: claim.generation }, "GET", "context");
  assert.equal(r.status, 200, `the cell API answered the claim's context ${r.status}: ${JSON.stringify(r.body)}`);
  c.claim = { context: r.body };
  // The claim runs on PBI 754's harness: a real origin whose "main" moved on to b4se002 since the branch last merged it,
  // with the stage and the retry the cell API's context hands the cell.
  const cell = pbi754.claimAt(this, n, r.body.nextStage, r.body.prNumber ?? prOf(this, 57).number);
  pbi754.moveMain(this);
  cell.context = { ...(cell.context ?? {}), retry: r.body.retry ?? null };
  if (r.body.decision) cell.decision = r.body.decision;
  await pbi754.runClaim(this);
});

/** The findings the claim's context hands Green that name `check`, and Green's briefs. */
function greenFindings(world: object): { findings: string[]; briefs: string[] } {
  const claim = ctx(world).claim;
  assert.ok(claim, "no cell claimed the item");
  if ("refused" in claim) assert.fail(claim.refused);
  const retry = claim.context.retry as { stageId: string; findings: string[] } | null;
  const findings = retry?.stageId === "green" ? retry.findings : [];
  const briefs = cellAgentCalls(world).filter((a) => a.stage === "green" && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done")).map((a) => a.prompt);
  return { findings, briefs };
}

function cellAgentCalls(world: object): { stage: string; mode?: string; prompt: string }[] {
  const items = (world as { pbi754?: { items: Map<number, { cell: { agentCalls: { stage: string; mode?: string; prompt: string }[] } }> } }).pbi754?.items;
  return [...(items?.values() ?? [])].flatMap((it) => it.cell.agentCalls);
}

function theFinding(world: object): string {
  const f = (world as { pbi1073Finding?: string }).pbi1073Finding;
  assert.ok(f, "no finding naming the merge check was found");
  return f;
}

Then("Green's brief has a finding that names the check {string}", function (check: string) {
  const { findings, briefs } = greenFindings(this);
  assert.ok(briefs.length > 0, "Green didn't run");
  const naming = findings.filter((f) => f.includes(check));
  assert.ok(naming.length > 0, `the claim hands Green no finding naming the check "${check}": ${JSON.stringify(findings)}`);
  const inBrief = naming.find((f) => briefs[0].includes(f));
  assert.ok(inBrief, `Green's brief doesn't hold the finding naming "${check}":\n${briefs[0]}`);
  (this as { pbi1073Finding?: string }).pbi1073Finding = inBrief;
});

Then("that finding holds the output {string}", function (output: string) {
  assert.ok(theFinding(this).includes(output), `the finding doesn't hold "${output}": ${theFinding(this)}`);
});

Then("that finding names commit {string} and commit {string} of {string}", function (head: string, base: string, branch: string) {
  const f = theFinding(this);
  assert.ok(f.includes(head), `the finding doesn't name commit ${head}: ${f}`);
  assert.ok(f.includes(base), `the finding doesn't name commit ${base}: ${f}`);
  assert.ok(f.includes(branch), `the finding doesn't name "${branch}": ${f}`);
});
