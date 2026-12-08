// Step definitions for features/pbi-559-cell-bdd-two-workers.feature.
//
// The worker count setting is BDD_WORKERS. The Givens "the worker count setting is not set", "... is {int}" and
// "... is {string}" are PBI 390's (features/steps/pbi-390.steps.ts), which keep the setting in PBI 390's context, null
// for not set. This file's Given for the cell image puts what `cell/Dockerfile`'s ENV lines set it to in the same place.
//
// "When `npm run bdd` builds cucumber-js's arguments" builds them as `npm run bdd` does, without running a suite:
// src/bdd/run.ts's workerCount reads the setting from the environment a cell hands its gates' commands, which is
// src/cell/engine.ts's commandEnv applied to an environment that holds only the setting, and cucumberArgs builds the
// arguments for that count with no extra arguments after `--`. Going through commandEnv means a scenario fails if the
// cell's gates drop the setting, as `npm run bdd` in a gate would then fall back to the default.
//
// The ENV lines are read from the Dockerfile's instructions, with backslash line continuations joined and comments
// dropped. An ENV line sets one or more variables, as `ENV KEY=value ...` or the older `ENV KEY value`, with values
// that may be quoted.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cucumberArgs, SETTING, workerCount } from "../../src/bdd/run.ts";
import { commandEnv } from "../../src/cell/engine.ts";
import { ctx as pbi390 } from "./pbi-390.steps.ts";

const DOCKERFILE = "cell/Dockerfile";

type Ctx = { dockerfile?: string; envs?: [string, string][]; args?: string[] };

function ctx(world: object): Ctx {
  const w = world as { pbi559?: Ctx };
  w.pbi559 ??= {};
  return w.pbi559;
}

/** The Dockerfile's instructions, one per entry, with continuation lines joined and comment lines dropped. */
function instructions(text: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s+$/, "");
    if (line.endsWith("\\")) {
      current += line.slice(0, -1) + " ";
      continue;
    }
    current += line;
    if (current.trim() !== "") out.push(current.trim());
    current = "";
  }
  if (current.trim() !== "") out.push(current.trim());
  return out;
}

function unquote(value: string): string {
  const m = /^"(.*)"$/s.exec(value) ?? /^'(.*)'$/s.exec(value);
  return m ? m[1]!.replace(/\\(.)/g, "$1") : value.replace(/\\(.)/g, "$1");
}

/** Every variable an ENV line in `text` sets, in order, as [name, value]. */
export function envSettings(text: string): [string, string][] {
  const found: [string, string][] = [];
  for (const instruction of instructions(text)) {
    const m = /^ENV\s+(.*)$/is.exec(instruction);
    if (!m) continue;
    const body = m[1]!.trim();
    if (!/^[^\s=]+=/.test(body)) {
      const legacy = /^(\S+)\s+(.*)$/s.exec(body);
      if (legacy) found.push([legacy[1]!, legacy[2]!.trim()]);
      continue;
    }
    const pair = /([^\s=]+)=("(?:[^"\\]|\\.)*"|'[^']*'|(?:[^\s\\]|\\.)*)/g;
    for (const p of body.matchAll(pair)) found.push([p[1]!, unquote(p[2]!)]);
  }
  return found;
}

function readDockerfile(world: object): [string, string][] {
  const c = ctx(world);
  c.dockerfile ??= readFileSync(join(process.cwd(), DOCKERFILE), "utf8");
  return envSettings(c.dockerfile);
}

Given("the cell image's recipe, `cell\\/Dockerfile`", function () {
  const text = readFileSync(join(process.cwd(), DOCKERFILE), "utf8");
  ctx(this).dockerfile = text;
  assert.ok(instructions(text).length > 0, `${DOCKERFILE} holds no instruction`);
});

When("its ENV lines are read", function () {
  const envs = readDockerfile(this);
  ctx(this).envs = envs;
  assert.ok(envs.length > 0, `found no ENV setting in ${DOCKERFILE}`);
});

Then("one of them sets BDD_WORKERS to {int}", function (n: number) {
  const envs = ctx(this).envs!;
  const sets = envs.filter(([k]) => k === SETTING);
  assert.ok(
    sets.some(([, v]) => v === String(n)),
    `no ENV line in ${DOCKERFILE} sets ${SETTING} to ${n}; its ENV lines set ${JSON.stringify(envs)}`,
  );
});

Then("no ENV line in it sets BDD_WORKERS to anything other than {int}", function (n: number) {
  const others = ctx(this).envs!.filter(([k, v]) => k === SETTING && v !== String(n));
  assert.deepEqual(others, [], `${DOCKERFILE} has ENV lines that set ${SETTING} to something other than ${n}`);
});

Given("the worker count setting is what the cell image's ENV lines set it to", function () {
  const sets = readDockerfile(this).filter(([k]) => k === SETTING);
  assert.ok(sets.length > 0, `no ENV line in ${DOCKERFILE} sets ${SETTING}`);
  // The last ENV line that sets it wins, as in the built image.
  pbi390(this).workers = sets[sets.length - 1]![1];
});

When("`npm run bdd` builds cucumber-js's arguments", function () {
  const workers = pbi390(this).workers;
  const image: NodeJS.ProcessEnv = workers === null || workers === undefined ? {} : { [SETTING]: workers };
  const count = workerCount(commandEnv(image));
  assert.ok(!("error" in count), `npm run bdd refused the worker count: ${"error" in count ? count.error : ""}`);
  ctx(this).args = cucumberArgs(count.workers, []);
});

/** The values each --parallel in `args` passes, in either the `--parallel N` or `--parallel=N` form. */
function parallels(args: string[]): string[] {
  const values: string[] = [];
  args.forEach((a, i) => {
    if (a === "--parallel") values.push(args[i + 1] ?? "");
    else if (a.startsWith("--parallel=")) values.push(a.slice("--parallel=".length));
  });
  return values;
}

Then("they pass `--parallel {int}`", function (n: number) {
  const args = ctx(this).args!;
  assert.ok(parallels(args).includes(String(n)), `cucumber-js's arguments don't pass --parallel ${n}: ${JSON.stringify(args)}`);
});

Then("they pass `--parallel` only once", function () {
  const args = ctx(this).args!;
  assert.equal(parallels(args).length, 1, `cucumber-js's arguments pass --parallel other than once: ${JSON.stringify(args)}`);
});
