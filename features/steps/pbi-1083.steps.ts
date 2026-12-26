// Step definitions for features/pbi-1083-startup-lines-each-in-own-file.feature.
//
// Every scenario works in a scratch copy of the repo's working tree, so a file a scenario adds to, or removes from,
// `src/worker/start-lines/` reaches no other scenario: the copy holds the tracked and untracked files of src/, sop/,
// db/ and config/ with package.json and tsconfig.json, and links the repo's node_modules. It is removed after the
// scenario.
//
// "The worker starts" is PBI 156's step, which runs `workerStart` when a scenario sets it. Here it starts the worker's
// real main, from the copy's src/worker/main.ts, in a process of its own (features/fixtures/pbi-1083/start-worker.ts),
// with settings that go no further than its start-up's settings check, so no board, repo host or database is reached.
// What it prints is its stdout; what it logs is its stdout and stderr. It "goes on starting" when its start gets past
// the startup lines to that settings check, whose message is "Azure mode isn't wired yet...".
//
// What a startup line file is, as these steps read one: a `.ts` file in `src/worker/start-lines/`, other than a
// `*.test.ts` file, that exports `line`: the line's text, or a function that gives it (as a string, or a promise of one).
// A scenario's file that "gives the line X" is `export const line = (): string => "X";`.
//
// The startup lines' unit test is `src/worker/start-lines.test.ts`, and it reads the folder beside it,
// `src/worker/start-lines/`. A scenario runs that one test file in its copy, whose folder holds the scenario's files,
// with the TAP reporter. Its duplicate check is the test whose name has "same text" in it.
//
// The branch scenarios run real git in the copy: its tree is committed as `main`, and a branch that adds a startup line
// "Line A is live." adds the file `src/worker/start-lines/<branch>.ts` giving it.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { long } from "./pbi-8.steps.ts";

const REPO = join(import.meta.dirname, "..", "..");
const FOLDER = "src/worker/start-lines";
const UNIT_TEST = "src/worker/start-lines.test.ts";
const START_WORKER = join(REPO, "features", "fixtures", "pbi-1083", "start-worker.ts");
/** The start of the message of main's settings check, the step after the startup lines. */
const SETTINGS_CHECK = "Azure mode isn't wired yet";

/** The lines the worker printed at startup before this change, word for word, as src/worker/main.ts printed them. */
export const RECORDED_LINES = [
  "poller: merges no PR while a Definition of Done line fails at its head",
  "worker: a stage that re-runs failed CI checks ends its claim through ci_pending, and its next claim reads the re-run (#974)",
  "worker: a re-run CI check the repo host doesn't list yet hasn't finished, so its stage ends its claim through ci_pending instead of passing it (#1053)",
  "worker: an agent's test run reports the suite's own exit status through a pipe, with FACTORY_PG_BIN and BDD_WORKERS in its environment (#827)",
  "worker: the Retro's filing comments on the newest covering closed retro issue when it was closed as not planned (#1028)",
  "live evidence: reads a PR's section up to the factory's trailer, and a log line quoted on its own line ahead of code its prose names (#1012)",
  "live evidence: each worker reads an Accepted item's merged PR body with its own parser and looks for what it reads (#1034)",
  "worker: a failed attempt that hands findings to its retry gives those findings as its failure reason, not its message (#1005)",
];
/** The constants src/worker/main.ts printed the recorded lines from before this change. */
const LINE_CONSTANTS = [
  "DOD_MERGE_HOLD_LINE", "CI_RERUN_LINE", "CI_RERUN_UNLISTED_LINE", "TEST_RUN_LINE", "RETRO_NOT_PLANNED_LINE",
  "LIVE_EVIDENCE_READING_LINE", "LIVE_EVIDENCE_REREAD_LINE", "FINDINGS_REASON_LINE",
];

