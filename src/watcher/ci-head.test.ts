import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fakeRepoHost } from "../adapters/fake.ts";
import type { CiCheck } from "../adapters/types.ts";
import { RateLimited } from "../adapters/github/rate-limit.ts";
import { fakeClock } from "../clock.ts";
import { ciChangeDetail, headCiFailure, RERUN_DEADLINE_MS, type RerunLedger } from "./ci-head.ts";

const REPO = "acme/widgets";
const url = (n: number) => `https://github.com/acme/widgets/actions/runs/${n}`;

function host(head: string | null) {
  const h = fakeRepoHost();
  h.prs.push({
    number: 57, repo: REPO, branch: "factory/pbi-482-r1", base: "main", title: "t", body: "", headSha: head, open: true, merged: false,
    mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
  });
  return h;
}
function report(h: ReturnType<typeof host>, sha: string, checks: CiCheck[]) {
  h.ciChecks.set(`${REPO}@${sha}`, checks);
  h.checks.set(`${REPO}@${sha}`, checks.some((c) => c.conclusion === "failure") ? "failure" : checks.some((c) => c.conclusion === "pending") ? "pending" : "success");
}

describe("headCiFailure", () => {
  // #826: a base read GitHub's rate limit refused isn't taken as the base passing, so the item isn't blamed.
  for (const which of ["defaultBranchSha", "ciChecksOnSha"] as const) {
    test(`throws a base read's rate-limit refusal from ${which} rather than blame the item`, async () => {
      const limited = new RateLimited({ installation: "826", until: new Date("2026-12-24T14:30:00Z"), remaining: 0, limit: 5000 });
      const failed = [{ name: "ci", conclusion: "failure" as const, url: url(1), failingTests: ["adds a row"] }];
      const h = {
        checksOnSha: async () => "failure",
        ciChecksOnSha: async (_repo: string, sha: string) => {
          if (sha !== "abc" && which === "ciChecksOnSha") throw limited;
          return failed;
        },
        defaultBranchSha: async () => {
          if (which === "defaultBranchSha") throw limited;
          return "base1";
        },
      };
      await assert.rejects(headCiFailure(h as never, REPO, 57, { head: "abc" }), (e) => e === limited);
    });
  }

  test("gives each failed check on the PR's head, and none that passed", async () => {
    const h = host("c0ffee1");
    report(h, "c0ffee1", [
      { name: "lint", conclusion: "success", url: url(7300) },
      { name: "ci", conclusion: "failure", url: url(7301), failingTests: ["totals include VAT"] },
    ]);
    assert.deepEqual(await headCiFailure(h, REPO, 57), { sha: "c0ffee1", checks: [{ name: "ci", url: url(7301), failingTests: ["totals include VAT"] }] });
  });

  test("is null while CI still runs on the head, once it passed there, and with no head", async () => {
    const h = host("c0ffee1");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "pending", url: url(1) }]);
    assert.equal(await headCiFailure(h, REPO, 57), null);
    report(h, "c0ffee1", [{ name: "ci", conclusion: "success", url: url(1) }]);
    assert.equal(await headCiFailure(h, REPO, 57), null);
    assert.equal(await headCiFailure(host(null), REPO, 57), null);
  });

  test("is null for a failure that names no failed check, which only holds the merge (PBI 181)", async () => {
    const h = host("c0ffee1");
    h.checks.set(`${REPO}@c0ffee1`, "failure");
    assert.equal(await headCiFailure(h, REPO, 57), null);
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }]);
    assert.equal((await headCiFailure(h, REPO, 57))?.checks.length, 1);
  });

  test("ignores a failure on a commit that isn't the head", async () => {
    const h = host("c0ffee2");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }]);
    report(h, "c0ffee2", [{ name: "ci", conclusion: "pending", url: url(2) }]);
    assert.equal(await headCiFailure(h, REPO, 57), null);
    assert.equal(await headCiFailure(h, REPO, 57, { sha: "c0ffee1" }), null);
  });

  test("only reads CI when the commit it's told of is the head", async () => {
    const h = host("c0ffee1");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }]);
    assert.equal((await headCiFailure(h, REPO, 57, { sha: "c0ffee1" }))?.sha, "c0ffee1");
    assert.equal(await headCiFailure(h, REPO, 57, { sha: "0ldc0de" }), null);
  });

  test("reads CI on the head it's given, without reading the PR again", async () => {
    const h = host("c0ffee1");
    let views = 0;
    const view = h.mergeView.bind(h);
    h.mergeView = async (...a) => { views++; return view(...a); };
    report(h, "c0ffee2", [{ name: "ci", conclusion: "failure", url: url(2) }]);
    assert.equal((await headCiFailure(h, REPO, 57, { head: "c0ffee2" }))?.sha, "c0ffee2");
    assert.equal(await headCiFailure(h, REPO, 57, { head: null }), null);
    assert.equal(views, 0);
  });

  test("is null when the base commit fails every test the head fails, so the base keeps the failure (PBI 215)", async () => {
    const h = host("c0ffee1");
    h.heads.set(REPO, "ma1n001");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1), failingTests: ["totals include VAT"] }]);
    report(h, "ma1n001", [{ name: "ci", conclusion: "failure", url: url(9), failingTests: ["totals include VAT", "signs in"] }]);
    assert.equal(await headCiFailure(h, REPO, 57), null);
  });

  test("fails the head of a standing break's bug item even when the base fails every test the head fails (PBI 618)", async () => {
    const h = host("b0gf1x1");
    h.heads.set(REPO, "m3rg001");
    report(h, "b0gf1x1", [{ name: "test", conclusion: "failure", url: url(7601), failingTests: ["totals include VAT"] }]);
    report(h, "m3rg001", [{ name: "test", conclusion: "failure", url: url(7001), failingTests: ["totals include VAT"] }]);
    assert.equal(await headCiFailure(h, REPO, 57), null);
    assert.deepEqual(await headCiFailure(h, REPO, 57, { fixesBreak: true }), {
      sha: "b0gf1x1", checks: [{ name: "test", url: url(7601), failingTests: ["totals include VAT"] }],
    });
  });

  test("still fails the head when the base fails other tests, passed, can't be read, or the check names no test", async () => {
    const h = host("c0ffee1");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1), failingTests: ["totals include VAT"] }]);
    assert.equal((await headCiFailure(h, REPO, 57))?.sha, "c0ffee1", "no default branch head to read");
    h.heads.set(REPO, "ma1n001");
    report(h, "ma1n001", [{ name: "ci", conclusion: "failure", url: url(9), failingTests: ["signs in"] }]);
    assert.equal((await headCiFailure(h, REPO, 57))?.sha, "c0ffee1");
    report(h, "ma1n001", [{ name: "ci", conclusion: "success", url: url(9) }]);
    assert.equal((await headCiFailure(h, REPO, 57))?.sha, "c0ffee1");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }]);
    report(h, "ma1n001", [{ name: "ci", conclusion: "failure", url: url(9) }]);
    assert.equal((await headCiFailure(h, REPO, 57))?.sha, "c0ffee1");
  });
});

