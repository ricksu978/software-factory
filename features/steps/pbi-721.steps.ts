// Step definitions for features/pbi-721-bdd-repeat-sweeps-left-bffs.feature.
//
// The test runs the real `npm run bdd:repeat` from the repo root against a practice project of its own, a scratch
// directory named to the script in BDD_REPEAT_CWD, as PBI 376's scenarios do:
//   features/support   a link to the suite's own, as PBI 468's practice project has.
//   features/steps     the practice step file, PRACTICE_STEPS below, alone. It imports PBI 288's step file, whose startBff
//                      is the shared BFF start step, and starts each BFF through it, with features/fixtures/pbi-468-bff.ts
//                      as the program in the BFF's place.
//   node_modules, src, scripts   links to the repo's.
// Each repeat is one cucumber-js process running the one practice scenario. Its Before hook numbers the repeat (one
// more than the repeats that began before it), and records when it began, its cucumber-js process, every process
// running then, and whether each port an earlier repeat's BFF listened on is free. Its After hook records when it
// ended. Every stand-in BFF writes its process id and port, and the repeat that started it, to the same records file.
// A practice scenario that "waits" waits until the test writes a release file, so the repeats after the killed ones
// end at once.
//
// PBI 376's step file defines "the owner runs `npm run bdd:repeat -- ...`" and the steps that read the script's exit
// code and report. Its When hands a scenario of this item's to runRepeat, which gives back the script's result for
// those steps once the script ends. PBI 468's "the BFF the test started itself is still running and answering on its
// port" hands one of this item's to outsideStillAnswers.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { freePort } from "../../src/bdd/ports.ts";
import { LEAST_LIMIT_MS, tryWaitFor } from "../../src/testing/wait.ts";
import { inNestedSlot } from "../support/nested-runs.ts";

const repo = process.cwd();
const FAKE_BFF = join(repo, "features", "fixtures", "pbi-468-bff.ts");
/** How long the test waits for a repeat's BFF to answer, and for the script to end. */
const WAIT_MS = 5 * 60_000;
/** Room for the wait for a nested-run slot as well, behind other items' runs. */
const long = { timeout: 2 * WAIT_MS + 30 * 60_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a practice scenario does. */
type Kind = "waits" | "stubborn-waits" | "two-waits" | "passes" | "fails" | "hangs" | "stubborn" | "fixed";

type BffRecord = { event: "bff"; pid: number; port: number; mode: string; scenario: string | null; at: number };
type StartRecord = { event: "start"; repeat: number; at: number; cucumber: number; pids: number[]; ports: Record<string, boolean> };
type Rec =
  | BffRecord
  | StartRecord
  | { event: "end"; repeat: number; at: number }
  | { event: "answered"; repeat: number; port: number; at: number };

export type Result = { code: number | null; signal: NodeJS.Signals | null; out: string };

type Live = { child: ChildProcess; out: string[]; ended: Promise<Result>; started: number };

type Ctx = {
  practice?: { name: string; kind: Kind };
  dir?: string;
  fixedPort?: number;
  live?: Live;
  result?: Result;
  /** Hands the script's result to PBI 376's steps once it ends. */
  give?: (r: Result) => void;
  /** Whether the scenario has a step that kills a repeat, so the When leaves the script running for it. */
  kills: boolean;
  /** The BFF the test started itself, outside any bdd:repeat run. */
  outside?: { child: ChildProcess; pid: number; port: number };
};

function ctx(world: object): Ctx {
  const w = world as { pbi721?: Ctx };
  w.pbi721 ??= { kills: false };
  return w.pbi721;
}

/** Whether the scenario of `world` is one of this item's, for the steps PBI 376's and PBI 468's step files share with it. */
export const isPbi721 = (world: object): boolean => !!(world as { pbi721?: Ctx }).pbi721;

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already
  }
};

// ---- processes and ports ----

/** Whether a process with `pid` is running: it exists and isn't a zombie waiting to be reaped. */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
}

