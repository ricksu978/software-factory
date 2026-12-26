// Step definitions for features/pbi-1019-main-check-rerun-before-break-files-flaky-test.feature.
//
// The scenarios run on PBI 255's harness, as #1185's do: PBI 12's fake board and repo host on PBI 4's test database,
// PBI 255's item 482 merged into main as "m3rg001", main's commits and CI, the logs of CI's checks, its bug item and
// its Floor notice, with PBI 175's dashboard opened through PBI 215's step. #1058's "the factory reads CI on commit"
// runs the scheduler's CI check on merged items, pollMergedCi, with no board poll, and its "names the failing test"
// sets one test in a check's log. The issues labelled `flaky` are #1065's fake issue host, with its steps that put
// issues there and its Thens on what the factory filed, "that flaky issue" among them.
//
// The contract these steps set up, which the code reads:
// - pollMergedCi gets the fake issue host as its `flakyTracker`, and files and comments on flaky issues through it, in
//   the repo "acme/widgets". An issue it files there gets the next number from 1001, as #1065's do.
// - A re-run is the repo host's rerunChecksOnSha(repo, sha, checks). The factory "re-ran the check <c> on commit <s> n
//   times" when n calls on that commit named that check. Like GitHub, the fake refuses, by throwing, to re-run a check
//   whose latest run on the commit didn't fail.
// - Once the re-run is asked for, the check's run on the commit is its re-run, as GitHub's latest attempt is: the
//   first run's URL is gone from checkRuns, and so is its log. "Passes when it is re-run, at <url>" makes the check's
//   run a success at <url> with a log that names no failing test; "fails again when it is re-run, at <url>" makes it a
//   failure at <url>, its log the same as the first run's. "The re-run is still running when the factory reads CI
//   again", and a re-run no step says anything of, leaves the check pending, with a URL of its own, for as long as the
//   scenario runs. The commit's overall status follows its check runs, as PBI 255's does.
// - "Reads CI on commit <s> again", "<n> times", and "has read CI on commit <s> once (twice)" each run pollMergedCi
//   once per read, as #1058's step does, with no board poll.
// - "The control plane restarts" ends the factory's process and starts a new one: pollMergedCi is loaded afresh, from a
//   new copy of src/scheduler/scheduler.ts, with new deps, so nothing that copy kept in memory survives. The database,
//   the fake board, the fake repo host and the fake issue host are kept, as GitHub and Postgres would be.
// - A break of main is a row in main_break for the repo and branch. "No break of main" is no such row at all, cleared
//   or not. "Commit <s> broke main" is a row for the commit, charged to item 482, not cleared.
// - An issue "names" a test when its text (title and body, and with its comments, each comment too) holds the test's
//   name; a check when it names it as a word of its own (PBI 292's namesWord); a commit when it holds its 7 characters;
//   and it links a run when it holds the run's URL, not followed by more of a path, as #1065 reads them.
//
// Given and When only set up and record. Every assertion is in a Then.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { CheckRun, RepoHost } from "../../src/adapters/types.ts";
import { FLAKY_LABEL } from "../../src/control/flaky-filing.ts";
import { pollMergedCi } from "../../src/scheduler/scheduler.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { ctx as pollCtx } from "./pbi-12.steps.ts";
import { pbi1065 } from "./pbi-1065.steps.ts";
import { specLog } from "./pbi-255.steps.ts";
import { ctx as ci292, namesWord } from "./pbi-292.steps.ts";

const REPO = "acme/widgets";
const REPO_URL = `https://github.com/${REPO}`;
const MAIN = "main";
const ITEM = 482;
const pool = () => need().pool;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const linksUrl = (t: string, url: string) => new RegExp(`${escapeRe(url)}(?![\\w/-])`).test(t);
const short = (sha: string) => sha.slice(0, 7);

type Outcome = { status: "success" | "failure"; url: string } | { status: "pending" };
type Host = NonNullable<ReturnType<typeof pollCtx>["host"]> & RepoHost;
type Mine = {
  /** What each check's re-run reports, by `<sha>:<check>`. */
  outcomes: Map<string, Outcome>;
  /** Each re-run asked for: the commit and the checks it named. */
  reruns: { sha: string; checks: string[] }[];
  /** The host this file laid its re-run over. */
  laidOn: object | null;
  /** How many times the control plane restarted, so each start loads its own copy of the scheduler. */
  starts: number;
  nextUrl: number;
};

function mine(world: object): Mine {
  const w = world as { pbi1019?: Mine };
  w.pbi1019 ??= { outcomes: new Map(), reruns: [], laidOn: null, starts: 0, nextUrl: 990 };
  return w.pbi1019;
}

function host(world: object): Host {
  const h = pollCtx(world).host;
  assert.ok(h, "the fake repo host isn't set up");
  return h as Host;
}