function ledger() {
  const rows = new Map<string, { checks: string[]; requestedAt: Date }>();
  const l: RerunLedger = {
    async get(sha) { return rows.get(sha) ?? null; },
    async claim(sha, checks, requestedAt) { if (rows.has(sha)) return false; rows.set(sha, { checks, requestedAt }); return true; },
    async settle(sha, checks) { if (checks.length) rows.get(sha)!.checks = checks; else rows.delete(sha); },
  };
  return { rows, l };
}

describe("headCiFailure re-runs the failed checks once first (PBI 233)", () => {
  test("re-runs the failed checks once, waits while GitHub still shows the old run, and fails the head once the re-run fails", async () => {
    const h = host("c0ffee1");
    const { rows, l } = ledger();
    const old = new Date(Date.now() - 60_000).toISOString();
    report(h, "c0ffee1", [
      { name: "lint", conclusion: "success", url: url(7300), completedAt: old },
      { name: "ci", conclusion: "failure", url: url(7301), completedAt: old },
    ]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null, "the read right after the ask still shows the old run");
    assert.deepEqual(h.reruns, [{ key: `${REPO}@c0ffee1`, checks: ["ci"] }]);
    assert.deepEqual(rows.get("c0ffee1")?.checks, ["ci"]);
    report(h, "c0ffee1", [{ name: "lint", conclusion: "success", url: url(7300), completedAt: old }, { name: "ci", conclusion: "pending", url: url(7305) }]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null, "the re-run is still running");
    report(h, "c0ffee1", [
      { name: "lint", conclusion: "success", url: url(7300), completedAt: old },
      { name: "ci", conclusion: "failure", url: url(7305), completedAt: new Date(Date.now() + 1000).toISOString() },
    ]);
    assert.equal((await headCiFailure(h, REPO, 57, {}, l))?.checks[0].url, url(7305));
    assert.equal(h.reruns.length, 1, "a commit's checks are re-run once");
  });

  test("leaves the item in review when the re-run passes", async () => {
    const h = host("c0ffee1");
    const { l } = ledger();
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1), completedAt: new Date(Date.now() - 60_000).toISOString() }]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null);
    report(h, "c0ffee1", [{ name: "ci", conclusion: "success", url: url(2), completedAt: new Date(Date.now() + 1000).toISOString() }]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null);
    assert.equal(h.reruns.length, 1);
  });

  test("takes a check with no finish time as it reads after the re-run, so a re-run that fails at once fails the head", async () => {
    const h = host("c0ffee1");
    const { l } = ledger();
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }]);
    assert.equal((await headCiFailure(h, REPO, 57, {}, l))?.sha, "c0ffee1");
    assert.equal(h.reruns.length, 1);
  });

  test("keeps the old run stale even when the factory's clock is behind GitHub's", async () => {
    const h = host("c0ffee1");
    const { l } = ledger();
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1), completedAt: new Date(Date.now() + 30_000).toISOString() }]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null);
  });

  test("asks for no re-run when the commit's checks were re-run already, by the cell or an earlier read", async () => {
    const h = host("c0ffee1");
    const { rows, l } = ledger();
    rows.set("c0ffee1", { checks: ["ci"], requestedAt: new Date(Date.now() - 120_000) });
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(2), completedAt: new Date(Date.now() - 60_000).toISOString() }]);
    assert.equal((await headCiFailure(h, REPO, 57, {}, l))?.sha, "c0ffee1");
    assert.equal(h.reruns.length, 0);
  });

  test("waits for checks still running before asking, so a check that fails later is re-run too", async () => {
    const h = host("c0ffee1");
    const { l } = ledger();
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }, { name: "e2e", conclusion: "pending", url: url(2) }]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null);
    assert.equal(h.reruns.length, 0);
  });

  test("lets the failure stand when the host refuses the re-run, and drops the record", async () => {
    const h = host("c0ffee1");
    const { rows, l } = ledger();
    h.rerunChecksOnSha = async () => { throw new Error("This workflow run is not retryable"); };
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1), completedAt: new Date(Date.now() - 60_000).toISOString() }]);
    assert.equal((await headCiFailure(h, REPO, 57, {}, l))?.sha, "c0ffee1");
    assert.equal(rows.size, 0);
  });

  test("leaves the item in review when GitHub fails to answer the ask, so the next read asks again", async () => {
    const h = host("c0ffee1");
    const { rows, l } = ledger();
    h.rerunChecksOnSha = async () => { throw Object.assign(new Error("bad gateway"), { name: "HttpError", status: 502 }); };
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1) }]);
    await assert.rejects(headCiFailure(h, REPO, 57, {}, l), /bad gateway/);
    assert.equal(rows.size, 0);
  });

  test("leaves the item in review when the re-run fails tests the base fails too", async () => {
    const h = host("c0ffee1");
    const { l } = ledger();
    h.heads.set(REPO, "ma1n001");
    report(h, "c0ffee1", [{ name: "ci", conclusion: "failure", url: url(1), failingTests: ["totals include VAT"] }]);
    report(h, "ma1n001", [{ name: "ci", conclusion: "failure", url: url(9), failingTests: ["totals include VAT"] }]);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l), null);
    assert.equal(h.reruns.length, 1);
  });
});

