// Step definitions for features/pbi-473-floor-watch-reports-failed-items.feature.
//
// "The watch makes its digest" calls digest from .claude/skills/watch-floor/watch-floor.mjs on a fake FloorData
// (web/src/api.ts) the scenario builds: Floor's Failed list is FloorData.failed, rows of FailedRow whose `event` is
// why the item failed, and an empty list is the one Floor renders as "No item has failed.".
//
// The digest line is parts joined by " | ", each "<name>: <entries>". The `failed:` part is the one that starts with
// "failed: ". Its entries begin at each "#N", so an entry runs from an item's "#N" to the next item's, and a Then
// that asks what the part says of an item reads that item's entry: its "#N", its item id and its reason.
//
// "A copy of the watch whose digest ..." writes a copy of watch-floor.mjs to a temporary directory, with its digest
// wrapped so it gets the Failed list wrong in the way the scenario names, and "the copy's self-test runs" runs the
// copy with --selftest. The wrap renames the copy's `export function digest(` and puts a digest of the same name in
// front of it, so the copy's selftest checks the wrong digest. "The self-test fails" expects a non-zero exit.
//
// The skill's instructions are .claude/skills/watch-floor/SKILL.md. "Where they describe the digest line" is its
// section "## 1.", and "the table of what to do for each line" is the table in its section "## 2.".
import { After, Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SKILL_DIR = join(process.cwd(), ".claude", "skills", "watch-floor");
const WATCH = join(SKILL_DIR, "watch-floor.mjs");
const SKILL_MD = join(SKILL_DIR, "SKILL.md");

type Row = Record<string, unknown>;
type Floor = Record<string, unknown> & { waitingOnYou: Row[]; productionLine: Row[]; failed: Row[] };
type Ctx = {
  floor: Floor;
  first?: string;
  line?: string;
  copyDir?: string;
  selftest?: { status: number | null; out: string };
  skill?: string;
};

function emptyFloor(): Floor {
  return {
    waitingOnYou: [], productionLine: [], productionMore: 0, failed: [], waitingCount: 0, capacity: 4, factory: [], keys: {},
    baseFails: [], mainBreaks: [], restart: null, cellImage: null, canOperate: true, claudeToken: null,
  };
}

function ctx(world: object): Ctx {
  const w = world as { pbi473?: Ctx };
  w.pbi473 ??= { floor: emptyFloor() };
  return w.pbi473;
}

After({ tags: "@pbi-473" }, function () {
  const c = ctx(this);
  if (c.copyDir) rmSync(c.copyDir, { recursive: true, force: true });
});

const fakeId = (n: string | number) => `${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const named = (n: string | number, id: string) => ({ id, external_id: String(n), repo: "o/r", title: `item ${n}`, partOf: null });

function addFailed(world: object, n: string | number, id: string, event: string): void {
  ctx(world).floor.failed.push({ ...named(n, id), failed_at: "2026-12-01T12:00:00Z", event });
}

async function makeDigest(world: object): Promise<string> {
  const { digest } = (await import(pathToFileURL(WATCH).href)) as { digest: (floor: unknown, config?: unknown, now?: number) => string };
  const at = "2026-12-09T12:00:00Z";
  return digest(ctx(world).floor, { runtime: [], env: [], canOperate: true, at }, Date.parse(at));
}

function line(world: object): string {
  const l = ctx(world).line;
  assert.ok(l !== undefined, "the watch made no digest");
  return l;
}

function parts(l: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of l.split(" | ")) {
    const i = p.indexOf(": ");
    if (i > 0) m.set(p.slice(0, i), p.slice(i + 2));
  }
  return m;
}

function part(l: string, name: string): string | undefined {
  return parts(l).get(name);
}

/** The part's entries by item number, each from its "#N" to the next "#N", in the order they appear. */
function entries(text: string): { n: string; text: string }[] {
  const out: { n: string; text: string }[] = [];
  const re = /#(\d+)\b/g;
  const at: { n: string; i: number }[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) at.push({ n: m[1], i: m.index });
  at.forEach((a, k) => out.push({ n: a.n, text: text.slice(a.i, k + 1 < at.length ? at[k + 1].i : undefined) }));
  return out;
}

function failedPart(world: object): string {
  const l = line(world);
  const p = part(l, "failed");
  assert.ok(p !== undefined, `the digest has no \`failed:\` part: ${l}`);
  return p;
}

