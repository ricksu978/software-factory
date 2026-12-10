// Step definitions for features/pbi-419-floor-heartbeat-no-leftover-worker.feature.
//
// @ac-1 runs PBI 284's step "the worker last sent a heartbeat a moment ago" on its own, through heartbeatAMomentAgo,
// on PBI 4's shared test database, after PBI 222's "a fresh factory database".
//
// @ac-2 and @ac-3 run practice scenarios one after another in a single cucumber worker: cucumber-js with --parallel 1,
// from the repo, with the suite's own support code and step definitions, plus a practice step file written to a temp
// directory. The inner run starts a Postgres of its own, as any run does (src/store/test-db.ts).
// - A practice worker in the test's own process writes the heartbeat every second through src/store/heartbeat.ts on a
//   pool of its own, and one as a process of its own does the same from a small node script. Each one's connections
//   carry the application name "pbi419:<scenario>", so a write can be told apart by who made it. Asked to stop, a slow
//   one ticks on for its stop time first, and a stuck one never stops. A practice scenario's own After asks its workers
//   to stop and gives up after 10 seconds, as PBI 157's and PBI 396's hooks do. Each worker is handed to the suite's
//   startedWorker (features/support/started-workers.ts), which is what this item builds.
// - A trigger on worker_heartbeat logs every write, with the time it landed, the writer's application name and the time
//   written. Each practice scenario's After writes that log, and when the scenario ran PBI 284's heartbeat step, the
//   time that step set, to the records file PBI419_RECORDS names. A Before writes when the scenario started, after the
//   suite's own Before hooks, and an After when it ended, before them.
// - For @ac-3, PBI419_FLOOR makes a second trigger shift every time written to worker_heartbeat by that many
//   milliseconds, or, as "none", drop the write, so the API's Floor answer gives another time, or none.
//
// @ac-4 runs `npm run bdd -- --tags "not @local"` in a scratch copy of the repo, as PBI 390's owner runs do. The @local
// scenarios are left out because this scenario is one, and it would run itself.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { classify, type ScenarioResult } from "../../src/bdd/messages.ts";
import { ctx as pbi284, heartbeatAMomentAgo } from "./pbi-284.steps.ts";
import { ctx as pbi390, runInScratch, type Run } from "./pbi-390.steps.ts";
import { long, need } from "./pbi-8.steps.ts";
import { inNestedSlot } from "../support/nested-runs.ts";
import { isPbi468, practiceResult, runTwoPractices } from "./pbi-468.steps.ts";

const repo = process.cwd();
const PBI_284_FEATURE = "features/pbi-284-api-bearer-auth-roles.feature";
const INNER_TIMEOUT_MS = 5 * 60_000;
// Room for the wait for a nested-run slot as well, behind PBI 376's runs, which can hold one for minutes.
const innerRun = { timeout: INNER_TIMEOUT_MS + 30 * 60_000 };
const ownerRun = { timeout: 6 * 60 * 60_000 };
/**
 * How long before its worker's next tick a practice scenario that starts a worker ends. The end of the scenario gives up
 * on a slow worker 10 seconds later, a few milliseconds before the worker's next tick, so that tick lands early in the
 * next scenario, even one as short as PBI 284's Floor scenario, about 100 ms.
 */
const LEAD_MS = 40;

type Where = "in-process" | "process";
/** How a practice worker answers being asked to stop: after so many milliseconds, or never. */
type Stops = number | "never";
type Practice =
  | { kind: "starts"; name: string; where: Where; stops: Stops; fails: boolean }
  | { kind: "watches"; name: string; seconds: number }
  | { kind: "sets-and-starts"; name: string; step: string; seconds: number };

type Write = { at: number; app: string; tickedAt: number | null };
type Inner = {
  status: number | null;
  out: string;
  report: string;
  results: ScenarioResult[];
  starts: Map<string, number>;
  ends: Map<string, number>;
  writes: Write[];
  stepSet: Map<string, number>;
};

