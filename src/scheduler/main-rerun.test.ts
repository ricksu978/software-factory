import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { RerunRefused, type CheckRun, type RepoHost } from "../adapters/types.ts";
import { MAX_FLAKY_TESTS, type FlakyTracker } from "../control/flaky-filing.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { askRerun, fileFlakyReruns, MAIN_RERUN_DEADLINE_MS, rerunNotShown, rerunsOf, type MainRerun } from "./main-rerun.ts";

const REPO = "acme/widgets";
const SHA = "m3rg001";
const now = new Date("2026-12-26T10:00:00Z");
const run = (name: string, status: CheckRun["status"], url: string): CheckRun => ({ name, status, url });

describe("rerunNotShown (#1019)", () => {
  const rr = (o: Partial<MainRerun> = {}): MainRerun => ({ check: "test", firstUrl: "u/901", tests: [], requestedAt: now, refused: false, flakyFiled: false, settled: false, ...o });

  test("a re-run check still showing its first failed run is waited for", () => {
    assert.equal(rerunNotShown([rr()], [run("test", "failure", "u/901")], now), true);
  });

  test("a re-run check that failed again, at a URL of its own, has shown its re-run", () => {
    assert.equal(rerunNotShown([rr()], [run("test", "failure", "u/911")], now), false);
  });

  test("a re-run check with no run on the commit yet is waited for until the deadline", () => {
    assert.equal(rerunNotShown([rr()], [run("lint", "success", "u/2")], now), true);
    assert.equal(rerunNotShown([rr({ refused: true })], [], now), false);
    assert.equal(rerunNotShown([rr()], [], new Date(now.getTime() + MAIN_RERUN_DEADLINE_MS)), false);
  });

  test("a refused re-run, or one past the deadline, is judged as it reads", () => {
    assert.equal(rerunNotShown([rr({ refused: true })], [run("test", "failure", "u/901")], now), false);
    const late = new Date(now.getTime() + MAIN_RERUN_DEADLINE_MS);
    assert.equal(rerunNotShown([rr()], [run("test", "failure", "u/901")], late), false);
  });
});

