// Step definitions for features/pbi-358-unlock-signed-off-scenarios.feature.
//
// Every scenario runs PBI 89's control plane, the split services in this process, on PBI 4's test database, with a
// fake board and a fake repo host, signed in as PBI 265's operator "octo". Items are PBI 265's, named by number as PBI
// 430 names them, so item 358 is issue #358 on the board. They sit in PBI 265's repo, "octo/repo", which stands for the
// feature's "acme/widgets": the repo's name is never what a scenario reads. "pia" is a viewer who is the Product Owner.
//
// Other features' steps are reused, each handing its work to this file through a hook on the world, or reading the
// contexts this file fills in: PBI 89's "the control plane is running with a fake board", "the scheduler ticks once"
// (through `runTick`) and "the dashboard answers {int}"; PBI 265's "an operator is signed in", "the page's Controls
// offer ..., with a box for the reason" and its "the override records ..." Thens; PBI 430's "item <n> is InReview with
// PR <pr> open" and its Floor rows; PBI 364's "item <n> is in FeatureChangeRequest" (through `numberedIs`); PBI 365's
// "<login> comments <body> on item <n>" (through `commentOn`); PBI 194's "PR <n> is still open" (through
// `prStillOpen`), its closed question and "the item's page asks for no answer", which read PBI 12's context; PBI 140's
// "the operator opens Floor"; PBI 369's "the operator opens item <n>'s Run detail", which reads PBI 369's items; PBI
// 440's "the operator opens item <n>'s page" (through `openItemPage`) and "the scheduler ticks <n> times" (through
// `tickTimes`); and PBI 132's "the time is", which sets the API's clock here through `apiNow`.
//
// The contract these steps set up, which the code reads:
// - Unlock scenarios is an item override of kind `unlock_scenarios`. An operator's Run detail offers it as a button of
//   that label in its Controls, beside the box for the reason, when the item's open run has a lock: its
//   `features_lock_sha` is set. Pressing it sends the API's POST /v1/overrides `kind`, `itemId` and a `reason`, as Hold
//   does, through the BFF as the signed-in person. A blank reason gets 400 and a viewer gets 403, and neither changes
//   anything.
// - The API's GET /v1/items/<id> tells an operator whether the item offers Unlock scenarios, as `controls.unlockable`:
//   true or false, never left out. A page that doesn't offer it to the operator is one whose answer says false.
// - The unlock goes through as the API answers it: the open run's `features_lock_sha`, `signed_off_by` and
//   `signed_off_at` are cleared, its `next_stage` is "specify", and the item is Queued. The run is the same row, with its
//   branch and PR, and the branch isn't touched on the repo host. An open question on the item is closed
//   (`closed_at`), unanswered, with a `closed_note` that says the scenarios were "unlocked". An answered one stays as it is.
// - The unlock is a row of the override table with `scope = 'item'`, kind `unlock_scenarios`, the reason, `created_by`
//   the person and `created_at` the API's time when it took the unlock. While it's active, Floor's row for the item
//   shows the "override" badge, as for any active item override. The item's history holds an event of kind "override"
//   whose actor_id is the person's user id and whose payload's `kind` is "unlock_scenarios".
// - Run detail shows an "override" badge: an element whose whole text is "override". A line of it (a <p>, <li>, <dd>
//   or <tr>) names "Unlock scenarios", who set it and the reason.
// - A cell for the item is one the scheduler's tick started through its launcher, which these steps record: its env's
//   RESUME_FROM is the stage it runs. What it's told is the cell API's GET context for its RUN_ID with its RUN_TOKEN, on
//   the control plane's front server. A cell that starts from the branch as it stands is told the run's branch and no
//   lock commit, and the branch's head on the repo host is the commit the scenario names.
// - "The cell runs the specify stage and commits new scenarios at <sha>" is a scheduler tick that starts a specify
//   cell for the item, the commit on the run's branch on the repo host, and the cell's scenarios_written transition for
//   that commit through the cell API, as a cell sends it, followed by the worker's outbox, which posts the sign-off
//   question on the board. When no specify cell starts, nothing more happens, and the Thens say so.
// - Sign-off is PBI 89's: a product owner's /approve, on the item's board issue, applied by applyComment in
//   src/control/decisions.ts, and the worker's outbox after it. "Records the sign-off by" is the run's `signed_off_by`.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { applyComment } from "../../src/control/decisions.ts";
import type { ItemState } from "../../src/core/states.ts";
import { fakeLauncher } from "../../src/scheduler/launcher.ts";
import { tick } from "../../src/scheduler/scheduler.ts";
import { workOutbox } from "../../src/worker/outbox.ts";
import type { ItemData } from "../../web/src/api.ts";
import { renderPage } from "../support/split-services.ts";
import { ctx as pollCtx } from "./pbi-12.steps.ts";
import { ctx as gateCtx } from "./pbi-13.steps.ts";
import { viaBff } from "./pbi-19.steps.ts";
import { buttons, controls, ctx as p265, inState, itemOf, newItem, openRun, press, user } from "./pbi-265.steps.ts";
import { all, parse, text } from "./pbi-279.steps.ts";
import { ctx as ctx369, type Held } from "./pbi-369.steps.ts";
import { anHourAgo, asking, idOf, moved, rows } from "./pbi-430.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { CELL_SECRET, ctx as p89, headers } from "./pbi-89.steps.ts";

