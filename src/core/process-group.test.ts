import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { test } from "node:test";
import { signalGroup, type GroupHooks } from "./process-group.ts";

/** Hooks that record what signalGroup did, on a machine with process groups or without. */
function hooks(groups: boolean): GroupHooks & { did: unknown[] } {
  const did: unknown[] = [];
  return { groups, did, kill: (pid, signal) => { did.push([pid, signal]); return true; }, endTree: (pid) => { did.push(`tree ${pid}`); } };
}
const child = (o: Partial<ChildProcess>) => ({ pid: 7, exitCode: null, signalCode: null, ...o }) as ChildProcess;

test("with process groups, the signal goes to the whole group, even once its leader has exited", () => {
  const h = hooks(true);
  signalGroup(child({}), "SIGTERM", h);
  signalGroup(child({ exitCode: 0 }), "SIGKILL", h);
  signalGroup(8, "SIGKILL", h);
  assert.deepEqual(h.did, [[-7, "SIGTERM"], [-7, "SIGKILL"], [-8, "SIGKILL"]]);
});

test("on Windows, it ends the process and all it started, unless the process has exited and its id may be another's", () => {
  const h = hooks(false);
  signalGroup(child({}), "SIGTERM", h);
  signalGroup(child({ exitCode: 0 }), "SIGKILL", h);
  signalGroup(child({ signalCode: "SIGTERM" }), "SIGKILL", h);
  signalGroup(8, "SIGKILL", h);
  assert.deepEqual(h.did, ["tree 7", "tree 8"]);
});

test("a program that never started is left alone, and a group that has gone is no error", () => {
  const h = hooks(true);
  signalGroup(child({ pid: undefined }), "SIGKILL", h);
  assert.deepEqual(h.did, []);
  signalGroup(8, "SIGKILL", { ...h, kill: () => { throw new Error("ESRCH"); } });
});
