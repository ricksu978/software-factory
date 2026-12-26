// Step definitions for features/pbi-1202-addresser-changes-pr-description-and-person-edits-kept.feature.
//
// Every scenario runs the cell engine through PBI 18's harness (setUp, "the cell runs" and runTheCell), with PBI 128's
// fake repo host, holding the run's PR as #57, and its scripted PR reviewer. The harness names its item 482. On top of
// them:
//
// - The PR's description. The Background's Givens say what the factory last wrote it from: the summary, the shadow risk
//   tier, the scenario Green passed and the Definition of Done line. Just before the cell runs, the PR on the fake host
//   gets that description, written as the engine writes one: the summary, then the factory's own parts from the
//   `Refs #482` line on. The cell's context gets the same in `prWrittenFrom` (#1202), with the Definition of Done
//   verdicts the factory checked then. A person's edit, "octo edited ...", changes the description on the host only.
// - "The run resumes at address": a claim at address, with octo's thread `PT-1` open on the PR and in the cell's
//   trusted comments, as the control plane hands it to an address run. The repo's trusted logins hold octo.
// - "The run resumes at pr-review": a claim at pr-review taking up the CI wait an earlier claim ended on at the PR's
//   head, with what that claim wrote the description from carried on the wait (PBI 515), so a passing review writes
//   the description again and hands the PR over.
// - The branch. Just before the cell runs, a commit holding the code that prints `orders saved in batches`, the
//   Background's log line, goes on the run's branch and on GitHub's copy of it, so Open PR's "Live evidence" check
//   finds it. That commit is the PR's head, "c0ffee1".
// - The PR addresser. It writes its new summary to the reply file its brief names, as a line `{"prSummary":"...","threadIds":["PT-1"]}`
//   (NEW_SUMMARY_KEY), a `{"threadId":"PT-1","fixed":true}` line for octo's thread, and the reply a step gives it, and
//   makes no commit. "First ... then, given the failed check, ..." answers its first call with one summary and every
//   later call with the other. It ends with ADDRESS DONE. Each of its calls is kept with its brief and the attempt of
//   its stage it ran in.
// - GitHub's writes. Each write of the PR's description, each reply and each resolve is logged in order, with the stage
//   and attempt it came in. A step can make GitHub refuse a write of the description with a status, as Octokit's error
//   carries it. Each description the host took is kept, so "never held" reads every one, the first included.
//
// What the Thens read:
// - "PR 57's description" is its body on the fake host once the cell ran. Its "summary part" is what comes before its
//   first `Refs #<n>` line, trimmed. "The last description the factory wrote" is the last body the engine sent.
// - An attempt's message is its last report other than `started`: its message and its failure reason.
import { BeforeStep, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADDRESS_DONE } from "../../src/cell/address-end.ts";
import { NEW_SUMMARY_KEY, SUMMARY_THREADS_KEY } from "../../src/cell/pr-body.ts";
import { setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128, ordinal } from "./pbi-128.steps.ts";

const ITEM = 482;
const PR = 57;
const REPO = "acme/app";
const BRANCH = "factory/pbi-482-r1";
const ADDRESSER = "factory-pr-addresser";
const THREAD = "PT-1";
const PERSON = "octo";
const SECTION = "Live evidence";
const PROBLEM = "Orders over 100 items time out.";
const LOG_LINE = "orders saved in batches";
const EVIDENCE = `The worker prints \`${LOG_LINE}\`.`;

type Log = { kind: "write" | "reply" | "resolve"; stage: string; attempt: number; threadId?: string; ok?: boolean };
type AddresserRun = { stage: string; attempt: number; prompt: string };

