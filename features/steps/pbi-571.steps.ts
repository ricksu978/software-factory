// Step definitions for features/pbi-571-first-keeps-working-holds-in-ci.feature.
//
// The @ac-1 and @ac-2 scenarios run the real `npm run bdd:repeat` on #157's takeover scenario through #376's steps,
// under #376's "first-keeps-working" fault, and in CI's conditions through #581's Given. Each scenario here runs the
// script itself, with no other fault, so #376 never starts its runs ahead for it: a Before hook gives #376's context an
// environment of its own, as #581's @ac-4 scenarios do.
//
// "The fault lets the news through to the first worker by <way>" is a fault of the test's own, read in the inner run by
// #376's first-keeps-working hook through PBI571_NEWS_THROUGH:
//   an error on its lock connection                         "error": the lock client's error, and a failed lock-client
//                                                           query, reach the worker
//   the end of its lock connection                          "end": the lock client's end reaches the worker
//   Postgres no longer listing its lock session as holding  "pg_locks": the pool's check of pg_locks is answered truly,
//                                                           and the clocks are moved on to the first worker's next check
// "On run <i> only" sets PBI571_NEWS_RUN to i, and PBI571_RUN_COUNT to a file the inner runs count themselves in.
//
// The report of a run is the part of the script's output from the line naming that run, "run <i> of <n> passed" or
// "run <i> of <n> failed", up to the next such line or the closing "<p> of <n> runs passed". It is expected to say, in
// those words, either "the first worker heard of its lost lock by <way>", with the way as the feature names it, or "the
// first worker never heard of its lost lock".
//
// "CI picks the BDD scenarios it runs" reads the tag expression CI's workflow hands `npm run bdd -- --tags`, and has
// cucumber-js list, in a dry run with the suite's step definitions, the scenarios that expression selects.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { long } from "./pbi-8.steps.ts";
import { ctx as p376, FAULTS } from "./pbi-376.steps.ts";
import { exactName } from "../../src/bdd/repeat.ts";

const repo = process.cwd();

const WAYS: Record<string, string> = {
  "an error on its lock connection": "error",
  "the end of its lock connection": "end",
  "Postgres no longer listing its lock session as holding": "pg_locks",
};
const WAY = Object.keys(WAYS).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

type Ctx = { counter?: string; faults?: string[]; picked?: { selected: boolean; tags: string[]; name: string } };

function ctx(world: object): Ctx {
  const w = world as { pbi571?: Ctx };
  w.pbi571 ??= {};
  return w.pbi571;
}

// ---- Hooks ----

// Each scenario here runs bdd:repeat itself, so #376 doesn't run the other faults ahead for it.
Before({ tags: "@pbi-571 and (@ac-1 or @ac-2)" }, function () {
  p376(this).env ??= {};
});

After({ tags: "@pbi-571" }, function () {
  const c = ctx(this).counter;
  if (c) rmSync(c, { recursive: true, force: true });
});

// ---- Given ----

function letThrough(world: object, way: string, run?: number): void {
  const env: Record<string, string> = { PBI571_NEWS_THROUGH: WAYS[way] };
  if (run !== undefined) {
    const dir = mkdtempSync(join(tmpdir(), "pbi571-runs-"));
    ctx(world).counter = dir;
    env.PBI571_NEWS_RUN = String(run);
    env.PBI571_RUN_COUNT = join(dir, "runs");
  }
  p376(world).env = { ...p376(world).env, ...env };
}

Given(new RegExp(`^the fault lets the news through to the first worker by (${WAY})$`), function (way: string) {
  letThrough(this, way);
});

Given(new RegExp(`^the fault lets the news through to the first worker by (${WAY}) on run (\\d+) only$`), function (way: string, run: string) {
  letThrough(this, way, Number(run));
});

// ---- Then: each run's report ----

function output(world: object): string {
  const r = p376(world).result;
  assert.ok(r, "the script never ran");
  return r.out;
}

/** Each run's report: its lines from the one naming the run to the next run's, or the closing count. */
function reports(out: string): Map<number, string> {
  const lines = out.split("\n");
  const found = new Map<number, string>();
  let run: number | undefined;
  let held: string[] = [];
  const close = () => {
    if (run !== undefined) found.set(run, held.join("\n"));
  };
  for (const line of lines) {
    const m = /^run (\d+) of \d+ (?:passed|failed)\b/.exec(line);
    if (m) {
      close();
      run = Number(m[1]);
      held = [line];
    } else if (/^\d+ of \d+ runs passed\b/.test(line)) {
      close();
      run = undefined;
      held = [];
    } else if (run !== undefined) held.push(line);
  }
  close();
  return found;
}

function report(world: object, run: number): string {
  const out = output(world);
  const r = reports(out).get(run);
  assert.ok(r !== undefined, `the script reports no run ${run}:\n${out}`);
  return r;
}

const NEVER = /the first worker never heard of its lost lock/i;
const HEARD_BY = /the first worker heard of its lost lock by /i;

