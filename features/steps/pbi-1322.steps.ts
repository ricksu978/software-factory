// Step definitions for features/pbi-1322-open-pr-live-evidence-only-branch-can-meet-goes-to-green.feature.
//
// Every scenario but the last runs the cell engine through #18's harness (setUp and runTheCell): a real temporary git
// repo cloned from a bare origin, a recording cell API, a scripted agent and a fake repo host. Other items' steps give
// the run (#1005), the Definition of Done with its "Live evidence" line after a `run: true` line about the branch (#960),
// Open PR's retries (#1075), and the files that print a line, or the check that none does (#1139).
//
// What this file puts on the run, just before it runs:
// - Open PR's agent. It writes the body a step gives for that attempt, else the body the scenario gives for every one.
// - The Definition of Done judge. It passes every line, except the "Live evidence" line once a step says it fails. It
//   says what could meet the line in the answer's NEEDS_FIELD, and only when its prompt asks for that field, as a real
//   judge would.
// - Green's agent. #18's commits a change to app.txt, which prints nothing. A step may have it commit a start line too,
//   or make no commit and name a line, after EVIDENCE_LINE_MARK.
// - The repo host. It keeps each PR's body and the commit the branch was at on origin.
// - The control plane. When the cell stops for a restart its leases say so from the moment a step names, and the new
//   cell gets a fresh clone and the context the cell API would build from the first claim's reports.
//
// The attempts are read from the cell's `/stage` reports, across both claims. An Open PR attempt's commit is the one its
// stored Definition of Done verdicts name. A Green attempt was "sent back for its live evidence" when the attempt before
// it is an Open PR attempt that failed the "Live evidence" line and no other.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EVIDENCE_LINE_MARK, NEEDS_FIELD, type EvidenceBack, type Needs } from "../../src/cell/live-evidence-back.ts";
import { liveEvidenceSection, parseLiveEvidence } from "../../src/core/live-evidence-reading.ts";
import { commitWork, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const SECTION = "Live evidence";
const JUDGED = /^\{"index":(\d+),"criterion":"(.*)"\}$/gm;
const NO_SECTION_BODY = "## Problem\n\nItem 1322's orders were saved one at a time.\n\n## Change\n\nOrders are now saved in batches.";
const withSection = (section: string) => `${NO_SECTION_BODY}\n\n## ${SECTION}\n\n${section}`;
const naming = (line: string) => withSection(`The worker prints this line once the change runs:\n\n\`${line}\``);

type Call = CellCtx["calls"][number];
type Green = { kind: "app" } | { kind: "start-line"; line: string } | { kind: "names"; line: string };
type Mine = {
  /** The body for each attempt a step names, and the one for every other attempt. */
  bodyAt: Map<number, string>;
  body: string | null;
  /** The section a step gave whole. */
  section: string | null;
  judge: { reason: string; needs: Needs | null } | null;
  green: Green;
  /** The head once Green's agent last ended. */
  greenHead: string | null;
  /** Each agent's own briefs, with the attempt each came in and how many attempts had started by then. */
  briefs: { stage: string; attempt: number; started: number; prompt: string }[];
  prs: { body: string; head: string }[];
  /** When the first claim's leases start saying a restart is being prepared. */
  stopAt: "open-pr" | "self-review" | null;
  restarting: boolean;
  /** How the claim before the new cell's ended. */
  firstResult: string | null;
  installed: boolean;
};

function mine(world: object): Mine {
  const w = world as { pbi1322?: Mine };
  w.pbi1322 ??= {
    bodyAt: new Map(), body: null, section: null, judge: null, green: { kind: "app" }, greenHead: null, briefs: [], prs: [],
    stopAt: null, restarting: false, firstResult: null, installed: false,
  };
  return w.pbi1322;
}

function cell(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no run was set up");
  return c;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const branchOf = (c: CellCtx) => git(c.dir, "rev-parse", "--abbrev-ref", "HEAD");
const originHead = (c: CellCtx) => git(c.root, "--git-dir", c.origin, "rev-parse", `refs/heads/${branchOf(c)}`);

const dodLines = (c: CellCtx) => c.dod.split("\n").filter(Boolean).map((l) => l.replace(/^- \[ \]\s*/, ""));
function liveLine(world: object): string {
  const l = dodLines(cell(world)).find((x) => x.includes(`"${SECTION}"`));
  assert.ok(l, `the Definition of Done has no line requiring the "${SECTION}" section`);
  return l;
}

// ---- the run's record ----

const allCalls = (c: CellCtx): Call[] => [...(c.earlierCalls ?? []), ...c.calls];
type Attempt = { stage: string; attempt: number; at: number };
/** Every attempt the run started, in order, with where its report is in the calls. */
const attemptsOf = (c: CellCtx): Attempt[] => allCalls(c).flatMap((x, at) =>
  x.route === "/stage" && x.body.status === "started" ? [{ stage: String(x.body.stageId), attempt: Number(x.body.attempt), at }] : []);
const shown = (c: CellCtx) => `the run's attempts were ${attemptsOf(c).map((a) => `${a.stage} ${a.attempt}`).join(", ") || "none"}`
  + (c.error ? `, and the cell failed: ${String(c.error)}` : `, and the cell ended ${c.result}`);

type V = { criterion: string; status: string; reason: string };
/** The last Definition of Done check an Open PR attempt stored. */
function checkOf(c: CellCtx, attempt: number): { sha: string; verdicts: V[] } | null {
  const x = allCalls(c).filter((y) => y.route === "/policy-results" && y.body.file === "dod" && y.body.stageId === "open-pr" && y.body.attempt === attempt).at(-1);
  return x ? { sha: String(x.body.checkedSha), verdicts: x.body.verdicts as V[] } : null;
}
function checkedAt(c: CellCtx, attempt: number): string {
  const r = checkOf(c, attempt);
  assert.ok(r, `Open PR attempt ${attempt} stored no Definition of Done verdicts; ${shown(c)}`);
  return r.sha;
}

/** The attempt the run started right after Open PR attempt `n`. */
function after(c: CellCtx, n: number): Attempt {
  const all = attemptsOf(c);
  const i = all.findIndex((a) => a.stage === "open-pr" && a.attempt === n);
  assert.ok(i >= 0, `Open PR attempt ${n} never ran; ${shown(c)}`);
  const next = all[i + 1];
  assert.ok(next, `no attempt ran after Open PR attempt ${n}; ${shown(c)}`);
  return next;
}

/** Each Green attempt the run was sent back to for its live evidence. */
function sentBack(world: object): Attempt[] {
  const c = cell(world);
  const live = liveLine(world);
  const all = attemptsOf(c);
  return all.filter((a, i) => {
    const before = all[i - 1];
    if (a.stage !== "green" || before?.stage !== "open-pr") return false;
    const failed = checkOf(c, before.attempt)?.verdicts.filter((v) => v.status === "failed") ?? [];
    return failed.length > 0 && failed.every((v) => v.criterion === live);
  });
}

function firstSentBack(world: object): Attempt {
  const g = sentBack(world)[0];
  assert.ok(g, `the item was never sent back to Green for its live evidence; ${shown(cell(world))}`);
  return g;
}

// ---- the run and its Definition of Done ----

Given("every Definition of Done line about the branch passes on every commit", function () {
  const live = liveLine(this);
  const branch = dodLines(cell(this)).filter((l) => l !== live);
  assert.ok(branch.length > 0, "the Definition of Done has no line about the branch");
  for (const l of branch) assert.match(l, /`run: true`/, `the line about the branch may fail: ${l}`);
});

Given("the run was sent back to Green once before, on a failed line about the branch, and has passed Green and Self-review again", function () {
  const c = cell(this);
  const live = liveLine(this);
  const verdicts = dodLines(c).map((criterion, i) => ({ index: i + 1, criterion, status: criterion === live ? "passed" : "failed", reason: criterion === live ? "judged" : "exit 1" }));
  const stage = (stageId: string, attempt: number, end: string): Call[] => [
    { route: "/stage", body: { stageId, attempt, status: "started" } }, { route: "/stage", body: { stageId, attempt, status: end } }];
  const openPr = stage("open-pr", 1, "failed");
  openPr.splice(1, 0, { route: "/policy-results", body: { file: "dod", stageId: "open-pr", attempt: 1, checkedSha: c.startHead, verdicts } });
  c.earlierCalls = [...stage("red", 1, "passed"), ...stage("green", 1, "passed"), ...stage("self-review", 1, "passed"), ...openPr,
    ...stage("green", 2, "passed"), ...stage("self-review", 2, "passed")];
  c.context = { ...c.context, stageAttempts: { red: 1, green: 2, "self-review": 2, "open-pr": 1 } };
});

// ---- the branch ----

Given(/^the only file on the branch that holds the line "([^"]+)" is (a unit test|a Markdown page)$/, function (line: string, kind: string) {
  const c = cell(this);
  const [path, text] = kind === "a unit test"
    ? ["src/orders.test.ts", `import { test } from "node:test";\n\ntest("orders", () => {\n  console.log(${JSON.stringify(line)});\n});\n`]
    : ["docs/orders.md", `# Orders\n\nThe worker's log holds \`${line}\`.\n`];
  mkdirSync(dirname(join(c.dir, path)), { recursive: true });
  writeFileSync(join(c.dir, path), text);
  commitWork(c.dir, `add ${path}`, path);
  git(c.dir, "push", "-q", "origin", "HEAD");
  assert.deepEqual(git(c.dir, "grep", "-l", "-F", "--", line, "HEAD").split("\n"), [`HEAD:${path}`]);
});

