// Step definitions for features/pbi-1404-coding-model-setting.feature. #1404 builds on PBI 175's Configuration page,
// PBI 176's reasons and setting events, and PBI 319's effort setting, whose cells and readiness gate run the same way.
// So its scenarios share their hooks and steps (pbi-175.steps.ts and pbi-319.steps.ts run their hooks for @pbi-1404
// too), and this file adds only the steps #1404 says new.
//
// The contract these steps read:
// - The coding model is the one wip_policy row's `coding_model` column, which db/migrations/039_coding_model.sql adds,
//   null while none is set. "The coding model is set to" writes it with plain SQL. While it's null, the factory uses
//   the SOP's `models.coding`. The orchestrator API is handed the SOP as ApiDeps.sop; the cell engine and the control
//   plane have their own.
// - On the Configuration page it's the runtime setting named "coding model", listed in the row next to "effort". Its
//   value is the model in use: the one set, or the SOP's `models.coding` while none is set. Only while none is set does
//   its row say "from the SOP". A change carries the key `coding_model` (PBI 175's change form), and a clear the empty
//   value. A value that isn't a model ID (it starts with "claude-" and holds only lowercase letters, digits and
//   hyphens) answers 4xx with src/store/coding-model.ts's MODEL_ID_RULE. A change or clear with no reason answers 4xx
//   with PBI 176's "Give a reason for the change." A taken change logs PBI 176's `setting` event, its payload's `setting`
//   "coding model" and `from` and `to` the models in use before and after, the SOP's while none is set. The Activity
//   page shows a clear as one <tr> that names who cleared it, says "cleared", and names "coding model", the model set
//   before it and the reason.
// - A cell reads the coding model once, as it starts: the cell API's GET /internal/cells/:runId/context carries
//   `codingModel`, the setting as it is when the cell asks, null while none is set. The engine names it on every agent
//   call of every stage, and on every stage report, so each stage attempt's stage_run row holds it as its `model`. With
//   a null one, the cell uses its SOP's `models.coding`. So a cell names the model its context resolves to, and "every
//   agent call the cell made named the model" checks that too. The cell here is PBI 319's: PBI 18's engine over a real git repo
//   with PBI 18's scripted agent, given the context the real cell API served for a real run in the database, on an SOP
//   whose models are the Background's. Each of its stage reports goes to the real cell API, which stores it. A
//   Definition of Done check's call is recorded on the attempt of the stage it ran in.
// - SplitDeps.codingModel reads the coding model setting, src/store/coding-model.ts's currentCodingModel, each time a
//   split or a rewrite is asked for, and the call names it, or the SOP's `models.coding` while it's null. The gate runs
//   on PBI 319's terms over a fake board; a rewrite is PBI 439's proposed rewrite of an item whose one failed line is a
//   dor.md line. A Retro call (src/control/retro.ts's runDueRetros) reads the setting from its pool as it runs, and names
//   it, or RetroDeps.model, the SOP's coding model, while none is set. The readiness judge keeps the SOP's
//   `models.triage`.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { AgentArgs, AgentResult } from "../../src/agent/run.ts";
import { runDueRetros } from "../../src/control/retro.ts";
import { long, need } from "./pbi-8.steps.ts";
import { activityRows, ctx as configCtx, dashboard, escapeRe, get, runtimeNames, settingRow } from "./pbi-175.steps.ts";
import {
  allName, allNameJudged, api, callsOf, cellNamed, ctx as pbi319, dbItem, judgeCalls, judgeItem, runCell, startCell,
} from "./pbi-319.steps.ts";

type Ctx = {
  /** The orchestrator API and the cell API "the factory has started" started, so a later step can tell neither restarted. */
  started?: { api: unknown; cellApi: string };
  /** The control plane's last call a When asked for: its kind, and how many calls of the gate's had been made before it. */
  asked?: { kind: "split" | "rewrite" | "Retro"; from: number };
  /** Each Retro call the control plane made. */
  retroCalls: AgentArgs[];
  /** Why a Retro sweep failed, when it did. */
  retroErrors: unknown[];
  asks: number;
};

function ctx(world: object): Ctx {
  const w = world as { pbi1404?: Ctx };
  w.pbi1404 ??= { retroCalls: [], retroErrors: [], asks: 0 };
  return w.pbi1404;
}

const pool = () => need().pool;

/** The SOP the Background named. */
function sop(world: object): { coding: string; triage: string } {
  const s = pbi319(world).sop;
  assert.ok(s, "the Background named no SOP");
  return s;
}

/** Sets the coding model so that `model` is the one in use: none, when it's the SOP's own. */
async function inUse(world: object, model: string): Promise<void> {
  await pool().query("update wip_policy set coding_model = $1", [model === sop(world).coding ? null : model]);
}

// ---- the factory and its SOP ----