type Ctx = {
  practices: Practice[];
  inner?: Inner;
  /** The PBI 284 scenario's name, when the inner run ran it. */
  pbi284?: string;
  floor?: number | "none";
  rowBefore?: Date;
  runs?: Run[];
  cleanup: string[];
  pids: number[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi419?: Ctx };
  w.pbi419 ??= { practices: [], cleanup: [], pids: [] };
  return w.pbi419;
}

After(function () {
  const c = (this as { pbi419?: Ctx }).pbi419;
  if (!c) return;
  // A practice worker that ran as a process of its own may outlive the inner run that started it.
  for (const pid of c.pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
  for (const p of c.cleanup) rmSync(p, { recursive: true, force: true });
});

// ---- the practice project ----

const url = (path: string) => JSON.stringify(pathToFileURL(join(repo, path)).href);

const WORKER_SCRIPT = `import pg from "pg";
const [dbUrl, app, everyMs, stops] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: dbUrl, application_name: app, max: 1 });
const write = () => pool.query(
  "insert into worker_heartbeat (ticked_at) values ($1) on conflict ((true)) do update set ticked_at = excluded.ticked_at", [new Date()]);
await write();
setInterval(() => void write().catch(() => {}), Number(everyMs));
process.on("SIGTERM", () => {
  if (stops !== "never") setTimeout(() => process.exit(0), Number(stops));
});
process.stdout.write("ticking\\n");
`;

const PRACTICE_STEPS = `import { After, AfterAll, Before, Given, Then, When } from "@cucumber/cucumber";
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import pg from "pg";
import { testDb } from ${url("features/steps/pbi-8.steps.ts")};
import { ctx as pbi284 } from ${url("features/steps/pbi-284.steps.ts")};
import { recordHeartbeat } from ${url("src/store/heartbeat.ts")};
import { startedWorker } from ${url("features/support/started-workers.ts")};

const WORKER = ${JSON.stringify("__WORKER__")};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TICK_MS = 1000;
const record = (entry) => appendFileSync(process.env.PBI419_RECORDS, JSON.stringify(entry) + "\\n");
const all = [];

async function db() {
  const d = await testDb();
  if (!d) throw new Error("src/store/test-db.ts doesn't exist");
  return d;
}

async function dump() {
  const d = await db();
  const rows = (await d.pool.query(
    "select (extract(epoch from at) * 1000)::float8 as at, app, (extract(epoch from ticked_at) * 1000)::float8 as ticked_at from pbi419_heartbeat_writes order by n")).rows;
  record({ event: "writes", rows: rows.map((r) => ({ at: r.at, app: r.app, tickedAt: r.ticked_at })) });
}

Before({ timeout: 300000 }, async function ({ pickle }) {
  const d = await db();
  await d.pool.query("create table if not exists pbi419_heartbeat_writes (n bigserial primary key, at timestamptz not null default clock_timestamp(), app text not null, ticked_at timestamptz)");
  await d.pool.query(\`create or replace function pbi419_log() returns trigger language plpgsql as $$
    begin
      insert into pbi419_heartbeat_writes (app, ticked_at) values (current_setting('application_name'), new.ticked_at);
      return new;
    end $$\`);
  await d.pool.query("drop trigger if exists pbi419_log on worker_heartbeat");
  await d.pool.query("create trigger pbi419_log after insert or update on worker_heartbeat for each row execute function pbi419_log()");
  await d.pool.query("drop trigger if exists pbi419_floor on worker_heartbeat");
  const floor = process.env.PBI419_FLOOR;
  if (floor && pickle.tags.some((t) => t.name === "@pbi-284")) {
    const body = floor === "none" ? "return null;" : \`new.ticked_at := new.ticked_at + make_interval(secs => \${Number(floor) / 1000}); return new;\`;
    await d.pool.query(\`create or replace function pbi419_floor() returns trigger language plpgsql as $$ begin \${body} end $$\`);
    await d.pool.query("create trigger pbi419_floor before insert or update on worker_heartbeat for each row execute function pbi419_floor()");
  }
  this.pbi419practice = { name: pickle.name, workers: [] };
  record({ event: "start", scenario: pickle.name, at: Date.now() });
});

After({ timeout: 300000 }, async function ({ pickle }) {
  const p = this.pbi419practice;
  // Asks the scenario's workers to stop, and gives up after 10 seconds, as earlier items' hooks do.
  for (const w of p?.workers ?? []) await Promise.race([w.stop().catch(() => {}), sleep(10000)]);
  record({ event: "end", scenario: pickle.name, at: Date.now() });
  const set = pbi284(this).heartbeat;
  if (set) record({ event: "step-set", scenario: pickle.name, at: set.getTime() });
  await dump();
});

AfterAll({ timeout: 60000 }, async function () {
  await dump().catch(() => {});
  for (const w of all) await w.halt().catch(() => {});
});

function inProcess(name, dbUrl, everyMs, stops) {
  const pool = new pg.Pool({ connectionString: dbUrl, application_name: "pbi419:" + name, max: 1 });
  let ended = false;
  const tick = () => {
    if (!ended) void recordHeartbeat(pool, new Date()).catch(() => {});
  };
  const timer = setInterval(tick, everyMs);
  timer.unref();
  const end = async () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    await pool.end().catch(() => {});
  };
  let stopping;
  return {
    name,
    first: recordHeartbeat(pool, new Date()),
    born: Date.now(),
    stop() {
      stopping ??= stops === "never" ? new Promise(() => {}) : new Promise((resolve) => setTimeout(resolve, stops).unref()).then(end);
      return stopping;
    },
    halt: end,
  };
}

async function ownProcess(name, dbUrl, everyMs, stops) {
  const child = spawn(process.execPath, [WORKER, dbUrl, "pbi419:" + name, String(everyMs), String(stops)], { stdio: ["ignore", "pipe", "inherit"] });
  record({ event: "pid", pid: child.pid });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (b) => String(b).includes("ticking") && resolve());
    child.once("exit", (code) => reject(new Error("the practice worker process exited with " + code + " before it ticked")));
  });
  const kill = (signal) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    return exited.then(() => {});
  };
  return { name, first: Promise.resolve(), born: Date.now(), stop: () => kill("SIGTERM"), halt: () => kill("SIGKILL") };
}

async function start(world, where, everyMs, stops) {
  const d = await db();
  const name = world.pbi419practice.name;
  const w = where === "process" ? await ownProcess(name, d.url, everyMs, stops) : inProcess(name, d.url, everyMs, stops);
  await w.first;
  world.pbi419practice.workers.push(w);
  all.push(w);
  startedWorker(world, { name: w.name, stop: w.stop, halt: w.halt });
  return w;
}

Given("the PBI 419 practice scenario starts a worker {string} ticking every {int} ms, which stops {string}", async function (where, everyMs, stops) {
  await start(this, where, everyMs, stops === "never" ? "never" : Number(stops));
});

When("the PBI 419 practice scenario waits {int} seconds", { timeout: 300000 }, async function (seconds) {
  await sleep(seconds * 1000);
});

// Ends the scenario a set time before its worker's next tick, so a worker still ticking 10 seconds later, when the end of
// the scenario gives up on it, ticks early in the next scenario rather than in a gap a short scenario could fall into.
When("the PBI 419 practice scenario waits {int} seconds, then until its worker's next tick is {int} ms away", { timeout: 300000 }, async function (seconds, ms) {
  await sleep(seconds * 1000);
  const w = this.pbi419practice.workers[0];
  const into = (Date.now() - w.born) % TICK_MS;
  await sleep((TICK_MS - ms - into + TICK_MS) % TICK_MS);
});

When("the PBI 419 practice scenario runs a worker of its own ticking every {int} ms for {int} seconds", { timeout: 300000 }, async function (everyMs, seconds) {
  const w = await start(this, "in-process", everyMs, 0);
  await sleep(seconds * 1000);
  await w.stop();
});

Then("the PBI 419 practice scenario comes out {string}", function (how) {
  if (how === "wrong") throw new Error("the practice scenario fails on its last step, as the test planned");
});
`;

function practiceText(p: Practice): string {
  const lines: string[] = [];
  if (p.kind === "starts") {
    lines.push(`Given the PBI 419 practice scenario starts a worker "${p.where}" ticking every 1000 ms, which stops "${p.stops}"`);
    lines.push(`When the PBI 419 practice scenario waits 2 seconds, then until its worker's next tick is ${LEAD_MS} ms away`);
    lines.push(`Then the PBI 419 practice scenario comes out "${p.fails ? "wrong" : "right"}"`);
  } else if (p.kind === "watches") {
    lines.push(`When the PBI 419 practice scenario waits ${p.seconds} seconds`);
    lines.push('Then the PBI 419 practice scenario comes out "right"');
  } else {
    lines.push(`Given ${p.step}`);
    lines.push(`When the PBI 419 practice scenario runs a worker of its own ticking every 1000 ms for ${p.seconds} seconds`);
    lines.push('Then the PBI 419 practice scenario comes out "right"');
  }
  return `  @db @pbi419-practice\n  Scenario: ${p.name}\n${lines.map((l) => `    ${l}\n`).join("")}`;
}

/** PBI 284's feature with its Background and only the scenario named `name`. */
function pbi284Feature(name: string): string {
  const lines = readFileSync(join(repo, PBI_284_FEATURE), "utf8").split("\n");
  const block = (from: number) => {
    const out: string[] = [];
    for (let i = from + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t === "" || t.startsWith("@") || /^(Scenario|Scenario Outline|Rule|Examples):/.test(t)) break;
      out.push(`    ${t}`);
    }
    return out;
  };
  const bg = lines.findIndex((l) => l.trim() === "Background:");
  const at = lines.findIndex((l) => l.trim() === `Scenario: ${name}`);
  assert.ok(at >= 0, `${PBI_284_FEATURE} has no scenario "${name}"`);
  const tags = lines[at - 1]?.trim().startsWith("@") ? lines[at - 1].trim() : "";
  const featureTags = lines.find((l) => l.trim().startsWith("@"))?.trim() ?? "";
  return [
    featureTags,
    "Feature: PBI 284's scenario, run by PBI 419's practice",
    "",
    ...(bg >= 0 ? ["  Background:", ...block(bg), ""] : []),
    `  ${tags}`,
    `  Scenario: ${name}`,
    ...block(at),
    "",
  ].join("\n");
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_|BDD_WORKERS$)/.test(k)) delete env[k];
  return env;
}

