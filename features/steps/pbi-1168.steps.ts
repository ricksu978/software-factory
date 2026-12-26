// Step definitions for features/pbi-1168-github-clients-come-from-the-trackers-module.feature.
//
// Each scenario works in a scratch copy of the repo's `src/` (its tracked and untracked files), beside a copy of
// package.json and tsconfig.json and a link to the repo's node_modules, so a module a scenario adds reaches no other
// scenario. The copy is removed after the scenario.
//
// The GitHub client unit test is `src/adapters/github/own-clients.test.ts`. It reads the `src/` folder it sits in, so
// a scenario runs the copy's test file, from the copy's root, and nothing else of the unit suite. Its failure names a
// module by its path from the copy's root, `src/<path>`.
//
// The modules a scenario adds:
// - one that "makes its own GitHub API client" makes an Octokit of its own from @octokit/core;
// - one that "makes a GitHub App on a client class of its own choosing" makes an @octokit/app App on an Octokit class
//   it derives itself;
// - one that "takes its GitHub API client from the tracker's module" makes its client with githubOctokit from the
//   tracker's module, src/adapters/github/rate-limit.ts.
//
// "It fails" is #1083's step, which reads the run this file leaves as the world's `unitTest`.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { long } from "./pbi-8.steps.ts";

const REPO = join(import.meta.dirname, "..", "..");
const UNIT_TEST = "src/adapters/github/own-clients.test.ts";
const TRACKER = "src/adapters/github/rate-limit.ts";

type Run = { code: number; stdout: string; stderr: string };
type World = { pbi1168Scratch?: string; unitTest?: Run };

function run(cmd: string, args: string[], cwd: string): Promise<Run> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 240_000 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) + (e && code === 1 && !stderr ? String(e.message) : "") });
    });
  });
}

function scratch(world: World): string {
  assert.ok(world.pbi1168Scratch, "the scenario made no scratch copy of src/");
  return world.pbi1168Scratch;
}

/** Writes `text` as the module at `path` (a path from the repo's root, under src/) in the scenario's copy. */
function writeModule(world: World, path: string, text: string): void {
  assert.ok(path.startsWith("src/"), `${path} isn't under src/`);
  const file = join(scratch(world), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** The import specifier from the module at `from` to the module at `to`, both paths from the repo's root. */
function specifier(from: string, to: string): string {
  const rel = relative(dirname(from), to).split("\\").join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

const OWN_CLIENT = `import { Octokit } from "@octokit/core";

export const client = new Octokit({ auth: process.env.GITHUB_TOKEN });

export async function issue(owner: string, repo: string, number: number) {
  return client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo, issue_number: number });
}
`;

const OWN_APP = `import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";

const MyOctokit = Octokit.defaults({ userAgent: "my-own-client" });

export const app = new App({ appId: 1, privateKey: process.env.GITHUB_APP_KEY ?? "", Octokit: MyOctokit });
`;

const trackedClient = (path: string) => `import { GitHubRateLimits, githubOctokit } from "${specifier(path, TRACKER)}";

const Paced = githubOctokit({ limits: new GitHubRateLimits(), installation: "1" });

export const client = new Paced({ auth: process.env.GITHUB_TOKEN });
`;

After({ tags: "@pbi-1168" }, function (this: World) {
  if (this.pbi1168Scratch) rmSync(this.pbi1168Scratch, { recursive: true, force: true });
});

Given("a scratch copy of {string}", long, async function (this: World, folder: string) {
  assert.equal(folder, "src/", `these steps copy src/ only, not ${folder}`);
  const root = mkdtempSync(join(tmpdir(), "pbi-1168-"));
  this.pbi1168Scratch = root;
  const listed = await run("git", ["ls-files", "-co", "--exclude-standard", "--", "src", "package.json", "tsconfig.json"], REPO);
  assert.equal(listed.code, 0, `git ls-files failed: ${listed.stderr}`);
  for (const path of listed.stdout.split("\n").filter(Boolean)) {
    const from = join(REPO, path);
    if (!existsSync(from)) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(from, join(root, path));
  }
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"), "dir");
  assert.ok(existsSync(join(root, TRACKER)), `the copy holds no tracker's module ${TRACKER}`);
});

Given("it holds a module {string} that makes its own GitHub API client", function (this: World, path: string) {
  writeModule(this, path, OWN_CLIENT);
});

Given("it holds a module {string} that makes a GitHub App on a client class of its own choosing", function (this: World, path: string) {
  writeModule(this, path, OWN_APP);
});

Given("it holds a module {string} that takes its GitHub API client from the tracker's module", function (this: World, path: string) {
  writeModule(this, path, trackedClient(path));
});

When("the GitHub client unit test runs against that copy", long, async function (this: World) {
  const root = scratch(this);
  this.unitTest = await run(process.execPath, ["--test", "--test-reporter=tap", UNIT_TEST], root);
});

function unitTest(world: World): Run {
  assert.ok(world.unitTest, "the GitHub client unit test didn't run");
  return world.unitTest;
}

Then("it passes", function (this: World) {
  const u = unitTest(this);
  assert.equal(u.code, 0, `the GitHub client unit test failed:\n${u.stdout}\n${u.stderr}`);
});

Then("the failure names {string}", function (this: World, path: string) {
  const u = unitTest(this);
  const out = `${u.stdout}\n${u.stderr}`;
  assert.notEqual(u.code, 0, `the GitHub client unit test passed:\n${out}`);
  assert.ok(out.includes(path), `the failure doesn't name "${path}":\n${out}`);
});

Then("the failure doesn't name {string}", function (this: World, path: string) {
  const u = unitTest(this);
  const out = `${u.stdout}\n${u.stderr}`;
  assert.notEqual(u.code, 0, `the GitHub client unit test passed:\n${out}`);
  assert.ok(!out.includes(path), `the failure names "${path}":\n${out}`);
});