type Mine = {
  labels: Map<string, string>;
  dodLine: string | null;
  tier: string | null;
  scenarios: string[];
  summary: string | null;
  resumesAt: "address" | "pr-review" | null;
  thread: string | null;
  /** What the PR addresser writes as its new summary on its first call, and on every later one. */
  firstSummary: string | null;
  laterSummary: string | null;
  reply: string | null;
  /** A person's edit: the summary they wrote, and the factory's parts they changed. */
  personSummary: string | null;
  personTier: string | null;
  personRefs: { from: string; to: string } | null;
  /** GitHub refuses writes of the description: on every try, or on the first only. */
  refuse: { status: number; every: boolean } | null;
  writeTries: number;
  /** The descriptions the host held, the factory's last one first. */
  held: string[];
  log: Log[];
  addresser: AddresserRun[];
  installed: boolean;
};

function mine(world: object): Mine {
  const w = world as { pbi1202?: Mine };
  assert.ok(w.pbi1202, "no #1202 run was set up");
  return w.pbi1202;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const originHead = (c: CellCtx) => git(c.root, "--git-dir", c.origin, "rev-parse", `refs/heads/${BRANCH}`);

/** A summary in the shape the Background's: the problem with `says` after it, and the "Live evidence" section unless left out. */
const summaryThatSays = (says: string, evidence = true) =>
  `## Problem\n\n${PROBLEM} ${says}${evidence ? `\n\n## ${SECTION}\n\n${EVIDENCE}` : ""}`;

/** A person's edit of the Background's summary, with `says` after its problem, as in "time out, as the desk reported." */
const personSummary = (says: string) => `## Problem\n\n${PROBLEM.replace(/\.$/, "")}, ${says}.\n\n## ${SECTION}\n\n${EVIDENCE}`;

/** The description the factory writes from `summary`, laid out as the engine's prBody lays one out. */
function factoryDescription(m: Mine, run: CellCtx, summary: string, tier = m.tier ?? "Medium", refs = `Refs #${ITEM}`): string {
  const rows = m.scenarios.map((s) => `| ${s} | failed | passed |`);
  return [
    summary.trim(),
    refs,
    "Reviewed against the factory's default `pr-review.md`.",
    "Self-review took 1 round.",
    rows.length ? `## Scenarios\n\n| Scenario | Red | Green |\n|---|---|---|\n${rows.join("\n")}` : "",
    `## Definition of Done\n\nThe factory checked these lines at ${run.startHead}.\n\n${m.dodLine ? `- [x] ${m.dodLine}` : ""}`,
    `## Shadow risk tier\n\n**${tier}**. Recorded only, so a person still approves this PR.\n\n- the fake classifier's call`,
  ].filter(Boolean).join("\n\n");
}

function hostPr(world: object) {
  const p = pr128(world).host.prs.find((x) => x.repo === REPO && x.number === PR);
  assert.ok(p, `the repo host holds no PR ${PR}`);
  return p;
}

/** The stage the cell last reported started, and that attempt's number. */
function attemptNow(run: CellCtx): { stage: string; attempt: number } {
  const s = run.calls.filter((x) => x.route === "/stage" && x.body.status === "started").at(-1);
  return { stage: String(s?.body.stageId ?? ""), attempt: Number(s?.body.attempt ?? 0) };
}

// ---- the fakes, put on the run just before it runs ----

function addresser(world: object, a: { prompt: string; model: string }) {
  const m = mine(world);
  const run = cell(world);
  const k = m.addresser.length;
  m.addresser.push({ ...attemptNow(run), prompt: a.prompt });
  const replyFile = /reply file is `([^`]+)`/.exec(a.prompt)?.[1];
  const summary = k === 0 ? m.firstSummary : (m.laterSummary ?? m.firstSummary);
  if (replyFile) {
    if (m.thread !== null && a.prompt.includes(THREAD)) {
      appendFileSync(replyFile, JSON.stringify({ threadId: THREAD, fixed: true }) + "\n");
      if (m.reply !== null) appendFileSync(replyFile, JSON.stringify({ threadId: THREAD, body: m.reply }) + "\n");
    }
    // The summary names octo's thread as the one it answers, as the brief asks, so that thread alone needs no commit.
    if (summary !== null) appendFileSync(replyFile, JSON.stringify({ [NEW_SUMMARY_KEY]: summary, ...(m.thread !== null ? { [SUMMARY_THREADS_KEY]: [THREAD] } : {}) }) + "\n");
  }
  const text = `Wrote a new summary and marked the thread fixed.\n${ADDRESS_DONE}`;
  return { ok: true, text, costUsd: 0.5, tokensIn: 10, tokensOut: 5, model: a.model, limit: null, usage: null, transcript: "{}\n", sessionId: `addresser-${k + 1}` };
}

function install(world: object) {
  const m = mine(world);
  if (m.installed) return;
  m.installed = true;
  const run = cell(world);
  assert.ok(m.summary !== null, "no step said what summary the factory last wrote");
  assert.ok(m.resumesAt !== null, "no step said where the run resumes");

  // The branch holds the code that prints the Background's log line, so the cell's "Live evidence" check (#1139) finds
  // it. It's on GitHub's copy of the branch too, and the run starts from it, so the PR's head is still that commit.
  const work = run.dir;
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "orders.ts"), `console.log("${LOG_LINE}");\n`);
  git(work, "add", "src/orders.ts");
  git(work, "commit", "-q", "-m", "orders are saved in batches");
  git(work, "push", "-q", "origin", BRANCH);
  const was = run.startHead;
  run.startHead = git(work, "rev-parse", "HEAD");
  for (const [label, sha] of m.labels) if (sha === was) m.labels.set(label, run.startHead);

  // The description on GitHub: the factory's, or a person's edit of it.
  let refs = `Refs #${ITEM}`;
  if (m.personRefs) {
    assert.equal(m.personRefs.from, refs, `the factory's line is "${refs}", not "${m.personRefs.from}"`);
    refs = m.personRefs.to;
  }
  const onHost = factoryDescription(m, run, m.personSummary ?? m.summary, m.personTier ?? m.tier ?? "Medium", refs);
  hostPr(world).body = onHost;
  m.held.push(onHost);

  const dodVerdicts = m.dodLine ? [{ index: 1, criterion: m.dodLine, status: "passed", reason: "judged" }] : [];
  const writtenFrom = {
    summary: m.summary, tier: m.tier ?? "Medium", reasons: ["the fake classifier's call"], selfReviewRounds: 1,
    scenarios: m.scenarios.map((s): [string, string | null, string] => [s, "failed", "passed"]),
  };
  run.prNumber = PR;
  run.nextStage = m.resumesAt;
  run.riskAnswer = m.tier ?? "Medium";
  const comments = m.thread === null ? [] : [{ threadId: THREAD, path: "src/orders.ts", line: 12, author: PERSON, body: m.thread }];
  run.context = {
    ...run.context,
    dodVerdicts, dodCheckedSha: run.startHead, prWrittenFrom: writtenFrom,
    trustedComments: comments, trustedLogins: [PERSON],
    ...(comments.length ? { threadCommentCounts: { [THREAD]: 1 } } : {}),
    stageAttempts: m.resumesAt === "address" ? { "open-pr": 1, "pr-review": 1, address: 0 } : { "open-pr": 1 },
    ...(m.resumesAt === "pr-review"
      ? { ciWait: { stageId: "pr-review", sha: run.startHead, since: new Date(Date.now() - 5 * 60_000).toISOString(), pr: writtenFrom } }
      : {}),
  };

  // GitHub's writes, logged in order, and refused as a step says.
  const inner = run.repoHost as Record<string, (...a: any[]) => Promise<any>>;
  run.repoHost = new Proxy(inner, {
    get(target, key, receiver) {
      if (key === "openOrUpdatePr") {
        return async (p: { repo: string; body: string }) => {
          const at = attemptNow(run);
          m.writeTries++;
          const refused = m.refuse !== null && (m.refuse.every || m.writeTries === 1);
          m.log.push({ kind: "write", ...at, ok: !refused });
          if (refused) {
            throw Object.assign(new Error(`Server Error: GitHub answered ${m.refuse!.status} to the update of pull request #${PR}`), { name: "HttpError", status: m.refuse!.status });
          }
          const r = await target.openOrUpdatePr!(p);
          m.held.push(hostPr(world).body);
          return r;
        };
      }
      if (key === "replyToThread") {
        return async (repo: string, threadId: string, body: string) => {
          m.log.push({ kind: "reply", ...attemptNow(run), threadId });
          return target.replyToThread!(repo, threadId, body);
        };
      }
      if (key === "resolveThread") {
        return async (repo: string, threadId: string) => {
          m.log.push({ kind: "resolve", ...attemptNow(run), threadId });
          return target.resolveThread!(repo, threadId);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  }) as unknown as Record<string, unknown>;

  // The PR addresser is this file's. Every other call goes to PBI 128's agents.
  const wrapped = run.wrapAgent;
  assert.ok(wrapped, "PBI 128's agents aren't on the run");
  run.wrapAgent = (base) => {
    const w = wrapped(base);
    return async (a: any) => (a.agent === ADDRESSER ? addresser(world, a) : w(a));
  };
}

BeforeStep({ tags: "@pbi-1202" }, function ({ pickleStep }) {
  if (pickleStep.text === "the cell runs" && (this as { pbi1202?: Mine }).pbi1202) install(this);
});

// ---- for the steps other files define ----

function settled(world: object): CellCtx {
  const run = cell(world);
  assert.ok(mine(world).installed, "the cell never ran");
  assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
  return run;
}

function ended(run: CellCtx, stage: string): Record<string, any>[] {
  return run.calls.filter((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status !== "started").map((x) => x.body);
}

function threadBody(world: object, body: string): string {
  const m = mine(world);
  assert.equal(m.thread, body, `octo's thread is ${JSON.stringify(m.thread)}, not ${JSON.stringify(body)}`);
  return THREAD;
}

export const pbi1202 = {
  active(world: object): boolean {
    return !!(world as { pbi1202?: Mine }).pbi1202;
  },
  /** #1074's "the PR addresser ran N times in <stage>'s first attempt". */
  addresserRan(world: object, n: number, stage: string) {
    settled(world);
    const runs = mine(world).addresser;
    const got = runs.filter((a) => a.stage === stage && a.attempt === 1).length;
    assert.equal(got, n, `the PR addresser ran ${got} times in ${stage}'s first attempt: it ran in ${runs.map((a) => `${a.stage} attempt ${a.attempt}`).join(", ") || "none"}`);
  },
  /** #1074's "address ran N attempt(s)". */
  ranAttempts(world: object, n: number) {
    const run = settled(world);
    const started = new Set(run.calls.filter((x) => x.route === "/stage" && x.body.stageId === "address" && x.body.status === "started").map((x) => Number(x.body.attempt)));
    assert.equal(started.size, n, `address ran attempts ${[...started].join(", ") || "none"}`);
  },
  /** #1074's "no <stage> attempt ended as failed". */
  noneFailed(world: object, stage: string) {
    const run = settled(world);
    const failed = ended(run, stage).filter((b) => b.status === "failed");
    assert.deepEqual(failed.map((b) => `attempt ${b.attempt}: ${String(b.failureReason ?? b.message ?? "")}`), [], `a ${stage} attempt ended as failed`);
  },
  /** PBI 258's "the factory resolved the thread <t>". */
  resolvedThread(world: object, body: string) {
    settled(world);
    const id = threadBody(world, body);
    const c = pr128(world);
    assert.ok(c.host.resolvedThreads.some((r) => r.repo === REPO && r.threadId === id), `the factory didn't resolve the thread "${body}"`);
    const cs = (c.host.reviewComments.get(`${REPO}#${PR}`) ?? []).filter((x) => x.threadId === id);
    assert.ok(cs.length > 0 && cs.every((x) => x.resolved), `the thread "${body}" is open on the PR`);
  },
  /** PBI 258's "the factory posted the reply <r> in the thread <t>". */
  postedReply(world: object, reply: string, body: string) {
    settled(world);
    const id = threadBody(world, body);
    const posted = (pr128(world).host.reviewComments.get(`${REPO}#${PR}`) ?? []).filter((x) => x.threadId === id && x.author === "factory[bot]").map((x) => x.body);
    assert.ok(posted.includes(reply), `the factory didn't post "${reply}" in the thread "${body}": it posted ${JSON.stringify(posted)}`);
  },
};

// ---- the run ----

Given("a run for item {int} whose PR {int} is open at commit {string}", function (item: number, pr: number, label: string) {
  assert.equal(item, ITEM, `the harness's item is ${ITEM}`);
  assert.equal(pr, PR, `the fake repo host holds PR ${PR}`);
  const run = setUp(this, "address", true);
  run.prNumber = PR;
  (this as { pbi1202?: Mine }).pbi1202 = {
    labels: new Map([[label, run.startHead]]), dodLine: null, tier: null, scenarios: [], summary: null, resumesAt: null, thread: null,
    firstSummary: null, laterSummary: null, reply: null, personSummary: null, personTier: null, personRefs: null,
    refuse: null, writeTries: 0, held: [], log: [], addresser: [], installed: false,
  };
  pr128(this);
});

Given("the repo's Definition of Done has a line asking for a {string} section in the PR body", function (section: string) {
  const line = `The PR body's "${section}" section names one check that proves the change`;
  mine(this).dodLine = line;
  cell(this).dod = `- [ ] ${line}\n`;
});

Given("the run's shadow risk tier is {string}", function (tier: string) {
  mine(this).tier = tier;
});

Given("the run's scenario {string} passed at Green", function (name: string) {
  mine(this).scenarios.push(name);
});

Given("the factory last wrote PR {int}'s description with this summary:", function (pr: number, text: string) {
  assert.equal(pr, PR);
  mine(this).summary = text;
});

Given(/^the run resumes at (address|pr-review)$/, function (stage: "address" | "pr-review") {
  mine(this).resumesAt = stage;
  cell(this).nextStage = stage;
});

Given(/^"([^"]+)"'s unresolved thread "([^"]+)" on PR (\d+) sent the item back to address$/, function (person: string, body: string, pr: string) {
  assert.equal(person, PERSON);
  assert.equal(Number(pr), PR);
  const m = mine(this);
  m.thread = body;
  const c = pr128(this);
  const key = `${REPO}#${PR}`;
  const list = c.host.reviewComments.get(key) ?? [];
  list.push({ threadId: THREAD, path: "src/orders.ts", line: 12, author: PERSON, body, submittedAt: new Date(Date.now() - 3_600_000).toISOString() });
  c.host.reviewComments.set(key, list);
  c.personThreads.push({ threadId: THREAD, body });
});

// ---- the PR addresser ----

Given("the PR addresser writes this new summary, marks octo's thread fixed and makes no commit:", function (text: string) {
  mine(this).firstSummary = text;
});

Given(/^the PR addresser writes a new summary that says "([^"]*)", marks octo's thread fixed and makes no commit$/, function (says: string) {
  mine(this).firstSummary = summaryThatSays(says);
});

