// Step definitions for features/pbi-807-open-pr-dod-on-ci.feature.
//
// Every scenario runs one claim of the engine through PBI 18's harness, from open-pr, with PBI 128's fake repo host and
// PR reviewer. PBI 389's context holds the repo's gate commands, the Definition of Done's lines, the commits' labels and
// the fake npm's log, so PBI 389's and PBI 229's shared steps read this run: a @pbi-807 scenario starts that context
// and this file fills it in. The shared steps that read another item's harness hand over to `pbi807` below.
//
// - The run's earlier claims are set up, not run. Before the claim runs, Green's commit, labelled as "Green's gate
//   passed at <label>" names it, is made on the item's branch and pushed. It adds `scripts/prose-lint.mjs`, which logs
//   its runs as the fake npm does. Then a commit of its own lands on origin's main, so the claim's merge of main makes a
//   new commit. The claim's context says red, green and self-review each ran once, and that Green's gate passed at
//   Green's commit with the scenario's counts.
// - The merge commit is labelled as "the claim's merge of main ... makes the commit <label>" names it: the commit whose
//   parents are Green's commit and main's tip. CI and the Thens find it by its parents.
// - "An earlier claim's Open PR pushed <label> ... and ended its claim while CI on it was still running": that claim's
//   merge is made and pushed before the claim runs, and the claim's context hands it the wait as the cell API does
//   (PBI 515): `ciWait: { stageId: "open-pr", sha, since }`, with open-pr's one attempt spent. Main doesn't move again,
//   so this claim's merge of main changes nothing.
// - A fake `npm`, first on PATH, as PBI 389's: it logs each run with the commit it ran at and the claim, and exits with
//   the code a step gives the command, 0 otherwise. A `npm run bdd` run writes a report in which the item's scenarios
//   pass. "The cell ran / didn't run <c>" reads that log, for the claim the When ran.
// - Fake CI, by label. A check a step names answers as the step says on that commit. CI on a commit no step names is
//   still running, as on a commit just pushed, once an open-pr session has started. Until then it has passed, so #701's
//   read before the session, which these scenarios aren't about, lets the session start. The cell API's answers follow the real one's: `/ci-checks` gives null
//   for a commit the cell hasn't pushed to the item's branch on origin. `/checks` answers pending, success, or failure
//   with the failed check's name, URL and log. A failed check re-run fails again, showing a later finish.
// - A fake clock, from 2026-12-06 09:00 UTC, which the engine's `sleep` moves on.
// - "Open PR pushed <c> to the item's branch": while open-pr ran in the claim, origin's item branch was at <c> when the
//   cell called the cell API. "Open PR pushed <c> before it checked the Definition of Done": that, and every
//   Definition of Done result open-pr stored in the claim was stored while origin's item branch was at <c>.
// - "Open PR checked the Definition of Done at <c>": open-pr stored Definition of Done results for <c> through
//   /policy-results. A line's verdict and reason are the last ones stored for the merged head.
// - "The stage's findings" are the ones the failed open-pr attempt sends back to Green: Green's first brief after that
//   attempt in the claim, under "## Your last attempt failed", or the failed attempt's own message.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { CiCheck } from "../../src/adapters/types.ts";
import { ctx as pr128 } from "./pbi-128.steps.ts";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { namesWord } from "./pbi-292.steps.ts";
import { openPrSessionStarted } from "./pbi-515.steps.ts";
import { start as start389, type Ctx as Ctx389 } from "./pbi-389.steps.ts";
import { pbi1074 } from "./pbi-1074.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const T0 = Date.parse("2026-12-06T09:00:00Z");
const PROSE_LINT = "node scripts/prose-lint.mjs";
const FILLER = "The change is described. `run: true`";
const MAX_RUNNING_READS = 300;
const SCENARIOS = ["Criterion 1 holds", "Criterion 2 holds", "Criterion 3 holds"];

type Ci = { check: string; status: "running" | "passed" | "failed"; url: string };
type Seen = { index: number; route: string; sha: string; stage: string; origin: string; status?: string };
type Logged = { cmd: string; head: string; claim: number };