// ---- Open PR's agent ----

Given("Open PR's agent writes a body whose Live evidence names the log line {string}", function (line: string) {
  mine(this).body = naming(line);
});

Given("Open PR's agent writes a body whose Live evidence names the log line {string} every time", function (line: string) {
  mine(this).body = naming(line);
});

Given("Open PR's agent writes a body whose Live evidence names the log line {string} on attempt {int}", function (line: string, n: number) {
  mine(this).bodyAt.set(n, naming(line));
});

Given("Open PR's agent writes a body with no Live evidence section", function () {
  mine(this).body = NO_SECTION_BODY;
});

Given("Open PR's agent writes a body with no Live evidence section on attempt {int}", function (n: number) {
  mine(this).bodyAt.set(n, NO_SECTION_BODY);
});

Given("Open PR's agent writes a body whose Live evidence section is:", function (section: string) {
  const m = mine(this);
  m.section = section;
  m.body = withSection(section);
});

// ---- the judge ----

Given("the judge fails the Live evidence line with the reason {string} and says only a change to the branch can meet it", function (reason: string) {
  mine(this).judge = { reason, needs: "branch" };
});

Given("the judge fails the Live evidence line every time and says only a change to the branch can meet it", function () {
  mine(this).judge = { reason: "the line proves nothing about this change", needs: "branch" };
});

