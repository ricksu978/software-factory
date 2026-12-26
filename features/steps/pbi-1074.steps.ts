// Step definitions for features/pbi-1074-address-and-pr-review-run-non-ci-dod-lines-before-push.feature.
//
// Every scenario runs the engine through PBI 18's harness, from PBI 130's run at address ("a run for item 482 whose PR
// is in review") with its person's thread `PT-1`, PBI 128's fake repo host, scripted PR reviewer and PR addresser, and
// PBI 292's, PBI 233's, PBI 423's and PBI 515's CI by commit and fake clock, which PBI 515's BeforeStep puts on the run
// just before "the next claim's cell runs from <stage>". On top of them:
//
// - The PR's head. "The item's PR 57 is open at commit <c>" makes a commit on the item's branch, pushes it, and labels
//   it <c>. It adds `scripts/prose-lint.mjs`, a fake prose lint, so line 2's command runs it.
// - The Definition of Done. The run's dod.md holds the lines the steps set, by number, with a filler line for a number
//   below the highest that no step set. "The repo's Definition of Done has only line 1" drops every other line.
// - The repo's commands leave a mark. The fake prose lint and a fake `npm`, first on PATH, each log every run: the
//   command (the prose lint without its file list, npm's with its arguments), the commit it ran at (HEAD), and how many
//   pushes origin's item branch had taken in the claim by then. Each exits with the code a step gives its command at
//   that commit, printing what the step says, and passes otherwise. "Line N's command fails in the checkout" fails it at
//   every commit.
// - Pushes. A post-receive hook on the bare origin logs each update of the item's branch in the claim, in order, with
//   the stage the cell last reported started. A commit "pushed" by a stage is one that stage's push made the branch's
//   head. The item's branch "never had <c> as its head" when no logged update made <c> the head.
// - The PR addresser's commits, by label. Its first commit is the one PBI 808's "the PR addresser fixes the person's
//   thread with the commit <c>" or this file's "the PR addresser fixes <finding> with the commit <c>" names: PBI 128's
//   scripted addresser makes it. "Given the failed line (again), the PR addresser commits <c> on top of <p>" is its
//   next call's commit, made on top of the checkout's HEAD. Each label is a PBI 292 commit of its own, so PBI 515's
//   running checks and PBI 229's "CI reports ..." name it, and CI on a commit no step names passes.
// - "The run resumes from pr-review": the claim starts at pr-review, its PR already addressed once, as after address.
// - A claim with no earlier claim in the scenario runs alone from its stage. A scenario whose earlier claim ran, as
//   PBI 515's "address pushed the commit ... and ended its claim" runs it, takes PBI 423's next claim as before.
//
// What the Thens read:
// - The PR addresser's runs are its own prompted calls in the claim, in order, each in the attempt of its stage the cell
//   last reported started. Its n-th brief is the prompt of its n-th run in the attempt its first run was in, since the
//   failed line goes back to it in the same attempt: a run in a later attempt is no brief of that attempt. A brief names Definition of Done line N as a
//   finding when it holds "Definition of Done line N", or the words of the line before its first backtick.
// - An attempt's record is its last /stage report other than `started`. One "counts against the stage's retries" when
//   it ended failed.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { ctx as pr128, newPass, ordinal } from "./pbi-128.steps.ts";
import { addRule, ctx as ci292, keyOf } from "./pbi-292.steps.ts";
import { pbi515 } from "./pbi-515.steps.ts";
import { pbi980 } from "./pbi-980.steps.ts";
import { pbi1202 } from "./pbi-1202.steps.ts";

const BRANCH = "factory/pbi-482-r1";
const ADDRESSER = "factory-pr-addresser";
const PROSE_LINT = "node scripts/prose-lint.mjs";
const FILLER = "The change is described. `run: true`";

type Plan = { code: number; out: string };
type Logged = { cmd: string; head: string; pushes: number };
type Push = { old: string; sha: string; stage: string };
type AddresserRun = { n: number; stage: string; attempt: number; index: number; prompt: string; head: string };

