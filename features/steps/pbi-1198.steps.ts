// Step definitions for features/pbi-1198-server-start-steps-move-off-a-taken-port.feature.
//
// The named steps start their server through features/support/port-clash.ts's startOnFreePort, and these steps drive
// them through the functions their own files export: PBI 284's startTheApi, PBI 223's ownerTokenTheApiAccepts and
// twoCellApis, PBI 224's openRunDetail, PBI 468's startOwnBff and PBI 829's oneBffStillListening. The scenario's plan
// (port-clash.ts) says which picks "another program" takes, between the pick and the listen, and on which try a server
// fails for another reason. "When the step <step> starts <server>" sets up what the named step needs first, as its own
// scenarios' Givens do, and then runs the step, keeping what it failed with for the Then steps.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { asStep, clashPlanned, clashStepPassed, portClash, releaseTaken, stepFailure } from "../support/port-clash.ts";
import { long } from "./pbi-8.steps.ts";
import { bearer, body, call, ctx as p284, fresh, reply, startIssuer, startTheApi, stopAll, validToken, webhook, WEBHOOK_SECRET } from "./pbi-284.steps.ts";
import { cleanUp as cleanUp223, ctx as p223, ownerTokenTheApiAccepts, twoCellApis } from "./pbi-223.steps.ts";
import { cleanUp as cleanUp224, openedDetail, openRunDetail, runWithSnapshots } from "./pbi-224.steps.ts";
import { cleanUp as cleanUp468, ctx as p468, startOwnBff } from "./pbi-468.steps.ts";
import { cleanUp as cleanUp829, finishedRun, oneBffStillListening, runBffPorts } from "./pbi-829.steps.ts";
import { onTheStepFails, onTheStepPasses } from "./the-step-outcome.steps.ts";

const AUDIENCE = "factory-api";

// `the step passes` and `the step fails` are other items' too, so their one definition each is in
// the-step-outcome.steps.ts. A scenario here is one whose plan has another program take a port, and its step is the
// server start under test.
onTheStepPasses((world) => {
  if (!clashPlanned(world)) return false;
  clashStepPassed(world);
  return true;
});
onTheStepFails((world) => {
  if (!clashPlanned(world)) return false;
  assert.ok(portClash(world).stepRan || p284(world).started, "the step under test didn't run");
  assert.ok(stepFailure(world) !== undefined, "the step passed");
  return true;
});

/** The servers the scenarios name, as the plan and startOnFreePort know them. */
const SERVERS = [
  "the API",
  "the orchestrator API",
  "the cell API service for the local platform",
  "the cell API service outside the local platform",
  "the test's own BFF",
  "a practice scenario's BFF",
] as const;
type ServerName = (typeof SERVERS)[number];
const SERVER = `(${SERVERS.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
/** "the scenario's API" is PBI 284's API, which apiPort picks for. */
const named = (s: string): ServerName => (s === "the scenario's API" ? "the API" : s) as ServerName;

/** The steps the scenarios name: what each needs set up first, as its own scenarios' Givens do, and the step itself. */
const STEPS: Record<string, { servers: ServerName[]; setUp(world: object): Promise<void> | void; run(world: object): Promise<void> }> = {
  [`PBI 284's "the API starts from src/api/main.ts"`]: {
    servers: ["the API"],
    setUp: configureApi,
    async run(world) {
      await startTheApi(world);
      const e = p284(world).startError;
      if (e !== undefined) throw e;
    },
  },
  [`PBI 223's "the owner holds a sign-in token that the orchestrator API accepts"`]: {
    servers: ["the orchestrator API"],
    setUp: (world) => fresh(p284(world)),
    run: ownerTokenTheApiAccepts,
  },
  [`PBI 223's "one cell API service starts for the local platform and another starts outside it"`]: {
    servers: ["the cell API service for the local platform", "the cell API service outside the local platform"],
    setUp: (world) => fresh(p284(world)),
    run: twoCellApis,
  },
  [`PBI 224's "the owner opens Run detail for {string}"`]: {
    servers: ["the orchestrator API"],
    setUp: (world) => runWithSnapshots(world, "Checkout"),
    run: (world) => openRunDetail(world, "Checkout"),
  },
  [`PBI 468's "a BFF the test started itself, outside any BDD run, answering on its port"`]: {
    servers: ["the test's own BFF"],
    setUp: () => {},
    run: startOwnBff,
  },
  [`PBI 829's "one of the run's BFFs is still running and listening on its port after the run ended"`]: {
    servers: ["a practice scenario's BFF"],
    setUp: finishedRun,
    run: oneBffStillListening,
  },
};

function stepNamed(step: string) {
  const s = STEPS[step];
  assert.ok(s, `PBI 1198's steps don't know the step ${step}`);
  return s;
}

After({ tags: "@pbi-1198", ...long }, async function () {
  await releaseTaken(this);
  cleanUp829(this);
  cleanUp468(this);
  await cleanUp224(this);
  await cleanUp223(this);
  await stopAll(this);
});

