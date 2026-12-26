import assert from "node:assert/strict";
import { test } from "node:test";
import { keepPath } from "./worker-path.ts";

test("PATH goes back as it was after any number of changes, and nothing else changes", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", OTHER: "before" };
  const putBack = keepPath(env);
  env.PATH = `/fake-one:${env.PATH}`;
  env.PATH = `/fake-two:${env.PATH}`;
  env.OTHER = "after";
  putBack();
  assert.deepEqual(env, { PATH: "/usr/bin:/bin", OTHER: "after" });
});

test("a PATH that was removed goes back, and one that was unset is unset again", () => {
  const removed: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  const putBack = keepPath(removed);
  delete removed.PATH;
  putBack();
  assert.equal(removed.PATH, "/usr/bin");

  const unset: NodeJS.ProcessEnv = {};
  const unsetAgain = keepPath(unset);
  unset.PATH = "/fake";
  unsetAgain();
  assert.ok(!("PATH" in unset));
});