type Mine = {
  t: number;
  /** The claim the When runs: 2 after an earlier claim of open-pr, else 1. */
  claim: number;
  resumesFrom: string | null;
  approved: string | null;
  mainMoves: boolean;
  mergeLabel: string | null;
  /** An earlier claim of open-pr pushed the merged head and ended while CI on it ran. */
  earlier: boolean;
  pr: number | null;
  prHead: string | null;
  /** CI by label. */
  ci: Map<string, Ci>;
  /** The commits CI's failed checks were re-run on. */
  reruns: Set<string>;
  runningReads: Map<string, number>;
  /** What the cell called the cell API about in the claim, with where origin's item branch was. */
  seen: Seen[];
  mainTip: string | null;
  claimFile: string;
  ran: boolean;
  /** PBI 928: how CI answers on a commit no step names, once an open-pr session has started (#701): still running unless a scenario says it passes. */
  ciDefault: "running" | "passed";
  /** PBI 928: files Green's commit adds beside its own, such as one a base commit can conflict with. */
  branchFiles: Record<string, string>;
  /** PBI 928: runs once the run's earlier commits are on origin, just before the claim runs. */
  afterBranch: ((world: object) => void) | null;
};

function mine(world: object): Mine {
  const w = world as { pbi807?: Mine };
  assert.ok(w.pbi807, "this isn't a PBI 807 scenario");
  return w.pbi807;
}

function m389(world: object): Ctx389 {
  const w = world as { pbi389?: Ctx389 };
  assert.ok(w.pbi389, "this scenario has no PBI 389 context");
  return w.pbi389;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

/** Starts this file's context, and PBI 389's under it, on a world: PBI 928's scenarios run on this harness too. */
function start(world: object): Mine {
  start389(world);
  const m: Mine = {
    t: T0, claim: 1, resumesFrom: null, approved: null, mainMoves: false, mergeLabel: null, earlier: false, pr: null, prHead: null,
    ci: new Map(), reruns: new Set(), runningReads: new Map(), seen: [], mainTip: null, claimFile: "", ran: false,
    ciDefault: "running", branchFiles: {}, afterBranch: null,
  };
  (world as { pbi807?: Mine }).pbi807 = m;
  return m;
}

Before({ tags: "@pbi-807" }, function () {
  start(this);
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const originHead = (c: CellCtx) => git(c.root, "--git-dir", c.origin, "rev-parse", BRANCH);
/** How the log names a command: npm's arguments lose their quotes on the way in, and the prose lint its file list. */
const key = (cmd: string) => {
  const t = cmd.replace(/\\"/g, '"').trim();
  return t.startsWith(PROSE_LINT) ? PROSE_LINT : t.replace(/["']/g, "").replace(/\s+/g, " ");
};
const runOf = (line: string) => /`run:\s*([^`]+)`/.exec(line)?.[1].trim() ?? null;

/** The commands a line's shell runs when each passes, as PBI 389's steps read them. */
function partsOf(command: string): string[] {
  const first = command.split("||")[0]!;
  return first.split(/&&|;|\|/).map((p) => p.replace(/[()]/g, "").trim()).filter((p) => p.startsWith("npm ") || p.startsWith(PROSE_LINT));
}

function partsOfLine(world: object, n: number): string[] {
  const l = m389(world).lines.get(n);
  assert.ok(l, `the scenario set no Definition of Done line ${n}`);
  const cmd = runOf(l);
  assert.ok(cmd, `line ${n} isn't a run: line`);
  return partsOf(cmd);
}

// ---- the fakes ----

function fakeNpm(logFile: string, planFile: string, fixture: string, claimFile: string): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const cmd = ["npm", ...args.filter((a) => a !== "--dry-run")].join(" ").replace(/["']/g, "").replace(/\\s+/g, " ").trim();
let head = "";
try { head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
const claim = fs.existsSync(${JSON.stringify(claimFile)}) ? Number(fs.readFileSync(${JSON.stringify(claimFile)}, "utf8")) : 1;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: cmd + (dry ? " --dry-run" : ""), head, claim }) + "\\n");
if (args[0] === "run" && args[1] === "bdd") {
  fs.mkdirSync("reports", { recursive: true });
  const text = fs.readFileSync(${JSON.stringify(fixture)}, "utf8");
  fs.writeFileSync("reports/bdd.ndjson", dry ? text.replace(/"status":"[A-Z]+"/g, '"status":"SKIPPED"') : text);
}
const plan = fs.existsSync(${JSON.stringify(planFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, "utf8")) : {};
const code = dry ? 0 : plan[cmd] || 0;
console.log(cmd + (code ? " failed" : " passed"));
process.exit(code);
`;
}

function proseLint(logFile: string, claimFile: string): string {
  return `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const claim = existsSync(${JSON.stringify(claimFile)}) ? Number(readFileSync(${JSON.stringify(claimFile)}, "utf8")) : 1;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: ${JSON.stringify(PROSE_LINT)}, head, claim }) + "\\n");
`;
}

/** A Cucumber Messages report in which each of the item's scenarios passes. */
function passingReport(): string {
  return SCENARIOS.flatMap((name, i) => [
    { pickle: { id: `p${i}`, name, tags: [{ name: "@pbi-482" }, { name: `@ac-${i + 1}` }],
      steps: [{ id: `s${i}a`, type: "Action", text: "the thing runs" }, { id: `s${i}b`, type: "Outcome", text: "it works" }] } },
    { testCase: { id: `c${i}`, pickleId: `p${i}`, testSteps: [{ id: `t${i}a`, pickleStepId: `s${i}a` }, { id: `t${i}b`, pickleStepId: `s${i}b` }] } },
    { testCaseStarted: { id: `r${i}`, testCaseId: `c${i}` } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}a`, testStepResult: { status: "PASSED" } } },
    { testStepFinished: { testCaseStartedId: `r${i}`, testStepId: `t${i}b`, testStepResult: { status: "PASSED" } } },
  ].map((m) => JSON.stringify(m))).join("\n") + "\n";
}

