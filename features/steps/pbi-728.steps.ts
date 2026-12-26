// Step definitions for features/pbi-728-floor-reads-ci-at-once.feature.
//
// These run PBI 89's control plane on PBI 4's test database, with a fake board and PBI 89's fake repo host, as PBI
// 515's @db scenarios do, and reuse PBI 515's CI steps ("the check X is still running on H"), its stage list and its
// WIP-slot step, PBI 89's "the scheduler ticks once", PBI 17's `item "A" is "InProgress"`, PBI 175's local factory
// and PBI 215's "opens the Floor", read through PBI 430's rows.
//
// The contract these steps set up, which the code reads:
// - An item that "waits on CI" on a commit H in a repo R is the item PBI 515's `ciWaits` reads: Queued, its open run
//   in R resuming at open-pr, its last open-pr attempt stopped, and its last transition a `ci_pending` one for H, its
//   `since` when the item began waiting, 5 minutes ago unless the scenario names when. R is "acme/shop" unless the
//   scenario names it. An item named by number is that issue on the board, as PBI 430's are.
// - "The factory works out which items wait on CI" calls `waitingOnCi` from src/store/ci-wait.ts with the pool, the
//   fake repo host and the real clock, and releases each read of CI the gate holds as it arrives, on setImmediate's
//   turns, until the answer comes. "Starts working out" calls it without releasing anything, and "has worked out" waits
//   for its answer once the scenario has released the reads. "It holds back" an item when the set it answers holds it.
// - The fake repo host is PBI 89's, the same object the API, the cell API and the scheduler hold, with each of its
//   methods wrapped in place: each call is counted, by method, repo and commit. The repo host's other methods answer
//   at once: the scheduler's claim and the Floor ask it other things, and this item is about the reads of CI.
// - CI on a commit is the fake's `checks`, `ciChecks` and `pendingChecks`: a check still running is pending, and a
//   commit with a failed check answers failure even while another runs, as GitHub's does.
// - #783: every scenario of #728's says the repo host holds every read of CI open until it is released, so `gate` is
//   set, and a read of CI, `checksOnSha` ("asked about CI") or `ciChecksOnSha` ("asked for the checks"), waits in
//   `gate.held` until a step releases it, with no delay and no timer. A read the scenario fails throws when released.
//   features/steps/pbi-783.steps.ts counts and releases them, and starts opening the Floor. The scheduler's tick, run
//   through PBI 89's `runTick`, releases each read as it arrives, as "works out" does. Without the gate a read of CI
//   answers at once, for the other features that reuse these steps. A nested run with PBI783_SERIAL set makes the reads of CI one at a time, each waiting
//   for the one before to be answered, as a Floor that reads one item at a time would ask them. One with PBI783_READS
//   set appends each read of CI the host answers to that file, one JSON line each. Its `timer` and `delayMs` are the
//   timers features/steps/ code armed between the read's release, or its arrival without the gate, and its answer, as
//   features/support/pbi-783-timers.ts records them, so a wrapper that waits on a timer before answering is caught.
import { appendFileSync } from "node:fs";
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { CiCheck } from "../../src/adapters/types.ts";
import { waitingOnCi } from "../../src/store/ci-wait.ts";
import { withTx } from "../../src/store/db.ts";
import { appendEvent } from "../../src/store/events.ts";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p175 } from "./pbi-175.steps.ts";
import { ctx as p265, itemOf, newItem } from "./pbi-265.steps.ts";
import { rowFor } from "./pbi-430.steps.ts";
import { armedSince, timerMark } from "../support/pbi-783-timers.ts";
import { BEFORE } from "./pbi-515-db.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const MIN = 60_000;
const SHOP = "acme/shop";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const WAITING_ON_CI = /waiting on CI/i;
const re = (s: string) => new RegExp(`^${s}$`);
const pool = () => need().pool;

type Call = { method: string; repo: string | null; sha: string | null };

/** #783: a read of CI the repo host holds open until a step releases it. */
export type Held = { method: string; repo: string | null; sha: string | null; release: () => void };

/** #783: the reads of CI the repo host holds, and how many of each kind it has released. */
export type Gate = {
  held: Held[];
  /** The most reads of each kind held at once since the last release. */
  peak: Map<string, number>;
  released: Map<string, number>;
  /** The reads of CI that fail when released, as `<method> <repo>@<sha>`. */
  fails: Set<string>;
};

