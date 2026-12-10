import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { backlogContract } from "./contract.ts";
import { fakeBacklog, fakeRepoHost } from "./fake.ts";

backlogContract("fake", async () => fakeBacklog());

describe("fake backlog cursor", () => {
  test("a second listEligible from the returned cursor sees only items changed since", async () => {
    const t = fakeBacklog();
    const a = await t.seed({});
    const first = await t.adapter.listEligible(null);
    assert.deepEqual(first.items.map((i) => i.externalId), [a]);
    assert.deepEqual((await t.adapter.listEligible(first.cursor)).items, []);
    await t.adapter.setStatus(a, "Ready");
    assert.deepEqual((await t.adapter.listEligible(first.cursor)).items.map((i) => i.status), ["Ready"]);
  });
});

describe("fake backlog isolation", () => {
  test("items share no state with the caller's input, with each other, or with what getItem returns", async () => {
    const t = fakeBacklog();
    const labels = ["factory"];
    const a = await t.seed({ labels });
    const b = await t.seed({ labels });
    await t.adapter.claim(a);
    assert.deepEqual(labels, ["factory"]);
    assert.deepEqual((await t.adapter.getItem(b))?.labels, ["factory"]);
    const read = await t.adapter.getItem(a);
    assert.ok(read);
    read.fields.x = "leak";
    read.acceptanceCriteria.push("leak");
    const again = await t.adapter.getItem(a);
    assert.deepEqual(again?.fields, {});
    assert.deepEqual(again?.acceptanceCriteria, ["it works"]);
  });

  test("an auto id never reuses an id a test seeded explicitly", async () => {
    const t = fakeBacklog();
    const explicit = await t.seed({ externalId: "2", title: "explicit" });
    const auto = await t.seed({});
    assert.notEqual(auto, explicit);
    assert.equal((await t.adapter.getItem(explicit))?.title, "explicit");
    assert.equal((await t.adapter.listEligible(null)).items.length, 2);
  });
});