/** Runs the practice scenarios, then PBI 284's scenario named `pbi284Name` if given, in one cucumber worker. */
async function runInner(world: object, pbi284Name?: string): Promise<Inner> {
  const c = ctx(world);
  const dir = mkdtempSync(join(tmpdir(), "pbi419-practice-"));
  c.cleanup.push(dir);
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
  const worker = join(dir, "worker.mjs");
  writeFileSync(worker, WORKER_SCRIPT);
  const steps = join(dir, "practice.steps.mjs");
  writeFileSync(steps, PRACTICE_STEPS.replace(JSON.stringify("__WORKER__"), JSON.stringify(worker)));
  const features: string[] = [];
  if (c.practices.length) {
    const f = join(dir, "1-practice.feature");
    writeFileSync(f, `Feature: PBI 419's practice scenarios\n\n${c.practices.map(practiceText).join("\n")}`);
    features.push(f);
  }
  if (pbi284Name) {
    const f = join(dir, "2-pbi-284.feature");
    writeFileSync(f, pbi284Feature(pbi284Name));
    features.push(f);
    c.pbi284 = pbi284Name;
  }
  const records = join(dir, "records.ndjson");
  const reportFile = join(dir, "report.ndjson");
  const env = cleanEnv();
  env.PBI419_RECORDS = records;
  if (c.floor !== undefined) env.PBI419_FLOOR = String(c.floor);
  const bin = join(repo, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js");
  const args = [
    bin,
    "--import", "features/support/**/*.ts",
    "--import", "features/steps/**/*.ts",
    "--import", steps,
    "--format", `message:${reportFile}`,
    "--format", "progress",
    "--parallel", "1",
    "--force-exit",
    ...features,
  ];
  // The inner run loads the whole suite, so it takes one of the suite's few nested-run slots
  // (features/support/nested-runs.ts), and its own timeout starts once it has one.
  const out = await inNestedSlot(() => new Promise<{ status: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: string[] = [];
    for (const s of [child.stdout, child.stderr]) s.on("data", (b: Buffer) => chunks.push(b.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), INNER_TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out: chunks.join("") });
    });
  }));
  const lines = existsSync(records) ? readFileSync(records, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  for (const l of lines) if (l.event === "pid") c.pids.push(l.pid);
  const report = existsSync(reportFile) ? readFileSync(reportFile, "utf8") : "";
  const inner: Inner = {
    ...out,
    report,
    results: [...classify(report).values()],
    starts: new Map(lines.filter((l) => l.event === "start").map((l) => [l.scenario, l.at])),
    ends: new Map(lines.filter((l) => l.event === "end").map((l) => [l.scenario, l.at])),
    writes: (lines.filter((l) => l.event === "writes").at(-1)?.rows ?? []) as Write[],
    stepSet: new Map(lines.filter((l) => l.event === "step-set").map((l) => [l.scenario, l.at])),
  };
  const expected = [...c.practices.map((p) => p.name), ...(pbi284Name ? [pbi284Name] : [])];
  const tail = out.out.split("\n").slice(-40).join("\n");
  for (const name of expected) {
    assert.ok(inner.results.some((r) => r.name === name), `the inner run didn't run "${name}":\n${tail}`);
    assert.ok(inner.starts.has(name) && inner.ends.has(name), `the inner run didn't record "${name}" starting and ending:\n${tail}`);
  }
  c.inner = inner;
  return inner;
}

