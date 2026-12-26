// Step definitions for features/pbi-1065-ci-rerun-pass-files-flaky-test-issue.feature.
//
// The cell scenarios run the engine through PBI 18's harness, on #974's whole set of fakes (pbi974.adopt, ready and
// beginNext): PBI 128's fake repo host, PR reviewer and PR addresser, PBI 130's person's thread, PBI 292's CI by commit
// and by check, PBI 233's re-runs on it, PBI 515's fake clock and #974's re-runs by claim, with PBI 423's next claim.
// On top of them:
//
// - What a re-run reports. "The check <c> passes when it is re-run on <commit>, at <url>" is PBI 233's re-run that
//   passes, at that URL. "Fails again when it is re-run on <commit>, at <url>, failing the test <t>" is PBI 233's re-run
//   that fails again. "The re-run is still running when the cell reads CI on it" and "has passed at <url> when the next
//   claim's cell reads CI on it" are #974's re-run that is still running in the first claim and has passed, at that
//   URL, by the next. "CI reports the check <c> failed on <commit> at <url>", with no failing test, is PBI 292's check
//   whose log names no failing test, and "the log of the check names no failing test" says so of a check already named.
//   "Green's fix is the commit <label>" is PBI 292's Green's fix.
// - The item and its repo. Item 482 lives in "acme/widgets". "A run for item <n> in the repo <r>" is PBI 18's run for
//   an item <n> that lives in <r>. The fake control plane knows them, as the real one knows a run's item and repo.
// - The issues. Each repo's issues are kept by the fake issue host: the ones a step puts there, open or closed, with
//   their number, labels and text (a title naming the test, and a body), and the ones the factory files. An issue
//   filed by the factory gets the next number after every issue already in its repo, from 1001. A comment the factory
//   makes is added to its issue. "The repo host refuses to file issues in <r>, answering <status> with the message
//   <m>" makes each issue filed there throw an error with that status and message; comments still go through.
// - The cell API's `fileFlaky(sha, reruns)` (src/cell/api-client.ts) is the fake control plane's: it records a "/flaky"
//   call with the commit and its re-runs, and runs the real fileFlaky (src/control/flaky-filing.ts) over the fake issue host, for the
//   item's repo and the item as `#<n>`, answering what it answers.
// - Ending a claim. "The cell's claim ends right after the factory files the flaky issue for (comments on issue #<n>
//   for) the check <c> on <commit>": once a `fileFlaky` call holding that check on that commit has filed an issue (commented on
//   issue #<n>), every lease answer in the claim says a restart is being prepared, so the cell ends its claim at the
//   next stage boundary and the item goes back to Queued, its run at the stage it was in (PBI 301). "That flaky issue
//   is closed before the next claim" closes every flaky issue the factory filed as the next claim begins.
//
// What the Thens read:
// - An attempt's message is the message of the /stage report that ended it, across the run's claims (PBI 292's
//   `ended`). "The <stage> stage's last attempt's message" is the last such message of that stage. A message says a
//   thing of a check when one of its sentences (or lines, PBI 233's `sentences`) names the check as a word of its own
//   (PBI 292's `namesWord`) and says it:
//   - "the first run of the check <c> failed the test <t>": the sentence holds <t> and says "fail";
//   - "the first run of the check <c> named no failing test": the sentence says "no", "none" or "didn't name", and
//     "test";
//   - "passed on the re-run": as PBI 233 reads it, "re-run" or "re-ran", and "pass".
//   The message "says the flaky issue for the test <t> couldn't be filed" when a sentence holds <t>, says "flaky" and
//   says "couldn't", "could not", "can't", "cannot", "failed", "wasn't", "was not", "not filed" or "refused".
// - "The open-pr attempt that read CI on <commit>" is the open-pr attempt open when the cell asked `checks` about the
//   commit; it "says CI failed on <commit>" as PBI 292 reads it.
// - The issues "filed in <r>" are the ones the factory filed there in the scenario. An issue's text is its title and
//   body. It names a test when its text holds the test's name; a check when its text names the check as a word of its
//   own; a commit when its text holds the commit's first 7 characters; it links a run when its text holds the run's URL,
//   not followed by more of a path; and names the item as "#<n>" when its text holds "#<n>", not part of a longer
//   number. "That flaky issue" is the one issue the factory filed. Its new comments, and an issue's, are the comments
//   the factory made on it in the scenario; "the new comment" and "that comment" are the one such comment, read as an
//   issue's text is.
// - The worker's output since it started is every line it printed to stdout from "When the worker starts" on. A line
//   "says it files flaky-test issues for CI re-runs that pass" when it says "flaky", "re-run" or "rerun", and "pass".
//
// Given and When only set up and record. Every assertion is in a Then.
import { AfterStep, Before, BeforeStep, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { fileFlaky, FLAKY_LABEL, type FlakyIssue, type FlakyOutcome, type FlakyRerun, type FlakyTracker } from "../../src/control/flaky-filing.ts";
import type { Ctx as CellCtx } from "./pbi-18.steps.ts";
import { setUp } from "./pbi-18.steps.ts";
import { ctx as p156 } from "./pbi-156.steps.ts";
import { failsOnRerun, passesOnRerun, RERUN_WORD, sentences } from "./pbi-233.steps.ts";
import { addRule, ctx as ci292, ended, keyOf, namesWord, roleOf, shaOf } from "./pbi-292.steps.ts";
import { pbi974 } from "./pbi-974.steps.ts";

const ITEM = "482";
const REPO = "acme/widgets";
const FIRST_FILED = 1001;
const re = (s: string) => new RegExp(`^${s}$`);
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const short = (sha: string) => sha.slice(0, 7);

type Comment = { body: string; byFactory: boolean };
type Issue = { repo: string; number: number; title: string; body: string; open: boolean; labels: string[]; comments: Comment[]; byFactory: boolean };
type EndAfter = { kind: "file"; check: string; label: string } | { kind: "comment"; check: string; label: string; issue: number };
type Mine = {
  item: string;
  itemRepo: string;
  issues: Issue[];
  /** The repos that refuse to file issues, with the status and message they answer. */
  refuse: Map<string, { status: number; message: string }>;
  endAfter: EndAfter | null;
  /** Whether each lease answer in this claim says a restart is being prepared. */
  restarting: boolean;
  closeAtNext: boolean;
  /** The cell API this file last laid its own methods over, and what it made of it. */
  laidOn: Record<string, unknown> | null;
  laid: Record<string, unknown> | null;
  that: Issue | null;
  thatComment: Comment | null;
  /** The worker's stdout lines since it started, and the console.log it replaced. */
  output: string[] | null;
  log: typeof console.log | null;
};

function mine(world: object): Mine {
  const w = world as { pbi1065?: Mine };
  w.pbi1065 ??= {
    item: ITEM, itemRepo: REPO, issues: [], refuse: new Map(), endAfter: null, restarting: false, closeAtNext: false,
    laidOn: null, laid: null, that: null, thatComment: null, output: null, log: null,
  };
  return w.pbi1065;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

/** #1065's word in steps other features define. */
export const pbi1065 = {
  active: (world: object) => (world as { pbi1065?: Mine }).pbi1065 !== undefined,
  /** "Green's fix is the commit <label>": PBI 292's Green's fix, the next new commit CI is asked about. */
  greenFixIs(world: object, label: string) {
    const c = ci292(world);
    const n = [...c.roles.values()].filter((r) => r.kind === "fix").length + 1;
    c.roles.set(label, { kind: "fix", n });
  },
  /** #1137: closes every flaky issue the factory filed. */
  closeFiled(world: object) {
    for (const i of mine(world).issues) if (i.byFactory && i.labels.includes(FLAKY_LABEL)) i.open = false;
  },
  /** "That comment names the commit <label>", which PBI 960's step hands over. */
  thatCommentNamesCommit(world: object, label: string) {
    thatComment(world, "names the commit", label);
  },
  /** The fake issue host, which the scheduler's merged-CI pass (#1019), the poller and the webhook handler (#1137) file flaky issues through. */
  tracker: (world: object): FlakyTracker => tracker(world),
  /** #1019: issue #<n> in the item's repo, with its comments, as this file keeps it. */
  issue: (world: object, n: number) => issueNo(world, n),
  /** #1019: each issue labelled `flaky` in `repo`, open or closed, the factory filed or a step put there. */
  flaky: (world: object, repo: string) => mine(world).issues.filter((i) => i.repo === repo && i.labels.includes(FLAKY_LABEL)),
  /** #1019, #1137: the one flaky issue the factory filed, as "that flaky issue" reads it. */
  that: (world: object) => that(world),
};

// ---- the fake issue host ----

function tracker(world: object): FlakyTracker {
  const m = mine(world);
  const find = (repo: string, number: number) => {
    const i = m.issues.find((x) => x.repo === repo && x.number === number);
    if (!i) throw Object.assign(new Error(`Not Found: no issue #${number} in ${repo}`), { status: 404 });
    return i;
  };
  return {
    async issuesWithLabel(repo: string, label: string): Promise<FlakyIssue[]> {
      return m.issues.filter((i) => i.repo === repo && i.labels.includes(label))
        .map((i) => ({ repo: i.repo, number: i.number, title: i.title, body: i.body, open: i.open, labels: [...i.labels] }));
    },
    async comments(repo: string, number: number): Promise<string[]> {
      return find(repo, number).comments.map((c) => c.body);
    },
    async fileIssue(repo: string, p: { title: string; body: string; labels: string[] }): Promise<number> {
      const refused = m.refuse.get(repo);
      if (refused) throw Object.assign(new Error(refused.message), { status: refused.status });
      const number = Math.max(FIRST_FILED - 1, ...m.issues.filter((i) => i.repo === repo).map((i) => i.number)) + 1;
      m.issues.push({ repo, number, title: p.title, body: p.body, open: true, labels: [...p.labels], comments: [], byFactory: true });
      return number;
    },
    async comment(repo: string, number: number, body: string): Promise<void> {
      find(repo, number).comments.push({ body, byFactory: true });
    },
    // The fake repo has every label, so the factory creates none.
    async label(_repo: string, name: string) {
      return { name, color: "fbca04", description: "" };
    },
    async createLabel() {},
  };
}

const filedCount = (m: Mine) => m.issues.filter((i) => i.byFactory).length;
const commentCount = (m: Mine, n: number) => m.issues.filter((i) => i.repo === m.itemRepo && i.number === n).flatMap((i) => i.comments).filter((c) => c.byFactory).length;

// ---- laying this file's cell API over the run ----

/** Lays the fake control plane's `fileFlaky` and the restart on its lease answers over whatever cell API the run has now. */
function layMine(world: object) {
  const m = mine(world);
  const run = cell(world);
  const extra = run.apiExtra ?? {};
  if (m.laid && extra === m.laid) return;
  const prevLease = extra.lease as ((...a: unknown[]) => Promise<{ stop: boolean; restarting?: boolean }>) | undefined;
  const at = () => (run.now ?? (() => new Date()))().getTime();
  m.laidOn = extra;
  m.laid = {
    ...extra,
    async lease(...a: unknown[]) {
      // PBI 18's own lease records the call, which this one stands in for.
      const answer = prevLease ? await prevLease(...a) : (run.calls.push({ route: "/lease", body: {}, at: at() }), { stop: false });
      return m.restarting ? { ...answer, restarting: true } : answer;
    },
    async fileFlaky(sha: string, reruns: FlakyRerun[]): Promise<FlakyOutcome[]> {
      run.calls.push({ route: "/flaky", body: { sha, reruns: reruns.map((r) => ({ ...r, tests: [...(r.tests ?? [])] })) }, at: at() });
      const filed = filedCount(m);
      const end = m.endAfter;
      const comments = end?.kind === "comment" ? commentCount(m, end.issue) : 0;
      const out = await fileFlaky(tracker(world), m.itemRepo, `#${m.item}`, reruns);
      if (end && reruns.some((r) => r.check === end.check) && sha === shaOf(world, end.label)) {
        if (end.kind === "file" ? filedCount(m) > filed : commentCount(m, end.issue) > comments) m.restarting = true;
      }
      return out;
    },
  };
  run.apiExtra = m.laid;
}

Before({ tags: "@pbi-1065" }, function () {
  mine(this);
  pbi974.adopt(this);
});

BeforeStep({ tags: "@pbi-1065" }, function ({ pickleStep }) {
  const text = pickleStep.text;
  if (text === "the worker starts") {
    const m = mine(this);
    m.output = [];
    m.log = console.log;
    const log = m.log;
    const out = m.output;
    console.log = (...a: unknown[]) => {
      for (const line of a.map(String).join(" ").split("\n")) out.push(line);
      log(...a);
    };
    return;
  }
  if (!(this as { pbi18?: unknown }).pbi18) return;
  if (text === "the cell runs") {
    pbi974.ready(this);
    layMine(this);
    return;
  }
  if (!text.startsWith("the next claim's cell runs from")) return;
  const m = mine(this);
  pbi974.beginNext(this);
  m.restarting = false;
  m.endAfter = null;
  if (m.closeAtNext) for (const i of m.issues) if (i.byFactory && i.labels.includes(FLAKY_LABEL)) i.open = false;
  layMine(this);
});

AfterStep({ tags: "@pbi-1065" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the worker starts") return;
  const m = mine(this);
  if (m.log) console.log = m.log;
  m.log = null;
});

// ---- Givens: the item and its repo ----

Given("a run for item {int} in the repo {string} whose scenarios were signed off", function (n: number, repo: string) {
  // The Background's run, and PBI 128's fakes on it, give way to this one, as PBI 130's run does.
  const w = this as { pbi128?: unknown; pbi128Later?: boolean };
  if (w.pbi128) {
    delete w.pbi128;
    w.pbi128Later = true;
  }
  setUp(this, "red", true);
  const m = mine(this);
  m.item = String(n);
  m.itemRepo = repo;
});

// ---- Givens: CI and its re-runs ----

// Only the PR's first head: on a commit named by its label, PBI 229's "CI reports the check {string} failed on {string}
// at {string}" is the step, and a second definition would make it ambiguous.
Given(re(`CI reports the check "([^"]+)" failed on (the PR's first head)(?: "([^"]+)")? at "([^"]+)"`),
  function (check: string, head: string, headLabel: string | undefined, url: string) {
    addRule(this, roleOf(this, head, headLabel), { name: check, conclusion: "failure", url, failingTests: [] });
  });

Given("the log of the check {string} on {string} names no failing test", function (check: string, label: string) {
  const c = ci292(this);
  const role = c.roles.get(label);
  if (!role) return;
  for (const x of c.rules.get(keyOf(role)) ?? []) if (x.name === check) x.failingTests = [];
});

Given("the check {string} passes when it is re-run on {string}, at {string}", function (check: string, label: string, url: string) {
  passesOnRerun(this, label, check, url);
});

Given(/^the check "([^"]+)" fails again when it is re-run on "([^"]+)", at "([^"]+)", failing the tests? (.+)$/,
  function (check: string, label: string, url: string, tests: string) {
    failsOnRerun(this, label, check, url, quoted(tests));
  });

