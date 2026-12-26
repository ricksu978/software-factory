// #1168: what ownClients counts as a module making its own GitHub API client, on scratch src/ folders.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ownClients } from "./own-clients.ts";

const TRACKER = `import { Octokit } from "@octokit/core";
export class GitHubRateLimits {}
export function githubOctokit() { return Octokit.defaults({}); }
export const TimedOctokit = Octokit.defaults({});
export function timedOctokit() { return Octokit.defaults({}); }
export function boardOctokit(login, limits) { return limits ? githubOctokit() : TimedOctokit; }
export function cellClient(getToken, pacing) { return async () => new TimedOctokit(); }
export function jwtApp() { return {}; }
`;

/** A scratch `src/` holding the tracker's module and `files`, by path under src/. */
function src(files: Record<string, string>): string {
  const root = join(mkdtempSync(join(tmpdir(), "own-clients-")), "src");
  for (const [path, text] of Object.entries({ "adapters/github/rate-limit.ts": TRACKER, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function check(files: Record<string, string>): string[] {
  const root = src(files);
  try {
    return ownClients(root);
  } finally {
    rmSync(dirname(root), { recursive: true, force: true });
  }
}

test("the tracker's module may make clients", () => {
  assert.deepEqual(check({}), []);
});

test("a module that imports Octokit from @octokit/core is named", () => {
  assert.deepEqual(check({ "watcher/a.ts": `import { Octokit } from "@octokit/core";\nexport const k = new Octokit();\n` }), ["src/watcher/a.ts"]);
});

test("other Octokit client packages count too", () => {
  const found = check({
    "a.ts": `import { Octokit } from "@octokit/rest";\n`,
    "b.ts": `import { Octokit } from "octokit";\n`,
    "c.ts": `import { graphql } from "@octokit/graphql";\n`,
    "d.ts": `import { request } from "@octokit/request";\n`,
  });
  assert.deepEqual(found, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
});

test("a type-only import makes no client", () => {
  assert.deepEqual(check({ "a.ts": `import type { Octokit } from "@octokit/core";\nexport type K = Octokit;\n` }), []);
});

test("an import named only in a comment makes no client", () => {
  assert.deepEqual(check({ "a.ts": `// import { Octokit } from "@octokit/core";\n/* new App({ appId }) */\nexport const x = 1;\n` }), []);
});

test("an App on the tracker's module's paced client class, or its JWT-only App, isn't named", () => {
  const text = `import { App } from "@octokit/app";
import { githubOctokit, jwtApp } from "../adapters/github/rate-limit.ts";
export const a = jwtApp("1", "");
export const b = new App({ appId: 1, privateKey: "", Octokit: githubOctokit({ installation: "1" }) });
`;
  assert.deepEqual(check({ "worker/main.ts": text }), []);
});

test("an App on a client class from anywhere else is named", () => {
  const text = `import { App } from "@octokit/app";
import { TimedOctokit } from "../adapters/github/timed.ts";
export const a = new App({ appId: 1, privateKey: "", Octokit: TimedOctokit });
`;
  assert.deepEqual(check({ "worker/main.ts": text }), ["src/worker/main.ts"]);
});

test("an App with no client class of its own makes Octokit's default and is named", () => {
  const text = `import { App as GitHubApp } from "@octokit/app";\nexport const a = new GitHubApp({ appId: 1, privateKey: "" });\n`;
  assert.deepEqual(check({ "api/main.ts": text }), ["src/api/main.ts"]);
});

test("test files aren't read, and the found modules come sorted", () => {
  const own = `import { Octokit } from "@octokit/core";\n`;
  assert.deepEqual(check({ "z.ts": own, "a/b/c.ts": own, "z.test.ts": own }), ["src/a/b/c.ts", "src/z.ts"]);
});

test("a module that builds a client on the tracker's module's unpaced class is named (#1168 review)", () => {
  const found = check({
    "watcher/bypass.ts": `import { TimedOctokit } from "../adapters/github/rate-limit.ts";\nexport const k = new TimedOctokit({ auth: process.env.GITHUB_TOKEN });\n`,
    "watcher/alias.ts": `import { TimedOctokit as Kit } from "../adapters/github/rate-limit.ts";\nexport const K = Kit;\n`,
    "watcher/made.ts": `import { timedOctokit } from "../adapters/github/rate-limit.ts";\nconst Kit = timedOctokit();\nexport const k = new Kit();\n`,
    "watcher/everything.ts": `import * as rl from "../adapters/github/rate-limit.ts";\nexport const k = new rl.TimedOctokit();\n`,
  });
  assert.deepEqual(found, ["src/watcher/alias.ts", "src/watcher/bypass.ts", "src/watcher/everything.ts", "src/watcher/made.ts"]);
});

test("an unpaced class named as an option outside an App is named", () => {
  const text = `import { App } from "@octokit/app";
import { TimedOctokit } from "../adapters/github/rate-limit.ts";
export const a = new App({ appId: 1, privateKey: "", Octokit: TimedOctokit });
export const opts = { Octokit: TimedOctokit };
`;
  assert.deepEqual(check({ "worker/main.ts": text }), ["src/worker/main.ts"]);
});

test("an App on an unpaced class is named, since its installation clients keep to no hold (#1168 review)", () => {
  const found = check({
    "a.ts": `import { App } from "@octokit/app";\nimport { TimedOctokit } from "./adapters/github/rate-limit.ts";\nexport const k = new App({ appId: 1, privateKey: "", Octokit: TimedOctokit }).getInstallationOctokit(1);\n`,
    "b.ts": `import { App } from "@octokit/app";\nimport { timedOctokit } from "./adapters/github/rate-limit.ts";\nexport const a = new App({ appId: 1, privateKey: "", Octokit: timedOctokit({ baseUrl: "x" }) });\n`,
  });
  assert.deepEqual(found, ["src/a.ts", "src/b.ts"]);
});

test("boardOctokit and cellClient with no tracker or pacing are named (#1168 review)", () => {
  const found = check({
    "watcher/board.ts": `import { boardOctokit } from "../adapters/github/rate-limit.ts";\nconst Kit = boardOctokit("anyone");\nexport const k = new Kit({ auth: process.env.GITHUB_TOKEN });\n`,
    "watcher/cell.ts": `import { cellClient } from "../adapters/github/rate-limit.ts";\nexport const c = cellClient(async () => process.env.GITHUB_TOKEN!);\n`,
    "watcher/undef.ts": `import { boardOctokit } from "../adapters/github/rate-limit.ts";\nexport const K = boardOctokit("anyone", undefined);\n`,
    "watcher/passed.ts": `import { cellClient as cc } from "../adapters/github/rate-limit.ts";\nexport const f = cc;\n`,
    "watcher/reexport.ts": `export { boardOctokit } from "../adapters/github/rate-limit.ts";\n`,
  });
  assert.deepEqual(found, ["src/watcher/board.ts", "src/watcher/cell.ts", "src/watcher/passed.ts", "src/watcher/reexport.ts", "src/watcher/undef.ts"]);
});

test("boardOctokit and cellClient given their tracker or pacing aren't named", () => {
  const text = `import { boardOctokit, cellClient } from "../adapters/github/rate-limit.ts";
export const K = boardOctokit(cfg.owner.login, cfg.rateLimits);
export const c = cellClient(async () => token(", x"), pacing);
`;
  assert.deepEqual(check({ "adapters/github/backlog.ts": text }), []);
});

test("a module that re-exports an unpaced class is named", () => {
  const found = check({
    "a.ts": `export { TimedOctokit } from "./adapters/github/rate-limit.ts";\n`,
    "b.ts": `export * from "./adapters/github/rate-limit.ts";\n`,
    "c.ts": `export { githubOctokit } from "./adapters/github/rate-limit.ts";\n`,
  });
  assert.deepEqual(found, ["src/a.ts", "src/b.ts"]);
});

test("a module that sends to GitHub's API itself, by fetch or the gh CLI, is named (#1168 review)", () => {
  const found = check({
    "watcher/probe/raw-fetch.ts": "export const issue = (n: number) =>\n  fetch(`https://api.github.com/repos/acme/widgets/issues/${n}`);\n",
    "watcher/probe/gh-cli.ts": `import { execFile } from "node:child_process";\nexport const issue = () => execFile("gh", ["api", "repos/acme/widgets/issues/1"], () => {});\n`,
    "watcher/probe/gh-shell.ts": `import { execSync } from "node:child_process";\nexport const issue = () => execSync("gh api repos/acme/widgets/issues/1");\n`,
    "watcher/probe/git.ts": `export const url = "https://github.com/acme/widgets.git";\n// fetch("https://api.github.com/x") in a comment sends nothing\n`,
  });
  assert.deepEqual(found, ["src/watcher/probe/gh-cli.ts", "src/watcher/probe/gh-shell.ts", "src/watcher/probe/raw-fetch.ts"]);
});

test("a module on the exception list that only names the host isn't named", () => {
  const files = { "scheduler/launcher.ts": `export const allow = ["tls:api.github.com:443"];\n` };
  const root = src(files);
  try {
    assert.deepEqual(ownClients(root), ["src/scheduler/launcher.ts"]);
    assert.deepEqual(ownClients(root, { "src/scheduler/launcher.ts": "names the host only" }), []);
  } finally {
    rmSync(dirname(root), { recursive: true, force: true });
  }
});

test("a module on the exception list that makes a client anyway is named (#1168 review)", () => {
  const files = {
    "scheduler/launcher.ts": `import { Octokit } from "@octokit/core";\nexport const allow = ["tls:api.github.com:443"];\nexport const own = new Octokit({ auth: process.env.GITHUB_TOKEN });\n`,
  };
  const root = src(files);
  try {
    assert.deepEqual(ownClients(root, { "src/scheduler/launcher.ts": "names the host only" }), ["src/scheduler/launcher.ts"]);
  } finally {
    rmSync(dirname(root), { recursive: true, force: true });
  }
});

test("a dynamic import, a re-export, a require or a namespace import of an Octokit package is named (#1168 review)", () => {
  const found = check({
    "watcher/probe/dynamic.ts": `const { Octokit } = await import("@octokit/core");\nexport const client = new Octokit({ auth: process.env.GITHUB_TOKEN });\n`,
    "watcher/probe/reexport.ts": `export { Octokit } from "@octokit/core";\n`,
    "watcher/probe/star.ts": `export * from "@octokit/rest";\n`,
    "watcher/probe/required.ts": `const { Octokit } = require("octokit");\n`,
    "watcher/probe/namespace-app.ts": `import * as octo from "@octokit/app";\nexport const app = new octo.App({ appId: 1, privateKey: "" });\n`,
    "watcher/probe/default-app.ts": `import octo from "@octokit/app";\nexport const app = new octo.App({ appId: 1, privateKey: "" });\n`,
    "watcher/probe/dynamic-app.ts": `const { App } = await import("@octokit/app");\n`,
    "watcher/probe/reexport-app.ts": `export { App } from "@octokit/app";\n`,
  });
  assert.deepEqual(found, [
    "src/watcher/probe/default-app.ts",
    "src/watcher/probe/dynamic-app.ts",
    "src/watcher/probe/dynamic.ts",
    "src/watcher/probe/namespace-app.ts",
    "src/watcher/probe/reexport-app.ts",
    "src/watcher/probe/reexport.ts",
    "src/watcher/probe/required.ts",
    "src/watcher/probe/star.ts",
  ]);
});

test("type-only imports and exports of Octokit packages, and a named App on the paced class, aren't named", () => {
  const found = check({
    "a.ts": `import { type Octokit } from "@octokit/core";\nexport type K = Octokit;\n`,
    "b.ts": `export type { Octokit } from "@octokit/core";\n`,
    "c.ts": `import type { App } from "@octokit/app";\nexport type A = App;\n`,
    "d.ts": `import { App as GitHubApp, type Octokit } from "@octokit/app";\nimport { githubOctokit } from "./adapters/github/rate-limit.ts";\nexport const a = new GitHubApp({ appId: 1, privateKey: "", Octokit: githubOctokit({ installation: "1" }) });\n`,
  });
  assert.deepEqual(found, []);
});
