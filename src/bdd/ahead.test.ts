import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { inTurn } from "./ahead.ts";

/** `npm run --silent bdd:repeat` with a run count it refuses, so the real script answers at once and runs nothing. */
function refusedRepeat(env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn("npm", ["run", "--silent", "bdd:repeat", "--", "--times", "0", "--name", "A"], { cwd: process.cwd(), env });
  const out: string[] = [];
  for (const s of [child.stdout, child.stderr]) s.on("data", (b: Buffer) => out.push(b.toString()));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => resolve(out.join("")));
  });
}

// PBI 571: #566's CI run of the takeover scenario printed only a fake npm's "… passed", because the script started
// after it had read process.env while a scenario had put a fake npm first on PATH.
test("a run whose turn comes while a fake npm is first on PATH still runs the real bdd:repeat", async () => {
  const fake = mkdtempSync(join(tmpdir(), "ahead-fake-npm-"));
  writeFileSync(join(fake, "npm"), '#!/bin/sh\necho "npm $* passed"\n');
  chmodSync(join(fake, "npm"), 0o755);
  const path = process.env.PATH;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const outs = new Map<string, string>();
  try {
    const all = inTurn(["first", "second"], async (k, env) => {
      if (k === "first") await gate;
      return refusedRepeat(env);
    }, (k, out) => outs.set(k, out));
    // A scenario puts its fake npm first on PATH while the first run is still going, as PBI 550's steps do.
    process.env.PATH = `${fake}${delimiter}${path}`;
    open();
    await all;
  } finally {
    process.env.PATH = path;
    rmSync(fake, { recursive: true, force: true });
  }
  for (const k of ["first", "second"]) {
    assert.doesNotMatch(outs.get(k)!, /passed/, `${k}: ${outs.get(k)}`);
    assert.match(outs.get(k)!, /run count must be a whole number above zero/, `${k}: ${outs.get(k)}`);
  }
});
