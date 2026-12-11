// Step definitions for features/pbi-734-rejected-push-fails-attempt-not-cell.feature.
//
// Every scenario runs PBI 18's harness: the cell engine in a real temporary git checkout cloned from a bare origin,
// which is the repo host, against a recording cell API and a scripted agent. The run's branch starts at the lock commit,
// which holds the signed-off feature file. That commit is "aaa1111", the branch head on the repo host as the cell clones
// it. A quoted short hash is a label for a real commit, and the steps keep the map.
//
// - "The <stage> agent adds one commit" is the stage's own agent call, the first call in the stage with no named agent:
//   it changes a file and commits it with real git in the checkout, on top of "aaa1111". For self-review that's the fix
//   pass, so the self-reviewer holds one finding in its first round and approves after it, as in PBI 741's steps.
// - "While <stage> runs, someone else pushes" clones the repo host into a directory of its own while that agent call
//   runs, commits on top of "aaa1111" there and pushes to the run's branch. The cell never fetches that commit.
// - "The cell runs <stage>" is a claim from that stage, with the stages before it passed in earlier claims. A drain is
//   set once the stage passes, so the claim hands the run back at the boundary after it and opens no PR. PBI 399's and
//   PBI 741's "the cell runs ..." steps hand over here when this feature set the run up.
// - Each git command the cell's git runs goes through a recorder that runs the real git, and keeps the stage and the
//   attempt it ran in, the local HEAD a push pushed, whether it succeeded, and git's stderr when it failed. "The repo
//   host's network fails the first push" fails the first push with what git prints when the host can't be resolved,
//   without running it. The retries' waits take no time.
// - "The repo host's message for the rejection" is the line git printed for the rejected ref, the one with
//   "[rejected]". An attempt's message is the one in the cell's failed report on that attempt.
// - "The cell's run ends with an outcome" is runCell giving back an outcome rather than throwing. "The cell prints its
//   outcome line and exits 0" hands that end to src/cell/exit.ts as src/cell/main.ts does, `finish` for an outcome
//   and `fail` for an error, and reads what it printed and the code it exited with.
import { Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { fail, finish } from "../../src/cell/exit.ts";

const BRANCH = "factory/pbi-482-r1";
const execAsync = promisify(execFile);

type StageName = "Red" | "Green" | "self-review";
type GitRun = { stage: string; attempt: number; args: string[]; ok: boolean; head: string | null; stderr: string };

type Mine = {
  labels: Map<string, string>;
  /** The stage whose agent adds a commit, and the label for that commit, if the scenario names one. */
  adds: { stage: StageName; label: string | null } | null;
  /** The stage during which someone else pushes, and the label and parent of that push. */
  other: { stage: StageName; label: string; on: string } | null;
  /** True once the agent's commit and the other push are done, so a later attempt makes neither again. */
  done: boolean;
  networkFailsFirstPush: boolean;
  gitRuns: GitRun[];
  ran: StageName | null;
};

function mine(world: object): Mine {
  const w = world as { pbi734?: Mine };
  assert.ok(w.pbi734, "the run's branch on the repo host wasn't set up");
  return w.pbi734;
}

function cell(world: object): CellCtx {
  const w = world as { pbi18?: CellCtx };
  assert.ok(w.pbi18, "no run was set up");
  return w.pbi18;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const short = (sha: string) => sha.slice(0, 7);

function sha(m: Mine, label: string): string {
  const s = m.labels.get(label);
  assert.ok(s, `no commit is labelled ${label}`);
  return s;
}

function hostHead(c: CellCtx): string {
  return git(c.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

const STAGES: Record<StageName, { stageId: string; attempts: Record<string, number> }> = {
  "Red": { stageId: "red", attempts: {} },
  "Green": { stageId: "green", attempts: { red: 1 } },
  "self-review": { stageId: "self-review", attempts: { red: 1, green: 1 } },
};

const stageId = (s: string) => STAGES[s as StageName]?.stageId ?? assert.fail(`no stage ${s}`);

// ---- Given ----

Given("the run's branch on the repo host is at {string} when the cell clones it", function (label: string) {
  const c = cell(this);
  (this as { pbi734?: Mine }).pbi734 = { labels: new Map(), adds: null, other: null, done: false, networkFailsFirstPush: false, gitRuns: [], ran: null };
  const head = hostHead(c);
  assert.equal(git(c.dir, "rev-parse", "HEAD"), head, "the checkout isn't at the branch head on the repo host");
  mine(this).labels.set(label, head);
});

Given(/^the (Red|Green|self-review) agent adds one commit(?: "([^"]+)")? on top of "([^"]+)"$/, function (stage: StageName, label: string | undefined, on: string) {
  const m = mine(this);
  assert.equal(git(cell(this).dir, "rev-parse", "HEAD"), sha(m, on), `the checkout isn't at ${on}`);
  m.adds = { stage, label: label ?? null };
});

Given(/^while (Red|Green|self-review) runs, someone else pushes commit "([^"]+)" on top of "([^"]+)" to the run's branch$/, function (stage: StageName, label: string, on: string) {
  sha(mine(this), on);
  mine(this).other = { stage, label, on };
});

Given("nobody else pushes to the run's branch", function () {
  mine(this).other = null;
});

Given("the repo host's network fails the first push", function () {
  mine(this).networkFailsFirstPush = true;
});

// ---- the scripted agent and the recorded git ----

/** Another clone of the repo host commits on top of `on` and pushes to the run's branch. */
function pushFromElsewhere(c: CellCtx, m: Mine): void {
  const o = m.other!;
  const other = join(c.root, "someone-else");
  git(c.root, "clone", "-q", "-b", BRANCH, c.origin, other);
  git(other, "config", "user.email", "else@example.com");
  git(other, "config", "user.name", "someone else");
  assert.equal(git(other, "rev-parse", "HEAD"), sha(m, o.on), `the run's branch on the repo host isn't at ${o.on}`);
  writeFileSync(join(other, "elsewhere.txt"), "pushed by someone else\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "Someone else's commit");
  git(other, "push", "-q", "origin", BRANCH);
  m.labels.set(o.label, git(other, "rev-parse", "HEAD"));
}

function agentCommit(dir: string, m: Mine, stage: StageName): void {
  mkdirSync(join(dir, "work"), { recursive: true });
  writeFileSync(join(dir, "work", `${stageId(stage)}.txt`), `${stage}'s work\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `${stage}'s work`);
  if (m.adds?.label) m.labels.set(m.adds.label, git(dir, "rev-parse", "HEAD"));
}

function script(world: object, stage: StageName): void {
  const c = cell(world);
  const m = mine(world);
  const id = stageId(stage);
  let reviews = 0;
  c.agent = async (a: any, base: (a: any) => Promise<any>) => {
    if (a.agent === "factory-self-reviewer") {
      reviews++;
      const r = await base(a);
      // Self-review's agent is its fix pass, so the reviewer holds one finding in its first round.
      if (stage !== "self-review" || reviews > 1) return r;
      const verdicts = String(r.text).split("\n").filter((l) => l.startsWith("{")).join("\n");
      return { ...r, text: `${verdicts}\n- app.txt:1: the greeting reads "foo", and the item asks for "bar".\nOPEN: 1` };
    }
    const r = await base(a);
    if (a.mode !== "cell" || a.agent || c.stage !== id || m.done) return r;
    m.done = true;
    if (m.adds?.stage === stage) agentCommit(a.cwd, m, stage);
    if (m.other?.stage === stage) pushFromElsewhere(c, m);
    return stage === "self-review" ? { ...r, text: "Fixed the finding." } : r;
  };
}

/** The attempt the stage the engine last started is on, by the cell's own reports. */
function attemptNow(c: CellCtx): number {
  const s = c.calls.filter((x) => x.route === "/stage" && x.body.status === "started").at(-1);
  return Number(s?.body.attempt ?? 0);
}

function recordGit(world: object): void {
  const c = cell(world);
  const m = mine(world);
  let pushes = 0;
  c.gitDeps = {
    sleep: async () => {},
    exec: async (args: string[], opts: { cwd: string; timeout?: number; signal?: AbortSignal }) => {
      const isPush = args[0] === "push";
      const run: GitRun = { stage: c.stage, attempt: attemptNow(c), args, ok: false, head: isPush ? git(opts.cwd, "rev-parse", "HEAD") : null, stderr: "" };
      m.gitRuns.push(run);
      if (isPush && m.networkFailsFirstPush && pushes++ === 0) {
        const stderr = "fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com\n";
        run.stderr = stderr;
        throw Object.assign(new Error(`Command failed: git ${args.join(" ")}\n${stderr}`), { code: 128, stderr, stdout: "" });
      }
      try {
        const r = await execAsync("git", args, { cwd: opts.cwd, timeout: opts.timeout, signal: opts.signal, maxBuffer: 64 * 1024 * 1024 });
        run.ok = true;
        return r;
      } catch (e) {
        run.stderr = String((e as { stderr?: string }).stderr ?? "");
        throw e;
      }
    },
  };
}

/** Sets a drain once `id` passes, so the claim hands the run back at the boundary after it. */
function drainAfter(c: CellCtx, id: string): void {
  c.apiExtra = {
    ...c.apiExtra,
    async lease() {
      c.calls.push({ route: "/lease", body: {} });
      const drain = c.calls.some((x) => x.route === "/stage" && x.body.stageId === id && x.body.status === "passed");
      return { stop: false, ...(drain ? { restarting: true } : {}) };
    },
    async release() { c.calls.push({ route: "/release", body: {} }); },
  };
}

async function claim(world: object, stage: StageName): Promise<void> {
  const c = cell(world);
  const m = mine(world);
  const s = STAGES[stage];
  m.ran = stage;
  c.nextStage = s.stageId;
  c.context = { ...c.context, stageAttempts: s.attempts };
  script(world, stage);
  recordGit(world);
  drainAfter(c, s.stageId);
  await runTheCell(world);
}

// ---- When ----
//
// "The cell runs Red", "Green" and "self-review" are PBI 399's and PBI 741's steps, which hand over to `pbi734.run`.

export const pbi734 = {
  active: (world: object) => (world as { pbi734?: Mine }).pbi734 !== undefined,
  run: (world: object, stage: StageName) => claim(world, stage),
  /** PBI 741's "the stage pushes": a push the stage ran that the repo host accepted. */
  stagePushes(world: object) {
    const m = mine(world);
    const p = pushesOf(m, m.ran!);
    assert.ok(p.some((r) => r.ok), `${m.ran} pushed nothing the repo host accepted: ${JSON.stringify(p)}\nthe cell's error: ${String(cell(world).error)}`);
  },
  /** PBI 741's "the branch head on the repo host is still <label>". */
  headStill(world: object, label: string) {
    assert.equal(short(hostHead(cell(world))), short(sha(mine(world), label)), `the branch head on the repo host isn't ${label}`);
  },
};

// ---- Then: the push ----

function pushesOf(m: Mine, stage: StageName): GitRun[] {
  const id = stageId(stage);
  return m.gitRuns.filter((r) => r.stage === id && r.args[0] === "push");
}

/** The line git printed for the rejected ref. */
function rejectedLine(stderr: string): string | null {
  return stderr.split("\n").map((l) => l.trim()).find((l) => l.includes("[rejected]")) ?? null;
}

function rejectedPush(m: Mine): GitRun & { line: string } {
  const p = pushesOf(m, m.ran!).find((r) => !r.ok && rejectedLine(r.stderr));
  assert.ok(p, `the repo host rejected no push in ${m.ran}: ${JSON.stringify(pushesOf(m, m.ran!))}`);
  return { ...p, line: rejectedLine(p.stderr)! };
}

Then("the repo host rejects the stage's push as non-fast-forward", function () {
  const c = cell(this);
  const m = mine(this);
  const p = rejectedPush(m);
  assert.ok(p.head, "the rejected push pushed no HEAD");
  const head = hostHead(c);
  const fastForward = (() => {
    try {
      git(c.dir, "merge-base", "--is-ancestor", head, p.head!);
      return true;
    } catch {
      return false;
    }
  })();
  assert.ok(!fastForward, `${short(p.head)} holds ${short(head)}, the branch head on the repo host, so the push was a fast-forward`);
});

Then("the branch head on the repo host is {string}", function (label: string) {
  assert.equal(short(hostHead(cell(this))), short(sha(mine(this), label)), `the branch head on the repo host isn't ${label}`);
});

Then("the cell tries the push once", function () {
  const m = mine(this);
  const p = rejectedPush(m);
  const tries = pushesOf(m, m.ran!).filter((r) => r.attempt === p.attempt);
  assert.equal(tries.length, 1, `${m.ran}'s attempt ${p.attempt} tried the push ${tries.length} times: ${JSON.stringify(tries)}`);
});

Then("the cell tries the push again", function () {
  const m = mine(this);
  const p = pushesOf(m, m.ran!);
  assert.ok(p.length >= 2, `${m.ran} tried the push ${p.length} times`);
  assert.equal(p[0]!.ok, false, "the first push didn't fail");
  assert.ok(p.at(-1)!.ok, `the push tried again failed: ${p.at(-1)!.stderr}`);
});

// ---- Then: the attempt ----

function failedReports(c: CellCtx, stage: StageName): Record<string, any>[] {
  const id = stageId(stage);
  return [...(c.earlierCalls ?? []), ...c.calls].filter((x) => x.route === "/stage" && x.body.stageId === id && x.body.status === "failed").map((x) => x.body);
}

/** The failed report on the attempt whose push the repo host rejected. */
function failedAttempt(world: object, stage: StageName): Record<string, any> {
  const c = cell(world);
  const m = mine(world);
  const p = rejectedPush(m);
  const f = failedReports(c, stage).find((b) => Number(b.attempt) === p.attempt);
  assert.ok(f, `${stage}'s attempt ${p.attempt} wasn't reported failed: ${JSON.stringify(c.calls.filter((x) => x.route === "/stage").map((x) => x.body))}`);
  return f;
}

function holdsHostMessage(world: object, msg: string): void {
  const p = rejectedPush(mine(world));
  assert.ok(msg.includes(p.line), `the attempt's message doesn't hold the repo host's message "${p.line}": ${msg}`);
}

const namesNonFastForward = (msg: string) => /\bnon-fast-forward\b/i.test(msg);

Then(/^(Red|Green|self-review)'s attempt is reported as failed$/, function (stage: StageName) {
  failedAttempt(this, stage);
});

Then("the attempt's message holds the repo host's message for the rejection, naming it non-fast-forward", function () {
  const m = mine(this);
  const msg = String(failedAttempt(this, m.ran!).message ?? "");
  holdsHostMessage(this, msg);
  assert.ok(namesNonFastForward(msg), `the attempt's message doesn't name the rejection non-fast-forward: ${msg}`);
});

Then(/^(Red|Green|self-review)'s attempt is reported as failed with the repo host's message for the rejection$/, function (stage: StageName) {
  holdsHostMessage(this, String(failedAttempt(this, stage).message ?? ""));
});

Then(/^the control plane holds (Red|Green|self-review)'s attempt as failed, with the repo host's message, before the cell's run ends$/, function (stage: StageName) {
  const c = cell(this);
  const msg = String(failedAttempt(this, stage).message ?? "");
  holdsHostMessage(this, msg);
  assert.ok(namesNonFastForward(msg), `the attempt's message doesn't name the rejection non-fast-forward: ${msg}`);
  // The harness records each report as the cell API takes it, so a report there came before runCell gave back its end.
  // The run must end on its own terms, not on an error thrown after the report.
  assert.equal(c.error, null, `the cell's run ended on an unhandled error after the report: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
});

Then(/^no attempt of (Red|Green|self-review) is left reported as started$/, function (stage: StageName) {
  const c = cell(this);
  const id = stageId(stage);
  const last = new Map<number, string>();
  for (const x of [...(c.earlierCalls ?? []), ...c.calls]) {
    if (x.route === "/stage" && x.body.stageId === id) last.set(Number(x.body.attempt), String(x.body.status));
  }
  const open = [...last.entries()].filter(([, s]) => s === "started").map(([a]) => a);
  assert.deepEqual(open, [], `${stage}'s attempts ${open.join(", ")} are left reported as started`);
});

Then(/^(Red|Green|self-review)'s attempt doesn't fail$/, function (stage: StageName) {
  const c = cell(this);
  assert.equal(c.error, null, `the cell failed: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  const failed = failedReports(c, stage);
  assert.deepEqual(failed.map((b) => `attempt ${b.attempt}: ${b.message}`), [], `${stage}'s attempt failed`);
  assert.ok(c.calls.some((x) => x.route === "/stage" && x.body.stageId === stageId(stage) && x.body.status === "passed"), `${stage} didn't pass`);
});

// ---- Then: how the cell ends ----

Then("the cell's run ends with an outcome, not an unhandled error", function () {
  const c = cell(this);
  assert.equal(c.error, null, `the cell's run ended on an unhandled error: ${c.error instanceof Error ? c.error.stack : String(c.error)}`);
  assert.equal(typeof c.result, "string", `the cell's run ended with no outcome: ${String(c.result)}`);
});

Then("the cell prints its outcome line and exits 0, without a stack trace", async function () {
  const c = cell(this);
  const out: { stream: string; text: string }[] = [];
  const code = await new Promise<number>((resolve) => {
    const d = {
      write: (stream: "out" | "err", text: string, cb: () => void) => { out.push({ stream, text }); cb(); },
      stopLeftovers: () => {},
      exit: (n: number) => resolve(n),
    };
    // As src/cell/main.ts ends: `finish` with the run's outcome, `fail` with the error it threw.
    if (c.error === null) finish(String(c.result), d);
    else fail(c.error, d);
  });
  const printed = out.map((o) => o.text).join("");
  assert.ok(!/^\s+at\s/m.test(printed), `the cell printed a stack trace:\n${printed}`);
  assert.equal(code, 0, `the cell exited ${code}:\n${printed}`);
  assert.deepEqual(out, [{ stream: "out", text: `${c.result}\n` }], "the cell's last line isn't its outcome");
});