Given("the factory runs locally for {string} with an SOP whose coding model is {string} and whose triage model is {string}",
  function (login: string, coding: string, triage: string) {
    const c = configCtx(this);
    c.env.FACTORY_ENV = "local";
    c.env.FACTORY_DEV_LOGIN = login;
    c.sop = { models: { coding, triage } };
    pbi319(this).sop = { coding, triage };
  });

Given("the coding model is set to {string}", long, async function (model: string) {
  await pool().query("update wip_policy set coding_model = $1", [model]);
});

Given("the factory has started", long, async function () {
  const api$ = await dashboard(configCtx(this));
  ctx(this).started = { api: api$, cellApi: await api(pbi319(this)) };
});

// ---- the Configuration page ----

/** The Configuration page's "coding model" row, read as the person signed in opens it now unless it's the page on hand. */
async function codingModelRow(world: object): Promise<string> {
  const c = configCtx(world);
  if (c.status !== 200 || !/<h2\b[^>]*>\s*Runtime settings/i.test(c.page ?? "")) {
    assert.ok(c.signedIn, "no one is signed in to open the Configuration page");
    await get(world, "/configuration", c.signedIn);
  }
  return settingRow(c, "runtime", "coding model").html;
}

const FROM_SOP = /\bfrom the SOP\b/i;
const plain = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#39;|&#x27;/gi, "'").replace(/\s+/g, " ").trim();

Then("the runtime settings say the coding model comes from the SOP", long, async function () {
  const row = plain(await codingModelRow(this));
  assert.match(row, FROM_SOP, `the "coding model" row doesn't say it comes from the SOP: ${row}`);
});

Then("the runtime settings no longer say the coding model comes from the SOP", long, async function () {
  const row = plain(await codingModelRow(this));
  assert.doesNotMatch(row, FROM_SOP, `the "coding model" row still says it comes from the SOP: ${row}`);
});

Then("the runtime settings list {string} next to {string}", function (name: string, beside: string) {
  const names = runtimeNames(configCtx(this)).map((n) => n.toLowerCase());
  const i = names.indexOf(name.toLowerCase());
  const j = names.indexOf(beside.toLowerCase());
  assert.ok(i >= 0 && j >= 0 && Math.abs(i - j) === 1, `the runtime settings don't list "${name}" next to "${beside}": ${names.join(", ")}`);
});

Then(/^the Activity page shows that "([^"]*)" cleared (.+) from "([^"]*)" because "(.*)"$/, long,
  async function (login: string, name: string, from: string, reason: string) {
    const all = await activityRows(this, login);
    const word = (s: string) => new RegExp(`(?<![\\w.])${escapeRe(s)}(?![\\w]|\\.\\d)`, "i");
    const why = reason.replace(/\s+/g, " ").trim();
    const found = all.filter((r) => [login, "cleared", name, from].every((v) => word(v).test(r)) && r.includes(why));
    assert.equal(found.length, 1, `the Activity page has ${found.length} rows of ${login} clearing ${name} from ${from} because "${reason}":\n${all.join("\n")}`);
  });

// ---- a cell's calls and records ----

When("a cell starts for a queued item and runs its specify stage, with the factory not restarted", long, async function () {
  const s = ctx(this).started;
  assert.ok(s, "the factory hadn't started");
  const c = pbi319(this);
  assert.equal(configCtx(this).api$, s.api, "the orchestrator API restarted");
  assert.equal(await api(c), s.cellApi, "the cell API restarted");
  await dbItem(c, "the queued item");
  await runCell(this, await startCell(this, "cell", "the queued item", "understand"));
});

// The cell names the model it read as it started: its context's coding model, or the SOP's while that says none is set.
Then("every agent call the cell made named the model {string}", function (model: string) {
  allName(callsOf(this, null, "cell"), "model", model);
  const context = cellNamed(this, "cell").context;
  assert.ok("codingModel" in context, `the cell's context carries no coding model: ${JSON.stringify(Object.keys(context))}`);
  const read = context.codingModel ?? sop(this).coding;
  assert.equal(read, model, `the cell started on the coding model ${JSON.stringify(read)}, its context's ${JSON.stringify(context.codingModel)}`);
});

Then("green attempt {int}'s agent call names the model {string}", function (n: number, model: string) {
  allName(callsOf(this, "green", "cell", n), "model", model);
});

Then(/^cell "([^"]*)"'s (\S+) call names the model "([^"]*)"$/, function (cell: string, stage: string, model: string) {
  allName(callsOf(this, stage, cell), "model", model);
});

// Every call cell-a made came in the When that ran it, after the change.
Then("every agent call cell {string} made after the change named the model {string}", function (cell: string, model: string) {
  allName(callsOf(this, null, cell), "model", model);
});

const NEXT: Record<string, string> = { specify: "red", red: "green", green: "self-review" };

Given(/^item "([^"]*)" is running in cell "([^"]*)", which started on model "([^"]*)" and has finished its (\S+) stage$/, long,
  async function (item: string, cell: string, model: string, finished: string) {
    assert.ok(NEXT[finished], `no stage follows ${finished} here`);
    await inUse(this, model);
    await dbItem(pbi319(this), item);
    await startCell(this, cell, item, NEXT[finished]);
  });