type Ctx = {
  /** Each item set up waiting on CI, by name, with its commit, in the order set up. */
  items: Map<string, { repo: string; sha: string }>;
  /** The items the last group step set up, which "those commits" name. */
  those: string[];
  /** Every call made to the repo host since its methods were wrapped. */
  calls: Call[];
  wrapped: boolean;
  /** What `waitingOnCi` answered. */
  held?: Set<string>;
  /** The work "starts working out" began, and whether it has ended, which #783's steps wait on as they settle. */
  work?: { answer: Promise<Set<string>>; done: boolean };
  /** The other items of "N other items wait on CI". */
  others: string[];
  /** #783: set once the repo host holds every read of CI open until it is released. */
  gate?: Gate;
  /** #783: the last read of CI, under PBI783_SERIAL, which the next one waits for. */
  serial?: Promise<void>;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi728?: Ctx };
  w.pbi728 ??= { items: new Map(), those: [], calls: [], wrapped: false, others: [] };
  return w.pbi728;
}

export const CI_READS = new Set(["checksOnSha", "ciChecksOnSha"]);

/** #783: a read of CI the host answered, to the file PBI783_READS names. */
function recordRead(entry: { method: string; repo: string | null; sha: string | null; released: boolean; timer: boolean; delayMs: number }): void {
  const file = process.env.PBI783_READS;
  if (file) appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/** #783: a read of CI held in `g` until a step releases it. Resolves to the timer mark taken at its release. */
function heldRead(g: Gate, method: string, repo: string | null, sha: string | null): Promise<number> {
  return new Promise<number>((resolve) => {
    g.held.push({ method, repo, sha, release: () => resolve(timerMark()) });
    const now = g.held.filter((x) => x.method === method).length;
    g.peak.set(method, Math.max(g.peak.get(method) ?? 0, now));
  });
}

/** #783: releases every read `g` holds, counting each as released. */
export function releaseAll(g: Gate): void {
  const all = g.held.splice(0);
  g.peak.clear();
  for (const h of all) {
    g.released.set(h.method, (g.released.get(h.method) ?? 0) + 1);
    h.release();
  }
}

const SETTLE_TURNS = 200;
const turn = () => new Promise<void>((r) => setImmediate(r));

/** #783: waits for `work`, releasing each read of CI the gate holds as it arrives, on setImmediate's turns. */
async function releasingUntil<T>(world: object, work: Promise<T>): Promise<T> {
  const g = ctx(world).gate;
  if (!g) return work;
  let done = false;
  const settled = work.finally(() => {
    done = true;
  });
  settled.catch(() => undefined);
  while (!done) {
    releaseAll(g);
    await turn();
  }
  return settled;
}

/** PBI 89's fake repo host, with every method wrapped in place to count its calls and hold or fail the reads of CI. */
export function host(world: object) {
  const h = p89(world).host;
  assert.ok(h, "the control plane isn't running");
  const m = ctx(world);
  if (m.wrapped) return h;
  m.wrapped = true;
  const methods = h as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(methods)) {
    if (typeof value !== "function") continue;
    const fn = value as (...a: unknown[]) => Promise<unknown>;
    methods[key] = async (...args: unknown[]) => {
      const repo = typeof args[0] === "string" ? args[0] : null;
      const sha = typeof args[1] === "string" ? args[1] : null;
      m.calls.push({ method: key, repo, sha });
      if (!CI_READS.has(key)) return fn.apply(h, args);
      // Records the read with the timers step code armed since `mark`, just before it is answered.
      const answer = (mark: number, released: boolean) => {
        const armed = armedSince(mark);
        recordRead({ method: key, repo, sha, released, timer: armed.length > 0, delayMs: armed.reduce((sum, t) => sum + t.ms, 0) });
      };
      const read = async () => {
        const g = m.gate;
        if (g) {
          const mark = await heldRead(g, key, repo, sha);
          answer(mark, true);
          if (g.fails.has(`${key} ${repo}@${sha}`)) throw new Error(`the fake repo host fails ${key} on ${repo}@${sha}`);
          return fn.apply(h, args);
        }
        answer(timerMark(), false);
        return fn.apply(h, args);
      };
      if (!process.env.PBI783_SERIAL) return read();
      const before = m.serial ?? Promise.resolve();
      const answered = before.then(read);
      m.serial = answered.then(() => undefined, () => undefined);
      return answered;
    };
  }
  return h;
}