function inner(world: object): Inner {
  const i = ctx(world).inner;
  assert.ok(i, "no practice run ran");
  return i;
}

const app = (name: string) => `pbi419:${name}`;

function span(i: Inner, name: string): { start: number; end: number } {
  const start = i.starts.get(name);
  const end = i.ends.get(name);
  assert.ok(start !== undefined && end !== undefined, `no record of when "${name}" ran`);
  return { start, end };
}

const during = (i: Inner, name: string) => {
  const s = span(i, name);
  return i.writes.filter((w) => w.at >= s.start && w.at <= s.end);
};

const iso = (ms: number | null) => (ms === null ? "no time" : new Date(ms).toISOString());
const show = (ws: Write[]) => ws.map((w) => `${iso(w.at)} by ${w.app || "(no application name)"}, writing ${iso(w.tickedAt)}`).join("\n");

function result(i: Inner, name: string): ScenarioResult {
  const r = i.results.find((x) => x.name === name);
  assert.ok(r, `the inner run reported no "${name}"`);
  return r;
}

function lastPractice(world: object): Extract<Practice, { kind: "starts" }> {
  const p = ctx(world).practices.at(-1);
  assert.ok(p && p.kind === "starts", "no practice scenario starts a worker");
  return p;
}

// ---- @ac-1 ----

