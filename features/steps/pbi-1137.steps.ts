// Step definitions for features/pbi-1137-worker-rerun-in-review-files-flaky-test-issue.feature and
// features/pbi-1137-worker-rerun-merge-check-files-flaky-test-issue.feature: a CI re-run the worker asked for, on the
// head of an InReview item's PR (#235) or on a merge check (#1073), that passes files the test its first run failed as
// a flaky-test issue, as a stage's re-run does since #1065.
//
// The in-review scenarios run on #235's harness: the real poller and the real webhook handler on PBI 4's database, with
// PBI 12's fake board and fake repo host, and PBI 292's CI by commit. The merge check scenarios run on #1073's: PBI 89's
// control plane, with the poller on its board and host. Both reuse #1065's fake issue host and its Givens and Thens on
// the issues: the issues a step puts there, the ones the factory files and the comments it makes, "that flaky issue",
// "the new comment on issue #<n>" and "the repo host refuses to file issues in <r>".
//
// The contract these steps set up, which the code reads:
// - The poller's `pollOnce` takes `flakyTracker`, a FlakyTracker (src/control/flaky-filing.ts), and the webhook
//   handler's `handleWebhook` takes the same, as its deps. Both are #1065's fake issue host here. The item's repo is
//   the repo the item lives in, and the item is named `#<its number>`.
// - A worker re-run on a PR in review. "The check <c> passes when the worker re-runs it on <commit>, at <url>": once the
//   poller has asked the fake repo host to re-run <c> on <commit> (`rerunChecksOnSha`, recorded in the host's
//   `reruns`), every read of CI on <commit> (`ciChecksOnSha`, `checksOnSha`, `failedChecksOnSha`,
//   `pendingChecksOnSha`) reports <c> as passed at <url>. "Fails again when the worker re-runs it on <commit>, at
//   <url>, failing the test <t>" reports it failed there, naming <t>. "The worker's re-run of <c> on <commit> is still
//   running" reports it running, until "the worker's re-run ... passes at <url>". Before the re-run is asked for, the
//   check reports as PBI 292's CI says: failed at its first run's URL, with its failing tests.
// - A merge check re-run. "The check <c> has failed on commit <m> at <url>, failing the test <t>" is GitHub reporting
//   the merge check <c> failed on the merge commit <m> at <url>: `ciChecksOnSha` names it failed at <url> with <t> as
//   its failing test, `checkRuns` lists it, and `checkLog` gives a log in node's TAP form naming <t> as `not ok`.
//   "Naming no failing test" gives a log that names no test, a type error. "Its one re-run on GitHub has passed at
//   <url>" is the re-run an earlier poll asked for: the step runs one poll, which asks GitHub to re-run the failed
//   check as #1073's poller does today, and then GitHub reports the check passed at <url>, finished a minute later.
//   "Has failed at <url>, failing the test <t>" reports it failed there, naming <t>; "is still running" reports it
//   running, until "its one re-run on GitHub passes at <url>".
// - "Item 482 comes back to InReview with the head of PR 57 at <commit>" (or "with PR 57's head at commit <commit>")
//   moves the item, sent back by an earlier poll, to InReview as a claim that pushed <commit> would, with its run at
//   the stage it had when the scenario began, and moves the PR's head to <commit>, whose required checks have passed.
//   Until the next poll, #1073's "the factory has pushed commit ..." sets up a push again.
// - "GitHub refuses the first merge of PR 57, answering 405 with the message <m>" makes the fake repo host refuse the
//   next merge of PR 57 with <m> (PBI 181's refusals).
//
// What the Thens read:
// - The log is every line written to the console while the scenario runs. A line "says a re-run passed for a check
//   whose first run named no failing test" when it says "re-run" (or "rerun", "re-ran"), "pass", and "no", "none",
//   "didn't name" or "did not name", and "test". "That log line" is the last such line, which PBI 394's "that log line
//   names ..." steps read. A line says "the flaky issue for the test <t> couldn't be filed for item <n>" when it holds
//   <t>, says "flaky", names <n> as a word of its own, and says "couldn't", "could not", "can't", "cannot", "failed",
//   "wasn't", "was not", "not filed" or "refused".
// - The worker's output since it started is every line it printed to stdout from "When the worker starts" on. A line
//   says "it files flaky-test issues for the re-runs it asks for on a PR in review and on a merge check" when it says
//   "flaky", "re-run" (or "rerun"), "review" and "merge check".
//
// Given and When only set up and record. Every assertion is in a Then.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { format } from "node:util";
import type { CiCheck } from "../../src/adapters/types.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { ctx as pollCtx, poll } from "./pbi-12.steps.ts";
import { prOf } from "./pbi-181.steps.ts";
import { RERUN_WORD } from "./pbi-233.steps.ts";
import { backInReview, moveHead } from "./pbi-235.steps.ts";
import { ctx as pbi292, namesWord } from "./pbi-292.steps.ts";
import { pbi1065 } from "./pbi-1065.steps.ts";
import { pbi1073 } from "./pbi-1073.steps.ts";