function listenable(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

/** Whether the test can open a server of its own on `port`. */
const free = async (port: number) => (await listenable(port, "127.0.0.1")) && (await listenable(port));

/** Whether a server answers on `port`. Each of the two addresses gets LEAST_LIMIT_MS to connect, so it takes up to twice that. */
async function answers(port: number): Promise<boolean> {
  const on = (host: string) => new Promise<boolean>((resolve) => {
    const s = connect({ host, port, timeout: LEAST_LIMIT_MS });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
    s.once("timeout", () => { s.destroy(); resolve(false); });
  });
  return (await on("127.0.0.1")) || (await on("::1"));
}

/** Every process descended from `pid`. */
function descendants(pid: number): number[] {
  const parent = new Map<number, number>();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8");
      parent.set(Number(e), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {
      // gone
    }
  }
  const out: number[] = [];
  const walk = (p: number) => {
    for (const [k, v] of parent) if (v === p) { out.push(k); walk(k); }
  };
  walk(pid);
  return out;
}

const cmdline = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return "";
  }
};

// ---- the practice project ----

const url = (path: string) => JSON.stringify(pathToFileURL(join(repo, path)).href);

const PRACTICE_STEPS = `import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { startBff } from ${url("features/steps/pbi-288.steps.ts")};
import { freePort } from ${url("src/bdd/ports.ts")};

const FAKE_BFF = ${JSON.stringify(FAKE_BFF)};
const RECORDS = process.env.PBI721_RECORDS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = (entry) => appendFileSync(RECORDS, JSON.stringify(entry) + "\\n");
const records = () => readFileSync(RECORDS, "utf8").split("\\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

function processes() {
  const pids = [];
  for (const e of readdirSync("/proc")) {
    if (!/^\\d+$/.test(e)) continue;
    try {
      const stat = readFileSync("/proc/" + e + "/stat", "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      if (state !== "Z" && state !== "X") pids.push(Number(e));
    } catch {}
  }
  return pids;
}

function listenable(port, host) {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

Before({ timeout: 60000 }, async function () {
  const before = records();
  this.pbi721repeat = before.filter((r) => r.event === "start").length + 1;
  const pids = processes();
  const ports = {};
  for (const b of before.filter((r) => r.event === "bff")) ports[b.port] = (await listenable(b.port, "127.0.0.1")) && (await listenable(b.port));
  record({ event: "start", repeat: this.pbi721repeat, at: Date.now(), cucumber: process.pid, pids, ports });
});

After({ timeout: 60000 }, function () {
  record({ event: "end", repeat: this.pbi721repeat, at: Date.now() });
});

/** Starts a stand-in BFF through PBI 288's startBff, the shared BFF start step, as a scenario of PBI 288's would. */
async function start(world, mode, fixed) {
  const c = {};
  c.port = fixed ?? (await freePort());
  c.main = FAKE_BFF;
  c.env = {
    PORT: String(c.port),
    BFF_ORIGIN: "http://localhost:" + c.port,
    PBI468_MODE: mode,
    PBI468_RECORDS: RECORDS,
    PBI468_SCENARIO: String(world.pbi721repeat),
  };
  const pick = fixed === undefined ? freePort : async () => { throw new Error("the fixed port " + fixed + " is taken"); };
  await startBff(c, pick);
  return c;
}

Given("the PBI 721 practice scenario starts a {string} BFF", { timeout: 60000 }, async function (mode) {
  await start(this, mode);
});

Given("the PBI 721 practice scenario starts two {string} BFFs", { timeout: 60000 }, async function (mode) {
  await start(this, mode);
  await start(this, mode);
});

Given("the PBI 721 practice scenario starts a BFF on the fixed port", { timeout: 60000 }, async function () {
  const c = await start(this, "plain", Number(process.env.PBI721_FIXED_PORT));
  record({ event: "answered", repeat: this.pbi721repeat, port: c.port, at: Date.now() });
});

When("the PBI 721 practice scenario waits", { timeout: 600000 }, async function () {
  const until = Date.now() + 590000;
  while (!existsSync(join(process.env.PBI721_DIR, "release")) && Date.now() < until) await sleep(100);
});

When("the PBI 721 practice scenario runs a step that never finishes", { timeout: 2000 }, async function () {
  await new Promise(() => {});
});

Then("the PBI 721 practice scenario comes out {string}", function (how) {
  if (how === "wrong") throw new Error("the practice scenario fails on its last step, as the test planned");
});
`;