Given("the judge fails the Live evidence line with the reason {string} and says a new body on the same commit could pass", function (reason: string) {
  mine(this).judge = { reason, needs: "body" };
});

Given("the judge fails the Live evidence line with the reason {string} and doesn't say what could meet it", function (reason: string) {
  mine(this).judge = { reason, needs: null };
});

function judgeAnswer(world: object, prompt: string): string {
  const { judge } = mine(world);
  const live = liveLine(world);
  const asksNeeds = prompt.includes(`"${NEEDS_FIELD}"`);
  return [...prompt.matchAll(JUDGED)].map((g) => {
    const index = Number(g[1]);
    if (!judge || JSON.parse(`"${g[2]}"`) !== live) return JSON.stringify({ index, status: "passed", reason: "judged" });
    return JSON.stringify({ index, status: "failed", reason: judge.reason, ...(judge.needs && asksNeeds ? { [NEEDS_FIELD]: judge.needs } : {}) });
  }).join("\n");
}

// ---- Green's agent ----

Given("Green's agent commits a start line that prints {string} when it is sent back", function (line: string) {
  mine(this).green = { kind: "start-line", line };
});

Given("Green's agent makes no commit when it is sent back and names the line {string}", function (line: string) {
  mine(this).green = { kind: "names", line };
});

