import assert from "node:assert/strict";
import { test } from "node:test";
import { githubFailed } from "./errors.ts";
import { GitHubRequestCounts } from "./request-counts.ts";
import { boardKey, GitHubRateLimits, githubOctokit, holdOf, jwtApp, scopeHold, RATE_LIMIT_LINE, RateLimited, rateLimited, SHARED_REFRESH_MS, type HoldStore, type RateLimitHold } from "./rate-limit.ts";

const at = (hhmm: string, s = 0) => new Date(new Date(`2026-12-24T${hhmm}:00Z`).getTime() + s * 1000);
const epoch = (d: Date) => String(Math.floor(d.getTime() / 1000));

function tracker(start = at("14:00")) {
  const t = { now: start, logs: [] as string[] };
  const limits = new GitHubRateLimits({ now: () => t.now, log: (l) => t.logs.push(l) });
  return { t, limits };
}

const budget = (limit: number, remaining: number, reset: Date) => ({
  status: 200,
  headers: { "x-ratelimit-limit": String(limit), "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": epoch(reset) },
});

test("an installation with more than 10% of its budget left isn't held", () => {
  const { limits } = tracker();
  limits.record("acme", budget(5000, 501, at("14:30")));
  assert.equal(limits.backgroundHold("acme"), null);
  assert.equal(limits.limitReached("acme"), null);
});

test("at or below 10% left, background reads hold until the reset, logged once, and the cell API isn't held", () => {
  const { t, limits } = tracker();
  limits.record("acme", budget(5000, 500, at("14:30")));
  const hold = limits.backgroundHold("acme");
  assert.deepEqual(hold, { installation: "acme", until: at("14:30"), remaining: 500, limit: 5000 });
  limits.backgroundHold("acme");
  t.now = at("14:20");
  limits.backgroundHold("acme");
  assert.equal(t.logs.length, 1);
  assert.match(t.logs[0], /acme/);
  assert.match(t.logs[0], /\b500\b/);
  assert.match(t.logs[0], /2026-12-24T14:30:00\.000Z/);
  assert.equal(limits.limitReached("acme"), null);
  t.now = at("14:30", 1);
  assert.equal(limits.backgroundHold("acme"), null);
});

test("one installation's hold doesn't hold another", () => {
  const { limits } = tracker();
  limits.record("acme", budget(5000, 10, at("14:30")));
  limits.record("globex", budget(5000, 4000, at("14:30")));
  assert.ok(limits.backgroundHold("acme"));
  assert.equal(limits.backgroundHold("globex"), null);
  assert.equal(limits.backgroundHold("initech"), null);
});

test("#1165: a scope is held while its installation or the owner's board token is, until the later reset", () => {
  const { t, limits } = tracker(at("14:10"));
  limits.record("acme", budget(5000, 4800, at("14:30")));
  assert.equal(scopeHold({ limits, installation: "acme", board: boardKey("octo") }), null);
  limits.record(boardKey("octo"), budget(5000, 400, at("14:45")));
  assert.equal(scopeHold({ limits, installation: "acme" }), null, "a scope whose board calls go on the installation keeps only its hold");
  assert.equal(scopeHold({ limits, installation: "acme", board: boardKey("octo") })?.until.toISOString(), at("14:45").toISOString());
  limits.record("acme", budget(5000, 100, at("14:30")));
  assert.equal(scopeHold({ limits, installation: "acme", board: boardKey("octo") })?.until.toISOString(), at("14:45").toISOString());
  t.now = at("14:46");
  assert.equal(scopeHold({ limits, installation: "acme", board: boardKey("octo") }), null);
});

test("#1165: a scope with several owners' board tokens is held while any one of them is", () => {
  const { limits } = tracker(at("14:10"));
  const scope = { limits, installation: "acme", boards: [boardKey("octo"), boardKey("hubot")] };
  limits.record("acme", budget(5000, 4800, at("14:30")));
  limits.record(boardKey("octo"), budget(5000, 4800, at("14:30")));
  assert.equal(scopeHold(scope), null);
  limits.record(boardKey("hubot"), budget(5000, 300, at("14:50")));
  assert.equal(scopeHold(scope)?.until.toISOString(), at("14:50").toISOString());
  assert.equal(scopeHold({ limits, installation: "acme", boards: [] }), null);
});