Given(/^the PR addresser replies "([^"]*)" on octo's thread$/, function (reply: string) {
  mine(this).reply = reply;
});

Given("the PR addresser first writes this new summary, marks octo's thread fixed and makes no commit:", function (text: string) {
  mine(this).firstSummary = text;
});

Given(/^the PR addresser first writes a new summary with no "Live evidence" section, marks octo's thread fixed and makes no commit$/, function () {
  mine(this).firstSummary = summaryThatSays("Each batch now holds 50 orders.", false);
});

Given(/^the PR addresser writes a new summary with no "Live evidence" section each time it's asked, marks octo's thread fixed and makes no commit$/, function () {
  const m = mine(this);
  m.firstSummary = summaryThatSays("Each batch now holds 50 orders.", false);
  m.laterSummary = m.firstSummary;
});

Given(/^given the failed check, the PR addresser writes a new summary that starts with "## Problem" and says "([^"]*)"$/, function (says: string) {
  mine(this).laterSummary = summaryThatSays(says);
});

Given(/^given the failed check, the PR addresser writes a new summary with a "Live evidence" section that says "([^"]*)"$/, function (says: string) {
  mine(this).laterSummary = summaryThatSays(says);
});

// ---- a person's edit ----

Given(/^"([^"]+)" edited the summary part of PR (\d+)'s description on GitHub after the factory last wrote it, to:$/, function (person: string, pr: string, text: string) {
  assert.equal(person, PERSON);
  assert.equal(Number(pr), PR);
  mine(this).personSummary = text;
});