function practiceText(name: string, kind: Kind): string {
  const ok = 'Then the PBI 721 practice scenario comes out "right"';
  const plain = 'Given the PBI 721 practice scenario starts a "plain" BFF';
  const waits = "When the PBI 721 practice scenario waits";
  const steps: Record<Kind, string[]> = {
    waits: [plain, waits, ok],
    "stubborn-waits": ['Given the PBI 721 practice scenario starts a "stubborn" BFF', waits, ok],
    "two-waits": ['Given the PBI 721 practice scenario starts two "plain" BFFs', waits, ok],
    passes: [plain, ok],
    fails: [plain, 'Then the PBI 721 practice scenario comes out "wrong"'],
    hangs: [plain, "When the PBI 721 practice scenario runs a step that never finishes", ok],
    stubborn: ['Given the PBI 721 practice scenario starts a "stubborn" BFF', ok],
    fixed: ["Given the PBI 721 practice scenario starts a BFF on the fixed port", ok],
  };
  return `Feature: PBI 721's practice scenario\n\n  Scenario: ${name}\n${steps[kind].map((s) => `    ${s}\n`).join("")}`;
}

function scratch(c: Ctx): string {
  assert.ok(c.practice, "no practice scenario was set up");
  const dir = mkdtempSync(join(tmpdir(), "pbi721-practice-"));
  c.dir = dir;
  for (const d of ["node_modules", "src", "scripts"]) symlinkSync(join(repo, d), join(dir, d), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pbi721-practice", private: true, type: "module" }));
  mkdirSync(join(dir, "features", "steps"), { recursive: true });
  symlinkSync(join(repo, "features", "support"), join(dir, "features", "support"), "dir");
  writeFileSync(join(dir, "features", "steps", "practice.steps.ts"), PRACTICE_STEPS);
  writeFileSync(join(dir, "features", "practice.feature"), practiceText(c.practice.name, c.practice.kind));
  writeFileSync(join(dir, "records.ndjson"), "");
  return dir;
}

function records(c: Ctx): Rec[] {
  if (!c.dir) return [];
  const file = join(c.dir, "records.ndjson");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as Rec];
    } catch {
      return [];
    }
  });
}

const bffsOf = (c: Ctx, repeat: number) => records(c).filter((r): r is BffRecord => r.event === "bff" && r.scenario === String(repeat));
const startOf = (c: Ctx, repeat: number) => records(c).find((r): r is StartRecord => r.event === "start" && r.repeat === repeat);

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CUCUMBER_|PBI\d+_|BDD_REPEAT_CWD$|BDD_RUN_PROCESSES$)/.test(k)) delete env[k];
  return env;
}

/** Kills whatever the script and its repeats left running: the script's processes and every BFF a repeat started. */
function killAll(c: Ctx): void {
  const pid = c.live?.child.pid;
  if (pid !== undefined && c.live!.child.exitCode === null && c.live!.child.signalCode === null) {
    for (const k of descendants(pid)) kill(k);
    kill(pid);
  }
  for (const r of records(c)) if (r.event === "bff") kill(r.pid);
}

Before({ tags: "@pbi-721" }, function ({ pickle }) {
  ctx(this).kills = pickle.steps.some((s) => /cucumber-js process is killed outright/.test(s.text));
});

After({ tags: "@pbi-721", timeout: 60_000 }, async function () {
  const c = (this as { pbi721?: Ctx }).pbi721;
  if (!c) return;
  killAll(c);
  if (c.outside) kill(c.outside.pid);
  if (c.dir) rmSync(c.dir, { recursive: true, force: true });
});

// ---- Given ----

