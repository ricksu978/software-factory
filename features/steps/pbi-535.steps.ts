// Step definitions for features/pbi-535-green-fails-on-uncommitted-changes.feature.
//
// The scenarios run PBI 18's engine harness: a real temporary git repo cloned from a bare origin, a recording cell API,
// a scripted agent and a fake repo host. PBI 18's "a run for item {int} whose scenarios were signed off" sets it up.
//
// The scripted Green agent runs PBI 18's own Green, which writes a gate report where every scenario passes, then on its
// first call adds the implementation's files (src/totals.ts, src/vat.ts and src/legacy-totals.ts) and commits
// everything as the commit the Background labels, such as "c0ffee1". A Then that names the label reads the real commit
// it stands for. After that commit, on every call, the agent does what the scenario's Givens say it then does to the
// working tree, such as editing a tracked file without committing it.
//
// "The cell runs green once" starts the run at Green with one retry, and the cell API answers that a restart is being
// prepared once Green's first attempt has started. So the cell runs that one attempt and ends its claim: a failed
// attempt is reported failed with the findings it carries to the next claim, and a passed one ends at the stage
// boundary after it. "The cell runs", PBI 18's step, runs the run from Red to its end, unless the self-reviewer's step
// says self-review is the last stage, where the claim ends the same way after self-review passes.
//
// A green attempt's failure reason is what its failed stage report says: its message and the findings it carries.
// Where the item's run resumes is the stage the cell last reported, or the one after it when that stage passed.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Ctx as CellCtx, runTheCell } from "./pbi-18.steps.ts";
import { pbi850 } from "../support/pbi-850-handover.ts";

const repo = process.cwd();
const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
const ORDER = ["red", "green", "self-review", "open-pr"];
/** The tracked files Green's implementation commit adds, so a scenario can edit, stage or delete one. */
const IMPLEMENTATION: Record<string, string> = {
  "src/totals.ts": "export const total = 1;\n",
  "src/vat.ts": "export const vat = 0.2;\n",
  "src/legacy-totals.ts": "export const legacyTotal = 1;\n",
};

type Act = (cwd: string) => void;

export type Ctx = {
  /** Labels to the commits they stand for, once made. */
  labels: Map<string, string>;
  implementationLabel: string | null;
  /** What Green's agent does to the working tree after its implementation commit, on every call. */
  acts: Act[];
  /** What Green's agent wrote to a file it staged, by path. */
  staged: Map<string, string>;
  greenCalls: number;
  /** The stage after which the cell API says a restart is being prepared, so the claim ends there. */
  lastStage: "green-once" | "self-review" | null;
  /** The text of the Green row of spec §6's stage table, once read. */
  greenRow: string | null;
};

export function pbi535(world: object): Ctx | undefined {
  return (world as { pbi535?: Ctx }).pbi535;
}

function mine(world: object): Ctx {
  const m = pbi535(world);
  assert.ok(m, "this isn't a PBI 535 scenario");
  return m;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).replace(/\s+$/, "");

Before({ tags: "@pbi-535" }, function () {
  (this as { pbi535?: Ctx }).pbi535 = {
    labels: new Map(), implementationLabel: null, acts: [], staged: new Map(), greenCalls: 0, lastStage: null, greenRow: null,
  };
});

/** Wires the scripted Green agent and the cell API's lease into PBI 18's harness. Each Given that needs it calls it. */
function wire(world: object): { c: CellCtx; m: Ctx } {
  const c = cell(world);
  const m = mine(world);
  if (c.agent) return { c, m };
  c.agent = async (a, base) => {
    const r = await base(a);
    const judge = String(a.prompt).startsWith("# Definition of Done");
    if (c.stage === "green" && !judge && a.mode !== "judge" && !a.agent) {
      m.greenCalls++;
      if (m.greenCalls === 1) {
        for (const [path, text] of Object.entries(IMPLEMENTATION)) write(a.cwd, path, text);
        git(a.cwd, "add", "-A");
        git(a.cwd, "commit", "-q", "-m", "green: implementation");
        if (m.implementationLabel) m.labels.set(m.implementationLabel, git(a.cwd, "rev-parse", "HEAD"));
      }
      for (const act of m.acts) act(a.cwd);
    }
    return r;
  };
  const restart = () => {
    if (m.lastStage === "green-once") return c.calls.some((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status === "started");
    if (m.lastStage === "self-review") return c.calls.some((x) => x.route === "/stage" && x.body.stageId === "self-review" && x.body.status === "passed");
    return false;
  };
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {} });
      return { stop: false, restarting: restart() };
    },
    async release() { c.calls.push({ route: "/release", body: {} }); },
  };
  return { c, m };
}