/** The commit's overall status from its check runs, as PBI 255's CI sets it. */
function settle(h: Host, key: string): void {
  const runs = h.runs.get(key) ?? [];
  const status = runs.some((r) => r.status === "failure") ? "failure" : runs.some((r) => r.status === "pending") ? "pending" : "success";
  h.checks.set(key, status);
}

/** Lays this file's re-run over the fake repo host: it records the call, then the check's run is its re-run. */
function layRerun(world: object): void {
  const m = mine(world);
  const h = pollCtx(world).host as Host | undefined;
  if (!h || m.laidOn === h) return;
  m.laidOn = h;
  h.rerunChecksOnSha = async (repo: string, sha: string, checks: string[]) => {
    const key = `${repo}@${sha}`;
    const runs = h.runs.get(key) ?? [];
    const not = checks.filter((c) => runs.find((r) => r.name === c)?.status !== "failure");
    if (not.length) throw new Error(`${not.join(", ")} didn't fail on ${sha}`);
    m.reruns.push({ sha, checks: [...checks] });
    for (const name of checks) {
      const out = m.outcomes.get(`${sha}:${name}`) ?? { status: "pending" as const };
      const run: CheckRun = out.status === "pending"
        ? { name, status: "pending", url: `${REPO_URL}/actions/runs/${m.nextUrl++}` }
        : { name, status: out.status, url: out.url };
      runs[runs.findIndex((r) => r.name === name)] = run;
      if (out.status === "success") h.logs.set(`${key}:${name}`, specLog(["loads the policy", "parses the config", "reads the board", "signs in"], []));
    }
    h.runs.set(key, runs);
    settle(h, key);
    return { rerun: [...checks], refused: [] };
  };
}

type Merged = typeof pollMergedCi;

function wire(world: object, run: Merged): void {
  const c = pollCtx(world);
  c.afterPoll = async () => {
    await run({ pool: pool(), repoHost: c.host!, backlogFor: () => c.fake!.adapter, now: new Date(), flakyTracker: pbi1065.tracker(world) });
  };
}

Before({ tags: "@pbi-1019", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query('truncate item, event, backlog_source, repo, "user", override cascade');
  await d.pool.query(
    `update wip_policy set mode = 'fixed', wip_min = 1, wip_max = 1, current_wip = 1, review_capacity = 3, usage_reserve_at = 0.7,
       usage_paused_until = null, daily_budget = null`,
  );
  mine(this);
  wire(this, pollMergedCi);
  // #1065's Thens name a commit by its label, through PBI 292's roles.
  for (const sha of ["m3rg001", "p4r3nt1"]) ci292(this).roles.set(sha, { kind: "sha", sha });
});

BeforeStep({ tags: "@pbi-1019" }, function () {
  layRerun(this);
});

After({ tags: "@pbi-1019", ...long }, async function () {
  const dc = (this as { pbi175?: { server?: Server; close?: () => Promise<void> } }).pbi175;
  await dc?.close?.();
  if (dc?.server) {
    dc.server.closeAllConnections();
    await new Promise<void>((resolve) => dc.server!.close(() => resolve()));
  }
});

// ---- CI and its re-runs ----

Given("the check {string} passes when it is re-run on commit {string}, at {string}", function (check: string, sha: string, url: string) {
  mine(this).outcomes.set(`${sha}:${check}`, { status: "success", url });
});

Given("the check {string} fails again when it is re-run on commit {string}, at {string}", function (check: string, sha: string, url: string) {
  mine(this).outcomes.set(`${sha}:${check}`, { status: "failure", url });
});

Given("the re-run of the check {string} on commit {string} is still running when the factory reads CI again", function (check: string, sha: string) {
  mine(this).outcomes.set(`${sha}:${check}`, { status: "pending" });
});

// ---- reading CI ----

async function read(world: object, sha: string, times: number): Promise<void> {
  const c = pollCtx(world);
  assert.ok(c.afterPoll, "the scheduler's CI check isn't wired");
  assert.ok(host(world).branches.get(`${REPO}@${MAIN}`)?.includes(sha), `commit ${sha} isn't on ${MAIN}`);
  layRerun(world);
  for (let i = 0; i < times; i++) await c.afterPoll();
  c.ranOther = "the scheduler's CI check on merged items";
}

When("the factory reads CI on commit {string} again", long, async function (sha: string) {
  await read(this, sha, 1);
});

When("the factory reads CI on commit {string} {int} times", long, async function (sha: string, n: number) {
  await read(this, sha, n);
});

Given(/^the factory has read CI on commit "([^"]+)" (once|twice)$/, long, async function (sha: string, n: string) {
  await read(this, sha, n === "once" ? 1 : 2);
});

When("the control plane restarts", long, async function () {
  const m = mine(this);
  m.starts += 1;
  const url = pathToFileURL(resolve("src/scheduler/scheduler.ts"));
  url.searchParams.set("pbi-1019-start", String(m.starts));
  const fresh = (await import(url.href)) as { pollMergedCi: Merged };
  wire(this, fresh.pollMergedCi);
});