Before({ tags: "(@pbi-728 or @pbi-783) and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  const w = this as Record<string, unknown>;
  // PBI 515's CI steps set CI on this repo's commits.
  w.ciRepo = SHOP;
  // Items named by number are those issues on the board, as PBI 430's Floor reads them.
  w.extByName = true;
  // PBI 89's "the scheduler ticks once" keeps the WIP limit, so a free slot claims an item, and releases each read of
  // CI the gate holds as it arrives.
  p89(this).runTick = async (once) => {
    await releasingUntil(this, once());
  };
  p17(this).ticked = true;
});

After({ tags: "(@pbi-728 or @pbi-783) and @db", ...long }, async function () {
  // Work still waiting on a held read is let go, so the API and the pool can close.
  const g = ctx(this).gate;
  if (g) releaseAll(g);
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
  await p175(this).close?.();
});

// ---- items ----

export const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

/** The commit an item waits on when it waits on its own. */
export const ownSha = (name: string) => `c0de${/^\d+$/.test(name) ? name : Buffer.from(name).toString("hex")}`.padEnd(12, "0");

/** An item that waits on CI on `sha` in `repo`, from `since`, as `ciWaits` reads it. */
export async function waits(world: object, named: string | number, sha: string, repo = SHOP, since = ago(5)): Promise<string> {
  // Cucumber gives a `(\d+)` capture as a number, and items are named by string.
  const name = String(named);
  host(world);
  const h = p89(world).host!;
  for (const r of new Set([repo, "octo/repo"])) {
    await pool().query("insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do nothing", [`https://github.com/${r}`]);
    if (!h.heads.has(r)) h.heads.set(r, HEAD);
  }
  const id = await newItem(world, name, "Queued");
  await pool().query("update item set repo = $2 where id = $1", [id, repo]);
  const runId = (await pool().query<{ id: string }>(
    `insert into run (item_id, run_number, next_stage, config_sha, sop_version, scenarios_sha, repo_id)
     values ($1, 1, 'open-pr', 'pinned', 'default@1', 'scen', (select id from repo where url = $2)) returning id`,
    [id, `https://github.com/${repo}`],
  )).rows[0].id;
  for (const s of BEFORE["open-pr"]) {
    await pool().query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, $2, 1, 'passed')", [runId, s]);
  }
  await pool().query(
    "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message) values ($1, 'open-pr', 1, 'stopped', $2, $2, $3)",
    [runId, since, `CI on ${sha} was still running, so the claim ended.`],
  );
  await withTx(pool(), (c) => appendEvent(c, {
    actor: "agent", actorId: runId, itemId: id, kind: "transition", at: since,
    payload: { event: "ci_pending", from: "InProgress", to: "Queued", stageId: "open-pr", attempt: 1, sha, since: since.toISOString() },
  }));
  ctx(world).items.set(name, { repo, sha });
  return id;
}

export async function group(world: object, names: string[], sha: (name: string) => string, repo = SHOP): Promise<void> {
  for (const n of names) await waits(world, n, sha(n), repo);
  ctx(world).those = names;
}

export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
/** "701, 702 and 703" or "701 and 702" or "701" as the names they list. */
export const list = (s: string) => s.split(/, | and | or /).map((x) => x.trim());
/** Minutes from "5 minutes ago". */
export const minutesAgo = (s: string) => {
  const m = /^(\d+) minutes? ago$/.exec(s.trim());
  assert.ok(m, `"${s}" isn't a time ago`);
  return Number(m[1]);
};

Given(re(`(\\d+) items wait on CI, each on its own commit`), long, async function (n: string) {
  await group(this, range(701, 700 + Number(n)), ownSha);
});

Given(re(`items (\\d+) to (\\d+) each wait on CI on their own commit`), long, async function (a: string, b: string) {
  await group(this, range(Number(a), Number(b)), ownSha);
});

Given(re(`items ([0-9, and]+) (?:both|all) wait on CI on the commit "([^"]+)"`), long, async function (names: string, sha: string) {
  await group(this, list(names), () => sha);
});

