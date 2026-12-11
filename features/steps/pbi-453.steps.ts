// Step definitions for features/pbi-453-item-page-retro-section.feature.
//
// Every scenario runs PBI 451's close path and Retro sweep, with PBI 452's filing sweep after it, against PBI 451's fake
// board and scripted Retro agent and PBI 452's fake repos. PBI 451's and PBI 452's steps are reused: the factory's own
// repo, the PBI and its records, the `retro` labels, the open and closed issues and what they cover, the improvements
// the Retro agent replies with, a repo refusing a filing, the close as Done and as Not Done, Human Review, handling the
// Retro a second time, a Retro waiting to be tried again, and the time coming to try the Retro, or its filing, again.
// PBI 89's control plane runs too, on the same test database, so PBI 265's operator "octo" signs in through the BFF.
// "The operator opens the item page of X" is PBI 265's fetchPage: the SPA's Run detail, /items/{id}, drawn from the
// API's GET /v1/items/{id} as the operator reads it through the BFF.
//
// The contract these steps read:
// - The item page's Retro section is the content after its "Retro" heading up to the next heading as high. The page
//   "has a Retro section" when it has that heading. The section says the Retro is pending when its text holds the word
//   "pending".
// - Once the Retro has run, the section has a "What went well" and a "What can be improved" heading, each lower than
//   "Retro", each followed by its entries. An entry is a list item or a table row. An improvement's entry shows its
//   text, its kind, its stage and its record. A Retro with no improvements says "Nothing to improve" under "What can
//   be improved". A pending Retro shows no entry under either heading, or neither heading.
// - Each PBI the Retro filed or commented on is a link, an <a>, in the section whose href is the issue's address,
//   https://github.com/<repo>/issues/<N> (src/core/links.ts's issueUrl). The link's text, or the text of the list
//   item or table row that holds it, says "filed" when the Retro filed the PBI and "commented on" when it commented
//   on it. The link sits beside an improvement when the innermost list item or table row holding the link shows the
//   improvement's text. Each PBI is linked once, so the section's links to issues count the PBIs it links to.
// - "The retro PBI filed in R" is the one issue the Retro filed in PBI 452's fake repo R.
// - "X is in progress at Green" is the item InProgress, with an open run whose next stage is green, as PBI 265 opens it.
// - "The Retro agent hasn't answered yet" is PBI 451's call left hanging, and "the Retro agent's first call fails" is
//   PBI 451's API error.
import { After, Before, Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { issueUrl } from "../../src/core/links.ts";
import { ctx as retroCtx, item, newSource } from "./pbi-451.steps.ts";
import { filedIn } from "./pbi-452.steps.ts";
import { ctx as p89, startControlPlane } from "./pbi-89.steps.ts";
import { fetchPage, openRun } from "./pbi-265.steps.ts";
import { all, parse, text, type El } from "./pbi-279.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const WELL = "What went well";
const BETTER = "What can be improved";

type Ctx = { page?: { title: string; html: string } };

function ctx(world: object): Ctx {
  const w = world as { pbi453?: Ctx };
  w.pbi453 ??= {};
  return w.pbi453;
}

const pool = () => need().pool;

Before({ tags: "@pbi-453 or @pbi-710", ...long }, async function () {
  const d = await testDb();
  assert.ok(d, "src/store/test-db.ts doesn't exist");
  // The control plane's own backlog source has a fixed address, so the database is cleared for it, as PBI 89's own
  // scenarios clear it. PBI 451's set-up may have run first, so its backlog source is made again after the clearing.
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set usage_paused_until = null");
  await newSource(this);
  await startControlPlane(this);
});

After({ tags: "@pbi-453 or @pbi-710", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- the PBI and the Retro agent ----

Given("{string} is in progress at Green", long, async function (title: string) {
  const id = item(this, title).id;
  await pool().query("update item set state = 'InProgress' where id = $1", [id]);
  await openRun(id, "green");
});

type Row = Record<string, string>;

function retroRows(wentWell: string, table: DataTable | null): Row[] {
  return [
    { section: WELL, text: wentWell },
    ...(table ? table.hashes().map((r) => ({ section: BETTER, ...r })) : []),
  ];
}

Given("the Retro agent replies with a Retro that went well in {string} and whose improvements are:", function (well: string, table: DataTable) {
  retroCtx(this).replies = [{ kind: "retro", rows: retroRows(well, table) }];
});

Given("the Retro agent replies with a Retro that went well in {string} and has no improvements", function (well: string) {
  // PBI 451's reply leaves out a section with no rows, and a Retro needs both keys, so this one is written out whole.
  retroCtx(this).replies = [{ kind: "text", text: JSON.stringify({ [WELL]: [{ text: well }], [BETTER]: [] }) }];
});

Given("the Retro agent hasn't answered yet", function () {
  const c = retroCtx(this);
  c.replies = [];
  c.every = { kind: "hang" };
});

Given("the Retro agent's first call fails", function () {
  retroCtx(this).replies[0] = { kind: "api" };
});

Given("the Retro agent's second call replies with a Retro whose improvements are:", function (table: DataTable) {
  retroCtx(this).replies[1] = { kind: "retro", rows: retroRows("Specify covered every criterion first time", table) };
});

// ---- the item page ----

When("the operator opens the item page of {string}", long, async function (title: string) {
  const login = p89(this).login;
  assert.ok(login, "no operator is signed in");
  ctx(this).page = { title, html: await fetchPage(this, `/items/${item(this, title).id}`, login) };
});

const level = (e: El) => (/^h([1-6])$/.exec(e.tag) ? Number(e.tag[1]) : 0);
const headingsIn = (e: El) => [e, ...all(e)].filter((x) => level(x) > 0);

/** What follows the heading reading `name` in `scope`, up to the next heading as high, or null with no such heading. */
function after(scope: El, name: string): El | null {
  const h = all(scope).find((e) => level(e) > 0 && text(e) === name);
  if (!h) return null;
  const lv = level(h);
  const inScope = new Set(all(scope));
  // The heading may sit alone in a wrapper, so it's the wrapper whose next siblings follow it.
  let at: El = h;
  while (at.parent && inScope.has(at.parent) && at.parent.children.filter((k) => typeof k !== "string" || k.trim()).at(-1) === at) at = at.parent;
  const siblings = at.parent ? at.parent.children : scope.children;
  const out: (El | string)[] = [];
  for (const k of siblings.slice(siblings.indexOf(at) + 1)) {
    if (typeof k !== "string" && headingsIn(k).some((x) => level(x) <= lv)) break;
    out.push(k);
  }
  return { tag: "#section", attrs: {}, children: out, parent: null };
}

function page(world: object): El {
  const p = ctx(world).page;
  assert.ok(p, "no item page was opened");
  return parse(p.html);
}

const headings = (root: El) => JSON.stringify(all(root).filter((e) => level(e) > 0).map(text));

/** The item page's Retro section. */
export function retro(world: object): El {
  const root = page(world);
  const s = after(root, "Retro");
  assert.ok(s, `the item page has no "Retro" heading: its headings are ${headings(root)}`);
  return s;
}

export const short = (e: El) => JSON.stringify(text(e).slice(0, 1200));

/** The part of the Retro section under its "What went well" or "What can be improved" heading. */
function under(world: object, name: string): El {
  const r = retro(world);
  const s = after(r, name);
  assert.ok(s, `the Retro section has no "${name}" heading: ${short(r)}`);
  return s;
}

/** The list items and table rows in `scope` that hold no other. */
function entries(scope: El): El[] {
  const hits = all(scope).filter((e) => e.tag === "li" || e.tag === "tr");
  return hits.filter((e) => !all(e).some((x) => hits.includes(x)));
}

function entryFor(scope: El, what: string, where: string): El {
  const hit = entries(scope).find((e) => text(e).includes(what));
  assert.ok(hit, `no entry under "${where}" shows "${what}": ${short(scope)}`);
  return hit;
}

const pending = (s: El) => /\bpending\b/i.test(text(s));

Then("the item page has a Retro section", function () {
  retro(this);
});

Then("the Retro section says the Retro is pending", function () {
  const s = retro(this);
  assert.ok(pending(s), `the Retro section doesn't say the Retro is pending: ${short(s)}`);
});

Then("the Retro section doesn't say the Retro is pending", function () {
  const s = retro(this);
  assert.ok(!pending(s), `the Retro section says the Retro is pending: ${short(s)}`);
});

Then("the Retro section shows {string} under {string}", function (what: string, name: string) {
  entryFor(under(this, name), what, name);
});

Then("the Retro section shows these under {string}:", function (name: string, table: DataTable) {
  const s = under(this, name);
  for (const row of table.hashes()) {
    const e = entryFor(s, row.text, name);
    for (const [col, want] of Object.entries(row)) {
      assert.ok(text(e).includes(want), `the entry for "${row.text}" doesn't show its ${col} "${want}": ${JSON.stringify(text(e))}`);
    }
  }
  const got = entries(s).length;
  assert.equal(got, table.hashes().length, `"${name}" has ${got} entries: ${short(s)}`);
});

Then("the Retro section says there is nothing to improve", function () {
  const s = retro(this);
  assert.ok(/\bnothing to improve\b/i.test(text(s)), `the Retro section doesn't say there is nothing to improve: ${short(s)}`);
});

Then("the Retro section shows nothing under {string} or {string}", function (a: string, b: string) {
  const r = retro(this);
  for (const name of [a, b]) {
    const s = after(r, name);
    if (s) assert.equal(entries(s).length, 0, `the Retro section shows entries under "${name}": ${short(s)}`);
  }
});

// ---- the links ----

const ISSUE = /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/;

/** The section's links to issues. */
function issueLinks(s: El): El[] {
  return all(s).filter((e) => e.tag === "a" && ISSUE.test(e.attrs.href ?? ""));
}

const linkList = (s: El) => JSON.stringify(issueLinks(s).map((a) => a.attrs.href));

/** The one link to issue `n` in `repo` in the Retro section, which says how the Retro dealt with it. */
function linkTo(world: object, repo: string, n: number, how: "filed" | "commented on"): El {
  const s = retro(world);
  const href = issueUrl(repo, String(n));
  const hits = issueLinks(s).filter((a) => a.attrs.href === href);
  assert.equal(hits.length, 1, `the Retro section links to ${href} ${hits.length} times; its links are ${linkList(s)}: ${short(s)}`);
  const [a] = hits;
  const holder = holderOf(a);
  const says = (t: string) => (how === "filed" ? /\bfiled\b/i.test(t) : /\bcommented on\b/i.test(t));
  assert.ok(says(text(a)) || (holder !== null && says(text(holder))),
    `the link to ${href} doesn't say "${how}": ${JSON.stringify(text(holder ?? a))}`);
  (world as { pbi453Link?: El }).pbi453Link = a;
  return a;
}

/** The innermost list item or table row holding `e`. */
function holderOf(e: El): El | null {
  for (let p = e.parent; p; p = p.parent) if (p.tag === "li" || p.tag === "tr") return p;
  return null;
}

function filedPbi(world: object, repo: string): number {
  const filed = filedIn(world, repo);
  assert.equal(filed.length, 1, `${filed.length} retro PBIs are filed in ${repo}`);
  return filed[0].number;
}

Then("the Retro section links to the retro PBI filed in {string}, as filed", function (repo: string) {
  linkTo(this, repo, filedPbi(this, repo), "filed");
});

Then("the Retro section links to issue {int} in {string}, as commented on", function (n: number, repo: string) {
  linkTo(this, repo, n, "commented on");
});

Then("that link sits beside {string}", function (what: string) {
  const a = (this as { pbi453Link?: El }).pbi453Link;
  assert.ok(a, "no link was named before");
  const holder = holderOf(a);
  assert.ok(holder, `the link to ${a.attrs.href} isn't in a list item or a table row`);
  assert.ok(text(holder).includes(what), `the link to ${a.attrs.href} sits beside ${JSON.stringify(text(holder))}, not "${what}"`);
});

Then("the Retro section doesn't link to issue {int} in {string}", function (n: number, repo: string) {
  const s = retro(this);
  const href = issueUrl(repo, String(n));
  assert.ok(!issueLinks(s).some((a) => a.attrs.href === href), `the Retro section links to ${href}: ${linkList(s)}`);
});

function linksInAll(world: object, n: number): void {
  const s = retro(world);
  const got = issueLinks(s).length;
  assert.equal(got, n, `the Retro section links to ${got} PBIs: ${linkList(s)}: ${short(s)}`);
}

Then("the Retro section links to {int} PBI in all", function (n: number) {
  linksInAll(this, n);
});

Then("the Retro section links to {int} PBIs in all", function (n: number) {
  linksInAll(this, n);
});

Then("the Retro section links to no PBI", function () {
  linksInAll(this, 0);
});