function failedEntry(world: object, n: string): string {
  const p = failedPart(world);
  const e = entries(p).filter((x) => x.n === n);
  assert.equal(e.length, 1, `the \`failed:\` part should name item ${n} once: failed: ${p}`);
  return e[0].text;
}

// ---- Floor ---------------------------------------------------------------------------------------------------------

Given(
  "Floor's Failed list holds item {int} with the item id {string}, failed after {string}",
  function (n: number, id: string, event: string) {
    addFailed(this, n, id, event);
  },
);

Given("Floor's Failed list holds, in this order:", function (table: DataTable) {
  for (const r of table.hashes()) addFailed(this, r["item"], r["item id"], r["failed after"]);
});

Given("Floor's Waiting on you list is empty", function () {
  ctx(this).floor.waitingOnYou = [];
});

Given(
  "Floor's Production Line holds item {int} InProgress in stage {string} and item {int} queued",
  function (a: number, stage: string, b: number) {
    ctx(this).floor.productionLine.push(
      { ...named(a, fakeId(a)), state: "InProgress", stage },
      { ...named(b, fakeId(b)), state: "Accepted", stage: null },
    );
  },
);

Given("Floor's Waiting on you list holds item {int} waiting on the owner's sign-off", function (n: number) {
  ctx(this).floor.waitingOnYou.push({ ...named(n, fakeId(n)), state: "SignOff", why: "sign-off", since: null });
});

Given(
  "Floor's Waiting on you list holds item {int} with the item id {string}, Failed because it failed on main",
  function (n: number, id: string) {
    ctx(this).floor.waitingOnYou.push({ ...named(n, id), state: "Failed", why: "failed-on-main", since: null, rechecked: null });
  },
);

Given("the watch has made its digest of Floor, with a `failed:` part naming item {int}", async function (_n: number) {
  // Records the digest; whether it named the item is the Then's to check, so a Given never fails on it.
  const c = ctx(this);
  c.first = await makeDigest(this);
  c.line = c.first;
});

When("the watch makes its digest of Floor", async function () {
  ctx(this).line = await makeDigest(this);
});

When("an operator re-queues item {int}, so Floor's Failed list says {string}", function (n: number, _says: string) {
  const c = ctx(this);
  c.floor.failed = c.floor.failed.filter((r) => r.external_id !== String(n));
  assert.equal(c.floor.failed.length, 0, "the scenario's Failed list should be empty once the item is re-queued");
});

When("the watch makes its digest of Floor again", async function () {
  ctx(this).line = await makeDigest(this);
});

// ---- The digest ----------------------------------------------------------------------------------------------------

Then("the digest has a `failed:` part", function () {
  failedPart(this);
});

Then(
  "the `failed:` part names item {int} as {string} with the item id {string} and the reason {string}",
  function (n: number, shown: string, id: string, reason: string) {
    const e = failedEntry(this, String(n));
    assert.ok(e.startsWith(shown), `item ${n}'s entry should show it as "${shown}": ${e}`);
    assert.ok(e.includes(id), `item ${n}'s entry should hold its item id ${id}: ${e}`);
    assert.match(e, new RegExp(`\\b${reason}\\b`), `item ${n}'s entry should say it failed after ${reason}: ${e}`);
  },
);

Then(
  "the `failed:` part names item {int} with the item id {string} and the reason {string}",
  function (n: number, id: string, reason: string) {
    const e = failedEntry(this, String(n));
    assert.ok(e.includes(id), `item ${n}'s entry should hold its item id ${id}: ${e}`);
    assert.match(e, new RegExp(`\\b${reason}\\b`), `item ${n}'s entry should say it failed after ${reason}: ${e}`);
  },
);

Then("the `failed:` part names item {int} with the reason {string}", function (n: number, reason: string) {
  const e = failedEntry(this, String(n));
  assert.match(e, new RegExp(`\\b${reason}\\b`), `item ${n}'s entry should say it failed after ${reason}: ${e}`);
});

Then("the `failed:` part names items {int}, {int} and {int}, in that order, and no others", function (a: number, b: number, c: number) {
  const p = failedPart(this);
  assert.deepEqual(entries(p).map((e) => e.n), [a, b, c].map(String), `the \`failed:\` part: ${p}`);
});