function offsetMs(n: number, unit: string): number {
  return n * ({ second: 1_000, minute: 60_000, hour: 3_600_000 } as Record<string, number>)[unit.replace(/s$/, "")];
}

async function heartbeatRows(): Promise<Date[]> {
  return (await need().pool.query<{ ticked_at: Date }>("select ticked_at from worker_heartbeat")).rows.map((r) => r.ticked_at);
}

Given(/^the factory's heartbeat row says the worker last ticked (\d+) (seconds?|minutes?|hours?) (ago|from now)$/, long, async function (n: string, unit: string, when: string) {
  const ms = offsetMs(Number(n), unit);
  const at = new Date(Date.now() + (when === "ago" ? -ms : ms));
  await need().pool.query(
    "insert into worker_heartbeat (ticked_at) values ($1) on conflict ((true)) do update set ticked_at = excluded.ticked_at", [at]);
  ctx(this).rowBefore = at;
  assert.equal((await heartbeatRows()).length, 1, "the heartbeat row wasn't set up");
});

Given("the factory has no heartbeat row", long, async function () {
  await need().pool.query("delete from worker_heartbeat");
});

When("the step {string} runs", long, async function (step: string) {
  assert.equal(step, "the worker last sent a heartbeat a moment ago", `PBI 419's steps can't run "${step}"`);
  await heartbeatAMomentAgo(this);
});