function write(cwd: string, path: string, text: string) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

const edited = (path: string) => `${IMPLEMENTATION[path] ?? ""}// Green's edit to ${path}\n`;

// ---- Background ----

Given("the repo's Definition of Done names no CI check", function () {
  // #850's Definition of Done is the lines its scenario gives, on PBI 550's harness.
  if (pbi850.active(this)) return pbi850.noCiCheck(this);
  const { c } = wire(this);
  c.dod = "- [ ] Typecheck passes. `run: true`\n";
});

Given("the repo's {string} ignores {string} and {string}", function (file: string, a: string, b: string) {
  const { c } = wire(this);
  const path = join(c.dir, file);
  const had = existsSync(path) ? readFileSync(path, "utf8") : "";
  writeFileSync(path, `${had}${had && !had.endsWith("\n") ? "\n" : ""}${a}\n${b}\n`);
  git(c.dir, "add", file);
  git(c.dir, "commit", "-q", "-m", `ignore ${a} and ${b}`);
  git(c.dir, "push", "-q", "origin", "HEAD");
  c.startHead = git(c.dir, "rev-parse", "HEAD");
});

Given("Green's agent commits its implementation as commit {string}", function (label: string) {
  wire(this).m.implementationLabel = label;
});

// PBI 18's Green writes a gate report where every scenario passes, and the repo's commands are `true`.
Given("every scenario and the full unit suite pass at {string}", function (label: string) {
  assert.equal(mine(this).implementationLabel, label, `Green's implementation isn't commit "${label}"`);
});

// ---- What Green's agent then leaves ----

const actOn = (world: object, act: Act) => wire(world).m.acts.push(act);

Given(/^Green's agent (?:then )?edits the tracked file "([^"]+)" and doesn't commit the edit$/, function (path: string) {
  actOn(this, (cwd) => write(cwd, path, edited(path)));
});

Given("Green's agent leaves the tracked file {string} modified and uncommitted on every attempt", function (path: string) {
  actOn(this, (cwd) => write(cwd, path, edited(path)));
});

Given("Green's agent then writes {string} to the tracked file {string} and doesn't commit it", function (text: string, path: string) {
  actOn(this, (cwd) => write(cwd, path, text));
});

Given("Green's agent then deletes the tracked file {string} and doesn't commit the deletion", function (path: string) {
  actOn(this, (cwd) => rmSync(join(cwd, path), { force: true }));
});

Given(/^Green's agent (?:then )?edits the tracked file "([^"]+)" and stages it without committing$/, function (path: string) {
  const m = mine(this);
  m.staged.set(path, edited(path));
  actOn(this, (cwd) => { write(cwd, path, edited(path)); git(cwd, "add", "--", path); });
});

Given("Green's agent then creates the file {string} and stages it without committing", function (path: string) {
  const text = `// ${path}, new\n`;
  mine(this).staged.set(path, text);
  actOn(this, (cwd) => { write(cwd, path, text); git(cwd, "add", "--", path); });
});

Given(/^Green's agent (?:then )?creates the file "([^"]+)"(?: in a new folder)? and neither stages nor commits it$/, function (path: string) {
  actOn(this, (cwd) => write(cwd, path, `// ${path}, new\n`));
});

Given("Green's agent creates the file {string} with the text {string} and neither stages nor commits it", function (path: string, text: string) {
  actOn(this, (cwd) => write(cwd, path, text));
});

Given(/^Green's agent (?:then )?(?:writes|rewrites) the ignored file "([^"]+)"$/, function (path: string) {
  actOn(this, (cwd) => write(cwd, path, `// ${path}, built by Green\n`));
});

Given("Green's agent then writes the ignored files {string} and {string}", function (a: string, b: string) {
  actOn(this, (cwd) => { write(cwd, a, `// ${a}, built\n`); write(cwd, b, `TN:${b}\n`); });
});

Given(/^Green's agent leaves no (?:other )?uncommitted change$/, function () {
  wire(this);
});