type Mine = {
  lines: Map<number, string>;
  /** The PR addresser's commits, by its call: [0] is its first commit's label. */
  labels: (string | null)[];
  /** The parent each later commit is said to be made on top of, by its call. */
  parents: (string | null)[];
  /** The real commit each label names, once it was made. */
  shas: Map<string, string>;
  /** How each command answers: at every commit, or at a labelled one. */
  plans: Map<string, { all: Plan | null; at: Map<string, Plan> }>;
  /** The claim this file ran alone, with no earlier claim in the scenario. */
  ran: boolean;
  addresser: AddresserRun[];
  files: { log: string; plan: string; labels: string; pushes: string; stage: string } | null;
  /** #962: run in the checkout just before the PR's head is committed, as its feature files are locked there. */
  beforeHead?: (dir: string) => void;
};

function mine(world: object): Mine {
  const w = world as { pbi1074?: Mine };
  assert.ok(w.pbi1074, "this isn't a #1074 scenario");
  return w.pbi1074;
}

function begin(world: object) {
  (world as { pbi1074?: Mine }).pbi1074 = {
    lines: new Map(), labels: [], parents: [], shas: new Map(), plans: new Map(), ran: false, addresser: [], files: null,
  };
}

Before({ tags: "@pbi-1074" }, function () {
  begin(this);
});

/** #962's address scenarios run on this harness, its feature files locked below the PR's head. */
const isPbi962 = (world: object) => (world as { pbi962?: unknown }).pbi962 !== undefined;

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);
const runOf = (line: string) => /`run:\s*([^`]+)`/.exec(line)?.[1].trim() ?? null;
/** How the log names a command: the prose lint without its file list, npm's with its arguments unquoted. */
const key = (cmd: string) => {
  const t = cmd.trim();
  return t.startsWith(PROSE_LINT) ? PROSE_LINT : t.replace(/["']/g, "").replace(/\s+/g, " ");
};

function dodText(m: Mine): string {
  const max = Math.max(0, ...m.lines.keys());
  return Array.from({ length: max }, (_, i) => `- [ ] ${m.lines.get(i + 1) ?? FILLER}`).join("\n") + "\n";
}

function lineCommand(world: object, n: number): string {
  const l = mine(world).lines.get(n);
  assert.ok(l, `the scenario set no Definition of Done line ${n}`);
  const cmd = runOf(l);
  assert.ok(cmd, `line ${n} isn't a run: line`);
  return key(cmd);
}

function plan(world: object, n: number) {
  const m = mine(world);
  const cmd = lineCommand(world, n);
  let p = m.plans.get(cmd);
  if (!p) m.plans.set(cmd, (p = { all: null, at: new Map() }));
  return p;
}

// ---- the fakes ----

function proseLint(files: NonNullable<Mine["files"]>): string {
  return `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const read = (f, d) => (existsSync(f) ? readFileSync(f, "utf8") : d);
const pushes = read(${JSON.stringify(files.pushes)}, "").split("\\n").filter(Boolean).length;
appendFileSync(${JSON.stringify(files.log)}, JSON.stringify({ cmd: ${JSON.stringify(PROSE_LINT)}, head, pushes }) + "\\n");
const labels = JSON.parse(read(${JSON.stringify(files.labels)}, "{}"));
const plans = JSON.parse(read(${JSON.stringify(files.plan)}, "{}"))[${JSON.stringify(PROSE_LINT)}] ?? {};
const p = (labels[head] && plans.at?.[labels[head]]) || plans.all || { code: 0, out: "" };
if (p.out) console.log(p.out);
process.exit(p.code);
`;
}