Given(/^"([^"]+)" edited the summary part of PR (\d+)'s description on GitHub after the factory last wrote it, so it says "([^"]*)"$/, function (person: string, pr: string, says: string) {
  assert.equal(person, PERSON);
  assert.equal(Number(pr), PR);
  mine(this).personSummary = personSummary(says);
});

Given(/^"([^"]+)" edited PR (\d+)'s description on GitHub after the factory last wrote it, so its summary says "([^"]*)"$/, function (person: string, pr: string, says: string) {
  assert.equal(person, PERSON);
  assert.equal(Number(pr), PR);
  mine(this).personSummary = personSummary(says);
});

Given(/^"([^"]+)"'s edit also changed the shadow risk tier to "([^"]*)" and the line "([^"]*)" to "([^"]*)"$/, function (person: string, tier: string, from: string, to: string) {
  assert.equal(person, PERSON);
  const m = mine(this);
  m.personTier = tier;
  m.personRefs = { from, to };
});

// ---- GitHub refusing ----

Given("GitHub refuses every write of PR {int}'s description with status {int}", function (pr: number, status: number) {
  assert.equal(pr, PR);
  mine(this).refuse = { status, every: true };
});

Given("GitHub refuses the first write of PR {int}'s description with status {int} and takes the next one", function (pr: number, status: number) {
  assert.equal(pr, PR);
  mine(this).refuse = { status, every: false };
});

// ---- Thens: the description ----

function description(world: object): string {
  settled(world);
  return hostPr(world).body;
}

const REFS = /^Refs #\d+[ \t]*$/m;

function summaryPart(body: string): string {
  const at = body.search(REFS);
  return (at < 0 ? body : body.slice(0, at)).trim();
}

const lines = (body: string) => body.split("\n").map((l) => l.trimEnd());

/** The text of each section with this heading, up to the next `## ` heading. */
function sections(body: string, heading: string): string[] {
  const ls = lines(body);
  const out: string[] = [];
  ls.forEach((l, i) => {
    if (l.trim() !== `## ${heading}`) return;
    const end = ls.findIndex((x, j) => j > i && x.startsWith("## "));
    out.push(ls.slice(i + 1, end < 0 ? undefined : end).join("\n"));
  });
  return out;
}

Then("the summary part of PR {int}'s description is:", function (pr: number, text: string) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.equal(summaryPart(body), text.trim(), `PR ${PR}'s description is:\n${body}`);
});

