// Step definitions for features/pbi-418-bff-start-keeps-its-port.feature.
//
// "The scenario starts its BFF against that provider as its issuer" runs startScenarioBff in
// features/steps/pbi-288.steps.ts, the same step "the BFF is running against that provider as its issuer" runs for PBI
// 288's, PBI 289's and PBI 278's scenarios, and records whether it passed or failed and how. It hooks in:
//   picked  runs with each port the step picks for the BFF, after the pick and before the BFF starts on it. A scenario's
//           other program takes the port there, which is both after the pick and before the BFF binds it, and before
//           the BFF starts. The step is expected to pick its ports through this hook, the first one and any it moves to.
//   up      runs once the step counts the BFF as up, with the port. It records, at that moment, whether the BFF the
//           step started is still running and whether the port is one an other program holds.
//   env     the BFF's settings over the step's own, such as no BFF_SESSION_KEY or an API_URL that isn't an address.
//   main    features/fixtures/pbi-418-silent-bff.ts in the BFF's place, a program that neither listens nor exits.
// The step is expected, after this item, to leave in c.port the port the BFF it started is up on, to say "never
// answered on port <port>" when the BFF it started never comes up, and to fail with the BFF's output when the BFF exits
// for any reason other than a taken port.
// An "other program" is an HTTP server in this process that listens on every address of a port the step picked. It
// records every call it gets and answers each one 200 with the header x-pbi-418-other, so a call it answered can't pass
// for the BFF's. The BFF says which port it listens on in its startup line, "the BFF is listening on port <port>", and
// a Then that asks which port the BFF answers on reads that line from the BFF the scenario started.
// The @local scenario runs `npm run bdd` in a scratch copy of the repo, as PBI 390's @local scenarios do, and reads each
// run's report.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { answers, Browser, cleanUp, ctx as shared, signIn, startScenarioBff, type Ctx as Shared, type Seen, type StartHooks } from "./pbi-288.steps.ts";
import { ctx as pbi390, runInScratch, type Run } from "./pbi-390.steps.ts";
import { long } from "./pbi-8.steps.ts";

const SILENT_BFF = join(process.cwd(), "features", "fixtures", "pbi-418-silent-bff.ts");
const MARK = "x-pbi-418-other";
const ownerRun = { timeout: 12 * 60 * 60_000 };