type Run = { code: number; stdout: string; stderr: string };
type Started = { stdout: string[]; logged: string[]; outcome: string | null };
type FileLine = { file: string; line?: unknown; error?: string };
type GitStep = { step: string; conflict: boolean; output: string };
type Ctx = {
  scratch?: string;
  started?: Started;
  read?: FileLine[];
  mainText?: string;
  git: GitStep[];
  diff?: { status: string; path: string }[];
  added?: string;
  removedLine?: string;
  unit?: Run;
  existing?: string;
  existingLine?: string;
};

const ctxs = new WeakMap<object, Ctx>();
function ctx(world: object): Ctx {
  let c = ctxs.get(world);
  if (!c) ctxs.set(world, c = { git: [] });
  return c;
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<Run> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 240_000 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) + (e && code === 1 && !stderr ? String(e.message) : "") });
    });
  });
}

/** The scenario's scratch copy of the repo, made the first time it's asked for, and set as how the worker starts. */
async function scratch(world: object): Promise<string> {
  const c = ctx(world);
  if (c.scratch) return c.scratch;
  const root = mkdtempSync(join(tmpdir(), "pbi-1083-"));
  c.scratch = root;
  const listed = await run("git", ["ls-files", "-co", "--exclude-standard", "--", "src", "sop", "db", "config", "package.json", "tsconfig.json"], REPO);
  assert.equal(listed.code, 0, `git ls-files failed: ${listed.stderr}`);
  for (const path of listed.stdout.split("\n").filter(Boolean)) {
    const from = join(REPO, path);
    if (!existsSync(from)) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(from, join(root, path));
  }
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"), "dir");
  (world as { workerStart?: () => Promise<void> }).workerStart = async () => {
    c.started = await startWorker(root);
  };
  return root;
}

/** Starts the worker's main from the copy at `root`, and gives back what it printed and logged. */
async function startWorker(root: string): Promise<Started> {
  const r = await run(process.execPath, [START_WORKER, join(root, "src", "worker", "main.ts")], root, { PATH: process.env.PATH, HOME: process.env.HOME });
  const stdout = r.stdout.split("\n");
  if (stdout.at(-1) === "") stdout.pop();
  const stderr = r.stderr.split("\n").filter((l) => l !== "");
  const last = stderr.findLast((l) => l.startsWith("worker start: "));
  return {
    stdout,
    logged: [...stdout, ...stderr.filter((l) => l !== last)],
    outcome: last ? last.slice("worker start: ".length) : null,
  };
}

function started(world: object): Started {
  const s = ctx(world).started;
  assert.ok(s, "the worker wasn't started");
  return s;
}

const showOutput = (s: Started) => `the worker's output:\n${s.logged.join("\n")}\nits start: ${s.outcome}`;
const timesPrinted = (s: Started, line: string) => s.stdout.filter((l) => l === line).length;

function assertPrintedOnce(s: Started, lines: string[]): void {
  for (const line of lines) assert.equal(timesPrinted(s, line), 1, `"${line}" was printed ${timesPrinted(s, line)} times, not once\n${showOutput(s)}`);
}

/** Writes a startup line file at `path` in the copy that gives `line`. */
function writeLineFile(root: string, path: string, line: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `export const line = (): string => ${JSON.stringify(line)};\n`);
}

/** The startup line files in the folder at `dir`, by name. */
function lineFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
}