describe("re-running a failed main check and filing its flaky tests (#1019)", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let repoId: string;
  const commit = () => ({ repo_id: repoId, merge_sha: SHA });

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db.stop();
  });
  beforeEach(async () => {
    await db.pool.query("truncate repo cascade");
    repoId = (await db.pool.query<{ id: string }>("insert into repo (host_adapter, url) values ('fake', $1) returning id", [`https://github.com/${REPO}`])).rows[0].id;
  });

  const host = (rerun: RepoHost["rerunChecksOnSha"]) => {
    const asked: string[][] = [];
    const h = {
      checkLog: async (_r: string, _s: string, check: string) => `not ok 1 - ${check} parses the config\n`,
      rerunChecksOnSha: rerun && (async (r: string, s: string, checks: string[]) => {
        asked.push(checks);
        return rerun(r, s, checks);
      }),
    } as unknown as RepoHost;
    return { h, asked };
  };

  test("asks once for each check, keeping its first run's URL and tests, and never asks again for the same check", async () => {
    const { h, asked } = host(async (_r, _s, checks) => ({ rerun: checks, refused: [] }));
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), true);
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), false);
    assert.deepEqual(asked, [["test"]]);
    const [r] = await rerunsOf(db.pool, commit());
    assert.equal(r.check, "test");
    assert.equal(r.firstUrl, "u/901");
    assert.equal(r.refused, false);
  });

  test("a check the host refuses is recorded as refused, so its first run stands", async () => {
    const { h } = host(async () => ({ rerun: [], refused: [{ check: "test", reason: "not retryable" }] }));
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), false);
    assert.equal((await rerunsOf(db.pool, commit()))[0].refused, true);
  });

  test("GitHub failing the ask throws and records nothing, so the next pass asks again", async () => {
    const { h } = host(async () => { throw Object.assign(new Error("bad gateway"), { name: "HttpError", status: 502 }); });
    await assert.rejects(askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), /bad gateway/);
    assert.deepEqual(await rerunsOf(db.pool, commit()), []);
  });

  for (const [what, error] of [
    ["GitHub failing", Object.assign(new Error("bad gateway"), { name: "HttpError", status: 502 })],
    ["GitHub's rate limit refusing", Object.assign(new Error("rate limited"), { name: "RateLimited", hold: {} })],
  ] as const) {
    test(`${what} the read of the first run's log throws before the re-run is asked for, so the next pass names its tests (#1019)`, async () => {
      const { h, asked } = host(async (_r, _s, checks) => ({ rerun: checks, refused: [] }));
      const checkLog = h.checkLog;
      h.checkLog = async () => { throw error; };
      await assert.rejects(askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), error);
      assert.deepEqual(asked, []);
      assert.deepEqual(await rerunsOf(db.pool, commit()), []);
      h.checkLog = checkLog;
      assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), true);
      assert.deepEqual((await rerunsOf(db.pool, commit()))[0].tests, ["test parses the config"]);
    });
  }

  test("a log the App may not read leaves the tests unnamed and the re-run is still asked for (#1019)", async () => {
    const { h, asked } = host(async (_r, _s, checks) => ({ rerun: checks, refused: [] }));
    h.checkLog = async () => { throw Object.assign(new Error("forbidden"), { name: "HttpError", status: 403 }); };
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), true);
    assert.deepEqual(asked, [["test"]]);
    assert.deepEqual((await rerunsOf(db.pool, commit()))[0].tests, []);
  });

  test("a refusal that was GitHub failing throws and records only the checks it turned down (#1019)", async () => {
    const { h } = host(async () => { throw new RerunRefused([{ check: "test", reason: "502", askAgain: true }, { check: "bdd", reason: "403" }]); });
    await assert.rejects(askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901"), run("bdd", "failure", "u/902")]), RerunRefused);
    assert.deepEqual((await rerunsOf(db.pool, commit())).map((r) => [r.check, r.refused]), [["bdd", true]]);
  });

  test("a partial re-run keeps no record of the check GitHub failed on, so it's asked for again (#1019)", async () => {
    const { h } = host(async () => ({ rerun: ["test"], refused: [{ check: "bdd", reason: "502", askAgain: true as const }] }));
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901"), run("bdd", "failure", "u/902")]), true);
    assert.deepEqual((await rerunsOf(db.pool, commit())).map((r) => [r.check, r.refused]), [["test", false]]);
  });

  test("a refusal keeps no record when the check runs after it can't be read, so the next pass asks again (#1019)", async () => {
    const { h } = host(async () => { throw new RerunRefused([{ check: "test", reason: "403" }]); });
    h.checkRuns = async () => { throw new Error("bad gateway"); };
    await assert.rejects(askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")], true), /bad gateway/);
    assert.deepEqual(await rerunsOf(db.pool, commit()), []);
  });

  test("a refusal stands when nothing runs on the commit and the check still shows its first run (#1019)", async () => {
    const { h } = host(async () => { throw new RerunRefused([{ check: "test", reason: "403" }]); });
    h.checkRuns = async () => [run("test", "failure", "u/901")];
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")], true), false);
    assert.equal((await rerunsOf(db.pool, commit()))[0].refused, true);
  });

  test("a host that can't re-run asks nothing", async () => {
    const { h } = host(undefined);
    assert.equal(await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]), false);
    assert.deepEqual(await rerunsOf(db.pool, commit()), []);
  });

  test("files the tests of a check that passed on its re-run once, naming both runs, and none for one that failed again", async () => {
    const { h } = host(async (_r, _s, checks) => ({ rerun: checks, refused: [] }));
    await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901"), run("bdd", "failure", "u/902")]);
    const filed: { title: string; body: string }[] = [];
    const tracker: FlakyTracker = {
      issuesWithLabel: async () => [], label: async () => true, createLabel: async () => {}, comment: async () => {}, comments: async () => [],
      fileIssue: async (_repo: string, issue: { title: string; body: string }) => (filed.push(issue), 1000 + filed.length),
    } as unknown as FlakyTracker;
    const runs = [run("test", "success", "u/911"), run("bdd", "failure", "u/912")];
    await fileFlakyReruns({ pool: db.pool, repoHost: h, flakyTracker: tracker, now }, commit(), REPO, "#482", runs);
    await fileFlakyReruns({ pool: db.pool, repoHost: h, flakyTracker: tracker, now }, commit(), REPO, "#482", runs);
    assert.equal(filed.length, 1);
    assert.match(filed[0].title, /test parses the config/);
    assert.match(filed[0].body, /u\/901/);
    assert.match(filed[0].body, /u\/911/);
    assert.match(filed[0].body, /m3rg001/);
  });

  test("files at most MAX_FLAKY_TESTS tests of a check and logs each one left out (#1019)", async (t) => {
    const { h } = host(async (_r, _s, checks) => ({ rerun: checks, refused: [] }));
    h.checkLog = async () => Array.from({ length: MAX_FLAKY_TESTS + 5 }, (_, i) => `not ok ${i + 1} - case ${i + 1}\n`).join("");
    await askRerun({ pool: db.pool, repoHost: h, now }, commit(), REPO, [run("test", "failure", "u/901")]);
    let filed = 0;
    const tracker = {
      issuesWithLabel: async () => [], label: async () => true, createLabel: async () => {}, comment: async () => {}, comments: async () => [],
      fileIssue: async () => 1000 + ++filed,
    } as unknown as FlakyTracker;
    const errors = t.mock.method(console, "error", () => {});
    await fileFlakyReruns({ pool: db.pool, repoHost: h, flakyTracker: tracker, now }, commit(), REPO, "#482", [run("test", "success", "u/911")]);
    assert.equal(filed, MAX_FLAKY_TESTS);
    const lines = errors.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(lines.length, 5);
    assert.match(lines[0], /"case 21".*at most 20 tests per check run/);
  });
});