describe("fakeRepoHost", () => {
  test("diffLines refuses a commit the PR's branch doesn't hold, naming it and saying the repo host doesn't have it (PBI 727)", async () => {
    const host = fakeRepoHost();
    host.prs.push({ number: 57, repo: "o/r", branch: "b", base: "main", title: "t", body: "", headSha: "c2", open: true, merged: false,
      mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [] });
    host.branches.set("o/r@b", ["c1", "c2"]);
    host.diffs.set("o/r#57@c2", [{ path: "a.ts", from: 1, to: 3 }]);
    assert.deepEqual(await host.diffLines("o/r", 57, "c2"), [{ path: "a.ts", from: 1, to: 3 }]);
    await assert.rejects(host.diffLines("o/r", 57, "c0ffee1"), (e: Error) => {
      assert.match(e.message, /c0ffee1/);
      assert.match(e.message, /repo host doesn't have/);
      return true;
    });
  });

  test("openReviewComments returns comments from unresolved threads only", async () => {
    const host = fakeRepoHost();
    const comment = { path: "a.ts", line: 1, author: "owner", body: "fix" };
    host.reviewComments.set("octo/repo#1", [
      { ...comment, threadId: "open" },
      { ...comment, threadId: "done", resolved: true },
    ]);
    assert.deepEqual(await host.openReviewComments("octo/repo", 1), [{ ...comment, threadId: "open" }]);
  });

  test("commitFiles adds no commit and answers the head when every file reads the same there, below the head included (PBI 412)", async () => {
    const host = fakeRepoHost();
    host.files.set("o/r@c1:a.feature", "A");
    host.files.set("o/r@c2:src/x.ts", "x");
    host.parents.set("o/r@c2", "c1");
    host.branches.set("o/r@b", ["c1", "c2"]);
    assert.equal(await host.commitFiles({ repo: "o/r", branch: "b", message: "m", files: [{ path: "a.feature", text: "A" }] }), "c2");
    assert.deepEqual(host.branches.get("o/r@b"), ["c1", "c2"]);
  });

  test("commitFiles adds one commit when any file differs, and none when the same files come again (PBI 412)", async () => {
    const host = fakeRepoHost();
    host.files.set("o/r@c1:a.feature", "A");
    host.files.set("o/r@c1:b.feature", "B");
    host.branches.set("o/r@b", ["c1"]);
    const files = [{ path: "a.feature", text: "A" }, { path: "b.feature", text: "B2" }];
    const first = await host.commitFiles({ repo: "o/r", branch: "b", message: "m", files });
    assert.notEqual(first, "c1");
    assert.equal(await host.commitFiles({ repo: "o/r", branch: "b", message: "m", files }), first);
    assert.deepEqual(host.branches.get("o/r@b"), ["c1", first]);
    assert.equal(await host.readFile("o/r", first, "b.feature"), "B2");
  });

  const repo = "octo/repo";

  test("a posted review is one of the PR's reviews, by the factory's bot, and prReviews lists them oldest first (PBI 318)", async () => {
    const host = fakeRepoHost();
    host.prs.push({ number: 5, repo: "a/b", branch: "x", base: "main", title: "t", body: "", headSha: null, open: true, merged: false,
      mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [{ state: "commented", submittedAt: "2026-01-01T00:00:00Z", author: "owner", body: "Nice." }] });
    await host.postReview({ repo: "a/b", prNumber: 5, commitSha: "abc", body: "The factory's PR review, round 1", comments: [] });
    const reviews = await host.prReviews("a/b", 5);
    assert.deepEqual(reviews.map((r) => [r.author, r.state, r.body]), [["owner", "commented", "Nice."], ["factory[bot]", "commented", "The factory's PR review, round 1"]]);
  });

  test("openOrUpdatePr updates the open PR for a branch, and opens a new one once that closes", async () => {
    const host = fakeRepoHost();
    const pr = { repo, branch: "factory/pbi-1-r1", base: "main", title: "t", body: "b" };
    const first = await host.openOrUpdatePr(pr);
    assert.deepEqual(await host.openOrUpdatePr({ ...pr, title: "t2" }), first);
    assert.equal(host.prs[0].title, "t2");
    await host.closePr(repo, first.number, "closing");
    assert.notEqual((await host.openOrUpdatePr(pr)).number, first.number);
  });

  test("prState counts only changes-requested reviews from trusted logins", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    host.prs[0].reviews.push(
      { state: "changes_requested", submittedAt: "2026-11-06T10:00:00Z", author: "owner", body: "Fix it." },
      { state: "changes_requested", submittedAt: "2026-11-06T11:00:00Z", author: "stranger", body: "Fix it." },
    );
    assert.equal((await host.prState(repo, number, ["owner"])).lastChangesRequestedAt, "2026-11-06T10:00:00Z");
    assert.equal((await host.prState(repo, number, [])).lastChangesRequestedAt, null);
  });

  test("prState skips a thread the trusted bot opened, whoever replies in it (PBI 130)", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    const at = "2026-11-06T10:00:00Z";
    host.reviewComments.set(`${repo}#${number}`, [
      { threadId: "ft", path: "a.ts", line: 1, author: "factory[bot]", body: "Misses the VAT.", submittedAt: at },
      { threadId: "ft", path: "a.ts", line: 1, author: "owner", body: "Keep it.", submittedAt: at },
    ]);
    assert.equal((await host.prState(repo, number, ["owner"], "factory")).lastChangesRequestedAt, null);
    assert.equal((await host.prState(repo, number, ["owner"])).lastChangesRequestedAt, at, "with no trusted bot, no thread is the factory's");
  });

  test("prState counts a review whose only text sits in a thread only while that thread is unresolved, and names its cause (PBI 258)", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    const at = "2026-11-06T10:00:00Z";
    host.prs[0].reviews.push({ state: "changes_requested", submittedAt: at, author: "owner", body: "" });
    const thread = [
      { threadId: "pt", path: "a.ts", line: 1, author: "owner", body: "Use the table.", submittedAt: "2026-11-06T09:00:00Z", resolved: true },
      { threadId: "pt", path: "a.ts", line: 1, author: "owner", body: "Verified, fixed.", submittedAt: at, resolved: true },
    ];
    host.reviewComments.set(`${repo}#${number}`, thread);
    assert.equal((await host.prState(repo, number, ["owner"])).lastChangesRequested, null, "resolved, whatever it says");
    for (const c of thread) c.resolved = false;
    assert.deepEqual((await host.prState(repo, number, ["owner"])).lastChangesRequested,
      { kind: "thread_comment", threadId: "pt", author: "owner", body: "Verified, fixed.", submittedAt: at });
    host.prs[0].reviews.push({ state: "changes_requested", submittedAt: "2026-11-06T11:00:00Z", author: "owner", body: "Name it." });
    assert.deepEqual((await host.prState(repo, number, ["owner"])).lastChangesRequested,
      { kind: "review", author: "owner", body: "Name it.", submittedAt: "2026-11-06T11:00:00Z" }, "the newest");
  });

  test("prState sets aside a change request its reviewer approved over, and counts one made after (PBI 490)", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    host.prs[0].reviews.push(
      { state: "changes_requested", submittedAt: "2026-11-06T10:00:00Z", author: "Owner", body: "Name it." },
      { state: "approved", submittedAt: "2026-11-06T10:10:00Z", author: "owner" },
    );
    assert.equal((await host.prState(repo, number, ["owner"])).lastChangesRequested, null);
    host.prs[0].reviews.push({ state: "changes_requested", submittedAt: "2026-11-06T10:20:00Z", author: "owner", body: "Test it." });
    assert.deepEqual((await host.prState(repo, number, ["owner"])).lastChangesRequested,
      { kind: "review", author: "owner", body: "Test it.", submittedAt: "2026-11-06T10:20:00Z" });
  });

  test("postReview records each review in order, always as COMMENT", async () => {
    const host = fakeRepoHost();
    assert.deepEqual(host.postedReviews, []);
    const comments = [{ path: "a.ts", line: 4, body: "Name it" }];
    await host.postReview({ repo, prNumber: 1, commitSha: "abc", body: "First", comments });
    comments[0].body = "changed after";
    await host.postReview({ repo, prNumber: 1, commitSha: "def", body: "Second", comments: [], event: "APPROVE" } as never);
    assert.deepEqual(host.postedReviews, [
      { repo, prNumber: 1, commitSha: "abc", body: "First", comments: [{ path: "a.ts", line: 4, body: "Name it" }], event: "COMMENT" },
      { repo, prNumber: 1, commitSha: "def", body: "Second", comments: [], event: "COMMENT" },
    ]);
  });

  test("postReview opens a thread per line comment by the factory's bot, and returns them", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    const r = await host.postReview({ repo, prNumber: number, commitSha: "abc", body: "Two", comments: [
      { path: "a.ts", line: 4, body: "Name it" }, { path: "b.ts", line: 9, body: "Test it" }] });
    assert.deepEqual(r.threads.map((t) => [t.path, t.line, t.body]), [["a.ts", 4, "Name it"], ["b.ts", 9, "Test it"]]);
    assert.notEqual(r.threads[0].threadId, r.threads[1].threadId);
    const open = await host.openReviewComments(repo, number);
    assert.deepEqual(open.map((c) => [c.threadId, c.author, c.body]), r.threads.map((t) => [t.threadId, "factory[bot]", t.body]));
    await host.resolveThread(repo, r.threads[0].threadId);
    assert.deepEqual((await host.openReviewComments(repo, number)).map((c) => c.body), ["Test it"]);
    assert.deepEqual((await host.postReview({ repo, prNumber: number, commitSha: "def", body: "None", comments: [] })).threads, []);
  });

  test("resolveThread drops the thread from the open comments, records it once, and is a no-op the second time", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    host.reviewComments.set(`${repo}#${number}`, [
      { threadId: "t1", path: "a.ts", line: 1, author: "r", body: "Rename this" },
      { threadId: "t1", path: "a.ts", line: 1, author: "factory[bot]", body: "Done" },
      { threadId: "t2", path: "a.ts", line: 2, author: "r", body: "Keep" },
    ]);
    assert.deepEqual(host.resolvedThreads, []);
    await host.resolveThread(repo, "t1");
    await host.resolveThread(repo, "t1");
    assert.deepEqual((await host.openReviewComments(repo, number)).map((c) => c.body), ["Keep"]);
    assert.deepEqual(host.resolvedThreads, [{ repo, threadId: "t1" }]);
    await assert.rejects(host.resolveThread(repo, "nope"));
  });

  test("checks, files and the default branch come from the state tests set", async () => {
    const host = fakeRepoHost();
    const { number } = await host.openOrUpdatePr({ repo, branch: "b", base: "main", title: "t", body: "" });
    assert.equal(await host.checksOnHead(repo, number), "pending");
    host.prs[0].headSha = "abc";
    host.checks.set(`${repo}@abc`, "success");
    assert.equal(await host.checksOnHead(repo, number), "success");
    host.files.set(`${repo}@main:.factory/dod.md`, "- [ ] done");
    assert.equal(await host.readFile(repo, "main", ".factory/dod.md"), "- [ ] done");
    assert.equal(await host.readFile(repo, "main", ".factory/dor.md"), null);
    await assert.rejects(host.defaultBranchSha(repo));
    host.heads.set(repo, "def");
    assert.equal(await host.defaultBranchSha(repo), "def");
  });
});