function stepTime(world: object): Date {
  const t = pbi284(world).heartbeat;
  assert.ok(t, "the step set no time");
  return t;
}

Then("the factory has exactly one heartbeat row", long, async function () {
  const rows = await heartbeatRows();
  assert.equal(rows.length, 1, `the factory has ${rows.length} heartbeat rows: ${rows.map((r) => r.toISOString()).join(", ")}`);
});

Then("the heartbeat row holds the time the step set", long, async function () {
  const rows = await heartbeatRows();
  assert.equal(rows.length, 1, `the factory has ${rows.length} heartbeat rows`);
  assert.equal(rows[0].toISOString(), stepTime(this).toISOString(), "the heartbeat row doesn't hold the time the step set");
});

Then("the time the step set is a few seconds before now", function () {
  const ago = Date.now() - stepTime(this).getTime();
  assert.ok(ago >= 0 && ago <= 10_000, `the step set a time ${ago} ms before now`);
});

// ---- @ac-2 ----

const STARTS = /^a practice scenario "([^"]*)" that starts a worker(?: (in the test's own process|as a process of its own),)? ticking every second(, then fails on its last step)?$/;

Given(STARTS, function (name: string, how: string | undefined, fails: string | undefined) {
  const where: Where = how === "as a process of its own" ? "process" : "in-process";
  ctx(this).practices.push({ kind: "starts", name, where, stops: 0, fails: !!fails });
});

Given("that worker takes {int} seconds to stop once it is asked to", function (seconds: number) {
  lastPractice(this).stops = seconds * 1000;
});

Given("that worker never stops on its own when it is asked to", function () {
  lastPractice(this).stops = "never";
});

Given("a practice scenario {string} that runs for {int} seconds and does nothing else", function (name: string, seconds: number) {
  ctx(this).practices.push({ kind: "watches", name, seconds });
});

Given(
  "a practice scenario {string} that sets the heartbeat with {string}, then starts a worker of its own ticking every second for {int} seconds",
  function (name: string, step: string, seconds: number) {
    ctx(this).practices.push({ kind: "sets-and-starts", name, step, seconds });
  },
);

When("the two practice scenarios run one after the other in a single cucumber worker", innerRun, async function () {
  // PBI 468's scenarios use this step too, for practice scenarios of their own.
  if (isPbi468(this)) return runTwoPractices(this);
  assert.equal(ctx(this).practices.length, 2, "there aren't two practice scenarios");
  await runInner(this);
});

When(
  "{string} and then PBI 284's {string} run one after the other in a single cucumber worker",
  innerRun,
  async function (first: string, name: string) {
    const c = ctx(this);
    assert.deepEqual(c.practices.map((p) => p.name), [first], `"${first}" isn't the one practice scenario`);
    await runInner(this, name);
  },
);