function fakeNpm(files: NonNullable<Mine["files"]>): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const cmd = ["npm", ...process.argv.slice(2)].join(" ").replace(/["']/g, "").replace(/\\s+/g, " ").trim();
let head = "";
try { head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
const read = (f, d) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : d);
const pushes = read(${JSON.stringify(files.pushes)}, "").split("\\n").filter(Boolean).length;
fs.appendFileSync(${JSON.stringify(files.log)}, JSON.stringify({ cmd, head, pushes }) + "\\n");
const labels = JSON.parse(read(${JSON.stringify(files.labels)}, "{}"));
const plans = JSON.parse(read(${JSON.stringify(files.plan)}, "{}"))[cmd] ?? {};
const p = (labels[head] && plans.at?.[labels[head]]) || plans.all || { code: 0, out: "" };
if (p.out) console.log(p.out);
process.exit(p.code);
`;
}

function filesOf(world: object): NonNullable<Mine["files"]> {
  const m = mine(world);
  const c = cell(world);
  m.files ??= {
    log: join(c.root, "pbi1074-runs.jsonl"), plan: join(c.root, "pbi1074-plan.json"), labels: join(c.root, "pbi1074-labels.json"),
    pushes: join(c.root, "pbi1074-pushes.log"), stage: join(c.root, "pbi1074-stage.txt"),
  };
  return m.files;
}

function writeLabels(world: object) {
  const m = mine(world);
  writeFileSync(filesOf(world).labels, JSON.stringify(Object.fromEntries([...m.shas].map(([label, sha]) => [sha, label]))));
}

function writePlans(world: object) {
  const m = mine(world);
  const out: Record<string, { all: Plan | null; at: Record<string, Plan> }> = {};
  for (const [cmd, p] of m.plans) out[cmd] = { all: p.all, at: Object.fromEntries(p.at) };
  writeFileSync(filesOf(world).plan, JSON.stringify(out));
}

/** Labels a commit the run made, for the fakes and the Thens, and for PBI 292's CI when a step gave it a commit there. */
function label(world: object, name: string, sha: string) {
  const m = mine(world);
  m.shas.set(name, sha);
  writeLabels(world);
  const c = ci292(world);
  const role = c.roles.get(name);
  // A label no step gave a commit of its own in PBI 292's CI, as the PR's head, is left to PBI 292's roles.
  if (role && role.kind !== "sha") c.shas.set(keyOf(role), sha);
}

/** Gives a label a commit of its own in PBI 292's CI, before the run makes it. */
function placeholder(world: object, name: string, n: number) {
  const c = ci292(world);
  assert.ok(!c.roles.has(name), `"${name}" already labels a commit`);
  c.roles.set(name, { kind: "fix", n: 100 + n });
}

function attemptNow(run: CellCtx): number {
  const s = run.calls.filter((x) => x.route === "/stage" && x.body.status === "started" && x.body.stageId === run.stage).at(-1);
  return Number(s?.body.attempt ?? 0);
}

function install(world: object) {
  const m = mine(world);
  const run = cell(world);
  const files = filesOf(world);
  // The fake npm, first on PATH. PBI 18's After puts PATH back.
  const bin = join(run.root, "pbi1074-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "npm"), fakeNpm(files));
  chmodSync(join(bin, "npm"), 0o755);
  run.secrets = { ...(run.secrets ?? {}), PATH: process.env.PATH };
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  writePlans(world);
  writeLabels(world);
  writeFileSync(files.pushes, "");
  writeFileSync(files.stage, "");
  // Each update of the item's branch on origin, with the stage the cell last reported started.
  const hook = join(run.origin, "hooks", "post-receive");
  mkdirSync(join(run.origin, "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  if [ "$ref" = "refs/heads/${BRANCH}" ]; then echo "$old $new $(cat ${JSON.stringify(files.stage)})" >> ${JSON.stringify(files.pushes)}; fi
done
`);
  chmodSync(hook, 0o755);
  // The stage the cell last reported started, for the hook.
  const prevStage = run.apiExtra?.stage as ((b: Record<string, any>) => Promise<void>) | undefined;
  run.apiExtra = {
    ...run.apiExtra,
    async stage(b: Record<string, any>) {
      if (prevStage) await prevStage(b);
      else {
        run.calls.push({ route: "/stage", body: b, at: (run.now ?? (() => new Date()))().getTime() });
        if (b.status === "started") run.stage = b.stageId;
      }
      writeFileSync(files.stage, run.stage);
    },
  };
  // The PR addresser's runs, and its commits by label.
  const prev = run.agent;
  run.agent = async (a, base) => {
    if (a.agent !== ADDRESSER || a.resume) return prev ? prev(a, base) : base(a);
    const n = m.addresser.length;
    const before = git(a.cwd, "rev-parse", "HEAD");
    m.addresser.push({ n: n + 1, stage: run.stage, attempt: attemptNow(run), index: run.calls.length, prompt: a.prompt, head: before });
    const r = prev ? await prev(a, base) : await base(a);
    const name = m.labels[n];
    if (!name) return r;
    let after = git(a.cwd, "rev-parse", "HEAD");
    if (after === before && n > 0) {
      mkdirSync(join(a.cwd, "src"), { recursive: true });
      writeFileSync(join(a.cwd, "src", `${name}.txt`), `${name}\n`);
      git(a.cwd, "add", "-A");
      git(a.cwd, "commit", "-q", "-m", `address the failed Definition of Done line: ${name}`);
      after = git(a.cwd, "rev-parse", "HEAD");
    }
    if (after !== before) label(world, name, after);
    return r;
  };
  run.dod = dodText(m);
}