Then("the `failed:` part names item {int}, and no others", function (n: number) {
  const p = failedPart(this);
  assert.deepEqual(entries(p).map((e) => e.n), [String(n)], `the \`failed:\` part: ${p}`);
});

Then(
  "the digest still names item {int} under `in flight`, item {int} under `next up` and item {int} under `waiting`",
  function (a: number, b: number, w: number) {
    const l = line(this);
    const has = (name: string, n: number) => entries(part(l, name) ?? "").some((e) => e.n === String(n));
    assert.ok(has("in flight", a), `item ${a} should be under \`in flight\`: ${l}`);
    assert.ok(has("next up", b), `item ${b} should be under \`next up\`: ${l}`);
    assert.ok(has("waiting", w), `item ${w} should be under \`waiting\`: ${l}`);
  },
);

Then("the new digest has no `failed:` part", function () {
  const c = ctx(this);
  // The part leaves the line: the earlier digest had it, naming the item the operator re-queued, and this one hasn't.
  assert.ok(c.first !== undefined, "the watch made no earlier digest");
  const before = part(c.first, "failed");
  assert.ok(before !== undefined && entries(before).some((e) => e.n === "482"), `the earlier digest should have had a \`failed:\` part naming item 482: ${c.first}`);
  const l = line(this);
  assert.equal(part(l, "failed"), undefined, `the new digest should have no \`failed:\` part: ${l}`);
  assert.ok(!/(^| \| )failed:/.test(l), `the new digest should have no \`failed:\` part: ${l}`);
});

Then("the new digest doesn't name item {int}", function (n: number) {
  const l = line(this);
  assert.ok(!new RegExp(`#${n}\\b`).test(l), `the new digest should not name #${n}: ${l}`);
});

Then("the digest names item {int} under `waiting` as Failed with the item id {string}", function (n: number, id: string) {
  const l = line(this);
  const e = entries(part(l, "waiting") ?? "").filter((x) => x.n === String(n));
  assert.equal(e.length, 1, `item ${n} should be under \`waiting\` once: ${l}`);
  assert.match(e[0].text, /\bFailed\b/, `item ${n}'s \`waiting\` entry should say Failed: ${e[0].text}`);
  assert.ok(e[0].text.includes(id), `item ${n}'s \`waiting\` entry should hold its item id ${id}: ${e[0].text}`);
});

Then("the digest doesn't name item {int} under `waiting`", function (n: number) {
  const l = line(this);
  assert.ok(!entries(part(l, "waiting") ?? "").some((e) => e.n === String(n)), `item ${n} shouldn't be under \`waiting\`: ${l}`);
});

// ---- The self-test -------------------------------------------------------------------------------------------------

/** Writes a copy of the watch whose digest is `wrap` around the real one, `real`, and records its directory. */
function copyWith(world: object, wrap: string): void {
  const src = readFileSync(WATCH, "utf8");
  const head = "export function digest(";
  assert.equal(src.split(head).length, 2, `watch-floor.mjs should declare \`${head}\` once`);
  const dir = mkdtempSync(join(tmpdir(), "pbi-473-"));
  ctx(world).copyDir = dir;
  const copy = src.replace(head, `export function digest(floor, ...rest) {\n${wrap}\n}\nfunction realDigest(`);
  writeFileSync(join(dir, "watch-floor.mjs"), copy);
}

const DROP = (event: string) =>
  `  return realDigest({ ...floor, failed: (floor.failed ?? []).filter((r) => r.event !== ${JSON.stringify(event)}) }, ...rest);`;

Given("a copy of the watch whose digest leaves out every Failed item that failed after {string}", function (event: string) {
  copyWith(this, DROP(event));
});

Given("a copy of the watch whose digest prints {string} when Floor's Failed list is empty", function (text: string) {
  copyWith(this, [
    "  const out = realDigest(floor, ...rest);",
    `  return Array.isArray(floor.failed) && floor.failed.length === 0 ? out + " | " + ${JSON.stringify(text)} : out;`,
  ].join("\n"));
});

Given("a copy of the watch whose digest names each Failed item without why it failed", function () {
  copyWith(this, [
    "  const out = realDigest(floor, ...rest);",
    "  const events = [...new Set((floor.failed ?? []).map((r) => r.event).filter(Boolean))];",
    "  return out.split(' | ').map((p) => !p.startsWith('failed: ') ? p",
    "    : events.reduce((s, e) => s.split(e).join(''), p)).join(' | ');",
  ].join("\n"));
});