Given("the re-run of the check {string} on {string} is still running when the cell reads CI on it", function (check: string, label: string) {
  pbi974.runningInFirst(this, label, check);
});

Given("the re-run of the check {string} on {string} has passed at {string} when the next claim's cell reads CI on it",
  function (check: string, label: string, url: string) {
    pbi974.passesByNext(this, label, check, url);
  });

// ---- Givens: the issues ----

function seed(world: object, open: boolean, number: number, label: string, repo: string, title: string, body: string) {
  mine(world).issues.push({ repo, number, title, body, open, labels: [label], comments: [], byFactory: false });
}

Given(/^(an open|a closed) issue #(\d+) labelled "([^"]+)" in "([^"]+)" names the test "([^"]+)"$/,
  function (state: string, n: string, label: string, repo: string, test: string) {
    seed(this, state === "an open", Number(n), label, repo, `Flaky test: ${test}`, `The test "${test}" fails now and then, and passes when CI is run again.`);
  });

Given("no open issue labelled {string} in {string} names the test {string}", function (label: string, repo: string, test: string) {
  // No step put one there: the fake issue host starts each scenario empty.
  const m = mine(this);
  m.issues = m.issues.filter((i) => !(i.repo === repo && i.open && i.labels.includes(label) && `${i.title}\n${i.body}`.includes(test)));
});

