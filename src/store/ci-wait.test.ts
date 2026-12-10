// PBI 728: the reads of CI for the items waiting on it run at once, one per commit.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CiCheck } from "../adapters/types.ts";
import { heldOnCi, type CiWait } from "./ci-wait.ts";

const NOW = new Date("2026-12-10T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const wait = (itemId: string, sha: string, since = ago(5), repo = "acme/shop"): CiWait => ({ itemId, repo, sha, since });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeHost(status: Record<string, string>, checks: Record<string, CiCheck[]> = {}, delay = 0, fail = new Set<string>()) {
  const calls: string[] = [];
  return {
    calls,
    async checksOnSha(repo: string, sha: string) {
      calls.push(`checksOnSha ${repo}@${sha}`);
      await sleep(delay);
      if (fail.has(`checksOnSha ${repo}@${sha}`)) throw new Error("boom");
      return status[`${repo}@${sha}`] as "pending";
    },
    async ciChecksOnSha(repo: string, sha: string) {
      calls.push(`ciChecksOnSha ${repo}@${sha}`);
      await sleep(delay);
      if (fail.has(`ciChecksOnSha ${repo}@${sha}`)) throw new Error("boom");
      return checks[`${repo}@${sha}`] ?? [];
    },
  };
}

const pendingCi = [{ name: "ci", conclusion: "pending" }, { name: "lint", conclusion: "failure" }] as unknown as CiCheck[];

describe("heldOnCi", () => {
  it("reads every commit at once", async () => {
    const waits = Array.from({ length: 10 }, (_, i) => wait(String(i), `sha${i}`));
    const status = Object.fromEntries(waits.map((w) => [`acme/shop@${w.sha}`, "failure"]));
    const checks = Object.fromEntries(waits.map((w) => [`acme/shop@${w.sha}`, pendingCi]));
    const host = fakeHost(status, checks, 100);
    const from = Date.now();
    const held = await heldOnCi(waits, host, NOW);
    assert.ok(Date.now() - from < 350, `took ${Date.now() - from} ms`);
    assert.equal(held.size, 10);
  });

  it("reads a commit once in each repo, however many items wait on it", async () => {
    const host = fakeHost({ "acme/shop@c1": "failure", "acme/admin@c1": "success" }, { "acme/shop@c1": pendingCi });
    const held = await heldOnCi([wait("1", "c1"), wait("2", "c1"), wait("3", "c1", ago(5), "acme/admin")], host, NOW);
    assert.deepEqual([...held].sort(), ["1", "2"]);
    assert.deepEqual(host.calls.sort(), ["checksOnSha acme/admin@c1", "checksOnSha acme/shop@c1", "ciChecksOnSha acme/shop@c1"]);
  });

  it("judges items sharing a commit on their own wait", async () => {
    const held = await heldOnCi([wait("1", "c1", ago(5)), wait("2", "c1", ago(15))], fakeHost({ "acme/shop@c1": "none" }), NOW);
    assert.deepEqual([...held], ["1"]);
  });

  it("leaves an item whose read fails claimable without failing the others", async () => {
    const host = fakeHost({ "acme/shop@c1": "pending", "acme/shop@c2": "failure", "acme/shop@c3": "pending" }, { "acme/shop@c2": pendingCi }, 0,
      new Set(["checksOnSha acme/shop@c1", "ciChecksOnSha acme/shop@c2"]));
    const held = await heldOnCi([wait("1", "c1"), wait("2", "c2"), wait("3", "c3")], host, NOW);
    assert.deepEqual([...held], ["3"]);
  });
});