When("the copy's self-test runs", function () {
  const c = ctx(this);
  assert.ok(c.copyDir, "no copy of the watch was written");
  const r = spawnSync(process.execPath, [join(c.copyDir, "watch-floor.mjs"), "--selftest"], { cwd: c.copyDir, encoding: "utf8", timeout: 60_000 });
  c.selftest = { status: r.status, out: `${r.stdout}${r.stderr}` };
});

Then("the self-test fails", function () {
  const s = ctx(this).selftest;
  assert.ok(s, "the copy's self-test didn't run");
  assert.notEqual(s.status, 0, `the copy's self-test should fail, but it passed:\n${s.out}`);
});

// ---- SKILL.md ------------------------------------------------------------------------------------------------------

When("the watch-floor skill's instructions are read", function () {
  ctx(this).skill = readFileSync(SKILL_MD, "utf8");
});

function section(world: object, n: number): string {
  const s = ctx(world).skill;
  assert.ok(s !== undefined, "the skill's instructions weren't read");
  const m = new RegExp(`^## ${n}\\..*?(?=^## |(?![\\s\\S]))`, "ms").exec(s);
  assert.ok(m, `SKILL.md has no section "## ${n}."`);
  return m[0];
}

/** The sentences of section 1, outside its code blocks, that speak of the `failed:` part. */
function failedDescription(world: object): string {
  const prose = section(world, 1).replace(/```[\s\S]*?```/g, "");
  const said = prose.split(/(?<=[.!?])\s+|\n\n/).filter((x) => /`failed:?`/.test(x));
  return said.join(" ");
}

Then("where they describe the digest line, they describe a `failed:` part", function () {
  const d = failedDescription(this);
  assert.ok(d.length > 0, "SKILL.md's section 1, where it describes the digest line, says nothing of a `failed:` part");
});

Then(
  "that description says the part names each item in Floor's Failed list with its number, its item id and why it failed",
  function () {
    const d = failedDescription(this);
    assert.match(d, /\bFailed\b/, `the description should say the part lists Floor's Failed list: ${d}`);
    assert.match(d, /number|#N\b/i, `the description should say each item shows with its number: ${d}`);
    assert.match(d, /item id|item=/i, `the description should say each item shows with its item id: ${d}`);
    assert.match(d, /why|reason|retries_exhausted|dod_failed/i, `the description should say each item shows with why it failed: ${d}`);
  },
);

Then("that description says the part is left out when no item has failed", function () {
  const d = failedDescription(this);
  assert.match(d, /left out|leaves? (it|the part|`failed:?`) out|omit|absent|no item has failed|none has failed/i,
    `the description should say the part is left out when no item has failed: ${d}`);
});

function failedRow(world: object): string {
  const rows = section(world, 2).split("\n").filter((l) => l.startsWith("|"));
  const r = rows.find((l) => /`failed:?`/.test(l.split("|")[1] ?? ""));
  assert.ok(r, "SKILL.md's action table has no row for an item newly in the `failed:` part");
  return r;
}

const doCell = (row: string) => row.split("|").slice(2).join("|");

Then("the table of what to do for each line has a row for an item newly in the `failed:` part", function () {
  const r = failedRow(this);
  assert.match(r.split("|")[1], /new/i, `the row should be for an item newly in the \`failed:\` part: ${r}`);
});

Then("that row says to report the item to the owner", function () {
  const d = doCell(failedRow(this));
  assert.match(d, /report/i, `the row should say to report the item: ${d}`);
  assert.match(d, /owner/i, `the row should say to report it to the owner: ${d}`);
});

Then("that row says the owner decides whether to re-queue it", function () {
  const d = doCell(failedRow(this));
  assert.match(d, /owner[^.]*decides?[^.]*re-?queue/i, `the row should say the owner decides whether to re-queue it: ${d}`);
});

Then("that row doesn't tell the watcher to re-queue the item itself", function () {
  const d = doCell(failedRow(this));
  const told = d.split(/(?<=[.!?])\s+/).filter((x) => /re-?queue/i.test(x) && !/owner/i.test(x));
  assert.deepEqual(told, [], `the row should leave the re-queue to the owner: ${d}`);
});