const REPO = "octo/repo";
const OWNER = "pia";
const KIND = "unlock_scenarios";
const CONTROL = "Unlock scenarios";
export const FEATURE = (n: number | string) => `features/pbi-${n}-refunds.feature`;
const BRANCH = (n: number | string) => `factory/pbi-${n}-r1`;
const SCENARIOS = "Feature: Refunds\n  Scenario: A refund\n    When a customer asks for a refund\n    Then the refund is paid\n";
export const REWRITTEN = SCENARIOS.replace("Then the refund is paid", "Then the refund is paid within the refund rule");
/** The stages after Specify that wait for sign-off: none runs before the Product Owner's /approve. */
const PAST_SIGN_OFF = ["red", "green", "self-review", "open-pr", "pr-review", "address"];

type Ctx = {
  /** Every cell the scheduler's ticks started in this scenario, by the env the launcher was given. */
  started: Record<string, string>[];
  /** The open run each item had just before the operator pressed Unlock scenarios, by item number. */
  runBefore: Map<string, string>;
  /** A sign-off given before the item exists, which the step that sets up the item applies. */
  pendingSignOff?: { login: string; sha: string };
  /** Why the last specify step's cell didn't run, by item number. */
  notRun: Map<string, string>;
  /** The board's comment count on each item before the last specify step. */
  commentsBefore: Map<string, number>;
  /** When the override the last override step read was set. */
  overrideAt?: Date;
  /** The API's answer for each item page opened, by "<login>:<n>". */
  answers: Map<string, ItemData>;
  /** The keyword type of the step running: "Context" for a Given, "Outcome" for a Then. */
  stepType?: string;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi358?: Ctx };
  w.pbi358 ??= { started: [], runBefore: new Map(), notRun: new Map(), commentsBefore: new Map(), answers: new Map() };
  return w.pbi358;
}

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);

/** PBI 369's items, looked up in PBI 265's, so PBI 369's and PBI 440's steps find the numbered items set up here. */
class Numbered extends Map<number, Held> {
  readonly world: object;
  constructor(world: object) {
    super();
    this.world = world;
  }
  override get(n: number): Held | undefined {
    const own = super.get(n);
    if (own) return own;
    const it = p265(this.world).items.get(String(n));
    return it ? { id: it.id, ext: it.ext, repo: REPO, failedAt: new Date(), seenComments: 0 } : undefined;
  }
}

// PBI 500's scenarios run on this set-up too, and reuse its items, ticks and sign-off.
Before({ tags: "@pbi-358 or @pbi-500", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  await d.pool.query(`insert into "user" (issuer, subject, github_login, role, product_owner) values ('https://login.microsoftonline.com/test/v2.0', $1, $1, 'viewer', true)`, [OWNER]);
  const w = this as Record<string, unknown>;
  ctx(this);
  // PBI 265 names an item "358" issue #358 on the board.
  w.extByName = true;
  ctx369(this).items = new Numbered(this);
  // The API's clock: PBI 132's "the time is", once a scenario says it, and the system clock until then.
  w.apiNow = () => gateCtx(this).now?.() ?? new Date();
  p89(this).runTick = async () => {
    await tickOnce(this);
  };
  w.tickTimes = async (times: number) => {
    for (let i = 0; i < times; i++) await tickOnce(this);
  };
  w.numberedIs = (n: number, state: string) => numbered(this, n, state);
  w.commentOn = (login: string, body: string, n: number) => commentOn(this, login, body, n);
  w.prStillOpen = (n: number) => prStillOpen(this, n);
  w.openItemPage = async (n: number) => {
    await openPage(this, n, p89(this).login!);
  };
});

BeforeStep({ tags: "@pbi-358 or @pbi-500" }, function ({ pickleStep }) {
  ctx(this).stepType = pickleStep.type;
});