// ---- Thens: re-runs and breaks ----

Then("the factory re-ran the check {string} on commit {string} {int} time(s)", function (check: string, sha: string, n: number) {
  const got = mine(this).reruns.filter((r) => r.sha === sha && r.checks.includes(check)).length;
  assert.equal(got, n, `the factory re-ran the check "${check}" on ${sha} ${got} time(s), not ${n}`);
});

type BreakRow = { merge_sha: string; item_id: string | null; cleared_at: Date | null };

async function breaks(): Promise<BreakRow[]> {
  return (await pool().query<BreakRow>(
    `select b.merge_sha, b.item_id, b.cleared_at from main_break b join repo on repo.id = b.repo_id where repo.url = $1 and b.branch = $2`,
    [REPO_URL, MAIN],
  )).rows;
}

Then("the factory has recorded no break of {string}", long, async function (branch: string) {
  assert.equal(branch, MAIN);
  const rows = await breaks();
  assert.deepEqual(rows.map((r) => r.merge_sha), [], `the factory recorded breaks of ${MAIN}: ${JSON.stringify(rows)}`);
});

Then("the factory has recorded that commit {string} broke {string}", long, async function (sha: string, branch: string) {
  assert.equal(branch, MAIN);
  const item = (await pool().query<{ id: string }>("select id from item where external_id = $1", [String(ITEM)])).rows[0]?.id;
  assert.ok(item, `item ${ITEM} isn't held`);
  const rows = await breaks();
  const row = rows.find((r) => r.merge_sha === sha);
  assert.ok(row, `the factory recorded no break of ${MAIN} for commit ${sha}: ${JSON.stringify(rows)}`);
  assert.equal(row.item_id, item, `the break for commit ${sha} isn't charged to item ${ITEM}`);
  assert.equal(row.cleared_at, null, `the break for commit ${sha} is cleared`);
});

// ---- Thens: the flaky issues ----

type Issue = ReturnType<typeof pbi1065.issue>;
const textOf = (i: { title?: string; body: string }) => `${i.title ?? ""}\n${i.body}`;
const withComments = (i: Issue) => [textOf(i), ...i.comments.map((c) => c.body)].join("\n");
const describe = (list: Issue[]) => list.map((i) => `#${i.number}${i.open ? "" : " (closed)"} ${JSON.stringify(textOf(i))}`).join("\n") || "none";

function openNaming(world: object, label: string, repo: string, test: string): Issue[] {
  assert.equal(label, FLAKY_LABEL);
  return pbi1065.flaky(world, repo).filter((i) => i.open && textOf(i).includes(test));
}

Then("that flaky issue is open", function () {
  const i = pbi1065.that(this);
  assert.ok(i.open, `flaky issue #${i.number} is closed`);
});

Then("an open issue labelled {string} in {string} names the test {string}, the check {string} and the commit {string}",
  function (label: string, repo: string, test: string, check: string, sha: string) {
    const naming = openNaming(this, label, repo, test);
    assert.ok(naming.length > 0, `no open issue labelled "${label}" in ${repo} names the test "${test}":\n${describe(pbi1065.flaky(this, repo))}`);
    assert.ok(naming.some((i) => namesWord(textOf(i), check) && textOf(i).includes(short(sha))),
      `no open issue labelled "${label}" in ${repo} that names the test "${test}" names the check "${check}" and the commit ${short(sha)}:\n${describe(naming)}`);
  });

Then("an open issue labelled {string} in {string} names the test {string} and links the runs {string} and {string}",
  function (label: string, repo: string, test: string, first: string, rerun: string) {
    const naming = openNaming(this, label, repo, test);
    assert.ok(naming.length > 0, `no open issue labelled "${label}" in ${repo} names the test "${test}":\n${describe(pbi1065.flaky(this, repo))}`);
    assert.ok(naming.some((i) => linksUrl(textOf(i), first) && linksUrl(textOf(i), rerun)),
      `no open issue labelled "${label}" in ${repo} that names the test "${test}" links both ${first} and ${rerun}:\n${describe(naming)}`);
  });

Then("issue #{int}, with its comments, names the check {string} and the commit {string}", function (n: number, check: string, sha: string) {
  const t = withComments(pbi1065.issue(this, n));
  assert.ok(namesWord(t, check), `issue #${n}, with its comments, doesn't name the check "${check}": ${JSON.stringify(t)}`);
  assert.ok(t.includes(short(sha)), `issue #${n}, with its comments, doesn't name the commit ${short(sha)}: ${JSON.stringify(t)}`);
});

Then("issue #{int}, with its comments, links the runs {string} and {string}", function (n: number, first: string, rerun: string) {
  const t = withComments(pbi1065.issue(this, n));
  for (const url of [first, rerun]) assert.ok(linksUrl(t, url), `issue #${n}, with its comments, doesn't link ${url}: ${JSON.stringify(t)}`);
});
