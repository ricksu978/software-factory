// Step definitions for features/pbi-466-egress-proxy-start-keeps-its-port.feature.
//
// The Background and the cell's requests through the proxy are PBI 223's steps, on PBI 223's context: the dashboard's,
// the cell API's and the API's recording servers, and the egress proxy the scenario starts in front of them.
// "The scenario starts its egress proxy with ..." runs startScenarioProxy in features/steps/pbi-223.steps.ts, the same
// start step "the egress proxy runs with ..." runs for PBI 223's scenario, and records whether it passed or failed and
// how. It hooks in:
//   picked  runs with each port the step picks for the proxy, after the pick and before the proxy starts on it. A
//           scenario's other program takes the port there, which is both after the pick and before the proxy binds it,
//           and before the proxy starts. The step is expected to pick its ports through this hook, the first one and
//           any it moves to.
//   up      runs once the step counts the proxy as up, with the port. It records, at that moment, whether the proxy
//           the step started is still running and whether the port is one an other program holds.
//   main    the file the step starts the proxy from: a file that isn't there, features/fixtures/pbi-466-silent-proxy.ts
//           (neither listens nor exits) or features/fixtures/pbi-466-failing-proxy.ts (writes and exits).
//   env     the stand-in's settings, what the failing proxy writes and the code it exits with.
// The step is expected, after this item, to leave in PBI 223's proxyPort the port the proxy it started is up on, which
// every later step calls, to say "never answered on port <port>" when the proxy it started never comes up, and to fail
// with the proxy's output, stdout and stderr, when the proxy exits for any reason other than a taken port.
// The other program, and the Thens "the start step passes", "the start step fails" and "the other program received no
// call", are start-step.steps.ts's, shared with PBI 418's scenarios. The other program answers every call 200 with the
// header x-pbi-418-other. The proxy answers 403 to a plain request for a port its allowlist doesn't name, so a Then
// that asks whether the proxy the scenario started answers on its port sends it such a request and expects the
// proxy's 403, not the other program's answer.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { cleanUp, ctx as p223, startScenarioProxy, type ProxyHooks } from "./pbi-223.steps.ts";
import { long } from "./pbi-8.steps.ts";
import { MARK, startFailure, startResult, startStep, stopOthers, takePort, takenPorts } from "./start-step.steps.ts";

const FIXTURES = join(process.cwd(), "features", "fixtures");
const SILENT_PROXY = join(FIXTURES, "pbi-466-silent-proxy.ts");
const FAILING_PROXY = join(FIXTURES, "pbi-466-failing-proxy.ts");
const MISSING_PROXY = join(FIXTURES, "pbi-466-no-such-proxy.mjs");

type Up = { port: number; proxyRunning: boolean; heldByOther: boolean };
type Ctx = { hooks: ProxyHooks; ups: Up[] };

function ctx(world: object): Ctx {
  const w = world as { pbi466?: Ctx };
  w.pbi466 ??= { hooks: {}, ups: [] };
  return w.pbi466;
}

After({ tags: "@pbi-466", ...long }, async function () {
  await cleanUp(this);
  await stopOthers(this);
});

function takeFirst(world: object, n: number): void {
  const c = ctx(world);
  const s = startStep(world);
  let picks = 0;
  c.hooks.picked = async (port) => {
    picks += 1;
    if (picks <= n) await takePort(s, port);
  };
  assert.ok(c.hooks.picked, "the other program isn't set to take a port");
}

/** A plain request through the proxy port the scenario's later steps call, for a port no allowlist names. */
function probe(port: number): Promise<{ status: number; other: boolean } | string> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path: "http://127.0.0.1:9/", headers: { host: "127.0.0.1:9" } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, other: res.headers[MARK] !== undefined }));
    });
    req.on("error", (e) => resolve(`nothing answered: ${e.message}`));
    req.setTimeout(10_000, () => req.destroy(new Error("timed out")));
    req.end();
  });
}

/** Asserts the proxy the scenario started is running and is what answers on the port later steps call, and gives it. */
async function runningOn(world: object): Promise<number> {
  const c = p223(world);
  assert.ok(c.proxy, "the scenario started no egress proxy");
  assert.ok(c.proxyPort, "the scenario has no port for its egress proxy");
  const got = await probe(c.proxyPort);
  assert.ok(typeof got !== "string", `on port ${c.proxyPort}, the port the scenario's later steps call, ${got}`);
  assert.ok(!got.other, `the other program answers on port ${c.proxyPort}, the port the scenario's later steps call, not the egress proxy`);
  assert.equal(got.status, 403, `port ${c.proxyPort} answered ${got.status} to a request the egress proxy refuses`);
  assert.equal(c.proxy.exitCode, null, `the egress proxy the scenario started has exited (code ${c.proxy.exitCode}): ${c.proxyOut}`);
  return c.proxyPort;
}

// ---- Givens ----

Given("another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy binds it", function () {
  takeFirst(this, 1);
});

Given("another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy starts", function () {
  takeFirst(this, 1);
});