After({ tags: "@pbi-358 or @pbi-500", ...long }, async function () {
  // PBI 194's "the item's page asks for no answer" builds an API of its own, which it closes only in its own scenarios.
  const s = (this as { pbi194?: { api?: { close: () => Promise<void> } } }).pbi194;
  await s?.api?.close();
  if (s) s.api = undefined;
  // PBI 89 closes its control plane only in its own scenarios.
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- the factory around the items ----

/** Lets PBI 194's and PBI 12's steps find the item, and know nothing more needs polling. */
function track(world: object, n: number | string): void {
  const c = pollCtx(world);
  c.sourceId = p89(world).sourceId;
  if (!c.extIds.includes(String(n))) c.extIds.push(String(n));
  c.ranOther ??= "the unlock";
}

const host = (world: object) => {
  const h = p89(world).host;
  assert.ok(h, "the control plane isn't running");
  return h;
};

/** The run's branch on the repo host, oldest commit first, made when it isn't there yet. */
function branchLine(world: object, branch: string): string[] {
  const h = host(world);
  const key = `${REPO}@${branch}`;
  const line = h.branches.get(key) ?? [];
  h.branches.set(key, line);
  return line;
}

/** One tick of the scheduler on PBI 89's control plane, keeping the WIP limit, recording each cell it starts. */
export async function tickOnce(world: object): Promise<void> {
  const c = p89(world);
  const launcher = fakeLauncher();
  try {
    await tick({
      pool: pool(), launcher, now: new Date(), killFlag: false, repoHost: c.host!, backlogFor: () => c.fake!.adapter,
      secret: CELL_SECRET, controlUrl: c.origin ?? "http://control.test", sopVersion: "0.1.0",
    });
  } finally {
    ctx(world).started.push(...launcher.started);
  }
}

export async function worker(world: object): Promise<void> {
  const c = p89(world);
  await workOutbox({ pool: pool(), backlogFor: () => c.fake!.adapter, repoHost: c.host! });
}

// ---- items ----

type RunRow = {
  id: string; next_stage: string | null; branch: string | null; pr_number: number | null; scenarios_sha: string | null;
  features_lock_sha: string | null; locked_files: string[] | null; signed_off_by: string | null; signed_off_at: Date | null;
};

export async function openRunOf(world: object, n: number | string): Promise<RunRow> {
  const r = (await pool().query<RunRow>(
    `select id, next_stage, branch, pr_number, scenarios_sha, features_lock_sha, locked_files, signed_off_by, signed_off_at
     from run where item_id = $1 and ended_at is null order by started_at desc`, [idOf(world, n)],
  )).rows;
  assert.equal(r.length, 1, `item ${n} has ${r.length} open runs`);
  return r[0];
}

export async function stateOf(world: object, n: number | string): Promise<string> {
  return (await pool().query<{ state: string }>("select state from item where id = $1", [idOf(world, n)])).rows[0].state;
}

async function userId(login: string): Promise<string> {
  const r = (await pool().query<{ id: string }>(`select id from "user" where lower(github_login) = lower($1)`, [login])).rows[0];
  assert.ok(r, `"${login}" has no account`);
  return r.id;
}

/** Gives the item's open run its branch and the repo its claims pin, and puts the branch on the repo host. */
async function onBranch(world: object, n: number | string): Promise<void> {
  const repoId = (await pool().query<{ id: string }>(
    "insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do update set url = excluded.url returning id", [`https://github.com/${REPO}`],
  )).rows[0].id;
  await pool().query("update run set branch = $2, repo_id = $3 where item_id = $1 and ended_at is null", [idOf(world, n), BRANCH(n), repoId]);
  track(world, n);
}

/** Puts the commit on the run's branch on the repo host, holding the feature file, unless it's there already. */
export function commitOnBranch(world: object, n: number | string, sha: string, feature = SCENARIOS): void {
  const line = branchLine(world, BRANCH(n));
  if (!line.includes(sha)) line.push(sha);
  host(world).files.set(`${REPO}@${sha}:${FEATURE(n)}`, feature);
}

/** Locks the open run's scenarios at `sha`, as a sign-off does, signed off by `by` when given. */
async function lock(world: object, n: number | string, sha: string, by: string | null = null): Promise<void> {
  await onBranch(world, n);
  commitOnBranch(world, n, sha);
  const run = await openRunOf(world, n);
  await pool().query(
    `update run set scenarios_sha = $2, features_lock_sha = $2, locked_files = $3, signed_off_by = $4,
       signed_off_at = case when $4::uuid is null then null else now() - interval '2 hours' end where id = $1`,
    [run.id, sha, [FEATURE(n)], by ? await userId(by) : null],
  );
  // A run with a PR has it open on the repo host, on the run's branch.
  if (run.pr_number !== null && !host(world).prs.some((p) => p.number === run.pr_number)) {
    host(world).prs.push({
      number: run.pr_number, repo: REPO, branch: BRANCH(n), base: "main", title: `Item ${n}`, body: "", headSha: branchLine(world, BRANCH(n)).at(-1)!,
      open: true, merged: false, mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
    });
  }
}

/** An item in review, its open run at pr-review with its PR. */
async function inReview(world: object, n: number | string, pr: number): Promise<string> {
  const id = await newItem(world, String(n), "InReview");
  await openRun(id, "pr-review");
  await pool().query("update run set pr_number = $2, pr_url = $3 where item_id = $1", [id, pr, `https://github.com/${REPO}/pull/${pr}`]);
  await moved(id, "InProgress", "InReview", "pr_opened", anHourAgo(world));
  await onBranch(world, n);
  return id;
}

/** PBI 364's item in FeatureChangeRequest, and PBI 430's bare states, as numbered items here. */
async function numbered(world: object, n: number, state: string): Promise<void> {
  if (state === "InProgress") {
    await inState(world, String(n), "InProgress");
  } else if (state === "FeatureChangeRequest") {
    const id = await newItem(world, String(n), "FeatureChangeRequest");
    await openRun(id, "green");
    const run = await openRunOf(world, n);
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, 'green', 1, 'failed', now() - interval '1 hour')", [run.id]);
    await moved(id, "InProgress", "FeatureChangeRequest", "feature_change_requested", anHourAgo(world));
  } else {
    await newItem(world, String(n), state as ItemState);
  }
  await onBranch(world, n);
}

export async function inStateNamed(world: object, n: string, state: string): Promise<void> {
  let m: RegExpExecArray | null;
  if ((m = /^InProgress at stage "([^"]+)"$/.exec(state))) {
    await inState(world, n, "InProgress");
    await pool().query("update run set next_stage = $2 where item_id = $1 and ended_at is null", [idOf(world, n), m[1]]);
    const run = await openRunOf(world, n);
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, $2, 1, 'started', now() - interval '10 minutes')", [run.id, m[1]]);
  } else if ((m = /^InReview with PR ([0-9]+) open$/.exec(state))) {
    await inReview(world, n, Number(m[1]));
  } else if (state === "in NeedsInput with an open question") {
    await asking(world, n, "needs_input", [anHourAgo(world)]);
  } else if ((m = /^in NeedsInput with the open question "([^"]+)"$/.exec(state))) {
    await asking(world, n, "needs_input", [anHourAgo(world)], m[1]);
  } else if (state === "in FeatureChangeRequest") {
    await numbered(world, Number(n), "FeatureChangeRequest");
  } else {
    assert.fail(`no state "${state}" for item ${n}`);
  }
  await onBranch(world, n);
}

