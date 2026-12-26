import assert from "node:assert/strict";
import { test } from "node:test";
import { readStartLines } from "../start-lines.ts";
import { line } from "./1019.ts";
import { line as flakyLine } from "./1065.ts";

test("the startup line says a failed main check is re-run once before a break is recorded (#1019)", () => {
  assert.match(line, /main check .*re-run once .*break .*\(#1019\)$/);
});

test("only #1065's startup line says re-runs that pass file flaky-test issues, so each line is one item's evidence", async () => {
  const saying = (await readStartLines()).flatMap((l) => "line" in l && /flaky/i.test(l.line) && /re-?r[ua]n/i.test(l.line) && /pass/i.test(l.line) ? [l.line] : []);
  assert.deepEqual(saying, [flakyLine]);
});
