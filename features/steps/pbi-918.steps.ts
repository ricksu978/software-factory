// Step definitions for features/pbi-918-merge-conflict-brief-names-repo-test-commands.feature.
//
// Every scenario but @ac-8's runs one claim of the engine through PBI 18's harness: a real bare origin, a working clone
// the engine runs in, a scripted agent, a recording cell API and a fake repo host. On top of it:
//
// - The item's branch and "main" each gain their own "src/app.ts" once the branch was cut, so merging the base conflicts
//   there. The claim resumes at address with PR 7 open, which GitHub reports as conflicting, unless a step names another
//   stage. Both stages merge the base before they run.
// - The repo's settings are written as a .factory/config.yml and read by parseRepoConfig, as a cell reads them. A config
//   it refuses starts no cell, so there is no brief, and the Thens say why.
// - Of the repo's commands, only commands.setup runs for real, by the engine's own `sh`. The others are recorded and
//   pass, since the scratch repo has no npm project. Each command, and the conflict pass, is numbered as it starts, and
//   each command again as it ends, so the steps compare that order and no clock.
// - The conflict pass is the scripted agent while the engine reports the `merge` stage started. It records its brief and
//   what the checkout held, then resolves the conflict and commits.
// - The claim ends at the first stage boundary after the claimed stage began: the lease says a restart is coming.
import { Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { sh } from "../../src/cell/engine.ts";
import { ConfigError, parseRepoConfig, type RepoConfig } from "../../src/config/repo-config.ts";
import { runTheCell, setUp, type Ctx as CellCtx } from "./pbi-18.steps.ts";

const SPEC = "docs/superpowers/specs/2026-11-05-software-factory-design.html";
const BRANCH = "factory/pbi-482-r1";
const CONFLICTED = "src/app.ts";
const PR = 7;
const LONG = { timeout: 180_000 };
const TOOL = "node_modules/.bin/cucumber-js";
const INSTALLS_TOOLS = `mkdir -p node_modules/.bin && echo installed > ${TOOL}`;
const FAILS_ON_MARKERS = `if grep -q '^<<<<<<<' ${CONFLICTED}; then echo '${CONFLICTED} holds conflict markers' >&2; exit 1; fi`;

type Stage = "address" | "open-pr";
type Ran = { command: string; began: number; ended: number | null };
type Pass = { at: number; brief: string; conflicted: string; tools: boolean };

type Mine = {
  stage: Stage;
  conflicts: boolean;
  /** The repo's settings by their dotted names. */
  settings: Map<string, string>;
  cell: CellCtx | null;
  /** Why the cell refused the repo's config, when it did. */
  refused: string | null;
  seq: number;
  commands: Ran[];
  passes: Pass[];
  staleBranches: string | null;
};

function mine(world: object): Mine {
  const m = (world as { pbi918?: Mine }).pbi918;
  assert.ok(m, "this isn't a PBI 918 scenario");
  return m;
}

Before({ tags: "@pbi-918" }, function () {
  (this as { pbi918?: Mine }).pbi918 = {
    stage: "address", conflicts: false, settings: new Map([["bdd.parse", "npm run bdd -- --dry-run"], ["bdd.report", "reports/bdd.ndjson"]]),
    cell: null, refused: null, seq: 0, commands: [], passes: [], staleBranches: null,
  };
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function commitApp(dir: string, side: string): void {
  mkdirSync(dirname(join(dir, CONFLICTED)), { recursive: true });
  writeFileSync(join(dir, CONFLICTED), `export const side = '${side}';\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `${side}: ${CONFLICTED}`);
}

// ---- Givens ----

Given("a claimed item whose branch conflicts with its base in {string}", function (path: string) {
  assert.equal(path, CONFLICTED);
  mine(this).conflicts = true;
});

const SETTINGS = ["bdd.run", "commands.test", "commands.lint", "commands.setup"];

Given("the claimed item's repo sets {string} to {string}", function (key: string, command: string) {
  assert.ok(SETTINGS.includes(key), `no step sets ${key}`);
  mine(this).settings.set(key, command);
});

Given("the claimed item's repo sets no {string}", function (key: string) {
  assert.ok(SETTINGS.includes(key), `no step sets ${key}`);
  mine(this).settings.delete(key);
});

Given("the claimed item's repo sets {string} to a command that installs its tools", function (key: string) {
  assert.equal(key, "commands.setup");
  mine(this).settings.set(key, INSTALLS_TOOLS);
});

Given("the claimed item's repo sets {string} to a command that fails while {string} holds conflict markers", function (key: string, path: string) {
  assert.deepEqual([key, path], ["commands.setup", CONFLICTED]);
  mine(this).settings.set(key, FAILS_ON_MARKERS);
});

Given(/^the claimed item resumes at (address with its PR open|open-pr with no PR yet)$/, function (at: string) {
  mine(this).stage = at.startsWith("address") ? "address" : "open-pr";
});

// ---- the claim ----

function configYaml(m: Mine): string {
  const doc: Record<string, Record<string, string>> = {};
  for (const [key, value] of m.settings) {
    const [section, field] = key.split(".");
    (doc[section] ??= {})[field] = value;
  }
  return YAML.stringify(doc);
}

async function runClaim(world: object): Promise<void> {
  const m = mine(world);
  assert.ok(m.conflicts, "no step made the branch conflict with its base");
  let config: RepoConfig;
  try {
    config = parseRepoConfig(configYaml(m));
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    m.refused = e.message;
    return;
  }

  const cell = m.cell = setUp(world, m.stage, true);
  cell.prNumber = m.stage === "address" ? PR : null;
  // The tools setup installs are ignored, as a repo ignores its node_modules.
  appendFileSync(join(cell.dir, ".git/info/exclude"), "node_modules/\n");
  commitApp(cell.dir, "branch");
  git(cell.dir, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  cell.startHead = git(cell.dir, "rev-parse", "HEAD");
  const seed = join(cell.root, "seed");
  git(seed, "checkout", "-q", "main");
  commitApp(seed, "base");
  git(seed, "push", "-q", "origin", "main");

  cell.editConfig = (c) => { c.bdd = config.bdd; c.commands = config.commands; };
  cell.repoHost = {
    async openOrUpdatePr(p: { body: string }) { cell.prBodies.push(p.body); return { number: PR, url: `https://github.com/acme/app/pull/${PR}` }; },
    async requestReviewers() { return []; },
    async openReviewComments() { return []; },
    async prState() { return { open: true, merged: false, mergeSha: null, mergeable: false, lastChangesRequestedAt: null }; },
  };
  let began = false;
  const record = (route: string, body: Record<string, any> = {}) => cell.calls.push({ route, body, at: 0 });
  cell.apiExtra = {
    async stage(b: Record<string, any>) {
      record("/stage", b);
      if (b.status !== "started") return;
      cell.stage = b.stageId;
      if (b.stageId === m.stage) began = true;
    },
    async lease() { record("/lease"); return { stop: false, restarting: began }; },
    async release() { record("/release"); },
  };
  cell.deps = {
    home: join(cell.root, "home"),
    shell: async (command: string, cwd: string, limitMs: number, signal?: AbortSignal) => {
      const run: Ran = { command, began: ++m.seq, ended: null };
      m.commands.push(run);
      const result = command === config.commands.setup ? await sh(command, cwd, limitMs, signal) : { code: 0, out: "" };
      run.ended = ++m.seq;
      return result;
    },
  };
  cell.agent = async (a, base) => {
    if (cell.stage === "merge") {
      m.passes.push({ at: ++m.seq, brief: a.prompt, conflicted: readFileSync(join(a.cwd, CONFLICTED), "utf8"), tools: existsSync(join(a.cwd, TOOL)) });
      writeFileSync(join(a.cwd, CONFLICTED), "export const side = 'branch and base';\n");
      git(a.cwd, "add", "-A");
      git(a.cwd, "commit", "-q", "--no-edit");
    }
    return base(a);
  };
  await runTheCell(world);
}

When("the cell briefs the merge conflict pass", LONG, async function () {
  await runClaim(this);
});

When("the cell runs the claim whose base merge conflicts", LONG, async function () {
  await runClaim(this);
});

// ---- the conflict pass ----

function errorText(m: Mine): string {
  const e = m.cell?.error;
  return e ? `the cell failed: ${e instanceof Error ? e.stack : String(e)}` : "";
}

function pass(world: object): Pass {
  const m = mine(world);
  assert.equal(m.refused, null, `the cell refused the repo's config, so it briefed no merge conflict pass: ${m.refused}`);
  assert.equal(m.passes.length, 1, `the claim ran ${m.passes.length} merge conflict passes. ${errorText(m)}`);
  return m.passes[0];
}

/** The brief's sentences, one per line or full stop. A dot inside a command or a path ends none. */
const sentences = (text: string) => text.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
const FORBIDS = /\b(?:never|don't|do not|must not|mustn't)\b/i;

function briefSays(world: object, what: string, holds: (sentence: string) => boolean): void {
  const { brief } = pass(world);
  assert.ok(sentences(brief).some(holds), `the merge conflict brief doesn't tell the agent ${what}:\n${brief}`);
}

Then("the merge conflict brief contains {string} word for word", function (text: string) {
  const { brief } = pass(this);
  assert.ok(brief.includes(text), `the merge conflict brief doesn't contain ${text}:\n${brief}`);
});

Then("the merge conflict brief doesn't contain {string}", function (text: string) {
  const { brief } = pass(this);
  assert.ok(!brief.includes(text), `the merge conflict brief contains ${text}:\n${brief}`);
});

Then("the merge conflict brief names no lint command", function () {
  const { brief } = pass(this);
  // An unset command put into the brief as it is would read "undefined".
  assert.doesNotMatch(brief, /\blint\b|\bundefined\b|\bnull\b/i);
});

Then("the merge conflict brief tells the agent to run only single scenarios or single test files", function () {
  briefSays(this, "to run only single scenarios or single test files",
    (s) => /\bonly\b/i.test(s) && /\bsingle scenarios?\b/i.test(s) && /\bsingle test files?\b/i.test(s));
});

Then("the merge conflict brief tells the agent to run a single scenario with {string} and a further {string} filter", function (command: string, flag: string) {
  briefSays(this, `to run a single scenario with ${command} and a further ${flag} filter`,
    (s) => /\bsingle scenarios?\b/i.test(s) && s.includes(command) && s.replaceAll(command, "").includes(flag));
});

Then("the merge conflict brief tells the agent never to run the full suite in one run", function () {
  briefSays(this, "never to run the full suite in one run", (s) => FORBIDS.test(s) && /\bfull suite\b/i.test(s) && /\bone run\b/i.test(s));
});

Then("the merge conflict brief tells the agent never to run the full suite split into shards", function () {
  briefSays(this, "never to run the full suite split into shards", (s) => FORBIDS.test(s) && /\bfull suite\b/i.test(s) && /\bshards?\b/i.test(s));
});

Then("the merge conflict brief tells the agent never to run a bare {string}", function (command: string) {
  briefSays(this, `never to run a bare ${command}`, (s) => FORBIDS.test(s) && s.replaceAll("`", "").includes(`bare ${command}`));
});

Then("the merge conflict pass was asked to resolve {string}", function (path: string) {
  assert.equal(path, CONFLICTED);
  const p = pass(this);
  assert.ok(p.brief.includes(path), `the merge conflict brief doesn't name ${path}:\n${p.brief}`);
  assert.match(p.conflicted, /^<{7} /m, `${path} held no conflict markers when the pass started`);
});

// ---- setup ----

function setupsBefore(world: object): Ran[] {
  const m = mine(world);
  const { at } = pass(world);
  return m.commands.filter((r) => r.command === m.settings.get("commands.setup") && r.began < at);
}

Then("the setup command had finished before the merge conflict pass started", function () {
  const { at } = pass(this);
  const before = setupsBefore(this);
  assert.ok(before.length > 0, "the setup command hadn't run when the merge conflict pass started");
  assert.ok(before.every((r) => r.ended !== null && r.ended < at), "the setup command was still running when the merge conflict pass started");
});

Then("the tools it installs were in the checkout when the merge conflict pass started", function () {
  assert.ok(pass(this).tools, `${TOOL} wasn't in the checkout when the merge conflict pass started`);
});

Then("no setup command ran before the merge conflict pass started", function () {
  const { at } = pass(this);
  // The repo sets no setup command, so any command run before the pass would be one the cell made up.
  assert.deepEqual(mine(this).commands.filter((r) => r.began < at).map((r) => r.command), []);
});

Then("the claim isn't blocked on the setup command", function () {
  const m = mine(this);
  pass(this);
  assert.ok(m.cell);
  assert.equal(m.cell.error, null, errorText(m));
  const blocked = m.cell.calls.filter((x) => x.route === "/transition" && x.body.event === "blocked");
  assert.deepEqual(blocked.map((x) => x.body.question?.body), [], "the claim was blocked");
  assert.ok(m.cell.calls.some((x) => x.route === "/stage" && x.body.stageId === m.stage && x.body.status === "started"), `the claim never reached ${m.stage}`);
});

// ---- the design spec ----

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "'", nbsp: " " };

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&([a-z]+);/gi, (whole, n: string) => ENTITIES[n.toLowerCase()] ?? whole)
    .replace(/’/g, "'").replace(/\s+/g, " ").replace(/ ([.,;:!?])/g, "$1").trim();
}