describe("headCiFailure stops waiting for a re-run that never shows once its deadline has passed (PBI 394)", () => {
  function stuck() {
    const h = host("c0ffee1");
    const { rows, l } = ledger();
    const clock = fakeClock(new Date());
    const old = new Date(clock.now().getTime() - 600_000).toISOString();
    report(h, "c0ffee1", [
      { name: "lint", conclusion: "success", url: url(7300), completedAt: old },
      { name: "ci", conclusion: "failure", url: url(7301), completedAt: old, failingTests: ["totals include VAT"] },
      { name: "e2e", conclusion: "failure", url: url(7302), completedAt: old, failingTests: ["signs in"] },
    ]);
    return { h, rows, l, clock, old };
  }

  test("waits until the deadline, then fails the head with the old failed runs, naming the checks that never re-ran", async () => {
    const { h, rows, l, clock } = stuck();
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
    assert.equal(rows.get("c0ffee1")?.requestedAt.getTime(), clock.now().getTime(), "the ask is timed on the clock it's given");
    await clock.advance(RERUN_DEADLINE_MS - 60_000);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null, "before the deadline the re-run is still waited for");
    await clock.advance(61_000);
    assert.deepEqual(await headCiFailure(h, REPO, 57, {}, l, clock), {
      sha: "c0ffee1",
      checks: [{ name: "ci", url: url(7301), failingTests: ["totals include VAT"] }, { name: "e2e", url: url(7302), failingTests: ["signs in"] }],
      neverRerun: ["ci", "e2e"],
    });
    assert.equal(h.reruns.length, 1, "no second re-run is asked for");
  });

  test("names only the checks whose re-run never showed, and judges one that re-ran green as it reads", async () => {
    const { h, l, clock, old } = stuck();
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
    const later = new Date(clock.now().getTime() + 1000).toISOString();
    report(h, "c0ffee1", [
      { name: "lint", conclusion: "success", url: url(7300), completedAt: old },
      { name: "ci", conclusion: "success", url: url(7311), completedAt: later },
      { name: "e2e", conclusion: "failure", url: url(7302), completedAt: old, failingTests: ["signs in"] },
    ]);
    await clock.advance(RERUN_DEADLINE_MS + 1000);
    assert.deepEqual(await headCiFailure(h, REPO, 57, {}, l, clock), {
      sha: "c0ffee1", checks: [{ name: "e2e", url: url(7302), failingTests: ["signs in"] }], neverRerun: ["e2e"],
    });
  });

  test("still waits after the deadline for a re-run GitHub shows running", async () => {
    const { h, l, clock, old } = stuck();
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
    report(h, "c0ffee1", [
      { name: "ci", conclusion: "pending", url: url(7311) },
      { name: "e2e", conclusion: "failure", url: url(7302), completedAt: old, failingTests: ["signs in"] },
    ]);
    await clock.advance(RERUN_DEADLINE_MS + 1000);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
  });

  test("leaves the item in review once every re-run has finished green, deadline or not", async () => {
    const { h, l, clock } = stuck();
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
    const later = new Date(clock.now().getTime() + 1000).toISOString();
    report(h, "c0ffee1", [
      { name: "ci", conclusion: "success", url: url(7311), completedAt: later },
      { name: "e2e", conclusion: "success", url: url(7312), completedAt: later },
    ]);
    await clock.advance(RERUN_DEADLINE_MS + 1000);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
  });

  test("counts the deadline from a re-run another path asked for", async () => {
    const { h, rows, l, clock } = stuck();
    rows.set("c0ffee1", { checks: ["ci"], requestedAt: clock.now() });
    await clock.advance(RERUN_DEADLINE_MS - 1000);
    assert.equal(await headCiFailure(h, REPO, 57, {}, l, clock), null);
    await clock.advance(2000);
    assert.deepEqual((await headCiFailure(h, REPO, 57, {}, l, clock))?.neverRerun, ["ci"]);
    assert.equal(h.reruns.length, 0);
  });
});

describe("ciChangeDetail", () => {
  test("names the failure as the cause, and holds Green's findings for it", () => {
    const f = { sha: "c0ffee1", checks: [{ name: "ci", url: url(7301), failingTests: [] }] };
    const d = ciChangeDetail(f);
    assert.deepEqual(d.cause, { kind: "ci_failed", ...f });
    assert.equal(d.findings.length, 1);
    assert.match(d.findings[0], /^CI failed on c0ffee1: the check "ci" failed, .*7301\. CI named no failing test/);
  });
});