const KINDS: [RegExp, Kind][] = [
  [/^starts a BFF, records its process and port, and then waits$/, "waits"],
  [/^starts a BFF which keeps running when it is asked to stop, records its process and port, and then waits$/, "stubborn-waits"],
  [/^starts two BFFs on ports of their own, records each one's process and port, and then waits$/, "two-waits"],
  [/^starts a BFF, records its process and port, and then passes$/, "passes"],
  [/^starts a BFF, records its process and port, and then fails on its last step$/, "fails"],
  [/^starts a BFF, records its process and port, and then runs a step that never finishes and times out$/, "hangs"],
  [/^starts a BFF which keeps running when it is asked to stop, records its process and port, and then passes$/, "stubborn"],
  [/^starts a BFF on the same fixed port every run, records its process, and then passes$/, "fixed"],
];

Given(/^a practice scenario "([^"]*)" that (starts (?:a|two) BFFs?(?: which|,| on).*)$/, function (name: string, rest: string) {
  const kind = KINDS.find(([re]) => re.test(rest))?.[1];
  assert.ok(kind, `PBI 721's steps can't make a practice scenario that ${rest}`);
  const c = ctx(this);
  assert.equal(c.practice, undefined, "the scenario already has a practice scenario");
  c.practice = { name, kind };
});

Given("a BFF the test started itself, outside any bdd:repeat run, answering on its port", { timeout: 5 * 60_000 }, async function () {
  const c = ctx(this);
  const port = await freePort();
  const child = spawn(process.execPath, [FAKE_BFF], { cwd: repo, env: { PATH: process.env.PATH ?? "", PORT: String(port) }, stdio: "ignore" });
  assert.ok(child.pid !== undefined, "the test's own BFF didn't start");
  c.outside = { child, pid: child.pid, port };
  const ok = await tryWaitFor(`the test's own BFF answers on port ${port}`, async () => child.exitCode !== null || (await answers(port)));
  assert.ok(ok && child.exitCode === null, `the test's own BFF didn't answer on port ${port}`);
});

// ---- When ----

/**
 * PBI 376's "the owner runs `npm run bdd:repeat -- --times <n> --name <name>`" for this item's scenarios. It starts the
 * script against the practice project, and waits for it to end unless a later step kills a repeat, which waits instead.
 * `give` gets the script's result once it ends.
 */
export async function runRepeat(world: object, args: string[], give: (r: Result) => void): Promise<void> {
  const c = ctx(world);
  assert.ok(c.practice, "no practice scenario was set up");
  const nameAt = args.indexOf("--name");
  assert.equal(args[nameAt + 1], c.practice.name, `the script runs "${args[nameAt + 1]}", not the practice scenario "${c.practice.name}"`);
  const dir = scratch(c);
  const env = cleanEnv();
  env.BDD_REPEAT_CWD = dir;
  env.PBI721_DIR = dir;
  env.PBI721_RECORDS = join(dir, "records.ndjson");
  if (c.practice.kind === "fixed") {
    c.fixedPort = await freePort();
    env.PBI721_FIXED_PORT = String(c.fixedPort);
  }
  c.give = give;
  let launched!: () => void;
  const isLaunched = new Promise<void>((r) => (launched = r));
  const done = inNestedSlot(async () => {
    const child = spawn("npm", ["run", "--silent", "bdd:repeat", "--", ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: string[] = [];
    for (const s of [child.stdout!, child.stderr!]) s.on("data", (b: Buffer) => out.push(b.toString()));
    const ended = new Promise<Result>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal, out: out.join("") }));
    });
    c.live = { child, out, ended, started: Date.now() };
    launched();
    return ended;
  });
  done.catch(() => {});
  await isLaunched;
  if (!c.kills) await finish(c);
}

/** Waits for the script to end, killing it after WAIT_MS, and hands its result on. */
async function finish(c: Ctx): Promise<Result> {
  if (c.result) return c.result;
  const live = c.live;
  assert.ok(live, "the script was never started");
  const timer = setTimeout(() => killAll(c), WAIT_MS);
  const r = await live.ended;
  clearTimeout(timer);
  c.result = r;
  c.give?.(r);
  return r;
}

