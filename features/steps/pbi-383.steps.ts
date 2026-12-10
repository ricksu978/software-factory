// Step definitions for features/pbi-383-final-stage-list-in-claim-order.feature.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, set up
// as PBI 265's, PBI 320's, PBI 378's and PBI 514's scenarios set theirs up. Their items, priorities, final-stage items,
// "bug" labels, dependencies, answers, board order, issue creation times, polls, ticks, Move up and Production Line
// steps are reused.
//
// The contract these steps set up, which the code reads:
// - Floor's "Production Line" (PBI 430) holds the final-stage items among the factory's queued work, and lists the
//   items to claim in the order the claim takes them: by priority, then "bug" items, then answered items, then the
//   factory queue's order. Since PBI 434 it does: twoLists (src/http/floor-lists.ts) puts the claim's own list first, in
//   the claim's order, so these scenarios restate behaviour that already holds.
// - Floor and the SPA's Floor are one page: the SPA drawing the API's GET /v1/floor (PBI 265's fetchPage).
// - A label other than "bug" reaches the factory on the board item's `labels` and leaves `item.bug_label` false.
// - Unless a scenario says otherwise, the items' issues were created in the order the scenario sets the items up, a
//   minute apart (PBI 514's contract).
import { After, AfterStep, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { text } from "./pbi-175.steps.ts";
import { fetchPage, inState, itemOf, nextUpNames } from "./pbi-265.steps.ts";
import { finalStage, setPriority } from "./pbi-320.steps.ts";
import { dateUndated } from "./pbi-514.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const re = (s: string) => new RegExp(`^${s}$`);
const LIST = `((?:"[^"]+"(?:, | and )?)+)`;
const names = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

Before({ tags: "@pbi-383", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  p89(this).runTick = async (once) => {
    await once();
  };
  (this as { itemIs?: (name: string, state: string) => Promise<void> }).itemIs = (name, state) => inState(this, name, state);
  (this as { finishKeepsSlotFree?: boolean }).finishKeepsSlotFree = true;
  p17(this).ticked = true;
  p17(this).now = new Date();
});

After({ tags: "@pbi-383", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// Issues were created in the order the scenario sets the items up, unless it says otherwise.
AfterStep({ tags: "@pbi-383" }, async function () {
  await dateUndated(this);
});

// ---- items ----

/** Gives the item `label` on the board, and records in the factory whether that makes it a bug item, as a poll would. */
async function carries(world: object, name: string, label: string): Promise<void> {
  const fake = p89(world).fake!;
  const it = itemOf(world, name);
  const fi = await fake.adapter.getItem(it.ext);
  assert.ok(fi, `the board has no item "${name}"`);
  await fake.seed({ ...fi, labels: [...new Set([...fi.labels, label])] });
  if (label === "bug") await need().pool.query("update item set bug_label = true where id = $1", [it.id]);
}

// PBI 378 defines this step for the "bug" label alone. This one takes any other label.
Given(
  re(`item "([^"]+)" has an open PR, is Queued to address requested changes, has priority (\\d+), and carries the "((?!bug")[^"]+)" label`),
  async function (name: string, p: string, label: string) {
    await finalStage(this, name, "Queued to address requested changes");
    await setPriority(this, name, Number(p));
    await carries(this, name, label);
  },
);

// ---- Floor ----

/** The page the operator last opened. */
function opened(world: object): string {
  const c = p89(world);
  assert.equal(c.status, 200, "the page didn't open");
  assert.ok(c.html, "no page was opened");
  return c.html;
}

When(re(`the operator opens the SPA's Floor before the scheduler ticks`), async function () {
  const c = p89(this);
  c.html = await fetchPage(this, "/", c.login!);
  c.status = 200;
});

Then(re(`the SPA's Floor's "Production Line" lists ${LIST} to claim, in that order`), async function (list: string) {
  assert.deepEqual(await nextUpNames(this), names(list), "the SPA's Floor's Production Line, to claim");
});

Then(re(`Floor's "Production Line" lists "([^"]+)" to claim first`), async function (name: string) {
  const listed = await nextUpNames(this);
  assert.equal(listed[0], name, `Floor's Production Line lists another item first to claim: ${listed.join(", ")}`);
});

Then(re(`the SPA's Floor marks item "([^"]+)" as a bug item`), function (name: string) {
  const link = `href="/runs/${encodeURIComponent(itemOf(this, name).id)}"`;
  const entries = [...opened(this).matchAll(/<(li|tr)\b[^>]*>([\s\S]*?)<\/\1>/gi)].filter((m) => m[2].includes(link)).map((m) => text(m[2]));
  assert.ok(entries.length > 0, `the SPA's Floor doesn't list item "${name}"`);
  assert.ok(entries.some((t) => /\bbug\b/i.test(t)), `the SPA's Floor doesn't mark item "${name}" as a bug item: ${entries.join(" | ")}`);
});
