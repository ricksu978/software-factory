// PBI 727: loaded with `node --import` ahead of a unit test file, as features/steps/pbi-727.steps.ts runs them. It
// swaps src/adapters/fake.ts for a module that re-exports it, with fakeRepoHost's diffLines wrapped:
// - every call the fake refuses, by throwing, is written as one JSON line to the file PBI727_LOG names, with the commit
//   asked about and the refusal's message;
// - with PBI727_MUTANT=1, a refusal is thrown again with a message that names no commit and gives no reason, so a test
//   that checks the refusal's message fails, and one that only checks that it was refused still passes.
import { registerHooks } from "node:module";

const ORIGINAL = "pbi727=original";

registerHooks({
  load(url, context, nextLoad) {
    const u = new URL(url);
    if (u.protocol !== "file:" || !u.pathname.endsWith("/src/adapters/fake.ts") || u.search.includes(ORIGINAL)) return nextLoad(url, context);
    const original = JSON.stringify(`${u.origin === "null" ? "file://" : u.origin}${u.pathname}?${ORIGINAL}`);
    const source = `
import { appendFileSync } from "node:fs";
import { fakeRepoHost as original } from ${original};
export * from ${original};
export function fakeRepoHost(...args) {
  const host = original(...args);
  const diffLines = host.diffLines;
  host.diffLines = async function (repo, prNumber, commitSha) {
    try {
      return await diffLines.call(this, repo, prNumber, commitSha);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (process.env.PBI727_LOG) appendFileSync(process.env.PBI727_LOG, JSON.stringify({ repo, prNumber, commitSha, message }) + "\\n");
      if (process.env.PBI727_MUTANT === "1") throw new Error("the fake refused");
      throw e;
    }
  };
  return host;
}
`;
    return { format: "module", source, shortCircuit: true };
  },
});