const tail = (c: Ctx) => (c.live?.out.join("") ?? "").split("\n").slice(-40).join("\n");

/** Waits until `count` BFFs of repeat `repeat` answer on their ports, then kills that repeat's cucumber-js process. */
async function killRepeat(c: Ctx, repeat: number, count: number): Promise<void> {
  const live = c.live;
  assert.ok(live && live.child.pid !== undefined, "the script isn't running");
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const list = bffsOf(c, repeat);
    if (list.length === count && (await Promise.all(list.map((b) => answers(b.port)))).every(Boolean)) break;
    const done: boolean = live.child.exitCode !== null || live.child.signalCode !== null;
    assert.ok(!done && Date.now() < end, `repeat ${repeat}'s ${count} BFF${count > 1 ? "s" : ""} didn't answer: ${list.length} started:\n${tail(c)}`);
    await sleep(100);
  }
  const s = startOf(c, repeat);
  assert.ok(s, `repeat ${repeat} recorded no start`);
  assert.ok(descendants(live.child.pid).includes(s.cucumber), `repeat ${repeat}'s process ${s.cucumber} isn't one the script started`);
  assert.match(cmdline(s.cucumber), /cucumber/, `repeat ${repeat}'s process ${s.cucumber} isn't cucumber-js: ${cmdline(s.cucumber)}`);
  process.kill(s.cucumber, "SIGKILL");
}

/** Kills `repeats`, one after another, then lets the rest of the repeats end and waits for the script to end. */
async function killRepeats(world: object, repeats: number[], count: number): Promise<void> {
  const c = ctx(world);
  try {
    for (const i of repeats) await killRepeat(c, i, count);
  } finally {
    if (c.dir) writeFileSync(join(c.dir, "release"), "");
  }
  await finish(c);
}

When("once repeat 1's BFF answers on its port, repeat 1's cucumber-js process is killed outright", long, async function () {
  await killRepeats(this, [1], 1);
});

When("once both of repeat 1's BFFs answer on their ports, repeat 1's cucumber-js process is killed outright", long, async function () {
  await killRepeats(this, [1], 2);
});

When("once each repeat's BFF answers on its port, that repeat's cucumber-js process is killed outright", long, async function () {
  const times = Number(/--times (\d+)/.exec(ctx(this).live?.child.spawnargs.join(" ") ?? "")?.[1]);
  assert.ok(times > 0, "the script's run count isn't known");
  await killRepeats(this, Array.from({ length: times }, (_, i) => i + 1), 1);
});

// ---- Then ----

function ran(world: object): Ctx {
  const c = ctx(world);
  assert.ok(c.result, "the script hasn't ended");
  return c;
}

/** Asserts that every BFF repeat `repeat` started, `count` of them, was gone when the repeat after it began. */
function goneBefore(c: Ctx, repeat: number, count: number): void {
  const bffs = bffsOf(c, repeat);
  assert.equal(bffs.length, count, `repeat ${repeat} started ${bffs.length} BFFs, not ${count}:\n${tail(c)}`);
  const next = startOf(c, repeat + 1);
  assert.ok(next, `repeat ${repeat + 1} never began:\n${tail(c)}`);
  const left = bffs.filter((b) => next.pids.includes(b.pid));
  assert.equal(left.length, 0, `when repeat ${repeat + 1} began, ${left.map((b) => `the BFF ${b.pid} on port ${b.port}`).join(" and ")} that repeat ${repeat} started still ran`);
}

/** Asserts that every port repeat `repeat`'s BFFs listened on was free when the repeat after it began. */
function freeBefore(c: Ctx, repeat: number, count: number): void {
  const bffs = bffsOf(c, repeat);
  assert.equal(bffs.length, count, `repeat ${repeat} started ${bffs.length} BFFs, not ${count}:\n${tail(c)}`);
  const next = startOf(c, repeat + 1);
  assert.ok(next, `repeat ${repeat + 1} never began:\n${tail(c)}`);
  const taken = bffs.filter((b) => next.ports[String(b.port)] !== true).map((b) => b.port);
  assert.deepEqual(taken, [], `when repeat ${repeat + 1} began, ports ${taken.join(", ")} that repeat ${repeat}'s BFFs listened on were taken`);
}