Then("the summary part of PR {int}'s description is still the one the factory last wrote", function (pr: number) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.equal(summaryPart(body), mine(this).summary!.trim(), `PR ${PR}'s description is:\n${body}`);
});

Then("PR {int}'s description holds {string}", function (pr: number, text: string) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.ok(body.includes(text), `PR ${PR}'s description doesn't hold ${JSON.stringify(text)}:\n${body}`);
});

Then("PR {int}'s description says {string}", function (pr: number, text: string) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.ok(body.includes(text), `PR ${PR}'s description doesn't say ${JSON.stringify(text)}:\n${body}`);
});

Then("PR {int}'s description doesn't hold {string}", function (pr: number, text: string) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.ok(!body.includes(text), `PR ${PR}'s description holds ${JSON.stringify(text)}:\n${body}`);
});

Then("PR {int}'s description holds the line {string}", function (pr: number, line: string) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.ok(lines(body).some((l) => l.trim() === line), `PR ${PR}'s description has no line ${JSON.stringify(line)}:\n${body}`);
});

Then("PR {int}'s description holds {string} before its line {string}", function (pr: number, text: string, line: string) {
  assert.equal(pr, PR);
  const body = description(this);
  const ls = lines(body);
  const lineAt = ls.findIndex((l) => l.trim() === line);
  assert.ok(lineAt >= 0, `PR ${PR}'s description has no line ${JSON.stringify(line)}:\n${body}`);
  const before = ls.slice(0, lineAt).join("\n");
  assert.ok(before.includes(text), `PR ${PR}'s description doesn't hold ${JSON.stringify(text)} before its line ${JSON.stringify(line)}:\n${body}`);
});