Given("Green's agent commits a change that prints no new line when it is sent back", function () {
  mine(this).green = { kind: "app" };
});

// ---- the restart ----

Given("the cell stops for a restart as Open PR attempt {int} ends", function (n: number) {
  assert.equal(n, 1, "only Open PR's first attempt ends in a restart");
  mine(this).stopAt = "open-pr";
});

Given("the cell stops for a restart before Open PR runs again", function () {
  mine(this).stopAt = "self-review";
});

// ---- running it ----

function install(world: object): void {
  const c = cell(world);
  const m = mine(world);
  if (m.installed) return;
  m.installed = true;
  const record = (route: string, body: Record<string, any> = {}) => c.calls.push({ route, body });

  c.apiExtra = {
    ...c.apiExtra,
    async lease() { record("/lease"); return { stop: false, ...(m.restarting ? { restarting: true } : {}) }; },
    async release() { record("/release"); },
  };
  c.repoHost = {
    async openOrUpdatePr(p: { body: string }) {
      c.prBodies.push(p.body);
      m.prs.push({ body: p.body, head: originHead(c) });
      return { number: 7, url: "https://github.com/acme/app/pull/7" };
    },
    async requestReviewers() { return []; },
    async openReviewComments() { return []; },
    async prState() { return { open: true, merged: false, mergeSha: null, mergeable: true, lastChangesRequestedAt: null }; },
  };
  c.agent = async (a, base) => {
    const prompt = String(a.prompt);
    const before = git(a.cwd, "rev-parse", "HEAD");
    const r = await base(a);
    if (prompt.startsWith("# Definition of Done")) return { ...r, text: judgeAnswer(world, prompt) };
    if (c.stage === "self-review" && m.stopAt === "self-review") m.restarting = true;
    if (a.mode === "judge" || a.agent !== undefined) return r;
    const started = attemptsOf(c);
    const { attempt } = started.at(-1)!;
    m.briefs.push({ stage: c.stage, attempt, started: started.length, prompt });
    if (c.stage === "open-pr") {
      if (attempt === 1 && m.stopAt === "open-pr") m.restarting = true;
      const text = m.bodyAt.get(attempt) ?? m.body;
      // The last body a step named stands for any attempt after it.
      return { ...r, text: text ?? [...m.bodyAt.values()].at(-1) ?? r.text };
    }
    if (c.stage !== "green") return r;
    let text: string = r.text;
    if (m.green.kind === "start-line") {
      mkdirSync(join(a.cwd, "src", "start-lines"), { recursive: true });
      writeFileSync(join(a.cwd, "src", "start-lines", "1322.ts"), `console.log(${JSON.stringify(m.green.line)});\n`);
      commitWork(a.cwd, "green: print a line as the worker starts", "src/start-lines/1322.ts");
    } else if (m.green.kind === "names") {
      // #18's agent committed its change to app.txt, which this Green doesn't make.
      git(a.cwd, "reset", "-q", "--hard", before);
      text = `The branch already prints a line that shows the change, so there's nothing to commit.\n\n${EVIDENCE_LINE_MARK} \`${m.green.line}\``;
    }
    m.greenHead = git(a.cwd, "rev-parse", "HEAD");
    return { ...r, text };
  };
}

BeforeStep({ tags: "@pbi-1322" }, function ({ pickleStep }) {
  if (pickleStep.text === "the cell runs") install(this);
});