Given("the worktree already holds the ignored file {string} before Green starts", function (path: string) {
  const { c } = wire(this);
  write(c.dir, path, `// ${path}, built before Green\n`);
  assert.equal(git(c.dir, "status", "--porcelain", "--", path), "", `${path} isn't ignored in the worktree`);
});

/** PBI 389's "the self-reviewer approves in its first round without a new commit", in a PBI 535 scenario. */
export function selfReviewerApproves(world: object): void {
  // PBI 18's self-reviewer approves in its first round and its fix pass commits nothing. The claim ends after it.
  wire(world).m.lastStage = "self-review";
}

/** PBI 130's "the item's run doesn't resume from {string}", in a PBI 535 scenario. */
export function doesNotResumeFrom(world: object, stage: string): void {
  const c = ranCell(world);
  const reports = c.calls.filter((x) => x.route === "/stage");
  assert.ok(!reports.some((x) => x.body.stageId === stage && x.body.status === "started"), `the cell started ${stage}`);
  const last = reports.filter((x) => x.body.status !== "started").at(-1);
  assert.ok(last, "the cell reported no stage's end");
  const at = last.body.status === "passed" ? ORDER[ORDER.indexOf(last.body.stageId) + 1] : last.body.stageId;
  assert.notEqual(at, stage, `the run resumes from ${stage}, after ${last.body.stageId} ${last.body.status}`);
}

// ---- When ----

When("the cell runs green once", { timeout: 60_000 }, async function () {
  const { c, m } = wire(this);
  c.nextStage = "green";
  m.lastStage = "green-once";
  c.editSop = (sop: { stages: { id: string; retries?: number }[] }) => {
    const g = sop.stages.find((s) => s.id === "green");
    if (g) g.retries = Math.max(g.retries ?? 0, 1);
  };
  await runTheCell(this);
});

When("a reader reads the stage table in spec §6 of the design spec", function () {
  const html = readFileSync(join(repo, SPEC), "utf8");
  const start = html.search(/<h2><span class="n">06<\/span>/);
  const end = html.search(/<h2><span class="n">07<\/span>/);
  assert.ok(start >= 0 && end > start, "the design spec has no section §6");
  const section = html.slice(start, end);
  const table = section.slice(section.indexOf("<table"), section.indexOf("</table>"));
  const row = table.split(/<tr>/).find((r) => /<td>\s*Green\s*<\/td>/.test(r));
  assert.ok(row, "spec §6's stage table has no Green row");
  mine(this).greenRow = row.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ").trim();
});

// ---- Then ----

function ranCell(world: object): CellCtx {
  const c = cell(world);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  return c;
}

/** Green's ended attempts' reports, in order. */
function greenEnds(world: object): Record<string, any>[] {
  return ranCell(world).calls.filter((x) => x.route === "/stage" && x.body.stageId === "green" && x.body.status !== "started").map((x) => x.body);
}

function theGreenAttempt(world: object): Record<string, any> {
  const ends = greenEnds(world);
  assert.equal(ends.length, 1, `the cell ended ${ends.length} green attempts, not one`);
  return ends[0]!;
}

Then("the green attempt ends as failed", function () {
  const a = theGreenAttempt(this);
  assert.equal(a.status, "failed", `the green attempt ended as ${a.status}`);
});

Then("the green attempt ends as passed", function () {
  const a = theGreenAttempt(this);
  assert.equal(a.status, "passed", `the green attempt ended as ${a.status}: ${a.message ?? ""}`);
});

Then("the green attempt doesn't end as passed", function () {
  assert.ok(!greenEnds(this).some((a) => a.status === "passed"), "a green attempt ended as passed");
});

Then("every green attempt ends as failed", function () {
  const ends = greenEnds(this);
  assert.ok(ends.length > 0, "no green attempt ended");
  for (const a of ends) assert.equal(a.status, "failed", `green attempt ${a.attempt} ended as ${a.status}`);
});

Then("the {word} stage didn't run for item {int}", function (stage: string, _item: number) {
  const c = ranCell(this);
  assert.ok(!c.calls.some((x) => x.route === "/stage" && x.body.stageId === stage), `the ${stage} stage ran`);
});

Then("no PR was opened for item {int}", function (_item: number) {
  const c = ranCell(this);
  assert.equal(c.prBodies.length, 0, "a PR was opened");
  assert.ok(!c.calls.some((x) => x.route === "/pr"), "the cell reported a PR");
});

