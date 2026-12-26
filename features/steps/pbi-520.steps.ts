// Step definitions for features/pbi-520-short-board-read-withdraws-nothing.feature. They run the factory's own GitHub
// board adapter, githubBacklog, against PBI 470's stand-in for GitHub, through PBI 12's poll harness. The stand-in
// serves the board 100 items a page. A step here shapes the next board reads: every item but one, the first N items, or
// the first page alone with no next page. It answers a direct read of an issue from the issue itself, whether the
// issue is on the board or a person took it off, and it keeps each issue's comments and closes.
//
// "The last poll's board read held all N items" runs a real poll over the whole board, so whatever the poller keeps
// of its last read, it keeps from a read that held every item. That poll isn't one the scenario's Thens count.
//
// PBI 470's, PBI 395's, PBI 226's, PBI 228's, PBI 12's, PBI 255's and PBI 261's steps that these scenarios share look
// at this board when the scenario runs under @pbi-520: holding an item or a child, reading a parent's state, the item's
// PR and the item's history.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { format } from "node:util";
import { SPLIT_CLOSED_HEADING, SPLIT_DONE_HEADING } from "../../src/gate/split-done.ts";
import { keepSplitChildren } from "../../src/store/splits.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { poll, polled } from "./pbi-12.steps.ts";
import { edit, hold, issue, PAGE, row, standIn, standUp, type Board, type Issue } from "./pbi-470.steps.ts";

const START = Date.parse("2026-11-01T00:00:00Z");
/** A board read that holds fewer than this share of the last read's items is short (PBI 520). */
const SHORT = 0.9;

type Ctx = {
  /** How many items the last poll's board read held, as the Background set it up. */
  lastRead?: number;
  /** Each PR open when the poll started, by number. */
  openAtStart: number[];
  /** What the poll wrote to console.error and console.warn. */
  logs: string[];
  restore?: () => void;
};

const pool = () => need().pool;

function ctx(world: object): Ctx {
  const w = world as { pbi520?: Ctx };
  w.pbi520 ??= { openAtStart: [], logs: [] };
  return w.pbi520;
}

/** Whether this scenario is one of PBI 520's, standing on its stand-in board. Other features' shared steps ask. */
export function pbi520(world: object): boolean {
  return (world as { pbi520?: Ctx }).pbi520 !== undefined && standIn(world) !== undefined;
}

export function boardOf(world: object): Board {
  const b = standIn(world);
  assert.ok(b, "no board was stood up");
  return b;
}

/** "#43 Payment receipts" is issue 43, titled "Payment receipts". "131" is issue 131. */
export function named(text: string): { ext: string; title?: string } {
  const m = /^#?(\d+)(?: (.+))?$/.exec(text.trim());
  assert.ok(m, `"${text}" names no issue`);
  return { ext: m[1], ...(m[2] ? { title: m[2] } : {}) };
}

/** The list `"#41 Card payments", "#42 Bank transfers" and "#43 Payment receipts"`, each named. */
function namedList(text: string): { ext: string; title?: string }[] {
  return [...text.matchAll(/"([^"]+)"/g)].map((m) => named(m[1]));
}

/** A poll the scenario expects to fail ends with its error for a Then. Any other failure fails the step reading it. */
export function settled(b: Board): void {
  if (b.c.failureExpected && b.c.error !== undefined) return;
  polled(b.c);
}

function pageOf(b: Board, ext: string): number {
  const at = b.issues.findIndex((i) => i.ext === ext);
  assert.ok(at >= 0, `issue ${ext} isn't on the board`);
  return Math.floor(at / PAGE) + 1;
}

async function stateOf(b: Board, ext: string): Promise<string> {
  return (await row(b, ext)).state;
}

// PBI 583's scenarios stand on the same board, with the same hooks.
Before({ tags: "@pbi-520 or @pbi-583", ...long }, async function () {
  await onStandIn(this);
});

/**
 * Clears the factory's items and readies a scenario to stand on PBI 470's stand-in board as PBI 520's do, so their
 * shared steps look at that board, and keeps what the poll writes to its log. PBI 579's scenarios start here too.
 */
