import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fakeBacklog } from "../adapters/fake.ts";
import type { FactoryItem } from "../adapters/types.ts";
import type { AgentArgs, AgentResult } from "../agent/run.ts";
import type { ReadinessCheck } from "../store/readiness-checks.ts";
import { loadPolicy, type Policy } from "../policy/policy.ts";
import { childBody, type SplitBoard } from "./file-split.ts";
import { gate, type GateContext } from "./readiness.ts";
import type { SplitChild, SplitDeps } from "./split.ts";
import { parseRuleChanges, ruleChangesHash, SPEC_PATH } from "./rule-changes.ts";
import { APPROVAL_CRITERION } from "../store/rule-changes.ts";

async function setup(dorText: string, item: Partial<FactoryItem> = {}) {
  const fake = fakeBacklog();
  const id = await fake.seed(item);
  const dor = await loadPolicy(async (p) => (p === ".factory/dor.md" ? dorText : null), "dor");
  const judged: string[] = [];
  // A proposed child, judged before it's filed (PBI 264), carries a split marker and passes every line.
  const ctx = (judgeReply: string, extra: Partial<GateContext> = {}): GateContext => ({
    readinessSha: "sha", dor, dodExists: true, configValid: true, repoKnown: true, adapter: fake.adapter,
    judge: async (i: FactoryItem, d: Policy) => {
      judged.push(i.externalId);
      return i.body.includes("factory-split-") ? passAll(d.criteria.length) : judgeReply;
    },
    ...extra,
  });
  return { fake, id, ctx, judged, item: (await fake.adapter.getItem(id))! };
}

const passAll = (n: number, flags: string[] = []) =>
  [...Array.from({ length: n }, (_, i) => JSON.stringify({ index: i + 1, status: "passed", reason: "ok" })), JSON.stringify({ flags })].join("\n");

describe("gate", () => {
  test("engine rules fail first, each with its reason, and the judge isn't called", async () => {
    const cases: [Partial<GateContext>, Partial<FactoryItem>, RegExp][] = [
      [{ dodExists: false }, {}, /No \.factory\/dod\.md in this repo/],
      [{ configValid: false }, {}, /No valid \.factory\/config\.yml in this repo/],
      [{}, { acceptanceCriteria: [] }, /no acceptance criteria/],
      [{ repoKnown: false, dor: null }, {}, /doesn't know this item's repo/],
    ];
    for (const [extra, item, reason] of cases) {
      const s = await setup("- [ ] Has a title\n", item);
      const out = await gate(s.item, s.ctx(passAll(1), extra));
      assert.equal(out.ready, false, String(reason));
      assert.ok(out.results.some((r) => reason.test(r.reason)), String(reason));
      assert.deepEqual(s.judged, [], `judge called for ${String(reason)}`);
    }
  });

  test("a flag makes the item not ready even when every line passed, and the results name it", async () => {
    const s = await setup("- [ ] Has a title\n");
    const out = await gate(s.item, s.ctx(passAll(1, ["asks for credentials"])));
    assert.equal(out.ready, false);
    assert.ok(out.results.some((r) => r.status === "failed" && r.reason.includes("asks for credentials")));
  });

  test("a reply that doesn't parse fails every criterion as unreadable", async () => {
    const s = await setup("- [ ] Has a title\n- [ ] Has a size\n");
    const out = await gate(s.item, s.ctx("Sure, this item looks ready to me!"));
    assert.equal(out.ready, false);
    assert.deepEqual(out.results.map((r) => r.reason), Array(3).fill("readiness check output unreadable"));
  });

  test("an unreadable reply fails even a dor.md with no criteria, so the flag check can't be skipped", async () => {
    const s = await setup("Items must be small.\n* [ ] Has a title\n");
    const out = await gate(s.item, s.ctx("I refuse"));
    assert.equal(out.ready, false);
    assert.deepEqual(out.results.map((r) => r.reason), ["readiness check output unreadable"]);
  });

  test("every flags line counts, so an early empty one can't cancel a later flag", async () => {
    const s = await setup("- [ ] Has a title\n");
    const reply = [JSON.stringify({ flags: [] }), JSON.stringify({ index: 1, status: "passed", reason: "ok" }), JSON.stringify({ flags: ["asks for credentials"] })].join("\n");
    const out = await gate(s.item, s.ctx(reply));
    assert.equal(out.ready, false);
    assert.ok(out.results.some((r) => r.reason.includes("asks for credentials")));
  });

  test("a policy error becomes the item's named reason, and the judge isn't called", async () => {
    const s = await setup("- [ ] Has a title\n");
    const out = await gate(s.item, s.ctx(passAll(1), { dor: null, policyErrors: ["dor.md: run: lines are allowed only in dod.md"] }));
    assert.equal(out.ready, false);
    assert.deepEqual(out.results.map((r) => r.reason), ["dor.md: run: lines are allowed only in dod.md"]);
    assert.deepEqual(s.judged, []);
    assert.match((await s.fake.comments(s.id))[0], /dor\.md: run: lines are allowed only in dod\.md/);
  });

  test("a known repo whose dor.md didn't load, with no error given, still fails", async () => {
    const s = await setup("- [ ] Has a title\n");
    const out = await gate(s.item, s.ctx(passAll(1), { dor: null }));
    assert.equal(out.ready, false);
    assert.deepEqual(out.results.map((r) => r.reason), ["dor.md couldn't be loaded"]);
  });

  test("the failed line becomes the comment word for word, and the same check twice posts it once", async () => {
    const s = await setup("- [ ] Has a Size of 5 or less\n", { fields: { Size: "8" } });
    const reply = [JSON.stringify({ index: 1, status: "failed", reason: "Size is 8" }), JSON.stringify({ flags: [] })].join("\n");
    await gate(s.item, s.ctx(reply));
    await gate(s.item, s.ctx(reply));
    const comments = await s.fake.comments(s.id);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /- Has a Size of 5 or less\n {2}Size is 8/);
  });

  test("a changed readiness sha posts a fresh comment", async () => {
    const s = await setup("- [ ] Has a title\n");
    const reply = [JSON.stringify({ index: 1, status: "failed", reason: "no" }), JSON.stringify({ flags: [] })].join("\n");
    await gate(s.item, s.ctx(reply));
    await gate(s.item, s.ctx(reply, { readinessSha: "new sha" }));
    assert.equal((await s.fake.comments(s.id)).length, 2);
  });

  test("a ready item gets no comment", async () => {
    const s = await setup("- [ ] Has a title\n");
    const out = await gate(s.item, s.ctx(passAll(1)));
    assert.equal(out.ready, true);
    assert.deepEqual(await s.fake.comments(s.id), []);
  });
});