Given(re(`items ([0-9, and]+) both wait on CI on the commit "([^"]+)" in the repo "([^"]+)"`), long, async function (names: string, sha: string, repo: string) {
  await group(this, list(names), () => sha, repo);
});

Given(re(`item (\\d+) waits on CI on the commit "([^"]+)"`), long, async function (n: string, sha: string) {
  await waits(this, n, sha);
});

Given(re(`item (\\d+) waits on CI on the commit "([^"]+)" in the repo "([^"]+)"`), long, async function (n: string, sha: string, repo: string) {
  // #1106's scenarios wait on CI read from their stand-in for GitHub, through `waitsOnCi`.
  const own = (this as { waitsOnCi?: (item: string, sha: string, repo: string) => void }).waitsOnCi;
  if (own) return own(String(n), sha, repo);
  await waits(this, n, sha, repo);
});

Given(re(`item (\\d+) waits on CI on the commit "([^"]+)", and began waiting (.+)`), long, async function (n: string, sha: string, when: string) {
  await waits(this, n, sha, SHOP, ago(minutesAgo(when)));
});

Given(re(`item "([^"]+)" waits on CI on the commit "([^"]+)", and is first in the claim order`), long, async function (name: string, sha: string) {
  await waits(this, name, sha);
  const ranks = [...p265(this).items.values()].map((it) => it.rank);
  assert.equal(itemOf(this, name).rank, Math.min(...ranks), `item "${name}" isn't first in the claim order`);
});

Given(re(`(\\d+) other items wait on CI, each on its own commit, and come after item "([^"]+)"`), long, async function (n: string, first: string) {
  const names = Array.from({ length: Number(n) }, (_, i) => `other ${i + 1}`);
  for (const name of names) {
    await waits(this, name, ownSha(name));
    assert.ok(itemOf(this, name).rank > itemOf(this, first).rank, `item "${name}" doesn't come after item "${first}"`);
  }
  ctx(this).others = names;
  ctx(this).those = [...ctx(this).items.keys()];
});

Given(re(`these items wait on CI:`), long, async function (table: { hashes(): Record<string, string>[] }) {
  for (const row of table.hashes()) {
    const n = row.item;
    const sha = ownSha(n);
    await waits(this, n, sha, SHOP, ago(minutesAgo(row["began waiting"])));
    ciIs(this, SHOP, sha, row["CI on its commit"]);
  }
});

Given(re(`no item waits on CI`), long, async function () {
  host(this);
  const n = (await pool().query<{ n: number }>("select count(*)::int as n from item where state = 'Queued'")).rows[0].n;
  assert.equal(n, 0, "items are Queued");
});

// ---- CI ----

/** Sets CI on `repo@sha` to these checks, answering as GitHub's does: failure if any failed, then pending, then the rest. */
export function setChecks(world: object, repo: string, sha: string, checks: { name: string; conclusion: CiCheck["conclusion"] }[]): void {
  const h = host(world);
  const key = `${repo}@${sha}`;
  if (checks.length === 0) {
    h.checks.delete(key);
    h.ciChecks.delete(key);
    h.pendingChecks.delete(key);
    return;
  }
  const url = "https://github.com/acme/shop/actions/runs/7280";
  h.ciChecks.set(key, checks.map((c) => ({ ...c, url, ...(c.conclusion === "pending" ? {} : { completedAt: new Date().toISOString() }) })));
  h.pendingChecks.set(key, checks.filter((c) => c.conclusion === "pending").map((c) => c.name));
  const has = (c: CiCheck["conclusion"]) => checks.some((x) => x.conclusion === c);
  h.checks.set(key, has("failure") ? "failure" : has("pending") ? "pending" : has("cancelled") ? "cancelled" : "success");
}

const CI: Record<string, { name: string; conclusion: CiCheck["conclusion"] }[]> = {
  'the check "ci" is still running': [{ name: "ci", conclusion: "pending" }],
  'the check "ci" passed': [{ name: "ci", conclusion: "success" }],
  'the check "ci" failed and no other check runs': [{ name: "ci", conclusion: "failure" }],
  'the check "lint" failed and the check "ci" still runs': [{ name: "lint", conclusion: "failure" }, { name: "ci", conclusion: "pending" }],
  "no checks yet": [],
  'the check "ci" was cancelled': [{ name: "ci", conclusion: "cancelled" }],
};

