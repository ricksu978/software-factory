// #1210's stand-ins and checks for #334, src/adapters/github/timed.test.ts and src/store/ci-wait.test.ts.
import type { Group } from "./types.ts";

const TIMED = "src/adapters/github/timed.ts";
const FETCH = "    const res = await base(input, { ...init, signal });";

/**
 * timedFetch's fetch on a signal of its own: until the headers arrive it aborts on a limit 1 second after the request's
 * own (`late` "headers") or on the request's own, and after them on the other one, and always on the caller's signal.
 */
function lateLimit(late: "headers" | "body"): string {
  const lateAfterHeaders = late === "body";
  return [
    "    const ctl = new AbortController();",
    "    const late = timeout(ms + 1_000);",
    "    let headed = false;",
    `    late.addEventListener("abort", () => { if (headed === ${lateAfterHeaders}) ctl.abort(late.reason); });`,
    `    limit.addEventListener("abort", () => { if (headed !== ${lateAfterHeaders}) ctl.abort(limit.reason); });`,
    '    init?.signal?.addEventListener("abort", () => ctl.abort(init.signal!.reason));',
    "    const res = await base(input, { ...init, signal: ctl.signal });",
    "    headed = true;",
  ].join("\n");
}

export const group: Group = {
  standIns: {
    "the factory gives up on a GitHub answer whose body stalls 2 seconds after GitHub's 30-second limit, not at it": {
      file: TIMED,
      edits: [["    const limit = timeout(ms);", "    const limit = timeout(ms + 2_000);"]],
    },
    "the factory sets no limit of its own on a GitHub answer whose body stalls": {
      // As before #334: the limit's signal goes to the fetch, but the body is left to Octokit, which swallows a failed read.
      file: TIMED,
      edits: [[FETCH, `${FETCH}\n    if (res) return res;`]],
    },
    "a GitHub request that gets no answer gives up 1 second after the request's limit, not at it": {
      file: TIMED,
      edits: [[FETCH, lateLimit("headers")]],
    },
    "a GitHub request whose body stalls after the headers gives up 1 second after the request's limit, not at it": {
      file: TIMED,
      edits: [[FETCH, lateLimit("body")]],
    },
    "the factory reads the CI of the commits items wait on one at a time": {
      file: "src/store/ci-wait.ts",
      edits: [[
        "  const answers = await Promise.all([...byCommit.values()].map(async (ws) => ({ ws, ci: await ciOn(repoHost, ws[0]!.repo, ws[0]!.sha, ws.map((w) => w.itemId)) })));",
        "  const answers: { ws: CiWait[]; ci: CiOnCommit }[] = [];\n  for (const ws of byCommit.values()) answers.push({ ws, ci: await ciOn(repoHost, ws[0]!.repo, ws[0]!.sha, ws.map((w) => w.itemId)) });",
      ]],
    },
    "the factory reads the CI of half the commits items wait on at once, and then the other half": {
      file: "src/store/ci-wait.ts",
      edits: [[
        "  const answers = await Promise.all([...byCommit.values()].map(async (ws) => ({ ws, ci: await ciOn(repoHost, ws[0]!.repo, ws[0]!.sha, ws.map((w) => w.itemId)) })));",
        [
          "  const all = [...byCommit.values()];",
          "  const read = async (ws: CiWait[]) => ({ ws, ci: await ciOn(repoHost, ws[0]!.repo, ws[0]!.sha, ws.map((w) => w.itemId)) });",
          "  const half = Math.ceil(all.length / 2);",
          "  const answers = [...await Promise.all(all.slice(0, half).map(read)), ...await Promise.all(all.slice(half).map(read))];",
        ].join("\n"),
      ]],
    },
  },
  checks: {
    "334|that the question fails when the clock reaches GitHub's limit":
      /^the question fails (?:within 30 seconds of GitHub's headers arriving|when the fake clock reaches 30 seconds after GitHub's headers arrived)\b/,
  },
  tests: {
    "src/store/ci-wait.test.ts|that every commit's CI is read at once": /\breads every commit at once\b/,
    "src/adapters/github/timed.test.ts|that a GitHub that hangs fails at the request's limit": /^a GitHub that hangs fails at the request's limit\b/,
    "src/adapters/github/timed.test.ts|that a body that stalls fails at the request's limit": /^a body that stalls after the headers fails at the request's limit\b/,
  },
};