function dodText(p: Ctx389): string {
  const max = Math.max(0, ...p.lines.keys());
  return Array.from({ length: max }, (_, i) => `- [ ] ${p.lines.get(i + 1) ?? FILLER}`).join("\n") + "\n";
}

/** The label of a commit: one a step made, or the claim's merge of main, found by its parents. */
function labelOf(world: object, sha: string): string | null {
  const p = m389(world);
  for (const [label, s] of p.labels) if (s === sha) return label;
  const m = mine(world);
  const green = p.greenLabel ? p.labels.get(p.greenLabel) : undefined;
  if (!m.mergeLabel || !green || !m.mainTip) return null;
  try {
    const parents = git(cell(world).dir, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1);
    if (parents.length === 2 && parents[0] === green && parents[1] === m.mainTip) {
      p.labels.set(m.mergeLabel, sha);
      return m.mergeLabel;
    }
  } catch { /* a commit this clone doesn't hold */ }
  return null;
}

/** Labels the claim's merge of main, once the cell made it. */
function findMerge(world: object) {
  const m = mine(world);
  const p = m389(world);
  if (!m.mergeLabel || p.labels.has(m.mergeLabel)) return;
  const c = cell(world);
  let all: string[] = [];
  try { all = git(c.dir, "rev-list", "--all").split("\n").filter(Boolean); } catch { all = []; }
  for (const sha of all) if (labelOf(world, sha) === m.mergeLabel) return;
}

function shaOf(world: object, label: string): string {
  findMerge(world);
  const s = m389(world).labels.get(label);
  assert.ok(s, `no commit was made as "${label}"; the commits made were ${JSON.stringify([...m389(world).labels.keys()])}`);
  return s;
}

