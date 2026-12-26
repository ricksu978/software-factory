import assert from "node:assert/strict";
import test from "node:test";
import { etagCache } from "./etag.ts";
import { GitHubRequestCounts, routeTemplate, type BudgetAnswer } from "./request-counts.ts";

const CHECK_RUNS = "GET /repos/{owner}/{repo}/commits/{ref}/check-runs";

function setup(at = "2026-12-24T14:05:00Z") {
  const clock = { now: new Date(at) };
  const logs: string[] = [];
  const etag = etagCache(2);
  const counts = new GitHubRequestCounts({ process: "worker", now: () => clock.now, log: (l) => logs.push(l), etag });
  return { clock, logs, etag, counts };
}

const answer = (remaining: number, over: Partial<BudgetAnswer> = {}): BudgetAnswer =>
  ({ resource: "core", limit: 5000, remaining, reset: new Date("2026-12-24T15:10:00Z"), refused: false, ...over });

test("a template stays as it is; a filled-in path becomes a template with no repo, number, ref, host or query", () => {
  assert.equal(routeTemplate("get", "/repos/{owner}/{repo}/commits/{ref}/check-runs"), CHECK_RUNS);
  assert.equal(routeTemplate("GET", "https://api.github.com/repos/acme/widgets/issues/4821/comments?per_page=100"), "GET /repos/{owner}/{repo}/issues/{param}/comments");
  assert.equal(routeTemplate("GET", "/repos/acme/widgets/commits/c0ffee1/status"), "GET /repos/{owner}/{repo}/commits/{param}/status");
  assert.equal(routeTemplate("POST", "/graphql"), "POST /graphql");
  assert.equal(routeTemplate("GET", "/users/someone"), "GET /users/{username}");
});

test("the hour's line gives each route used and free, the top ten in order, the rest as one number and the dropped answers", () => {
  const { clock, logs, etag, counts } = setup();
  counts.count(CHECK_RUNS, 200);
  for (let i = 0; i < 9; i++) counts.count(CHECK_RUNS, 304);
  for (let r = 0; r < 11; r++) for (let i = 0; i <= r; i++) counts.count(`GET /r${String(r).padStart(2, "0")}`, 200);
  for (const k of ["a", "b", "c", "d"]) etag.set(k, { etag: '"e"', status: 200, statusText: "OK", headers: [], body: new ArrayBuffer(1) });
  counts.tick();
  assert.equal(logs.length, 0, "nothing is logged before the hour ends");
  clock.now = new Date("2026-12-24T15:00:00Z");
  counts.tick();
  counts.tick();
  assert.equal(logs.length, 1);
  const top = Array.from({ length: 10 }, (_, i) => `GET /r${String(10 - i).padStart(2, "0")} ${11 - i} used 0 free`);
  assert.equal(logs[0], `github requests (worker, hour): ${top.join(", ")}; the rest 2 used; 2 ETag answers dropped`);
});

test("each hour's line counts only that hour, dropped answers included", () => {
  const { clock, logs, etag, counts } = setup();
  counts.count(CHECK_RUNS, 200);
  clock.now = new Date("2026-12-24T15:00:00Z");
  counts.tick();
  for (const k of ["a", "b", "c"]) etag.set(k, { etag: '"e"', status: 200, statusText: "OK", headers: [], body: new ArrayBuffer(1) });
  clock.now = new Date("2026-12-24T16:00:00Z");
  counts.tick();
  assert.deepEqual(logs, [
    `github requests (worker, hour): ${CHECK_RUNS} 1 used 0 free; the rest 0 used; 0 ETag answers dropped`,
    "github requests (worker, hour): ; the rest 0 used; 1 ETag answers dropped",
  ]);
});

test("a stop at 10% logs once, the limit once more, and the first answer after the reset what was left", () => {
  const { clock, logs, counts } = setup();
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(501));
  assert.equal(logs.length, 0, "above 10% nothing is logged");
  counts.answered("1", answer(500));
  counts.answered("1", answer(37));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^github requests \(worker, stop\): /);
  counts.answered("1", answer(0, { refused: true }));
  counts.answered("1", answer(0, { refused: true }));
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^github requests \(worker, limit\): /);
  clock.now = new Date("2026-12-24T15:11:00Z");
  counts.answered("1", answer(4999, { reset: new Date("2026-12-24T16:11:00Z") }));
  counts.answered("1", answer(4998, { reset: new Date("2026-12-24T16:11:00Z") }));
  assert.equal(logs.filter((l) => l.includes("reset")).length, 1);
  assert.ok(logs.includes("github requests (worker, reset): 0 left before the reset"));
});

test("the reset line gives what the last answer before the reset left", () => {
  const { clock, logs, counts } = setup();
  counts.answered("1", answer(485, { reset: new Date("2026-12-24T14:30:00Z") }));
  counts.answered("1", answer(37, { reset: new Date("2026-12-24T14:30:00Z") }));
  clock.now = new Date("2026-12-24T14:31:00Z");
  counts.answered("1", answer(4999, { reset: new Date("2026-12-24T15:31:00Z") }));
  assert.equal(logs.at(-1), "github requests (worker, reset): 37 left before the reset");
});