export async function onStandIn(world: object): Promise<void> {
  const d = await testDb();
  if (d) await d.pool.query('truncate item, event, backlog_source, repo, "user", override cascade');
  const c = ctx(world);
  // A poll reports an issue it couldn't read in its log, so the scenario reads what the poll wrote there.
  const error = console.error;
  const warn = console.warn;
  console.error = (...args: unknown[]) => {
    c.logs.push(format(...args));
    error.apply(console, args);
  };
  console.warn = (...args: unknown[]) => {
    c.logs.push(format(...args));
    warn.apply(console, args);
  };
  c.restore = () => {
    console.error = error;
    console.warn = warn;
  };
}

/** Puts back the log onStandIn kept. */
export function offStandIn(world: object): void {
  ctx(world).restore?.();
}

/** What the poll wrote to its log since the scenario started. */
export function logged(world: object): string[] {
  return ctx(world).logs;
}

/** Whether `line` is the poll's report that it couldn't read issue `ext`. */
export function failedRead(line: string, ext: string): boolean {
  return new RegExp(`\\b${ext}\\b`).test(line) && /read/i.test(line);
}

After({ tags: "@pbi-520 or @pbi-583" }, function () {
  offStandIn(this);
});

// ---- the board ----

Given("the board {string} project {int} holds {int} items, each labelled {string}, so GitHub serves it in {int} page(s)", long, async function (login: string, number: number, count: number, label: string, pages: number) {
  const c = ctx(this);
  // PBI 583's Background stands up a board that a scenario may stand up again, larger, before it holds any item or
  // shapes any read. The new board takes the old one's place, and its own last read replaces the old one's.
  const old = standIn(this);
  if (old) {
    assert.equal(old.held.size, 0, "the scenario holds items on the board it stands up again");
    assert.equal(old.reads.length, 0, "the scenario shaped a read of the board it stands up again");
    delete (this as { pbi470?: Board }).pbi470;
    c.lastRead = undefined;
  }
  const b = await standUp(this, login, number, count);
  assert.equal(Math.ceil(b.issues.length / PAGE), pages, `${count} items don't make ${pages} pages of ${PAGE}`);
  for (const i of b.issues) assert.ok(i.labels.includes(label), `issue ${i.ext} isn't labelled "${label}"`);
  const before = b.c.beforePoll;
  b.c.beforePoll = async () => {
    await before?.();
    c.openAtStart = b.c.host!.prs.filter((p) => p.open).map((p) => p.number);
  };
});

Given("the last poll's board read held all {int} items", long, async function (count: number) {
  const b = boardOf(this);
  assert.equal(b.issues.length, count, `the board holds ${b.issues.length} items`);
  assert.equal(b.reads.length, 0, "a step shaped the board read before the last poll");
  await poll(b.c);
  polled(b.c);
  ctx(this).lastRead = count;
  // That poll isn't one of the scenario's, and the cursor stays just past the board's items, so the scenario's polls
  // list only an issue someone changed.
  b.c.polls = 0;
  await pool().query("update backlog_source set cursor = $2 where id = $1", [b.c.sourceId, new Date(START + 1).toISOString()]);
});

/** The next `reads` board reads hold what `shape` keeps of the board. A read short of the last one is meant to fail. */
export function shapeReads(world: object, reads: number, shape: (all: Issue[]) => Issue[]): void {
  const b = boardOf(world);
  const { lastRead } = ctx(world);
  assert.ok(lastRead !== undefined, "no step said what the last poll's board read held");
  for (let k = 0; k < reads; k++) b.reads.push(shape);
  const held = shape(b.issues).length;
  // The poll's error is for the Thens to read, so "When the poller runs once" doesn't stop on it.
  // A read shaped after a short one leaves that one's poll still meant to fail (PBI 583).
  b.c.failureExpected = b.c.failureExpected === true || held < SHORT * lastRead;
}

export function except(exts: string[]): (all: Issue[]) => Issue[] {
  return (all) => all.filter((i) => !exts.includes(i.ext));
}

Given("GitHub answers the next board read with every item except {string}", function (text: string) {
  const { ext } = named(text);
  issue(boardOf(this), ext);
  shapeReads(this, 1, except([ext]));
});