// ---- what the shared steps hand over to ----

export const pbi1074 = {
  /** #962: this harness, for a scenario not tagged @pbi-1074. */
  begin,
  mine: (world: object) => mine(world),
  placeholder,
  shaOf: (world: object, name: string) => shaOf(world, name),
  /** Each update of the item's branch on origin in the claim, in order. */
  pushes: (world: object) => pushes(world),
  describePushes: (world: object) => describePushes(world),
  active: (world: object) => (world as { pbi1074?: Mine }).pbi1074 !== undefined,
  setLine(world: object, n: number, line: string) {
    mine(world).lines.set(n, line);
    const run = (world as { pbi18?: CellCtx }).pbi18;
    if (run) run.dod = dodText(mine(world));
  },
  /** "Line N's command fails in the checkout with exit code C": at every commit. */
  lineFails(world: object, n: number, code: number) {
    plan(world, n).all = { code, out: `${lineCommand(world, n)} failed` };
  },
  /** The PR's head: a commit on the item's branch, pushed, that adds the fake prose lint. */
  prOpenAt(world: object, n: number, name: string) {
    const run = cell(world);
    assert.equal(run.prNumber, n, `the run's PR is ${run.prNumber}, not ${n}`);
    const files = filesOf(world);
    mine(world).beforeHead?.(run.dir);
    mkdirSync(join(run.dir, "scripts"), { recursive: true });
    writeFileSync(join(run.dir, "scripts", "prose-lint.mjs"), proseLint(files));
    writeFileSync(join(run.dir, "README.md"), "# Item 482\n");
    git(run.dir, "add", "-A");
    git(run.dir, "commit", "-q", "-m", "the PR's head");
    git(run.dir, "push", "-q", "origin", BRANCH);
    const sha = git(run.dir, "rev-parse", "HEAD");
    run.startHead = sha;
    label(world, name, sha);
    const pr = pr128(world).host.prs.find((p) => p.number === n);
    if (pr) pr.headSha = sha;
  },
  /** PBI 808's "the PR addresser fixes the person's thread with the commit <c>": its first commit. */
  firstFix(world: object, name: string) {
    mine(world).labels[0] = name;
  },
  ciReported(world: object, check: string, name: string, url: string, conclusion: "success" | "failure") {
    const role = ci292(world).roles.get(name);
    assert.ok(role, `no commit is labelled "${name}"`);
    addRule(world, role, { name: check, conclusion, url, failingTests: [] });
  },
  /** Whether this file runs the claim alone: no earlier claim ran in the scenario. */
  alone(world: object): boolean {
    const run = (world as { pbi18?: CellCtx }).pbi18;
    return pbi1074.active(world) && !!run && run.calls.length === 0 && !(run.earlierCalls?.length);
  },
  /** Whether this file ran the claim alone. */
  ranAlone: (world: object) => (world as { pbi1074?: Mine }).pbi1074?.ran === true,
  async run(world: object, stage: string) {
    const m = mine(world);
    const run = cell(world);
    assert.ok(!m.ran, "the claim already ran in this scenario");
    assert.equal(run.nextStage, stage, `the run resumes from ${run.nextStage}, not ${stage}`);
    m.ran = true;
    install(world);
    await runTheCell(world);
  },
  didntRun(world: object, cmd: string, name: string) {
    settled(world);
    const sha = shaOf(world, name);
    const ran = logged(world).filter((r) => r.cmd === key(cmd) && r.head === sha);
    assert.deepEqual(ran.map((r) => `${r.cmd} at ${short(r.head)}`), [], `the cell ran "${cmd}" at ${name}`);
  },
  readCi(world: object, name: string) {
    const run = settled(world);
    const sha = shaOf(world, name);
    const reads = run.calls.filter((x) => x.route === "/checks" && x.body.sha === sha);
    assert.ok(reads.length > 0, `the factory never read CI on ${name} (${short(sha)}): it read CI on ${[...new Set(run.calls.filter((x) => x.route === "/checks").map((x) => short(String(x.body.sha))))].join(", ") || "nothing"}`);
  },
};