const REPO = "acme/widgets";
const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);

type InReviewRerun = { then: "passed"; url: string } | { then: "running" } | { then: "failed"; url: string; tests: string[] };
type MergeCheck = { check: string; sha: string };
type Mine = {
  /** Every line written to the console in the scenario, and stdout's alone. */
  log: string[];
  stdout: string[];
  restore: (() => void) | null;
  /** Where stdout stood when the worker started. */
  startedAt: number | null;
  /** What each check reports once the worker re-ran it on a PR in review, by `<sha>#<check>`. */
  reruns: Map<string, InReviewRerun>;
  /** The host whose CI reads lay the re-runs over. */
  overlaid: object | null;
  /** The merge check the scenario's last step said failed. */
  merge: MergeCheck | null;
  /** Whether a Then read the log line about a re-run whose first run named no test. */
  lineRead: boolean;
};

function mine(world: object): Mine {
  const w = world as { pbi1137?: Mine };
  w.pbi1137 ??= { log: [], stdout: [], restore: null, startedAt: null, reruns: new Map(), overlaid: null, merge: null, lineRead: false };
  return w.pbi1137;
}

/** #1137's word in steps other features define. */
export const pbi1137 = {
  /** Whether "that log line" is this file's: the line about a re-run whose first run named no failing test. */
  active: (world: object) => (world as { pbi1137?: Mine }).pbi1137?.lineRead === true,
  thatLine(world: object): string {
    const lines = noTestLines(world);
    assert.ok(lines.length > 0, "no log line says a re-run passed for a check whose first run named no failing test");
    return lines.at(-1)!;
  },
};

Before({ tags: "@pbi-1137" }, function () {
  const m = mine(this);
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of ["log", "info", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => {
      const text = format(...args);
      m.log.push(...text.split("\n"));
      if (name === "log" || name === "info") m.stdout.push(...text.split("\n"));
      originals[name](...args);
    };
  }
  m.restore = () => Object.assign(console, originals);
});

After({ tags: "@pbi-1137" }, function () {
  mine(this).restore?.();
});

// The merge check scenarios run on #1073's harness, and the in-review ones on #235's, each on a database of its own.
const mergeFeature = (uri: string) => uri.includes("merge-check");

Before({ tags: "@pbi-1137 and @db", ...long }, async function ({ pickle }) {
  if (mergeFeature(pickle.uri)) {
    (this as { pbi1137Merge?: boolean }).pbi1137Merge = true;
    await pbi1073.begin(this);
    return;
  }
  const d = await testDb();
  if (d) await d.pool.query('truncate item, event, backlog_source, repo, webhook_delivery, "user" cascade');
});

After({ tags: "@pbi-1137 and @db", ...long }, async function () {
  if ((this as { pbi1137Merge?: boolean }).pbi1137Merge) await pbi1073.end(this);
});

BeforeStep({ tags: "@pbi-1137" }, function ({ pickleStep }) {
  const m = mine(this);
  if ((this as { pbi1137Merge?: boolean }).pbi1137Merge) pbi1073.markGivens(this, pickleStep.type);
  if (pickleStep.text === "the worker starts") m.startedAt = m.stdout.length;
  const w = this as { pbi12?: unknown; pbi1137SetUpAgain?: boolean };
  if (/^the poller (runs|has run) once$/.test(pickleStep.text)) w.pbi1137SetUpAgain = false;
  // The poller and the webhook handler file through #1065's fake issue host.
  if (!w.pbi12) return;
  const c = pollCtx(this);
  if (!c.deps?.flakyTracker) c.deps = { ...c.deps, flakyTracker: pbi1065.tracker(this) };
});

// ---- a worker re-run on a PR in review ----

function laid(r: InReviewRerun, x: CiCheck): CiCheck {
  if (r.then === "passed") return { name: x.name, conclusion: "success", url: r.url, failingTests: [] };
  if (r.then === "failed") return { name: x.name, conclusion: "failure", url: r.url, failingTests: [...r.tests] };
  return { name: x.name, conclusion: "pending", url: x.url, failingTests: [] };
}

