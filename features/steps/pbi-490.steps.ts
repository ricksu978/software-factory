// Step definitions for features/pbi-490-approval-over-change-request.feature.
//
// The real poller runs over PBI 4's shared database on PBI 12's harness: its fake board, its fake repo host and its
// InReview item with an open PR. PBI 130's steps set the repo's trusted bot and the allowlisted users, and PBI 258's
// steps add change requests, replies and resolutions on the fake, and read the "changes_requested" event's cause.
// A review is one of the fake PR's `reviews`. A thread comment "in a review" is a comment on the fake host's review
// comments, which the fake ties to the review by its author and submittedAt.
//
// Every review the scenarios add is dated 2026-12-04, from 08:50 on. PBI 12's run came back to InReview an hour before
// the test, so just before each poll the run's `reviews_seen_at` is moved back to BACK_AT, earlier that morning, and
// every review counts as one submitted since.
import { Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as pbi12 } from "./pbi-12.steps.ts";
import { cause, prComments } from "./pbi-258.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const BACK_AT = "2026-12-04T08:00:00Z";

Before({ tags: "@pbi-490 and @db", ...long }, async function () {
  const d = await testDb();
  if (d) await d.pool.query('truncate item, backlog_source, repo, "user" cascade');
  const c = pbi12(this);
  c.beforePoll = async () => {
    if (!c.sourceId) return;
    await need().pool.query(
      `update run set reviews_seen_at = $3 where ended_at is null and item_id in (select id from item where source_id = $1 and external_id = $2)`,
      [c.sourceId, c.extIds[0], BACK_AT],
    );
  };
});

function fakePr(world: object) {
  const c = pbi12(world);
  const p = c.host?.prs.find((x) => x.number === c.pr);
  assert.ok(p, "the item has no PR");
  return p;
}

function review(world: object, state: "approved" | "changes_requested" | "commented", login: string, body: string, at: string) {
  if (pbi12(world).host) fakePr(world).reviews.push({ state, submittedAt: at, author: login, body });
}

/** A thread `login` opens on the PR, its first comment in a review of `state` submitted at `at`. */
function openThread(world: object, state: "changes_requested" | "commented", login: string, body: string, at: string) {
  if (!pbi12(world).host) return;
  review(world, state, login, "", at);
  const all = prComments(world);
  all.push({ threadId: `pbi490-thread-${all.length + 1}`, path: "src/totals.ts", line: 20 + all.length, author: login, body, submittedAt: at });
}

Given("{string} approved the item's PR, in a review submitted at {string}", function (login: string, at: string) {
  review(this, "approved", login, "", at);
});

Given("{string} approved the item's PR with the summary {string}, in a review submitted at {string}", function (login: string, body: string, at: string) {
  review(this, "approved", login, body, at);
});

Given("{string} opened a thread of their own, {string}, on the item's PR, in a review submitted at {string}", function (login: string, body: string, at: string) {
  openThread(this, "commented", login, body, at);
});

Given("{string} opened a thread of their own, {string}, on the item's PR, in a review requesting changes submitted at {string}", function (login: string, body: string, at: string) {
  openThread(this, "changes_requested", login, body, at);
});

Then("the item's {string} event doesn't name a review by {string}", long, async function (event: string, login: string) {
  const x = await cause(this, event);
  assert.ok(!(x.kind === "review" && x.author?.toLowerCase() === login.toLowerCase()), `the cause is ${JSON.stringify(x)}`);
});
