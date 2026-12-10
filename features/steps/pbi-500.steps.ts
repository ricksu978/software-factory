// Step definitions for features/pbi-500-specify-keeps-unlock-reason-after-answer.feature.
//
// Every scenario runs on PBI 358's set-up, whose Before, BeforeStep and After take @pbi-500 scenarios too: PBI 89's
// control plane, the split services in this process, on PBI 4's test database, with a fake board and a fake repo host.
// Item 500 is issue #500 on the board, in PBI 265's repo "octo/repo", which stands for the feature's "acme/widgets".
// "pia" is a viewer who is the Product Owner, as PBI 358's Before adds her. "octo" is PBI 265's operator, signed in
// through the BFF before the first step after the Background, since this feature's Background doesn't say so.
//
// Other features' steps are reused: PBI 89's "the control plane is running with a fake board"; PBI 358's "item <n> was
// unlocked from InReview by ... with the reason ...", "item <n> waits for sign-off on scenarios at ..." (a Given that
// sets it up, and a Then that reads it) and its scheduler ticks; PBI 365's "<login> comments <body> on item <n>", which
// PBI 358 applies on PBI 89's board; and PBI 329's "<login> answers item <n>'s question with ...", which answers through
// the API's POST /v1/items/<id>/decisions.
//
// The contract these steps set up, which the code reads:
// - "<Stage>, run for item <n>, asked the question <q>" is a cell for the item that asks <q>. When the item is Queued it
//   is the cell the scheduler's next tick starts; when it's InProgress already it is the cell that holds the item's
//   lease, its RUN_TOKEN signed for the open run and the item's lease generation. The cell reports each stage before
//   <Stage> passed through the cell API's /stage, as the engine does, and then sends the `blocked` transition with a
//   needs_input question, as the engine does when a stage needs an answer. The worker's outbox then posts it.
// - "A cell next claims item <n>" is the scheduler's next tick, which starts a cell for the item. What that claim
//   carries is the cell API's GET context for that cell: its `decision`. "Carries the answer <a> as the item's newest
//   decision" is a decision of kind "answer" with text <a>. "Carries no unlock reason and no requested changes" is a
//   decision of neither kind "unlocked" nor "changes".
// - "... and runs the <stage> stage" then runs PBI 18's engine, in a real temporary git repo cloned from a bare origin,
//   with that claim's decision, from <stage>, which must be the stage the scheduler started the cell at. The repo's
//   branch holds a signed-off feature file already, as after an unlock or /changes, unless the agent "writes a new
//   feature file". The brief of a stage is the prompt of the engine's agent calls at that stage. The specify agent
//   that "leaves every feature file as it was" writes each file byte for byte as it stands; the one that "changes a
//   feature file" rewrites a scenario's Then in it; the one that "writes a new feature file" writes the item's file on
//   a branch that has none.
// - Specify's attempt "fails with <m>" when the engine reports the specify stage failed and asks, through the
//   `blocked` transition, a question that holds <m>. It "passes" when the engine reports the specify stage passed and
//   sends `scenarios_written`. The engine's commits are real, and the feature names them by label: a passed Specify's
//   `scenarios_written` reaches the control plane's cell API for the claim's cell with the label as its scenarios
//   commit, the commit put on the run's branch on the repo host holding PBI 358's rewritten feature file, and the
//   worker's outbox runs after it. A failed Specify sends the control plane nothing.
// - The item's open run started before any question asked of the item in the scenario, as a run that asked them did.
import { BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSop, stageAfter } from "../../src/config/sop.ts";
import { runToken } from "../../src/control/cell-api.ts";
import { UNSIGNED } from "../support/split-services.ts";
import { setUp, runTheCell, type Ctx as CellCtx } from "./pbi-18.steps.ts";
import { signIn } from "./pbi-19.steps.ts";
import { ctx as p265, itemOf, user } from "./pbi-265.steps.ts";
import { idOf } from "./pbi-430.steps.ts";
import { long, need } from "./pbi-8.steps.ts";
import { CELL_SECRET, ctx as p89 } from "./pbi-89.steps.ts";
import { commitOnBranch, ctx as p358, FEATURE, inStateNamed, openRunOf, REWRITTEN, runSpecify, stateOf, tickOnce, worker } from "./pbi-358.steps.ts";

const REPO = "octo/repo";
const OPERATOR = "octo";
const MODEL = "claude-test";
const LONG = { timeout: 180_000 };
const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);
const sop = () => loadSop(readFileSync(join(process.cwd(), "sop/default.yml"), "utf8"));