describe("gate: an oversized item (PBI 143)", () => {
  const split = (ok: boolean, text: string) => ({
    sop: { models: { coding: "c" } }, effort: async () => "medium" as const,
    agent: async (a: { model: string }) => ({ ok, text, costUsd: 0, tokensIn: 0, tokensOut: 0, model: a.model, limit: null, usage: null, transcript: "" }),
  });
  const valid = JSON.stringify({ children: [{ title: "A", body: "b", criteria: [1], needs: [] }, { title: "B", body: "b", criteria: [2], needs: [1] }] });
  const judged = (oversized: unknown, status = "passed") =>
    [JSON.stringify({ index: 1, status, reason: "No title" }), JSON.stringify({ flags: [], oversized })].join("\n");

  test("only a literal true reads as oversized, and size alone never fails the item", async () => {
    for (const [v, want] of [[true, true], [false, false], ["yes", false], [undefined, false]] as const) {
      const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
      const out = await gate(s.item, s.ctx(judged(v), { split: split(true, valid) }));
      assert.equal(out.oversized, want, String(v));
      assert.equal(out.ready, true);
      assert.equal(out.split === null, !want);
    }
  });

  test("a valid split is posted once per item text, apart from the readiness comment", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
    await gate(s.item, s.ctx(judged(true, "failed"), { split: split(true, valid) }));
    await gate(s.item, s.ctx(judged(true, "failed"), { split: split(true, valid), readinessSha: "other" }));
    const all = await s.fake.comments(s.id);
    assert.equal(all.filter((b) => b.startsWith("The factory proposes splitting")).length, 1);
    assert.equal(all.filter((b) => b.startsWith("The factory can't start")).length, 2);
    assert.ok(all.every((b) => !b.includes("couldn't be proposed")));
  });

  test("a new split prompt posts one fresh proposal for the same item text (PBI 159)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
    const prompt = () => "Split it briefly.";
    await gate(s.item, s.ctx(judged(true, "failed"), { split: split(true, valid) }));
    await gate(s.item, s.ctx(judged(true, "failed"), { split: { ...split(true, valid), prompt }, readinessSha: "new" }));
    await gate(s.item, s.ctx(judged(true, "failed"), { split: { ...split(true, valid), prompt }, readinessSha: "newer" }));
    const all = await s.fake.comments(s.id);
    assert.equal(all.filter((b) => b.startsWith("The factory proposes splitting")).length, 2);
  });

  test("an invalid split posts nothing and the readiness comment says why", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
    const out = await gate(s.item, s.ctx(judged(true, "failed"), { split: split(true, "no") }));
    assert.deepEqual(out.split, { proposed: false, reason: "the coding model's reply couldn't be read" });
    const all = await s.fake.comments(s.id);
    assert.equal(all.length, 1);
    assert.match(all[0], /a split couldn't be proposed because the coding model's reply couldn't be read/);
  });

  test("a ready item whose split couldn't be proposed stays ready, and one comment says why, once per text (PBI 153)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
    const out = await gate(s.item, s.ctx(judged(true), { split: split(true, "no") }));
    await gate(s.item, s.ctx(judged(true), { split: split(true, "no") }));
    assert.equal(out.ready, true);
    const all = await s.fake.comments(s.id);
    assert.equal(all.length, 1);
    assert.match(all[0], /a split couldn't be proposed because the coding model's reply couldn't be read/);
    assert.doesNotMatch(all[0], /can't start/);
  });

  test("a ready item whose split went unanswered gets no comment, since the next poll asks again (PBI 153)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
    await gate(s.item, s.ctx(judged(true), { split: split(false, "") }));
    assert.deepEqual(await s.fake.comments(s.id), []);
  });

  test("a filed split leaves the item not ready, with no readiness comment, and the proposal says it files the children (PBI 144)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    let n = 0;
    const board: SplitBoard = {
      subIssues: async () => [], findIssues: async () => [], createIssue: async (_r, title) => ({ externalId: String(100 + n), title, url: `u${n++}` }),
      addSubIssue: async () => {}, boardStatus: async () => null, addToBoard: async () => {}, blockedBy: async () => [], addBlockedBy: async () => {},
      removeLabel: async () => {},
    };
    const file = { board, optInLabel: "factory", backlogStatus: "Backlog", criteriaHeading: "Acceptance criteria" };
    const out = await gate(s.item, s.ctx(judged(true, "failed"), { split: { ...split(true, valid), file } }));
    assert.equal(out.ready, false);
    assert.equal(out.filed, true);
    // The filed children, in order, which the poller keeps on the parent (PBI 226) and shows under "Split into" (PBI 227).
    assert.deepEqual(out.children?.map((c) => [c.externalId, c.url]), [["100", "u0"], ["101", "u1"]]);
    const all = await s.fake.comments(s.id);
    assert.equal(all.filter((b) => b.startsWith("The factory can't start")).length, 0);
    assert.match(all.find((b) => b.startsWith("The factory proposes splitting"))!, /files each child as a sub-issue/);
    assert.equal(all.filter((b) => b.startsWith("The factory filed this item's split")).length, 1);
  });

  // The reviewer's two restart traces: a filing stops partway, the process restarts (no `seen`), and the coding model
  // answers a different split. The kept split is what's finished, so no criterion is dropped and the parent leaves.
  const three = JSON.stringify({ children: [
    { title: "Card", body: "b", criteria: [1], needs: [] }, { title: "Bank", body: "b", criteria: [2], needs: [1] },
    { title: "Receipt", body: "b", criteria: [3], needs: [1, 2] },
  ] });
  const two = JSON.stringify({ children: [{ title: "Payments", body: "b", criteria: [1, 2], needs: [] }, { title: "Receipt", body: "b", criteria: [3], needs: [1] }] });
  function restartBoard(fail: Set<string>) {
    const issues: { externalId: string; title: string; url: string; body: string }[] = [];
    const subs: string[] = [];
    const labels = ["factory"];
    const strip = ({ body: _, ...i }: (typeof issues)[number]) => i;
    const board: SplitBoard = {
      subIssues: async () => subs.map((id) => strip(issues.find((i) => i.externalId === id)!)),
      findIssues: async (_r, text) => issues.filter((i) => i.body.includes(text)).map(strip),
      createIssue: async (_r, title, body) => {
        if (fail.delete(`create:${title}`)) throw new Error(`refused ${title}`);
        const i = { externalId: String(100 + issues.length), title, url: `u${issues.length}`, body };
        issues.push(i);
        return strip(i);
      },
      addSubIssue: async (_p, id) => { subs.push(id); }, boardStatus: async () => null, addToBoard: async () => {}, blockedBy: async () => [],
      addBlockedBy: async () => {}, removeLabel: async (_id, l) => { labels.splice(labels.indexOf(l), 1); },
    };
    const kept = new Map<string, SplitChild[]>();
    const splits: GateContext["splits"] = {
      get: async (i) => kept.get(i.externalId) ?? null,
      keep: async (i, children) => { if (!kept.has(i.externalId)) kept.set(i.externalId, children); return kept.get(i.externalId)!; },
    };
    return { issues, subs, labels, splits, file: { board, optInLabel: "factory", backlogStatus: "Backlog", criteriaHeading: "Acceptance criteria" } };
  }

  test("a filing that failed partway is finished after a restart with the split it started, not a new answer (PBI 144)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["card", "bank", "receipt"], repo: "o/r" });
    const b = restartBoard(new Set(["create:Bank"]));
    await assert.rejects(gate(s.item, s.ctx(judged(true, "failed"), { splits: b.splits, split: { ...split(true, three), file: b.file } })), /refused Bank/);
    assert.deepEqual(b.issues.map((i) => i.title), ["Card"]);
    // After the restart the coding model would answer two children. It isn't asked: the kept split is filed.
    let asked = 0;
    const after = { ...split(true, two), agent: async (a: { model: string }) => { asked++; return split(true, two).agent(a); }, file: b.file };
    const out = await gate(s.item, s.ctx(judged(true, "failed"), { splits: b.splits, split: after }));
    assert.equal(asked, 0);
    assert.equal(out.filed, true);
    assert.deepEqual(b.issues.map((i) => i.title), ["Card", "Bank", "Receipt"]);
    assert.deepEqual(b.subs, ["100", "101", "102"]);
    assert.deepEqual(b.labels, []);
  });

  test("a filing that failed partway is finished even when the next judge says not oversized or isn't asked (PBI 144)", async () => {
    for (const next of ["not oversized", "engine rule"] as const) {
      const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["card", "bank", "receipt"], repo: "o/r" });
      const b = restartBoard(new Set(["create:Bank"]));
      await assert.rejects(gate(s.item, s.ctx(judged(true, "failed"), { splits: b.splits, split: { ...split(true, three), file: b.file } })), /refused Bank/);
      assert.deepEqual(b.issues.map((i) => i.title), ["Card"], next);
      const extra = next === "engine rule" ? { dodExists: false } : {};
      const out = await gate(s.item, s.ctx(judged(false, "passed"), { ...extra, splits: b.splits, split: { ...split(true, two), file: b.file } }));
      assert.equal(out.ready, false, next);
      assert.equal(out.filed, true, next);
      assert.deepEqual(b.issues.map((i) => i.title), ["Card", "Bank", "Receipt"], next);
      assert.deepEqual(b.subs, ["100", "101", "102"], next);
      assert.deepEqual(b.labels, [], next);
    }
  });

  test("a filing whose link comment failed is finished after a restart, not taken for a split by hand (PBI 144)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["card", "bank", "receipt"], repo: "o/r" });
    const b = restartBoard(new Set());
    const refusing = { ...s.fake.adapter, comment: async (id: string, body: string, key: string) => {
      if (key.startsWith("split-filed:")) throw new Error("comment refused");
      return s.fake.adapter.comment(id, body, key);
    } };
    await assert.rejects(gate(s.item, s.ctx(judged(true, "failed"), { adapter: refusing, splits: b.splits, split: { ...split(true, three), file: b.file } })), /comment refused/);
    assert.deepEqual(b.subs, ["100", "101", "102"]);
    const out = await gate(s.item, s.ctx(judged(true, "failed"), { splits: b.splits, split: { ...split(true, two), file: b.file } }));
    assert.equal(out.filed, true);
    assert.equal(b.issues.length, 3);
    assert.deepEqual(b.labels, []);
    const filed = (await s.fake.comments(s.id)).find((c) => c.startsWith("The factory filed this item's split"))!;
    assert.match(filed, /Card[\s\S]*Bank[\s\S]*Receipt/);
  });

  test("a saved split is proposed once, whatever split prompt is set later (PBI 159)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["card", "bank", "receipt"], repo: "o/r" });
    const b = restartBoard(new Set(["create:Bank"]));
    await assert.rejects(gate(s.item, s.ctx(judged(true, "failed"), { splits: b.splits, split: { ...split(true, three), file: b.file } })), /refused Bank/);
    const prompt = () => "Split it briefly.";
    await assert.rejects(gate(s.item, s.ctx(judged(true, "failed"), {
      splits: b.splits, split: { ...split(true, two), prompt, file: { ...b.file, board: { ...b.file.board, createIssue: async () => { throw new Error("refused"); } } } },
      readinessSha: "new",
    })), /refused/);
    const out = await gate(s.item, s.ctx(judged(true, "failed"), { splits: b.splits, split: { ...split(true, two), prompt, file: b.file }, readinessSha: "newer" }));
    assert.equal(out.filed, true);
    const all = await s.fake.comments(s.id);
    assert.equal(all.filter((c) => c.startsWith("The factory proposes splitting")).length, 1);
  });

  test("a parent already split another way gets a proposal that files nothing, and no child is filed (PBI 144)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    let created = 0;
    const board: SplitBoard = {
      subIssues: async () => [{ externalId: "50", title: "by hand", url: "u50" }], findIssues: async () => [],
      createIssue: async (_r, title) => ({ externalId: String(100 + created++), title, url: "u" }),
      addSubIssue: async () => {}, boardStatus: async () => null, addToBoard: async () => {}, blockedBy: async () => [], addBlockedBy: async () => {},
      removeLabel: async () => {},
    };
    const file = { board, optInLabel: "factory", backlogStatus: "Backlog", criteriaHeading: "Acceptance criteria" };
    const out = await gate(s.item, s.ctx(judged(true, "failed"), { split: { ...split(true, valid), file } }));
    assert.equal(out.filed, undefined);
    assert.equal(created, 0);
    const proposal = (await s.fake.comments(s.id)).find((b) => b.startsWith("The factory proposes splitting"))!;
    assert.doesNotMatch(proposal, /files each child/);
    assert.match(proposal, /hasn't changed or created any item/);
  });
});

