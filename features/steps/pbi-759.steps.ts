// Step definitions for features/pbi-759-hold-until-every-required-check-reports.feature.
//
// These run PBI 89's control plane on PBI 4's test database, with a fake board and PBI 89's fake repo host, as #728's
// @db scenarios do, and reuse #728's items waiting on CI ("item N waits on CI on the commit H, and began waiting ..."),
// its `"H" has no checks yet`, "the factory works out which items wait on CI" and its "it holds back ..." Thens, PBI
// 515's "the check C is still running on H", its WIP-slot step and its scheduler tick, PBI 89's "the scheduler ticks
// once", PBI 17's `item "A" is "Queued"`, PBI 711's "exactly one cell has started, for item X", PBI 175's local
// factory and PBI 215's "opens the Floor", read through PBI 430's rows.
//
// The contract these steps set up, which the code reads:
// - "The repo R requires the check C" puts C in the fake repo host's `branchRules` for R's main, which its
//   `requiredChecks(R, "main")` answers. The real host reads it from the repo's branch protection or rulesets.
// - CI on a commit H is the fake repo host's, in "acme/shop": "the check C passed on H" lists C on H as passed, and
//   "the check C is still running on H" as pending, beside the checks already listed there. The first is #783's step.
//   `checksOnSha` answers pending while any listed check is pending, and success once every listed one has passed, as
//   GitHub's does, which reads only the check runs it has. "The repo host lists no check run for C on H" leaves C out of H's checks.
// - An item that "waits on CI" is #728's: Queued in "acme/shop" at open-pr, its last transition a `ci_pending` one for
//   H, whose `since` is when it began waiting. An item named by number is that issue on the board.
// - The scheduler's tick is PBI 515's: the real scheduler on the real clock, with a launcher that records each cell it
//   starts.
import { After, AfterStep, Before, BeforeStep, Given } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { ctx as p17 } from "./pbi-17.steps.ts";
import { ctx as p175 } from "./pbi-175.steps.ts";
import { ctx as p265, itemOf, newItem } from "./pbi-265.steps.ts";
import { floorApi, host, repo, schedulerTick } from "./pbi-515-db.steps.ts";
import { ago, minutesAgo, waits } from "./pbi-728.steps.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { long, testDb } from "./pbi-8.steps.ts";

const SHOP = "acme/shop";
const re = (s: string) => new RegExp(`^${s}$`);

Before({ tags: "@pbi-759 and @db", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, event, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, review_capacity = 3, usage_paused_until = null");
  const w = this as Record<string, unknown>;
  // PBI 515's CI steps set CI on this repo's commits.
  w.ciRepo = SHOP;
  // Items named by number are those issues on the board, as PBI 430's Floor reads them.
  w.extByName = true;
  // PBI 89's "the scheduler ticks once" runs PBI 515's scheduler, which records each cell it starts.
  p89(this).runTick = async () => {
    await schedulerTick(this);
  };
  p17(this).ticked = true;
});

After({ tags: "@pbi-759 and @db", ...long }, async function () {
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
  await p175(this).close?.();
});

// The Floor reads CI through the same fake repo host, so its API is built with it before PBI 215's step opens it.
BeforeStep({ tags: "@pbi-759" }, async function ({ pickleStep }) {
  if (!/ opens the Floor$/.test(pickleStep.text)) return;
  await floorApi(this);
});

// PBI 430's rows read the Floor PBI 89's context holds, so the Floor PBI 215's step opened goes there too.
AfterStep({ tags: "@pbi-759" }, function ({ pickleStep }) {
  if (!/ opens the Floor$/.test(pickleStep.text)) return;
  const f = p175(this);
  const c = p89(this);
  c.status = f.status;
  c.html = f.page;
});

// ---- the repo ----

Given(re(`the repo "([^"]+)" requires the check "([^"]+)"`), async function (r: string, check: string) {
  const h = host(this);
  h.branchRules.set(`${r}@main`, [...new Set([...(h.branchRules.get(`${r}@main`) ?? []), check])]);
  assert.ok((await h.requiredChecks?.(r, "main") ?? []).includes(check), `the repo host doesn't say "${r}" requires "${check}"`);
});

// ---- items ----

Given(re(`item "([^"]+)" waits on CI on the commit "([^"]+)", began waiting (.+), and is first in the claim order`), long, async function (name: string, sha: string, when: string) {
  await waits(this, name, sha, SHOP, ago(minutesAgo(when)));
  const ranks = [...p265(this).items.values()].map((it) => it.rank);
  assert.equal(itemOf(this, name).rank, Math.min(...ranks), `item "${name}" isn't first in the claim order`);
});

Given(re(`item "([^"]+)" is new and Queued, and comes after item "([^"]+)"`), long, async function (name: string, before: string) {
  await repo(this);
  await newItem(this, name, "Queued");
  assert.ok(itemOf(this, name).rank > itemOf(this, before).rank, `item "${name}" doesn't come after item "${before}"`);
});

// ---- CI ----

Given(re(`the repo host lists no check run for "([^"]+)" on "([^"]+)"`), async function (check: string, sha: string) {
  unlist(this, check, sha);
  const h = host(this);
  assert.ok(!(await h.ciChecksOnSha(SHOP, sha) ?? []).some((x) => x.name === check), `the repo host still lists "${check}" on "${sha}"`);
  assert.ok(!(await h.pendingChecksOnSha(SHOP, sha)).includes(check), `the repo host still lists "${check}" as pending on "${sha}"`);
});

function unlist(world: object, check: string, sha: string) {
  const h = host(world);
  const key = `${SHOP}@${sha}`;
  const checks = (h.ciChecks.get(key) ?? []).filter((x) => x.name !== check);
  const pending = (h.pendingChecks.get(key) ?? []).filter((x) => x !== check);
  h.pendingChecks.set(key, pending);
  if (checks.length === 0) {
    h.ciChecks.delete(key);
    h.checks.delete(key);
    return;
  }
  h.ciChecks.set(key, checks);
  const has = (c: string) => checks.some((x) => x.conclusion === c);
  h.checks.set(key, has("failure") ? "failure" : has("pending") ? "pending" : has("cancelled") ? "cancelled" : "success");
}
