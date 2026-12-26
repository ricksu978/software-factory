// #1347: the cell's entry point, src/cell/main.ts, as a process of its own, for what its claim does before the engine runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

/** Answers the cell's context with a run resuming at green, and swaps in a clone that never settles and holds nothing open. */
const PRELOAD = `
import { registerHooks } from "node:module";
const context = { repo: "practice/repo", branch: "b", base: "main", nextStage: "green", configSha: "0".repeat(40), stageAttempts: { understand: 1, specify: 1, red: 1 } };
globalThis.fetch = async (url) => Response.json(String(url).endsWith("/context") ? context : {});
const git = "data:text/javascript," + encodeURIComponent("export const cloneRun = () => new Promise(() => {}); export const shellGit = () => ({});");
registerHooks({ resolve: (s, c, next) => s === "./git.ts" && c.parentURL?.endsWith("/src/cell/main.ts") ? { url: git, shortCircuit: true } : next(s, c) });
`;

test("a resumed claim whose process ends during its setup names the stage it resumes at (#1347)", () => {
  const dir = mkdtempSync(join(tmpdir(), "cell-main-"));
  try {
    const preload = join(dir, "preload.mjs");
    writeFileSync(preload, PRELOAD);
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, join(import.meta.dirname, "main.ts")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CONTROL_URL: "http://127.0.0.1:9", RUN_ID: "r", RUN_TOKEN: "t", GENERATION: "1" },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /claim hadn't ended at its green stage/);
    assert.equal(r.stdout, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