Given("GitHub answers each of the next {int} board reads with every item except {string}", function (reads: number, text: string) {
  const { ext } = named(text);
  issue(boardOf(this), ext);
  shapeReads(this, reads, except([ext]));
});

function firstOf(world: object, count: number, left: string[]): void {
  const b = boardOf(world);
  const exts = left.map((t) => named(t).ext);
  for (const ext of exts) issue(b, ext);
  assert.ok(except(exts)(b.issues).length >= count, `the board holds fewer than ${count} items besides ${left.join(" and ")}`);
  shapeReads(world, 1, (all) => except(exts)(all).slice(0, count));
}

Given("GitHub answers the next board read with {int} of the board's items, leaving out {string}", function (count: number, a: string) {
  firstOf(this, count, [a]);
});

Given("GitHub answers the next board read with {int} of the board's items, leaving out {string} and {string}", function (count: number, a: string, z: string) {
  firstOf(this, count, [a, z]);
});

Given("GitHub answers the next board read with the board's first page alone, as though it had no more", function () {
  const b = boardOf(this);
  assert.ok(b.issues.length > PAGE, "the board has one page");
  shapeReads(this, 1, (all) => all.slice(0, PAGE));
});

Given("GitHub fails the next read of issue {string}", function (text: string) {
  const b = boardOf(this);
  const { ext } = named(text);
  b.failReads.set(ext, (b.failReads.get(ext) ?? 0) + 1);
});

// ---- the issues ----

Given("issue {string} is open and carries the label {string}", function (text: string, label: string) {
  const i = issue(boardOf(this), named(text).ext);
  assert.equal(i.closed, false, `issue ${i.ext} is closed`);
  assert.ok(i.labels.includes(label), `issue ${i.ext} doesn't carry "${label}"`);
});

Given("issues {string}, {string}, {string} and {string} are open and carry the label {string}", function (a: string, b2: string, c2: string, d: string, label: string) {
  const b = boardOf(this);
  for (const text of [a, b2, c2, d]) {
    const i = issue(b, named(text).ext);
    assert.equal(i.closed, false, `issue ${i.ext} is closed`);
    assert.ok(i.labels.includes(label), `issue ${i.ext} doesn't carry "${label}"`);
  }
});

Given("a person has closed issue {string}", function (text: string) {
  const b = boardOf(this);
  const { ext } = named(text);
  issue(b, ext);
  edit(b, ext, (i) => { i.closed = true; });
});

When("a person closes issue {string} on the board", function (text: string) {
  const b = boardOf(this);
  edit(b, named(text).ext, (i) => { i.closed = true; });
});

Given("a person has removed the label {string} from issue {string}", function (label: string, text: string) {
  const b = boardOf(this);
  const { ext } = named(text);
  issue(b, ext);
  edit(b, ext, (i) => { i.labels = i.labels.filter((l) => l !== label); });
});

Given("a person has removed issue {string} from the board, leaving it open and labelled {string}", function (text: string, label: string) {
  const b = boardOf(this);
  const { ext } = named(text);
  const at = b.issues.findIndex((i) => i.ext === ext);
  assert.ok(at >= 0, `issue ${ext} isn't on the board`);
  const [gone] = b.issues.splice(at, 1);
  assert.ok(!gone.closed && gone.labels.includes(label), `issue ${ext} isn't open and labelled "${label}"`);
  b.offBoard.push(gone);
});

// ---- the items the factory holds ----

async function holdOn(world: object, text: string, state: string, page: number | null, pr: boolean): Promise<string> {
  const b = boardOf(world);
  const { ext, title } = named(text);
  const i = issue(b, ext);
  if (title) i.title = title;
  if (page !== null) assert.equal(pageOf(b, ext), page, `issue ${ext} isn't on page ${page}`);
  return hold(b, ext, state, pr ? { pr: true } : {});
}

Given("the factory holds item {string} on page {int} in state {string}", long, async function (text: string, page: number, state: string) {
  await holdOn(this, text, state, page, false);
});

Given("the factory holds item {string} on page {int} in state {string} with an open PR", long, async function (text: string, page: number, state: string) {
  await holdOn(this, text, state, page, true);
});