Given(re(`item ([0-9]+) is (InProgress at stage "[^"]+"|in NeedsInput with an open question|in NeedsInput with the open question "[^"]+")`), long,
  async function (n: string, state: string) {
    await inStateNamed(this, n, state);
  });

Given(re(`item ([0-9]+)'s open run has its scenarios locked at commit "([^"]+)"`), long, async function (n: string, sha: string) {
  await lock(this, n, sha);
});

Given(re(`item ([0-9]+) is InReview and its open run has its scenarios locked at commit "([^"]+)"`), long, async function (n: string, sha: string) {
  await inReview(this, n, 57);
  await lock(this, n, sha);
});

Given(re(`item ([0-9]+) is InProgress at stage "([^"]+)" and its open run has no lock`), long, async function (n: string, stage: string) {
  await inStateNamed(this, n, `InProgress at stage "${stage}"`);
  await pool().query("update run set scenarios_sha = null, features_lock_sha = null, locked_files = null where item_id = $1", [idOf(this, n)]);
});

Given(re(`item ([0-9]+) is (Done|Failed|Abandoned) and its last run had its scenarios locked at commit "([^"]+)"`), long,
  async function (n: string, state: string, sha: string) {
    const id = await newItem(this, n, state as ItemState);
    await openRun(id, "address");
    await lock(this, n, sha);
    await pool().query("update run set ended_at = now() - interval '1 hour', outcome = $2 where item_id = $1", [id, state.toLowerCase()]);
    await moved(id, state === "Done" ? "Accepted" : "InProgress", state, state === "Done" ? "dod_verified" : state === "Failed" ? "retries_exhausted" : "withdrawn", anHourAgo(this));
  });

Given(re(`"([^"]+)" signed off item ([0-9]+)'s scenarios, which locked them at commit "([^"]+)"`), long, async function (login: string, n: string, sha: string) {
  // The item may come in a later Given, which then applies the sign-off before anything else happens to it.
  if (!p265(this).items.has(n)) {
    ctx(this).pendingSignOff = { login, sha };
    return;
  }
  await lock(this, n, sha, login);
});

Given(re(`item ([0-9]+) once asked "([^"]+)", which "([^"]+)" answered "([^"]+)"`), long, async function (n: string, body: string, login: string, answer: string) {
  await pool().query(
    `insert into question (item_id, kind, body, asked_at, answer, answered_by, answered_at, decision)
     values ($1, 'needs_input', $2, now() - interval '3 hours', $3, $4, now() - interval '2 hours', 'answer')`,
    [idOf(this, n), body, answer, await userId(login)],
  );
});

Given(re(`the branch "([^"]+)" stands at commit "([^"]+)"(, after the green stage's work)?`), long, async function (branch: string, sha: string, green?: string) {
  const n = /^factory\/pbi-([0-9]+)-r1$/.exec(branch)?.[1];
  assert.ok(n, `"${branch}" isn't an item's run branch`);
  const line = branchLine(this, branch);
  const at = line.at(-1);
  // The branch's head holds the feature file as it was locked, and Green's code on top of it.
  host(this).files.set(`${REPO}@${sha}:${FEATURE(n)}`, at ? host(this).files.get(`${REPO}@${at}:${FEATURE(n)}`) ?? SCENARIOS : SCENARIOS);
  if (green) host(this).files.set(`${REPO}@${sha}:src/refunds.ts`, "export const refundWithinRule = true;\n");
  line.push(sha);
  const run = await openRunOf(this, n);
  if (green) {
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status, started_at) values ($1, 'green', 1, 'passed', now() - interval '2 hours')", [run.id]);
  }
});

/** Sets item `n` up InReview with its PR, its scenarios locked, and unlocked by the signed-in operator. */
async function unlocked(world: object, n: string, by: string | undefined, reason: string): Promise<void> {
  const c = p89(world);
  if (by) assert.equal(c.login, by, `"${by}" isn't the operator signed in`);
  if (!p265(world).items.has(n)) {
    await inReview(world, n, n === "358" ? 57 : 100 + (Number(n) % 100));
    const pending = ctx(world).pendingSignOff;
    await lock(world, n, pending?.sha ?? "abc123", pending?.login ?? null);
    ctx(world).pendingSignOff = undefined;
  }
  // As an operator does it, from the item page's Controls. Whether it went through is for the Thens.
  await pressUnlock(world, n, reason);
}