// ---- the API and its issuer ----

async function configureApi(world: object): Promise<void> {
  const c = p284(world);
  await startIssuer(c);
  c.audience = AUDIENCE;
  await fresh(c);
}

Given("the API is configured with a test sign-in provider as its issuer", long, async function () {
  await configureApi(this);
});

Given("item {string} has a run with snapshots", long, async function (title: string) {
  await runWithSnapshots(this, title);
});

// ---- the plan: another program takes a picked port, or a server fails for another reason ----

// One capture group per argument, none nested: cucumber drops a group that holds another.
const TAKE = /^another program will take (the port|the first port|every port|each of the first \d+ ports) (.+?) picks for (.+?), after (?:the|each) pick and before .+? listens on it$/;

Given(TAKE, function (which: string, _step: string, server: string) {
  const take = which === "every port" ? Infinity : Number(/\d+/.exec(which)?.[0] ?? 1);
  const c = portClash(this);
  const s = named(server);
  assert.ok(SERVERS.includes(s), `PBI 1198's steps don't know the server ${server}`);
  c.plans.set(s, { ...c.plans.get(s), take });
});

Given("another program will take the first port picked for each practice scenario's BFF, after the pick and before that BFF listens on it", function () {
  const c = portClash(this);
  assert.equal(c.plans.get("a practice scenario's BFF")?.take, undefined, "the scenario already planned which practice BFF ports the other program takes");
  c.plans.set("a practice scenario's BFF", { ...c.plans.get("a practice scenario's BFF"), take: 1 });
});

Given(new RegExp(`^${SERVER} will fail to start for a reason other than a taken port on the next port the step tries$`), function (server: string) {
  const c = portClash(this);
  const plan = c.plans.get(server);
  assert.ok(plan, `nothing takes ${server}'s first port, so it has no next port`);
  plan.failOnTry = 2;
});

// ---- the step under test ----

When(new RegExp(`^the step (PBI \\d+'s ".*") starts ${SERVER}$`), long, async function (step: string, server: string) {
  const s = stepNamed(step);
  assert.ok(s.servers.includes(server as ServerName), `the step ${step} doesn't start ${server}`);
  await s.setUp(this);
  await asStep(this, () => s.run(this));
});

When("the run's BFFs start, and one of them is still running and listening on its port after the run ended", { timeout: 120_000 }, async function () {
  await asStep(this, () => oneBffStillListening(this));
  assert.ok(portClash(this).picks.some((p) => p.server === "a practice scenario's BFF"), "no port was picked for a practice scenario's BFF");
});

When(/^"([^"]*)" calls (GET|POST) (\/\S*) with (?:her|his|their) token$/, long, async function (name: string, method: string, path: string) {
  await call(this, method, path, { auth: bearer(await validToken(p284(this), name)) });
});

When("the scenario delivers a GitHub webhook signed with the API's webhook secret", long, async function () {
  await webhook(this, WEBHOOK_SECRET);
});

// ---- the outcome ----

const message = (e: unknown): string => String((e as Error)?.message ?? e);

Then("the API started", function () {
  const c = p284(this);
  assert.ok(c.started, "the API wasn't started");
  assert.equal(c.startError, undefined, `the API didn't start: ${message(c.startError)}`);
  assert.ok(c.api, "the API didn't start");
});

Then("the step picked {int} ports in all", function (n: number) {
  const picks = portClash(this).picks;
  assert.equal(picks.length, n, `the step picked the ports ${JSON.stringify(picks.map((p) => `${p.port} for ${p.instance}`))}`);
});

Then(new RegExp(`^the step picked another port for ${SERVER} after the first one was taken$`), function (server: string) {
  const c = portClash(this);
  const picks = c.picks.filter((p) => p.server === server);
  assert.ok(picks.length > 0, `the step picked no port for ${server}`);
  assert.ok(c.taken.includes(picks[0].port), `the other program didn't take ${server}'s first port ${picks[0].port}`);
  assert.ok(picks.length >= 2, `the step picked only the port ${picks[0].port} for ${server}`);
  assert.notEqual(picks[1].port, picks[0].port, `the step picked ${server}'s taken port ${picks[0].port} again`);
});

/** The port `server` last started on, which no other program took. */
function startedPort(world: object, server: string): number {
  const c = portClash(world);
  const ports = c.started.get(server) ?? [];
  const failure = stepFailure(world);
  assert.ok(ports.length > 0, `${server} didn't start${failure === undefined ? "" : `: ${message(failure)}`}`);
  const port = ports[ports.length - 1];
  assert.ok(!c.taken.includes(port), `${server} started on port ${port}, which the other program took`);
  return port;
}

