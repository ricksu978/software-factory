// #1210's stand-ins and checks for #634, #290, #280 and src/bff/app.test.ts.
//
// The @ac-2 stand-ins hold an outcome back through the hook's __pbi1210Hold (features/fixtures/pbi-1210/stand-in-hook.ts),
// which lets it go 20 real seconds later and logs the hold:
// - #634: the cell API answers the cell's failed report as it does, but ends the item's claim only once the hold is
//   over, in a transaction of its own.
// - #290: the BFF passes the browser's leaving on to its call to the API, and cancels the API's body, only once the hold
//   is over. #290's BFF runs as a child process whose environment #288's steps build from scratch, so the stand-in also
//   has those steps hand the hook on to it.
// - #280: the SPA's BFF is #280's stub in its step file, which answers a request for the event stream after the first
//   only once the hold is over.
import type { Group } from "./types.ts";

/** #288's steps start the BFF with the hook and the stand-in, which their environment for it would leave out. */
const BFF_GETS_THE_HOOK = {
  file: "features/steps/pbi-288.steps.ts",
  edits: [[
    'env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },',
    'env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "NODE_OPTIONS" || k.startsWith("PBI1210_"))), ...env },',
  ]] as [string, string][],
};

/** The text of src/bff/app.ts where the BFF calls the API with the browser's own signal. */
const BFF_CALL = '    let r: Response;\n    try {\n      r = await doFetch(to, { ...init, redirect: "manual", signal: AbortSignal.any([timer.signal, c.req.raw.signal]) });';

/** The BFF's call, with the browser's leaving passed on by `leave`, which the replacement defines before it. */
const BFF_CALL_LEFT_BY = (leave: string) => [
  "    const left = new AbortController();",
  "    let leaving = false;",
  `    const leave = () => { if (leaving) return; leaving = true; ${leave} };`,
  '    c.req.raw.signal.addEventListener("abort", leave, { once: true });',
  "    let r: Response;",
  "    try {",
  '      r = await doFetch(to, { ...init, redirect: "manual", signal: AbortSignal.any([timer.signal, left.signal]) });',
].join("\n");

/** The text of src/bff/app.ts where the BFF hands the API's body on. */
const BFF_BODY = "    let body = r.body;\n";

/** The API's body handed on, a stream whose cancel by the browser goes to the API only once `left` aborts. */
const BFF_BODY_LEFT = [
  "    let body = r.body;",
  "    if (streaming && body) {",
  "      const reader = body.getReader();",
  "      body = new ReadableStream({",
  "        pull: async (ctl) => { try { const x = await reader.read(); if (x.done) ctl.close(); else ctl.enqueue(x.value); } catch (e) { ctl.error(e); } },",
  '        cancel: () => { leave(); left.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true }); },',
  "      });",
  "    }",
  "",
].join("\n");

export const group: Group = {
  standIns: {
    "Floor asks for no new event stream when the old one ends": {
      file: "web/src/live.ts",
      edits: [["    if (session?.status === 401) return stop();\n    retry();", "    if (session?.status === 401) return stop();"]],
    },
    "the worker ends an item's claim 20 real seconds after the cell reports a failed attempt": {
      file: "src/control/cell-api.ts",
      edits: [[
        '        await transitionItem(c, run.item_id, "attempt_failed", { actor: "agent", actorId: run.run_id },\n          { stageId, attempt, status: "failed", message: stored.message });',
        [
          '        const held = { stageId, attempt, status: "failed", message: stored.message };',
          "        (globalThis as any).__pbi1210Hold(() => void withTx(deps.pool, (cl) => transitionItem(cl, run.item_id, \"attempt_failed\", { actor: \"agent\", actorId: run.run_id }, held))",
          '          .catch((e: unknown) => console.error("#1210\'s stand-in couldn\'t end the claim:", e)));',
        ].join("\n"),
      ]],
    },
    "the BFF closes the API's stream 20 real seconds after the browser closes its own": {
      file: "src/bff/app.ts",
      edits: [[BFF_CALL, BFF_CALL_LEFT_BY("(globalThis as any).__pbi1210Hold(() => left.abort());")], [BFF_BODY, BFF_BODY_LEFT]],
      more: [BFF_GETS_THE_HOOK],
    },
    "the BFF answers the SPA's request for a new event stream 20 real seconds after it is made": {
      file: "features/steps/pbi-280.steps.ts",
      edits: [[
        "      return stream(c, init);\n    }\n    return undefined;",
        "      if (c.streams.length > 0) return new Promise((answer) => (globalThis as any).__pbi1210Hold(() => answer(stream(c, init)))) as never;\n      return stream(c, init);\n    }\n    return undefined;",
      ]],
    },
    "the BFF works out a refreshed token's expiry from a time it read 3 seconds before the refresh": {
      file: "src/bff/app.ts",
      edits: [[
        "      accessTokenExpiresAt: new Date(Date.now() + (Number(t.expiresIn) || 300) * 1000),",
        "      accessTokenExpiresAt: new Date(Date.now() - 3_000 + (Number(t.expiresIn) || 300) * 1000),",
      ]],
    },
  },
  checks: {
    "280|that the SPA asks for the event stream again": /^the SPA (?:opens|asks for) the event stream at "\/bff\/v1\/events" again\b/,
    "280|that the SPA opens the event stream again": /^the SPA (?:opens|asks for) the event stream at "\/bff\/v1\/events" again\b/,
    "290|that the API's stream to the BFF closes": /^the API's stream to the BFF closes (?:within \d+ seconds of the browser closing its own$|once the browser has closed its own\b)/,
    "634|that the item's claim ends after the failed report":
      /^(?:within 5 seconds of|after) (?:that|\w+'s) failed report, (?:item \d+ is no longer InProgress|no cell holds a lease on item \d+)(?:, with the clock not moved on since)?$/,
  },
  tests: {
    "src/bff/app.test.ts|that a refreshed token expires the seconds it was given after the refresh": /^a token with -?\d+ seconds left is refreshed\b/,
  },
};