export function ciIs(world: object, repo: string, sha: string, phrase: string): void {
  const checks = CI[phrase.trim()];
  assert.ok(checks, `no CI result "${phrase}"`);
  setChecks(world, repo, sha, checks);
}

export const thoseCommits = (world: object) => {
  const m = ctx(world);
  assert.ok(m.those.length > 0, "no items were set up waiting on CI");
  return [...new Map(m.those.map((n) => m.items.get(n)!).map((x) => [`${x.repo}@${x.sha}`, x])).values()];
};
const allCommits = (world: object) => [...new Map([...ctx(world).items.values()].map((x) => [`${x.repo}@${x.sha}`, x])).values()];

Given(re(`the check "([^"]+)" is still running on each of those commits`), function (check: string) {
  for (const x of thoseCommits(this)) setChecks(this, x.repo, x.sha, [{ name: check, conclusion: "pending" }]);
});

Given(re(`the check "([^"]+)" is still running on every one of those commits`), function (check: string) {
  for (const x of allCommits(this)) setChecks(this, x.repo, x.sha, [{ name: check, conclusion: "pending" }]);
});

Given(re(`on each of those commits the check "([^"]+)" has failed and the check "([^"]+)" is still running`), function (failed: string, running: string) {
  for (const x of thoseCommits(this)) setChecks(this, x.repo, x.sha, [{ name: failed, conclusion: "failure" }, { name: running, conclusion: "pending" }]);
});

Given(re(`on "([^"]+)" the check "([^"]+)" has failed and the check "([^"]+)" is still running`), function (sha: string, failed: string, running: string) {
  setChecks(this, SHOP, sha, [{ name: failed, conclusion: "failure" }, { name: running, conclusion: "pending" }]);
});

Given(re(`the check "([^"]+)" is still running on "([^"]+)" in "([^"]+)"`), function (check: string, sha: string, repo: string) {
  setChecks(this, repo, sha, [{ name: check, conclusion: "pending" }]);
});

Given(re(`the check "([^"]+)" has passed on "([^"]+)" in "([^"]+)"`), function (check: string, sha: string, repo: string) {
  setChecks(this, repo, sha, [{ name: check, conclusion: "success" }]);
});

Given(re(`"([^"]+)" has no checks yet`), function (sha: string) {
  setChecks(this, SHOP, sha, []);
});

// ---- the repo host ----

const commitOf = (world: object, n: string | number) => {
  const x = ctx(world).items.get(String(n));
  assert.ok(x, `no item ${n} waits on CI`);
  return x;
};

function gate(world: object): Gate {
  const g = ctx(world).gate;
  assert.ok(g, "the repo host doesn't hold the reads of CI open");
  return g;
}

Given(re(`the repo host fails the read of the checks on item (\\d+)'s commit when it is released`), function (n: string) {
  const x = commitOf(this, n);
  gate(this).fails.add(`ciChecksOnSha ${x.repo}@${x.sha}`);
});

Given(re(`the repo host fails the read of CI on "([^"]+)" when it is released`), function (sha: string) {
  gate(this).fails.add(`checksOnSha ${SHOP}@${sha}`);
});

// ---- working it out ----

When(re(`the factory works out which items wait on CI`), long, async function () {
  const m = ctx(this);
  m.held = await releasingUntil(this, waitingOnCi(pool(), host(this), new Date()));
});

When(re(`the factory starts working out which items wait on CI`), long, function () {
  const m = ctx(this);
  const work = { answer: waitingOnCi(pool(), host(this), new Date()), done: false };
  work.answer.then(() => (work.done = true), () => (work.done = true));
  m.work = work;
});

Then(re(`the factory has worked out which items wait on CI`), long, async function () {
  const m = ctx(this);
  assert.ok(m.work, "the factory didn't start working out which items wait on CI");
  // A read still held won't be answered: once one has stayed held for SETTLE_TURNS turns, the step fails at once.
  for (let stuck = 0; !m.work.done && stuck < SETTLE_TURNS; ) {
    await turn();
    stuck = (m.gate?.held.length ?? 0) > 0 ? stuck + 1 : 0;
  }
  assert.ok(m.work.done, `the factory hasn't worked out which items wait on CI: the repo host still holds ${m.gate?.held.length ?? 0} reads`);
  m.held = await m.work.answer;
});

// ---- Thens ----