/** Checks the stored record of each attempt in which `cell` made a call of `stage` holds `model`. */
async function recordsHold(world: object, cell: string, stage: string, model: string): Promise<void> {
  const c = pbi319(world);
  const run = cellNamed(world, cell);
  // A Definition of Done check runs inside another stage's attempt, which records it.
  const attempts = new Map(callsOf(world, stage, cell).map((x) => [`${x.during}-${x.attempt}`, { stage: x.during, attempt: x.attempt }]));
  for (const a of attempts.values()) {
    const row = (await pool().query<{ model: string | null }>(
      "select model from stage_run where run_id = $1 and stage_id = $2 and attempt = $3", [run.runId, a.stage, a.attempt],
    )).rows[0];
    assert.ok(row, `no ${a.stage} attempt ${a.attempt} is stored${c.forwardErrors.length ? `; the cell API answered ${c.forwardErrors.join("; ")}` : ""}${run.error ? `; the cell failed: ${String(run.error)}` : ""}`);
    assert.equal(row.model, model, `${a.stage} attempt ${a.attempt}'s record holds the model ${String(row.model)}`);
  }
}

Then(/^the (\S+) attempt's record holds the model "([^"]*)"$/, long, async function (stage: string, model: string) {
  await recordsHold(this, "cell", stage, model);
});

Then(/^cell "([^"]*)"'s (\S+) attempt's record holds the model "([^"]*)"$/, long, async function (cell: string, stage: string, model: string) {
  await recordsHold(this, cell, stage, model);
});

// ---- the control plane's calls ----

/** Runs the factory's Retro sweep on one item that ran a stage and whose Retro is due, recording each Retro call. */
async function retro(world: object): Promise<void> {
  const c = ctx(world);
  const item = await dbItem(pbi319(world), `retro item ${++c.asks}`, "Done");
  const run = (await pool().query<{ id: string }>(
    "insert into run (item_id, run_number, next_stage, branch) values ($1, 1, 'address', 'factory/pbi-1404-r1') returning id", [item],
  )).rows[0].id;
  await pool().query("insert into stage_run (run_id, stage_id, attempt, status, model, effort) values ($1, 'red', 1, 'passed', $2, 'medium')", [run, sop(world).coding]);
  await pool().query("insert into retro (item_id, queued_at, due_at) values ($1, now() - interval '1 minute', now() - interval '1 minute')", [item]);
  try {
    await runDueRetros({
      pool: pool(), model: sop(world).coding, now: () => new Date(), records: async () => [],
      agent: async (a: AgentArgs): Promise<AgentResult> => {
        c.retroCalls.push(a);
        return { ok: true, text: "", costUsd: 0.01, tokensIn: 100, tokensOut: 20, model: a.model, limit: null, usage: null, transcript: "" };
      },
    });
  } catch (e) {
    c.retroErrors.push(e);
  }
}

async function ask(world: object, kind: "split" | "rewrite" | "Retro"): Promise<void> {
  const c = ctx(world);
  c.asked = { kind, from: kind === "Retro" ? c.retroCalls.length : pbi319(world).judgeCalls.length };
  if (kind === "Retro") return retro(world);
  // Each ask is of an item of its own, so no split or rewrite answered before stands in for it.
  const name = `${kind} item ${++c.asks}`;
  if (kind === "split") return judgeItem(world, name, true);
  return judgeItem(world, name, false, 1);
}

When(/^the control plane asks for a (split|rewrite|Retro)$/, long, async function (kind: "split" | "rewrite" | "Retro") {
  await ask(this, kind);
});

Given("the control plane has asked for a split on model {string}", long, async function (model: string) {
  await inUse(this, model);
  await ask(this, "split");
});

Then(/^the (split|rewrite|Retro) call names the model "([^"]*)"$/, function (kind: "split" | "rewrite" | "Retro", model: string) {
  const c = ctx(this);
  assert.equal(c.asked?.kind, kind, `the control plane wasn't asked for a ${kind}`);
  if (kind === "Retro") {
    const calls = c.retroCalls.slice(c.asked.from);
    assert.ok(calls.length > 0, `no Retro call was made${c.retroErrors.length ? `; the sweep failed: ${c.retroErrors.map(String).join("; ")}` : ""}`);
    const wrong = calls.filter((a) => a.model !== model);
    assert.deepEqual(wrong.map((a) => String(a.model)), [], `these Retro calls don't name the model "${model}"`);
    return;
  }
  const from = c.asked.from;
  const calls = judgeCalls(this, kind).filter((x) => pbi319(this).judgeCalls.indexOf(x) >= from);
  assert.ok(calls.length > 0, `no ${kind} call was made when the control plane was last asked for one`);
  allNameJudged(calls, "model", model);
});