describe("gate's readiness checks (PBI 132)", () => {
  const spend = { model: "claude-haiku-4-5", effort: "low" as const, tokensIn: 1200, tokensOut: 80, costUsd: 0.0031 };
  const at = new Date("2026-11-09T10:15:00Z");

  async function recorded(judge: GateContext["judge"]) {
    const s = await setup("- [ ] Has a title\n");
    const checks: unknown[] = [];
    const run = gate(s.item, s.ctx("", { judge, now: () => at, recordCheck: async (i, c) => { checks.push({ id: i.externalId, ...c }); } }));
    return { s, checks, run };
  }

  test("records the judge call's spend and start time against the item, whatever its verdict", async () => {
    for (const [reply, outcome] of [[passAll(1), "passed"], ["I am not sure", "unreadable"]] as const) {
      const { s, checks, run } = await recorded(async (_i, _d, spent) => { spent?.(spend); return reply; });
      await run;
      assert.deepEqual(checks, [{ id: s.item.externalId, ...spend, kind: "judge", ranAt: at, verdict: { outcome } }]);
    }
  });

  test("records a failed judge call's spend, then lets the failure through", async () => {
    const { checks, run } = await recorded(async (_i, _d, spent) => { spent?.(spend); throw new Error("readiness judge failed: usage limit"); });
    await assert.rejects(run, /usage limit/);
    assert.equal(checks.length, 1);
  });

  test("records nothing when an engine rule fails and the judge is never asked", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: [] });
    const checks: unknown[] = [];
    await gate(s.item, s.ctx(passAll(1), { recordCheck: async (_i, c) => { checks.push(c); } }));
    assert.deepEqual(checks, []);
  });

  const oversized = [JSON.stringify({ index: 1, status: "passed", reason: "ok" }), JSON.stringify({ flags: [], oversized: true })].join("\n");
  const children = JSON.stringify({ children: [{ title: "A", body: "b", criteria: [1], needs: [] }, { title: "B", body: "b", criteria: [2], needs: [1] }] });
  const splitDeps = (agent: SplitDeps["agent"]): SplitDeps => ({ sop: { models: { coding: "claude-opus-5-5" } }, agent, seen: new Map(), effort: async () => "high" as const });
  const coded = (ok: boolean) => async (a: AgentArgs): Promise<AgentResult> =>
    ({ ok, text: children, costUsd: 0.21, tokensIn: 4000, tokensOut: 600, model: a.model, limit: null, usage: null, transcript: "" });

  test("records the split proposal's call as a split check, answered or failed, and a cached split as nothing", async () => {
    for (const ok of [true, false]) {
      const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
      const checks: ReadinessCheck[] = [];
      const split = splitDeps(coded(ok));
      const ctx = s.ctx(oversized, { judge: async (_i, _d, spent) => { spent?.(spend); return oversized; }, split, now: () => at,
        recordCheck: async (_i, c) => { checks.push(c); } });
      await gate(s.item, ctx);
      assert.deepEqual(checks, [
        { ...spend, kind: "judge", ranAt: at, verdict: { outcome: "passed" } },
        { model: "claude-opus-5-5", effort: "high", tokensIn: 4000, tokensOut: 600, costUsd: 0.21, kind: "split", ranAt: at },
      ], String(ok));
      checks.length = 0;
      await gate(s.item, ctx);
      // An answered split is cached by item text, so the re-gate asks the coding model nothing and records no split.
      assert.deepEqual(checks.map((c) => c.kind), ok ? ["judge"] : ["judge", "split"], String(ok));
    }
  });

  test("records a split run that threw as a split check of nothing", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"] });
    const checks: ReadinessCheck[] = [];
    await gate(s.item, s.ctx(oversized, { split: splitDeps(async () => { throw new Error("never started"); }), now: () => at,
      recordCheck: async (_i, c) => { checks.push(c); } }));
    assert.deepEqual(checks, [{ model: "claude-opus-5-5", effort: "high", tokensIn: 0, tokensOut: 0, costUsd: 0, kind: "split", ranAt: at }]);
  });

  test("a check that can't be recorded is logged, and the judge's reply or error still comes out", async () => {
    const lines: string[] = [];
    const broken = { recordCheck: async () => { throw new Error("database unavailable"); }, log: (l: string) => { lines.push(l); } };
    const s = await setup("- [ ] Has a title\n");
    const out = await gate(s.item, s.ctx("", { ...broken, judge: async (_i, _d, spent) => { spent?.(spend); return passAll(1); } }));
    assert.equal(out.ready, true);
    const failed = gate(s.item, s.ctx("", { ...broken, judge: async (_i, _d, spent) => { spent?.(spend); throw new Error("readiness judge failed: usage limit until 1"); } }));
    await assert.rejects(failed, /usage limit/);
    assert.equal(lines.length, 2);
    for (const l of lines) assert.match(l, /couldn't record the judge call's cost .*database unavailable/);
  });
});