Then("PR {int}'s description has a scenario table with the row {string}", function (pr: number, name: string) {
  assert.equal(pr, PR);
  const body = description(this);
  const tables = sections(body, "Scenarios");
  assert.ok(tables.some((t) => lines(t).some((l) => l.startsWith("|") && l.split("|")[1]?.trim() === name)),
    `PR ${PR}'s description has no scenario table with the row ${JSON.stringify(name)}:\n${body}`);
});

Then("PR {int}'s description has a Definition of Done list naming the {string} line", function (pr: number, section: string) {
  assert.equal(pr, PR);
  const body = description(this);
  const lists = sections(body, "Definition of Done");
  assert.ok(lists.some((t) => lines(t).some((l) => /^- \[[ x]\] /.test(l) && l.includes(`"${section}"`))),
    `PR ${PR}'s description has no Definition of Done list naming the "${section}" line:\n${body}`);
});

function tiersIn(body: string): string[] {
  return sections(body, "Shadow risk tier").map((s) => /\*\*(Low|Medium|High)\*\*/.exec(s)?.[1] ?? "none");
}

Then("PR {int}'s description gives the shadow risk tier as {string}", function (pr: number, tier: string) {
  assert.equal(pr, PR);
  const body = description(this);
  assert.ok(tiersIn(body).includes(tier), `PR ${PR}'s description gives the shadow risk tier as ${JSON.stringify(tiersIn(body))}:\n${body}`);
});