/** The failed green attempt's reason: its report's message and the findings it carries to the next attempt. */
function reason(world: object): string {
  const a = theGreenAttempt(world);
  assert.equal(a.status, "failed", `the green attempt ended as ${a.status}`);
  return [a.message ?? "", ...(a.retryCarry?.findings ?? [])].join("\n");
}

Then("the green attempt's failure reason names {string}", function (path: string) {
  const r = reason(this);
  assert.ok(r.includes(path), `the failure reason doesn't name ${path}: ${r}`);
});

Then("the green attempt's failure reason doesn't name {string}", function (path: string) {
  const r = reason(this);
  assert.ok(!r.includes(path), `the failure reason names ${path}: ${r}`);
});

Then("the green attempt's failure reason names each of these paths:", function (table: DataTable) {
  const r = reason(this);
  const missing = table.hashes().map((row) => row.path!).filter((p) => !r.includes(p));
  assert.deepEqual(missing, [], `the failure reason doesn't name ${missing.join(", ")}: ${r}`);
});

Then("the green attempt's failure reason says the working tree has uncommitted changes", function () {
  const r = reason(this);
  assert.match(r, /working tree/i, `the failure reason doesn't speak of the working tree: ${r}`);
  assert.match(r, /uncommitted/i, `the failure reason doesn't say the changes are uncommitted: ${r}`);
});

Then("the worktree's {string} reads {string}", function (path: string, text: string) {
  const c = ranCell(this);
  assert.equal(readFileSync(join(c.dir, path), "utf8"), text);
});

Then("{string} is still modified and uncommitted in the worktree", function (path: string) {
  const c = ranCell(this);
  const changed = git(c.dir, "diff", "HEAD", "--name-only").split("\n");
  assert.ok(changed.includes(path), `${path} isn't modified against HEAD in the worktree`);
});

Then("the branch's head is still {string}", function (label: string) {
  const c = ranCell(this);
  const sha = mine(this).labels.get(label);
  assert.ok(sha, `Green's agent never made commit "${label}"`);
  assert.equal(git(c.dir, "rev-parse", "HEAD"), sha, `the branch moved on from ${label}`);
});

Then("the worktree has no stash entries", function () {
  const c = ranCell(this);
  assert.equal(git(c.dir, "stash", "list"), "", "the worktree has stash entries");
});

Then("{string} is still staged and uncommitted in the worktree, with Green's edit", function (path: string) {
  const c = ranCell(this);
  const staged = git(c.dir, "diff", "--cached", "--name-only").split("\n");
  assert.ok(staged.includes(path), `${path} isn't staged`);
  const want = mine(this).staged.get(path);
  assert.ok(want !== undefined, `Green's agent never staged ${path}`);
  assert.equal(execFileSync("git", ["show", `:${path}`], { cwd: c.dir, encoding: "utf8" }), want, `the staged ${path} isn't Green's edit`);
  assert.equal(readFileSync(join(c.dir, path), "utf8"), want, `${path} in the worktree isn't Green's edit`);
});

Then("{string} is still untracked in the worktree and reads {string}", function (path: string, text: string) {
  const c = ranCell(this);
  const untracked = git(c.dir, "ls-files", "--others", "--exclude-standard").split("\n");
  assert.ok(untracked.includes(path), `${path} isn't untracked in the worktree`);
  assert.equal(readFileSync(join(c.dir, path), "utf8"), text);
});

Then("the branch on the repo host doesn't hold {string}", function (path: string) {
  const c = ranCell(this);
  const branch = git(c.dir, "rev-parse", "--abbrev-ref", "HEAD");
  const held = git(c.origin, "ls-tree", "-r", "--name-only", branch, "--", path);
  assert.equal(held, "", `the branch on the repo host holds ${path}`);
});

Then("the table's Green row says Green passes only when its working tree is clean", function () {
  const row = mine(this).greenRow;
  assert.ok(row, "the stage table wasn't read");
  const sentences = row.split(/(?<=\.)\s/);
  assert.ok(
    sentences.some((s) => /\bonly\b/i.test(s) && /(clean working tree|working tree is clean)/i.test(s)),
    `spec §6's Green row doesn't say Green passes only when its working tree is clean: ${row}`,
  );
});