/** Lays the re-runs over the fake repo host's reads of CI, once the poller asked for each. */
function overlay(world: object): void {
  const m = mine(world);
  const host = pollCtx(world).host;
  assert.ok(host, "the poller's fake repo host isn't set up");
  if (m.overlaid === host) return;
  m.overlaid = host;
  const prev = {
    ciChecksOnSha: host.ciChecksOnSha.bind(host),
    checksOnSha: host.checksOnSha.bind(host),
  };
  const now = async (repo: string, sha: string): Promise<CiCheck[] | null> => {
    const base = await prev.ciChecksOnSha(repo, sha);
    if (!base) return base;
    const asked = host.reruns.filter((r) => r.key === `${repo}@${sha}`).flatMap((r) => r.checks);
    return base.map((x) => {
      const r = m.reruns.get(`${sha}#${x.name}`);
      return r && asked.includes(x.name) ? laid(r, x) : x;
    });
  };
  host.ciChecksOnSha = now;
  host.checksOnSha = async (repo, sha) => {
    const list = await now(repo, sha);
    if (!list || !list.length) return prev.checksOnSha(repo, sha);
    return list.some((x) => x.conclusion === "failure") ? "failure" : list.some((x) => x.conclusion === "pending") ? "pending" : "success";
  };
  host.failedChecksOnSha = async (repo, sha) =>
    ((await now(repo, sha)) ?? []).filter((x) => x.conclusion === "failure").map((x) => ({ name: x.name, url: x.url, log: null }));
  host.pendingChecksOnSha = async (repo, sha) =>
    ((await now(repo, sha)) ?? []).filter((x) => x.conclusion === "pending").map((x) => x.name);
}

function onRerun(world: object, check: string, sha: string, r: InReviewRerun): void {
  overlay(world);
  mine(world).reruns.set(`${sha}#${check}`, r);
}

Given("the check {string} passes when the worker re-runs it on {string}, at {string}", function (check: string, sha: string, url: string) {
  onRerun(this, check, sha, { then: "passed", url });
});

Given(/^the check "([^"]+)" fails again when the worker re-runs it on "([^"]+)", at "([^"]+)", failing the tests? (.+)$/,
  function (check: string, sha: string, url: string, tests: string) {
    onRerun(this, check, sha, { then: "failed", url, tests: [...tests.matchAll(/"([^"]+)"/g)].map((x) => x[1]) });
  });

Given("the worker's re-run of the check {string} on {string} is still running", function (check: string, sha: string) {
  onRerun(this, check, sha, { then: "running" });
});

When("the worker's re-run of the check {string} on {string} passes at {string}", function (check: string, sha: string, url: string) {
  onRerun(this, check, sha, { then: "passed", url });
});

// ---- the item comes back to InReview ----

/** Moves item `ext`, which an earlier poll sent back, to InReview, its run at the stage `stage`. */
async function comeBack(world: object, ext: string, stage: string): Promise<void> {
  const c = pollCtx(world);
  await pool().query(
    `update item set state = 'InReview', lease_owner = null, lease_expires = null where source_id = $1 and external_id = $2`,
    [c.sourceId, ext],
  );
  await pool().query(
    `update run set next_stage = $3 from item i where run.item_id = i.id and i.source_id = $1 and i.external_id = $2 and run.ended_at is null`,
    [c.sourceId, ext, stage],
  );
  (world as { pbi1137SetUpAgain?: boolean }).pbi1137SetUpAgain = true;
}

When("item {int} comes back to InReview with the head of PR {int} at {string}", long, async function (ext: number, n: number, sha: string) {
  await comeBack(this, String(ext), "open-pr");
  moveHead(this, n, sha);
  await backInReview(this, String(ext));
});

When("item {int} comes back to InReview with PR {int}'s head at commit {string}", long, async function (ext: number, n: number, sha: string) {
  await comeBack(this, String(ext), "pr-review");
  const p = prOf(this, n);
  p.headSha = sha;
  pollCtx(this).host!.checks.set(`${p.repo}@${sha}`, "success");
});

// ---- a merge check re-run ----

const TAP = (tests: string[]) => ["TAP version 13", ...tests.map((t, i) => `not ok ${i + 1} - ${t}`), `# fail ${tests.length}`].join("\n");
const NO_TEST_LOG = "src/totals.ts(12,7): error TS2322: Type 'string' is not assignable to type 'number'.\nError: Process completed with exit code 2.";

/** GitHub reports the merge check `check` on `sha` as `status`, at `url`, finished at `at`. */
function report(world: object, check: string, sha: string, status: "pending" | "success" | "failure", url: string, tests: string[], at: Date): void {
  const h = pollCtx(world).host!;
  const key = `${REPO}@${sha}`;
  h.runs.set(key, [...(h.runs.get(key) ?? []).filter((r) => r.name !== check), { name: check, status, url }]);
  h.checks.set(key, status);
  h.pendingChecks.set(key, status === "pending" ? [check] : []);
  const others = (h.ciChecks.get(key) ?? []).filter((x) => x.name !== check);
  const read: CiCheck = status === "pending"
    ? { name: check, conclusion: "pending", url, failingTests: [] }
    : { name: check, conclusion: status, url, failingTests: [...tests], completedAt: at.toISOString() };
  h.ciChecks.set(key, [...others, read]);
  if (status === "failure") {
    h.logs.set(`${key}:${check}`, tests.length ? TAP(tests) : NO_TEST_LOG);
    h.failedChecks.set(key, [{ name: check, url, log: null }]);
  } else {
    h.failedChecks.set(key, []);
  }
  // The merge commit is a commit #1065's Thens name.
  const roles = pbi292(world).roles;
  if (!roles.has(sha)) roles.set(sha, { kind: "sha", sha });
}

function failedMergeCheck(world: object, check: string, sha: string, url: string, tests: string[]): void {
  report(world, check, sha, "failure", url, tests, new Date());
  mine(world).merge = { check, sha };
}

Given("the check {string} has failed on commit {string} at {string}, failing the test {string}", function (check: string, sha: string, url: string, test: string) {
  failedMergeCheck(this, check, sha, url, [test]);
});

Given("the check {string} has failed on commit {string} at {string}, naming no failing test", function (check: string, sha: string, url: string) {
  failedMergeCheck(this, check, sha, url, []);
});

/** The poll that asks GitHub for the failed merge check's one re-run, as an earlier poll did. */
async function askedForRerun(world: object): Promise<MergeCheck> {
  const m = mine(world).merge;
  assert.ok(m, "no merge check failed");
  await poll(pollCtx(world));
  return m;
}

const later = () => new Date(Date.now() + 60_000);

Given("its one re-run on GitHub has passed at {string}", long, async function (url: string) {
  const m = await askedForRerun(this);
  report(this, m.check, m.sha, "success", url, [], later());
});

Given(/^its one re-run on GitHub has failed at "([^"]+)", failing the tests? (.+)$/, long, async function (url: string, tests: string) {
  const m = await askedForRerun(this);
  report(this, m.check, m.sha, "failure", url, [...tests.matchAll(/"([^"]+)"/g)].map((x) => x[1]), later());
});