type Decision = { kind: string; text: string } | null;
type Cell = Record<string, string>;
type Mine = {
  /** The cell the last claim started, and the decision the cell API's context gave it. */
  claim?: { cell: Cell; decision: Decision; context: Record<string, unknown> };
  /** The stage the engine ran from in the last claim, when it ran. */
  ran?: string;
};

function mine(world: object): Mine {
  const w = world as { pbi500?: Mine };
  w.pbi500 ??= {};
  return w.pbi500;
}

function engine(world: object): CellCtx {
  const c = (world as { pbi18?: CellCtx }).pbi18;
  assert.ok(c, "no cell ran a stage for the item");
  return c;
}

// The Background starts the control plane; the operator signs in before the first step after it, as PBI 265's
// "an operator is signed in" does, so PBI 358's unlock goes through the BFF as "octo".
BeforeStep({ tags: "@pbi-500", ...long }, async function () {
  const c = p89(this);
  if (!c.fake || !c.host || !c.dash || c.login) return;
  // PBI 358's Before adds "pia" under an issuer the test sign-in never names. Unsigned, the API keys her to the test
  // issuer the first time she calls it, as she answers through the item page.
  await pool().query(`update "user" set issuer = $1 where github_login = 'pia' and starts_with(issuer, 'https://login.microsoftonline.com/')`,
    [`${UNSIGNED}microsoft`]);
  p265(this).operator = await user(OPERATOR, "operator");
  c.login = OPERATOR;
  await signIn(c.dash, OPERATOR);
  // Claims pin the repo, so it's configured and has a default branch head.
  await pool().query("insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do nothing", [`https://github.com/${REPO}`]);
  c.host.heads.set(REPO, "0123456789abcdef0123456789abcdef01234567");
});

// ---- cells ----

/** The run started before every question asked of the item, as the run that asked them did. */
async function runStartedFirst(world: object, n: string): Promise<void> {
  await pool().query(
    `update run set started_at = least(started_at, coalesce((select min(asked_at) from question where item_id = $1), now()) - interval '1 minute')
     where item_id = $1 and ended_at is null`,
    [idOf(world, n)],
  );
}

/** The cell the scheduler's next tick starts for item `n`, or none. */
async function nextCell(world: object, n: string): Promise<Cell | undefined> {
  const x = p358(world);
  const before = x.started.length;
  await tickOnce(world);
  const id = itemOf(world, n).id;
  return x.started.slice(before).find((e) => e.ITEM_ID === id);
}

/**
 * The cell that holds item `n`'s lease now: the one already running when it's InProgress, and otherwise the one the
 * next tick starts, as for an item Queued, or approved or answered and waiting for a cell (PBI 329).
 */
async function cellFor(world: object, n: string): Promise<Cell> {
  const state = await stateOf(world, n);
  if (state !== "InProgress") {
    const cell = await nextCell(world, n);
    assert.ok(cell, `no cell started for item ${n}, which is ${state}`);
    return cell;
  }
  const run = await openRunOf(world, n);
  const g = (await pool().query<{ g: number }>("select lease_generation as g from item where id = $1", [idOf(world, n)])).rows[0].g;
  return { RUN_ID: run.id, ITEM_ID: idOf(world, n), GENERATION: String(g), RUN_TOKEN: runToken(CELL_SECRET, run.id, g), RESUME_FROM: run.next_stage ?? "" };
}

async function call(world: object, cell: Cell, method: string, route: string, body?: unknown): Promise<unknown> {
  const r = await fetch(`${p89(world).origin}/internal/cells/${cell.RUN_ID}/${route}`, {
    method, headers: { authorization: `Bearer ${cell.RUN_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const said = await r.text();
  assert.equal(r.status, 200, `the cell API answered ${method} ${route} ${r.status}: ${said.slice(0, 300)}`);
  return said ? JSON.parse(said) : null;
}

const STAGE_OF: Record<string, string> = { Specify: "specify", Red: "red", Green: "green" };

/** A cell for item `n` reaches `stage`, reporting each stage before it passed, and asks `question` there. */
async function asked(world: object, n: string, stageName: string, question: string): Promise<void> {
  const stage = STAGE_OF[stageName];
  await runStartedFirst(world, n);
  const cell = await cellFor(world, n);
  let at = cell.RESUME_FROM;
  const s = sop();
  for (let hops = 0; at !== stage; hops++) {
    assert.ok(hops < 10 && at, `the cell for item ${n} starts at "${cell.RESUME_FROM}", and never reaches "${stage}"`);
    await call(world, cell, "POST", "stage", { stageId: at, attempt: 1, status: "started", model: MODEL, effort: "medium" });
    await call(world, cell, "POST", "stage", { stageId: at, attempt: 1, status: "passed", model: MODEL, effort: "medium" });
    at = stageAfter(s, at) ?? "";
  }
  await call(world, cell, "POST", "transition", { event: "blocked", question: { kind: "needs_input", body: question } });
  await worker(world);
}

Given(re(`(Specify|Red|Green), run for item ([0-9]+)(?: again)?, asked the question "([^"]+)"`), LONG, async function (stage: string, n: string, q: string) {
  await asked(this, n, stage, q);
});