test("#1165: a hold's line says the scheduler claims nothing, and names the owner's board token as one", () => {
  const { limits, t } = tracker(at("14:10"));
  limits.record(boardKey("octo"), budget(5000, 400, at("14:30")));
  limits.backgroundHold(boardKey("octo"));
  assert.equal(t.logs.length, 1);
  assert.match(t.logs[0], /owner octo's board token/);
  assert.doesNotMatch(t.logs[0], /installation/);
  assert.match(t.logs[0], /scheduler claims no item/);
  assert.match(t.logs[0], /2026-12-24T14:30:00\.000Z/);
});

test("a refusal with nothing left holds every request until the reset", () => {
  const { t, limits } = tracker(at("14:20"));
  limits.record("acme", { status: 403, headers: new Headers({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(at("14:30")) }), message: "API rate limit exceeded" });
  assert.equal(limits.limitReached("acme")?.until.toISOString(), at("14:30").toISOString());
  assert.ok(limits.backgroundHold("acme"));
  t.now = at("14:31");
  assert.equal(limits.limitReached("acme"), null);
  assert.equal(limits.backgroundHold("acme"), null);
});

test("a 429's retry-after holds every request until it has passed", () => {
  const { t, limits } = tracker();
  limits.record("acme", { status: 429, headers: { "retry-after": "60" } });
  t.now = at("14:00", 59);
  assert.equal(limits.limitReached("acme")?.until.toISOString(), at("14:01").toISOString());
  assert.ok(limits.backgroundHold("acme"));
  t.now = at("14:01", 1);
  assert.equal(limits.limitReached("acme"), null);
  assert.equal(limits.backgroundHold("acme"), null);
});

test("the secondary rate limit's message without a retry-after waits a minute", () => {
  const { t, limits } = tracker();
  limits.record("acme", { status: 403, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" }, message: "You have exceeded a secondary rate limit." });
  assert.equal(limits.backgroundHold("acme")?.until.toISOString(), at("14:01").toISOString());
  t.now = at("14:01", 1);
  assert.equal(limits.backgroundHold("acme"), null);
});

test("a 403 for anything else, with budget left, holds nothing", () => {
  const { limits } = tracker();
  limits.record("acme", { status: 403, headers: budget(5000, 4000, at("14:30")).headers, message: "Resource not accessible by integration" });
  assert.equal(limits.backgroundHold("acme"), null);
  assert.equal(limits.limitReached("acme"), null);
});

test("an answer with budget again after a low one lifts the hold", () => {
  const { limits } = tracker();
  limits.record("acme", budget(5000, 100, at("14:30")));
  limits.record("acme", budget(5000, 4999, at("15:00")));
  assert.equal(limits.backgroundHold("acme"), null);
});

test("hold waits out a short retry-after, and throws RateLimited for a long one", async () => {
  const slept: number[] = [];
  const t = { now: at("14:00") };
  const limits = new GitHubRateLimits({ now: () => t.now, log: () => {}, sleep: async (ms) => void slept.push(ms) });
  await limits.hold("acme");
  limits.record("acme", { status: 429, headers: { "retry-after": "20" } });
  await limits.hold("acme");
  limits.record("acme", { status: 429, headers: { "retry-after": "600" } });
  await assert.rejects(limits.hold("acme"), (e: unknown) => rateLimited(e) && e.hold.until.toISOString() === at("14:10").toISOString());
  assert.deepEqual(slept, [20_000]);
});

test("RateLimited names GitHub's rate limit and the reset time", () => {
  const e = new RateLimited({ installation: "acme", until: at("14:30"), remaining: 0, limit: 5000 });
  assert.match(e.message, /GitHub's rate limit was reached/);
  assert.match(e.message, /2026-12-24T14:30:00\.000Z/);
});

test("the worker's line names the pacing", () => {
  assert.match(RATE_LIMIT_LINE, /rate limit/i);
});

test("githubOctokit holds before the time limit starts and records GitHub's answer", async () => {
  const t = { ms: 0, now: at("14:00") };
  const limits = new GitHubRateLimits({ now: () => t.now, log: () => {} });
  limits.hold = async () => {
    t.ms += 45_000;
  };
  const deadlines: number[] = [];
  const fake = (async () => {
    t.ms += 2_000;
    return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
      status: 403, headers: { "content-type": "application/json", "retry-after": "90", "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" },
    });
  }) as unknown as typeof fetch;
  const Kit = githubOctokit({ limits, installation: "acme", fetch: fake, timeout: (ms) => (deadlines.push(t.ms + ms), new AbortController().signal) });
  const error = await new Kit({ auth: "ghs_test" }).request("GET /repos/{owner}/{repo}", { owner: "o", repo: "r" }).then(() => null, (e: unknown) => e);
  assert.deepEqual(deadlines, [75_000]);
  assert.ok(error instanceof RateLimited, `a refusal is thrown as RateLimited, not ${String(error)}`);
  assert.ok(!githubFailed(error));
  assert.equal(limits.backgroundHold("acme")?.until.toISOString(), at("14:01", 30).toISOString());
});

test("each resource's budget is kept apart, so a GraphQL answer doesn't lift a low REST budget's hold", () => {
  const { t, limits } = tracker();
  const on = (resource: string, remaining: number) => ({ status: 200, headers: { ...budget(5000, remaining, at("14:30")).headers, "x-ratelimit-resource": resource } });
  limits.record("acme", on("core", 400));
  limits.record("acme", on("graphql", 4900));
  assert.equal(limits.backgroundHold("acme")?.remaining, 400);
  limits.record("acme", { status: 403, headers: on("core", 0).headers, message: "API rate limit exceeded" });
  limits.record("acme", on("graphql", 4800));
  assert.equal(limits.limitReached("acme")?.until.toISOString(), at("14:30").toISOString());
  t.now = at("14:31");
  assert.equal(limits.limitReached("acme"), null);
  assert.equal(limits.backgroundHold("acme"), null);
});

/** A paced Octokit for "acme" over a fake GitHub answering `answer`, with the paths that reached it. */
function paced(answer: (path: string) => Response, start = at("14:10")) {
  const sent: string[] = [];
  const t = { now: start };
  const limits = new GitHubRateLimits({ now: () => t.now, log: () => {}, sleep: async () => {} });
  const fake = (async (input: unknown) => {
    const path = new URL(String(input)).pathname;
    sent.push(path);
    return answer(path);
  }) as typeof fetch;
  const Kit = githubOctokit({ limits, installation: "acme", fetch: fake });
  return { sent, t, limits, kit: new Kit({ auth: "ghs_test" }) };
}
const json = (body: unknown, status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const counts = (remaining: number, reset = at("14:30")) => ({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": epoch(reset) });

test("a request made during a hold longer than a minute isn't sent, and throws RateLimited", async () => {
  const { sent, limits, kit } = paced(() => json({}, 200, counts(4000)));
  limits.record("acme", { status: 403, headers: counts(0), message: "API rate limit exceeded" });
  const error = await kit.request("GET /repos/{owner}/{repo}/pulls/57", { owner: "o", repo: "r" }).then(() => null, (e: unknown) => e);
  assert.deepEqual(sent, []);
  assert.ok(error instanceof RateLimited);
  assert.equal(error.hold.until.toISOString(), at("14:30").toISOString());
});

test("the refused request itself throws RateLimited, naming the reset", async () => {
  const { kit } = paced(() => json({ message: "API rate limit exceeded" }, 403, counts(0, at("14:30"))));
  const error = await kit.request("GET /repos/{owner}/{repo}/pulls/57", { owner: "o", repo: "r" }).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof RateLimited, String(error));
  assert.match(error.message, /2026-12-24T14:30:00\.000Z/);
});

test("a 403 for anything else stays Octokit's error", async () => {
  const { kit } = paced(() => json({ message: "Resource not accessible by integration" }, 403, counts(4000)));
  const error = await kit.request("GET /repos/{owner}/{repo}/pulls/57", { owner: "o", repo: "r" }).then(() => null, (e: unknown) => e);
  assert.ok(!rateLimited(error));
  assert.equal((error as { status?: number }).status, 403);
});

test("GraphQL's secondary rate limit, answered with 200, holds the installation and throws RateLimited", async () => {
  const { limits, kit } = paced(() => json({ errors: [{ type: "RATE_LIMITED", message: "You have exceeded a secondary rate limit." }] }, 200, { ...counts(4200), "x-ratelimit-resource": "graphql", "retry-after": "120" }));
  const error = await kit.graphql("{ viewer { login } }").then(() => null, (e: unknown) => e);
  assert.equal(limits.limitReached("acme")?.until.toISOString(), at("14:12").toISOString());
  assert.ok(error instanceof RateLimited, String(error));
});

test("an issue body that names the secondary rate limit isn't a refusal", async () => {
  const { limits, kit } = paced(() => json({ data: { node: { body: "You have exceeded a secondary rate limit." } } }, 200, { ...counts(4200), "x-ratelimit-resource": "graphql" }));
  await kit.graphql("{ node(id: \"x\") { ... on Issue { body } } }");
  assert.equal(limits.backgroundHold("acme"), null);
});

test("the App's own GET /repos/{owner}/{repo}/installation doesn't lift the installation's hold", async () => {
  const { limits, kit } = paced(() => json({ permissions: {} }, 200, counts(4990)));
  limits.record("acme", { status: 200, headers: counts(400) });
  await kit.request("GET /repos/{owner}/{repo}/installation", { owner: "o", repo: "r" });
  assert.ok(limits.backgroundHold("acme"));
});

test("a refusal's hold goes to the store, and another process's tracker keeps to it once it refreshes", async () => {
  const rows: RateLimitHold[] = [];
  const store: HoldStore = { save: async (h) => void rows.push(h), load: async (now) => rows.filter((h) => h.until > now) };
  const t = { now: at("14:00") };
  const cellApi = new GitHubRateLimits({ now: () => t.now, log: () => {}, store });
  const worker = new GitHubRateLimits({ now: () => t.now, log: () => {}, store });
  cellApi.record("acme", { status: 429, headers: { "retry-after": "60" } });
  await new Promise((r) => setImmediate(r));
  assert.equal(rows.length, 1);
  assert.equal(worker.backgroundHold("acme"), null);
  await worker.refresh();
  assert.equal(worker.backgroundHold("acme")?.until.toISOString(), at("14:01").toISOString());
  assert.equal(worker.limitReached("acme")?.until.toISOString(), at("14:01").toISOString());
  t.now = at("14:01", 1);
  assert.equal(worker.backgroundHold("acme"), null);
});

test("share reads the store every SHARED_REFRESH_MS until its stop runs, and a read that fails after that prints nothing (#1184)", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const printed = t.mock.method(console, "error", () => {});
  const reads: ((e: Error) => void)[] = [];
  const store: HoldStore = { save: async () => {}, load: () => new Promise((_, reject) => void reads.push(reject)) };
  const now = { now: at("14:00") };
  const stop = new GitHubRateLimits({ now: () => now.now, log: () => {}, store }).share();
  const settled = () => new Promise((r) => setImmediate(r));
  assert.equal(reads.length, 1);
  reads[0](new Error("the database is away"));
  await settled();
  assert.equal(printed.mock.callCount(), 1, "a running process says that a read failed");
  t.mock.timers.tick(SHARED_REFRESH_MS);
  assert.equal(reads.length, 2);
  stop();
  reads[1](new Error("the database has closed"));
  await settled();
  assert.equal(printed.mock.callCount(), 1, "the read under way at the stop failed and said so");
  t.mock.timers.tick(10 * SHARED_REFRESH_MS);
  assert.equal(reads.length, 2, "it read the store again after its stop");
});

test("a low budget isn't shared, since each process learns the count from its own answers", async () => {
  const rows: RateLimitHold[] = [];
  const store: HoldStore = { save: async (h) => void rows.push(h), load: async () => rows };
  const limits = new GitHubRateLimits({ now: () => at("14:00"), log: () => {}, store });
  limits.record("acme", budget(5000, 400, at("14:30")));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(rows, []);
});

test("the tracker counts from a 304's own headers, not the remembered answer's, since the ETag layer is outside the pacing", async () => {
  const now = at("14:00");
  const reset = epoch(at("14:30"));
  const answers = [
    new Response('{"id":1}', { status: 200, headers: { "content-type": "application/json", etag: '"a"', "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": reset } }),
    new Response(null, { status: 304, headers: { etag: '"a"', "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "400", "x-ratelimit-reset": reset } }),
  ];
  const asked: (string | null)[] = [];
  const github = (async (_url: string, init: RequestInit) => {
    asked.push(new Headers(init.headers).get("if-none-match"));
    return answers.shift()!;
  }) as typeof fetch;
  const limits = new GitHubRateLimits({ now: () => now, log: () => {} });
  const kit = new (githubOctokit({ limits, installation: "826", fetch: github }))({ auth: "test" });
  for (let i = 0; i < 2; i++) assert.equal((await kit.request("GET /repos/{owner}/{repo}", { owner: "o", repo: "r" })).status, 200);
  assert.deepEqual(asked, [null, '"a"']);
  assert.equal(limits.backgroundHold("826")?.remaining, 400);
});

test("#1166: holdOf answers the hold a refusal announces, and null for an answer that refuses nothing", () => {
  const now = at("14:20");
  assert.equal(holdOf("acme", { status: 429, headers: { "retry-after": "300" } }, now)?.until.toISOString(), at("14:25").toISOString());
  assert.equal(holdOf("acme", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(at("14:30")) } }, now)?.until.toISOString(), at("14:30").toISOString());
  assert.equal(holdOf("acme", { status: 403, headers: { "x-ratelimit-remaining": "4000" }, message: "Resource not accessible" }, now), null);
});

test("#1166: a hold kept from another process holds background reads and the cell API until its time, and a sooner one changes nothing", () => {
  const { t, limits } = tracker(at("14:20"));
  limits.keep({ installation: "acme", until: at("14:25"), remaining: null, limit: null });
  limits.keep({ installation: "acme", until: at("14:22"), remaining: null, limit: null });
  assert.equal(limits.backgroundHold("acme")?.until.toISOString(), at("14:25").toISOString());
  assert.equal(limits.limitReached("acme")?.until.toISOString(), at("14:25").toISOString());
  t.now = at("14:25");
  assert.equal(limits.limitReached("acme"), null);
});

test("#1168: the JWT-only App refuses to hand out an installation's client, which would keep to no hold", async () => {
  const app = jwtApp("1", "not a key");
  await assert.rejects(app.getInstallationOctokit(1), /only signs as the App itself/);
  const Kit = (app.octokit as unknown as { constructor: new (o: unknown) => unknown }).constructor;
  assert.throws(() => new Kit({ auth: { appId: "1", privateKey: "x", installationId: 1 } }), /only signs as the App itself/);
});

test("#1318: a request made with the owner's board token isn't counted in the installation's count line", async () => {
  const clock = { now: at("14:00") };
  const logs: string[] = [];
  const tally = new GitHubRequestCounts({ process: "worker", now: () => clock.now, log: (l) => logs.push(l) });
  const github = (async () => json({ data: {} }, 200, counts(4000))) as typeof fetch;
  const limits = new GitHubRateLimits({ now: () => clock.now, log: () => {}, counts: tally });
  const board = new (githubOctokit({ limits, installation: boardKey("owner"), fetch: github }))({ auth: "test" });
  await board.request("POST /graphql", { query: "{ viewer { login } }" });
  const app = new (githubOctokit({ limits, installation: "826", fetch: github }))({ auth: "test" });
  await app.request("GET /repos/{owner}/{repo}", { owner: "o", repo: "r" });
  clock.now = at("15:00");
  tally.tick();
  assert.deepEqual(logs, ["github requests (worker, hour): GET /repos/{owner}/{repo} 1 used 0 free; the rest 0 used; 0 ETag answers dropped"]);
});

/** #1318: a worker's tracker with counts, on a fake GitHub that takes one off the budget per answer and refuses at 0. */
function counted(now: string, reset: string, left: number) {
  const c = { now: at(now), left };
  const logs: string[] = [];
  const github = (async () => {
    const refuse = c.left === 0;
    if (!refuse) c.left--;
    return json(refuse ? { message: "API rate limit exceeded" } : {}, refuse ? 403 : 200, counts(c.left, at(reset)));
  }) as typeof fetch;
  const requestCounts = new GitHubRequestCounts({ process: "worker", now: () => c.now, log: (l) => logs.push(l) });
  const limits = new GitHubRateLimits({ now: () => c.now, log: () => {}, counts: requestCounts });
  const kit = new (githubOctokit({ limits, installation: "1", fetch: github }))({ auth: "t" });
  const ask = async (n: number) => {
    for (let i = 0; i < n; i++) await kit.request("GET /repos/{owner}/{repo}/pulls", { owner: "o", repo: "r" }).catch(() => {});
  };
  return { c, logs, limits, ask };
}

test("#1318: the process that uses the last request logs its limit line, though the tracker then sends nothing for GitHub to refuse", async () => {
  const { logs, ask } = counted("14:05", "14:40", 503);
  await ask(600);
  assert.equal(logs.filter((l) => l.includes(", limit)")).length, 1, logs.join("\n"));
});

test("#1318: a process that learns of the limit from another process logs its limit line", async () => {
  const { logs, limits, ask } = counted("14:05", "14:40", 501);
  await ask(100);
  limits.keep({ installation: "1", until: at("14:40"), remaining: 0, limit: 5000 });
  await ask(5);
  assert.equal(logs.filter((l) => l.includes(", limit)")).length, 1, logs.join("\n"));
});

test("#1318: a process that reads the limit from the hold store logs its limit line once", async () => {
  const { c, logs, ask } = counted("14:05", "14:40", 501);
  const store: HoldStore = { save: async () => {}, load: async () => [{ installation: "1", until: at("14:40"), remaining: 0, limit: 5000 }] };
  const requestCounts = new GitHubRequestCounts({ process: "API", now: () => c.now, log: (l) => logs.push(l) });
  const limits = new GitHubRateLimits({ now: () => c.now, log: () => {}, store, counts: requestCounts });
  await ask(1);
  await limits.refresh();
  c.now = at("14:06");
  await limits.refresh();
  assert.equal(logs.filter((l) => l.includes("(API, limit)")).length, 1, logs.join("\n"));
});

test("#1318: a fault in the counting fails no request", async () => {
  const requestCounts = new GitHubRequestCounts({ process: "worker", log: () => { throw new Error("log broke"); } });
  const github = (async () => json({}, 201, counts(500, new Date(Date.now() + 600_000)))) as typeof fetch;
  const kit = new (githubOctokit({ limits: new GitHubRateLimits({ counts: requestCounts }), installation: "1", fetch: github }))({ auth: "t" });
  const error = console.error;
  console.error = () => {};
  try {
    await kit.request("POST /repos/{owner}/{repo}/pulls", { owner: "o", repo: "r", head: "h", base: "main" });
  } finally {
    console.error = error;
  }
});