Given("its one re-run on GitHub is still running", long, async function () {
  const m = await askedForRerun(this);
  report(this, m.check, m.sha, "pending", "", [], later());
});

When("its one re-run on GitHub passes at {string}", function (url: string) {
  const m = mine(this).merge;
  if (m) report(this, m.check, m.sha, "success", url, [], later());
});

Given(re(`GitHub refuses the first merge of PR (\\d+), answering (\\d+) with the message "([^"]+)"`), function (n: string, _status: string, message: string) {
  const p = prOf(this, Number(n));
  (p.refusals ??= []).push(message);
});

// ---- the issues ----

When("that flaky issue is closed", function () {
  pbi1065.closeFiled(this);
});

// ---- the log ----

function linesLogged(world: object): string[] {
  const c = pollCtx(world);
  assert.equal(c.error, undefined, `the poll failed: ${String(c.error)}`);
  return mine(world).log;
}

function noTestLines(world: object): string[] {
  return linesLogged(world).filter((l) => RERUN_WORD.test(l) && /pass/i.test(l) && /\b(no|none|didn't name|did not name)\b/i.test(l) && /\btests?\b/i.test(l));
}

Then("the log says exactly once that a re-run passed for a check whose first run named no failing test", function () {
  const found = noTestLines(this);
  assert.equal(found.length, 1, `${found.length} log lines say a re-run passed for a check whose first run named no failing test:\n${found.join("\n")}`);
  mine(this).lineRead = true;
});

Then("the log says the flaky issue for the test {string} couldn't be filed for item {int}", function (test: string, ext: number) {
  const all = linesLogged(this);
  const found = all.filter((l) => l.includes(test) && /flaky/i.test(l) && namesWord(l, String(ext))
    && /couldn't|could not|can't|cannot|failed|wasn't|was not|not filed|refused/i.test(l));
  assert.ok(found.length > 0, `no log line says the flaky issue for the test "${test}" couldn't be filed for item ${ext}:\n${all.join("\n")}`);
});

// ---- the worker's start line ----

Then("the worker's output since it started has exactly one line saying it files flaky-test issues for the re-runs it asks for on a PR in review and on a merge check", function () {
  const m = mine(this);
  assert.ok(m.startedAt !== null, "the worker never started");
  const out = m.stdout.slice(m.startedAt);
  const saying = out.filter((l) => /flaky/i.test(l) && /re-?run/i.test(l) && /review/i.test(l) && /merge check/i.test(l));
  assert.equal(saying.length, 1, `the worker printed ${saying.length} lines saying it files flaky-test issues for its re-runs in review and on a merge check:\n${out.join("\n")}`);
});
