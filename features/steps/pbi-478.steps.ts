// Step definitions for features/pbi-478-removed-policy-line-leaves-item-page.feature.
//
// The feature reuses PBI 339's steps: its control plane and item on the board, its readiness checks through the real
// poller with a fake judge, and its reading of "Policy results" on the item page. Its Before and After run for
// @pbi-478 too. What this file adds:
//
// - "the repo's dor.md has these lines:" and "the repo's dor.md now has these lines:" commit the lines as the repo's
//   `.factory/dor.md`, each line a `- [ ] ` item, through PBI 339's setDor: the repo host's default branch moves to a
//   new head holding them, so the next readiness check reads them. Each check's judge then answers for those lines.
// - "raised the flag F and judged no dor.md line" is a check whose results are the flag alone: one failed "readiness
//   flag" row, reason "The item text " followed by F, stamped with the step's time. The gate itself always judges each
//   line beside a flag, so the step records that check's row as the poller's transaction would, as
//   src/store/policy-results.test.ts does.
// - "judged no dor.md line because the factory doesn't know the item's repo" is a check whose one result is that engine
//   verdict, recorded as "The factory doesn't know this item's repo" failed, as the test "each dor.md line keeps the
//   newest result it has" in src/store/policy-results.test.ts records it. AC-2 restates that test, and the scenario
//   reads the row by that Criterion. (The real gate records it as an "engine rule" row with the message as its reason.)
// - "lists N rows" counts every row of the "Policy results" table.
import { Given, Then } from "@cucumber/cucumber";
import type { DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as p265 } from "./pbi-265.steps.ts";
import { ctx as p339, ITEM, rows, setDor, shown } from "./pbi-339.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);

const UNKNOWN_REPO = "The factory doesn't know this item's repo";

const linesOf = (t: DataTable): string[] => t.raw().map((r) => r[0].trim());

Given(re(`the repo's dor.md has these lines:`), function (t: DataTable) {
  setDor(this, linesOf(t));
});

Given(re(`the repo's dor.md now has these lines:`), function (t: DataTable) {
  setDor(this, linesOf(t));
});

/** The time `when` names, in UTC. */
function utc(when: string): Date {
  const at = new Date(`${when.replace(" ", "T")}:00Z`);
  assert.ok(!Number.isNaN(at.getTime()), `"${when}" isn't a time`);
  return at;
}

function itemId(world: object, n: string): string {
  const it = p265(world).items.get(n);
  assert.ok(it, `no item ${n} was set up`);
  return it.id;
}

Given(re(`${ITEM} raised the flag "([^"]+)" and judged no dor.md line`), long, async function (n: string, when: string, flag: string) {
  const id = itemId(this, n);
  await pool().query(
    `insert into policy_result (item_id, run_id, file, source, checked_sha, criterion_index, criterion, status, reason, at)
     values ($1, null, 'dor', 'repo', null, 0, 'readiness flag', 'failed', $2, $3)`,
    [id, `The item text ${flag}`, utc(when)],
  );
});

Given(re(`${ITEM} judged no dor.md line because the factory doesn't know the item's repo`), long, async function (n: string, when: string) {
  await pool().query(
    `insert into policy_result (item_id, run_id, file, source, checked_sha, criterion_index, criterion, status, reason, at)
     values ($1, null, 'dor', 'repo', null, 0, $2, 'failed', $2, $3)`,
    [itemId(this, n), UNKNOWN_REPO, utc(when)],
  );
});

Then(re(`"([^"]+)" on item ([0-9]+)'s item page lists ([0-9]+) rows`), function (name: string, n: string, count: string) {
  const rs = rows(this, name, n);
  assert.equal(rs.length, Number(count), `"${name}" on item ${n}'s item page lists ${rs.length} rows: ${shown(rs)}`);
});
