// Step definitions for features/pbi-426-split-child-closed-as-completed-counts-done.feature. Every scenario runs on
// PBI 226's harness, itself PBI 225's: the real poller over Postgres on PBI 144's fake board, with PBI 10's fake backlog
// recording how each issue was closed. PBI 225's and PBI 226's Before hooks cover @pbi-426 too, and most steps are PBI
// 226's own. The ones here close a child as a duplicate, reopen one, read the parent's final stage and read the
// comment's line for each child.
// A child closed by hand is listed in the parent's comment on a line of its own, which names it by its title or issue
// link and says "closed by hand". A PR link is a link to `/pull/<n>` or a "PR #<n>".
import { DataTable, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as ctx144, polled, type Ctx as Ctx144 } from "./pbi-144.steps.ts";
import { parentId } from "./pbi-225.steps.ts";
import { child, doneComments, personCloses, row } from "./pbi-226.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const PR_LINK = /\/pull\/\d+|PR #\d+/;
const BY_HAND = /closed by hand/i;

/** The one comment on the parent saying its children are done. */
async function theComment(c: Ctx144): Promise<string> {
  const found = await doneComments(c);
  assert.equal(found.length, 1, `comments saying the children are done: ${found.length}`);
  return found[0];
}

/** The comment's lines that name child `title`, by its title or its issue. */
function linesOf(c: Ctx144, comment: string, title: string): string[] {
  const ext = child(c, title);
  const names = new RegExp(`/issues/${ext}(?!\\d)|#${ext}(?!\\d)`);
  return comment.split("\n").filter((l) => l.includes(title) || names.test(l));
}

function cites(pr: string): (l: string) => boolean {
  const re = new RegExp(`/pull/${pr}(?!\\d)|#${pr}(?!\\d)`);
  return (l) => re.test(l);
}

// ---- the children ----

Given("a person closed child {string} as a duplicate before it entered the factory", long, async function (title: string) {
  const c = ctx144(this);
  assert.equal(await row(this, child(c, title)), null, `the factory holds child "${title}"`);
  await personCloses(this, title, "duplicate");
});

Given("a person has reopened child {string}", async function (title: string) {
  const c = ctx144(this);
  await c.fake.reopen(child(c, title));
  const fi = await c.fake.adapter.getItem(child(c, title));
  assert.ok(fi && !fi.closed, `child "${title}" is still closed`);
});

Given("a person has reopened child {string} and closed it as completed", async function (title: string) {
  const c = ctx144(this);
  await c.fake.reopen(child(c, title));
  await personCloses(this, title, "completed");
});

Given("child {string} is open on GitHub", async function (title: string) {
  const c = ctx144(this);
  const fi = await c.fake.adapter.getItem(child(c, title));
  assert.ok(fi, `child "${title}" is gone`);
  assert.equal(fi.closed, false, `child "${title}" is closed`);
});

Given("the factory recorded no PR for child {string}", long, async function (title: string) {
  const c = ctx144(this);
  const r = await row(this, child(c, title));
  assert.ok(r, `the factory doesn't hold child "${title}"`);
  const prs = await need().pool.query("select 1 from run where item_id = $1 and pr_number is not null", [r.id]);
  assert.equal(prs.rowCount, 0, `the factory recorded a PR for child "${title}"`);
});

// ---- the parent ----

Then("the parent's final stage is Done, not Partially Done", long, async function () {
  const id = await parentId(this);
  const r = await need().pool.query<{ final_stage: string | null }>("select final_stage from item where id = $1", [id]);
  assert.equal(r.rows[0]?.final_stage, "Done");
});

// ---- the comment ----

Then("that comment lists each child with how it closed:", async function (table: DataTable) {
  const c = ctx144(this);
  polled(c);
  const comment = await theComment(c);
  const rows = table.hashes();
  for (const r of rows) {
    const mine = linesOf(c, comment, r.child);
    assert.ok(mine.length > 0, `the comment doesn't list child "${r.child}":\n${comment}`);
    const pr = /^PR (\d+)$/.exec(r["closed by"]);
    if (pr) {
      assert.ok(mine.some(cites(pr[1])), `no line pairs child "${r.child}" with PR ${pr[1]}:\n${comment}`);
      assert.ok(!mine.some((l) => BY_HAND.test(l)), `child "${r.child}" is listed as closed by hand:\n${comment}`);
    } else {
      assert.equal(r["closed by"], "closed by hand", `unknown "closed by": ${r["closed by"]}`);
      assert.ok(mine.some((l) => BY_HAND.test(l)), `child "${r.child}" isn't listed as closed by hand:\n${comment}`);
      assert.ok(!mine.some((l) => PR_LINK.test(l)), `child "${r.child}" is given a PR link:\n${comment}`);
    }
  }
});

Then("that comment lists child {string} as closed by hand", async function (title: string) {
  const c = ctx144(this);
  const comment = await theComment(c);
  assert.ok(linesOf(c, comment, title).some((l) => BY_HAND.test(l)), `child "${title}" isn't listed as closed by hand:\n${comment}`);
});

Then("that comment gives no PR link for child {string}", async function (title: string) {
  const c = ctx144(this);
  const comment = await theComment(c);
  assert.ok(!linesOf(c, comment, title).some((l) => PR_LINK.test(l)), `child "${title}" is given a PR link:\n${comment}`);
});

Then("that comment gives no PR link", async function () {
  const comment = await theComment(ctx144(this));
  assert.ok(!PR_LINK.test(comment), `the comment gives a PR link:\n${comment}`);
});

Then("that comment doesn't say child {string} closed as Not Done", async function (title: string) {
  const c = ctx144(this);
  const comment = await theComment(c);
  assert.ok(!linesOf(c, comment, title).some((l) => /Not Done/i.test(l)), `the comment says child "${title}" closed as Not Done:\n${comment}`);
});

Then("that comment doesn't say the parent is Partially Done", async function () {
  const comment = await theComment(ctx144(this));
  assert.ok(!/Partially Done/i.test(comment), `the comment says the parent is Partially Done:\n${comment}`);
});