type Other = { port: number; server: Server; calls: { method: string; path: string }[] };
type Up = { port: number; bffRunning: boolean; heldByOther: boolean };
type Ctx = {
  /** How many of the ports the step picks an other program takes, the first so many. */
  take: number;
  others: Other[];
  hooks: StartHooks;
  /** How the start step ended: undefined while it hasn't run, null when it passed, the error when it failed. */
  start?: Error | null;
  ups: Up[];
  /** The port the BFF was up on after the first start, before any restart. */
  firstPort?: number;
  /** The BFF's process from the first start, kept so a Then can tell the restarted one from it. */
  firstBff?: Shared["bff"];
  call?: Seen;
  runs?: Run[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi418?: Ctx };
  w.pbi418 ??= { take: 0, others: [], hooks: {}, ups: [] };
  return w.pbi418;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

After({ tags: "@pbi-418", ...long }, async function () {
  const c = (this as { pbi418?: Ctx }).pbi418;
  await cleanUp(shared(this));
  for (const o of c?.others ?? []) if (o.server.listening) await new Promise<void>((resolve) => o.server.close(() => resolve()));
});

/** Takes `port` with an HTTP server that records every call it gets. */
async function takePort(c: Ctx, port: number): Promise<void> {
  const o: Other = { port, server: createServer(), calls: [] };
  o.server.on("request", (req, res) => {
    o.calls.push({ method: req.method ?? "", path: req.url ?? "" });
    res.writeHead(200, { [MARK]: "1", "content-type": "application/json" }).end("{}");
  });
  const err = await new Promise<Error | null>((resolve) => {
    o.server.once("error", resolve);
    o.server.listen({ port, exclusive: true }, () => resolve(null));
  });
  // Another worker's server can take the port between the pick and this listen. The port is then taken before the BFF
  // binds it all the same, which is what the scenario sets up, so it counts as taken. That server's calls can't be seen.
  const inUse = (err as NodeJS.ErrnoException | null)?.code === "EADDRINUSE";
  assert.ok(!err || inUse, `the other program couldn't take port ${port}: ${err?.message}`);
  c.others.push(o);
}

function takeFirst(world: object, n: number): void {
  const c = ctx(world);
  c.take = n;
  let picks = 0;
  c.hooks.picked = async (port) => {
    picks += 1;
    if (picks <= c.take) await takePort(c, port);
  };
  assert.ok(c.hooks.picked, "the other program isn't set to take a port");
}

const takenPorts = (c: Ctx) => c.others.map((o) => o.port);

/** Waits up to `ms` for the BFF the scenario started to say which port it listens on, or to exit. */
async function bffPort(s: Shared, ms = 10_000): Promise<number | undefined> {
  const b = s.bff;
  if (!b) return undefined;
  const listening = /the BFF is listening on port (\d+)/;
  const end = Date.now() + ms;
  while (b.exit === undefined && !listening.test(b.out) && Date.now() < end) await sleep(100);
  const m = listening.exec(b.out);
  return m ? Number(m[1]) : undefined;
}

/** Asserts the BFF the scenario started is running and listening on a port, and gives back that port. */
async function runningOn(s: Shared): Promise<number> {
  const b = s.bff;
  assert.ok(b, "the scenario started no BFF, or it has been stopped");
  const port = await bffPort(s);
  assert.equal(b.exit, undefined, `the BFF the scenario started has exited (${JSON.stringify(b.exit)}): ${b.out}`);
  assert.ok(port !== undefined, `the BFF the scenario started never said it listens on a port: ${b.out}`);
  assert.equal(s.port, port, `the BFF listens on port ${port}, but the scenario's later steps call port ${s.port}`);
  assert.ok(await answers(port), `nothing answers on port ${port}, the port the BFF says it listens on`);
  return port;
}

function startResult(c: Ctx): Error | null {
  assert.ok(c.start !== undefined, "the start step never ran");
  return c.start;
}

function startFailure(c: Ctx): Error {
  const e = startResult(c);
  assert.ok(e, "the start step passed");
  return e;
}

// ---- Givens ----

Given("another program will take the port the scenario picks for its BFF, after the pick and before the BFF binds it", function () {
  takeFirst(this, 1);
});

Given("another program will take the port the scenario picks for its BFF, after the pick and before the BFF starts", function () {
  takeFirst(this, 1);
});

Given(
  "another program will take each of the first {int} ports the scenario picks for its BFF, after each pick and before the BFF binds it",
  function (n: number) {
    takeFirst(this, n);
  },
);

Given("the BFF the scenario starts will neither listen on any port nor exit", function () {
  const c = ctx(this);
  c.hooks.main = SILENT_BFF;
  assert.equal(c.hooks.main, SILENT_BFF);
});

Given("the BFF the scenario starts will have no session key", function () {
  const c = ctx(this);
  c.hooks.env = { ...c.hooks.env, BFF_SESSION_KEY: undefined };
  assert.ok("BFF_SESSION_KEY" in c.hooks.env && c.hooks.env.BFF_SESSION_KEY === undefined);
});

Given("the BFF the scenario starts will have the API address {string}", function (address: string) {
  const c = ctx(this);
  c.hooks.env = { ...c.hooks.env, API_URL: address };
  assert.equal(c.hooks.env.API_URL, address);
});

// ---- Whens ----

When("the scenario starts its BFF against that provider as its issuer", long, async function () {
  const c = ctx(this);
  const s = shared(this);
  const hooks: StartHooks = {
    ...c.hooks,
    up: (port) => {
      c.ups.push({ port, bffRunning: !!s.bff && s.bff.exit === undefined, heldByOther: takenPorts(c).includes(port) });
    },
  };
  try {
    await startScenarioBff(s, hooks);
    c.start = null;
    c.firstPort = s.port;
    c.firstBff = s.bff;
  } catch (e) {
    c.start = e instanceof Error ? e : new Error(String(e));
  }
});

When("a browser with no session cookie opens {string} on the BFF", long, async function (path: string) {
  const s = shared(this);
  assert.ok(s.port, "the scenario has no port for its BFF");
  ctx(this).call = await new Browser().request(new URL(path, `http://localhost:${s.port}`));
});

When("{string} tries to sign in through the BFF", long, async function (_user: string) {
  const s = shared(this);
  assert.ok(s.port, "the scenario has no port for its BFF");
  while (s.browsers.length < 1) s.browsers.push(new Browser());
  await signIn(s, s.browsers[0]);
});

const RUN_ARGS = ["--tags", "@pbi-288 or @pbi-289"];

When("the owner runs `npm run bdd -- --tags \"@pbi-288 or @pbi-289\"` {int} times in a row", ownerRun, async function (times: number) {
  const c = ctx(this);
  const workers = pbi390(this).workers ?? null;
  c.runs = [];
  for (let i = 0; i < times; i++) c.runs.push(await runInScratch(this, RUN_ARGS, workers));
});

// ---- Thens: the start step ----

Then("the start step passes", function () {
  const e = startResult(ctx(this));
  assert.equal(e, null, `the start step failed: ${e?.message}`);
});

Then("the start step fails", function () {
  startFailure(ctx(this));
});

Then("the BFF the scenario started is running", long, async function () {
  await runningOn(shared(this));
});

Then("the BFF the scenario started answers on a port other than the one the other program took", long, async function () {
  const c = ctx(this);
  const port = await runningOn(shared(this));
  assert.equal(c.others.length, 1, `${c.others.length} other programs took a port`);
  assert.notEqual(port, c.others[0].port, `the BFF answers on port ${port}, the port the other program took`);
});

Then("the BFF the scenario started answers on a port neither of the other programs took", long, async function () {
  const c = ctx(this);
  const port = await runningOn(shared(this));
  assert.equal(c.others.length, 2, `${c.others.length} other programs took a port`);
  assert.ok(!takenPorts(c).includes(port), `the BFF answers on port ${port}, which another program took (${takenPorts(c).join(", ")})`);
});

Then(
  "when the start step counted the BFF as up, the program answering on the BFF's port was the BFF the scenario started",
  function () {
    const c = ctx(this);
    assert.equal(c.ups.length, 1, `the start step counted the BFF as up ${c.ups.length} times`);
    const [up] = c.ups;
    assert.ok(up.bffRunning, `when the start step counted the BFF as up on port ${up.port}, the BFF it started had exited`);
    assert.ok(!up.heldByOther, `when the start step counted the BFF as up, port ${up.port} was held by the other program`);
  },
);

Then("the failure says the BFF the scenario started never answered on its port", function () {
  const e = startFailure(ctx(this));
  assert.match(e.message, /never answered on port \d+/, `the failure doesn't say the BFF never answered on its port: ${e.message}`);
});

Then("the start step never counted the BFF as up", function () {
  const ups = ctx(this).ups;
  assert.deepEqual(ups.map((u) => u.port), [], "the start step counted the BFF as up");
});

Then("the failure carries the BFF's output, which names the missing session key", function () {
  const e = startFailure(ctx(this));
  assert.match(e.message, /BFF_SESSION_KEY/, `the failure doesn't carry the BFF's output naming BFF_SESSION_KEY: ${e.message}`);
});

Then("the failure carries the BFF's output, which says the API address isn't an address", function () {
  const e = startFailure(ctx(this));
  assert.match(e.message, /API_URL .* isn't an address/, `the failure doesn't carry the BFF's output about API_URL: ${e.message}`);
});

Then("the start step started the BFF only once", function () {
  const n = shared(this).spawns ?? 0;
  assert.equal(n, 1, `the start step started the BFF ${n} times`);
});

// ---- Thens: later steps' calls ----

function bffAnswered(c: Ctx, port: number): void {
  const call = c.call;
  assert.ok(call, "no browser opened a path on the BFF");
  assert.notEqual(call.status, 0, `nothing answered ${call.url.href}: ${call.body}`);
  assert.ok(!call.headers.has(MARK), `the other program answered ${call.url.href}, not the BFF`);
  assert.equal(call.url.port, String(port), `the call went to ${call.url.href}, not to the BFF on port ${port}`);
}

Then("the BFF the scenario started answered that call", long, async function () {
  const c = ctx(this);
  bffAnswered(c, await runningOn(shared(this)));
});

Then("the other program received no call", function () {
  const c = ctx(this);
  assert.ok(c.others.length > 0, "no other program took a port");
  const called = c.others.filter((o) => o.calls.length > 0).map((o) => `port ${o.port}: ${o.calls.map((x) => `${x.method} ${x.path}`).join(", ")}`);
  assert.deepEqual(called, [], "the other program received calls");
});

Then("alice's sign-in succeeds", long, async function () {
  const s = shared(this);
  const b = s.browsers[0];
  assert.ok(b, "no browser tried to sign in");
  const cb = b.callback;
  const last = b.seen.at(-1);
  assert.ok(cb, `the sign-in never reached /auth/callback; it ended at ${last?.url.href} with ${last?.status}: ${last?.body}`);
  assert.ok(!cb.headers.has(MARK), "the other program answered /auth/callback, not the BFF");
  assert.ok(cb.status >= 300 && cb.status < 400 && cb.headers.has("location"), `/auth/callback answered ${cb.status}: ${cb.body}`);
  const to = new URL(cb.headers.get("location")!, cb.url);
  assert.ok(!to.pathname.startsWith("/auth/") && !to.searchParams.has("error"), `the callback sends the browser to ${to.href}`);
  assert.ok(s.provider!.issued.some((i) => i.user === "alice"), "the provider issued alice no tokens");
});

Then("the provider sent the browser back to {string} on the port the BFF started on", long, async function (path: string) {
  const s = shared(this);
  const port = await runningOn(s);
  const auths = s.provider!.authorizations;
  assert.ok(auths.length > 0, "the provider received no authorization request");
  const back = new URL(auths.at(-1)!.get("redirect_uri") ?? "");
  assert.equal(back.pathname, path, `the provider sent the browser back to ${back.href}`);
  assert.equal(back.port, String(port), `the provider sent the browser back to ${back.href}, not to the BFF on port ${port}`);
  const reached = s.browsers[0]?.seen.find((x) => x.url.pathname === path);
  assert.ok(reached && reached.url.port === String(port), `the browser never came back to ${path} on port ${port}`);
});

Then("the BFF the scenario started again answers on the port the BFF first moved to", long, async function () {
  const c = ctx(this);
  const s = shared(this);
  assert.ok(c.firstPort !== undefined, "the first start never passed");
  assert.ok(!takenPorts(c).includes(c.firstPort), `the BFF first came up on port ${c.firstPort}, the port the other program took, not one it moved to`);
  assert.notEqual(s.bff, c.firstBff, "the BFF wasn't started again");
  assert.ok((s.spawns ?? 0) >= 2, "the BFF wasn't started again");
  const port = await runningOn(s);
  assert.equal(port, c.firstPort, `the BFF started again answers on port ${port}, not ${c.firstPort}, the port it first moved to`);
});

Then("the BFF the scenario started again answered that call", long, async function () {
  const c = ctx(this);
  const s = shared(this);
  assert.notEqual(s.bff, c.firstBff, "the BFF wasn't started again");
  bffAnswered(c, await runningOn(s));
});

// ---- Thens: the owner's 10 runs ----

function runs(c: Ctx): Run[] {
  assert.ok(c.runs && c.runs.length > 0, "the owner's runs never ran");
  return c.runs;
}

/** The report's step results, counted by status. */
function statuses(report: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of report.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line) as { testStepFinished?: { testStepResult: { status: string } } };
    const st = m.testStepFinished?.testStepResult.status;
    if (st) out.set(st, (out.get(st) ?? 0) + 1);
  }
  return out;
}

