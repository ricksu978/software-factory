// #1137: a CI re-run the worker asked for itself, on a PR in review or a merge check, names the flaky test it proves.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fakeRepoHost } from "../adapters/fake.ts";
import type { CiCheck } from "../adapters/types.ts";
import { MAX_FLAKY_TESTS, type FlakyIssue, type FlakyTracker } from "../control/flaky-filing.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { fileWorkerReruns, passedWorkerReruns, WORKER_FLAKY_RERUN_LINE } from "./flaky-reruns.ts";
import { fakeClock } from "../clock.ts";
import { rerunLedger, RERUN_DEADLINE_MS } from "./ci-head.ts";

const FIRST = "https://github.com/o/r/actions/runs/1";
const AGAIN = "https://github.com/o/r/actions/runs/2";

describe("passedWorkerReruns", () => {
  const first = [{ name: "ci", url: FIRST, tests: ["totals"] }, { name: "e2e", url: "u3", tests: ["signs in"] }];
  test("gives each re-run check that passed, with its first run's URL and tests and its re-run's URL", () => {
    const now: CiCheck[] = [{ name: "ci", conclusion: "success", url: AGAIN }, { name: "e2e", conclusion: "failure", url: "u4" }];
    assert.deepEqual(passedWorkerReruns("abc", { checks: ["ci", "e2e"], first_runs: first }, now), [
      { check: "ci", sha: "abc", firstRunUrl: FIRST, rerunUrl: AGAIN, tests: ["totals"] },
    ]);
  });
  test("keeps a first run whose log couldn't be read as such", () => {
    const out = passedWorkerReruns("abc", { checks: ["ci"], first_runs: [{ name: "ci", url: FIRST, tests: [], logUnread: true }] }, [{ name: "ci", conclusion: "success", url: AGAIN }]);
    assert.deepEqual(out, [{ check: "ci", sha: "abc", firstRunUrl: FIRST, rerunUrl: AGAIN, tests: [], logUnread: true }]);
  });
});

test("the start line says it files flaky-test issues for the re-runs it asks for in review and on a merge check", () => {
  assert.match(WORKER_FLAKY_RERUN_LINE, /flaky/);
  assert.match(WORKER_FLAKY_RERUN_LINE, /re-run/);
  assert.match(WORKER_FLAKY_RERUN_LINE, /review/);
  assert.match(WORKER_FLAKY_RERUN_LINE, /merge check/);
  // #1065's own line is the one that says a re-run that passes is filed, so this one says it otherwise.
  assert.doesNotMatch(WORKER_FLAKY_RERUN_LINE, /pass/i);
});

function issues(refuse?: Error) {
  const filed: FlakyIssue[] = [];
  const commented: { number: number; body: string }[] = [];
  const tracker: FlakyTracker = {
    label: async (_r, name) => ({ name, color: "", description: "" }),
    createLabel: async () => {},
    issuesWithLabel: async () => filed.map((i) => ({ ...i })),
    comments: async (_r, n) => commented.filter((c) => c.number === n).map((c) => c.body),
    fileIssue: async (repo, p) => {
      if (refuse) throw refuse;
      filed.push({ repo, number: 1001 + filed.length, title: p.title, body: p.body, open: true, labels: p.labels });
      return 1000 + filed.length;
    },
    comment: async (_r, number, body) => void commented.push({ number, body }),
  };
  return { tracker, filed, commented };
}