Then("the BFF repeat 1 started was gone before repeat 2 started", function () {
  goneBefore(ran(this), 1, 1);
});

Then("the port repeat 1's BFF listened on was free before repeat 2 started", function () {
  freeBefore(ran(this), 1, 1);
});

Then("both BFFs repeat 1 started were gone before repeat 2 started", function () {
  goneBefore(ran(this), 1, 2);
});

Then("both ports repeat 1's BFFs listened on were free before repeat 2 started", function () {
  freeBefore(ran(this), 1, 2);
});

Then("for each of repeats {int} and {int}, the BFF it started was gone before the next repeat started", function (a: number, b: number) {
  const c = ran(this);
  for (const i of [a, b]) goneBefore(c, i, 1);
});

Then("for each of repeats {int} and {int}, the port its BFF listened on was free before the next repeat started", function (a: number, b: number) {
  const c = ran(this);
  for (const i of [a, b]) freeBefore(c, i, 1);
});

Then("once the script has ended, no BFF any repeat started is still running", function () {
  const c = ran(this);
  const all = records(c).filter((r): r is BffRecord => r.event === "bff");
  assert.ok(all.length > 0, `no repeat started a BFF:\n${tail(c)}`);
  const left = all.filter((b) => running(b.pid));
  assert.equal(left.length, 0, `BFFs still run: ${left.map((b) => `${b.pid} on port ${b.port}, of repeat ${b.scenario}`).join("; ")}`);
});

Then(/^repeat (\d+) is reported as (passed|failed)$/, function (repeat: string, outcome: string) {
  const c = ran(this);
  const out = c.result!.out;
  const m = new RegExp(`\\brun ${repeat} of \\d+ (passed|failed)\\b`).exec(out);
  assert.ok(m, `the script reports nothing of run ${repeat}:\n${out}`);
  assert.equal(m[1], outcome, `the script reports run ${repeat} as ${m[1]}:\n${out}`);
});

Then("no process repeat 2 found running when it began is the BFF repeat 1 started", function () {
  const c = ran(this);
  const bffs = bffsOf(c, 1);
  assert.equal(bffs.length, 1, `repeat 1 started ${bffs.length} BFFs, not one`);
  const next = startOf(c, 2);
  assert.ok(next, `repeat 2 never began:\n${tail(c)}`);
  assert.ok(!next.pids.includes(bffs[0].pid), `repeat 2 found the BFF ${bffs[0].pid} that repeat 1 started running when it began`);
});

Then("for each of repeats {int} and {int}, no BFF the repeat before it started was running when it began", function (a: number, b: number) {
  const c = ran(this);
  for (const i of [a, b]) goneBefore(c, i - 1, 1);
});

Then("every repeat's BFF answered on the fixed port", function () {
  const c = ran(this);
  const starts = records(c).filter((r) => r.event === "start").length;
  assert.ok(starts > 0, `no repeat began:\n${tail(c)}`);
  for (let i = 1; i <= starts; i++) {
    const a = records(c).find((r) => r.event === "answered" && r.repeat === i);
    assert.ok(a && a.event === "answered", `repeat ${i}'s BFF never answered on the fixed port ${c.fixedPort}:\n${tail(c)}`);
    assert.equal(a.port, c.fixedPort, `repeat ${i}'s BFF answered on port ${a.port}, not the fixed port ${c.fixedPort}`);
  }
});

/** PBI 468's "the BFF the test started itself is still running and answering on its port", for this item's. */
export async function outsideStillAnswers(world: object): Promise<void> {
  const o = ctx(world).outside;
  assert.ok(o, "the test started no BFF of its own");
  assert.ok(running(o.pid), `the test's own BFF ${o.pid} isn't running`);
  assert.ok(await answers(o.port), `the test's own BFF doesn't answer on port ${o.port}`);
}