// ---- Givens ----

Given("the repo's Definition of Done has only line 1, {string}", function (line: string) {
  const m = mine(this);
  m.lines = new Map([[1, line]]);
  m.plans.clear();
  const run = (this as { pbi18?: CellCtx }).pbi18;
  if (run) run.dod = dodText(m);
});

Given("the run resumes from {string}", function (stage: string) {
  assert.equal(stage, "pr-review", "only a claim from pr-review is set up here");
  const run = cell(this);
  run.nextStage = stage;
  // The PR was addressed once before, so a clean review hands it back to people, as after address.
  run.context = { ...run.context, stageAttempts: { ...((run.context?.stageAttempts as Record<string, number>) ?? {}), address: 1 } };
});

Given("the PR addresser fixes {string} with the commit {string}", function (finding: string, name: string) {
  const c = pr128(this);
  assert.ok(c.raisedAt.has(finding), `the PR reviewer never finds "${finding}"`);
  newPass(c).actions.set(finding, { kind: "fix" });
  placeholder(this, name, 0);
  mine(this).labels[0] = name;
});

Given(/^given the failed line(?: again)?, the PR addresser commits "([^"]+)" on top of "([^"]+)"$/, function (name: string, parent: string) {
  const m = mine(this);
  assert.ok(m.labels.includes(parent), `no step said the PR addresser commits "${parent}"`);
  const n = m.labels.length;
  placeholder(this, name, n);
  m.labels[n] = name;
  m.parents[n] = parent;
});

Given(/^line (\d+)'s command fails at "([^"]+)" with exit code (\d+)(?:, printing "((?:[^"\\]|\\.)*)")?$/, function (n: string, name: string, code: string, out: string | undefined) {
  const text = (out ?? "").replace(/\\"/g, '"');
  plan(this, Number(n)).at.set(name, { code: Number(code), out: text || `${lineCommand(this, Number(n))} failed at ${name}` });
});

Given("line {int}'s command passes at {string}", function (n: number, name: string) {
  plan(this, n).at.set(name, { code: 0, out: "" });
});

// ---- Thens ----

function settled(world: object): CellCtx {
  const m = mine(world);
  const run = cell(world);
  assert.ok(m.ran || (run.earlierCalls?.length ?? 0) > 0, "the claim's cell never ran");
  assert.equal(run.error, null, `the cell failed: ${run.error instanceof Error ? run.error.stack : String(run.error)}`);
  return run;
}

function shaOf(world: object, name: string): string {
  const sha = mine(world).shas.get(name);
  assert.ok(sha, `no commit was made as "${name}"; the commits made were ${JSON.stringify([...mine(world).shas.keys()])}`);
  return sha;
}

function logged(world: object): Logged[] {
  const f = mine(world).files?.log;
  return f && existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Logged) : [];
}

function pushes(world: object): Push[] {
  const f = mine(world).files?.pushes;
  if (!f || !existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => {
    const [old, sha, stage] = l.split(" ");
    return { old: old!, sha: sha!, stage: stage ?? "" };
  });
}

function describePushes(world: object): string {
  const labels = new Map([...mine(world).shas].map(([l, s]) => [s, l]));
  const all = pushes(world);
  return all.length ? all.map((p) => `${labels.get(p.sha) ?? short(p.sha)} at ${p.stage || "no stage"}`).join(", ") : "nothing";
}

function lineRuns(world: object, n: number, name: string): Logged[] {
  const cmd = lineCommand(world, n);
  const sha = shaOf(world, name);
  return logged(world).filter((r) => r.cmd === cmd && r.head === sha);
}