Given("the factory filed issue #{int} labelled {string} in {string} for the test {string} in an earlier run for item {int}",
  function (n: number, label: string, repo: string, test: string, item: number) {
    seed(this, true, n, label, repo, `Flaky test: ${test}`, [
      `The test "${test}" failed on the check "ci" on commit 5eed001, and the check passed when the factory re-ran it.`,
      "",
      `- First run: https://github.com/${repo}/actions/runs/6101`,
      `- Re-run: https://github.com/${repo}/actions/runs/6111`,
      `- Item: #${item}`,
    ].join("\n"));
  });

Given("the repo host refuses to file issues in {string}, answering {int} with the message {string}", function (repo: string, status: number, message: string) {
  mine(this).refuse.set(repo, { status, message });
});

Given("the cell's claim ends right after the factory files the flaky issue for the check {string} on {string}", function (check: string, label: string) {
  mine(this).endAfter = { kind: "file", check, label };
});

Given("the cell's claim ends right after the factory comments on issue #{int} for the check {string} on {string}", function (n: number, check: string, label: string) {
  mine(this).endAfter = { kind: "comment", check, label, issue: n };
});

Given("that flaky issue is closed before the next claim", function () {
  mine(this).closeAtNext = true;
});

// ---- Given and Then: the worker ----