Then("PR {int}'s description gives the shadow risk tier as {string} and nowhere as {string}", function (pr: number, tier: string, not: string) {
  assert.equal(pr, PR);
  const body = description(this);
  const tiers = tiersIn(body);
  assert.deepEqual(tiers, [tier], `PR ${PR}'s description gives the shadow risk tier as ${JSON.stringify(tiers)}:\n${body}`);
  assert.ok(!body.includes(`**${not}**`), `PR ${PR}'s description gives the shadow risk tier as ${not} somewhere:\n${body}`);
});

Then("PR {int}'s description never held {string}", function (pr: number, text: string) {
  assert.equal(pr, PR);
  settled(this);
  const held = mine(this).held.filter((b) => b.includes(text));
  assert.deepEqual(held, [], `PR ${PR}'s description held ${JSON.stringify(text)}`);
});

Then("PR {int}'s description never lacked a {string} section", function (pr: number, section: string) {
  assert.equal(pr, PR);
  settled(this);
  const lacking = mine(this).held.filter((b) => !lines(summaryPart(b)).some((l) => l.trim() === `## ${section}`));
  assert.deepEqual(lacking, [], `PR ${PR}'s description lacked a "${section}" section`);
});

Then("the last description the factory wrote on PR {int} holds {string}", function (pr: number, text: string) {
  assert.equal(pr, PR);
  const run = settled(this);
  const last = run.prBodies.at(-1);
  assert.ok(last !== undefined, `the factory wrote no description on PR ${PR}`);
  assert.ok(last.includes(text), `the last description the factory wrote on PR ${PR} doesn't hold ${JSON.stringify(text)}:\n${last}`);
});

// ---- Thens: the branch, the thread and the attempts ----