Given(
  "another program will take each of the first {int} ports the scenario picks for its egress proxy, after each pick and before the proxy binds it",
  function (n: number) {
    takeFirst(this, n);
  },
);

Given("the egress proxy the scenario starts will neither listen on any port nor exit", function () {
  assert.ok(existsSync(SILENT_PROXY), `the silent proxy fixture ${SILENT_PROXY} isn't there`);
  ctx(this).hooks.main = SILENT_PROXY;
});

Given("the file the scenario starts its egress proxy from isn't there", function () {
  assert.ok(!existsSync(MISSING_PROXY), `${MISSING_PROXY} is there, so the scenario would start a proxy from it`);
  ctx(this).hooks.main = MISSING_PROXY;
});

Given(
  "the egress proxy the scenario starts will write {string} to its output, write {string} to its error output, and exit with code {int}",
  function (out: string, err: string, code: number) {
    assert.ok(existsSync(FAILING_PROXY), `the failing proxy fixture ${FAILING_PROXY} isn't there`);
    const c = ctx(this);
    c.hooks.main = FAILING_PROXY;
    c.hooks.env = { PBI_466_OUT: out, PBI_466_ERR: err, PBI_466_CODE: String(code) };
  },
);

Given("the egress proxy the scenario starts will write {string} to its error output, and exit with code {int}", function (err: string, code: number) {
  assert.ok(existsSync(FAILING_PROXY), `the failing proxy fixture ${FAILING_PROXY} isn't there`);
  const c = ctx(this);
  c.hooks.main = FAILING_PROXY;
  c.hooks.env = { PBI_466_ERR: err, PBI_466_CODE: String(code) };
});

// ---- Whens ----

When(
  "the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports {int} and {int} as well",
  long,
  async function (a: number, b: number) {
    const c = ctx(this);
    const s = startStep(this);
    const p = p223(this);
    const hooks: ProxyHooks = {
      ...c.hooks,
      up: (port) => {
        c.ups.push({ port, proxyRunning: !!p.proxy && p.proxy.exitCode === null, heldByOther: takenPorts(s).includes(port) });
      },
    };
    try {
      await startScenarioProxy(this, a, b, hooks);
      s.start = null;
    } catch (e) {
      s.start = e instanceof Error ? e : new Error(String(e));
    }
  },
);

// ---- Thens ----

Then("the egress proxy the scenario started is running", long, async function () {
  await runningOn(this);
});

Then("the egress proxy the scenario started answers on a port other than the one the other program took", long, async function () {
  const s = startStep(this);
  const port = await runningOn(this);
  assert.equal(s.others.length, 1, `${s.others.length} other programs took a port`);
  assert.notEqual(port, s.others[0].port, `the egress proxy answers on port ${port}, the port the other program took`);
});

Then("the egress proxy the scenario started answers on a port neither of the other programs took", long, async function () {
  const s = startStep(this);
  const port = await runningOn(this);
  assert.equal(s.others.length, 2, `${s.others.length} other programs took a port`);
  assert.ok(!takenPorts(s).includes(port), `the egress proxy answers on port ${port}, which another program took (${takenPorts(s).join(", ")})`);
});

Then(
  "when the start step counted the proxy as up, the program answering on the proxy's port was the egress proxy the scenario started",
  function () {
    const ups = ctx(this).ups;
    assert.equal(ups.length, 1, `the start step counted the proxy as up ${ups.length} times`);
    const [up] = ups;
    assert.ok(up.proxyRunning, `when the start step counted the proxy as up on port ${up.port}, the proxy it started had exited`);
    assert.ok(!up.heldByOther, `when the start step counted the proxy as up, port ${up.port} was held by the other program`);
  },
);

Then("the failure says the egress proxy the scenario started never answered on its port", function () {
  const e = startFailure(startStep(this));
  assert.match(e.message, /never answered on port \d+/, `the failure doesn't say the proxy never answered on its port: ${e.message}`);
});

Then("the start step never counted the proxy as up", function () {
  startResult(startStep(this));
  assert.deepEqual(ctx(this).ups.map((u) => u.port), [], "the start step counted the proxy as up");
});

Then("the failure carries the proxy's output, which says the proxy's file can't be found", function () {
  const e = startFailure(startStep(this));
  assert.match(e.message, /Cannot find module/, `the failure doesn't carry the proxy's output saying its file can't be found: ${e.message}`);
});

Then("the failure carries {string} from the proxy's output", function (text: string) {
  const e = startFailure(startStep(this));
  assert.ok(e.message.includes(text), `the failure doesn't carry "${text}" from the proxy's output: ${e.message}`);
});

Then("the failure carries {string} from the proxy's error output", function (text: string) {
  const e = startFailure(startStep(this));
  assert.ok(e.message.includes(text), `the failure doesn't carry "${text}" from the proxy's error output: ${e.message}`);
});

Then("the start step started the proxy only once", function () {
  startResult(startStep(this));
  const n = p223(this).proxySpawns;
  assert.equal(n, 1, `the start step started the egress proxy ${n} times`);
});
