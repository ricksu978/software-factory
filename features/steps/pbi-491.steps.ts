// Step definitions for features/pbi-491-bug-items-first-at-every-priority.feature.
//
// Every scenario runs PBI 89's control plane on PBI 4's test database, with a fake board and a fake repo host, set up
// as PBI 265's, PBI 320's and PBI 378's scenarios set theirs up. Their items, priorities, final-stage items, "bug"
// labels, dependencies, board order, polls, ticks, Move up, Start now and Production Line steps are reused.
//
// The contract these steps set up, which the code reads:
// - Another label than "bug" reaches the factory in the board item's `labels`, as PBI 378's "bug" label does, and the
//   poller doesn't hold an item carrying only that label as a bug item.
// - Floor's "Production Line" marks a bug item that comes first at its priority with the words "first as a bug item"
//   in its row, the table row that links to the item's page. No other item's row has those words.
import { After, Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { text } from "./pbi-175.steps.ts";
import { inState, itemOf, newItem } from "./pbi-265.steps.ts";
import { setPriority } from "./pbi-320.steps.ts";
import { long, testDb } from "./pbi-8.steps.ts";

const BUG = "bug";
const names = (list: string) => [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const LIST = `((?:"[^"]+"(?:, | and )?)+)`;
const re = (s: string) => new RegExp(`^${s}$`);

Before({ tags: "@pbi-491", ...long }, async function () {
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

After({ tags: "@pbi-491", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- the board's labels ----

/** Adds a label to the item on the board only, for the next poll to read. */
async function boardLabel(world: object, name: string, label: string): Promise<void> {
  const fake = p89(world).fake!;
  const fi = await fake.adapter.getItem(itemOf(world, name).ext);
  assert.ok(fi, `the board has no item "${name}"`);
  await fake.seed({ ...fi, labels: [...new Set([...fi.labels, label])] });
}

// PBI 378's steps give an item the "bug" label. This one gives it any other label, which the factory doesn't order by.
Given(re(`item "([^"]+)" is Queued, has priority (\\d+), and carries the "((?!bug")[^"]+)" label`), async function (name: string, p: string, label: string) {
  await newItem(this, name, "Queued");
  await setPriority(this, name, Number(p));
  await boardLabel(this, name, label);
});

Given(re(`items ${LIST} carry the "bug" label on the board`), async function (list: string) {
  for (const name of names(list)) await boardLabel(this, name, BUG);
});

// ---- Floor ----

const FIRST = /\bfirst as a bug item\b/i;

/** The text of the row in Floor's "Production Line" that links to the item's page, from the page the operator opened. */
function lineRow(world: object, name: string): string | undefined {
  const c = p89(world);
  assert.equal(c.status, 200, "Floor didn't open");
  const page = c.html!;
  const m = /<h2\b[^>]*>Production Line<\/h2>/.exec(page);
  assert.ok(m, "Floor has no Production Line");
  const end = page.indexOf("<h2", m.index + 1);
  const line = page.slice(m.index, end < 0 ? undefined : end);
  const link = `href="/runs/${encodeURIComponent(itemOf(world, name).id)}"`;
  const row = [...line.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].find((r) => r[1].includes(link));
  return row ? text(row[1]) : undefined;
}

function marksFirst(world: object, name: string): void {
  const row = lineRow(world, name);
  assert.ok(row !== undefined, `Floor's Production Line doesn't list item "${name}"`);
  assert.match(row, FIRST, `Floor doesn't mark item "${name}" as coming first as a bug item: ${row}`);
}

Then(re(`Floor marks item "([^"]+)" as coming first as a bug item`), function (name: string) {
  marksFirst(this, name);
});

Then(re(`Floor marks items ${LIST} as coming first as bug items`), function (list: string) {
  for (const name of names(list)) marksFirst(this, name);
});

Then(re(`Floor doesn't mark item "([^"]+)" as coming first as a bug item`), function (name: string) {
  const row = lineRow(this, name);
  assert.ok(row === undefined || !FIRST.test(row), `Floor marks item "${name}" as coming first as a bug item: ${row}`);
});