/** What the cell API's `/context` hands the next claim, read from the reports the run's earlier claims sent. */
function nextContext(c: CellCtx): { nextStage: string; context: Record<string, unknown> } {
  const calls = allCalls(c);
  const stages = calls.filter((x) => x.route === "/stage").map((x) => x.body);
  const stageAttempts: Record<string, number> = { ...(c.context?.stageAttempts as Record<string, number> | undefined) };
  for (const s of stages) stageAttempts[s.stageId] = Math.max(stageAttempts[s.stageId] ?? 0, Number(s.attempt));
  const closed = stages.filter((s) => s.status !== "started");
  const last = closed.at(-1);
  const dod = calls.filter((x) => x.route === "/policy-results" && x.body.file === "dod").at(-1)?.body;
  const openPrEnded = closed.filter((s) => s.stageId === "open-pr" && (s.status === "failed" || s.status === "passed")).at(-1);
  const backAt = closed.findLastIndex((s) => s.stageId === "open-pr" && s.evidenceBack);
  const greenPassedAt = closed.findLastIndex((s) => s.stageId === "green" && s.status === "passed");
  const back = closed[backAt]?.evidenceBack as EvidenceBack | undefined;
  const openPrSinceGreen = closed.slice(greenPassedAt + 1).some((s) => s.stageId === "open-pr");
  const evidenceLine = greenPassedAt >= 0 && !openPrSinceGreen ? closed[greenPassedAt]!.evidenceLine as string | undefined : undefined;
  return {
    // The run's next stage follows its last passed one: Self-review after Green, else Open PR.
    nextStage: closed.filter((s) => s.status === "passed").at(-1)?.stageId === "green" ? "self-review" : "open-pr",
    context: {
      stageAttempts,
      dodVerdicts: dod?.verdicts ?? [], dodCheckedSha: dod?.checkedSha ?? null,
      retry: last?.status === "failed" && last.retryCarry ? { stageId: last.stageId, ...last.retryCarry } : null,
      gateRuns: closed.flatMap((s) => (s.gateRun ? [s.gateRun] : [])),
      ...(openPrEnded?.bodyFindings?.length ? { heldBodyFindings: openPrEnded.bodyFindings } : {}),
      ...(back ? { evidenceBack: { ...back, pending: greenPassedAt < backAt } } : {}),
      ...(evidenceLine !== undefined ? { evidenceLine } : {}),
    },
  };
}

When("a new cell takes the item and runs", { timeout: 240_000 }, async function () {
  const c = cell(this);
  const m = mine(this);
  install(this);
  await runTheCell(this);
  m.firstResult = c.error ? `failed: ${String(c.error)}` : c.result;
  // The new cell: a fresh clone of the branch as it is on origin, and the context the first claim's reports give.
  const { nextStage, context } = nextContext(c);
  c.earlierCalls = allCalls(c);
  c.calls = [];
  c.context = { ...c.context, ...context };
  c.nextStage = nextStage;
  const branch = branchOf(c);
  const dir = join(c.root, "new-cell");
  git(c.root, "clone", "-q", "-b", branch, c.origin, dir);
  git(dir, "config", "user.email", "cell@example.com");
  git(dir, "config", "user.name", "cell");
  c.dir = dir;
  c.stage = "";
  c.result = null;
  c.error = null;
  m.restarting = false;
  m.stopAt = null;
  await runTheCell(this);
});

/** In a scenario with a new cell, the first claim must have ended for the restart, so the new cell did the rest. */
function restarted(world: object): void {
  const m = mine(world);
  if (m.firstResult !== null) assert.equal(m.firstResult, "restarting", `the first cell didn't stop for the restart; ${shown(cell(world))}`);
}

// ---- where the item goes ----

Then("the first attempt after Open PR attempt {int} is a Green attempt", function (n: number) {
  const c = cell(this);
  assert.equal(after(c, n).stage, "green", shown(c));
});

Then("the owner is asked no question before that Green attempt", function () {
  const c = cell(this);
  const green = attemptsOf(c).find((a) => a.stage === "green");
  assert.ok(green, `no Green attempt ran; ${shown(c)}`);
  const asked = allCalls(c).slice(0, green.at).filter((x) => x.route === "/transition" && x.body.question);
  assert.deepEqual(asked.map((x) => x.body.question.body), [], "the owner was asked a question first");
});

Then("the first attempt after Open PR attempt {int} is Open PR attempt {int}", function (n: number, m: number) {
  const c = cell(this);
  const { stage, attempt } = after(c, n);
  assert.deepEqual({ stage, attempt }, { stage: "open-pr", attempt: m }, shown(c));
});