/** What each startup line file in the folder at `dir` gives, read by importing it and reading or calling its `line`. */
async function readFolder(dir: string): Promise<FileLine[]> {
  const out: FileLine[] = [];
  for (const file of lineFiles(dir)) {
    try {
      const mod = await import(pathToFileURL(join(dir, file)).href) as { line?: unknown };
      if (mod.line === undefined) out.push({ file, error: "exports no `line`" });
      else out.push({ file, line: typeof mod.line === "function" ? await (mod.line as () => unknown)() : mod.line });
    } catch (e) {
      out.push({ file, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** Empties the copy's startup lines folder, so it holds only the scenario's files. */
function emptyFolder(root: string): void {
  rmSync(join(root, FOLDER), { recursive: true, force: true });
  mkdirSync(join(root, FOLDER), { recursive: true });
}

// ---- git in the copy ----

const GIT_CONFIG = ["-c", "user.name=pbi-1083", "-c", "user.email=pbi-1083@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];

async function git(root: string, ...args: string[]): Promise<Run> {
  return run("git", [...GIT_CONFIG, ...args], root);
}

async function gitOk(root: string, ...args: string[]): Promise<Run> {
  const r = await git(root, ...args);
  assert.equal(r.code, 0, `git ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r;
}

/** The copy, committed as `main`, made a git repo the first time it's asked for. */
async function repo(world: object): Promise<string> {
  const root = await scratch(world);
  if (!existsSync(join(root, ".git"))) {
    await gitOk(root, "init", "-q", "-b", "main");
    await gitOk(root, "add", "-A");
    await gitOk(root, "commit", "-q", "-m", "main");
  }
  return root;
}

/** The startup line a branch named like "add-line-a" adds: "Line A is live.". */
const lineOf = (branch: string) => `Line ${branch.replace(/^add-line-/, "").toUpperCase()} is live.`;

async function addLineBranch(root: string, branch: string, line: string, path = `${FOLDER}/${branch}.ts`): Promise<void> {
  await gitOk(root, "checkout", "-q", "-b", branch, "main");
  writeLineFile(root, path, line);
  await gitOk(root, "add", "-A");
  await gitOk(root, "commit", "-q", "-m", `Add the startup line "${line}"`);
}

/** Merges `from` into `into`, recording whether git reported a conflict, and leaves no merge under way. */
async function merge(world: object, into: string, from: string): Promise<void> {
  const root = await repo(world);
  await gitOk(root, "checkout", "-q", into);
  const r = await git(root, "merge", "--no-ff", "--no-edit", from);
  const output = `${r.stdout}\n${r.stderr}`;
  const conflict = r.code !== 0 || /CONFLICT/.test(output);
  ctx(world).git.push({ step: `${into} merges ${from}`, conflict, output });
  if (conflict) await git(root, "merge", "--abort");
}

After({ tags: "@pbi-1083" }, function () {
  const c = ctxs.get(this);
  if (c?.scratch) rmSync(c.scratch, { recursive: true, force: true });
});

// ---- Given ----

Given("the startup lines the worker printed before this change, recorded word for word", long, async function () {
  // RECORDED_LINES holds them; the worker starts from a copy of the repo as it is.
  await scratch(this);
});

Given("a branch {string} off main that adds a startup line {string}", long, async function (branch: string, line: string) {
  await addLineBranch(await repo(this), branch, line);
});

Given("a branch {string} off the same main that adds a startup line {string}", long, async function (branch: string, line: string) {
  await addLineBranch(await repo(this), branch, line);
});

Given("branches {string}, {string} and {string} off the same main, each adding its own startup line", long, async function (a: string, b: string, cc: string) {
  const root = await repo(this);
  for (const branch of [a, b, cc]) await addLineBranch(root, branch, lineOf(branch));
});

Given("a new file {string} that gives the line {string}", long, async function (path: string, line: string) {
  writeLineFile(await scratch(this), path, line);
});

Given("a branch off main that adds a startup line by adding one file to {string}", long, async function (folder: string) {
  const root = await repo(this);
  const path = `${folder.replace(/\/$/, "")}/example-new-line.ts`;
  await addLineBranch(root, "add-example-line", "Example evidence is live.", path);
  ctx(this).added = path;
});

Given("the file that gives the line {string} is in {string}", long, async function (line: string, folder: string) {
  const path = `${folder.replace(/\/$/, "")}/example-new-line.ts`;
  writeLineFile(await scratch(this), path, line);
  const c = ctx(this);
  c.added = path;
  c.removedLine = line;
});

Given("a file {string} in the folder that exports no line", long, async function (path: string) {
  const root = await scratch(this);
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), "export const notALine = 1;\n");
});

Given("a file {string} in the folder whose function throws {string}", long, async function (path: string, message: string) {
  const root = await scratch(this);
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `export function line(): string {\n  throw new Error(${JSON.stringify(message)});\n}\n`);
});

Given("a file {string} in the folder that gives an empty line", long, async function (path: string) {
  writeLineFile(await scratch(this), path, "");
});

Given("a startup lines folder holding a file {string} that gives the line {string}", long, async function (file: string, line: string) {
  const root = await scratch(this);
  emptyFolder(root);
  writeLineFile(root, `${FOLDER}/${file}`, line);
});

Given("the folder holds a file {string} that gives the line {string}", long, async function (file: string, line: string) {
  writeLineFile(await scratch(this), `${FOLDER}/${file}`, line);
});

Given("a startup lines folder holding a copy of an existing startup line file", long, async function () {
  const root = await scratch(this);
  const c = ctx(this);
  // The repo's own folder's first file, and the text it gives, read from the repo.
  const given = (await readFolder(join(REPO, FOLDER))).find((f) => typeof f.line === "string" && f.line !== "");
  const text = given ? readFileSync(join(REPO, FOLDER, given.file), "utf8") : undefined;
  emptyFolder(root);
  if (given && text !== undefined) {
    writeFileSync(join(root, FOLDER, given.file), text);
    c.existing = given.file;
    c.existingLine = given.line as string;
  }
});

Given("the folder holds a new file {string} that gives the same text as that existing file", long, async function (file: string) {
  const c = ctx(this);
  // With no existing file to copy, the Then that names it fails.
  writeLineFile(await scratch(this), `${FOLDER}/${file}`, c.existingLine ?? "No existing startup line file was found to copy.");
});

// ---- When ----

When("the files in {string} are read", long, async function (folder: string) {
  ctx(this).read = await readFolder(join(REPO, folder));
});

When("the worker's start-up code in {string} is read", function (path: string) {
  ctx(this).mainText = readFileSync(join(REPO, path), "utf8");
});

When("{string} merges into main", long, async function (branch: string) {
  await merge(this, "main", branch);
});

When("{string} then merges main", long, async function (branch: string) {
  await merge(this, branch, "main");
});

When("{string} merges main and then merges into main", long, async function (branch: string) {
  await merge(this, branch, "main");
  await merge(this, "main", branch);
});

When("the branch's changes against main are listed", long, async function () {
  const root = await repo(this);
  const r = await gitOk(root, "diff", "--name-status", "main...HEAD");
  ctx(this).diff = r.stdout.split("\n").filter(Boolean).map((l) => {
    const [status, ...rest] = l.split("\t");
    return { status, path: rest.at(-1) ?? "" };
  });
});

When("that file is removed", function () {
  const c = ctx(this);
  assert.ok(c.scratch && c.added, "no file was put in the folder");
  unlinkSync(join(c.scratch, c.added));
});

When("the startup lines' unit test runs against that folder", long, async function () {
  const root = await scratch(this);
  ctx(this).unit = await run(process.execPath, ["--test", "--test-reporter=tap", UNIT_TEST], root);
});

// ---- Then: what the worker prints and logs ----

Then("it prints each recorded line with the same text", function () {
  const s = started(this);
  for (const line of RECORDED_LINES) assert.ok(s.stdout.includes(line), `the worker didn't print "${line}"\n${showOutput(s)}`);
});

Then("it prints each recorded line exactly once", function () {
  assertPrintedOnce(started(this), RECORDED_LINES);
});

Then("it prints {string} once", function (line: string) {
  assertPrintedOnce(started(this), [line]);
});

Then("it still prints every recorded startup line once", function () {
  assertPrintedOnce(started(this), RECORDED_LINES);
});

Then("it prints every recorded startup line once", function () {
  assertPrintedOnce(started(this), RECORDED_LINES);
});

Then("it doesn't print {string}", function (line: string) {
  const s = started(this);
  assert.equal(timesPrinted(s, line), 0, `the worker printed "${line}"\n${showOutput(s)}`);
});

Then("it still prints every other startup line once", long, async function () {
  const c = ctx(this);
  const s = started(this);
  assert.ok(c.scratch);
  // The other startup lines are those the folder's other files give, today's recorded lines among them.
  const others = await readFolder(join(c.scratch, FOLDER));
  const lines = others.map((f) => f.line).filter((l): l is string => typeof l === "string" && l !== "");
  for (const line of RECORDED_LINES) {
    assert.ok(lines.includes(line), `no other file in ${FOLDER} gives the startup line "${line}"; its files: ${JSON.stringify(others)}`);
  }
  assert.ok(!lines.includes(c.removedLine ?? ""), `a file in ${FOLDER} still gives "${c.removedLine}"`);
  assertPrintedOnce(s, lines);
});

/** Asserts the worker logged a line naming `file` with a reason beside the name. */
function assertLoggedWithReason(world: object, file: string, reason?: string): void {
  const s = started(world);
  const naming = s.logged.filter((l) => l.includes(file));
  assert.ok(naming.length, `the worker logged no line naming "${file}"\n${showOutput(s)}`);
  if (reason !== undefined) {
    assert.ok(naming.some((l) => l.includes(reason)), `no line naming "${file}" gives the reason "${reason}": ${JSON.stringify(naming)}`);
  } else {
    const withReason = naming.some((l) => (l.replaceAll(file, "").match(/[A-Za-z]/g) ?? []).length >= 10);
    assert.ok(withReason, `no line naming "${file}" gives a reason: ${JSON.stringify(naming)}`);
  }
}

Then("it logs that {string} gave no startup line, with the reason", function (file: string) {
  assertLoggedWithReason(this, file);
});

Then("it logs {string} with its reason", function (file: string) {
  assertLoggedWithReason(this, file);
});

Then("it logs {string} with the reason {string}", function (file: string, reason: string) {
  assertLoggedWithReason(this, file, reason);
});

Then("it prints no blank line for it", function () {
  const s = started(this);
  assert.ok(!s.stdout.some((l) => l.trim() === ""), `the worker printed a blank line\n${showOutput(s)}`);
});

Then("the worker goes on starting", function () {
  const s = started(this);
  assert.ok(s.outcome?.startsWith(SETTINGS_CHECK), `the worker's start didn't get past its startup lines to its settings check\n${showOutput(s)}`);
});

// ---- Then: the folder and the start-up code ----

Then("each recorded line is given by exactly one file there", function () {
  const read = ctx(this).read ?? [];
  for (const line of RECORDED_LINES) {
    const giving = read.filter((f) => f.line === line).map((f) => f.file);
    assert.equal(giving.length, 1, `"${line}" is given by ${giving.length} files in ${FOLDER}, not one: ${JSON.stringify(giving)}\nthe folder's files: ${JSON.stringify(read)}`);
  }
});

Then("no file there gives more than one line", function () {
  for (const f of ctx(this).read ?? []) {
    assert.equal(typeof f.line, "string", `${f.file} doesn't give a line's text: ${JSON.stringify(f)}`);
    assert.ok(!(f.line as string).includes("\n"), `${f.file} gives more than one line: ${JSON.stringify(f.line)}`);
  }
});

Then("it names none of the startup lines one by one", function () {
  const text = ctx(this).mainText ?? "";
  for (const name of LINE_CONSTANTS) assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `src/worker/main.ts names ${name}`);
  for (const line of RECORDED_LINES) assert.ok(!text.includes(line), `src/worker/main.ts holds the line "${line}"`);
});

Then("it prints the startup lines only by reading the startup lines folder", function () {
  const text = ctx(this).mainText ?? "";
  assert.match(text, /from "\.\/start-lines(\.ts|\/[^"]*)"/, "src/worker/main.ts doesn't import what reads the startup lines folder");
});

// ---- Then: git ----

function assertNoConflict(world: object): void {
  const steps = ctx(world).git;
  assert.ok(steps.length, "no merge was made");
  for (const g of steps) assert.ok(!g.conflict, `git reported a conflict as ${g.step}:\n${g.output}`);
}

Then("git reports no conflict", function () {
  assertNoConflict(this);
});

Then("git reports no conflict at any step", function () {
  assertNoConflict(this);
});

Then("the worker on {string} prints {string} and {string} as it starts", long, async function (branch: string, a: string, b: string) {
  const root = await repo(this);
  await gitOk(root, "checkout", "-q", branch);
  const s = await startWorker(root);
  assertPrintedOnce(s, [a, b]);
});

Then("the worker on {string} prints all three new lines as it starts", long, async function (branch: string) {
  const root = await repo(this);
  await gitOk(root, "checkout", "-q", branch);
  const s = await startWorker(root);
  assertPrintedOnce(s, ["add-line-a", "add-line-b", "add-line-c"].map(lineOf));
});

Then("the only file changed is the new file in {string}", function (folder: string) {
  const diff = ctx(this).diff ?? [];
  assert.equal(diff.length, 1, `the branch changes ${diff.length} files, not one: ${JSON.stringify(diff)}`);
  assert.equal(diff[0].status, "A", `${diff[0].path} isn't a new file: ${diff[0].status}`);
  assert.ok(diff[0].path.startsWith(folder.replace(/\/?$/, "/")), `${diff[0].path} isn't in ${folder}`);
});

Then("{string} is unchanged", function (path: string) {
  const diff = ctx(this).diff ?? [];
  assert.ok(!diff.some((d) => d.path === path), `the branch changes ${path}`);
});

Then("no existing test file is changed", function () {
  const diff = ctx(this).diff ?? [];
  const tests = diff.filter((d) => d.status !== "A" && (/\.test\.ts$/.test(d.path) || d.path.startsWith("features/")));
  assert.deepEqual(tests, [], "the branch changes existing tests");
});

Then("the startup lines' unit test passes on the branch", long, async function () {
  const root = await repo(this);
  const r = await run(process.execPath, ["--test", UNIT_TEST], root);
  assert.equal(r.code, 0, `${UNIT_TEST} doesn't pass on the branch:\n${r.stdout}\n${r.stderr}`);
});

// ---- Then: the startup lines' unit test ----

/**
 * The unit test run the scenario's When made: this file's startup lines' test, or another feature's unit test run
 * left as the world's `unitTest` (#1168's GitHub client test, #713's push-path guard test), so "it fails" serves all.
 */
function unit(world: object): Run {
  const u = ctx(world).unit ?? (world as { unitTest?: Run }).unitTest;
  assert.ok(u, "no unit test ran");
  return u;
}

Then("it fails", function () {
  const u = unit(this);
  assert.notEqual(u.code, 0, `the unit test passed:\n${u.stdout}`);
});

Then("the failure names {string} and {string}", function (a: string, b: string) {
  const u = unit(this);
  const out = `${u.stdout}\n${u.stderr}`;
  assert.notEqual(u.code, 0, "the startup lines' unit test passed");
  for (const file of [a, b]) assert.ok(out.includes(file), `the failure doesn't name "${file}":\n${out}`);
});

Then("the failure names {string} and the existing file", function (file: string) {
  const c = ctx(this);
  const u = unit(this);
  const out = `${u.stdout}\n${u.stderr}`;
  assert.ok(c.existing, `${FOLDER} held no startup line file to copy`);
  assert.notEqual(u.code, 0, "the startup lines' unit test passed");
  for (const name of [file, c.existing]) assert.ok(out.includes(name), `the failure doesn't name "${name}":\n${out}`);
});

Then("the duplicate startup line check passes", function () {
  const u = unit(this);
  const out = `${u.stdout}\n${u.stderr}`;
  const passed = out.split("\n").filter((l) => /^\s*ok \d+ - .*same text/i.test(l));
  const failed = out.split("\n").filter((l) => /^\s*not ok \d+ - .*same text/i.test(l));
  assert.ok(passed.length && !failed.length, `the startup lines' unit test's "same text" check didn't pass:\n${out}`);
});