const nameOf = (world: object) => new Map([...p265(world).items].map(([n, it]) => [it.id, n]));

function heldNames(world: object): string[] {
  const held = ctx(world).held;
  assert.ok(held, "the factory didn't work out which items wait on CI");
  const names = nameOf(world);
  return [...held].map((id) => String(names.get(id) ?? id)).sort();
}

function holdsExactly(world: object, names: string[]): void {
  assert.deepEqual(heldNames(world), [...names].sort(), "it holds back other items");
}

function holdsNone(world: object, names: string[]): void {
  const got = heldNames(world);
  for (const n of names) assert.ok(!got.includes(n), `it holds back item ${n}`);
}

Then(re(`it holds back all (\\d+) items`), function (n: string) {
  const all = [...ctx(this).items.keys()];
  assert.equal(all.length, Number(n), `${all.length} items were set up`);
  holdsExactly(this, all);
});

Then(re(`it holds back exactly items? ([0-9, and]+)`), function (names: string) {
  holdsExactly(this, list(names));
});

Then(re(`it holds back exactly items (\\d+) to (\\d+)`), function (a: string, b: string) {
  holdsExactly(this, range(Number(a), Number(b)));
});

Then(re(`it holds back no item`), function () {
  holdsExactly(this, []);
});

Then(re(`it holds back the (\\d+) items other than item (\\d+)`), function (n: string, other: string) {
  const rest = [...ctx(this).items.keys()].filter((x) => x !== String(other));
  assert.equal(rest.length, Number(n), `${rest.length} other items were set up`);
  holdsExactly(this, rest);
});

Then(re(`it doesn't hold back items? ([0-9, or]+)`), function (names: string) {
  holdsNone(this, list(names));
});

const asked = (world: object, method: string, repo: string, sha: string) =>
  ctx(world).calls.filter((c) => c.method === method && c.repo === repo && c.sha === sha).length;

Then(re(`the repo host was asked about CI on "([^"]+)" once`), function (sha: string) {
  assert.equal(asked(this, "checksOnSha", SHOP, sha), 1, `the repo host was asked about CI on "${sha}" ${asked(this, "checksOnSha", SHOP, sha)} times`);
});

Then(re(`the repo host was asked about CI on "([^"]+)" in "([^"]+)" once`), function (sha: string, repo: string) {
  assert.equal(asked(this, "checksOnSha", repo, sha), 1, `the repo host was asked about CI on "${sha}" in "${repo}" ${asked(this, "checksOnSha", repo, sha)} times`);
});

Then(re(`the repo host was asked for the checks on "([^"]+)" once`), function (sha: string) {
  assert.equal(asked(this, "ciChecksOnSha", SHOP, sha), 1, `the repo host was asked for the checks on "${sha}" ${asked(this, "ciChecksOnSha", SHOP, sha)} times`);
});

const callList = (world: object) => ctx(world).calls.map((c) => `${c.method}(${[c.repo, c.sha].filter(Boolean).join(", ")})`).join("; ");

Then(re(`the repo host was asked (\\d+) requests in all`), function (n: string) {
  assert.equal(ctx(this).calls.length, Number(n), `the repo host was asked ${ctx(this).calls.length} requests: ${callList(this)}`);
});

Then(re(`the repo host was asked nothing`), function () {
  assert.equal(ctx(this).calls.length, 0, `the repo host was asked ${callList(this)}`);
});

Then(re(`each of the (\\d+) items' rows in "(Production Line)" says it is waiting on CI`), function (n: string, list: string) {
  const all = [...ctx(this).items.keys()];
  assert.equal(all.length, Number(n), `${all.length} items were set up`);
  for (const name of all) {
    const r = rowFor(this, list, name);
    assert.match(r.text, WAITING_ON_CI, `item ${name}'s row in "${list}" doesn't say it is waiting on CI: ${r.text}`);
  }
});

Then(re(`each of the (\\d+) other items is "([^"]+)"`), long, async function (n: string, state: string) {
  const others = ctx(this).others;
  assert.equal(others.length, Number(n), `${others.length} other items were set up`);
  for (const name of others) {
    const got = (await pool().query<{ state: string }>("select state from item where id = $1", [itemOf(this, name).id])).rows[0].state;
    assert.equal(got, state, `item "${name}" is ${got}`);
  }
});