function writesAgain(world: object, attempt: number, failed: number): void {
  const c = cell(world);
  assert.ok(mine(world).briefs.some((b) => b.stage === "open-pr" && b.attempt === attempt), `Open PR attempt ${attempt} wrote no body; ${shown(c)}`);
  assert.equal(checkedAt(c, attempt), checkedAt(c, failed), `Open PR attempt ${attempt} checked another commit than attempt ${failed}`);
}

Then("Open PR attempt {int} writes the body again on the commit attempt {int} checked", function (n: number, failed: number) {
  writesAgain(this, n, failed);
});

Then("no Green attempt runs", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  assert.deepEqual(attemptsOf(c).filter((a) => a.stage === "green").map((a) => a.attempt), [], shown(c));
});

Then("the item is sent back to Green for its live evidence exactly once", function () {
  assert.equal(sentBack(this).length, 1, shown(cell(this)));
  restarted(this);
});

/** Open PR's first failed attempt since the item was sent back, and the attempt the run started next. */
function failedSinceGreen(world: object): { failed: Attempt; next: Attempt } {
  const c = cell(world);
  const green = firstSentBack(world);
  const failed = attemptsOf(c).find((a) => a.at > green.at && a.stage === "open-pr" &&
    allCalls(c).some((x) => x.route === "/stage" && x.body.stageId === "open-pr" && x.body.attempt === a.attempt && x.body.status === "failed"));
  assert.ok(failed, `no Open PR attempt failed after Green; ${shown(c)}`);
  return { failed, next: after(c, failed.attempt) };
}

Then("the first attempt after Open PR's first failure since Green is at Open PR", function () {
  assert.equal(failedSinceGreen(this).next.stage, "open-pr", shown(cell(this)));
});

Then("that attempt writes the body again on the same commit as the failed one", function () {
  const { failed, next } = failedSinceGreen(this);
  writesAgain(this, next.attempt, failed.attempt);
});

// ---- Green's brief ----

/** The brief of the first Green attempt since the item was sent back, without the Definition of Done every Green gets. */
function greenBrief(world: object): string {
  const c = cell(world);
  const green = firstSentBack(world);
  restarted(world);
  const b = mine(world).briefs.find((x) => x.stage === "green" && x.attempt === green.attempt);
  assert.ok(b, `Green's agent was never briefed; ${shown(c)}`);
  assert.ok(b.prompt.includes(c.dod.trim()), "Green's brief doesn't show the whole Definition of Done");
  return b.prompt.replace(c.dod.trim(), "");
}

Then("Green's brief names the Definition of Done's Live evidence line", function () {
  const b = greenBrief(this);
  assert.ok(b.includes(liveLine(this)), `Green's brief doesn't name the line outside the Definition of Done it shows:\n${b}`);
});

Then("Green's brief says the factory looked for the log line {string}", function (line: string) {
  const b = greenBrief(this);
  assert.ok(b.split("\n").some((l) => l.includes(line) && /\blook(?:s|ed)? for\b/i.test(l) && /\blog line\b/i.test(l)),
    `Green's brief doesn't say the factory looked for the log line "${line}":\n${b}`);
});

Then("Green's brief holds the judge's answer {string}", function (answer: string) {
  const b = greenBrief(this);
  assert.ok(b.includes(answer), `Green's brief doesn't hold "${answer}":\n${b}`);
});

Then("Green's brief names the commit Open PR attempt {int} checked", function (n: number) {
  const b = greenBrief(this);
  const sha = checkedAt(cell(this), n);
  const named = [...b.matchAll(/\b[0-9a-f]{7,40}\b/g)].some((g) => sha.startsWith(g[0]));
  assert.ok(named, `Green's brief doesn't name the commit ${sha}:\n${b}`);
});

Then("Green's brief holds that Live evidence section in full", function () {
  const { section } = mine(this);
  assert.ok(section, "no step gave the section");
  const b = greenBrief(this);
  assert.ok(b.includes(section), `Green's brief doesn't hold the section in full:\n${b}`);
});