Given(re(`item ([0-9]+) was unlocked from InReview(?: by "([^"]+)")? with the reason "([^"]*)"`), long, async function (n: string, by: string | undefined, reason: string) {
  await unlocked(this, n, by, reason);
});

// ---- the operator's control ----

async function pressUnlock(world: object, n: string, reason: string): Promise<void> {
  ctx(world).runBefore.set(n, (await openRunOf(world, n)).id);
  await press(world, KIND, n, reason);
}

When(re(`the operator presses "Unlock scenarios" on item ([0-9]+) with the reason "([^"]*)"`), long, async function (n: string, reason: string) {
  await pressUnlock(this, n, reason);
});

When(re(`"([^"]+)" asks the dashboard to unlock item ([0-9]+)'s scenarios with the reason "([^"]*)"`), long, async function (login: string, n: string, reason: string) {
  const c = p89(this);
  const r = await fetch(`${c.origin}/v1/overrides`, {
    method: "POST", headers: { ...headers(login), "content-type": "application/json" },
    body: JSON.stringify({ kind: KIND, itemId: idOf(this, n), reason }),
  });
  await r.text();
  c.status = r.status;
});

Then("the dashboard accepts the unlock", function () {
  const status = p89(this).status;
  assert.ok(status !== undefined && status >= 200 && status < 300, `the dashboard answered the unlock ${status}`);
});

// ---- the item page ----

/** The SPA's Run detail of item `n` as `login` sees it, from what the API answers them, kept as PBI 265 keeps a page. */
async function fetchItem(world: object, n: number | string, login: string): Promise<{ html: string; json: ItemData }> {
  const c = p89(world);
  assert.ok(c.dash, "the control plane isn't running");
  const read = `/v1/items/${idOf(world, n)}`;
  const b = c.dash.browsers.get(login);
  let r: { status: number; body: string };
  if (b) r = await viaBff(c.dash, b, "GET", `/bff${read}`);
  else {
    const got = await fetch(`${c.origin}${read}`, { headers: headers(login) });
    r = { status: got.status, body: await got.text() };
  }
  assert.equal(r.status, 200, `${read} answered ${r.status}: ${r.body.slice(0, 300)}`);
  const json = JSON.parse(r.body) as ItemData;
  return { html: await renderPage("item", json, { zone: "UTC" }), json };
}

async function openPage(world: object, n: number | string, login: string): Promise<void> {
  const { html, json } = await fetchItem(world, n, login);
  const m = p265(world);
  m.pages.set(String(n), html);
  m.page = html;
  ctx(world).answers.set(`${login}:${n}`, json);
}

When(re(`"([^"]+)", a viewer, opens item ([0-9]+)'s page`), long, async function (login: string, n: string) {
  await user(login, "viewer");
  await openPage(this, n, login);
});

const offered = (page: string, label: string) => buttons(controls(page), label).length > 0;

function pageOf(world: object, n: string): string {
  const p = p265(world).pages.get(n);
  assert.ok(p, `item ${n}'s page wasn't opened`);
  return p;
}

Then(re(`item ([0-9]+)'s page offers "([^"]+)"`), function (n: string, label: string) {
  const page = pageOf(this, n);
  assert.ok(offered(page, label), `item ${n}'s page doesn't offer "${label}": ${text(parse(controls(page))) || "(no Controls)"}`);
});

Then(re(`item ([0-9]+)'s page doesn't offer "Unlock scenarios"`), function (n: string) {
  assert.ok(!offered(pageOf(this, n), CONTROL), `item ${n}'s page offers "${CONTROL}"`);
  // The API decides it for the operator, and says so.
  const answer = ctx(this).answers.get(`${p89(this).login}:${n}`);
  assert.ok(answer, `the operator didn't open item ${n}'s page`);
  assert.equal(answer.controls && (answer.controls as { unlockable?: unknown }).unlockable, false,
    `the API doesn't tell the operator item ${n} offers no "${CONTROL}": its controls are ${JSON.stringify(answer.controls)}`);
});

Then(re(`the page offers no "Unlock scenarios" control`), long, async function () {
  const page = p265(this).page;
  assert.ok(page, "no page was opened");
  assert.equal(buttons(page, CONTROL).length, 0, `the page offers "${CONTROL}"`);
  // It's the viewer's page that leaves it out: the operator's page of the same item offers it.
  const n = [...p265(this).pages.entries()].find(([, p]) => p === page)?.[0];
  assert.ok(n, "the page opened isn't an item's");
  const theirs = await fetchItem(this, n, p89(this).login!);
  assert.ok(offered(theirs.html, CONTROL), `the operator's page of item ${n} doesn't offer "${CONTROL}" either, so a viewer's page leaving it out says nothing`);
});

// ---- the run and the item ----

Then(re(`item ([0-9]+)'s open run has no lock`), long, async function (n: string) {
  const run = await openRunOf(this, n);
  assert.equal(run.features_lock_sha, null, `item ${n}'s open run is locked at commit "${run.features_lock_sha}"`);
});

