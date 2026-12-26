// Step definitions for features/pbi-394-rerun-never-starts-goes-to-address.feature.
//
// The scenarios are PBI 235's: the real poller over the test database, on PBI 12's harness and its fake repo host, with
// item 482 held in InReview with PR 57, and CI by commit and by check from PBI 292's rules. PBI 233's "the check ...
// passes when it is re-run on ..." and "... is still running on its first n reads after it is re-run ..." say what a
// re-run check reports, and its "the factory re-ran the check ... n times" counts the re-runs the fake repo host
// recorded on the commit. On top of those, these steps add:
//
// - The clock. Each scenario has a fake clock, made at the real time the scenario starts, and every poll hands it to
//   pollOnce as `clock`. It moves only when a step moves it.
// - The re-run deadline. Its length is `RERUN_DEADLINE_MS` of src/watcher/ci-head.ts, counted from the `requested_at`
//   of the run's re-run of the commit in `ci_rerun`. "The re-run deadline passes" moves the clock to 1 second past it,
//   and "the clock moves to 1 minute before the re-run deadline" moves it to 1 minute before it.
// - When each check finished. Every finished check on a commit finished 10 minutes before the scenario's clock was
//   made, so before any re-run was asked for. A re-run check that passes finishes 1 second after the re-run was asked
//   for, on whichever of the real clock and the scenario's clock reads later. One still running reads as running on the
//   polls after the re-run until it has been read as often as the scenario says, and then passes.
// - "GitHub accepts a re-run ... but never starts it": the fake repo host takes the re-run, and the check goes on
//   showing its old failed run, at its old URL and with its old finish time, however often it is read.
// - "The open-pr stage of item <n>'s run re-ran the check ... on ...": the run's `ci_rerun` row for the commit, asked for
//   at the scenario clock's time, and GitHub's record of that re-run in the fake repo host. "GitHub never started the
//   re-run" leaves the check showing its old failed run.
// - The log is every line written to the console while the scenario runs. A line "says a re-run never showed for item
//   <n>" when it names the item's number as a word of its own, says "re-run" (or "rerun", "re-ran") and says "never".
//   "That log line" is the newest such line. It names a commit when it holds the commit's first 7 characters, and a
//   check when it names the check as a word of its own.
//
// Given and When only set up and record. Every assertion is in a Then, so missing behaviour shows as a failed Then.
import { After, Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { format } from "node:util";
import type { CiCheck } from "../../src/adapters/types.ts";
import { fakeClock, type FakeClock } from "../../src/clock.ts";
import { RERUN_DEADLINE_MS } from "../../src/watcher/ci-head.ts";
import { ctx as pbi12, polled } from "./pbi-12.steps.ts";
import { ctx as pbi292, namesWord } from "./pbi-292.steps.ts";
import { pbi420 } from "./pbi-420.steps.ts";
import { pbi1137 } from "./pbi-1137.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const REPO = "acme/widgets";
const OLD_RUN_MS = 10 * 60_000;

type Rule = { name: string; conclusion: CiCheck["conclusion"]; url: string; failingTests: string[] };
type Rerun233 = { then: "passed"; runningReads: number } | { then: "failed"; url: string; failingTests: string[] };

type Mine = {
  clock: FakeClock;
  /** When the scenario's clock was made, in ms. */
  start: number;
  /** The checks whose re-run GitHub accepts but never starts, as `<sha>#<check>`. */
  never: Set<string>;
  /** When each re-run was asked for, in ms, by `<sha>#<check>`. */
  rerunAt: Map<string, number>;
  /** The polls begun since each re-run was asked for, by `<sha>#<check>`. */
  pollsSince: Map<string, number>;
  installed: boolean;
  log: string[];
  restore: (() => void) | null;
};

function mine(world: object): Mine {
  const w = world as { pbi394?: Mine };
  if (!w.pbi394) {
    const start = Date.now();
    w.pbi394 = {
      clock: fakeClock(new Date(start)), start, never: new Set(), rerunAt: new Map(), pollsSince: new Map(), installed: false,
      log: [], restore: null,
    };
  }
  return w.pbi394;
}

const key = (sha: string, check: string) => `${sha}#${check}`;
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

Before({ tags: "@pbi-394 and @db", ...long }, async function () {
  const d = await testDb();
  if (d) await d.pool.query('truncate item, event, backlog_source, repo, webhook_delivery, "user" cascade');
});

Before({ tags: "@pbi-394" }, function () {
  const m = mine(this);
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of ["log", "info", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => {
      m.log.push(format(...args));
      originals[name](...args);
    };
  }
  m.restore = () => Object.assign(console, originals);
});

After({ tags: "@pbi-394" }, function () {
  mine(this).restore?.();
});

// ---- CI on the head, with re-runs that do or don't show ----

/** The checks on `sha` from PBI 292's rules, the last of each name winning, as GitHub shows them now. */
function checksNow(world: object, sha: string): CiCheck[] | null {
  const m = mine(world);
  const rules = (pbi292(world).rules as unknown as Map<string, Rule[]>).get(`sha:${sha}`);
  if (!rules) return null;
  const byName = new Map<string, Rule>();
  for (const r of rules) byName.set(r.name, r);
  const reruns233 = (world as { pbi233?: { reruns: Map<string, Map<string, Rerun233>> } }).pbi233?.reruns.get(sha);
  const oldAt = new Date(m.start - OLD_RUN_MS).toISOString();
  return [...byName.values()].map((r): CiCheck => {
    const base: CiCheck = { name: r.name, conclusion: r.conclusion, url: r.url, failingTests: [...r.failingTests] };
    if (r.conclusion !== "pending") base.completedAt = oldAt;
    const k = key(sha, r.name);
    const at = m.rerunAt.get(k);
    if (at === undefined || m.never.has(k)) return base;
    const rule = reruns233?.get(r.name);
    if (!rule) return base;
    if (rule.then === "failed") {
      return { name: r.name, conclusion: "failure", url: rule.url, failingTests: [...rule.failingTests], completedAt: new Date(at + 1000).toISOString() };
    }
    const url = `${r.url}/rerun`;
    if (rule.runningReads > 0 && (m.pollsSince.get(k) ?? 0) <= rule.runningReads) return { name: r.name, conclusion: "pending", url, failingTests: [] };
    return { name: r.name, conclusion: "success", url, failingTests: [], completedAt: new Date(at + 1000).toISOString() };
  });
}

const statusOf = (list: CiCheck[]) =>
  list.some((x) => x.conclusion === "failure") ? "failure" : list.some((x) => x.conclusion === "pending") ? "pending" : "success";

/** Puts the scenario's clock on every poll, counts the polls since each re-run, and has the fake host show re-runs as the scenario says. */
function install(world: object): void {
  const m = mine(world);
  if (m.installed) return;
  const c = pbi12(world);
  const host = c.host;
  if (!host) return;
  m.installed = true;
  c.deps = { ...c.deps, clock: m.clock };
  const before = c.beforePoll;
  c.beforePoll = async () => {
    await before?.();
    for (const [k, n] of m.pollsSince) m.pollsSince.set(k, n + 1);
  };
  const ours = (repo: string, sha: string) => repo === REPO && checksNow(world, sha) !== null;
  const prev = {
    checksOnSha: host.checksOnSha.bind(host), ciChecksOnSha: host.ciChecksOnSha.bind(host),
    failedChecksOnSha: host.failedChecksOnSha.bind(host), pendingChecksOnSha: host.pendingChecksOnSha.bind(host),
    rerunChecksOnSha: host.rerunChecksOnSha!.bind(host),
  };
  host.checksOnSha = async (repo, sha) => (ours(repo, sha) ? statusOf(checksNow(world, sha)!) : prev.checksOnSha(repo, sha));
  host.ciChecksOnSha = async (repo, sha) => (ours(repo, sha) ? checksNow(world, sha) : prev.ciChecksOnSha(repo, sha));
  host.failedChecksOnSha = async (repo, sha) => (ours(repo, sha)
    ? checksNow(world, sha)!.filter((x) => x.conclusion === "failure").map((x) => ({ name: x.name, url: x.url, log: null }))
    : prev.failedChecksOnSha(repo, sha));
  host.pendingChecksOnSha = async (repo, sha) => (ours(repo, sha)
    ? checksNow(world, sha)!.filter((x) => x.conclusion === "pending").map((x) => x.name)
    : prev.pendingChecksOnSha(repo, sha));
  host.rerunChecksOnSha = async (repo, sha, names) => {
    if (ours(repo, sha)) {
      const failed = checksNow(world, sha)!.filter((x) => x.conclusion === "failure").map((x) => x.name);
      const not = names.filter((n) => !failed.includes(n));
      if (not.length) throw new Error(`${not.join(", ")} didn't fail on ${sha}`);
      host.reruns.push({ key: `${repo}@${sha}`, checks: [...names] });
      const at = Math.max(Date.now(), m.clock.now().getTime());
      for (const n of names) {
        m.rerunAt.set(key(sha, n), at);
        m.pollsSince.set(key(sha, n), 0);
      }
      return { rerun: [...names], refused: [] };
    }
    return prev.rerunChecksOnSha(repo, sha, names);
  };
}

BeforeStep({ tags: "@pbi-394" }, function ({ pickleStep }) {
  if (pickleStep.text === "the poller runs once") install(this);
});

function neverStarts(world: object, checks: string[], sha: string): void {
  const m = mine(world);
  for (const x of checks) m.never.add(key(sha, x));
}

Given("GitHub accepts a re-run of the check {string} on {string} but never starts it", function (check: string, sha: string) {
  neverStarts(this, [check], sha);
});

Given("GitHub accepts a re-run of the checks {string} and {string} on {string} but never starts it", function (a: string, b: string, sha: string) {
  neverStarts(this, [a, b], sha);
});

Given("GitHub never started the re-run of the check {string} on {string}", function (check: string, sha: string) {
  neverStarts(this, [check], sha);
});

Given("the open-pr stage of item {int}'s run re-ran the check {string} on {string}", long, async function (ext: number, check: string, sha: string) {
  const m = mine(this);
  const c = pbi12(this);
  install(this);
  const at = m.clock.now();
  await need().pool.query(
    `insert into ci_rerun (run_id, sha, checks, requested_at)
     select r.id, $3, $4, $5 from run r join item i on i.id = r.item_id where i.source_id = $1 and i.external_id = $2 and r.ended_at is null`,
    [c.sourceId, String(ext), sha, [check], at],
  );
  c.host?.reruns.push({ key: `${REPO}@${sha}`, checks: [check] });
  m.rerunAt.set(key(sha, check), at.getTime());
  m.pollsSince.set(key(sha, check), 0);
});

// ---- the clock ----

/** When the run of item 482 asked for its re-run of the PR's head, or the clock's time when none was asked for. */
async function requestedAt(world: object): Promise<number> {
  const c = pbi12(world);
  const ext = c.extIds[0];
  const r = await need().pool.query<{ at: Date | null }>(
    `select max(x.requested_at) as at from ci_rerun x join run r on r.id = x.run_id join item i on i.id = r.item_id
     where i.source_id = $1 and i.external_id = $2`,
    [c.sourceId, ext],
  );
  return r.rows[0]?.at?.getTime() ?? mine(world).clock.now().getTime();
}

async function moveTo(world: object, at: number): Promise<void> {
  const clock = mine(world).clock;
  const ms = at - clock.now().getTime();
  if (ms > 0) await clock.advance(ms);
}

When("the re-run deadline passes", long, async function () {
  await moveTo(this, (await requestedAt(this)) + RERUN_DEADLINE_MS + 1000);
});

When("the clock moves to {int} minute(s) before the re-run deadline", long, async function (n: number) {
  await moveTo(this, (await requestedAt(this)) + RERUN_DEADLINE_MS - n * 60_000);
});

// ---- the log ----

const RERUN_WORD = /re-?r[ua]n/i;

function neverShowed(world: object, ext: number): string[] {
  polled(pbi12(world));
  return mine(world).log.filter((l) => namesWord(l, String(ext)) && RERUN_WORD.test(l) && /\bnever\b/i.test(l));
}

function thatLine(world: object): string {
  // PBI 420's scenarios share these words for the line the cell API logs about a refused re-run.
  if (pbi420.active(world)) return pbi420.thatLine(world);
  // #1137's scenarios share these words for the line the worker logs about a re-run whose first run named no test.
  if (pbi1137.active(world)) return pbi1137.thatLine(world);
  const ext = Number(pbi12(world).extIds[0]);
  const lines = neverShowed(world, ext);
  assert.ok(lines.length > 0, `no log line says a re-run never showed for item ${ext}`);
  return lines.at(-1)!;
}

Then("the log says a re-run never showed for item {int}", function (ext: number) {
  const lines = neverShowed(this, ext);
  assert.ok(lines.length > 0, `no log line says a re-run never showed for item ${ext}:\n${mine(this).log.join("\n")}`);
});

Then("the log doesn't say a re-run never showed for item {int}", function (ext: number) {
  const lines = neverShowed(this, ext);
  assert.deepEqual(lines, [], `the log says a re-run never showed for item ${ext}`);
});

Then("the log says exactly once that a re-run never showed for item {int}", function (ext: number) {
  const lines = neverShowed(this, ext);
  assert.equal(lines.length, 1, `${lines.length} log lines say a re-run never showed for item ${ext}:\n${lines.join("\n")}`);
});

Then("that log line names the commit {string}", function (sha: string) {
  const line = thatLine(this);
  assert.ok(line.includes(sha.slice(0, 7)), `the log line doesn't name the commit "${sha}": ${line}`);
});

Then("that log line names the check {string}", function (check: string) {
  const line = thatLine(this);
  assert.ok(namesWord(line, check), `the log line doesn't name the check "${check}": ${line}`);
});

Then(/^that log line names the checks (.+)$/, function (checks: string) {
  const line = thatLine(this);
  for (const check of quoted(checks)) assert.ok(namesWord(line, check), `the log line doesn't name the check "${check}": ${line}`);
});

Then("that log line doesn't name the check {string}", function (check: string) {
  const line = thatLine(this);
  assert.ok(!namesWord(line, check), `the log line names the check "${check}": ${line}`);
});