Given("the factory holds child {string} in state {string} with an open PR", long, async function (text: string, state: string) {
  await holdOn(this, text, state, null, true);
});

Given("the factory holds children {string} and {string} in state {string}", long, async function (a: string, z: string, state: string) {
  for (const text of [a, z]) await holdOn(this, text, state, null, false);
});

Given(/^the factory holds parent "([^"]+)"(?: on page (\d+))? in state "(\w+)", with children (.+?)(?: on page (\d+))? recorded$/, long, async function (parent: string, page: string | undefined, state: string, list: string, childPage: string | undefined) {
  const b = boardOf(this);
  const id = await holdOn(this, parent, state, page ? Number(page) : null, false);
  const children = namedList(list).map(({ ext, title }) => {
    const i = issue(b, ext);
    if (title) i.title = title;
    if (childPage) assert.equal(pageOf(b, ext), Number(childPage), `issue ${ext} isn't on page ${childPage}`);
    return { externalId: ext, title: i.title, url: `https://github.com/${i.repo}/issues/${ext}` };
  });
  assert.ok(children.length > 0, `no children in ${list}`);
  await keepSplitChildren(pool(), id, children);
});

/** PBI 226's "the factory holds child <c> in state <s>", on this board: a Given holds it, a Then reads its state. */
export async function childInState(world: object, text: string, state: string): Promise<void> {
  const b = boardOf(world);
  if (b.stepType === "Context") {
    await holdOn(world, text, state, null, false);
    return;
  }
  settled(b);
  assert.equal(await stateOf(b, named(text).ext), state, `child ${text}`);
}

/** PBI 228's "the factory holds parent <p> in state <s>", on this board. */
export async function parentInState(world: object, text: string, state: string): Promise<void> {
  const b = boardOf(world);
  settled(b);
  assert.equal(await stateOf(b, named(text).ext), state, `parent ${text}`);
}

Then("the factory holds parent {string} in state {string} as Partially Done", long, async function (text: string, state: string) {
  const b = boardOf(this);
  settled(b);
  const r = await pool().query<{ state: string; final_stage: string | null }>(
    "select state, final_stage from item where source_id = $1 and external_id = $2", [b.c.sourceId, named(text).ext],
  );
  assert.deepEqual(r.rows[0], { state, final_stage: "Partially Done" }, `parent ${text}`);
});

Then("the factory holds item {string} in a state other than {string}", long, async function (text: string, state: string) {
  const b = boardOf(this);
  settled(b);
  assert.notEqual(await stateOf(b, named(text).ext), state, `item ${text}`);
});

/** The item the scenario's "the item" means: the first it held. */
export function theItem(b: Board): { ext: string; id: string } {
  const first = [...b.held.entries()][0];
  assert.ok(first, "the factory holds no item");
  return { ext: first[0], id: first[1] };
}

/** PBI 261's "the item's history shows no move <event>", on this board. */
export async function noMove(world: object, event: string): Promise<void> {
  const b = boardOf(world);
  settled(b);
  const r = await pool().query<{ from: string; to: string; event: string }>(
    `select payload->>'from' as from, payload->>'to' as to, payload->>'event' as event from event
     where item_id = $1 and kind in ('transition', 'override') order by at, id`,
    [theItem(b).id],
  );
  assert.deepEqual(r.rows.filter((m) => m.event === event), [], `item ${theItem(b).ext}'s moves: ${JSON.stringify(r.rows)}`);
}

// ---- PRs and issues ----

/** The PR of the first item the scenario held with one. */
export function itemPr(b: Board) {
  for (const ext of b.held.keys()) {
    const found = b.c.host!.prs.find((p) => p.branch === `factory/pbi-${ext}-r1`);
    if (found) return found;
  }
  assert.fail("no item the factory holds has a PR");
}

/** PBI 12's "the item's PR is closed", on this board. */
export function itemPrClosed(world: object): void {
  const b = boardOf(world);
  settled(b);
  assert.equal(itemPr(b).open, false, `PR ${itemPr(b).number} is open`);
}

Then("the item's PR is still open", function () {
  const b = boardOf(this);
  settled(b);
  assert.equal(itemPr(b).open, true, `PR ${itemPr(b).number} was closed`);
});