Then("the item's branch on GitHub is still at commit {string}", function (label: string) {
  const run = settled(this);
  const sha = mine(this).labels.get(label);
  assert.ok(sha, `no commit is labelled "${label}"`);
  assert.equal(originHead(run), sha, `the item's branch on GitHub moved from ${label} to ${originHead(run)}`);
});

Then("the factory resolved that thread after posting the reply", function () {
  settled(this);
  const log = mine(this).log;
  const replied = log.findIndex((x) => x.kind === "reply" && x.threadId === THREAD);
  const resolved = log.findIndex((x) => x.kind === "resolve" && x.threadId === THREAD);
  assert.ok(replied >= 0, "the factory posted no reply in the thread");
  assert.ok(resolved >= 0, "the factory never resolved the thread");
  assert.ok(resolved > replied, "the factory resolved the thread before posting its reply");
});

function brief(world: object, which: string): string {
  settled(world);
  const runs = mine(world).addresser;
  const first = runs[0];
  assert.ok(first, "the PR addresser never ran");
  const same = runs.filter((a) => a.stage === first.stage && a.attempt === first.attempt);
  const n = ordinal(which);
  const a = same[n - 1];
  assert.ok(a, `the PR addresser ran ${same.length} times in ${first.stage} attempt ${first.attempt}, so it has no ${which} brief there`);
  return a.prompt;
}

/** The brief's own words: its lines outside fenced blocks, so the review comments' JSON and any quoted summary don't count. */
function ownWords(prompt: string): string[] {
  return prompt.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "").split("\n");
}

Then(/^the PR addresser's (\w+) brief says the summary must start with a "([^"]+)" heading$/, function (which: string, heading: string) {
  const t = brief(this, which);
  assert.ok(ownWords(t).some((l) => /must start with/i.test(l) && l.includes(heading) && /heading/i.test(l)),
    `the PR addresser's ${which} brief doesn't say the summary must start with a "${heading}" heading:\n${t}`);
});

Then(/^the PR addresser's (\w+) brief names the "([^"]+)" line as a finding$/, function (which: string, section: string) {
  const t = brief(this, which);
  const line = mine(this).dodLine;
  assert.ok(line, "the repo's Definition of Done has no line about the PR body");
  const own = ownWords(t);
  const names = own.some((l) => l.includes(line))
    || own.some((l) => l.includes(section) && /section/i.test(l) && /\b(missing|lacks|without|no)\b/i.test(l));
  assert.ok(names, `the PR addresser's ${which} brief doesn't name the "${section}" line as a finding:\n${t}`);
});

function attemptMessage(world: object, n: number): string {
  const run = settled(world);
  const r = ended(run, "address").filter((b) => Number(b.attempt) === n).at(-1);
  assert.ok(r, `address attempt ${n} never ended`);
  return [r.message, r.failureReason].filter((x) => typeof x === "string" && x).join("\n");
}

Then("the message of address attempt {int} names the write of PR {int}'s description", function (n: number, pr: number) {
  const text = attemptMessage(this, n);
  assert.ok(new RegExp(`(PR #?|pull request #?|#)${pr}\\b`).test(text) && /description/i.test(text),
    `the message of address attempt ${n} doesn't name the write of PR ${pr}'s description: ${JSON.stringify(text)}`);
});

Then("the message of address attempt {int} contains {string}", function (n: number, text: string) {
  const msg = attemptMessage(this, n);
  assert.ok(msg.includes(text), `the message of address attempt ${n} doesn't contain ${JSON.stringify(text)}: ${JSON.stringify(msg)}`);
});

Then("the factory tried to write PR {int}'s description more than once in address attempt {int}", function (pr: number, n: number) {
  assert.equal(pr, PR);
  settled(this);
  const tries = mine(this).log.filter((x) => x.kind === "write" && x.stage === "address" && x.attempt === n).length;
  assert.ok(tries > 1, `the factory tried to write PR ${PR}'s description ${tries} times in address attempt ${n}`);
});