describe("fileWorkerReruns", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db.stop();
  });

  let n = 0;
  /** An item's open run in o/r, and its ledger. */
  async function run() {
    await db.pool.query(`insert into repo (host_adapter, url, trusted_bot) values ('github', 'https://github.com/o/r', 'factory[bot]') on conflict (url) do nothing`);
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id")).rows[0].id;
    const ext = String(500 + ++n);
    const item = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, $2, 't', 'InReview') returning id", [source, ext])).rows[0].id;
    const runId = (await db.pool.query<{ id: string }>("insert into run (item_id, repo_id, pr_number) values ($1, (select id from repo where url = 'https://github.com/o/r'), $2) returning id", [item, n])).rows[0].id;
    return { ext, ledger: rerunLedger(db.pool, runId) };
  }
  const asked = new Date(Date.now() - 60_000);

  test("files once the re-run passed, and never again for the same re-run", async () => {
    const { ext, ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    await ledger.claim(sha, ["ci"], asked, [{ name: "ci", url: FIRST, tests: ["totals"] }]);
    const t = issues();
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "pending", url: "" }]);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    assert.equal(t.filed.length, 0, "a re-run still running files nothing");
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }]);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    assert.equal(t.filed.length, 1);
    assert.match(t.filed[0].body, new RegExp(`#${ext}\\b`));
    assert.ok(t.filed[0].body.includes(FIRST) && t.filed[0].body.includes(AGAIN));
  });

  test("waits while a re-run check still shows its old failed run", async () => {
    const { ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    await ledger.claim(sha, ["ci", "e2e"], asked, [{ name: "ci", url: FIRST, tests: ["totals"] }, { name: "e2e", url: "u", tests: ["signs in"] }]);
    const t = issues();
    host.ciChecks.set(`o/r@${sha}`, [
      { name: "ci", conclusion: "success", url: AGAIN },
      { name: "e2e", conclusion: "failure", url: "u", completedAt: new Date(asked.getTime() - 1000).toISOString() },
    ]);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    assert.equal(t.filed.length, 0);
    host.ciChecks.set(`o/r@${sha}`, [
      { name: "ci", conclusion: "success", url: AGAIN },
      { name: "e2e", conclusion: "failure", url: "u2", completedAt: new Date(asked.getTime() + 1000).toISOString() },
    ]);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    assert.deepEqual(t.filed.map((i) => i.title), ["Flaky test: totals"], "only the check that passed is filed");
  });

  test("files the check that passed once the deadline has passed with another check's re-run never shown", async () => {
    const { ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    const clock = fakeClock(asked);
    await ledger.claim(sha, ["ci", "e2e", "gone"], asked, [
      { name: "ci", url: FIRST, tests: ["totals"] }, { name: "e2e", url: "u", tests: ["signs in"] }, { name: "gone", url: "u9", tests: ["left"] },
    ]);
    const t = issues();
    const old = { name: "e2e", conclusion: "failure" as const, url: "u", completedAt: new Date(asked.getTime() - 1000).toISOString() };
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }, old]);
    await clock.advance(RERUN_DEADLINE_MS);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha, clock);
    assert.equal(t.filed.length, 0, "at the deadline the re-run is still waited for");
    await clock.advance(1000);
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }, { name: "e2e", conclusion: "pending", url: "" }]);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha, clock);
    assert.equal(t.filed.length, 0, "a re-run GitHub shows running is waited for past the deadline");
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }, old]);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha, clock);
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha, clock);
    assert.deepEqual(t.filed.map((i) => i.title), ["Flaky test: totals"]);
  });

  test("a re-run a cell asked for, with no first runs recorded, is left to the cell", async () => {
    const { ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    await ledger.claim(sha, ["ci"], asked);
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }]);
    const t = issues();
    await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    assert.equal(t.filed.length, 0);
  });

  test("a first run that named no test logs the check and the commit, and files nothing", async () => {
    const { ext, ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    await ledger.claim(sha, ["build"], asked, [{ name: "build", url: FIRST, tests: [] }]);
    host.ciChecks.set(`o/r@${sha}`, [{ name: "build", conclusion: "success", url: AGAIN }]);
    const t = issues();
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
      await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    } finally {
      console.log = log;
    }
    assert.equal(t.filed.length, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`"build" on ${sha} passed for item ${ext}\\b.*no failing test`));
  });

  test("a filing GitHub refuses is logged and not tried again; GitHub failing is tried again", async () => {
    const { ext, ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    await ledger.claim(sha, ["ci"], asked, [{ name: "ci", url: FIRST, tests: ["totals"] }]);
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }]);
    const down = Object.assign(new Error("Bad gateway"), { name: "HttpError", status: 502 });
    await assert.rejects(fileWorkerReruns(db.pool, host, issues(down).tracker, "o/r", sha));
    const refused = Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
    const errors: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      await fileWorkerReruns(db.pool, host, issues(refused).tracker, "o/r", sha);
      await fileWorkerReruns(db.pool, host, issues(refused).tracker, "o/r", sha);
    } finally {
      console.error = error;
    }
    assert.equal(errors.length, 1);
    assert.match(errors[0], new RegExp(`flaky issue for the test "totals".*couldn't be filed.*item ${ext}\\b.*403`));
  });

  test("a filing GitHub fails logs the tests it doesn't file only once it goes through", async () => {
    const { ledger } = await run();
    const host = fakeRepoHost();
    const sha = `s${n}`;
    const many = Array.from({ length: MAX_FLAKY_TESTS + 1 }, (_, i) => `mixed ${i}`);
    await ledger.claim(sha, ["ci", "build"], asked, [{ name: "ci", url: FIRST, tests: many }, { name: "build", url: "u", tests: [] }]);
    host.ciChecks.set(`o/r@${sha}`, [{ name: "ci", conclusion: "success", url: AGAIN }, { name: "build", conclusion: "success", url: AGAIN }]);
    const down = Object.assign(new Error("Bad gateway"), { name: "HttpError", status: 502 });
    const t = issues();
    const lines: string[] = [];
    const { log, error } = console;
    console.log = console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    const skipped = () => lines.filter((l) => /named no failing test|only the first/.test(l));
    try {
      await assert.rejects(fileWorkerReruns(db.pool, host, issues(down).tracker, "o/r", sha));
      assert.deepEqual(skipped(), [], "a filing rolled back logs neither line");
      await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
      await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
    } finally {
      Object.assign(console, { log, error });
    }
    assert.equal(t.filed.length, MAX_FLAKY_TESTS);
    assert.equal(skipped().length, 2);
    assert.equal(skipped().filter((l) => l.includes(`"build" on ${sha} passed`)).length, 1);
    assert.equal(skipped().filter((l) => l.includes(`only the first ${MAX_FLAKY_TESTS} are filed`)).length, 1);
  });

  test("a test past one check's cap that another check files isn't logged as left out", async () => {
    const names = (p: string) => Array.from({ length: 15 }, (_, i) => `${p}${n} ${i}`);
    for (const extra of [0, 2]) {
      const { ledger } = await run();
      const host = fakeRepoHost();
      const sha = `s${n}`;
      const [a, b] = [names("a"), names("b")];
      const alone = Array.from({ length: extra }, (_, i) => `alone${n} ${i}`);
      const tests: Record<string, string[]> = { "tests (1)": a, "tests (2)": b, ci: [...a, ...b, ...alone] };
      await ledger.claim(sha, Object.keys(tests), asked, Object.entries(tests).map(([name, t]) => ({ name, url: FIRST, tests: t })));
      host.ciChecks.set(`o/r@${sha}`, Object.keys(tests).map((name) => ({ name, conclusion: "success" as const, url: AGAIN })));
      const t = issues();
      const errors: string[] = [];
      const error = console.error;
      console.error = (...x: unknown[]) => void errors.push(x.join(" "));
      try {
        await fileWorkerReruns(db.pool, host, t.tracker, "o/r", sha);
      } finally {
        console.error = error;
      }
      assert.equal(t.filed.length, 30);
      assert.equal(errors.length, extra ? 1 : 0, errors.join("\n"));
      if (extra) assert.match(errors[0], /"ci" on .* named 32 failing tests.*leaves 2 unfiled/);
    }
  });

  test("no tracker files nothing and reads nothing", async () => {
    const host = fakeRepoHost();
    let read = 0;
    host.ciChecksOnSha = async () => (read++, []);
    await fileWorkerReruns(db.pool, host, undefined, "o/r", "x");
    assert.equal(read, 0);
  });
});