Given(re(`Specify, run for item ([0-9]+) again, wrote scenarios that wait for sign-off at "([^"]+)"`), LONG, async function (n: string, sha: string) {
  await runStartedFirst(this, n);
  await runSpecify(this, n, sha);
  assert.equal(await stateOf(this, n), "SignOff", `Specify didn't run for item ${n}: ${p358(this).notRun.get(n) ?? ""}`);
});

Given(re(`item ([0-9]+) is InProgress at stage "([^"]+)" and its open run has no unlock and no /changes`), long, async function (n: string, stage: string) {
  await inStateNamed(this, n, `InProgress at stage "${stage}"`);
  const id = idOf(this, n);
  // A run still at Specify has written no scenarios yet.
  if (stage === "specify") await pool().query("update run set scenarios_sha = null, features_lock_sha = null, locked_files = null where item_id = $1", [id]);
  const unlocks = (await pool().query("select 1 from override where target_id = $1 and kind = 'unlock_scenarios'", [id])).rowCount;
  const changes = (await pool().query("select 1 from question where item_id = $1 and decision = 'changes'", [id])).rowCount;
  assert.deepEqual({ unlocks, changes }, { unlocks: 0, changes: 0 }, `item ${n}'s open run has an unlock or a /changes`);
});

// ---- the claim ----

async function claim(world: object, n: string): Promise<void> {
  await runStartedFirst(world, n);
  const cell = await nextCell(world, n);
  assert.ok(cell, `no cell claimed item ${n}; it is ${await stateOf(world, n)}`);
  const context = await call(world, cell, "GET", "context") as Record<string, unknown>;
  mine(world).claim = { cell, decision: (context.decision ?? null) as Decision, context };
}

type AgentMode = "leaves" | "changes" | "writes";

/** The engine from `stage`, with the claim's decision, its specify agent acting as `mode` says. */
async function runStage(world: object, n: string, stage: string, mode: AgentMode | null, sha: string | null): Promise<void> {
  const m = mine(world);
  assert.ok(m.claim, "no cell claimed the item");
  assert.equal(m.claim.cell.RESUME_FROM, stage, `the cell that claimed item ${n} runs "${m.claim.cell.RESUME_FROM}"`);
  // After an unlock or /changes the run's branch holds the signed-off feature file. A run at Specify for the first
  // time has none.
  const c = setUp(world, stage, mode !== "writes");
  c.decision = m.claim.decision;
  if (mode === "changes") {
    c.agent = async (a: { mode: string; cwd: string }, base) => {
      const r = await base(a);
      if (c.stage === "specify" && a.mode !== "judge") {
        for (const f of readdirSync(join(a.cwd, "features")).filter((p) => p.endsWith(".feature"))) {
          const path = join(a.cwd, "features", f);
          writeFileSync(path, readFileSync(path, "utf8").replace("Then it works", "Then it works within the rule"));
        }
      }
      return r;
    };
  }
  // "leaves every feature file as it was": PBI 18's specify agent writes the item's file byte for byte as it stands.
  m.ran = stage;
  await runTheCell(world);
  if (stage !== "specify" || !sha) return;
  // A passed Specify's scenarios reach the control plane for the claim's cell, at the commit the feature names.
  const written = c.calls.filter((x) => x.route === "/transition" && x.body.event === "scenarios_written").at(-1);
  if (!written) return;
  commitOnBranch(world, n, sha, REWRITTEN);
  await call(world, m.claim.cell, "POST", "transition", {
    event: "scenarios_written", question: written.body.question, lockedFiles: [FEATURE(n)], scenariosSha: sha,
  });
  await worker(world);
}

