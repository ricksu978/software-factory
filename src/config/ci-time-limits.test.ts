// #1282: a CI run that hangs has to fail before the factory's pending-CI cap runs out, or its owner is asked about it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parse } from "yaml";
import { ciPendingCapMs } from "./repo-config.ts";

type Workflow = { jobs: Record<string, { "timeout-minutes"?: unknown; steps?: { run?: string; "timeout-minutes"?: unknown }[] }> };

/** Minutes left for the setup steps, about 2, and the `ci` job's wait for a machine, up to 27 (see ci.yml). */
const MARGIN = 30;
const COMMAND = /\bnpm (?:test|run test|run bdd)\b/;

/** What breaks the rule in a workflow, naming each job or step and the value found. */
function broken(yaml: string, capMinutes: number): string[] {
  const out: string[] = [];
  for (const [name, job] of Object.entries((parse(yaml) as Workflow).jobs)) {
    // GitHub ends a job past its own limit as cancelled, which the factory reads as neither failed nor passed.
    if (job["timeout-minutes"] !== undefined) out.push(`job ${name} sets timeout-minutes itself, so a hang would end cancelled: put the limit on its steps`);
    let total = 0;
    for (const { run, "timeout-minutes": limit } of job.steps ?? []) {
      const command = COMMAND.exec(run ?? "")?.[0];
      if (!command) continue;
      if (!Number.isInteger(limit) || (limit as number) < 1) out.push(`job ${name}, step "${command}": timeout-minutes is ${limit ?? "missing"}`);
      else total += limit as number;
    }
    if (total > capMinutes - MARGIN) out.push(`job ${name}: its test steps may take ${total} minutes, which leaves less than ${MARGIN} of the ${capMinutes} the factory waits`);
  }
  return out;
}

const read = (...path: string[]) => readFileSync(join(import.meta.dirname, "../..", ...path), "utf8");
const steps = (test: string, bdd: string, job = "") =>
  `jobs:\n  tests:\n${job}    steps:\n      - run: npm test\n${test}      - run: npm run bdd -- --shard 1/8\n${bdd}`;
const limit = (minutes: unknown) => `        timeout-minutes: ${minutes}\n`;

describe("CI's time limits", () => {
  test("ci.yml's test steps have limits that end a hang before ci_pending_minutes runs out", () => {
    const ci = read(".github", "workflows", "ci.yml");
    const runs = Object.values((parse(ci) as Workflow).jobs).flatMap((j) => j.steps ?? []).map((s) => s.run ?? "");
    for (const command of ["npm test", "npm run bdd"]) assert.ok(runs.some((r) => r.includes(command)), `ci.yml has no step that runs ${command}`);
    assert.deepEqual(broken(ci, ciPendingCapMs(read(".factory", "config.yml")) / 60_000), []);
  });

  test("limits that leave the margin pass", () => {
    assert.deepEqual(broken(steps(limit(15), limit(45)), 90), []);
  });

  test("a test step with no limit, or one that isn't a whole number above zero, is named", () => {
    assert.deepEqual(broken(steps(limit(15), ""), 90), ['job tests, step "npm run bdd": timeout-minutes is missing']);
    assert.deepEqual(broken(steps(limit(1.5), limit(45)), 90), ['job tests, step "npm test": timeout-minutes is 1.5']);
  });

  test("a test step that sets a variable first, or runs the command on a later line, is read too", () => {
    for (const run of ["BDD_WORKERS=2 npm run bdd", "|\n          echo first\n          npm run bdd"]) {
      assert.deepEqual(broken(`jobs:\n  tests:\n    steps:\n      - run: ${run}\n`, 90), ['job tests, step "npm run bdd": timeout-minutes is missing']);
    }
  });

  test("limits that leave less than the margin are named with their total", () => {
    assert.deepEqual(broken(steps(limit(16), limit(45)), 90), ["job tests: its test steps may take 61 minutes, which leaves less than 30 of the 90 the factory waits"]);
  });

  test("a limit on the job is named, since GitHub ends that job as cancelled", () => {
    const [found, ...rest] = broken(steps(limit(15), limit(45), "    timeout-minutes: 80\n"), 90);
    assert.match(found!, /^job tests sets timeout-minutes itself/);
    assert.deepEqual(rest, []);
  });
});