const usedIn = (line: string | undefined) => Number(/ (\d+) used/.exec(line ?? "")?.[1]);

test("an answer with nothing left logs the limit line though GitHub refused nothing, and the reset line then gives 0", () => {
  const { clock, logs, counts } = setup();
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(1));
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(0));
  assert.deepEqual(logs.map((l) => /\(worker, (\w+)\)/.exec(l)?.[1]), ["stop", "limit"]);
  assert.equal(usedIn(logs[1]), 2);
  clock.now = new Date("2026-12-24T15:11:00Z");
  counts.answered("1", answer(4999, { reset: new Date("2026-12-24T16:11:00Z") }));
  assert.equal(logs.at(-1), "github requests (worker, reset): 0 left before the reset");
});

test("a hold with nothing left, learnt from another process, logs the limit line once; one with requests left logs none", () => {
  const { clock, logs, counts } = setup();
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(480));
  counts.held("1", { until: new Date("2026-12-24T14:06:00Z"), remaining: 480 });
  assert.equal(logs.length, 1, "a secondary limit's hold, with requests left, isn't the limit");
  counts.held("1", { until: new Date("2026-12-24T15:10:00Z"), remaining: 0 });
  counts.held("1", { until: new Date("2026-12-24T15:10:00Z"), remaining: 0 });
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^github requests \(worker, limit\): /);
  clock.now = new Date("2026-12-24T15:11:00Z");
  counts.answered("1", answer(4999, { reset: new Date("2026-12-24T16:11:00Z") }));
  assert.equal(logs.at(-1), "github requests (worker, reset): 0 left before the reset");
});

test("the stop and limit lines count GitHub's window, so a clock hour ending between them leaves their difference what was used after the stop", () => {
  const { clock, logs, counts } = setup("2026-12-24T14:50:00Z");
  const reset = new Date("2026-12-24T15:29:00Z");
  for (let i = 0; i < 900; i++) {
    counts.count(CHECK_RUNS, 200);
    counts.answered("1", answer(1399 - i, { reset }));
  }
  clock.now = new Date("2026-12-24T15:05:00Z");
  for (let i = 0; i < 485; i++) {
    counts.count(CHECK_RUNS, 200);
    counts.answered("1", answer(499 - i, { reset }));
  }
  counts.answered("1", answer(0, { reset, refused: true }));
  const line = (kind: string) => logs.find((l) => l.includes(`(worker, ${kind})`));
  assert.equal(usedIn(line("stop")), 900);
  assert.equal(usedIn(line("hour")), 900, "the hour line still covers the clock hour");
  assert.equal(usedIn(line("limit")) - usedIn(line("stop")), 485);
});

test("a new window starts the stop's count over, keeping the request whose answer started it", () => {
  const { clock, logs, counts } = setup();
  const old = new Date("2026-12-24T14:20:00Z");
  const next = new Date("2026-12-24T15:19:59Z");
  for (let i = 0; i < 3; i++) {
    counts.count(CHECK_RUNS, 200);
    counts.answered("1", answer(4000 - i, { reset: old }));
  }
  // The clock is a second behind GitHub's, so the new window's first answer comes just before the old reset.
  clock.now = new Date("2026-12-24T14:19:59Z");
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(4999, { reset: next }));
  clock.now = new Date("2026-12-24T14:25:00Z");
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(400, { reset: next }));
  assert.equal(usedIn(logs.find((l) => l.includes("(worker, stop)"))), 2);
});

test("once the clock passes the window's reset, the next request starts a new window", () => {
  const { clock, logs, counts } = setup();
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(4000, { reset: new Date("2026-12-24T14:20:00Z") }));
  clock.now = new Date("2026-12-24T14:21:00Z");
  counts.count(CHECK_RUNS, 200);
  counts.answered("1", answer(400, { reset: new Date("2026-12-24T15:21:00Z") }));
  assert.equal(usedIn(logs.find((l) => l.includes("(worker, stop)"))), 1);
});

test("a fault in the counting is logged once and thrown to no caller", () => {
  const clock = { now: new Date("2026-12-24T14:05:00Z") };
  const counts = new GitHubRequestCounts({ process: "worker", now: () => clock.now, log: () => { throw new Error("log broke"); } });
  const errors: unknown[][] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    counts.count(CHECK_RUNS, 200);
    counts.answered("1", answer(400));
    counts.held("1", { until: new Date("2026-12-24T15:10:00Z"), remaining: 0 });
    clock.now = new Date("2026-12-24T15:05:00Z");
    counts.count(CHECK_RUNS, 200);
  } finally {
    console.error = error;
  }
  assert.equal(errors.length, 1);
});