Then("the worker that {string} started made its last heartbeat write before {string} started", function (name: string, next: string) {
  const i = inner(this);
  const own = i.writes.filter((w) => w.app === app(name));
  assert.ok(own.length > 0, `the worker that "${name}" started never wrote the heartbeat`);
  const last = Math.max(...own.map((w) => w.at));
  const start = span(i, next).start;
  assert.ok(last < start, `the worker that "${name}" started last wrote the heartbeat at ${iso(last)}, ${last - start} ms after "${next}" started at ${iso(start)}`);
});

Then("no write to the heartbeat row happened while {string} ran", function (name: string) {
  const ws = during(inner(this), name);
  assert.equal(ws.length, 0, `${ws.length} writes to the heartbeat row happened while "${name}" ran:\n${show(ws)}`);
});

Then("{string} is reported as failed", function (name: string) {
  // PBI 468's scenarios use this step too, for practice scenarios of their own.
  const r = isPbi468(this) ? practiceResult(this, name) : result(inner(this), name);
  assert.equal(r.verdict, "red", `"${name}" is reported ${r.verdict}${r.reason ? `: ${r.reason}` : ""}`);
});

Then("every write to the heartbeat row while {string} ran came from its heartbeat step or from the worker it started", function (name: string) {
  const i = inner(this);
  const set = i.stepSet.get(name);
  assert.ok(set !== undefined, `"${name}" set no heartbeat`);
  const ws = during(i, name);
  assert.ok(ws.some((w) => !w.app.startsWith("pbi419:") && w.tickedAt === set), `the heartbeat step of "${name}" made no write while it ran:\n${show(ws)}`);
  const others = ws.filter((w) => w.app !== app(name) && !(!w.app.startsWith("pbi419:") && w.tickedAt === set));
  assert.equal(others.length, 0, `while "${name}" ran, ${others.length} writes came from neither its heartbeat step, which set ${iso(set)}, nor its worker:\n${show(others)}`);
});

Then("none of those writes came from the worker that {string} started", function (name: string) {
  const i = inner(this);
  const next = ctx(this).practices.find((p) => p.name !== name);
  assert.ok(next, "no other practice scenario ran");
  const ws = during(i, next.name).filter((w) => w.app === app(name));
  assert.equal(ws.length, 0, `${ws.length} writes while "${next.name}" ran came from the worker that "${name}" started:\n${show(ws)}`);
});

Then("PBI 284's {string} passes", function (name: string) {
  const r = result(inner(this), name);
  assert.equal(r.verdict, "green", `PBI 284's "${name}" is ${r.verdict}: ${r.reason}`);
});

Then("no write to the heartbeat row came from the worker that {string} started while PBI 284's scenario ran", function (name: string) {
  const i = inner(this);
  const scenario = ctx(this).pbi284;
  assert.ok(scenario, "PBI 284's scenario didn't run");
  const ws = during(i, scenario).filter((w) => w.app === app(name));
  assert.equal(ws.length, 0, `${ws.length} writes while PBI 284's scenario ran came from the worker that "${name}" started:\n${show(ws)}`);
});

// ---- @ac-3 ----

Given(/^the API's Floor answer will give the worker's heartbeat as (\d+) (seconds?|minutes?|hours?) (after|before) the time the step set$/, function (n: string, unit: string, way: string) {
  const ms = offsetMs(Number(n), unit);
  ctx(this).floor = way === "after" ? ms : -ms;
});

Given("the API's Floor answer will give no worker heartbeat", function () {
  ctx(this).floor = "none";
});

When("PBI 284's {string} runs", innerRun, async function (name: string) {
  await runInner(this, name);
});

