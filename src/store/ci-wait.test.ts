// PBI 728: the reads of CI for the items waiting on it run at once, one per commit.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { CiCheck, CommitStatus, ReportedCheck } from "../adapters/types.ts";
import { RateLimited } from "../adapters/github/rate-limit.ts";
import { capsOf, ciOnHead, headSince, heldOnCi, heldOnHead, unfinishedOnHead, withinCap, type CiWait, type HeadWait } from "./ci-wait.ts";
import { dbTest, startTestDb } from "./test-db.ts";

const NOW = new Date("2026-12-10T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const wait = (itemId: string, sha: string, since = ago(5), repo = "acme/shop"): CiWait => ({ itemId, repo, sha, since });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reads held open until `release`: every read waits on `wait` until then, and goes straight on after. */
function heldOpen() {
  let release!: () => void;
  const open = new Promise<void>((r) => { release = r; });
  return { wait: () => open, release: () => release() };
}

/** Lets every callback and promise already queued run, so every read that can start now has started. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

function fakeHost(status: Record<string, string>, checks: Record<string, CiCheck[]> = {}, delay = 0, fail = new Set<string>(), hold?: () => Promise<void>) {
  const calls: string[] = [];
  return {
    calls,
    async checksOnSha(repo: string, sha: string) {
      calls.push(`checksOnSha ${repo}@${sha}`);
      await (hold ? hold() : sleep(delay));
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
    // #1210: each read is held open until the test lets it go, so the reads in flight together are counted, not timed.
    const waits = Array.from({ length: 10 }, (_, i) => wait(String(i), `sha${i}`));
    const status = Object.fromEntries(waits.map((w) => [`acme/shop@${w.sha}`, "failure"]));
    const checks = Object.fromEntries(waits.map((w) => [`acme/shop@${w.sha}`, pendingCi]));
    const gate = heldOpen();
    const host = fakeHost(status, checks, 0, new Set(), gate.wait);
    const held = heldOnCi(waits, host, NOW);
    await settle();
    const started = host.calls.filter((c) => c.startsWith("checksOnSha")).length;
    gate.release();
    assert.equal(started, 10, `only ${started} of the 10 commits' reads had started before any was let go`);
    assert.equal((await held).size, 10);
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

  it("holds an item whose CI read GitHub's rate limit refused, as while CI runs (#826)", async () => {
    const limited = new RateLimited({ installation: "acme", until: new Date(NOW.getTime() + 120_000), remaining: 4200, limit: 5000 });
    const host = {
      async checksOnSha(): Promise<"pending"> { throw limited; },
      async ciChecksOnSha(): Promise<CiCheck[]> { throw limited; },
    };
    assert.deepEqual([...await heldOnCi([wait("1", "c1")], host, NOW)], ["1"]);
    const checksRefused = { ...host, async checksOnSha() { return "failure" as const; } };
    assert.deepEqual([...await heldOnCi([wait("2", "c2")], checksRefused, NOW)], ["2"]);
  });

  it("holds an item whose re-run check still shows its old failed run, and frees it once CI shows the re-run (#974)", async () => {
    const rerun = (sha: string): CiWait => ({ ...wait("1", sha, ago(1)), rerunOld: [{ name: "unit", url: "https://ci/unit" }] });
    const old = fakeHost({ "acme/shop@c1": "failure" }, { "acme/shop@c1": [{ name: "unit", conclusion: "failure", url: "https://ci/unit" }] as unknown as CiCheck[] });
    assert.deepEqual([...await heldOnCi([rerun("c1")], old, NOW)], ["1"]);
    const shown = fakeHost({ "acme/shop@c1": "failure" }, { "acme/shop@c1": [{ name: "unit", conclusion: "failure", url: "https://ci/unit/2" }] as unknown as CiCheck[] });
    assert.deepEqual([...await heldOnCi([rerun("c1")], shown, NOW)], []);
    // A wait that asked for no re-run is freed by the same failure, as before.
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], old, NOW)], []);
  });
});

// #759: a required check with no check run or commit status on a commit that otherwise passed or failed counts as CI not having reported yet.
describe("heldOnCi with required checks", () => {
  const lint = [{ name: "lint", conclusion: "success", url: "" }] as CiCheck[];
  const both = [...lint, { name: "ci", conclusion: "success", url: "" }] as CiCheck[];
  const reported = (names: string[]): ReportedCheck[] => names.map((name) => ({ name, pending: false }));
  const requiring = (checks: CiCheck[], required: string[] | Error) => {
    const asked: string[] = [];
    return Object.assign(fakeHost({ "acme/shop@c1": "success" }, { "acme/shop@c1": checks }), {
      asked,
      async requiredChecks(repo: string, branch: string) {
        asked.push(`${repo}@${branch}`);
        if (required instanceof Error) throw required;
        return required;
      },
    });
  };

  it("holds an item within NONE_AFTER_MS while a required check has no run, and frees it past", async () => {
    const host = requiring(lint, ["ci"]);
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1)), wait("2", "c1", ago(11))], host, NOW)], ["1"]);
  });

  it("holds an item within NONE_AFTER_MS while a required check has no run after another failed, and frees it past", async () => {
    const failed = (required: string[]) => Object.assign(requiring([{ name: "lint", conclusion: "failure", url: "" }] as CiCheck[], required),
      { async checksOnSha() { return "failure" as const; } });
    const waits = [wait("1", "c1", ago(1)), wait("2", "c1", ago(11))];
    assert.deepEqual([...await heldOnCi(waits, failed(["ci"]), NOW)], ["1"]);
    assert.deepEqual([...await heldOnCi(waits, failed(["lint"]), NOW)], [], "every required check has reported");
  });

  it("still holds a re-run's old failure past NONE_AFTER_MS while a required check is absent (#974)", async () => {
    const lintFailed = [{ name: "lint", conclusion: "failure", url: "https://ci/lint" }] as CiCheck[];
    const host = Object.assign(requiring(lintFailed, ["ci"]), { async checksOnSha() { return "failure" as const; } });
    const rerun = { ...wait("1", "c1", ago(11)), rerunOld: [{ name: "lint", url: "https://ci/lint" }] };
    assert.deepEqual([...await heldOnCi([rerun, wait("2", "c1", ago(1))], host, NOW)], ["1", "2"]);
  });

  it("asks no required checks once every wait on the commit is past NONE_AFTER_MS", async () => {
    const host = Object.assign(requiring(lint, ["ci"]), { async reportedChecksOnSha(): Promise<ReportedCheck[]> { throw new Error("asked"); } });
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(10)), wait("2", "c1", ago(20))], host, NOW)], []);
    assert.deepEqual(host.asked, []);
  });

  it("frees an item once every required check has passed", async () => {
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], requiring(both, ["ci"]), NOW)], []);
  });

  it("asks each repo's required checks once, on main", async () => {
    const host = requiring(lint, ["ci"]);
    await heldOnCi([wait("1", "c1", ago(1)), wait("2", "c1", ago(2))], host, NOW);
    assert.deepEqual(host.asked, ["acme/shop@main"]);
  });

  it("counts a required check that reported as a commit status, not a check run, as reported", async () => {
    const host = Object.assign(requiring(lint, ["ci", "ext/build"]), { async reportedChecksOnSha() { return reported(["lint", "ci", "ext/build"]); } });
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], host, NOW)], []);
    const missing = Object.assign(requiring(both, ["ext/build"]), { async reportedChecksOnSha() { return reported(["lint", "ci"]); } });
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], missing, NOW)], ["1"]);
  });

  it("doesn't ask the required checks of a commit whose CI was cancelled, nor hold its item for them", async () => {
    const host = Object.assign(requiring(lint, ["ci"]), { async checksOnSha() { return "cancelled" as const; } });
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], host, NOW)], []);
    assert.deepEqual(host.asked, []);
  });

  it("doesn't hold an item when the required checks can't be read, or the host can't tell them", async () => {
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], requiring(lint, new Error("boom")), NOW)], []);
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], fakeHost({ "acme/shop@c1": "success" }, { "acme/shop@c1": lint }), NOW)], []);
  });

  // Only the wait within NONE_AFTER_MS is held: past it, neither read could hold the item, so a refused one doesn't.
  const limited = new RateLimited({ installation: "acme", until: new Date(NOW.getTime() + 120_000), remaining: 0, limit: 5000 });
  const twoWaits = [wait("1", "c1", ago(1)), wait("2", "c1", ago(11))];

  it("holds an item when GitHub's rate limit refuses the read of the required checks, only within NONE_AFTER_MS (#826)", async () => {
    assert.deepEqual([...await heldOnCi(twoWaits, requiring(both, limited), NOW)], ["1"]);
  });

  it("holds an item when GitHub's rate limit refuses the read of the reported checks, only within NONE_AFTER_MS (#826)", async () => {
    const host = Object.assign(requiring(both, ["ci"]), { async reportedChecksOnSha(): Promise<ReportedCheck[]> { throw limited; } });
    assert.deepEqual([...await heldOnCi(twoWaits, host, NOW)], ["1"]);
  });

  it("doesn't hold an item when the read of the reported checks fails for any other reason", async () => {
    const host = Object.assign(requiring(lint, ["ci"]), { async reportedChecksOnSha(): Promise<ReportedCheck[]> { throw new Error("boom"); } });
    assert.deepEqual([...await heldOnCi([wait("1", "c1", ago(1))], host, NOW)], []);
  });
});

// PBI 853: each repo's `ci_pending_minutes`, read from its config.yml on main, caps how long its items are passed over.
describe("capsOf and withinCap", () => {
  const files = (byRepo: Record<string, string | null | Error>) => {
    const reads: string[] = [];
    return {
      reads,
      async readFile(repo: string, ref: string, path: string) {
        reads.push(`${repo}@${ref}:${path}`);
        const v = byRepo[repo];
        if (v instanceof Error) throw v;
        return v ?? null;
      },
    };
  };

  it("reads each repo's config once, on main, and falls back to 60 minutes when the key, the file or the read is missing", async (t) => {
    t.mock.method(console, "error", () => {});
    const host = files({ "acme/widgets": "ci_pending_minutes: 90\n", "acme/gadgets": "command_timeout_minutes: 40\n", "acme/broken": new Error("boom") });
    const caps = await capsOf(["acme/widgets", "acme/widgets", "acme/gadgets", "acme/none", "acme/broken"], host);
    assert.deepEqual(Object.fromEntries(caps), { "acme/widgets": 90 * 60_000, "acme/gadgets": 60 * 60_000, "acme/none": 60 * 60_000, "acme/broken": 60 * 60_000 });
    assert.deepEqual(host.reads.filter((r) => r.startsWith("acme/widgets")), ["acme/widgets@main:.factory/config.yml"]);
    assert.deepEqual(Object.fromEntries(await capsOf(["acme/x"], {})), { "acme/x": 60 * 60_000 }, "a host that reads no files keeps the default");
  });

  it("keeps a wait only while its repo's cap hasn't passed", () => {
    const caps = new Map([["acme/widgets", 90 * 60_000], ["acme/gadgets", 60 * 60_000]]);
    const waits = [wait("A", "c1", ago(61), "acme/widgets"), wait("B", "c2", ago(61), "acme/gadgets"), wait("C", "c3", ago(90), "acme/widgets"), wait("D", "c4", ago(59), "acme/gadgets")];
    assert.deepEqual(withinCap(waits, caps, NOW).map((w) => w.itemId), ["A", "D"]);
  });

  it("holds a wait by the cap its cell recorded, not by main's, so a cap changed mid-run doesn't free or hold the item off the cell's (review)", () => {
    const caps = new Map([["acme/widgets", 60 * 60_000]]);
    const waits = [{ ...wait("A", "c1", ago(61), "acme/widgets"), capMs: 90 * 60_000 }, { ...wait("B", "c2", ago(61), "acme/widgets"), capMs: 60 * 60_000 }];
    assert.deepEqual(withinCap(waits, new Map([["acme/widgets", 120 * 60_000]]), NOW).map((w) => w.itemId), ["A"], "main's higher cap holds none past the cell's");
    assert.deepEqual(withinCap(waits, caps, NOW).map((w) => w.itemId), ["A"], "main's lower cap frees none before the cell's");
  });
});

describe("ciOnHead and heldOnHead (#725)", () => {
  type Run = { name: string; pending: boolean };
  type Head = { runs?: Run[]; statuses?: CommitStatus[]; required?: string[]; head?: string | null; mergeable?: boolean | null; fail?: boolean };
  const check = (name: string, pending = false): Run => ({ name, pending });
  function headHost(by: Record<string, Head>) {
    const calls: string[] = [];
    const of = (repo: string, sha: string) => {
      const h = by[`${repo}@${sha}`] ?? {};
      if (h.fail) throw new Error("boom");
      return h;
    };
    return {
      calls,
      async prState(repo: string, n: number) {
        calls.push(`prState ${repo}#${n}`);
        return { merged: false, mergeSha: null, open: true, mergeable: by[`${repo}#${n}`]?.mergeable ?? true, lastChangesRequestedAt: null, headSha: by[`${repo}#${n}`]?.head ?? null };
      },
      async reportedChecksOnSha(repo: string, sha: string) {
        calls.push(`reported ${repo}@${sha}`);
        const h = of(repo, sha);
        return [...(h.runs ?? []), ...(h.statuses ?? []).map((x) => ({ name: x.context, pending: x.state === "pending", status: true as const }))];
      },
      async requiredChecks(repo: string) {
        calls.push(`required ${repo}`);
        return by[`${repo}@main`]?.required ?? [];
      },
    };
  }
  const R = "acme/shop";
  const req = async (host: ReturnType<typeof headHost>) => host.requiredChecks(R);

  it("names a pending check run, a pending status and a required check that hasn't reported, and nothing once every one has ended", async () => {
    const host = headHost({
      [`${R}@run`]: { runs: [check("ci", true), check("lint")] },
      [`${R}@status`]: { runs: [check("ci")], statuses: [{ context: "deploy/preview", state: "pending" }] },
      [`${R}@done`]: { runs: [check("ci"), check("e2e")], statuses: [{ context: "deploy/preview", state: "error" }] },
    });
    assert.deepEqual(await ciOnHead(host, R, "run", []), [{ name: "ci", kind: "run" }]);
    assert.deepEqual(await ciOnHead(host, R, "status", []), [{ name: "deploy/preview", kind: "status" }]);
    assert.deepEqual(await ciOnHead(host, R, "done", []), []);
    assert.deepEqual(await ciOnHead(host, R, "nothing", []), [], "nothing reported and nothing required doesn't hold");
    const required = headHost({ [`${R}@main`]: { required: ["ci", "deploy/preview"] }, [`${R}@half`]: { runs: [check("ci")] },
      [`${R}@both`]: { runs: [check("ci")], statuses: [{ context: "deploy/preview", state: "success" }] } });
    assert.deepEqual(await ciOnHead(required, R, "half", await req(required)), [{ name: "deploy/preview", kind: "missing" }]);
    assert.deepEqual((await ciOnHead(required, R, "nothing", await req(required))).map((x) => x.name), ["ci", "deploy/preview"]);
    assert.deepEqual(await ciOnHead(required, R, "both", await req(required)), []);
  });

  const hw = (itemId: string, since: Date, prNumber = 1): HeadWait => ({ itemId, repo: R, prNumber, since });

  it("holds an item while CI on its PR's head is unfinished within the cap, and names one past it as overdue", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@h1`]: { runs: [check("ci", true)] }, [`${R}#2`]: { head: "h2" }, [`${R}@h2`]: { runs: [check("ci")] } });
    const caps = new Map([[R, 60 * 60_000]]);
    const out = await heldOnHead([hw("held", ago(59)), hw("late", ago(61)), hw("free", ago(5), 2)], host, NOW, caps);
    assert.deepEqual([...out.held], ["held"]);
    assert.deepEqual([...out.overdue], [["late", { sha: "h1", since: ago(61) }]]);
  });

  it("counts the cap from when the wait on the PR's current head began, as `since` answers, not from when it was queued", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h2" }, [`${R}@h2`]: { runs: [check("ci", true)] } });
    const pushed = ago(1);
    const out = await heldOnHead([hw("moved", ago(61))], host, NOW, new Map([[R, 60 * 60_000]]), async (_w, sha) => (sha === "h2" ? pushed : ago(61)));
    assert.deepEqual([...out.held], ["moved"], "a head pushed a minute ago gets the whole cap");
    assert.deepEqual([...out.overdue], []);
    const late = await heldOnHead([hw("moved", ago(61))], host, ago(-60), new Map([[R, 60 * 60_000]]), async () => pushed);
    assert.deepEqual([...late.overdue], [["moved", { sha: "h2", since: pushed }]], "past the cap on the new head, it is overdue from that head's start");
  });

  it("reads a repo's rules once and each PR and head once, however many items wait on them", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@h1`]: { runs: [check("ci", true)] }, [`${R}#2`]: { head: "h2" }, [`${R}@h2`]: { runs: [check("ci")] } });
    await heldOnHead([hw("a", ago(5)), hw("b", ago(5)), hw("c", ago(5), 2)], host, NOW, new Map());
    assert.deepEqual(host.calls.sort(), [`prState ${R}#1`, `prState ${R}#2`, `reported ${R}@h1`, `reported ${R}@h2`, `required ${R}`]);
  });

  it("holds an item whose read GitHub's rate limit refused, as the CI wait beside it does (#826)", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h1" } });
    host.reportedChecksOnSha = async () => { throw new RateLimited({ installation: "acme", until: new Date(NOW.getTime() + 60_000), remaining: 0, limit: 5000 }); };
    const out = await heldOnHead([hw("B", ago(5))], host, NOW, new Map());
    assert.deepEqual([...out.held], ["B"]);
    assert.deepEqual([...out.overdue], []);
  });

  it("records every head it reads, finished or not, so a commit pushed later starts a wait of its own", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@h1`]: { runs: [check("ci")] } });
    const seen: string[] = [];
    await heldOnHead([hw("A", ago(61))], host, NOW, new Map(), async (w, sha) => { seen.push(sha); return w.since; });
    assert.deepEqual(seen, ["h1"], "a finished head is recorded");
  });

  it("holds a ci_pending wait by its own cap on the head, and names it overdue on its own commit past it (#725)", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@h1`]: { runs: [check("ci", true)] } });
    const own: HeadWait = { ...hw("own", ago(20)), sha: "h1", capMs: 30 * 60_000 };
    const late: HeadWait = { ...hw("late", ago(40)), sha: "h1", capMs: 30 * 60_000 };
    const out = await heldOnHead([own, late], host, NOW, new Map([[R, 10 * 60_000]]));
    assert.deepEqual([...out.held], ["own"], "its recorded cap, not the repo's, holds it");
    assert.deepEqual([...out.overdue], [["late", { sha: "h1", since: ago(40) }]]);
  });

  it("names a ci_pending wait overdue when a required check never reported though the check runs passed, but not when the run reads cancelled (#725, #1040)", async () => {
    const host = (status: "cancelled" | "success" | Error) => ({
      ...headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@main`]: { required: ["ci", "scenarios"] }, [`${R}@h1`]: { runs: [check("ci")] } }),
      async checksOnSha() { if (status instanceof Error) throw status; return status; },
    });
    const at = async (min: number, h: ReturnType<typeof host>, over: Partial<HeadWait> = {}) => {
      const out = await heldOnHead([{ ...hw("A", ago(min)), sha: "h1", capMs: 60 * 60_000, ...over }], h, NOW, new Map());
      return [[...out.held], [...out.overdue.keys()]];
    };
    assert.deepEqual(await at(59, host("success")), [["A"], []]);
    assert.deepEqual(await at(61, host("success")), [[], ["A"]]);
    assert.deepEqual(await at(61, host("cancelled")), [[], []], "its claim asks about the cancelled run");
    assert.deepEqual(await at(61, host("cancelled"), { cancelled: true }), [[], []]);
    assert.deepEqual(await at(61, host(new Error("boom"))), [[], ["A"]], "a failed read still asks");
  });

  it("names a ci_pending wait overdue on a head that moved on from its commit, once that head's own limit has passed (#725)", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h2" }, [`${R}@h2`]: { runs: [check("ci", true)] } });
    const w: HeadWait = { ...hw("moved", ago(90)), sha: "h1", capMs: 60 * 60_000 };
    const within = await heldOnHead([w], host, NOW, new Map(), async () => ago(59));
    assert.deepEqual([[...within.held], [...within.overdue]], [["moved"], []]);
    const past = await heldOnHead([w], host, NOW, new Map(), async () => ago(61));
    assert.deepEqual([[...past.held], [...past.overdue]], [[], [["moved", { sha: "h2", since: ago(61) }]]]);
  });

  it("leaves a wait on a run a person cancelled to heldOnCi while CI reads cancelled, though a required check never reported, and holds its re-run and a newer head (#1040)", async () => {
    const host = (status: "cancelled" | "success" | Error, head = "h1") => ({
      ...headHost({ [`${R}#1`]: { head }, [`${R}@main`]: { required: ["lint", "ci"] }, [`${R}@${head}`]: { runs: [check("lint"), check("tests (1)")] } }),
      async checksOnSha() { if (status instanceof Error) throw status; return status; },
    });
    const w: HeadWait = { ...hw("A", ago(61)), sha: "h1", capMs: 90 * 60_000, cancelled: true };
    const held = async (h: ReturnType<typeof host>) => [...(await heldOnHead([w], h, NOW, new Map())).held];
    assert.deepEqual(await held(host("cancelled")), [], "the cancelled run's hour alone holds it");
    assert.deepEqual(await held(host("success")), ["A"], "a re-run between its tests and ci jobs is unfinished");
    assert.deepEqual(await held(host("success", "h2")), ["A"], "a newer head is held by its own checks");
    assert.deepEqual(await held(host("cancelled", "h2")), [], "a newer head whose run was cancelled too has nothing to wait for");
    assert.deepEqual(await held(host(new Error("boom"))), [], "a failed read leaves it to heldOnCi");
    assert.deepEqual(await held(host(new RateLimited({ installation: "acme", until: new Date(NOW.getTime() + 60_000), remaining: 0, limit: 5000 }))), ["A"]);
  });

  it("neither holds an item nor names it overdue for a required check a cancelled run never reported, however it came to wait (#725)", async () => {
    const host = (status: "cancelled" | "success" | "pending" | Error, h: Head = {}) => ({
      ...headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@main`]: { required: ["lint", "ci"] }, [`${R}@h1`]: { runs: [check("lint"), check("tests (1)")], ...h } }),
      async checksOnSha() { if (status instanceof Error) throw status; return status; },
    });
    const pendingOn = (sha: string) => ({ sha, body: `CI on ${sha} stayed pending. These checks are still pending: "deploy/preview". Look at why.` });
    const starts: Record<string, Partial<HeadWait>> = {
      "requested changes, or any other question answered": {},
      "address's own wait, its run cancelled while it waits": { sha: "h1", capMs: 90 * 60_000 },
      "a new head pushed during address's own wait": { sha: "h0", capMs: 90 * 60_000 },
      "a new head pushed after a person cancelled the old commit's run": { sha: "h0", capMs: 90 * 60_000, cancelled: true },
      "a pending-CI question answered about an older head": { answered: [pendingOn("h0")] },
      "a pending-CI question answered that didn't name the check": { answered: [pendingOn("h1")] },
      "a hand-back": { handedBack: true },
    };
    const at = async (min: number, h: ReturnType<typeof host>, over: Partial<HeadWait>) => {
      const out = await heldOnHead([{ ...hw("A", ago(min)), ...over }], h, NOW, new Map([[R, 90 * 60_000]]));
      return [[...out.held], [...out.overdue.keys()]];
    };
    for (const [start, over] of Object.entries(starts)) {
      for (const min of [1, 89, 91]) {
        assert.deepEqual(await at(min, host("cancelled"), over), [[], []], `${start}, at minute ${min}`);
        const waits = min < 90 ? [["A"], []] : [[], ["A"]];
        assert.deepEqual(await at(min, host("success"), over), waits, `${start}, not cancelled, at minute ${min}`);
        assert.deepEqual(await at(min, host(new Error("boom")), over), waits, `${start}, unread, at minute ${min}`);
      }
      const rerun = host("pending", { runs: [check("lint"), check("tests (1)", true)] });
      assert.deepEqual(await at(5, rerun, over), [["A"], []], `${start}, re-run`);
      const status = host("cancelled", { statuses: [{ context: "deploy/other", state: "pending" }] });
      assert.deepEqual(await at(5, status, over), [["A"], []], `${start}, with a status still pending`);
    }
    const limited = host(new RateLimited({ installation: "acme", until: new Date(NOW.getTime() + 60_000), remaining: 0, limit: 5000 }));
    assert.deepEqual(await at(91, limited, {}), [["A"], []]);
    await assert.rejects(unfinishedOnHead(limited, R, "h1", 1, []), RateLimited);
    assert.deepEqual(await unfinishedOnHead(host("cancelled"), R, "h1", 1, []), [], "the cell reads the head by the same rule");
    assert.deepEqual(await unfinishedOnHead(host("success"), R, "h1", 1, []), ["ci"]);
  });

  it("names a ci_pending wait moved once its PR's head is read and isn't its commit, though CI on that head can't be read (#725)", async () => {
    const moved = async (head: string | null, fail = false) => {
      const host = headHost({ [`${R}#1`]: { head }, [`${R}@${head}`]: { runs: [check("ci")], fail } });
      const out = await heldOnHead([{ ...hw("own", ago(5)), sha: "h1" }, hw("other", ago(5))], host, NOW, new Map());
      return [...out.moved];
    };
    assert.deepEqual(await moved("h2"), ["own"]);
    assert.deepEqual(await moved("h2", true), ["own"]);
    assert.deepEqual(await moved("h1"), []);
    assert.deepEqual(await moved(null), [], "a head that can't be read moves nothing");
  });

  it("neither holds an item nor names it overdue for an unreported required check while its PR conflicts with its base, but still does for a pending check (#725)", async () => {
    const at = async (min: number, h: Head) => {
      const host = headHost({ [`${R}#1`]: { head: "h1", mergeable: false }, [`${R}@main`]: { required: ["ci"] }, [`${R}@h1`]: h });
      const out = await heldOnHead([hw("A", ago(min))], host, NOW, new Map());
      return [[...out.held], [...out.overdue.keys()], await unfinishedOnHead(host, R, "h1", 1, [])];
    };
    assert.deepEqual(await at(5, {}), [[], [], []]);
    assert.deepEqual(await at(61, {}), [[], [], []]);
    const preview: Head = { statuses: [{ context: "deploy/preview", state: "pending" }] };
    assert.deepEqual(await at(5, preview), [["A"], [], ["deploy/preview"]]);
    assert.deepEqual(await at(61, preview), [[], ["A"], ["deploy/preview"]], "the question names only what can still finish");
  });

  it("goes past the statuses and unreported required checks an answered question named, on that head alone (#725)", async () => {
    const body = 'CI on h1 stayed pending for 60 minutes, so the cell stopped waiting. These checks are still pending: "deploy/preview", "scenarios", "ci". Look at why the check hasn\'t reported, then rerun it or answer how the run should go on. The check "bot" was re-run.';
    const at = async (h: Head, head = "h1") => {
      const host = headHost({ [`${R}#1`]: { head }, [`${R}@main`]: { required: ["scenarios"] }, [`${R}@${head}`]: h });
      const answered = [{ sha: "h1", body }];
      const out = await heldOnHead([{ ...hw("A", ago(5)), answered }], host, NOW, new Map());
      assert.deepEqual((await unfinishedOnHead(host, R, head, 1, answered)).length > 0, out.held.size > 0, "the cell reads the head as the scheduler does");
      return [...out.held];
    };
    const status = (context: string): Head => ({ statuses: [{ context, state: "pending" }] });
    assert.deepEqual(await at(status("deploy/preview")), []);
    assert.deepEqual(await at(status("deploy")), ["A"], "a status the question didn't name still holds");
    assert.deepEqual(await at(status("bot")), ["A"], "a note after the list names nothing pending");
    assert.deepEqual(await at({ runs: [check("ci", true)] }), ["A"], "a check run still holds");
    assert.deepEqual(await at(status("deploy/preview"), "h2"), ["A"], "a new head starts a new wait");
  });

  it("goes by the reported check runs and statuses when the base's rules can't be read, and holds when GitHub's rate limit refused that read (#725)", async () => {
    const at = async (min: number, h: Head, e: Error) => {
      const host = { ...headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@h1`]: h }), async requiredChecks(): Promise<string[]> { throw e; } };
      const out = await heldOnHead([hw("A", ago(min))], host, NOW, new Map());
      return { got: [[...out.held], [...out.overdue.keys()]], host };
    };
    const forbidden = Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
    const status: Head = { runs: [check("ci")], statuses: [{ context: "deploy/preview", state: "pending" }] };
    for (const [h, name] of [[{ runs: [check("ci", true)] }, "ci"], [status, "deploy/preview"]] as [Head, string][]) {
      const { got, host } = await at(5, h, forbidden);
      assert.deepEqual(got, [["A"], []]);
      assert.deepEqual((await at(61, h, forbidden)).got, [[], ["A"]]);
      assert.deepEqual(await unfinishedOnHead(host, R, "h1", 1, []), [name]);
      await assert.rejects(unfinishedOnHead(host, R, "h1", 1, [], true), forbidden, "the poller needs the rules");
    }
    const done = await at(5, { runs: [check("ci")] }, forbidden);
    assert.deepEqual(done.got, [[], []]);
    assert.deepEqual(await unfinishedOnHead(done.host, R, "h1", 1, []), []);
    const limited = await at(5, { runs: [check("ci")] }, new RateLimited({ installation: "acme", until: new Date(NOW.getTime() + 60_000), remaining: 0, limit: 5000 }));
    assert.deepEqual(limited.got, [["A"], []]);
    await assert.rejects(unfinishedOnHead(limited.host, R, "h1", 1, []), RateLimited);
  });

  it("holds nothing whose head or CI can't be read", async () => {
    const host = headHost({ [`${R}#1`]: { head: "h1" }, [`${R}@h1`]: { fail: true } });
    const out = await heldOnHead([hw("1", ago(5)), hw("2", ago(5), 2)], host, NOW, new Map());
    assert.deepEqual([...out.held], []);
    assert.deepEqual([...out.overdue], []);
  });
});

describe("headSince (#725)", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => { db = await startTestDb(); });
  after(async () => { await db.stop(); });

  it("counts a wait from when it was queued on its first head, restarts it when the head moves, and starts afresh for a new wait", async () => {
    const s = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', gen_random_uuid()::text) returning id")).rows[0].id;
    const id = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '1', 't', 'Queued') returning id", [s])).rows[0].id;
    const w: HeadWait = { itemId: id, repo: "acme/shop", prNumber: 1, since: ago(90) };
    assert.equal((await headSince(db.pool, ago(30))(w, "h1")).getTime(), ago(90).getTime(), "the first head counts from the queueing");
    assert.equal((await headSince(db.pool, ago(20))(w, "h1")).getTime(), ago(90).getTime(), "the same head keeps its start");
    assert.equal((await headSince(db.pool, ago(10))(w, "h2")).getTime(), ago(10).getTime(), "a new head starts when it was seen");
    assert.equal((await headSince(db.pool, NOW)(w, "h2")).getTime(), ago(10).getTime(), "and keeps that start");
    const next: HeadWait = { ...w, since: ago(5) };
    assert.equal((await headSince(db.pool, NOW)(next, "h2")).getTime(), ago(5).getTime(), "a later wait on the same head starts afresh");
  });

  it("starts a ci_pending wait's clock when first seen on a head that moved on from the commit it waited on", async () => {
    const s = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', gen_random_uuid()::text) returning id")).rows[0].id;
    const id = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '2', 't', 'Queued') returning id", [s])).rows[0].id;
    const w: HeadWait = { itemId: id, repo: "acme/shop", prNumber: 1, since: ago(90), sha: "abc1234" };
    assert.equal((await headSince(db.pool, ago(3))(w, "h2")).getTime(), ago(3).getTime(), "a person's push during the wait gets the whole cap");
    const same: HeadWait = { ...w, itemId: id, since: ago(80) };
    assert.equal((await headSince(db.pool, NOW)(same, "abc1234")).getTime(), ago(80).getTime(), "the waited commit keeps its recorded start");
  });

  it("keeps a head's start across a hand-back between two reads of the same head, and starts a moved head when seen", async () => {
    const s = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', gen_random_uuid()::text) returning id")).rows[0].id;
    const id = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, '3', 't', 'Queued') returning id", [s])).rows[0].id;
    const w: HeadWait = { itemId: id, repo: "acme/shop", prNumber: 1, since: ago(90) };
    assert.equal((await headSince(db.pool, ago(30))(w, "h1")).getTime(), ago(90).getTime());
    const back: HeadWait = { ...w, since: ago(27), handedBack: true };
    assert.equal((await headSince(db.pool, ago(27))(back, "h1")).getTime(), ago(90).getTime(), "a hand-back doesn't restart the wait on the same head");
    const again: HeadWait = { ...w, since: ago(20), handedBack: true };
    assert.equal((await headSince(db.pool, ago(10))(again, "h2")).getTime(), ago(10).getTime(), "a head that moved starts when it was seen");
    const fresh: HeadWait = { ...w, since: ago(5) };
    assert.equal((await headSince(db.pool, NOW)(fresh, "h2")).getTime(), ago(5).getTime(), "a wait queued any other way starts afresh");
  });
});

describe("a wait on a run a person cancelled (#1040)", () => {
  const branch = "factory/pbi-482-r1";
  const cancelledWait = (itemId: string, sha: string, since: Date, cancelledAt: Date): CiWait => ({ ...wait(itemId, sha, since), cancelledAt, branch });
  const withBranch = (host: ReturnType<typeof fakeHost>, after: Record<string, string[] | Error>, gone = new Set<string>()) => ({
    ...host,
    async commitsAfter(repo: string, b: string, sha: string) {
      const v = after[`${repo}:${b}@${sha}`] ?? [];
      if (v instanceof Error) throw v;
      return v;
    },
    async onBranch(repo: string, b: string, sha: string) {
      return !gone.has(`${repo}:${b}@${sha}`);
    },
  });

  it("holds the item while CI stays cancelled and the branch still points at the commit", async () => {
    const host = withBranch(fakeHost({ "acme/shop@c1": "cancelled" }), {});
    assert.deepEqual([...await heldOnCi([cancelledWait("A", "c1", ago(5), ago(5))], host, NOW)], ["A"]);
  });

  it("frees the item once a newer commit is pushed to the branch, or once the re-run finishes", async () => {
    const pushed = withBranch(fakeHost({ "acme/shop@c1": "cancelled" }), { [`acme/shop:${branch}@c1`]: ["c2"] });
    assert.deepEqual([...await heldOnCi([cancelledWait("A", "c1", ago(5), ago(5))], pushed, NOW)], []);
    const passed = withBranch(fakeHost({ "acme/shop@c1": "success" }), {});
    assert.deepEqual([...await heldOnCi([cancelledWait("A", "c1", ago(5), ago(5))], passed, NOW)], []);
  });

  it("frees the item once a force-push leaves the commit off the branch, though no commit comes after it there", async () => {
    const host = withBranch(fakeHost({ "acme/shop@c1": "cancelled" }), {}, new Set([`acme/shop:${branch}@c1`]));
    assert.deepEqual([...await heldOnCi([cancelledWait("A", "c1", ago(5), ago(5))], host, NOW)], []);
  });

  it("holds the item while a re-run still runs", async () => {
    const host = withBranch(fakeHost({ "acme/shop@c1": "pending" }), {});
    assert.deepEqual([...await heldOnCi([cancelledWait("A", "c1", ago(5), ago(5))], host, NOW)], ["A"]);
  });

  it("frees an item whose branch can't be read, and one waiting on cancelled CI with no cancellation recorded, as before", async () => {
    const host = withBranch(fakeHost({ "acme/shop@c1": "cancelled", "acme/shop@c2": "cancelled" }), { [`acme/shop:${branch}@c1`]: new Error("boom") });
    assert.deepEqual([...await heldOnCi([cancelledWait("A", "c1", ago(5), ago(5)), wait("B", "c2")], host, NOW)], []);
  });

  it("is held on cancelled CI within its hour from the earlier of when the stage began waiting and when the run was cancelled, whatever the repo's cap", async () => {
    const waits = [
      { ...cancelledWait("A", "c1", ago(5), ago(59)), capMs: 10 * 60_000 },
      cancelledWait("B", "c2", ago(5), ago(60)),
      cancelledWait("C", "c3", ago(70), ago(5)),
      cancelledWait("D", "c4", ago(59), ago(1)),
    ];
    const kept = withinCap(waits, new Map(), NOW);
    assert.deepEqual(kept.map((w) => w.itemId), ["A", "B", "D"], "B is kept for a re-run, under the pending cap from since");
    const host = withBranch(fakeHost({ "acme/shop@c1": "cancelled", "acme/shop@c2": "cancelled", "acme/shop@c4": "cancelled" }), {});
    assert.deepEqual([...await heldOnCi(kept, host, NOW)].sort(), ["A", "D"]);
  });

  it("holds a re-run still running by the pending-CI cap from since, not by the cancelled run's hour", async () => {
    const host = withBranch(fakeHost({ "acme/shop@c1": "pending" }), {});
    const held = async (w: CiWait) => [...await heldOnCi(withinCap([w], new Map(), NOW), host, NOW)];
    assert.deepEqual(await held({ ...cancelledWait("A", "c1", ago(30), ago(28)), capMs: 10 * 60_000 }), [], "a 10-minute cap has passed");
    assert.deepEqual(await held({ ...cancelledWait("A", "c1", ago(31), ago(61)), capMs: 60 * 60_000 }), ["A"], "the hour has passed, the cap hasn't");
    assert.deepEqual(await held({ ...cancelledWait("A", "c1", ago(31), ago(61)) }), ["A"], "main's cap serves a wait that recorded none");
  });

  it("reads the branches of items on cancelled runs all at once (#728)", async () => {
    let open = 0, most = 0;
    const slow = async <T>(v: T) => { open++; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 20)); open--; return v; };
    const host = { checksOnSha: async () => "cancelled" as const, ciChecksOnSha: async () => [],
      commitsAfter: () => slow([] as string[]), onBranch: () => slow(true) };
    const waits = Array.from({ length: 5 }, (_, i) => cancelledWait(`i${i}`, `c${i}`, ago(5), ago(5)));
    assert.equal((await heldOnCi(waits, host, NOW)).size, 5);
    assert.equal(most, 10, "every commitsAfter and onBranch was open at once");
  });
});