function describeRuns(world: object): string {
  const labels = new Map([...mine(world).shas].map(([l, s]) => [s, l]));
  const all = logged(world);
  return all.length ? all.map((r) => `${r.cmd} at ${labels.get(r.head) ?? short(r.head)} after ${r.pushes} pushes`).join("; ") : "no command";
}

/** Whether the commit `sha` is in the history of `head` on origin. */
function holds(world: object, head: string, sha: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, head], { cwd: cell(world).origin, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The index in the push log of the push by `stage` that made `name` the branch's head. #962: a stage that asked to
 * change a locked feature file pushes its commit with the restore of the file on top, so there it's the first push by
 * `stage` after which the branch holds `name`.
 */
function pushOf(world: object, stage: string, name: string): number {
  const sha = shaOf(world, name);
  const i = pushes(world).findIndex((p) => p.stage === stage && (p.sha === sha || (isPbi962(world) && holds(world, p.sha, sha))));
  assert.ok(i >= 0, `${stage} never pushed ${name} (${short(sha)}) to the item's branch: the branch took ${describePushes(world)}`);
  return i;
}

Then(/^the cell ran line (\d+)'s command at "([^"]+)" before (address|pr-review) pushed anything$/, function (n: string, name: string, stage: string) {
  settled(this);
  const runs = lineRuns(this, Number(n), name);
  assert.ok(runs.length > 0, `the cell never ran line ${n}'s command at ${name}: it ran ${describeRuns(this)}`);
  assert.ok(runs.some((r) => r.pushes === 0), `the cell ran line ${n}'s command at ${name} only after ${stage} pushed: it ran ${describeRuns(this)}; the branch took ${describePushes(this)}`);
});

Then(/^the cell ran line (\d+)'s command (once )?at "([^"]+)" before (address|pr-review) pushed it$/, function (n: string, once: string | undefined, name: string, stage: string) {
  settled(this);
  const i = pushOf(this, stage, name);
  const before = lineRuns(this, Number(n), name).filter((r) => r.pushes <= i);
  if (once) assert.equal(before.length, 1, `the cell ran line ${n}'s command ${before.length} times at ${name} before ${stage} pushed it: it ran ${describeRuns(this)}`);
  else assert.ok(before.length > 0, `the cell didn't run line ${n}'s command at ${name} before ${stage} pushed it: it ran ${describeRuns(this)}; the branch took ${describePushes(this)}`);
});

Then(/^(address|pr-review) didn't push "([^"]+)" on its own$/, function (stage: string, name: string) {
  settled(this);
  const sha = shaOf(this, name);
  assert.ok(!pushes(this).some((p) => p.sha === sha), `${stage} pushed ${name} (${short(sha)}) as the item's branch's head: the branch took ${describePushes(this)}`);
});

/**
 * #962: the factory's commit that restores the locked feature files, put right on top of `sha`, leaves `sha` the head of
 * the stage's work, so a push of that restore has `sha` as the branch's head too.
 */
function restoredOn(world: object, head: string, sha: string): boolean {
  const origin = cell(world).origin;
  try {
    const [parent, subject] = execFileSync("git", ["log", "-1", "--format=%P%n%s", head], { cwd: origin, encoding: "utf8" }).split("\n");
    return parent?.trim() === sha && /restore the locked feature files/.test(subject ?? "");
  } catch {
    return false;
  }
}

Then(/^the item's branch on GitHub never had ((?:"[^"]+"(?:, | or )?)+) as its head$/, function (list: string) {
  settled(this);
  for (const name of [...list.matchAll(/"([^"]+)"/g)].map((x) => x[1]!)) {
    const sha = shaOf(this, name);
    const had = pushes(this).some((p) => p.sha === sha || (isPbi962(this) && restoredOn(this, p.sha, sha)));
    assert.ok(!had, `the item's branch had ${name} (${short(sha)}) as its head: it took ${describePushes(this)}`);
  }
});

Then(/^(address|pr-review) pushed "([^"]+)" to the item's branch$/, function (stage: string, name: string) {
  settled(this);
  pushOf(this, stage, name);
});

function attemptOf(run: CellCtx, stage: string, index: number): number {
  const s = run.calls.slice(0, index).filter((x) => x.route === "/stage" && x.body.status === "started" && x.body.stageId === stage).at(-1);
  return Number(s?.body.attempt ?? 0);
}