/** The message the step `text` of PBI 284's scenario failed with, from the inner run's report. */
function failure(world: object, text: string): string {
  const i = inner(world);
  const name = ctx(world).pbi284;
  assert.ok(name, "PBI 284's scenario didn't run");
  const msgs = i.report.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  const pickle = msgs.find((m) => m.pickle?.name === name)?.pickle;
  assert.ok(pickle, `the report has no "${name}"`);
  const step = pickle.steps.find((s: { text: string }) => s.text === text);
  assert.ok(step, `"${name}" has no step "${text}"`);
  const testCase = msgs.find((m) => m.testCase?.pickleId === pickle.id)?.testCase;
  const testStep = testCase?.testSteps.find((s: { pickleStepId?: string }) => s.pickleStepId === step.id);
  const finished = msgs.find((m) => m.testStepFinished?.testStepId === testStep?.id)?.testStepFinished;
  assert.ok(finished, `the report has no result for "${text}"`);
  assert.equal(finished.testStepResult.status, "FAILED", `"${text}" is ${finished.testStepResult.status}`);
  return String(finished.testStepResult.message ?? "");
}

Then("PBI 284's scenario fails on {string}", function (text: string) {
  const name = ctx(this).pbi284!;
  const r = result(inner(this), name);
  assert.equal(r.verdict, "red", `PBI 284's scenario is ${r.verdict}${r.reason ? `: ${r.reason}` : ""}`);
  assert.ok(r.reason.startsWith(`"${text}" failed`), `PBI 284's scenario failed elsewhere: ${r.reason}`);
});

/** Whether `message` gives the time `ms`, in milliseconds or as an ISO time. */
const gives = (message: string, ms: number) => message.includes(String(ms)) || message.includes(new Date(ms).toISOString());

Then("the failure gives both the time the step set and the time the Floor answer gave", function () {
  const c = ctx(this);
  const message = failure(this, "the floor shows the worker's last heartbeat");
  const set = inner(this).stepSet.get(c.pbi284!);
  assert.ok(set !== undefined, "PBI 284's scenario set no heartbeat");
  assert.equal(typeof c.floor, "number", "the Floor answer was given no other time");
  const floor = set + (c.floor as number);
  assert.ok(gives(message, set), `the failure doesn't give the time the step set, ${iso(set)}: ${message}`);
  assert.ok(gives(message, floor), `the failure doesn't give the time the Floor answer gave, ${iso(floor)}: ${message}`);
});

Then("the failure says the Floor answer gave no heartbeat time", function () {
  const message = failure(this, "the floor shows the worker's last heartbeat");
  assert.match(message, /workerHeartbeat is (null|undefined)|no heartbeat/i, `the failure doesn't say the Floor answer gave no heartbeat time: ${message}`);
});

// ---- @ac-4 ----

When("the owner runs `npm run bdd` {int} times, one run after another", ownerRun, async function (times: number) {
  const c = ctx(this);
  const workers = pbi390(this).workers;
  c.runs = [];
  for (let n = 0; n < times; n++) c.runs.push(await runInScratch(this, ["--tags", "not @local"], workers ?? null));
});

function runs(world: object): Run[] {
  const r = ctx(world).runs;
  assert.ok(r?.length, "the owner ran nothing");
  return r;
}

Then("every scenario in {string} passed in each of the {int} runs", function (feature: string, times: number) {
  const all = runs(this);
  assert.equal(all.length, times, `the owner ran ${all.length} times`);
  all.forEach((r, n) => {
    const msgs = r.report.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    const ids = new Set(msgs.filter((m) => m.pickle && m.pickle.uri.endsWith(feature)).map((m) => m.pickle.id as string));
    assert.ok(ids.size > 0, `run ${n + 1} ran no scenario of ${feature}`);
    const results = classify(r.report);
    const failed = [...ids].map((id) => results.get(id)).filter((x) => !x || x.verdict !== "green");
    assert.equal(failed.length, 0, `run ${n + 1}: ${failed.map((x) => (x ? `${x.name}: ${x.verdict}: ${x.reason}` : "a scenario has no result")).join("\n")}`);
  });
});

Then("each of the {int} runs passed as a whole", function (times: number) {
  const all = runs(this);
  assert.equal(all.length, times, `the owner ran ${all.length} times`);
  all.forEach((r, n) => assert.equal(r.status, 0, `run ${n + 1} exited with ${r.status}`));
});