Then(re(`item ([0-9]+)'s open run is (?:still )?locked at commit "([^"]+)"`), long, async function (n: string, sha: string) {
  const run = await openRunOf(this, n);
  assert.equal(run.features_lock_sha, sha, `item ${n}'s open run's lock`);
});

Then(re(`item ([0-9]+)'s open run's next stage is "([^"]+)"`), long, async function (n: string, stage: string) {
  assert.equal((await openRunOf(this, n)).next_stage, stage, `item ${n}'s open run's next stage`);
});

Then(re(`item ([0-9]+) is (?:still )?(?:in )?"([^"]+)"`), long, async function (n: string, state: string) {
  assert.equal(await stateOf(this, n), state, `item ${n}'s state`);
});

Then(re(`item ([0-9]+)'s open run is the same run as before the unlock`), long, async function (n: string) {
  const before = ctx(this).runBefore.get(n);
  assert.ok(before, `item ${n} was never unlocked`);
  // "Before the unlock" says the unlock happened: it's logged as the item's override.
  const unlocks = (await pool().query("select 1 from override where scope = 'item' and target_id = $1 and kind = $2", [idOf(this, n), KIND])).rowCount;
  assert.ok(unlocks, `item ${n}'s scenarios weren't unlocked`);
  assert.equal((await openRunOf(this, n)).id, before, `item ${n}'s open run is another run`);
});

Then(re(`item ([0-9]+)'s open run still works on the branch "([^"]+)"`), long, async function (n: string, branch: string) {
  assert.equal((await openRunOf(this, n)).branch, branch, `item ${n}'s open run's branch`);
});

Then(re(`the branch "([^"]+)" still stands at commit "([^"]+)"`), function (branch: string, sha: string) {
  assert.equal(branchLine(this, branch).at(-1), sha, `the head of "${branch}"`);
});

Then(re(`item ([0-9]+)'s open run still has PR ([0-9]+)`), long, async function (n: string, pr: string) {
  assert.equal((await openRunOf(this, n)).pr_number, Number(pr), `item ${n}'s open run's PR`);
});

async function prStillOpen(world: object, n: number): Promise<void> {
  const pr = host(world).prs.find((p) => p.number === n);
  assert.ok(pr, `the repo host has no PR ${n}`);
  assert.deepEqual({ open: pr.open, merged: pr.merged }, { open: true, merged: false }, `PR ${n}`);
}

Then(re(`item ([0-9]+)'s open run records no sign-off`), long, async function (n: string) {
  const run = await openRunOf(this, n);
  assert.deepEqual({ by: run.signed_off_by, at: run.signed_off_at }, { by: null, at: null }, `item ${n}'s open run records a sign-off`);
});

Then(re(`item ([0-9]+)'s open run records the sign-off by "([^"]+)"`), long, async function (n: string, login: string) {
  assert.equal((await openRunOf(this, n)).signed_off_by, await userId(login), `who item ${n}'s open run records signed off`);
});

// ---- questions ----

Then(re(`item ([0-9]+) has no open question`), long, async function (n: string) {
  const r = await pool().query<{ body: string }>("select body from question where item_id = $1 and answer is null and closed_at is null", [idOf(this, n)]);
  assert.deepEqual(r.rows.map((q) => q.body), [], `item ${n} still has an open question`);
});

async function questionNamed(world: object, body: string): Promise<{ answer: string | null; closed_at: Date | null; closed_note: string | null }> {
  const ids = [...p265(world).items.values()].map((i) => i.id);
  const r = await pool().query("select answer, closed_at, closed_note from question where item_id = any($1) and body = $2", [ids, body]);
  assert.equal(r.rows.length, 1, `there are ${r.rows.length} questions "${body}"`);
  return r.rows[0];
}

const UNLOCKED = /\bunlock(?:ed|ing)?\b/i;

Then(re(`the question "([^"]+)" carries a note that the scenarios were unlocked`), long, async function (body: string) {
  const q = await questionNamed(this, body);
  assert.ok(q.closed_note && UNLOCKED.test(q.closed_note) && /scenarios/i.test(q.closed_note),
    `the question's note doesn't say the scenarios were unlocked: ${JSON.stringify(q.closed_note)}`);
});

Then(re(`the question "([^"]+)" carries no note about an unlock`), long, async function (body: string) {
  const q = await questionNamed(this, body);
  assert.ok(!q.closed_note || !UNLOCKED.test(q.closed_note), `the question's note speaks of an unlock: ${q.closed_note}`);
});

Then(re(`the question "([^"]+)" still has the answer "([^"]*)"`), long, async function (body: string, answer: string) {
  const q = await questionNamed(this, body);
  assert.equal(q.answer, answer, `the question "${body}"'s answer`);
});

// ---- sign-off ----