function describeAddresser(m: Mine): string {
  return m.addresser.length ? m.addresser.map((a) => `${a.stage} attempt ${a.attempt}`).join(", ") : "never";
}

Then(/^the PR addresser ran (\d+) times? in (address|pr-review)'s first attempt$/, function (n: string, stage: string) {
  // #1202 says it of its own run.
  if (pbi1202.active(this)) return pbi1202.addresserRan(this, Number(n), stage);
  settled(this);
  const m = mine(this);
  const got = m.addresser.filter((a) => a.stage === stage && a.attempt === 1).length;
  assert.equal(got, Number(n), `the PR addresser ran ${got} times in ${stage}'s first attempt: it ran in ${describeAddresser(m)}`);
});

Then(/^the PR addresser ran (\d+) times?$/, function (n: string) {
  settled(this);
  const m = mine(this);
  assert.equal(m.addresser.length, Number(n), `the PR addresser ran in ${describeAddresser(m)}`);
});

Then("the PR addresser ran {int} times before the PR reviewer's second review", function (n: number) {
  settled(this);
  const m = mine(this);
  const second = pr128(this).reviewerCalls[1];
  const got = m.addresser.filter((a) => !second || a.index < second.index).length;
  assert.equal(got, n, `the PR addresser ran ${got} times before the PR reviewer's second review${second ? "" : ", which never came"}`);
});

Then(/^the PR reviewer ran (\d+) times? in pr-review's first attempt$/, function (n: string) {
  const run = settled(this);
  const got = pr128(this).reviewerCalls.filter((r) => r.stage === "pr-review" && attemptOf(run, "pr-review", r.index) === 1).length;
  assert.equal(got, Number(n), `the PR reviewer ran ${got} times in pr-review's first attempt`);
});

function brief(world: object, which: string): string {
  settled(world);
  const m = mine(world);
  const n = ordinal(which);
  const first = m.addresser[0];
  assert.ok(first, "the PR addresser never ran");
  const same = m.addresser.filter((a) => a.stage === first.stage && a.attempt === first.attempt);
  const a = same[n - 1];
  assert.ok(a, `the PR addresser ran ${same.length} times in ${first.stage} attempt ${first.attempt}, the attempt of its first run, so it has no ${which} brief there: it ran in ${describeAddresser(m)}`);
  return a.prompt;
}

function namesLine(world: object, text: string, n: number): boolean {
  const line = mine(world).lines.get(n);
  assert.ok(line, `the scenario set no Definition of Done line ${n}`);
  const words = line.split("`")[0]!.trim().replace(/[.!?]+$/, "");
  return new RegExp(`Definition of Done line ${n}(?!\\d)`).test(text) || (words !== "" && text.includes(words));
}

Then(/^the PR addresser's (\w+) brief names Definition of Done line (\d+) as a finding$/, function (which: string, n: string) {
  const t = brief(this, which);
  assert.ok(namesLine(this, t, Number(n)), `the PR addresser's ${which} brief doesn't name Definition of Done line ${n}:\n${t}`);
});

Then(/^the PR addresser's (\w+) brief doesn't name Definition of Done line (\d+) as a finding$/, function (which: string, n: string) {
  const t = brief(this, which);
  assert.ok(!namesLine(this, t, Number(n)), `the PR addresser's ${which} brief names Definition of Done line ${n}:\n${t}`);
});

Then(/^the PR addresser's (\w+) brief holds "((?:[^"\\]|\\.)*)"$/, function (which: string, quoted: string) {
  const text = quoted.replace(/\\"/g, '"');
  const t = brief(this, which);
  assert.ok(t.includes(text), `the PR addresser's ${which} brief doesn't hold ${JSON.stringify(text)}:\n${t}`);
});

function ended(run: CellCtx, stage: string): Record<string, any>[] {
  return run.calls.filter((x) => x.route === "/stage" && x.body.stageId === stage && x.body.status !== "started").map((x) => x.body);
}