Then("no PR was closed during the poll", function () {
  const b = boardOf(this);
  settled(b);
  const open = new Set(b.c.host!.prs.filter((p) => p.open).map((p) => p.number));
  const closed = ctx(this).openAtStart.filter((n) => !open.has(n));
  assert.deepEqual(closed, [], `the poll closed PRs ${closed.join(", ")}`);
});

Then("no issue was closed during the poll", function () {
  const b = boardOf(this);
  settled(b);
  assert.deepEqual(b.closedIssues, [], `the poll closed issues ${b.closedIssues.join(", ")}`);
});

Then("issue {string} is still open", function (text: string) {
  const b = boardOf(this);
  settled(b);
  const i = issue(b, named(text).ext);
  assert.equal(i.closed, false, `issue ${i.ext} was closed`);
});

Then("issue {string} has no comment saying every child of its split is closed", function (text: string) {
  const b = boardOf(this);
  settled(b);
  const said = (b.comments.get(named(text).ext) ?? []).filter((body) => body.includes(SPLIT_CLOSED_HEADING) || body.includes(SPLIT_DONE_HEADING));
  assert.deepEqual(said, [], `issue ${text} has the comment`);
});

Then("issue {string} has a comment saying child {string} closed as Not Done", function (text: string, childText: string) {
  const b = boardOf(this);
  settled(b);
  const { title } = named(childText);
  assert.ok(title, `"${childText}" has no title`);
  const lines = (b.comments.get(named(text).ext) ?? []).flatMap((body) => body.split("\n"));
  assert.ok(lines.some((l) => l.includes(`[${title}]`) && l.includes("closed as Not Done")),
    `no comment on issue ${text} says "${title}" closed as Not Done: ${JSON.stringify(b.comments.get(named(text).ext) ?? [])}`);
});

Then("the poll read issue {string} directly", function (text: string) {
  const b = boardOf(this);
  settled(b);
  const i = [...b.issues, ...b.offBoard].find((x) => x.ext === named(text).ext);
  assert.ok(i, `there's no issue ${text}`);
  const name = `${i.repo}#${i.ext}`;
  assert.ok(b.issueReads.includes(name), `the poll read ${b.issueReads.join(", ") || "no issue"} directly, not ${name}`);
});

Then("the poll reports that it couldn't read issue {string}", function (text: string) {
  const b = boardOf(this);
  settled(b);
  const { ext } = named(text);
  const lines = ctx(this).logs;
  assert.ok(lines.some((l) => failedRead(l, ext)),
    `the poll reported nothing about reading issue ${ext}: ${JSON.stringify(lines.map((l) => l.split("\n")[0]))}`);
});

// ---- the poll's outcome ----

function saysCounts(e: unknown, held: number, last: number): void {
  assert.ok(e !== undefined, "the poll didn't fail");
  const message = String((e as { message?: unknown }).message ?? e);
  assert.match(message, new RegExp(`\\b${held}\\b`), `the error doesn't name the read's ${held} items: ${message}`);
  assert.match(message, new RegExp(`\\b${last}\\b`), `the error doesn't name the last read's ${last} items: ${message}`);
}

Then("the poll fails with an error that says the board read held {int} items where the last read held {int}", function (held: number, last: number) {
  saysCounts(boardOf(this).c.error, held, last);
});

Then("the first poll failed with an error that says the board read held {int} items where the last read held {int}", function (held: number, last: number) {
  saysCounts(boardOf(this).earlierError, held, last);
});

Then(/^the (?:second )?poll ended without an error$/, function () {
  const b = boardOf(this);
  polled(b.c);
});

Then("the second poll read every page of the board", function () {
  const b = boardOf(this);
  polled(b.c);
  const pages = Math.ceil(b.issues.length / PAGE);
  const asked = [...b.asks.entries()].sort(([x], [y]) => x - y).map(([p, n]) => `page ${p}: ${n}`).join(", ") || "none";
  for (let p = 1; p <= pages; p++) assert.ok((b.asks.get(p) ?? 0) >= 1, `the poll asked for the board's pages ${asked}, of ${pages}`);
});