describe("gate: split children against dor.md (PBI 264)", () => {
  const answer = (text: string) => ({ ok: true, text, costUsd: 0, tokensIn: 0, tokensOut: 0, model: "c", limit: null, usage: null, transcript: "" });
  const two = JSON.stringify({ children: [{ title: "A", body: "a", criteria: [1], needs: [] }, { title: "B", body: "b", criteria: [2], needs: [1] }] });
  const verdicts = (d: Policy, fail: boolean, oversized = false, flags: string[] = []) =>
    [...d.criteria.map((c) => JSON.stringify({ index: c.index, status: fail ? "failed" : "passed", reason: fail ? "No title" : "ok" })), JSON.stringify({ flags, oversized })].join("\n");
  function board(bodies: Map<string, string>, authorship = { openedByApp: true, editedByOthers: false, editedByApp: false }) {
    const created: string[] = [];
    const b: SplitBoard = {
      subIssues: async () => [], findIssues: async () => [],
      createIssue: async (_r, title) => { created.push(title); return { externalId: String(100 + created.length), title, url: "u" }; },
      addSubIssue: async () => {}, boardStatus: async () => null, addToBoard: async () => {}, blockedBy: async () => [], addBlockedBy: async () => {},
      removeLabel: async () => {}, authorship: async () => authorship,
      editBody: async (id, body) => { bodies.set(id, body); },
    };
    return { created, file: { board: b, optInLabel: "factory", backlogStatus: "Backlog", criteriaHeading: "Acceptance criteria" } };
  }

  test("a proposed child that fails is rewritten once; one still failing files nothing, and the proposal names it", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    const prompts: string[] = [];
    const agent = async (a: AgentArgs) => { prompts.push(a.prompt); return answer(a.prompt.startsWith("Rewrite") ? '{"body":"b again"}' : two); };
    const b = board(new Map());
    const out = await gate(s.item, s.ctx("", {
      split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent, file: b.file },
      judge: async (i, d) => verdicts(d, i.title === "B", i.title !== "A" && i.title !== "B"),
    }));
    assert.equal(prompts.filter((p) => p.startsWith("Rewrite")).length, 1);
    assert.match(prompts.find((p) => p.startsWith("Rewrite"))!, /"title": "B"[\s\S]*No title/);
    assert.deepEqual(b.created, []);
    assert.equal(out.filed, undefined);
    const proposal = (await s.fake.comments(s.id)).find((c) => c.startsWith("The factory proposes splitting"))!;
    assert.match(proposal, /### 2\. B[\s\S]*fails the team's Definition of Ready[\s\S]*- Has a title\n  No title/);
    assert.doesNotMatch(proposal.split("### 2.")[0], /Has a title/);
  });

  test("a proposed child flagged for something only the owner can do isn't rewritten, and the proposal says what to do", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    let rewrites = 0;
    const agent = async (a: AgentArgs) => { if (a.prompt.startsWith("Rewrite")) rewrites++; return answer(two); };
    const b = board(new Map());
    await gate(s.item, s.ctx("", {
      split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent, file: b.file },
      judge: async (i, d) => verdicts(d, false, i.title !== "A" && i.title !== "B", i.title === "B" ? ["asks for a new credential"] : []),
    }));
    assert.equal(rewrites, 0);
    assert.deepEqual(b.created, []);
    assert.match((await s.fake.comments(s.id)).find((c) => c.startsWith("The factory proposes splitting"))!, /### 2\. B[\s\S]*The owner has to grant/);
  });

  test("a filed child that fails a line is rewritten once, keeping its criteria section, and gated again", async () => {
    const parent = { sourceId: "s", externalId: "9", title: "P", body: "", acceptanceCriteria: ["one"], labels: [], status: "", rank: 1, repo: "o/r", fields: {}, closed: false, updatedAt: "t" };
    const body = childBody(parent, { title: "A", body: "a", criteria: [1], needs: [] }, 1, "Acceptance criteria");
    const s = await setup("- [ ] Has a title\n", { title: "A", body, acceptanceCriteria: ["one"], repo: "o/r" });
    const bodies = new Map<string, string>();
    const b = board(bodies);
    const agent = async () => answer('{"body":"a, now titled\\n\\n## Acceptance criteria\\n\\n- reworded"}');
    const out = await gate(s.item, s.ctx("", {
      split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent, file: b.file },
      judge: async (i, d) => verdicts(d, !i.body.startsWith("a, now titled")),
    }));
    const edited = bodies.get(s.id)!;
    assert.ok(edited.startsWith("a, now titled\n\n## Acceptance criteria\n\n- one\n"));
    assert.ok(edited.endsWith(body.slice(body.indexOf("## Acceptance criteria"))));
    assert.equal(out.ready, true);
    assert.equal(out.item?.body, edited);
  });

  test("a filed child the board says someone else edited, or that has a flag, is only commented on", async () => {
    const parent = { sourceId: "s", externalId: "9", title: "P", body: "", acceptanceCriteria: ["one"], labels: [], status: "", rank: 1, repo: "o/r", fields: {}, closed: false, updatedAt: "t" };
    const body = childBody(parent, { title: "A", body: "a", criteria: [1], needs: [] }, 1, "Acceptance criteria");
    for (const [who, flags] of [[{ openedByApp: true, editedByOthers: true, editedByApp: false }, []], [undefined, ["asks for a key"]]] as const) {
      const s = await setup("- [ ] Has a title\n", { title: "A", body, acceptanceCriteria: ["one"], repo: "o/r" });
      const bodies = new Map<string, string>();
      let asked = 0;
      const out = await gate(s.item, s.ctx("", {
        split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent: async () => { asked++; return answer('{"body":"x"}'); }, file: board(bodies, who).file },
        judge: async (_i, d) => verdicts(d, true, false, [...flags]),
      }));
      assert.equal(asked, 0);
      assert.equal(bodies.size, 0);
      assert.equal(out.ready, false);
      assert.match((await s.fake.comments(s.id))[0], /No title/);
    }
  });

  // PBI 444: a proposed child's rules section is held to main as an item's is, but nobody can approve a child before
  // it's filed, so its wait for the owner's approval never stops the split.
  const SPEC6 = `<section id="sop">\n<h2><span class="n">06</span>SOP</h2>\n<p>A lease lasts ten minutes.</p>\n</section>`;
  const mainRules = async (path: string) => (path === SPEC_PATH ? SPEC6 : null);
  const withRules = (before: string) => JSON.stringify({ children: [
    { title: "A", body: "a", criteria: [1], needs: [] },
    { title: "B", body: `b\n\n## Changes the factory's rules\n\n### Spec §6\n**Before**\n> ${before}\n\n**After**\n> A lease lasts five minutes.\n`, criteria: [2], needs: [1] },
  ] });
  const ruleJudge = async (i: FactoryItem, d: Policy) => {
    const lines = verdicts(d, false, i.title !== "A" && i.title !== "B").split("\n");
    const last = { ...JSON.parse(lines.at(-1)!), rules: i.title === "B" ? ["§6"] : [] };
    return [...lines.slice(0, -1), JSON.stringify(last)].join("\n");
  };

  test("a proposed child whose rules section holds against main doesn't stop the split, and isn't rewritten (PBI 444)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    let rewrites = 0;
    const agent = async (a: AgentArgs) => { if (a.prompt.startsWith("Rewrite")) rewrites++; return answer(withRules("A lease lasts ten minutes.")); };
    const b = board(new Map());
    const out = await gate(s.item, s.ctx("", { split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent, file: b.file }, judge: ruleJudge, factoryRules: mainRules }));
    assert.equal(rewrites, 0);
    assert.deepEqual(b.created, ["A", "B"]);
    assert.equal(out.filed, true);
    assert.doesNotMatch((await s.fake.comments(s.id)).find((c) => c.startsWith("The factory proposes splitting"))!, /waits for the owner|Definition of Ready/);
  });

  test("a proposed child whose Before isn't on main stops the split, and the proposal names its section (PBI 444)", async () => {
    const s = await setup("- [ ] Has a title\n", { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    const agent = async () => answer(withRules("A lease lasts eight minutes."));
    const b = board(new Map());
    const out = await gate(s.item, s.ctx("", { split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent, file: b.file }, judge: ruleJudge, factoryRules: mainRules }));
    assert.deepEqual(b.created, []);
    assert.equal(out.filed, undefined);
    const proposal = (await s.fake.comments(s.id)).find((c) => c.startsWith("The factory proposes splitting"))!;
    assert.match(proposal.split("### 2.")[1], /Before quoted for spec section §6 doesn't match main word for word/);
    assert.doesNotMatch(proposal.split("### 2.")[0], /§6/);
  });

  test("a permission the App lacks fails the item as an engine rule, and the comment says what the owner has to do", async () => {
    const s = await setup("- [ ] Has a title\n");
    const out = await gate(s.item, s.ctx(passAll(1), { missingPermissions: ["issues: write"] }));
    assert.equal(out.ready, false);
    assert.deepEqual(s.judged, []);
    assert.match((await s.fake.comments(s.id))[0], /The owner has to grant the factory's App the "issues: write" permission/);
  });
});

describe("gate's check verdicts (PBI 348)", () => {
  const spend = { model: "claude-haiku-4-5", effort: "low" as const, tokensIn: 1200, tokensOut: 80, costUsd: 0.0031 };
  const dorText = "- [ ] Has a title\n- [ ] Names its spec section\n";

  async function checksOf(reply: string | Error) {
    const s = await setup(dorText);
    const checks: ReadinessCheck[] = [];
    const run = gate(s.item, s.ctx("", {
      judge: async (_i, _d, spent) => { spent?.(spend); if (reply instanceof Error) throw reply; return reply; },
      recordCheck: async (_i, c) => { checks.push(c); },
    }));
    return { checks, run };
  }

  test("a call that passed every line and raised no flag records Passed", async () => {
    const { checks, run } = await checksOf(passAll(2));
    await run;
    assert.deepEqual(checks.map((c) => c.verdict), [{ outcome: "passed" }]);
  });

  test("a call that failed a line records each failed line with the judge's reason, and each flag", async () => {
    const reply = [
      JSON.stringify({ index: 1, status: "passed", reason: "ok" }),
      JSON.stringify({ index: 2, status: "failed", reason: "No spec section named." }),
      JSON.stringify({ flags: ["changes the CI workflow"] }),
    ].join("\n");
    const { checks, run } = await checksOf(reply);
    await run;
    assert.deepEqual(checks.map((c) => c.verdict), [{
      outcome: "failed", lines: [{ criterion: "Names its spec section", reason: "No spec section named." }], flags: ["changes the CI workflow"],
    }]);
  });

  test("a call that passed every line but raised a flag records Failed with the flag", async () => {
    const { checks, run } = await checksOf(passAll(2, ["asks for a password"]));
    await run;
    assert.deepEqual(checks.map((c) => c.verdict), [{ outcome: "failed", lines: [], flags: ["asks for a password"] }]);
  });

  test("a reply the gate couldn't read records unreadable, and a call that threw records an error", async () => {
    const unreadable = await checksOf("I can't say.");
    await unreadable.run;
    assert.deepEqual(unreadable.checks.map((c) => c.verdict), [{ outcome: "unreadable" }]);
    const threw = await checksOf(new Error("API Error: 529"));
    await assert.rejects(threw.run, /529/);
    assert.deepEqual(threw.checks.map((c) => c.verdict), [{ outcome: "error" }]);
  });

  test("a judge call on a proposed child names the child; the parent's own call and the split proposal don't", async () => {
    const s = await setup(dorText, { acceptanceCriteria: ["one", "two"], repo: "o/r" });
    const checks: ReadinessCheck[] = [];
    const oversized = [JSON.stringify({ index: 1, status: "passed", reason: "ok" }), JSON.stringify({ index: 2, status: "passed", reason: "ok" }),
      JSON.stringify({ flags: [], oversized: true })].join("\n");
    const children = JSON.stringify({ children: [{ title: "A", body: "a", criteria: [1], needs: [] }, { title: "B", body: "b", criteria: [2], needs: [1] }] });
    const agent = async (a: AgentArgs): Promise<AgentResult> =>
      ({ ok: true, text: children, costUsd: 0, tokensIn: 0, tokensOut: 0, model: a.model, limit: null, usage: null, transcript: "" });
    const b: SplitBoard = {
      subIssues: async () => [], findIssues: async () => [],
      createIssue: async (_r, title) => ({ externalId: title, title, url: "u" }),
      addSubIssue: async () => {}, boardStatus: async () => null, addToBoard: async () => {}, blockedBy: async () => [], addBlockedBy: async () => {},
      removeLabel: async () => {},
    };
    await gate(s.item, s.ctx(oversized, {
      judge: async (i, d, spent) => { spent?.(spend); return i.externalId === s.item.externalId ? oversized : passAll(d.criteria.length); },
      split: { sop: { models: { coding: "c" } }, effort: async () => "medium" as const, agent, seen: new Map(), file: { board: b, optInLabel: "factory", backlogStatus: "Backlog", criteriaHeading: "Acceptance criteria" } },
      recordCheck: async (_i, c) => { checks.push(c); },
    }));
    assert.deepEqual(checks.map((c) => [c.kind, c.child, c.verdict?.outcome]), [
      ["judge", undefined, "passed"], ["split", undefined, undefined], ["judge", "A", "passed"], ["judge", "B", "passed"],
    ]);
  });
});

describe("gate on an item's rule changes (PBI 395)", () => {
  const DOR = "- [ ] Has a title\n- [ ] An item that changes the factory's own rules names the spec section it changes\n";
  const SPEC = `<section id="sop">\n<h2><span class="n">06</span>SOP</h2>\n<p>A lease lasts ten minutes.</p>\n</section>`;
  const files: Record<string, string> = { [SPEC_PATH]: SPEC };
  const factoryRules = async (path: string) => files[path] ?? null;
  const body = (before: string, after = "A lease lasts five minutes.") =>
    `Lead.\n\n## Changes the factory's rules\n\n### Spec §6\n**Before**\n> ${before}\n\n**After**\n> ${after}\n`;
  const reply = (rules: string[], fail?: { index: number; reason: string }) => [
    ...[1, 2].map((index) => JSON.stringify(fail?.index === index ? { index, status: "failed", reason: fail.reason } : { index, status: "passed", reason: "ok" })),
    JSON.stringify({ flags: [], rules }),
  ].join("\n");

  test("a section that covers what the judge finds, its Before matching main, waits for the owner's approval", async () => {
    const s = await setup(DOR, { body: body("A lease lasts ten minutes.") });
    const out = await gate(s.item, s.ctx(reply(["§6"]), { factoryRules }));
    assert.equal(out.ready, false);
    assert.equal(out.results.find((r) => r.index === 2)?.status, "passed");
    const waiting = out.results.find((r) => r.criterion === APPROVAL_CRITERION);
    assert.match(waiting?.reason ?? "", /waits for the owner to approve its change to spec section §6/);
    assert.deepEqual(out.ruleChanges?.map((c) => c.problem ?? null), [null]);
    const [comment] = await s.fake.comments(s.id);
    assert.match(comment, /can't start this item/);
    assert.match(comment, /spec section §6/);
  });

  test("the owner's approval of the same section lets it through, and its comment key says so", async () => {
    const s = await setup(DOR, { body: body("A lease lasts ten minutes.") });
    const hash = ruleChangesHash(parseRuleChanges(s.item.body));
    assert.equal((await gate(s.item, s.ctx(reply(["§6"]), { factoryRules, ruleApproval: hash }))).ready, true);
    const edited = { ...s.item, body: body("A lease lasts ten minutes.", "A lease lasts three minutes.") };
    assert.equal((await gate(edited, s.ctx(reply(["§6"]), { factoryRules, ruleApproval: hash }))).ready, false);
    const out = await gate(s.item, s.ctx(reply(["§6"], { index: 1, reason: "No title." }), { factoryRules, ruleApproval: hash }));
    assert.equal(out.ready, false);
    assert.ok(!out.results.some((r) => r.criterion === APPROVAL_CRITERION));
    // The waiting comment and this one share the item's updatedAt and the readiness sha, and the approval keeps them apart.
    assert.ok((await s.fake.comments(s.id)).some((c) => c.includes("No title.")));
  });

  test("a Before that's off fails the item, names its section and asks for no approval", async () => {
    const s = await setup(DOR, { body: body("A lease lasts eight minutes.") });
    const out = await gate(s.item, s.ctx(reply(["§6"]), { factoryRules }));
    assert.equal(out.ready, false);
    assert.ok(out.results.some((r) => r.status === "failed" && /Before quoted for spec section §6 doesn't match main/.test(r.reason)));
    assert.ok(!out.results.some((r) => r.criterion === APPROVAL_CRITERION));
  });

  test("a rule the judge finds that the section misses fails the rules line, naming the section to cover", async () => {
    for (const b of ["Lead.\n", body("A lease lasts ten minutes.")]) {
      const s = await setup(DOR, { body: b });
      const out = await gate(s.item, s.ctx(reply(["§5", "§6"], { index: 2, reason: "It changes the rules." }), { factoryRules }));
      const line = out.results.find((r) => r.index === 2)!;
      assert.equal(line.status, "failed");
      assert.match(line.reason, /^It changes the rules\. .*spec section §5/);
      assert.ok(!out.results.some((r) => r.criterion === APPROVAL_CRITERION));
    }
  });

  test("an uncovered rule fails even when the judge passed the rules line, and with no rules line in dor.md it's its own verdict", async () => {
    const s = await setup(DOR, { body: "Lead.\n" });
    const out = await gate(s.item, s.ctx(reply(["§6"]), { factoryRules }));
    assert.equal(out.results.find((r) => r.index === 2)?.status, "failed");
    const t = await setup("- [ ] Has a title\n", { body: "Lead.\n" });
    const other = await gate(t.item, t.ctx([JSON.stringify({ index: 1, status: "passed", reason: "ok" }), JSON.stringify({ flags: [], rules: ["§6"] })].join("\n"), { factoryRules }));
    assert.ok(other.results.some((r) => r.index === 0 && r.status === "failed" && r.reason.includes("spec section §6")));
  });

  test("PBI 414: with every entry on main and every judged rule covered, the engine passes the rules line the judge failed", async () => {
    const s = await setup(DOR, { body: body("A lease lasts ten minutes.") });
    const out = await gate(s.item, s.ctx(reply(["§6"], { index: 2, reason: "The owner hasn't approved this change yet." }), { factoryRules }));
    const line = out.results.find((r) => r.index === 2)!;
    assert.equal(line.status, "passed");
    assert.match(line.reason, /engine held each entry's Before to main/);
    assert.match(line.reason, /covers every rule the judge named/);
    assert.ok(!line.reason.includes("approved"));
    assert.ok(out.results.some((r) => r.criterion === APPROVAL_CRITERION));
    const [comment] = await s.fake.comments(s.id);
    assert.match(comment.split("\n")[0], /It passed every readiness check, and it changes the factory's own rules/);
    const hash = ruleChangesHash(parseRuleChanges(s.item.body));
    const approved = await gate(s.item, s.ctx(reply(["§6"], { index: 2, reason: "Not approved." }), { factoryRules, ruleApproval: hash }));
    assert.equal(approved.ready, true);
  });

  test("PBI 414: an unreadable judge reply leaves the rules line failed as unreadable, even with a valid section", async () => {
    const s = await setup(DOR, { body: body("A lease lasts ten minutes.") });
    const out = await gate(s.item, s.ctx("garbage", { factoryRules }));
    assert.equal(out.ready, false);
    assert.deepEqual([out.results.find((r) => r.index === 2)?.status, out.results.find((r) => r.index === 2)?.reason], ["failed", "readiness check output unreadable"]);
    assert.ok(!out.results.some((r) => r.criterion === APPROVAL_CRITERION));
  });

  test("PBI 414: an entry that's off leaves the judge's verdict on the rules line standing", async () => {
    for (const b of [body("A lease lasts eight minutes."), "Lead.\n\n## Changes the factory's rules\n\n### Spec §6\n**Before**\n> A lease lasts ten minutes.\n"]) {
      const s = await setup(DOR, { body: b });
      const failed = await gate(s.item, s.ctx(reply(["§6"], { index: 2, reason: "Not approved." }), { factoryRules }));
      assert.deepEqual([failed.results.find((r) => r.index === 2)?.status, failed.results.find((r) => r.index === 2)?.reason], ["failed", "Not approved."]);
      const passed = await gate(s.item, s.ctx(reply(["§6"]), { factoryRules }));
      assert.deepEqual([passed.results.find((r) => r.index === 2)?.status, passed.results.find((r) => r.index === 2)?.reason], ["passed", "ok"]);
    }
  });

  test("PBI 414: an item with no section keeps the judge's verdict on the rules line when it names no rule", async () => {
    const s = await setup(DOR, { body: "Lead.\n" });
    const out = await gate(s.item, s.ctx(reply([], { index: 2, reason: "Reads like a rule change." }), { factoryRules }));
    assert.deepEqual([out.results.find((r) => r.index === 2)?.status, out.results.find((r) => r.index === 2)?.reason], ["failed", "Reads like a rule change."]);
  });

  test("an item that changes no rule and has no section is gated as before", async () => {
    const s = await setup(DOR, { body: "Lead.\n" });
    const out = await gate(s.item, s.ctx(reply([]), { factoryRules }));
    assert.equal(out.ready, true);
    assert.deepEqual(out.ruleChanges, []);
  });
});

describe("gate: a rewrite proposed for an item a person wrote (PBI 439)", () => {
  const DOR = "- [ ] Every acceptance criterion can be tested\n- [ ] The item names the screen it changes\n";
  const fails = (index: number, reason: string) =>
    [1, 2].map((i) => JSON.stringify({ index: i, status: i === index ? "failed" : "passed", reason: i === index ? reason : "ok" })).join("\n");
  const reply = (lines: string, flags: string[] = []) => `${lines}\n${JSON.stringify({ flags })}`;
  const coder = (text: string) => {
    const asked: AgentArgs[] = [];
    const deps: SplitDeps = {
      sop: { models: { coding: "c" } } as never, effort: async () => "medium",
      agent: async (a: AgentArgs): Promise<AgentResult> => {
        asked.push(a);
        // Only the reply is read here: no check is recorded, so the run's spend is left out.
        return { ok: true, text, model: a.model } as unknown as AgentResult;
      },
    };
    return { asked, deps };
  };
  const store = (asked: "standing" | "spent" | null = null) => {
    const kept: (string | null)[] = [];
    return { kept, rewrites: { fresh: true, asked: async () => asked, keep: async (_i: FactoryItem, body: string | null) => { kept.push(body); } } };
  };
  const item = { body: "Make checkout faster.\n\n## Acceptance criteria\n\n- Loads the card\n- Paying takes one click\n", acceptanceCriteria: ["Loads the card", "Paying takes one click"] };

  test("an item failing only dor.md lines gets one proposal, kept and not applied, and the comment says so", async () => {
    const s = await setup(DOR, item);
    const c = coder(JSON.stringify({ body: "Make the checkout page faster." }));
    const st = store();
    const out = await gate(s.item, s.ctx(reply(fails(2, "No screen is named")), { split: c.deps, rewrites: st.rewrites }));
    assert.equal(out.ready, false);
    assert.equal(out.proposed, true);
    assert.equal(c.asked.length, 1);
    assert.ok(c.asked[0].prompt.startsWith("Rewrite this item's body"));
    assert.ok(!c.asked[0].prompt.includes("- Loads the card"), "the criteria section went to the coding model");
    assert.equal(st.kept[0], "Make the checkout page faster.\n\n## Acceptance criteria\n\n- Loads the card\n- Paying takes one click\n");
    assert.equal((await s.fake.adapter.getItem(s.id))!.body, item.body);
    const [comment] = await s.fake.comments(s.id);
    assert.match(comment, /No screen is named/);
    assert.match(comment, /proposed a rewrite .*item's page/);
  });

  test("a text asked about already asks nothing; a standing proposal is still named in the comment", async () => {
    for (const asked of ["standing", "spent"] as const) {
      const s = await setup(DOR, item);
      const c = coder(JSON.stringify({ body: "x" }));
      const out = await gate(s.item, s.ctx(reply(fails(2, "No screen is named")), { split: c.deps, rewrites: store(asked).rewrites }));
      assert.equal(c.asked.length, 0);
      assert.equal(out.proposed ?? false, asked === "standing");
    }
  });

  test("a text the check judged before asks nothing, as after a policy change", async () => {
    const s = await setup(DOR, item);
    const c = coder(JSON.stringify({ body: "x" }));
    const out = await gate(s.item, s.ctx(reply(fails(2, "No screen is named")), { split: c.deps, rewrites: { ...store().rewrites, fresh: false } }));
    assert.equal(c.asked.length, 0);
    assert.equal(out.proposed, undefined);
  });

  test("a reply with no body keeps the attempt and proposes nothing", async () => {
    const s = await setup(DOR, item);
    const st = store();
    const out = await gate(s.item, s.ctx(reply(fails(2, "No screen is named")), { split: coder("I can't.").deps, rewrites: st.rewrites }));
    assert.equal(out.proposed, undefined);
    assert.deepEqual(st.kept, [null]);
    assert.doesNotMatch((await s.fake.comments(s.id))[0], /proposed a rewrite/);
  });

  test("a flag, an engine rule or a split's child gets no proposal", async () => {
    const cases: [Partial<FactoryItem>, string, Partial<GateContext>][] = [
      [item, reply(fails(2, "No screen is named"), ["asks for a new credential"]), {}],
      [item, reply(fails(2, "No screen is named")), { missingPermissions: ["issues: write"] }],
      [{ ...item, body: `${item.body}\n<!-- factory-split-0123456789abcdef-1 -->` }, reply(fails(2, "No screen is named")), {}],
    ];
    for (const [it, judge, extra] of cases) {
      const s = await setup(DOR, it);
      const c = coder(JSON.stringify({ body: "x" }));
      const out = await gate(s.item, { ...s.ctx(judge, { split: c.deps, rewrites: store().rewrites }), ...extra,
        judge: async (i: FactoryItem, d: Policy) => (i.body.includes("factory-split-") && !it.body!.includes("factory-split-") ? passAll(d.criteria.length) : judge) });
      assert.equal(c.asked.length, 0, judge);
      assert.equal(out.proposed, undefined);
    }
  });
});