function record(run: CellCtx, stage: string, attempt: number): Record<string, any> {
  const r = ended(run, stage).filter((b) => Number(b.attempt) === attempt).at(-1);
  assert.ok(r, `no ${stage} attempt ${attempt} ended: the attempts that ended were ${JSON.stringify(ended(run, stage).map((b) => `${b.attempt} ${b.status}`))}`);
  return r;
}

Then("address ran {int} attempt(s)", function (n: number) {
  // #980 says it of its own run.
  if (pbi980.active(this)) return pbi980.ranAttempts(this, n);
  if (pbi1202.active(this)) return pbi1202.ranAttempts(this, n);
  const run = settled(this);
  const started = new Set(run.calls.filter((x) => x.route === "/stage" && x.body.stageId === "address" && x.body.status === "started").map((x) => Number(x.body.attempt)));
  assert.equal(started.size, n, `address ran attempts ${[...started].join(", ") || "none"}`);
});

Then(/^no (address|pr-review) attempt ended as failed$/, function (stage: string) {
  if (pbi1202.active(this)) return pbi1202.noneFailed(this, stage);
  const run = settled(this);
  const failed = ended(run, stage).filter((b) => b.status === "failed");
  assert.deepEqual(failed.map((b) => `attempt ${b.attempt}: ${String(b.failureReason ?? b.message ?? "")}`), [], `a ${stage} attempt ended as failed`);
});

Then(/^(address|pr-review) attempt (\d+) ended as failed$/, function (stage: string, n: string) {
  const r = record(settled(this), stage, Number(n));
  assert.equal(r.status, "failed", `${stage} attempt ${n} ended ${r.status}`);
});

Then(/^(address|pr-review) attempt (\d+) counts against the (?:address|pr-review) stage's retries$/, function (stage: string, n: string) {
  const r = record(settled(this), stage, Number(n));
  assert.equal(r.status, "failed", `${stage} attempt ${n} ended ${r.status}, which counts against no retry`);
});

Then("the PR reviewer never reviewed {string} as the PR's head", function (name: string) {
  settled(this);
  const sha = shaOf(this, name);
  const c = pr128(this);
  assert.ok(c.reviewerCalls.every((r) => r.head !== sha && !r.prompt.includes(sha)), `the PR reviewer reviewed ${name} (${short(sha)})`);
});

Then("the PR reviewer's second brief names {string} as the head to review", function (name: string) {
  settled(this);
  const sha = shaOf(this, name);
  const r = pr128(this).reviewerCalls[1];
  assert.ok(r, `the PR reviewer ran ${pr128(this).reviewerCalls.length} times, so it has no second brief`);
  assert.equal(r.head, sha, `the PR reviewer's second review ran at ${short(r.head)}, not ${name} (${short(sha)})`);
  assert.ok(r.prompt.includes(sha), `the PR reviewer's second brief doesn't name ${name} (${sha})`);
});

// #1150's scenarios name the commit they review by PBI 515's labels, as their run is on PBI 515's harness.
Then("the PR reviewer reviewed {string}", function (name: string) {
  const own = !!(this as { pbi1074?: Mine }).pbi1074;
  if (own) settled(this);
  else assert.equal(cell(this).error, null, `the cell failed: ${String(cell(this).error)}`);
  const sha = own ? shaOf(this, name) : pbi515.shaNow(this, name);
  assert.ok(sha, `CI was never asked about the commit labelled "${name}"`);
  const c = pr128(this);
  assert.ok(c.reviewerCalls.some((r) => r.head === sha || r.prompt.includes(sha)), `the PR reviewer didn't review ${name} (${short(sha)}): it reviewed ${c.reviewerCalls.map((r) => short(r.head)).join(", ") || "nothing"}`);
});

Then("the factory read CI on {string} before the PR reviewer's second review", function (name: string) {
  const run = settled(this);
  const sha = shaOf(this, name);
  const second = pr128(this).reviewerCalls[1];
  assert.ok(second, `the PR reviewer ran ${pr128(this).reviewerCalls.length} times, so it has no second review`);
  const read = run.calls.findIndex((x) => x.route === "/checks" && x.body.sha === sha);
  assert.ok(read >= 0, `the factory never read CI on ${name} (${short(sha)})`);
  assert.ok(read < second.index, `the factory first read CI on ${name} after the PR reviewer's second review`);
});