function saysNever(world: object, run: number): void {
  const r = report(world, run);
  assert.match(r, NEVER, `the report of run ${run} doesn't say the first worker never heard of its lost lock:\n${r}`);
  assert.doesNotMatch(r, HEARD_BY, `the report of run ${run} says the first worker heard of its lost lock:\n${r}`);
}

function saysHeardBy(world: object, run: number, way: string): void {
  const r = report(world, run);
  assert.ok(r.toLowerCase().includes(`the first worker heard of its lost lock by ${way}`.toLowerCase()),
    `the report of run ${run} doesn't say the first worker heard of its lost lock by ${way}:\n${r}`);
  assert.doesNotMatch(r, NEVER, `the report of run ${run} says the first worker never heard of its lost lock:\n${r}`);
}

function runCount(world: object): number {
  const out = output(world);
  const m = [...out.matchAll(/\b\d+ of (\d+) runs passed\b/gi)].at(-1);
  assert.ok(m, `the script reports no count of runs:\n${out}`);
  return Number(m[1]);
}

const each = (world: object) => Array.from({ length: runCount(world) }, (_, i) => i + 1);

Then("the report of each run says the first worker never heard of its lost lock", function () {
  for (const i of each(this)) saysNever(this, i);
});

Then(new RegExp(`^the report of each run says the first worker heard of its lost lock by (${WAY})$`), function (way: string) {
  for (const i of each(this)) saysHeardBy(this, i, way);
});

Then(new RegExp(`^the report of run (\\d+) says the first worker heard of its lost lock by (${WAY})$`), function (run: string, way: string) {
  saysHeardBy(this, Number(run), way);
});

Then(/^the reports of runs (\d+) and (\d+) say the first worker never heard of its lost lock$/, function (a: string, b: string) {
  for (const i of [Number(a), Number(b)]) saysNever(this, i);
});

// ---- CI's scenarios ----

/** The tag expression CI's workflow runs `npm run bdd` with. */
function ciTags(): string {
  const yml = readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8");
  const m = /npm run bdd -- --tags "([^"]+)"/.exec(yml);
  assert.ok(m, "CI's workflow runs `npm run bdd` with no tag expression");
  return m[1];
}

/** A dry run of cucumber-js over the suite with CI's tags, in the message format. */
function dryRun(tags: string, name: string): Promise<string> {
  const bin = join(repo, "node_modules", "@cucumber", "cucumber", "bin", "cucumber.js");
  const args = [bin, "--dry-run", "--import", "features/support/**/*.ts", "--import", "features/steps/**/*.ts", "--tags", tags, "--name", exactName(name), "--format", "message"];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`cucumber-js couldn't list CI's scenarios (code ${code}):\n${Buffer.concat(err).toString()}`));
      else resolve(Buffer.concat(out).toString());
    });
  });
}

const FIRST_KEEPS_WORKING = "The takeover scenario fails when the first worker keeps working without the lock";

When("CI picks the BDD scenarios it runs", long, async function () {
  const out = await dryRun(ciTags(), FIRST_KEEPS_WORKING);
  const messages = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, { id?: string; name?: string; uri?: string; tags?: { name: string }[]; pickleId?: string }>);
  const pickle = messages.map((m) => m.pickle).find((p) => p?.name === FIRST_KEEPS_WORKING && p.uri?.includes("pbi-376"));
  assert.ok(pickle, `the suite has no #376 scenario named "${FIRST_KEEPS_WORKING}"`);
  const selected = messages.some((m) => m.testCase?.pickleId === pickle.id);
  ctx(this).picked = { selected, tags: (pickle.tags ?? []).map((t) => t.name), name: pickle.name! };
});

Then(/^#376's scenario "(.*)" is among them$/, function (name: string) {
  const p = ctx(this).picked;
  assert.ok(p && p.name === name, `CI's scenarios were never read for "${name}"`);
  assert.ok(p.selected, `CI's tags "${ciTags()}" leave out #376's scenario "${name}", tagged ${p.tags.join(" ")}`);
});

Then("that scenario is not tagged @local", function () {
  const p = ctx(this).picked;
  assert.ok(p, "CI's scenarios were never read");
  assert.ok(!p.tags.includes("@local"), `#376's scenario "${p.name}" is tagged ${p.tags.join(" ")}`);
});

// ---- #376's FAULTS ----

When("the owner reads the faults #376's steps list in `FAULTS`", function () {
  ctx(this).faults = [...FAULTS];
});

Then(/^`FAULTS` lists "(.*)", "(.*)" and "(.*)"$/, function (a: string, b: string, c: string) {
  const names = [a, b, c];
  const listed = ctx(this).faults;
  assert.ok(listed, "`FAULTS` was never read");
  for (const n of names) assert.ok(listed.includes(n), `\`FAULTS\` lists ${JSON.stringify(listed)}, not "${n}"`);
});