Then("Green's brief says that code printing a line as the worker starts fixes it", function () {
  const b = greenBrief(this);
  assert.ok(b.split("\n").some((l) => /\bprint(?:s|ing)?\b/i.test(l) && /\b(?:as|when) the worker starts\b/i.test(l) && /\bfix(?:es)?\b/i.test(l)),
    `Green's brief doesn't say that code printing a line as the worker starts fixes it:\n${b}`);
});

// ---- the Live evidence line and the PR ----

/** The "Live evidence" verdicts Open PR stored at a commit. */
function liveAt(world: object, sha: string): string[] {
  const live = liveLine(world);
  return allCalls(cell(world))
    .filter((x) => x.route === "/policy-results" && x.body.file === "dod" && x.body.stageId === "open-pr" && x.body.checkedSha === sha)
    .flatMap((x) => (x.body.verdicts as V[]).filter((v) => v.criterion === live).map((v) => v.status));
}

function greensCommit(world: object): string {
  firstSentBack(world);
  const { greenHead } = mine(world);
  assert.ok(greenHead, "Green's agent never ran");
  assert.notEqual(greenHead, checkedAt(cell(world), 1), "Green made no new commit");
  return greenHead;
}

Then("the Live evidence line failed at the commit Open PR attempt {int} checked", function (n: number) {
  const c = cell(this);
  assert.deepEqual([...new Set(liveAt(this, checkedAt(c, n)))], ["failed"], shown(c));
});

Then("the Live evidence line passed at Green's new commit", function () {
  assert.equal(liveAt(this, greensCommit(this)).at(-1), "passed", shown(cell(this)));
});

function pr(world: object): { body: string; head: string } {
  const p = mine(world).prs.at(-1);
  assert.ok(p, `no PR was opened; ${shown(cell(world))}`);
  return p;
}

Then("the PR opens at Green's new commit", function () {
  assert.equal(pr(this).head, greensCommit(this));
});

Then("the PR's Live evidence names the log line {string}", function (line: string) {
  const { body } = pr(this);
  assert.deepEqual(parseLiveEvidence(body), { kind: "log", line }, `the PR's section is: ${liveEvidenceSection(body)}`);
});

// ---- Open PR's next brief ----

Then("Open PR's first brief after Green names the line {string} as one the branch already prints", function (line: string) {
  const green = firstSentBack(this);
  restarted(this);
  const c = cell(this);
  const nth = attemptsOf(c).findIndex((a) => a.at === green.at) + 1;
  const b = mine(this).briefs.find((x) => x.stage === "open-pr" && x.started > nth);
  assert.ok(b, `Open PR's agent wasn't briefed after Green; ${shown(c)}`);
  assert.ok(b.prompt.split("\n").some((l) => l.includes(line) && /\balready\b/i.test(l) && /\bprint(?:s|ed)?\b/i.test(l)),
    `Open PR's brief doesn't name "${line}" as one the branch already prints:\n${b.prompt}`);
});

// ---- the worker's start lines ----

const repo = process.cwd();
const START_WORKER = join(repo, "features", "fixtures", "pbi-1083", "start-worker.ts");

Before({ tags: "@pbi-1322" }, function () {
  const w = this as { workerStart?: () => Promise<void>; pbi1322Started?: string[] };
  w.workerStart = () => new Promise((resolve) => {
    execFile(process.execPath, [START_WORKER, join(repo, "src", "worker", "main.ts")],
      { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 240_000 },
      (_e, stdout) => {
        w.pbi1322Started = stdout.split("\n").filter((l) => l !== "");
        resolve();
      });
  });
});

Then("exactly one line it prints as it starts says that Live evidence only a change to the branch can meet sends the item back to Green once", function () {
  const lines = (this as { pbi1322Started?: string[] }).pbi1322Started;
  assert.ok(lines?.length, "the worker printed no line as it started");
  const saying = lines.filter((l) => /\blive evidence\b/i.test(l) && /\bonly a change to the branch\b/i.test(l) && /\bback to Green\b/i.test(l) && /\bonce\b/i.test(l));
  assert.equal(saying.length, 1, `the worker printed ${saying.length} lines saying so:\n${lines.join("\n")}`);
});