When(re(`a cell next claims item ([0-9]+)`), LONG, async function (n: string) {
  await claim(this, n);
});

When(re(`a cell next claims item ([0-9]+) and runs the "([^"]+)" stage`), LONG, async function (n: string, stage: string) {
  await claim(this, n);
  await runStage(this, n, stage, stage === "specify" ? "leaves" : null, null);
});

When(re(`a cell next claims item ([0-9]+) and runs the "specify" stage, whose agent leaves every feature file as it was`), LONG, async function (n: string) {
  await claim(this, n);
  await runStage(this, n, "specify", "leaves", null);
});

When(re(`a cell next claims item ([0-9]+) and runs the "specify" stage, whose agent (changes a|writes a new) feature file and commits it at "([^"]+)"`), LONG,
  async function (n: string, how: string, sha: string) {
    await claim(this, n);
    await runStage(this, n, "specify", how === "changes a" ? "changes" : "writes", sha);
  });

// ---- Then: what the claim carries ----

function decisionOf(world: object): Decision {
  const m = mine(world);
  assert.ok(m.claim, "no cell claimed the item");
  return m.claim.decision;
}

Then(re(`the claim carries the answer "([^"]*)" as the item's newest decision`), function (answer: string) {
  assert.deepEqual(decisionOf(this), { kind: "answer", text: answer }, "the decision the claim carries");
});

Then(re(`the claim carries no unlock reason and no requested changes`), function () {
  const d = decisionOf(this);
  assert.ok(!d || !["unlocked", "changes"].includes(d.kind), `the claim carries ${JSON.stringify(d)}`);
});

// ---- Then: the briefs ----

function briefs(world: object, stage: string): string[] {
  const c = engine(world);
  const prompts = c.agentCalls.filter((x) => x.stage === stage && x.mode !== "judge").map((x) => x.prompt);
  assert.ok(prompts.length > 0, `no ${stage} agent ran${c.error ? `: the cell failed: ${String(c.error)}` : ""}`);
  return prompts;
}

Then(re(`Specify's brief holds the (?:operator's reason|requested changes|answer) "([^"]+)"`), function (text: string) {
  const [first] = briefs(this, "specify");
  assert.ok(first.includes(text), `Specify's brief doesn't hold "${text}"; the claim's decision was ${JSON.stringify(decisionOf(this))}`);
});

Then(re(`Red's brief doesn't hold "([^"]+)"`), function (text: string) {
  for (const b of briefs(this, "red")) assert.ok(!b.includes(text), `Red's brief holds "${text}"`);
});

// ---- Then: Specify's attempt ----

function specifyReports(world: object): string[] {
  const c = engine(world);
  assert.equal(mine(world).ran, "specify", "no cell ran the specify stage");
  return c.calls.filter((x) => x.route === "/stage" && x.body.stageId === "specify" && x.body.status !== "started").map((x) => String(x.body.status));
}

Then(re(`Specify's attempt fails with "([^"]+)"`), function (finding: string) {
  const c = engine(this);
  const statuses = specifyReports(this);
  assert.ok(statuses.includes("failed") && !statuses.includes("passed"), `Specify's attempts ended ${JSON.stringify(statuses)}; the claim's decision was ${JSON.stringify(decisionOf(this))}`);
  const blocked = c.calls.filter((x) => x.route === "/transition" && x.body.event === "blocked").map((x) => String(x.body.question?.body ?? ""));
  assert.ok(blocked.some((b) => b.includes(finding)), `Specify's failure doesn't say "${finding}": ${blocked.join(" | ") || "no question"}`);
});

Then(re(`Specify's attempt passes`), function () {
  const c = engine(this);
  assert.equal(c.error, null, `the cell failed: ${String(c.error)}`);
  assert.ok(specifyReports(this).includes("passed"), "Specify's attempt didn't pass");
  assert.ok(c.calls.some((x) => x.route === "/transition" && x.body.event === "scenarios_written"), "Specify sent no scenarios for sign-off");
});

Then(re(`item ([0-9]+) doesn't wait for sign-off`), long, async function (n: string) {
  assert.equal(mine(this).ran, "specify", "no cell ran the specify stage");
  const state = await stateOf(this, n);
  const open = (await pool().query("select 1 from question where item_id = $1 and kind = 'sign_off' and answer is null and closed_at is null", [idOf(this, n)])).rowCount;
  assert.ok(state !== "SignOff" && !open, `item ${n} waits for sign-off: it is ${state} with ${open} open sign-off question(s)`);
});