/** Asks `port` on this machine for `path`, and fails when the other program answered rather than the server. */
async function reachesServer(port: number, path: string, method = "GET"): Promise<Response> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  await r.arrayBuffer();
  assert.equal(r.headers.get("x-port-taker"), null, `the other program answered on port ${port}`);
  return r;
}

Then(new RegExp(`^${SERVER} answers on a port other than the one the other program took$`), long, async function (server: string) {
  const port = startedPort(this, server);
  if (server === "the API") {
    const c = p284(this);
    assert.equal((c.api!.server.address() as AddressInfo).port, port, "the API listens on another port than the step says");
    assert.equal(c.port, port, `the scenario's requests go to port ${c.port}, not the API's port ${port}`);
    await reachesServer(port, "/v1/floor");
  }
});

Then("the API answers on a port no other program took", long, async function () {
  const port = startedPort(this, "the API");
  const c = p284(this);
  assert.equal(c.port, port, `the scenario's requests go to port ${c.port}, not the API's port ${port}`);
  await reachesServer(port, "/v1/floor");
});

Then(new RegExp(`^the scenario's requests to ${SERVER} are answered by ${SERVER}$`), long, async function (server: string, again: string) {
  assert.equal(again, server, "the scenario names two servers");
  clashStepPassed(this);
  const port = startedPort(this, server);
  switch (server) {
    case "the orchestrator API": {
      // PBI 224's step reads Run detail from it. PBI 223's asks it for the floor and stops it, and passes only on a 200.
      const d = openedDetail(this);
      if (d.port !== undefined) assert.ok(d.opened && d.port === port, "Run detail didn't open from the orchestrator API's port");
      break;
    }
    case "the cell API service for the local platform":
      assert.equal(p223(this).localPort, port, "the scenario's requests go to another port");
      await reachesServer(port, "/internal/cells/ping", "POST");
      break;
    case "the cell API service outside the local platform":
      assert.equal(p223(this).otherPort, port, "the scenario's requests go to another port");
      await reachesServer(port, "/internal/cells/ping", "POST");
      break;
    case "the test's own BFF":
      assert.equal(p468(this).outside?.port, port, "the scenario's requests go to another port");
      await reachesServer(port, "/");
      break;
    case "a practice scenario's BFF":
      assert.ok(runBffPorts(this).includes(port), "the run doesn't record the BFF's port");
      break;
  }
  assert.deepEqual(portClash(this).received, [], "the other program received the scenario's requests");
});

Then("no other program received a request", function () {
  const c = portClash(this);
  assert.ok(c.taken.length > 0, "no other program took a port");
  assert.deepEqual(c.received, [], "the other program received requests");
});

Then("the API answers 200 with the floor", function () {
  const b = body(p284(this));
  assert.ok("claudeToken" in b || "workerHeartbeat" in b, `the API's answer isn't the floor: ${JSON.stringify(b).slice(0, 300)}`);
});

Then("the API accepts the webhook", function () {
  const r = reply(p284(this));
  assert.ok(r.status !== null && [200, 201, 204].includes(r.status), `the API answered ${r.status ?? r.error}: ${r.text.slice(0, 300)}`);
});

Then("Run detail opens for {string}", function (_title: string) {
  const failure = stepFailure(this);
  assert.equal(failure, undefined, `Run detail didn't open: ${message(failure)}`);
  const d = openedDetail(this);
  assert.ok(d.opened, "Run detail didn't open");
  assert.ok(d.port !== undefined && !portClash(this).taken.includes(d.port), `Run detail came from port ${d.port}, which the other program took`);
});

Then("every BFF of the run answered on a port no other program took", function () {
  const failure = stepFailure(this);
  assert.equal(failure, undefined, `the run's BFFs didn't all start: ${message(failure)}`);
  const c = portClash(this);
  const ports = runBffPorts(this);
  assert.ok(ports.length > 0, "the run has no BFFs");
  const started = c.started.get("a practice scenario's BFF") ?? [];
  assert.deepEqual([...ports].sort(), [...started].sort(), "the run's BFFs aren't the ones that started");
  const onTaken = ports.filter((p) => c.taken.includes(p));
  assert.deepEqual(onTaken, [], "BFFs of the run listened on ports the other program took");
});

const IN_USE = /in use|EADDRINUSE/i;

Then(new RegExp(`^the step's message gives the reason ${SERVER} failed to start$`), function (_server: string) {
  const failure = stepFailure(this);
  assert.ok(failure !== undefined, "the step passed");
  assert.ok(message(failure).includes(portClash(this).reason), `the step's message doesn't give the reason: ${message(failure)}`);
});

Then("the step's message doesn't say the port was in use", function () {
  const failure = stepFailure(this);
  assert.ok(failure !== undefined, "the step passed");
  assert.doesNotMatch(message(failure), IN_USE);
});

Then("the step's message says the port was in use", function () {
  const failure = stepFailure(this);
  assert.ok(failure !== undefined, "the step passed");
  assert.match(message(failure), IN_USE);
});