function pushed(c: CellCtx, sha: string): boolean {
  try {
    execFileSync("git", ["--git-dir", c.origin, "merge-base", "--is-ancestor", sha, `refs/heads/${BRANCH}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function ciOn(world: object, sha: string): Ci {
  const label = labelOf(world, sha);
  const named = label ? mine(world).ci.get(label) : undefined;
  const status = openPrSessionStarted(world) ? mine(world).ciDefault : "passed";
  return named ?? { check: "ci", status, url: `https://github.com/acme/widgets/actions/runs/${short(sha)}` };
}

function see(world: object, route: string, sha: string, status?: string) {
  const c = cell(world);
  mine(world).seen.push({ index: c.calls.length - 1, route, sha, stage: c.stage, origin: originHead(c), ...(status ? { status } : {}) });
}

function install(world: object) {
  const m = mine(world);
  const p = m389(world);
  const c = cell(world);
  pr128(world);
  const bin = join(c.root, "pbi807-bin");
  mkdirSync(bin, { recursive: true });
  p.logFile = join(c.root, "pbi807-runs.jsonl");
  p.planFile = join(c.root, "pbi807-plan.json");
  p.fixture = join(c.root, "pbi807-report.ndjson");
  m.claimFile = join(c.root, "pbi807-claim.txt");
  writeFileSync(join(bin, "npm"), fakeNpm(p.logFile, p.planFile, p.fixture, m.claimFile));
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(p.fixture, passingReport());
  writeFileSync(p.planFile, JSON.stringify(p.fails));
  writeFileSync(m.claimFile, String(m.claim));
  // PBI 18's After puts PATH back.
  c.secrets = { ...(c.secrets ?? {}), PATH: process.env.PATH };
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  c.editConfig = (config) => {
    config.bdd.run = p.bddRun;
    config.commands.test = p.test;
    config.commands.lint = p.lint;
  };
  c.now = () => new Date(m.t);
  c.sleep = async (ms: number) => { m.t += ms; };

  c.apiExtra = {
    ...c.apiExtra,
    async stage(b: Record<string, any>) {
      c.calls.push({ route: "/stage", body: b, at: m.t });
      if (b.status === "started") c.stage = b.stageId;
      see(world, "/stage", "");
    },
    async policyResults(b: Record<string, any>) {
      c.calls.push({ route: "/policy-results", body: b, at: m.t });
      see(world, "/policy-results", String(b.checkedSha));
    },
    async pr(b: Record<string, any>) {
      c.calls.push({ route: "/pr", body: b, at: m.t });
      see(world, "/pr", "");
    },
    async ciChecks(sha: string): Promise<CiCheck[] | null> {
      // The real cell API gives null for a commit the cell hasn't pushed.
      if (!pushed(c, sha)) {
        see(world, "/ci-checks", sha, "unpushed");
        return null;
      }
      const ci = ciOn(world, sha);
      const conclusion = ci.status === "running" ? "pending" : ci.status === "passed" ? "success" : "failure";
      see(world, "/ci-checks", sha, conclusion);
      const finished = new Date(T0 + (m.reruns.has(sha) ? 30 : 10) * 60_000).toISOString();
      return [{ name: ci.check, conclusion, url: ci.url, failingTests: [], ...(ci.status === "running" ? {} : { completedAt: finished }) }];
    },
    async pendingChecks(sha: string): Promise<string[]> {
      const ci = ciOn(world, sha);
      return ci.status === "running" ? [ci.check] : [];
    },
    async rerunFailedChecks(sha: string, names: string[]) {
      c.calls.push({ route: "/rerun", body: { sha, names }, at: m.t });
      m.reruns.add(sha);
      return { rerun: names, refused: [] };
    },
  };

  c.checks = (async (sha: string) => {
    const ci = ciOn(world, sha);
    if (ci.status === "running") {
      const n = (m.runningReads.get(sha) ?? 0) + 1;
      m.runningReads.set(sha, n);
      if (n > MAX_RUNNING_READS) throw new Error(`CI on ${short(sha)} was read ${n} times while it still ran: the cell never stopped waiting`);
      see(world, "/checks", sha, "pending");
      return "pending";
    }
    if (ci.status === "passed") {
      see(world, "/checks", sha, "success");
      return "success";
    }
    see(world, "/checks", sha, "failure");
    return { status: "failure", failedChecks: [{ name: ci.check, url: ci.url, log: "Failed scenarios:\n  1) Totals include VAT # features/widgets.feature:10\n\n1 scenario (1 failed)\n" }] };
  }) as unknown as CellCtx["checks"];
}

/** Makes the run's earlier claims' commits, and main's move, on origin. */
function setUpBranch(world: object) {
  const m = mine(world);
  const p = m389(world);
  const c = cell(world);
  assert.ok(p.greenLabel, "no step said where Green's gate passed");
  // Green's commit, on the item's branch, pushed.
  mkdirSync(join(c.dir, "scripts"), { recursive: true });
  writeFileSync(join(c.dir, "scripts", "prose-lint.mjs"), proseLint(p.logFile, m.claimFile));
  writeFileSync(join(c.dir, "app.txt"), "green\n");
  for (const [path, text] of Object.entries(m.branchFiles)) {
    mkdirSync(dirname(join(c.dir, path)), { recursive: true });
    writeFileSync(join(c.dir, path), text);
  }
  git(c.dir, "add", "-A");
  git(c.dir, "commit", "-q", "-m", `work for ${p.greenLabel}`);
  p.labels.set(p.greenLabel, git(c.dir, "rev-parse", "HEAD"));
  git(c.dir, "push", "-q", "origin", BRANCH);
  // main moves on.
  if (m.mainMoves) {
    const tmp = mkdtempSync(join(c.root, "main-"));
    git(c.root, "clone", "-q", "-b", "main", c.origin, tmp);
    git(tmp, "config", "user.email", "person@example.com");
    git(tmp, "config", "user.name", "person");
    writeFileSync(join(tmp, "main.txt"), "main moved on\n");
    git(tmp, "add", "-A");
    git(tmp, "commit", "-q", "-m", "main moves on");
    git(tmp, "push", "-q", "origin", "main");
    m.mainTip = git(tmp, "rev-parse", "HEAD");
  } else {
    m.mainTip = git(c.root, "--git-dir", c.origin, "rev-parse", "main");
  }
  // An earlier claim's merge of main, pushed.
  if (m.earlier) {
    assert.ok(m.mergeLabel, "no step named the merge's commit");
    git(c.dir, "fetch", "-q", "origin", "main");
    git(c.dir, "merge", "-q", "--no-edit", "origin/main");
    p.labels.set(m.mergeLabel, git(c.dir, "rev-parse", "HEAD"));
    git(c.dir, "push", "-q", "origin", BRANCH);
  }
  c.startHead = git(c.dir, "rev-parse", "HEAD");
  m.afterBranch?.(world);
}

async function runFromOpenPr(world: object) {
  const m = mine(world);
  const p = m389(world);
  const c = cell(world);
  assert.equal(m.resumesFrom, "open-pr", "no step said the run resumes from open-pr in a new claim");
  assert.ok(!m.ran, "the claim already ran in this scenario");
  m.ran = true;
  m.claim = m.earlier ? 2 : 1;
  install(world);
  setUpBranch(world);
  const green = p.labels.get(p.greenLabel!)!;
  if (m.pr !== null) {
    const host = pr128(world).host;
    const pr = host.prs.find((x) => x.number === m.pr);
    if (pr && m.prHead) pr.headSha = p.labels.get(m.prHead) ?? null;
  }
  const stageAttempts: Record<string, number> = { red: 1, green: 1, "self-review": 1, ...(m.earlier ? { "open-pr": 1 } : {}) };
  const merged = m.earlier ? p.labels.get(m.mergeLabel!)! : null;
  Object.assign(c, {
    nextStage: "open-pr", decision: null, prNumber: m.pr,
    dod: dodText(p),
    context: {
      ...c.context,
      stageAttempts,
      gateRuns: [{ sha: green, commands: [p.bddRun, p.test, p.lint], passed: p.passed, failed: 0 }],
      ...(merged ? { ciWait: { stageId: "open-pr", sha: merged, since: new Date(T0 - 20 * 60_000).toISOString() } } : {}),
    },
  });
  writeFileSync(p.planFile, JSON.stringify(p.fails));
  await runTheCell(world);
  findMerge(world);
  p.ran = true;
  p.checkedAt = m.mergeLabel;
}

// ---- Givens ----

Given("the self-reviewer approved {string}", function (label: string) {
  const p = m389(this);
  assert.equal(p.greenLabel, label, `Green's gate passed at ${p.greenLabel}, not ${label}`);
  mine(this).approved = label;
});

Given("the run resumes from {string} in a new claim", function (stage: string) {
  mine(this).resumesFrom = stage;
});

Given("{string} has moved on since {string} was made", function (base: string, label: string) {
  assert.equal(base, "main");
  assert.equal(m389(this).greenLabel, label, `no step made "${label}"`);
  mine(this).mainMoves = true;
});

Given("the claim's merge of {string} into the item's branch makes the commit {string}", function (base: string, label: string) {
  assert.equal(base, "main");
  mine(this).mergeLabel = label;
});

Given("the check {string} is still running on {string} when Open PR reads CI on it", function (check: string, label: string) {
  mine(this).ci.set(label, { check, status: "running", url: "https://github.com/acme/widgets/actions/runs/7000" });
});

Given("the item's PR {int} is open at commit {string}", function (n: number, label: string) {
  if (pbi1074.active(this)) return pbi1074.prOpenAt(this, n, label);
  const m = mine(this);
  m.pr = n;
  m.prHead = label;
});

Given("an earlier claim's Open PR pushed {string}, the head its merge of {string} made, and ended its claim while CI on it was still running", function (label: string, base: string) {
  const m = mine(this);
  assert.equal(base, "main");
  assert.equal(m.mergeLabel, label, `the claim's merge of main makes ${m.mergeLabel}, not ${label}`);
  m.earlier = true;
  m.ci.set(label, { check: "ci", status: "running", url: "https://github.com/acme/widgets/actions/runs/7000" });
});

Given("{string} hasn't moved since that claim", function (base: string) {
  assert.equal(base, "main");
  assert.ok(mine(this).earlier, "no step ran an earlier claim");
});

// ---- Thens ----

function settled(c: CellCtx) {
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
}

function claimRan(world: object): CellCtx {
  assert.ok(mine(world).ran, "the claim's cell didn't run");
  const c = cell(world);
  settled(c);
  return c;
}

function logged(world: object): Logged[] {
  const f = m389(world).logFile;
  return f && existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Logged) : [];
}

/** The runs the fake npm and the prose lint logged in the claim the When ran. */
function ranInClaim(world: object): Logged[] {
  const m = mine(world);
  return logged(world).filter((r) => r.claim === m.claim);
}

type Stored = { file: string; stageId: string; checkedSha: string; verdicts: { index: number; criterion: string; status: string; reason: string }[] };

function storedDod(c: CellCtx): { s: Stored; index: number }[] {
  return c.calls.map((x, index) => ({ x, index })).filter(({ x }) => x.route === "/policy-results" && x.body.file === "dod")
    .map(({ x, index }) => ({ s: x.body as Stored, index }));
}

function verdict(world: object, n: number) {
  const c = claimRan(world);
  const m = mine(world);
  assert.ok(m.mergeLabel, "no step named the merged head");
  const at = shaOf(world, m.mergeLabel);
  const stored = storedDod(c).filter(({ s }) => s.checkedSha === at);
  assert.ok(stored.length, `the cell stored no Definition of Done results for ${m.mergeLabel} (${short(at)}): it stored them for ${storedDod(c).map(({ s }) => short(s.checkedSha)).join(", ") || "no commit"}`);
  const v = stored.at(-1)!.s.verdicts.find((x) => x.index === n);
  assert.ok(v, `the stored results for ${m.mergeLabel} have no line ${n}`);
  return v;
}

Then("Open PR pushed {string} to the item's branch", function (label: string) {
  const c = claimRan(this);
  const sha = shaOf(this, label);
  const during = mine(this).seen.filter((s) => s.stage === "open-pr");
  assert.ok(during.some((s) => s.origin === sha) || (c.stage === "open-pr" && originHead(c) === sha),
    `origin's item branch was never at ${label} (${short(sha)}) while open-pr ran: it was at ${[...new Set(during.map((s) => short(s.origin)))].join(", ") || "nothing seen"}`);
});

Then("Open PR pushed {string} before it checked the Definition of Done", function (label: string) {
  const c = claimRan(this);
  const sha = shaOf(this, label);
  const m = mine(this);
  const during = m.seen.filter((s) => s.stage === "open-pr");
  assert.ok(during.some((s) => s.origin === sha), `origin's item branch was never at ${label} (${short(sha)}) while open-pr ran`);
  const early = storedDod(c).filter(({ s }) => s.stageId === "open-pr")
    .map(({ s, index }) => ({ s, at: m.seen.find((x) => x.index === index && x.route === "/policy-results") }))
    .filter(({ at }) => at && at.origin !== sha);
  assert.deepEqual(early.map(({ s, at }) => `results for ${short(s.checkedSha)} stored while origin was at ${short(at!.origin)}`), [],
    `open-pr checked the Definition of Done before it pushed ${label} (${short(sha)})`);
});

Then("Open PR checked the Definition of Done at {string}", function (label: string) {
  const c = claimRan(this);
  const sha = shaOf(this, label);
  const at = storedDod(c).filter(({ s }) => s.stageId === "open-pr" && s.checkedSha === sha);
  assert.ok(at.length, `open-pr stored no Definition of Done results for ${label} (${short(sha)}): it stored them for ${storedDod(c).map(({ s }) => `${short(s.checkedSha)} in ${s.stageId}`).join(", ") || "nothing"}`);
});

Then("line {int}'s reason doesn't name {string}", function (n: number, text: string) {
  const v = verdict(this, n);
  assert.ok(!v.reason.includes(text), `line ${n}'s reason names ${text}: ${v.reason}`);
});

Then("the cell didn't run {string} at {string}", function (cmd: string, label: string) {
  if (pbi1074.active(this)) return pbi1074.didntRun(this, cmd, label);
  claimRan(this);
  const sha = shaOf(this, label);
  const ran = ranInClaim(this).filter((r) => r.cmd === key(cmd) && r.head === sha);
  assert.deepEqual(ran.map((r) => `${r.cmd} at ${short(r.head)}`), [], `the cell ran "${cmd}" at ${label}`);
});

Then("the stored Definition of Done results for {string} show line {int} failed", function (label: string, n: number) {
  const c = claimRan(this);
  const sha = shaOf(this, label);
  const stored = storedDod(c).filter(({ s }) => s.checkedSha === sha);
  assert.ok(stored.length, `no Definition of Done results were stored for ${label} (${short(sha)})`);
  const v = stored.at(-1)!.s.verdicts.find((x) => x.index === n);
  assert.ok(v, `the stored results for ${label} have no line ${n}`);
  assert.equal(v.status, "failed", `the stored line ${n} ${v.status}: ${v.reason}`);
});

/** The findings the failed open-pr attempt of the claim sent back: Green's next brief, or the attempt's message. */
function findings(world: object): string[] {
  const c = claimRan(world);
  const failed = c.calls.map((x, i) => ({ x, i })).filter(({ x }) => x.route === "/stage" && x.body.stageId === "open-pr" && x.body.status === "failed");
  assert.ok(failed.length, "no open-pr attempt failed in the claim");
  const out = failed.map(({ x }) => String(x.body.message ?? ""));
  const greens = c.agentCalls.filter((a) => a.stage === "green" && !a.agent && a.mode !== "judge" && !a.prompt.startsWith("# Definition of Done"));
  const told = greens[0]?.prompt.split("## Your last attempt failed")[1];
  if (told) out.push(told);
  // One entry per finding: a brief lists them as "- " items, and a message parts them with blank lines.
  return out.flatMap((t) => t.split(/\n(?=- )|\n\n/)).map((l) => l.replace(/^- /, "").trim()).filter(Boolean);
}

// ---- what the shared steps hand over to ----

export const pbi807 = {
  active: (world: object) => (world as { pbi807?: Mine }).pbi807 !== undefined,
  /** PBI 928 runs its scenarios on this harness, and sets it up through these. */
  start: (world: object) => start(world),
  ctx: (world: object) => mine(world),
  shaOf: (world: object, label: string) => shaOf(world, label),
  async runFromOpenPr(world: object) {
    await runFromOpenPr(world);
  },
  noPr(world: object) {
    const m = mine(world);
    m.pr = null;
    m.prHead = null;
  },
  ciReported(world: object, check: string, label: string, url: string, status: "passed" | "failed") {
    mine(world).ci.set(label, { check, status, url });
  },
  failsAgainOnRerun(world: object, check: string, label: string) {
    const ci = mine(world).ci.get(label);
    assert.ok(ci && ci.check === check && ci.status === "failed", `the check "${check}" doesn't fail on "${label}"`);
  },
  linePasses(world: object, n: number) {
    const p = m389(world);
    for (const part of partsOfLine(world, n)) p.fails[key(part)] = 0;
  },
  fails(world: object, n: number) {
    const v = verdict(world, n);
    assert.equal(v.status, "failed", `line ${n} ${v.status}: ${v.reason}`);
  },
  reasonNamesCheck(world: object, n: number, check: string, url: string) {
    const v = verdict(world, n);
    assert.ok(namesWord(v.reason, check), `line ${n}'s reason doesn't name the check "${check}": ${v.reason}`);
    assert.ok(v.reason.includes(url), `line ${n}'s reason doesn't give ${url}: ${v.reason}`);
  },
  didntRun(world: object, cmd: string) {
    claimRan(world);
    const ran = ranInClaim(world).filter((r) => r.cmd === key(cmd));
    assert.deepEqual(ran.map((r) => `${r.cmd} at ${short(r.head)}`), [], `the cell ran "${cmd}"`);
  },
  didntRunLine(world: object, n: number) {
    claimRan(world);
    const parts = partsOfLine(world, n).map(key);
    const ran = ranInClaim(world).filter((r) => parts.includes(r.cmd));
    assert.deepEqual(ran.map((r) => `${r.cmd} at ${short(r.head)}`), [], `the cell ran line ${n}'s command`);
  },
  readCi(world: object, label: string) {
    claimRan(world);
    const sha = shaOf(world, label);
    const reads = mine(world).seen.filter((s) => (s.route === "/checks" || s.route === "/ci-checks") && s.sha === sha && s.status !== "unpushed");
    assert.ok(reads.length > 0, `the factory never read CI on ${label} (${short(sha)}): it read CI on ${[...new Set(mine(world).seen.filter((s) => s.route === "/checks" || s.route === "/ci-checks").map((s) => short(s.sha)))].join(", ") || "nothing"}`);
  },
  endedOnRunningCi(world: object, label: string) {
    const c = claimRan(world);
    const sha = shaOf(world, label);
    const stops = c.calls.map((x, i) => ({ x, i })).filter(({ x }) => x.route === "/stage" && x.body.status === "stopped" && x.body.ciPending);
    assert.ok(stops.length > 0, `the claim didn't end on running CI on ${label} (${short(sha)})`);
    const { x: stop, i } = stops.at(-1)!;
    assert.equal(stop.body.ciPending.sha, sha, `the claim ended on running CI on ${String(stop.body.ciPending.sha)}, not ${short(sha)}`);
    const after = c.calls.slice(i + 1).filter((x) => x.route === "/transition" || (x.route === "/stage" && x.body.status !== "started"));
    assert.deepEqual(after.map((x) => x.body), [], "the cell went on reporting after it ended its claim on running CI");
    const reads = mine(world).seen.filter((s) => s.route === "/checks" && s.sha === sha);
    assert.ok(reads.length > 0, `the factory never read CI on ${short(sha)} in the claim`);
    assert.equal(reads.at(-1)!.status, "pending", `CI on ${short(sha)} wasn't still running when the claim ended: it last read ${reads.at(-1)!.status}`);
  },
  findingsSayFailed(world: object, n: number) {
    const f = findings(world);
    assert.ok(f.some((l) => new RegExp(`Definition of Done line ${n} failed`).test(l)), `no finding says Definition of Done line ${n} failed:\n${f.join("\n") || "(no findings)"}`);
  },
  findingsSayFailedNaming(world: object, n: number, check: string, url: string) {
    const f = findings(world);
    const hit = f.find((l) => new RegExp(`Definition of Done line ${n} failed`).test(l));
    assert.ok(hit, `no finding says Definition of Done line ${n} failed:\n${f.join("\n") || "(no findings)"}`);
    assert.ok(namesWord(hit, check), `the finding doesn't name the check "${check}": ${hit}`);
    assert.ok(hit.includes(url), `the finding doesn't give ${url}: ${hit}`);
  },
};