function workersOf(report: string): Set<string> {
  const out = new Set<string>();
  for (const line of report.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line) as { testCaseStarted?: { workerId?: string } };
    if (m.testCaseStarted) out.add(m.testCaseStarted.workerId ?? "none");
  }
  return out;
}

Then("each of the {int} runs exits with code {int}", function (n: number, code: number) {
  const r = runs(ctx(this));
  assert.equal(r.length, n, `${r.length} runs ran`);
  const bad = r.map((x, i) => [i + 1, x.status] as const).filter(([, st]) => st !== code);
  assert.deepEqual(bad.map(([i, st]) => `run ${i} exited ${st}`), []);
});

Then("no run reports a failed, ambiguous, undefined or pending scenario", function () {
  const bad: string[] = [];
  runs(ctx(this)).forEach((x, i) => {
    assert.ok(x.report, `run ${i + 1} wrote no report`);
    const st = statuses(x.report);
    assert.ok((st.get("PASSED") ?? 0) > 0, `run ${i + 1} passed no step`);
    for (const s of ["FAILED", "AMBIGUOUS", "UNDEFINED", "PENDING"]) if (st.get(s)) bad.push(`run ${i + 1}: ${st.get(s)} ${s}`);
  });
  assert.deepEqual(bad, []);
});

Then("each run ran in {int} workers", function (n: number) {
  const bad: string[] = [];
  runs(ctx(this)).forEach((x, i) => {
    const w = workersOf(x.report);
    if (w.has("none") || w.size !== n) bad.push(`run ${i + 1} ran in ${[...w].join(", ") || "no worker"}`);
  });
  assert.deepEqual(bad, []);
});
