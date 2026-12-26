import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSource } from "./wait-check.ts";

const HEAD = `import { waitFor } from "../../src/testing/wait.ts";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let done = false;
`;
const kinds = (body: string) => checkSource(HEAD + body).map((f) => `${f.kind}@${f.line - 3}`);

test("a call to a wait helper with a short limit gives up early, a fake-time limit doesn't", () => {
  assert.deepEqual(kinds(`await until("x", () => done, 10_000);`), ["gives-up-early@1"]);
  assert.deepEqual(kinds(`const SHORT = 5 * 1000;\nawait waitFor("x", () => done, { limitMs: SHORT });`), ["gives-up-early@2"]);
  assert.deepEqual(kinds(`await waitFor("x", () => done, { limitMs: Math.max(left, 60_000) });`), []);
  assert.deepEqual(kinds(`await passWithin(this, () => done, { fakeMs: 1_000 });`), []);
  assert.deepEqual(kinds(`await waitFor("x", () => done, { fake: { clock, limitMs: 1_000 } });`), []);
});

test("a deadline under 60 seconds gives up early; a polling loop without a known 60-second deadline waits without the helper", () => {
  assert.deepEqual(kinds(`const end = Date.now() + 10_000;\nwhile (!done && Date.now() < end) await sleep(100);`), ["gives-up-early@1", "waits-without-helper@2"]);
  assert.deepEqual(kinds(`const end = Date.now() + 60_000;\nwhile (!done && Date.now() < end) await sleep(100);`), []);
  assert.deepEqual(kinds(`for (let i = 0; i < 50 && !done; i++) await sleep(100);`), ["waits-without-helper@1"]);
  assert.deepEqual(kinds(`do {\n  await sleep(10);\n} while (!done);`), ["waits-without-helper@1"]);
});

test("a race against a short timer gives up early, one the check can't work out waits without the helper", () => {
  assert.deepEqual(kinds(`await Promise.race([p, sleep(5_000)]);`), ["gives-up-early@1"]);
  assert.deepEqual(kinds(`await Promise.race([p, new Promise((r) => setTimeout(r, 30_000))]);`), ["gives-up-early@1"]);
  assert.deepEqual(kinds(`await Promise.race([p, sleep(ms)]);`), ["waits-without-helper@1"]);
  assert.deepEqual(kinds(`await Promise.race([p, sleep(90_000)]);`), []);
  assert.deepEqual(kinds(`await Promise.race([a, b]);`), []);
});

test("a function of the file's own that polls its predicate, or waits by name, is its own wait helper", () => {
  const own = `async function check(ok: () => boolean, ms = 60_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (ok()) return true; await sleep(25); }
  return false;
}`;
  assert.ok(kinds(own).includes("own-helper@1"));
  assert.ok(kinds(`function waitForLine(out: string[], ms: number) {\n  return new Promise((resolve, reject) => setTimeout(reject, ms));\n}`).includes("own-helper@1"));
  assert.deepEqual(kinds(`export async function passUntil(world: object, what: string, ok: () => boolean) {\n  await waitFor(what, ok);\n}`), []);
});

test("code inside strings, templates and comments isn't read", () => {
  assert.deepEqual(kinds("const script = `while (!done) await sleep(100); Date.now() + 10`;\n// await until('x', ok, 10)\n/* Promise.race([p, sleep(1)]) */"), []);
});

test("#1209's guard reading: a date or a compared reading is no deadline, an unawaited helper call waits for nothing, and a race on a sleeping function or a counted loop gives up early", () => {
  const guard = (body: string) => checkSource(HEAD + body, { guard: true }).filter((f) => f.kind === "gives-up-early").map((f) => `${f.line - 3}:${f.ms}`);
  assert.deepEqual(guard(`const at = new Date(Date.now() + 1000);`), []);
  assert.deepEqual(guard(`assert.ok(t <= Date.now() + 2_000);`), []);
  assert.deepEqual(guard(`assert.ok(waitBefore(2) > 0);`), []);
  assert.deepEqual(guard(`const late = () => sleep(5_000);\nawait Promise.race([p, late()]);`), ["2:5000"]);
  assert.deepEqual(guard(`for (let i = 0; i < 50 && !done; i++) await sleep(100);`), ["1:5000"]);
  assert.deepEqual(guard(`for (let w = 0; !done && w < 5_000; w += 50) await sleep(50);`), ["1:5000"]);
  assert.deepEqual(guard(`await waitFor(() => done, 90_000, 50);`), []);
  assert.deepEqual(guard(`await waitFor("the row", () => done, { limitMs: 90_000, pollMs: 50 });`), []);
  assert.deepEqual(guard(`await waitForCalls(2);`), []);
  assert.deepEqual(guard(`await Promise.race([answer, clock.sleep(5_000)]);`), []);
  assert.deepEqual(guard(`await waitFor(() => done, 10_000, 50);`), ["1:10000"]);
  // #1312: a limit kept in a name the check can't work out is set elsewhere, so the pause beside it is no limit.
  assert.deepEqual(guard(`import { WAIT_LIMIT_MS } from "./limits.ts";\nawait waitUntil(() => done, WAIT_LIMIT_MS, 50);`), []);
  assert.deepEqual(guard(`import { LIMIT as WAIT_LIMIT_MS } from "./limits.ts";\nawait waitUntil(() => done, { limitMs: WAIT_LIMIT_MS, intervalMs: 50 });`), []);
  // A name that doesn't read as a limit, such as what the helper waits on or a pause, isn't the limit: a written one still counts.
  assert.deepEqual(guard(`import { isReady } from "./x.ts";\nawait waitFor(isReady, 10_000);`), ["2:10000"]);
  assert.deepEqual(guard(`import { pollMs } from "./x.ts";\nawait waitFor(ok, 10_000, pollMs);`), ["2:10000"]);
  assert.deepEqual(guard(`import { ok } from "./x.ts";\nawait waitFor(ok, { timeoutMs: 10_000 });`), ["2:10000"]);
  // An imported pause under an options key that says `ms` isn't the limit: the written limit beside it still counts.
  assert.deepEqual(guard(`import { POLL_MS } from "./x.ts";\nawait waitUntil(ok, { limitMs: 10_000, intervalMs: POLL_MS });`), ["2:10000"]);
  assert.deepEqual(guard(`import { POLL_MS } from "./x.ts";\nawait waitUntil(ok, { timeoutMs: 10_000, pollMs: POLL_MS });`), ["2:10000"]);
  assert.deepEqual(guard(`import { isIdle } from "./x.ts";\nawait waitFor("idle", isIdle, 10_000);`), ["2:10000"]);
  assert.deepEqual(guard(`import { POLL_MS } from "./x.ts";\nawait waitFor(ok, POLL_MS, 10_000);`), ["2:10000"]);
  assert.deepEqual(guard(`import { limitMs } from "./x.ts";\nawait waitUntil(ok, { limitMs, intervalMs: 50 });`), []);
  // A shorthand option set by a constant of the file's own is read as that constant.
  assert.deepEqual(guard(`const timeoutMs = 10_000;\nawait waitFor(ok, { timeoutMs });`), ["2:10000"]);
  // Without the guard reading, #1211's check reads these as it did.
  assert.deepEqual(kinds(`const at = new Date(Date.now() + 1000);`), ["gives-up-early@1"]);
});