Given("the worker's environment sets every setting it needs", function () {
  // Every setting main reads before it opens the database, which nothing listens for, so it stops there.
  p156(this).env = {
    FACTORY_ENV: "local", FACTORY_DB_URI: "postgres://nobody@127.0.0.1:1/none",
    FACTORY_BLOB: "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=a2V5;BlobEndpoint=http://blob.test:7410/devstoreaccount1;",
    CELL_SECRET: "s", GITHUB_APP_ID: "1", GITHUB_APP_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t", CELL_IMAGE: "factory-cell:test",
    CELL_CONTROL_URL: "http://control.test:7400",
  };
});

Then("the worker's output since it started has exactly one line saying it files flaky-test issues for CI re-runs that pass", function () {
  const out = mine(this).output;
  assert.ok(out, "the worker never started");
  const saying = out.filter((l) => /flaky/i.test(l) && RERUN_WORD.test(l) && /pass/i.test(l));
  assert.equal(saying.length, 1, `the worker printed ${saying.length} lines saying it files flaky-test issues for CI re-runs that pass:\n${out.join("\n")}`);
});

// ---- Thens: the attempts' messages ----

function lastMessage(world: object, stageId: string): string {
  const a = ended(world).filter((x) => x.stageId === stageId).at(-1);
  assert.ok(a, `no ${stageId} attempt ended`);
  return a.message;
}