Given(re(`item ([0-9]+) waits for sign-off on scenarios at "([^"]+)"`), long, async function (n: string, sha: string) {
  if (ctx(this).stepType === "Outcome") {
    assert.equal(await stateOf(this, n), "SignOff", `item ${n}'s state`);
    const open = (await pool().query("select 1 from question where item_id = $1 and kind = 'sign_off' and answer is null and closed_at is null", [idOf(this, n)])).rowCount;
    assert.ok(open, `item ${n} has no open sign-off question`);
    assert.equal((await openRunOf(this, n)).scenarios_sha, sha, `the scenarios item ${n} waits for sign-off on`);
    return;
  }
  const id = await asking(this, n, "sign_off", [anHourAgo(this)], "Sign off the scenarios");
  await onBranch(this, n);
  commitOnBranch(this, n, sha);
  await pool().query("update run set scenarios_sha = $2, features_lock_sha = null, locked_files = $3 where item_id = $1", [id, sha, [FEATURE(n)]]);
  await pool().query("update run_file set sha = $2, path = $3, text = $4 where run_id = (select id from run where item_id = $1)", [id, sha, FEATURE(n), SCENARIOS]);
});

/**
 * The specify stage as a cell runs it for item `n`: the scheduler starts the cell, which commits the rewritten
 * scenarios at `sha` and reports them for sign-off, and the worker posts the question. No specify cell, no more.
 */
export async function runSpecify(world: object, n: string, sha: string): Promise<void> {
  const c = p89(world);
  const x = ctx(world);
  const it = itemOf(world, n);
  x.commentsBefore.set(n, (await c.fake!.comments(it.ext)).length);
  x.notRun.delete(n);
  await tickOnce(world);
  const cell = [...x.started].reverse().find((e) => e.ITEM_ID === it.id);
  if (!cell || cell.RESUME_FROM !== "specify") {
    x.notRun.set(n, cell ? `the cell started for item ${n} runs "${cell.RESUME_FROM}"` : `no cell started for item ${n}; it is ${await stateOf(world, n)}`);
    return;
  }
  commitOnBranch(world, n, sha, REWRITTEN);
  const r = await fetch(`${c.origin}/internal/cells/${cell.RUN_ID}/transition`, {
    method: "POST", headers: { authorization: `Bearer ${cell.RUN_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ event: "scenarios_written", question: { kind: "sign_off", body: "Sign off the rewritten scenarios" }, lockedFiles: [FEATURE(n)], scenariosSha: sha }),
  });
  const said = await r.text();
  assert.equal(r.status, 200, `the cell API answered the scenarios ${r.status}: ${said.slice(0, 300)}`);
  await worker(world);
}

When(re(`the cell runs the "specify" stage for item ([0-9]+) and commits new scenarios at "([^"]+)"`), long, async function (n: string, sha: string) {
  await runSpecify(this, n, sha);
});

Given(re(`the cell has run the "specify" stage for item ([0-9]+), which waits for sign-off on scenarios at "([^"]+)"`), long, async function (n: string, sha: string) {
  await runSpecify(this, n, sha);
});

Then(re(`item ([0-9]+)'s issue gets a comment asking the Product Owner to sign off the scenarios`), long, async function (n: string) {
  const all = await p89(this).fake!.comments(itemOf(this, n).ext);
  const fresh = all.slice(ctx(this).commentsBefore.get(n) ?? 0);
  assert.ok(fresh.some((b) => /sign[- ]?off/i.test(b) && /scenarios/i.test(b) && /\/approve/.test(b)),
    `item ${n}'s issue got no comment asking for sign-off: ${fresh.join(" | ") || "none"}${ctx(this).notRun.has(n) ? ` (${ctx(this).notRun.get(n)})` : ""}`);
});

async function commentOn(world: object, login: string, body: string, n: number): Promise<void> {
  const c = p89(world);
  const it = itemOf(world, String(n));
  await applyComment(
    { pool: pool(), adapter: c.fake!.adapter, sourceId: c.sourceId!, repoHost: c.host! },
    { externalId: it.ext, repo: REPO, login, body, commentId: `c-${login}-${Date.now()}` },
    new Date(),
  );
  await worker(world);
}

Then(re(`"([^"]+)" gets a reply saying only the Product Owner can sign off`), long, async function (login: string) {
  const all = (await Promise.all([...p265(this).items.values()].map((i) => p89(this).fake!.comments(i.ext)))).flat();
  const replies = all.filter((b) => b.startsWith(`@${login} `));
  assert.ok(replies.some((b) => /only (?:a|the) product owner can sign off/i.test(b)), `"${login}" got no reply saying only the Product Owner can sign off: ${replies.join(" | ") || "none"}`);
});

// ---- cells ----

function cellsFor(world: object, n: string): Record<string, string>[] {
  const id = itemOf(world, n).id;
  return ctx(world).started.filter((e) => e.ITEM_ID === id);
}

Then(re(`a cell runs the "([^"]+)" stage for item ([0-9]+)`), function (stage: string, n: string) {
  const cells = cellsFor(this, n);
  assert.ok(cells.at(-1)?.RESUME_FROM === stage,
    `no cell runs the "${stage}" stage for item ${n}: the cells started run ${JSON.stringify(cells.map((e) => e.RESUME_FROM))}`);
});

Then(re(`no cell runs the "red" stage(?: or any later stage)? for item ([0-9]+)`), function (n: string) {
  const past = cellsFor(this, n).map((e) => e.RESUME_FROM).filter((s) => PAST_SIGN_OFF.includes(s));
  assert.deepEqual(past, [], `cells ran stages past sign-off for item ${n}`);
});

