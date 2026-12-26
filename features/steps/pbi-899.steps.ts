// Step definitions for features/pbi-899-pr-item-waiting-on-ci-ranks-behind-claimable.feature.
//
// Every scenario runs on PBI 711's harness, whose hooks also run for @pbi-899: PBI 89's control plane on PBI 4's test
// database, with a fake board and a fake repo host, the real scheduler ticking on the real clock with a launcher that
// records each cell it starts. PBI 711's steps set up the WIP policy and the items with an open factory PR, among them
// one Queued at pr-review, address or green whose stage ended its claim while CI on its PR's head ran (PBI 515's
// `ci_pending`). PBI 515's steps say what CI on that head does then: still running, or passed. PBI 735's steps put the
// items in claim order. PBI 711's and PBI 177's steps read the items' states and the cells started.
//
// The contract these steps set up, which the code reads:
// - "CI on S has finished with the check C failed" is the repo host's CI on commit S finished, with check C concluded
//   `failure` and no check still pending, so the commit's combined status is `failure`.
// - "In that claim order" is PBI 735's: it reorders the named items' board ranks, keeping every other item's place.
import { Given } from "@cucumber/cucumber";
import type { CiCheck } from "../../src/adapters/types.ts";
import { host } from "./pbi-515-db.steps.ts";
import { inClaimOrder } from "./pbi-735.steps.ts";
import { long } from "./pbi-8.steps.ts";
import { pbi701 } from "./pbi-701.steps.ts";

const REPO = "octo/repo";
const re = (s: string) => new RegExp(`^${s}$`);

Given(re(`CI on "([^"]+)" has finished with the check "([^"]+)" failed`), function (sha: string, check: string) {
  // #701's scenarios run one claim of the cell, on that feature's fake CI.
  if (pbi701.active(this)) return pbi701.ciFinishedFailed(this, sha, check);
  const h = host(this);
  const key = `${REPO}@${sha}`;
  h.pendingChecks.set(key, []);
  const checks: CiCheck[] = [...(h.ciChecks.get(key) ?? []).filter((x) => x.name !== check),
    { name: check, conclusion: "failure", url: "https://github.com/acme/widgets/actions/runs/7201", completedAt: new Date().toISOString() }];
  h.ciChecks.set(key, checks);
  h.checks.set(key, "failure");
});

Given(re(`items "([^"]+)", "([^"]+)", "([^"]+)", "([^"]+)" and "([^"]+)" are in that claim order`), long, async function (a: string, b: string, c: string, d: string, e: string) {
  await inClaimOrder(this, [a, b, c, d, e]);
});