const failedTest = (check: string, test: string) => (s: string) => namesWord(s, check) && s.includes(test) && /fail/i.test(s);
const namedNone = (check: string) => (s: string) => namesWord(s, check) && /\b(no|none|didn't name|did not name)\b/i.test(s) && /\btests?\b/i.test(s);

function saysFailedTest(world: object, stageId: string, check: string, test: string) {
  const m = lastMessage(world, stageId);
  assert.ok(sentences(m).some(failedTest(check, test)), `the ${stageId} attempt's message doesn't say the first run of the check "${check}" failed the test "${test}": ${m}`);
}

Then(re(`the (open-pr stage's last|address) attempt's message says the first run of the check "([^"]+)" failed the test "([^"]+)"`),
  function (which: string, check: string, test: string) {
    saysFailedTest(this, which === "address" ? "address" : "open-pr", check, test);
  });

Then("the open-pr stage's last attempt's message doesn't say the first run of the check {string} failed the test {string}", function (check: string, test: string) {
  const m = lastMessage(this, "open-pr");
  const saying = sentences(m).filter(failedTest(check, test));
  assert.deepEqual(saying, [], `the open-pr attempt's message says the first run of the check "${check}" failed the test "${test}": ${m}`);
});

Then("the open-pr stage's last attempt's message says the first run of the check {string} named no failing test", function (check: string) {
  const m = lastMessage(this, "open-pr");
  assert.ok(sentences(m).some(namedNone(check)), `the open-pr attempt's message doesn't say the first run of the check "${check}" named no failing test: ${m}`);
});

Then("the address attempt's message says the check {string} passed on the re-run", function (check: string) {
  const m = lastMessage(this, "address");
  assert.ok(sentences(m).some((s) => namesWord(s, check) && RERUN_WORD.test(s) && /pass/i.test(s)), `the address attempt's message doesn't say the check "${check}" passed on the re-run: ${m}`);
});

Then("the open-pr stage's last attempt's message says the flaky issue for the test {string} couldn't be filed", function (test: string) {
  const m = lastMessage(this, "open-pr");
  const ok = sentences(m).some((s) => s.includes(test) && /flaky/i.test(s) && /couldn't|could not|can't|cannot|failed|wasn't|was not|not filed|refused/i.test(s));
  assert.ok(ok, `the open-pr attempt's message doesn't say the flaky issue for the test "${test}" couldn't be filed: ${m}`);
});

Then("the open-pr attempt that read CI on {string} says CI failed on {string}", function (label: string, failedOn: string) {
  const run = cell(this);
  assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
  const sha = shaOf(this, label);
  const all = [...(run.earlierCalls ?? []), ...run.calls];
  let open: number | null = null;
  let reading: number | null = null;
  let message: string | null = null;
  for (const x of all) {
    if (x.route === "/stage" && x.body.stageId === "open-pr" && x.body.status === "started") open = Number(x.body.attempt);
    if (x.route === "/checks" && x.body.sha === sha && open !== null && reading === null) reading = open;
    if (x.route === "/stage" && x.body.stageId === "open-pr" && x.body.status !== "started" && reading !== null && Number(x.body.attempt) === reading) {
      message = String(x.body.message ?? "");
      break;
    }
  }
  assert.ok(reading !== null, `no open-pr attempt read CI on ${short(sha)}`);
  assert.ok(message !== null, `open-pr attempt ${reading}, which read CI on ${short(sha)}, never ended`);
  const failed = shaOf(this, failedOn);
  assert.ok(message.split("\n").some((l) => /CI failed/i.test(l) && l.includes(short(failed))), `open-pr attempt ${reading} doesn't say CI failed on ${short(failed)}: ${message}`);
});

// ---- Thens: the issues ----

const textOf = (i: { title?: string; body: string }) => `${i.title ?? ""}\n${i.body}`;
const linksUrl = (t: string, url: string) => new RegExp(`${escapeRe(url)}(?![\\w/-])`).test(t);
const namesItem = (t: string, ref: string) => new RegExp(`(?<![\\d#&])${escapeRe(ref)}(?!\\d)`).test(t);

function filedIn(world: object, repo: string): Issue[] {
  const run = (world as { pbi18?: CellCtx }).pbi18;
  if (run) assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
  return mine(world).issues.filter((i) => i.byFactory && i.repo === repo && i.labels.includes(FLAKY_LABEL));
}

const describe = (list: Issue[]) => list.map((i) => `#${i.number} ${JSON.stringify(textOf(i))}`).join("\n");

Then(re(`exactly (one|\\d+) issues? labelled "([^"]+)" (?:was|were) filed in "([^"]+)"`), function (n: string, label: string, repo: string) {
  assert.equal(label, FLAKY_LABEL);
  const want = n === "one" ? 1 : Number(n);
  const list = filedIn(this, repo);
  assert.equal(list.length, want, `the factory filed ${list.length} issues labelled "${label}" in ${repo}, not ${want}:\n${describe(list)}`);
  if (list.length === 1) mine(this).that = list[0];
});

Then("no issue labelled {string} was filed in {string}", function (label: string, repo: string) {
  assert.equal(label, FLAKY_LABEL);
  const list = filedIn(this, repo);
  assert.equal(list.length, 0, `the factory filed issues labelled "${label}" in ${repo}:\n${describe(list)}`);
});

Then("no issue labelled {string} in {string} names the test {string}", function (label: string, repo: string, test: string) {
  const list = mine(this).issues.filter((i) => i.repo === repo && i.labels.includes(label) && textOf(i).includes(test));
  assert.deepEqual(list.map((i) => i.number), [], `issues labelled "${label}" in ${repo} name the test "${test}":\n${describe(list)}`);
});

Then("one flaky issue names the test {string}", function (test: string) {
  const m = mine(this);
  const list = filedIn(this, m.itemRepo).filter((i) => textOf(i).includes(test));
  assert.equal(list.length, 1, `${list.length} flaky issues the factory filed name the test "${test}":\n${describe(filedIn(this, m.itemRepo))}`);
});

function that(world: object): Issue {
  const m = mine(world);
  if (m.that) return m.that;
  const all = mine(world).issues.filter((i) => i.byFactory && i.labels.includes(FLAKY_LABEL));
  assert.equal(all.length, 1, `the factory filed ${all.length} flaky issues, so there's no one flaky issue:\n${describe(all)}`);
  return (m.that = all[0]);
}

type Thing = (t: string, world: object, value: string) => boolean;
const THINGS: Record<string, { what: string; holds: Thing }> = {
  "names the test": { what: "name the test", holds: (t, _w, v) => t.includes(v) },
  "names the check": { what: "name the check", holds: (t, _w, v) => namesWord(t, v) },
  "names the commit": { what: "name the commit", holds: (t, w, v) => t.includes(short(shaOf(w, v))) },
  "links the first run": { what: "link the first run", holds: (t, _w, v) => linksUrl(t, v) },
  "links the re-run": { what: "link the re-run", holds: (t, _w, v) => linksUrl(t, v) },
  "names the item as": { what: "name the item as", holds: (t, _w, v) => namesItem(t, v) },
};
const NEG: Record<string, string> = {
  "doesn't name the test": "names the test", "doesn't name the check": "names the check", "doesn't name the commit": "names the commit",
  "doesn't link": "links the first run",
};
const POS_RE = Object.keys(THINGS).join("|");
const NEG_RE = Object.keys(NEG).join("|");

function holds(world: object, text: string, how: string, value: string, who: string) {
  const neg = NEG[how];
  const t = THINGS[neg ?? how];
  const got = t.holds(text, world, value);
  assert.equal(got, !neg, `${who} ${neg ? "does" : "doesn't"} ${t.what} "${value}": ${JSON.stringify(text)}`);
}

Then(re(`that flaky issue (${POS_RE}|${NEG_RE}) "([^"]+)"`), function (how: string, value: string) {
  const i = that(this);
  holds(this, textOf(i), how, value, `flaky issue #${i.number}`);
});

function newComments(world: object, i: Issue): Comment[] {
  const run = (world as { pbi18?: CellCtx }).pbi18;
  if (run) assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
  return i.comments.filter((c) => c.byFactory);
}

function issueNo(world: object, n: number): Issue {
  const m = mine(world);
  const i = m.issues.find((x) => x.repo === m.itemRepo && x.number === n);
  assert.ok(i, `no issue #${n} in ${m.itemRepo}`);
  return i;
}

function oneNew(world: object, i: Issue): Comment {
  const list = newComments(world, i);
  assert.equal(list.length, 1, `issue #${i.number} has ${list.length} new comments, not one:\n${list.map((c) => JSON.stringify(c.body)).join("\n")}`);
  return list[0];
}

Then("that flaky issue has exactly one new comment", function () {
  mine(this).thatComment = oneNew(this, that(this));
});

Then("that flaky issue has no new comment", function () {
  const i = that(this);
  const list = newComments(this, i);
  assert.equal(list.length, 0, `flaky issue #${i.number} has ${list.length} new comments:\n${list.map((c) => JSON.stringify(c.body)).join("\n")}`);
});

function thatComment(world: object, how: string, value: string) {
  const c = mine(world).thatComment;
  assert.ok(c, "no step found that comment");
  holds(world, textOf(c), how, value, "the comment");
}

// "That comment names the commit" is PBI 960's step, which hands over to pbi1065.thatCommentNamesCommit.
Then(re(`that comment (${Object.keys(THINGS).filter((k) => k !== "names the commit").join("|")}) "([^"]+)"`), function (how: string, value: string) {
  thatComment(this, how, value);
});

Then("issue #{int} has exactly one new comment", function (n: number) {
  oneNew(this, issueNo(this, n));
});

Then("issue #{int} has no new comment", function (n: number) {
  const i = issueNo(this, n);
  const list = newComments(this, i);
  assert.equal(list.length, 0, `issue #${n} has ${list.length} new comments:\n${list.map((c) => JSON.stringify(c.body)).join("\n")}`);
});

Then(re(`the new comment on issue #(\\d+) (${POS_RE}) "([^"]+)"`), function (n: string, how: string, value: string) {
  const c = oneNew(this, issueNo(this, Number(n)));
  holds(this, textOf(c), how, value, `the new comment on issue #${n}`);
});

Then("no comment on issue #{int} names the commit {string}", function (n: number, label: string) {
  const i = issueNo(this, n);
  newComments(this, i);
  const sha = short(shaOf(this, label));
  const naming = i.comments.filter((c) => c.body.includes(sha));
  assert.deepEqual(naming.map((c) => c.body), [], `comments on issue #${n} name the commit ${sha}`);
});