When("the owner reads the {string} text in the design spec's §{int}", function (title: string, n: number) {
  const section = readFileSync(SPEC, "utf8").split(/(?=<h2\b)/)
    .find((p) => Number(/^<h2\b[^>]*>\s*<span class="n">(\d+)<\/span>/.exec(p)?.[1]) === n);
  assert.ok(section, `the design spec has no §${n}`);
  const text = [...section.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((x) => textOf(x[1])).find((t) => t.startsWith(`${title}.`));
  assert.ok(text, `the design spec's §${n} has no "${title}" text`);
  mine(this).staleBranches = text;
});

/** The text's sentences from the first that speaks of the conflict pass's brief, as a later one may call it "it". */
function aboutBrief(world: object): string[] {
  const text = mine(world).staleBranches;
  assert.ok(text, "the Stale branches text wasn't read");
  const all = sentences(text);
  const first = all.findIndex((s) => /\bconflict pass\b/i.test(s) && /\bbrief\b/i.test(s));
  assert.ok(first >= 0, `the Stale branches text says nothing of the conflict pass's brief:\n${text}`);
  return all.slice(first);
}

Then("the Stale branches text says the conflict pass's brief names the repo's {string}, {string} and {string}", function (a: string, b: string, c: string) {
  const about = aboutBrief(this);
  assert.ok(about.some((s) => /\bnam(?:es|ing)\b/i.test(s) && [a, b, c].every((k) => s.includes(k))),
    `it doesn't say the brief names ${a}, ${b} and ${c}:\n${about.join("\n")}`);
});

const SPEC_FORBIDS = /\bforbid(?:s|ding)?\b|\bnever\b/i;

Then("the Stale branches text says the conflict pass's brief forbids running the full suite", function () {
  const about = aboutBrief(this);
  assert.ok(about.some((s) => SPEC_FORBIDS.test(s) && /\bfull suite\b/i.test(s)), `it doesn't say the brief forbids running the full suite:\n${about.join("\n")}`);
});

Then("the Stale branches text says the conflict pass's brief forbids running a bare {string}", function (command: string) {
  const about = aboutBrief(this);
  assert.ok(about.some((s) => SPEC_FORBIDS.test(s) && s.includes(`bare ${command}`)), `it doesn't say the brief forbids running a bare ${command}:\n${about.join("\n")}`);
});