/** What the cell API tells the item's last cell, as GET context answers it. */
async function toldCell(world: object): Promise<Record<string, unknown>> {
  const cell = ctx(world).started.at(-1);
  assert.ok(cell, "no cell started");
  const r = await fetch(`${p89(world).origin}/internal/cells/${cell.RUN_ID}/context`, { headers: { authorization: `Bearer ${cell.RUN_TOKEN}` } });
  const said = await r.text();
  assert.equal(r.status, 200, `the cell API answered the cell's context ${r.status}: ${said.slice(0, 300)}`);
  return JSON.parse(said);
}

Then(re(`that cell starts from commit "([^"]+)" of the branch "([^"]+)"`), long, async function (sha: string, branch: string) {
  const told = await toldCell(this);
  assert.equal(told.branch, branch, "the branch the cell is told to work on");
  assert.equal(branchLine(this, branch).at(-1), sha, `the head of "${branch}"`);
  assert.equal(told.lockSha, null, `the cell is told to hold the feature files at the lock commit "${told.lockSha}", not the branch as it stands`);
});

Then(re(`that cell is told no feature file is locked`), long, async function () {
  const told = await toldCell(this);
  assert.equal(told.lockSha, null, "the cell is told a lock commit");
  assert.deepEqual(told.lockedFiles, [], "the cell is told feature files are locked");
});

// ---- overrides ----

type OverrideRow = { id: string; reason: string; created_by_login: string | null; created_at: Date; cleared_at: Date | null };

async function unlocksOf(world: object, n: string): Promise<OverrideRow[]> {
  return (await pool().query<OverrideRow>(
    `select o.id, o.reason, u.github_login as created_by_login, o.created_at, o.cleared_at
     from override o left join "user" u on u.id = o.created_by
     where o.scope = 'item' and o.target_id = $1 and o.kind = $2 order by o.created_at, o.id`,
    [idOf(world, n), KIND],
  )).rows;
}

Then(re(`item ([0-9]+) has an "Unlock scenarios" override`), long, async function (n: string) {
  const all = await unlocksOf(this, n);
  assert.ok(all.length > 0, `item ${n} has no "${CONTROL}" override`);
  const o = all.at(-1)!;
  // PBI 265's "the override records ..." Thens read the override from its context.
  p265(this).override = { id: o.id, reason: o.reason, created_by_login: o.created_by_login, cleared_at: o.cleared_at };
  ctx(this).overrideAt = o.created_at;
});

Then(re(`item ([0-9]+) has no "Unlock scenarios" override`), long, async function (n: string) {
  const all = await unlocksOf(this, n);
  assert.equal(all.length, 0, `item ${n} has ${all.length} "${CONTROL}" overrides`);
});

Then(re(`the override records it was set at "([^"]+)"`), function (iso: string) {
  const at = ctx(this).overrideAt;
  assert.ok(at, "no override was read");
  assert.equal(at.toISOString(), new Date(iso).toISOString(), "when the override was set");
});

Then(re(`item ([0-9]+)'s history shows an override event for "Unlock scenarios" by "([^"]+)"`), long, async function (n: string, login: string) {
  const r = await pool().query<{ actor_id: string; payload: Record<string, unknown> }>(
    "select actor_id, payload from event where item_id = $1 and kind = 'override' order by at", [idOf(this, n)]);
  const id = await userId(login);
  assert.ok(r.rows.some((e) => e.actor_id === id && e.payload.kind === KIND),
    `item ${n}'s history has no override event for "${CONTROL}" by "${login}": ${JSON.stringify(r.rows)}`);
});

// ---- Floor and Run detail ----

const BADGE = (badge: string) => new RegExp(`(?:^|[^\\w-])${badge}(?![\\w-])`);

Then(re(`item ([0-9]+)'s row shows no "([^"]+)" badge`), function (n: string, badge: string) {
  const id = idOf(this, n);
  const mine = ["Waiting on you", "Production Line"].flatMap((list) => rows(this, list)).filter((r) => r.id === id);
  assert.ok(mine.length > 0, `Floor shows no row for item ${n}`);
  for (const r of mine) assert.ok(!BADGE(badge).test(r.text), `item ${n}'s row shows the "${badge}" badge: ${r.text}`);
});

function runDetail(world: object) {
  const d = ctx369(world).runDetail;
  assert.ok(d, "Run detail wasn't opened");
  assert.equal(d.status, 200, `Run detail answered ${d.status}`);
  return parse(d.html);
}

Then(re(`Run detail shows the "([^"]+)" badge`), function (badge: string) {
  const root = runDetail(this);
  assert.ok(all(root).some((e) => text(e) === badge), `Run detail shows no "${badge}" badge`);
});

Then(re(`Run detail shows the "([^"]+)" override set by "([^"]+)" with the reason "([^"]*)"`), function (control: string, login: string, reason: string) {
  const lines = all(runDetail(this)).filter((e) => ["p", "li", "dd", "tr"].includes(e.tag)).map((e) => text(e));
  assert.ok(lines.some((t) => t.includes(control) && t.includes(login) && t.includes(reason)),
    `Run detail has no line naming the "${control}" override, "${login}" and "${reason}"`);
});
