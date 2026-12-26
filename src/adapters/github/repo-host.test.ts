import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fakeRepoHost } from "../fake.ts";
import { botKey, RerunRefused, FAILED_LOG_CHARS, FAILED_LOG_LINE_CHARS, LOGGED_CHECKS, logTail, loginKey, notApprovedOver, standingSummaries, type Review } from "../types.ts";
import { cellRepoHost, githubRepoHost, JOB_LOGS_KEPT, hunkRanges, ownersOf, refusedReason, type GitHubClient } from "./repo-host.ts";
import { githubFailed } from "./errors.ts";
import { RateLimited } from "./rate-limit.ts";

type Call = { route: string; params: Record<string, any> };

/** A stub GitHub: `routes` answers by route, and every call is recorded. A route missing from the map throws 404. */
function stubGitHub(routes: Record<string, (p: Record<string, any>) => unknown>, graphql: (q: string, v: any) => unknown = () => ({})) {
  const calls: Call[] = [];
  const request = async (route: string, params: Record<string, any> = {}) => {
    calls.push({ route, params });
    const handler = routes[route];
    if (!handler) throw Object.assign(new Error(`404 ${route}`), { status: 404 });
    return { data: handler(params) };
  };
  const client: GitHubClient = { request, graphql: async (q, v) => graphql(q, v) as any };
  const app = { octokit: { request }, getInstallationOctokit: async () => client };
  return { calls, host: githubRepoHost(app, 7) };
}

const commit = (sha: string, ...parents: string[]) => ({ sha, parents: parents.map((p) => ({ sha: p })) });
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("githubRepoHost", () => {
  test("prText reads the PR's title and body from GitHub word for word, with a null body as empty (PBI 838)", async () => {
    const at = (body: string | null) => stubGitHub({ "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ title: "Add VAT", body }) });
    const { calls, host } = at("Refs #838\r\n");
    assert.deepEqual(await host.prText("o/r", 57), { title: "Add VAT", body: "Refs #838\r\n" });
    assert.deepEqual(calls[0].params, { owner: "o", repo: "r", pull_number: 57 });
    assert.deepEqual(await at(null).host.prText("o/r", 57), { title: "Add VAT", body: "" });
  });

  test("cellToken asks for write on contents, pull requests and issues for one repo, and nothing on statuses or checks", async () => {
    const { calls, host } = stubGitHub({ "POST /app/installations/{installation_id}/access_tokens": () => ({ token: "ghs_x", expires_at: "2026-11-06T10:00:00Z" }) });
    assert.deepEqual(await host.cellToken("ricksu978/software-factory"), { token: "ghs_x", expiresAt: "2026-11-06T10:00:00Z" });
    const p = calls[0].params;
    assert.equal(p.installation_id, 7);
    assert.deepEqual(p.repositories, ["software-factory"]);
    assert.deepEqual(p.permissions, { contents: "write", pull_requests: "write", issues: "write" });
    assert.ok(!("statuses" in p.permissions) && !("checks" in p.permissions));
  });

  test("readToken asks for read on contents of one repo and nothing else (PBI 1076)", async () => {
    const { calls, host } = stubGitHub({ "POST /app/installations/{installation_id}/access_tokens": () => ({ token: "ghs_r", expires_at: "2026-11-06T10:00:00Z" }) });
    assert.deepEqual(await host.readToken!("ricksu978/software-factory"), { token: "ghs_r", expiresAt: "2026-11-06T10:00:00Z" });
    assert.deepEqual(calls[0].params.repositories, ["software-factory"]);
    assert.deepEqual(calls[0].params.permissions, { contents: "read" });
  });

  test("changedPaths lists every path a compare of two commits names, in any folder (PBI 1076)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ files: [{ filename: "web/package-lock.json" }, { filename: "b.md", previous_filename: "a.md" }] }),
    });
    assert.deepEqual(await host.changedPaths!("acme/app", "a1", "b2"), { paths: ["web/package-lock.json", "b.md", "a.md"], complete: true });
    assert.equal(calls[0].params.basehead, "a1...b2");
  });

  test("missingPermissions names each permission the installation holds below what the factory needs (PBI 264)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/installation": () => ({ permissions: { contents: "admin", pull_requests: "read", metadata: "read" } }),
    });
    assert.deepEqual(await host.missingPermissions!("o/r"), ["pull_requests: write", "issues: write"]);
    assert.deepEqual([calls[0].params.owner, calls[0].params.repo], ["o", "r"]);
  });

  test("missingPermissions is empty when the installation holds every permission the factory needs", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/installation": () => ({ permissions: { contents: "write", pull_requests: "write", issues: "write" } }),
    });
    assert.deepEqual(await host.missingPermissions!("o/r"), []);
  });

  test("requiredChecks names the checks the branch's protection and rulesets require, each once (#759)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/branches/{branch}": () => ({ protection: { required_status_checks: { contexts: ["ci"], checks: [{ context: "ci" }] } } }),
      "GET /repos/{owner}/{repo}/rules/branches/{branch}": () => [
        { type: "pull_request" },
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }, { context: "security" }] } },
      ],
    });
    assert.deepEqual(await host.requiredChecks!("o/r", "main"), ["ci", "security"]);
    assert.ok(calls.every((c) => c.params.branch === "main" && c.params.owner === "o" && c.params.repo === "r"));
  });

  test("requiredChecks is empty for a branch with no protection and no rulesets (#759)", async () => {
    const { host } = stubGitHub({ "GET /repos/{owner}/{repo}/branches/{branch}": () => ({ protected: false }) });
    assert.deepEqual(await host.requiredChecks!("o/r", "main"), []);
  });

  test("reportedChecksOnSha names each check run and each commit status context on the sha, whatever its state (#759)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [{ name: "ci", status: "in_progress" }, { name: "lint", status: "completed" }] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: 2, statuses: [{ context: "ext/build", state: "success" }, { context: "ci", state: "pending" }] }),
    });
    assert.deepEqual(await host.reportedChecksOnSha!("o/r", "abc"), [
      { name: "ci", pending: true }, { name: "lint", pending: false },
      { name: "ext/build", pending: false, status: true }, { name: "ci", pending: true, status: true },
    ]);
    assert.ok(calls.every((c) => c.params.ref === "abc" && c.params.owner === "o" && c.params.repo === "r"));
  });

  const pr = { base: { ref: "main" }, user: { login: "author" }, head: { sha: "abc" } };

  test("requestReviewers asks the CODEOWNERS owners of the changed files when the repo has CODEOWNERS", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr,
      "GET /repos/{owner}/{repo}/contents/{path}": (p) => (p.path === ".github/CODEOWNERS" ? { type: "file", content: b64("* @owner\n/docs/ @writer @org/docs-team\n") } : undefined),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/files": () => [{ filename: "docs/spec.md" }],
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers": () => ({}),
    });
    assert.deepEqual(await host.requestReviewers("o/r", 3, ["fallback"]), ["writer", "org/docs-team"]);
    const req = calls.find((c) => c.route.endsWith("/requested_reviewers"))!.params;
    assert.deepEqual([req.reviewers, req.team_reviewers], [["writer"], ["docs-team"]]);
  });

  test("requestReviewers falls back when the repo has no CODEOWNERS", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr,
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers": () => ({}),
    });
    assert.deepEqual(await host.requestReviewers("o/r", 3, ["dev", "your-org/payments-team"]), ["dev", "your-org/payments-team"]);
    const req = calls.find((c) => c.route.endsWith("/requested_reviewers"))!.params;
    assert.deepEqual([req.reviewers, req.team_reviewers], [["dev"], ["payments-team"]]);
  });

  test("requestReviewers falls back when CODEOWNERS names nobody but the author for the changed files", async () => {
    for (const codeowners of ["/docs/ @writer\n", "* @author\n"]) {
      const { calls, host } = stubGitHub({
        "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr,
        "GET /repos/{owner}/{repo}/contents/{path}": (p) => (p.path === ".github/CODEOWNERS" ? { type: "file", content: b64(codeowners) } : undefined),
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/files": () => [{ filename: "src/a.ts" }],
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers": () => ({}),
      });
      assert.deepEqual(await host.requestReviewers("o/r", 3, ["dev"]), ["dev"]);
      assert.deepEqual(calls.find((c) => c.route.endsWith("/requested_reviewers"))!.params.reviewers, ["dev"]);
    }
  });

  test("prState takes the newest changes-requested review from a trusted login and ignores a stranger's newer one", async () => {
    const reviews = [
      { id: 1, state: "CHANGES_REQUESTED", body: "Split it", submitted_at: "2026-11-06T01:00:00Z", user: { login: "Owner" } },
      { id: 2, state: "APPROVED", body: "", submitted_at: "2026-11-06T00:30:00Z", user: { login: "owner" } },
      { id: 3, state: "CHANGES_REQUESTED", body: "Split it", submitted_at: "2026-11-06T04:00:00Z", user: { login: "stranger" } },
    ];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: false, merge_commit_sha: "tmp", state: "open", mergeable: true, head: { sha: "h1" } }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => reviews,
    }, () => ({ repository: { pullRequest: { reviewThreads: { nodes: [] }, reviews: { nodes: [] } } } }));
    // The head comes back too, so the poller reads CI on it with no second read of the PR (PBI 235).
    assert.deepEqual(await host.prState("o/r", 3, ["owner"]), {
      merged: false, mergeSha: null, open: true, mergeable: true, headSha: "h1", body: null, lastChangesRequestedAt: "2026-11-06T01:00:00Z",
      lastChangesRequested: { kind: "review", author: "Owner", body: "Split it", submittedAt: "2026-11-06T01:00:00Z" },
    });
    assert.equal((await host.prState("o/r", 3, [])).lastChangesRequestedAt, null);
  });

  test("prState sets aside a change request its reviewer approved over, but not another reviewer's (PBI 490)", async () => {
    const reviews = [
      { id: 1, state: "CHANGES_REQUESTED", body: "Add a test", submitted_at: "2026-11-06T01:00:00Z", user: { login: "lead" } },
      { id: 2, state: "CHANGES_REQUESTED", body: "Split it", submitted_at: "2026-11-06T02:00:00Z", user: { login: "Owner" } },
      { id: 3, state: "APPROVED", body: "Thanks", submitted_at: "2026-11-06T03:00:00Z", user: { login: "owner" } },
    ];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: false, merge_commit_sha: "tmp", state: "open", mergeable: true, head: { sha: "h1" } }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => reviews,
    }, () => ({ repository: { pullRequest: { reviewThreads: { nodes: [] }, reviews: { nodes: [] } } } }));
    assert.equal((await host.prState("o/r", 3, ["owner"])).lastChangesRequested, null);
    assert.deepEqual((await host.prState("o/r", 3, ["owner", "lead"])).lastChangesRequested,
      { kind: "review", author: "lead", body: "Add a test", submittedAt: "2026-11-06T01:00:00Z" });
  });

  test("prState counts a trusted comment in an unresolved thread, so a review that only comments still requests changes", async () => {
    const comment = (login: string, submittedAt: string) => ({ author: { __typename: "User", login }, body: "x", pullRequestReview: { submittedAt } });
    const thread = (isResolved: boolean, ...comments: unknown[]) => ({ id: "t", isResolved, path: "a.ts", line: 1, comments: { nodes: comments } });
    const threads = [
      thread(false, comment("Owner", "2026-11-06T02:00:00Z")),
      thread(true, comment("owner", "2026-11-06T05:00:00Z")),
      thread(false, comment("stranger", "2026-11-06T06:00:00Z")),
    ];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: false, merge_commit_sha: null, state: "open", mergeable: true }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [{ state: "COMMENTED", submitted_at: "2026-11-06T02:00:00Z", user: { login: "owner" } }],
    }, () => ({ repository: { pullRequest: { reviewThreads: { nodes: threads }, reviews: { nodes: [] } } } }));
    assert.equal((await host.prState("o/r", 3, ["owner"])).lastChangesRequestedAt, "2026-11-06T02:00:00Z", "the open thread, not the resolved or the stranger's");
    assert.equal((await host.prState("o/r", 3, [])).lastChangesRequestedAt, null);
    threads.push(thread(false, comment("owner", new Date().toISOString())));
    assert.equal((await host.prState("o/r", 3, ["owner"])).lastChangesRequestedAt, "2026-11-06T02:00:00Z", "a reply seconds old may be resolved next");
  });

  test("prState skips a thread the trusted bot opened, a trusted reply inside it included (PBI 130)", async () => {
    const comment = (__typename: string, login: string) => ({ author: { __typename, login }, body: "x", pullRequestReview: { submittedAt: "2026-11-06T02:00:00Z" } });
    const threads = [{ id: "t", isResolved: false, path: "a.ts", line: 1, comments: { nodes: [comment("Bot", "factory"), comment("User", "owner")] } }];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: false, merge_commit_sha: null, state: "open", mergeable: true }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [],
    }, () => ({ repository: { pullRequest: { reviewThreads: { nodes: threads }, reviews: { nodes: [] } } } }));
    assert.equal((await host.prState("o/r", 3, ["owner"], "factory[bot]")).lastChangesRequestedAt, null);
    assert.equal((await host.prState("o/r", 3, ["owner"], "factory")).lastChangesRequestedAt, null, "stored without [bot]");
    assert.equal((await host.prState("o/r", 3, ["owner"], "other[bot]")).lastChangesRequestedAt, "2026-11-06T02:00:00Z");
  });

  test("prState counts a changes-requested review with no summary only when it comments outside the factory's threads (PBI 130)", async () => {
    const comment = (__typename: string, login: string, databaseId: number) => ({ author: { __typename, login }, body: "x", pullRequestReview: { databaseId, submittedAt: "2026-11-06T01:00:00Z" } });
    const factory = { id: "ft", isResolved: false, path: "a.ts", line: 1, comments: { nodes: [comment("Bot", "factory", 1), comment("User", "owner", 2)] } };
    const threads: unknown[] = [factory];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: false, merge_commit_sha: null, state: "open", mergeable: true }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [{ id: 2, state: "CHANGES_REQUESTED", body: null, submitted_at: "2026-11-06T03:00:00Z", user: { login: "owner" } }],
    }, () => ({ repository: { pullRequest: { reviewThreads: { nodes: threads }, reviews: { nodes: [] } } } }));
    assert.equal((await host.prState("o/r", 3, ["owner"], "factory[bot]")).lastChangesRequestedAt, null, "its only text is a reply in the factory's thread");
    threads.push({ id: "pt", isResolved: false, path: "b.ts", line: 2, comments: { nodes: [comment("User", "owner", 2)] } });
    assert.equal((await host.prState("o/r", 3, ["owner"], "factory[bot]")).lastChangesRequestedAt, "2026-11-06T03:00:00Z", "it also opened a thread of its own");
  });

  test("prState doesn't count a changes-requested review whose only text sits in a resolved thread (PBI 258)", async () => {
    const comment = (login: string, databaseId: number, submittedAt: string, body: string) => ({ author: { __typename: "User", login }, body, pullRequestReview: { databaseId, submittedAt } });
    const threads = [
      { id: "done", isResolved: true, path: "a.ts", line: 1, comments: { nodes: [comment("owner", 1, "2026-11-06T01:00:00Z", "Use the table."), comment("owner", 2, "2026-11-06T03:00:00Z", "Verified, fixed.")] } },
    ];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: false, merge_commit_sha: null, state: "open", mergeable: true }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [{ id: 2, state: "CHANGES_REQUESTED", body: "", submitted_at: "2026-11-06T03:00:00Z", user: { login: "owner" } }],
    }, () => ({ repository: { pullRequest: { reviewThreads: { nodes: threads }, reviews: { nodes: [] } } } }));
    const resolved = await host.prState("o/r", 3, ["owner"]);
    assert.equal(resolved.lastChangesRequestedAt, null);
    assert.equal(resolved.lastChangesRequested, null);
    threads[0].isResolved = false;
    assert.deepEqual((await host.prState("o/r", 3, ["owner"])).lastChangesRequested,
      { kind: "thread_comment", threadId: "done", author: "owner", body: "Verified, fixed.", submittedAt: "2026-11-06T03:00:00Z" },
      "unresolved, the reply is the cause, whatever it says");
  });

  test("prState reports a merge without reading threads, so a failing GraphQL call can't hide it", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ merged: true, merge_commit_sha: "m1", state: "closed", mergeable: null }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [],
    }, () => { throw new Error("502 Bad Gateway"); });
    assert.deepEqual(await host.prState("o/r", 3, ["owner"]), { merged: true, mergeSha: "m1", open: false, mergeable: null, headSha: null, body: null, lastChangesRequestedAt: null, lastChangesRequested: null });
  });

  test("openReviewComments returns every comment in unresolved threads and none from resolved ones", async () => {
    const thread = (id: string, isResolved: boolean, body: string) => ({ id, isResolved, path: "a.ts", line: 4, comments: { nodes: [{ author: { login: "dev" }, body }] } });
    const { host } = stubGitHub({}, () => ({ repository: { pullRequest: { reviewThreads: { nodes: [thread("t1", true, "done"), thread("t2", false, "fix this")] }, reviews: { nodes: [] } } } }));
    assert.deepEqual(await host.openReviewComments("o/r", 3), [{ threadId: "t2", path: "a.ts", line: 4, author: "dev", body: "fix this" }]);
  });

  test("openReviewComments adds a standing changes-requested summary after the thread comments, and skips a pending review", async () => {
    const review = (id: string, state: string, body: string, login = "dev") => ({ id, state, body, author: { login } });
    const { host } = stubGitHub({}, () => ({ repository: { pullRequest: {
      reviewThreads: { nodes: [{ id: "t1", isResolved: false, path: "a.ts", line: 4, comments: { nodes: [{ author: { login: "dev" }, body: "fix this" }] } }] },
      reviews: { nodes: [review("r1", "CHANGES_REQUESTED", "Split run.ts"), review("r2", "PENDING", "draft", "factory[bot]")] },
    } } }));
    assert.deepEqual(await host.openReviewComments("o/r", 3), [
      { threadId: "t1", path: "a.ts", line: 4, author: "dev", body: "fix this" },
      { threadId: "r1", path: null, line: null, author: "dev", body: "Split run.ts" },
    ]);
  });

  test("loginKey ignores case only, and botKey gives the trusted bot one key however it was stored", () => {
    assert.equal(loginKey("RickSu978"), loginKey("ricksu978"));
    assert.notEqual(loginKey("ricksu978-evil"), loginKey("ricksu978"));
    assert.equal(botKey("ricksu978-software-factory[bot]"), "ricksu978-software-factory[bot]");
    assert.equal(botKey("Ricksu978-Software-Factory"), "ricksu978-software-factory[bot]");
    assert.notEqual(loginKey("ricksu978-software-factory"), botKey("ricksu978-software-factory"), "a user with the bot's bare name is someone else");
    assert.notEqual(loginKey("ricksu978-software-factory-bot"), botKey("ricksu978-software-factory"));
  });

  test("openReviewComments names a Bot author with [bot] and leaves a User with the same name bare", async () => {
    const comment = (typename: string, body: string) => ({ author: { __typename: typename, login: "ricksu978-software-factory" }, body });
    const { host } = stubGitHub({}, () => ({ repository: { pullRequest: {
      reviewThreads: { nodes: [{ id: "t1", isResolved: false, path: "a.ts", line: 4, comments: { nodes: [comment("Bot", "Renamed"), comment("User", "Merge it")] } }] },
      reviews: { nodes: [{ id: "r1", state: "CHANGES_REQUESTED", body: "Split it", author: { __typename: "Bot", login: "other-app" } }] },
    } } }));
    assert.deepEqual((await host.openReviewComments("o/r", 3)).map((c) => c.author), ["ricksu978-software-factory[bot]", "ricksu978-software-factory", "other-app[bot]"]);
  });

  test("a summary stands only while its reviewer's latest review that isn't a comment requests changes", () => {
    const r = (id: string, author: string, state: Review["state"], body = `body ${id}`): Review => ({ id, author, state, body });
    const ids = (reviews: Review[]) => standingSummaries(reviews).map((s) => s.threadId);
    assert.deepEqual(ids([r("1", "dev", "changes_requested")]), ["1"]);
    assert.deepEqual(ids([r("1", "dev", "changes_requested"), r("2", "dev", "approved")]), []);
    assert.deepEqual(ids([r("1", "dev", "changes_requested"), r("2", "dev", "commented")]), ["1"], "a comment-only review keeps the request standing");
    assert.deepEqual(ids([r("1", "dev", "dismissed")]), []);
    assert.deepEqual(ids([r("1", "dev", "changes_requested", "  ")]), [], "an empty summary adds nothing");
    assert.deepEqual(ids([r("1", "Dev", "changes_requested"), r("2", "dev", "approved")]), [], "logins compare without case");
    assert.deepEqual(ids([r("1", "dev", "changes_requested"), r("2", "lead", "changes_requested")]), ["1", "2"]);
  });

  test("a change request stands only when its reviewer hasn't approved since (PBI 490)", () => {
    const at = (m: number) => `2026-12-04T09:${String(m).padStart(2, "0")}:00Z`;
    const cr = (author: string, m: number) => ({ author, submittedAt: at(m) });
    const ok = (author: string, m: number) => ({ author, submittedAt: at(m) });
    assert.deepEqual(notApprovedOver([cr("octo", 0)], [ok("octo", 10)]), []);
    assert.deepEqual(notApprovedOver([cr("octo", 10)], [ok("octo", 0)]), [cr("octo", 10)]);
    assert.deepEqual(notApprovedOver([cr("octo", 0), cr("octo", 10)], [ok("octo", 5)]), [cr("octo", 10)]);
    assert.deepEqual(notApprovedOver([cr("octo", 0), cr("octo", 5)], [ok("octo", 10)]), [], "every request before the approval");
    assert.deepEqual(notApprovedOver([cr("rick", 0), cr("octo", 5)], [ok("octo", 10)]), [cr("rick", 0)], "one reviewer's approval clears only their own");
    assert.deepEqual(notApprovedOver([cr("RickSu", 0)], [ok("ricksu", 10)]), [], "logins compare without case");
    assert.deepEqual(notApprovedOver([cr("octo", 10)], [ok("octo", 0), ok("octo", 5)]), [cr("octo", 10)]);
  });

  test("fakeRepoHost passes the same resolved-thread case", async () => {
    const fake = fakeRepoHost();
    fake.reviewComments.set("o/r#3", [
      { threadId: "t1", path: "a.ts", line: 4, author: "dev", body: "done", resolved: true },
      { threadId: "t2", path: "a.ts", line: 4, author: "dev", body: "fix this" },
    ]);
    assert.deepEqual(await fake.openReviewComments("o/r", 3), [{ threadId: "t2", path: "a.ts", line: 4, author: "dev", body: "fix this" }]);
  });

  test("fakeRepoHost waits out the same settle window before an open thread comment counts", async () => {
    const fake = fakeRepoHost();
    const pr = await fake.openOrUpdatePr({ repo: "o/r", branch: "b", base: "main", title: "t", body: "" });
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const old = ago(3 * 60_000);
    fake.reviewComments.set(`o/r#${pr.number}`, [
      { threadId: "t1", path: "a.ts", line: 4, author: "Owner", body: "Cite the probe.", submittedAt: old },
      { threadId: "t1", path: "a.ts", line: 4, author: "owner", body: "Fixed.", submittedAt: ago(5_000) },
    ]);
    assert.equal((await fake.prState("o/r", pr.number, ["owner"])).lastChangesRequestedAt, old, "a reply seconds old may be resolved next");
    await fake.closePr("o/r", pr.number, "");
    assert.equal((await fake.prState("o/r", pr.number, ["owner"])).lastChangesRequestedAt, null, "a closed PR reads no threads");
  });

  test("replyToThread adds a reply to that one review thread", async () => {
    const seen: any[] = [];
    const { host } = stubGitHub({}, (q, v) => (seen.push({ q, v }), {}));
    await host.replyToThread("o/r", "t2", "kept as is, because the name matches the spec");
    assert.match(seen[0].q, /addPullRequestReviewThreadReply/);
    assert.deepEqual(seen[0].v, { thread: "t2", body: "kept as is, because the name matches the spec" });
  });

  test("postReview posts one review at the commit, with its body and line comments, as COMMENT", async () => {
    const { calls, host } = stubGitHub({ "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => ({ id: 1 }) },
      () => ({ repository: { pullRequest: { reviewThreads: { nodes: [] } } } }));
    await host.postReview({ repo: "o/r", prNumber: 3, commitSha: "abc", body: "Two things", comments: [{ path: "a.ts", line: 4, body: "Name it" }] });
    assert.deepEqual(calls, [{ route: "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", params: {
      owner: "o", repo: "r", pull_number: 3, commit_id: "abc", body: "Two things", event: "COMMENT",
      comments: [{ path: "a.ts", line: 4, side: "RIGHT", body: "Name it" }] } }]);
  });

  test("diffLines reads the PR's diff at the commit from the merge base, one range per hunk on its new side", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr,
      "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ files: [
        { filename: "src/a.ts", changes: 4, patch: "@@ -1,3 +1,5 @@\n a\n+b\n+c\n d\n e\n@@ -40,2 +42,7 @@ f\n" },
        { filename: "img.png", changes: 0 },
      ] }),
    });
    assert.deepEqual(await host.diffLines("o/r", 3, "def"), [{ path: "src/a.ts", from: 1, to: 5 }, { path: "src/a.ts", from: 42, to: 48 }]);
    assert.deepEqual(calls[1].params, { owner: "o", repo: "r", basehead: "main...def", per_page: 1 });
  });

  test("diffLines fails naming the commit when GitHub answers its compare with a 404, as for a commit it doesn't have (PBI 727)", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr,
      "GET /repos/{owner}/{repo}/compare/{basehead}": () => { throw Object.assign(new Error("Not Found"), { name: "HttpError", status: 404 }); },
    });
    await assert.rejects(host.diffLines("o/r", 3, "c0ffee1"), (e: Error & { status?: number }) => {
      assert.match(e.message, /GitHub doesn't have commit c0ffee1/);
      assert.match(e.message, /main\.\.\.c0ffee1/);
      assert.equal(e.status, 404);
      return true;
    });
  });

  test("diffLines is null when GitHub can't give the whole diff", async () => {
    const at = (files: unknown[]) => stubGitHub({ "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr, "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ files }) }).host;
    assert.equal(await at(Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, changes: 1, patch: "@@ -1 +1 @@\n+x" }))).diffLines("o/r", 3, "def"), null);
    assert.equal(await at([{ filename: "big.ts", changes: 9000 }]).diffLines("o/r", 3, "def"), null);
  });

  test("diffLines never reads a compare with no files list as a diff with no lines (PBI 334)", async () => {
    const at = (compare: unknown) => stubGitHub({ "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr, "GET /repos/{owner}/{repo}/compare/{basehead}": () => compare }).host;
    for (const compare of ["", {}, { files: "x" }]) await assert.rejects(at(compare).diffLines("o/r", 3, "def"), (e) => githubFailed(e), JSON.stringify(compare));
    assert.deepEqual(await at({ files: [] }).diffLines("o/r", 3, "def"), []);
  });

  test("hunkRanges reads a one-line hunk and skips one that only deletes", () => {
    assert.deepEqual(hunkRanges("a.ts", "@@ -3 +3 @@\n-x\n+y\n@@ -9,2 +9,0 @@\n-z\n-w"), [{ path: "a.ts", from: 3, to: 3 }]);
  });

  test("postReview returns the threads its own line comments opened, by the review's id", async () => {
    const thread = (id: string, review: number, path: string, line: number, body: string) =>
      ({ id, path, line, comments: { nodes: [{ body, pullRequestReview: { databaseId: review } }] } });
    const seen: any[] = [];
    const { host } = stubGitHub({ "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => ({ id: 42 }) }, (q, v) => (seen.push({ q, v }),
      { repository: { pullRequest: { reviewThreads: { nodes: [thread("PRT_old", 41, "a.ts", 1, "Older"), thread("PRT_1", 42, "a.ts", 4, "Name it")] } } } }));
    const r = await host.postReview({ repo: "o/r", prNumber: 3, commitSha: "abc", body: "One thing", comments: [{ path: "a.ts", line: 4, body: "Name it" }] });
    assert.deepEqual(r, { threads: [{ threadId: "PRT_1", path: "a.ts", line: 4, body: "Name it" }] });
    assert.deepEqual(seen[0].v, { owner: "o", repo: "r", number: 3 });
    assert.doesNotMatch(seen[0].q, /mutation/);
  });

  test("postReview with no line comments asks GitHub for no threads", async () => {
    const seen: any[] = [];
    const { host } = stubGitHub({ "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => ({ id: 42 }) }, (q) => (seen.push(q), {}));
    assert.deepEqual(await host.postReview({ repo: "o/r", prNumber: 3, commitSha: "abc", body: "Clean", comments: [] }), { threads: [] });
    assert.equal(seen.length, 0);
  });

  test("the cell's repo host can post a review, resolve a thread and read the open threads", () => {
    const host = cellRepoHost(async () => "t");
    for (const k of ["postReview", "resolveThread", "openReviewComments", "prReviews"] as const) assert.equal(typeof host[k], "function", k);
  });

  test("prReviews lists the PR's submitted reviews oldest first, with each author's login and state (PBI 318)", async () => {
    const { calls, host } = stubGitHub({ "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [
      { id: 1, state: "COMMENTED", body: "The factory's PR review, round 1", user: { login: "factory[bot]" } },
      { id: 2, state: "PENDING", body: "draft", user: { login: "owner" } },
      { id: 3, state: "APPROVED", body: null, user: { login: "owner" } },
    ] });
    assert.deepEqual(await host.prReviews("o/r", 3), [
      { id: "1", author: "factory[bot]", state: "commented", body: "The factory's PR review, round 1" },
      { id: "3", author: "owner", state: "approved", body: "" },
    ]);
    assert.deepEqual(calls[0].params, { owner: "o", repo: "r", pull_number: 3, per_page: 100 });
  });

  test("postReview ignores an event a caller slips in", async () => {
    const { calls, host } = stubGitHub({ "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => ({ id: 1 }) });
    const p = { repo: "o/r", prNumber: 3, commitSha: "abc", body: "Ship it", comments: [], event: "APPROVE" };
    await host.postReview(p);
    assert.equal(calls[0].params.event, "COMMENT");
  });

  test("resolveThread sends resolveReviewThread for that thread", async () => {
    const seen: any[] = [];
    const { calls, host } = stubGitHub({}, (q, v) => (seen.push({ q, v }), { resolveReviewThread: { thread: { id: v.thread, isResolved: true } } }));
    await host.resolveThread("o/r", "t2");
    assert.equal(seen.length, 1);
    assert.match(seen[0].q, /resolveReviewThread/);
    assert.deepEqual(seen[0].v, { thread: "t2" });
    assert.deepEqual(calls, []);
  });

  test("commentOnPr posts one comment on the PR's conversation", async () => {
    const { calls, host } = stubGitHub({ "POST /repos/{owner}/{repo}/issues/{issue_number}/comments": () => ({}) });
    await host.commentOnPr("o/r", 3, "> Split run.ts\n\nSplit in a1b2c3d.");
    assert.deepEqual(calls[0].params, { owner: "o", repo: "r", issue_number: 3, body: "> Split run.ts\n\nSplit in a1b2c3d." });
  });

  test("fakeRepoHost adds the same standing summary, in submission order", async () => {
    const fake = fakeRepoHost();
    const { number } = await fake.openOrUpdatePr({ repo: "o/r", branch: "b", base: "main", title: "t", body: "" });
    fake.prs[0].reviews.push(
      { state: "approved", author: "dev", submittedAt: "2026-11-06T02:00:00Z" },
      { state: "changes_requested", author: "dev", submittedAt: "2026-11-06T01:00:00Z", body: "Split run.ts" },
      { state: "changes_requested", author: "lead", submittedAt: "2026-11-06T03:00:00Z", body: "Name the retry limit" },
    );
    assert.deepEqual((await fake.openReviewComments("o/r", number)).map((c) => [c.author, c.body, c.path]), [["lead", "Name the retry limit", null]]);
  });

  test("commitFiles makes one commit of every file on the branch's head and moves the branch without force (PBI 365)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ object: { sha: "head1" } }),
      "GET /repos/{owner}/{repo}/git/commits/{commit_sha}": () => ({ tree: { sha: "tree1" } }),
      "POST /repos/{owner}/{repo}/git/trees": () => ({ sha: "tree2" }),
      "POST /repos/{owner}/{repo}/git/commits": () => ({ sha: "new1" }),
      "PATCH /repos/{owner}/{repo}/git/refs/{ref}": () => ({}),
    });
    const sha = await host.commitFiles({ repo: "o/r", branch: "factory/x-r1", message: "m", files: [{ path: "a.feature", text: "A" }, { path: "b.feature", text: "B" }] });
    assert.equal(sha, "new1");
    const by = (route: string) => calls.find((c) => c.route === route)!.params;
    assert.equal(by("GET /repos/{owner}/{repo}/git/ref/{ref}").ref, "heads/factory/x-r1");
    assert.equal(by("GET /repos/{owner}/{repo}/git/commits/{commit_sha}").commit_sha, "head1");
    assert.deepEqual(by("POST /repos/{owner}/{repo}/git/trees").base_tree, "tree1");
    assert.deepEqual(by("POST /repos/{owner}/{repo}/git/trees").tree, [
      { path: "a.feature", mode: "100644", type: "blob", content: "A" }, { path: "b.feature", mode: "100644", type: "blob", content: "B" }]);
    assert.deepEqual([by("POST /repos/{owner}/{repo}/git/commits").tree, by("POST /repos/{owner}/{repo}/git/commits").parents], ["tree2", ["head1"]]);
    assert.deepEqual(by("PATCH /repos/{owner}/{repo}/git/refs/{ref}"), { owner: "o", repo: "r", ref: "heads/factory/x-r1", sha: "new1", force: false });
  });

  test("commitFiles makes no commit and answers the head when the new tree is the head's (PBI 412)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ object: { sha: "head1" } }),
      "GET /repos/{owner}/{repo}/git/commits/{commit_sha}": () => ({ tree: { sha: "tree1" } }),
      "POST /repos/{owner}/{repo}/git/trees": () => ({ sha: "tree1" }),
    });
    const sha = await host.commitFiles({ repo: "o/r", branch: "factory/x-r1", message: "m", files: [{ path: "a.feature", text: "A" }] });
    assert.equal(sha, "head1");
    assert.deepEqual(calls.filter((c) => c.route.startsWith("POST /repos/{owner}/{repo}/git/commits") || c.route.startsWith("PATCH")), []);
  });

  test("readFile decodes a file and gives null for a missing one", async () => {
    const { host } = stubGitHub({ "GET /repos/{owner}/{repo}/contents/{path}": (p) => (p.path === "a.txt" ? { type: "file", content: b64("hi") } : (() => { throw Object.assign(new Error("404"), { status: 404 }); })()) });
    assert.equal(await host.readFile("o/r", "main", "a.txt"), "hi");
    assert.equal(await host.readFile("o/r", "main", "b.txt"), null);
  });

  test("checksOnSha is failure on any failed run, pending while one runs or only a status exists, none with neither, and success otherwise", async () => {
    const run = (status: string, conclusion: string | null) => ({ status, conclusion });
    const cases: [object[], number, string][] = [
      [[run("completed", "success"), run("completed", "failure")], 0, "failure"],
      [[run("completed", "success"), run("in_progress", null)], 0, "pending"],
      [[], 1, "pending"],
      [[], 0, "none"],
      [[run("completed", "success"), run("completed", "skipped")], 0, "success"],
      // PBI 423: a cancelled run neither fails nor passes the commit.
      [[run("completed", "success"), run("completed", "cancelled")], 0, "cancelled"],
      [[run("completed", "cancelled"), run("completed", "cancelled")], 0, "cancelled"],
      [[run("completed", "failure"), run("completed", "cancelled")], 0, "failure"],
      [[run("in_progress", null), run("completed", "cancelled")], 0, "pending"],
      [[run("completed", "success"), run("completed", "timed_out")], 0, "failure"],
      [[run("completed", "success"), run("completed", "action_required")], 0, "failure"],
    ];
    for (const [runs, statuses, want] of cases) {
      const { host } = stubGitHub({
        "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: runs }),
        "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: statuses }),
        "GET /repos/{owner}/{repo}/commits/{ref}/check-suites": () => ({ check_suites: [] }),
      });
      assert.equal(await host.checksOnSha("o/r", "abc"), want);
    }
  });

  test("checksOnSha reads pending while an unfinished check suite holds a check run, even with every listed run passed (#1175)", async () => {
    const run = (conclusion: string, suite: number) => ({ status: "completed", conclusion, check_suite: { id: suite } });
    const suite = (id: number, status: string, count: number) => ({ id, status, latest_check_runs_count: count });
    const cases: [object[], object[], string][] = [
      // The workflow's first job passed and its test jobs aren't listed yet.
      [[run("success", 1)], [suite(1, "in_progress", 1)], "pending"],
      [[run("success", 1), run("skipped", 1), run("neutral", 1)], [suite(1, "queued", 3)], "pending"],
      [[run("success", 1), run("success", 2)], [suite(1, "completed", 1), suite(2, "in_progress", 1)], "pending"],
      // A suite holding a listed run is unfinished even when GitHub's count lags.
      [[run("success", 1)], [suite(1, "in_progress", 0)], "pending"],
      // An unfinished suite that holds no check run doesn't hold CI back.
      [[run("success", 1)], [suite(1, "completed", 1), suite(2, "queued", 0), suite(3, "in_progress", 0)], "success"],
      // A failed run reads as failure whatever the suites say.
      [[run("failure", 1), run("success", 2)], [suite(1, "completed", 1), suite(2, "in_progress", 1)], "failure"],
      [[run("success", 1)], [suite(1, "completed", 1)], "success"],
    ];
    for (const [runs, suites, want] of cases) {
      const { host } = stubGitHub({
        "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: runs }),
        "GET /repos/{owner}/{repo}/commits/{ref}/check-suites": () => ({ check_suites: suites }),
      });
      assert.equal(await host.checksOnSha("o/r", "abc"), want, JSON.stringify({ runs, suites }));
    }
  });

  test("failedChecksOnSha names each failed run with its URL and the last 100 lines of its job's log, or null when the log can't be read", async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
    const runs = [
      { id: 1, name: "build", status: "completed", conclusion: "success", html_url: "https://ci/1" },
      { id: 2, name: "unit", status: "completed", conclusion: "failure", html_url: "https://ci/2" },
      { id: 3, name: "lint", status: "completed", conclusion: "timed_out", html_url: null, details_url: "https://ci/3" },
      { id: 4, name: "deploy", status: "completed", conclusion: "cancelled", html_url: "https://ci/4" },
      { id: 5, name: "e2e", status: "in_progress", conclusion: null, html_url: "https://ci/5" },
      { id: 6, name: "docs", status: "completed", conclusion: "neutral", html_url: "https://ci/6" },
      { id: 7, name: "types", status: "completed", conclusion: "failure", html_url: "https://ci/7" },
    ];
    const logs: Record<number, string | ArrayBuffer | Uint8Array> = {
      2: lines(250).join("\n") + "\n",
      3: new TextEncoder().encode(lines(12).join("\r\n")).buffer as ArrayBuffer,
      7: Buffer.from(lines(3).join("\n")),
    };
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: runs }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": (p) => logs[p.job_id] ?? (() => { throw Object.assign(new Error("404"), { status: 404 }); })(),
    });
    assert.deepEqual(await host.failedChecksOnSha("o/r", "abc"), [
      { name: "unit", url: "https://ci/2", log: lines(250).slice(150).join("\n") },
      { name: "lint", url: "https://ci/3", log: lines(12).join("\n") },
      { name: "types", url: "https://ci/7", log: lines(3).join("\n") },
    ]);
  });

  test("failedChecksOnSha reads the logs of the first LOGGED_CHECKS failed runs only, and gives the rest a null log", async () => {
    const runs = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `leg ${i}`, status: "completed", conclusion: "failure", html_url: `https://ci/${i}` }));
    const read: number[] = [];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: runs }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": (p) => { read.push(p.job_id); return `log ${p.job_id}`; },
    });
    const failed = await host.failedChecksOnSha("o/r", "abc");
    assert.equal(failed.length, 30);
    assert.deepEqual(read.sort((a, b) => a - b), Array.from({ length: LOGGED_CHECKS }, (_, i) => i + 1));
    assert.ok(failed.slice(0, LOGGED_CHECKS).every((c, i) => c.log === `log ${i + 1}`));
    assert.ok(failed.slice(LOGGED_CHECKS).every((c) => c.log === null));
  });

  test("pendingChecksOnSha names each check run not yet completed and each pending commit status, and none that finished", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        { name: "lint", status: "completed", conclusion: "success" },
        { name: "ci", status: "in_progress", conclusion: null },
        { name: "e2e", status: "queued", conclusion: null },
      ] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: 2, statuses: [
        { context: "deploy/preview", state: "pending" },
        { context: "license", state: "success" },
      ] }),
    });
    assert.deepEqual(await host.pendingChecksOnSha("o/r", "abc"), ["ci", "e2e", "deploy/preview"]);
  });

  test("reportedChecksOnSha names each check run and commit status with whether it is unfinished, reads no log, and none when none reported (#725)", async () => {
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        { id: 7, name: "lint", status: "completed", conclusion: "failure", app: { slug: "github-actions" } },
        { name: "e2e", status: "queued", conclusion: null },
      ] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: 2, statuses: [
        { context: "deploy/preview", state: "pending" },
        { context: "license", state: "error" },
      ] }),
    });
    assert.deepEqual(await host.reportedChecksOnSha!("o/r", "abc"), [
      { name: "lint", pending: false }, { name: "e2e", pending: true },
      { name: "deploy/preview", pending: true, status: true }, { name: "license", pending: false, status: true },
    ]);
    assert.equal(calls.length, 2, "a failed Actions job's log isn't downloaded");
    assert.ok(calls.every((c) => c.params.ref === "abc"));
    const none = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: 0, statuses: [] }),
    });
    assert.deepEqual(await none.host.reportedChecksOnSha!("o/r", "abc"), []);
  });

  test("requiredChecks names the checks a branch's protection and rulesets require, once each, and none when neither does (#725)", async () => {
    const { host, calls } = stubGitHub({
      // The protection endpoint needs administration: read, so GitHub refuses it; the branch read carries the names.
      "GET /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks": () => { throw Object.assign(new Error("403"), { status: 403 }); },
      "GET /repos/{owner}/{repo}/branches/{branch}": () => ({ name: "main", protection: { required_status_checks: { contexts: ["lint", "ci"], checks: [{ context: "ci" }] } } }),
      "GET /repos/{owner}/{repo}/rules/branches/{branch}": () => ([
        { type: "pull_request" },
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "scenarios" }, { context: "lint" }] } },
      ]),
    });
    assert.deepEqual(await host.requiredChecks!("o/r", "main"), ["lint", "ci", "scenarios"]);
    assert.ok(calls.every((c) => c.params.branch === "main"));
    assert.ok(!calls.some((c) => c.route.includes("/protection")), "the protection endpoint isn't read");
    // This repo's own answers: classic protection on the branch, an empty ruleset.
    const classic = stubGitHub({
      "GET /repos/{owner}/{repo}/branches/{branch}": () => ({ protection: { required_status_checks: { contexts: ["lint", "ci"] } } }),
      "GET /repos/{owner}/{repo}/rules/branches/{branch}": () => [{ type: "required_status_checks", parameters: { required_status_checks: [] } }],
    });
    assert.deepEqual(await classic.host.requiredChecks!("acme/shop", "main"), ["lint", "ci"]);
    // A branch without protection shows none, and a branch GitHub answers 404 for requires none.
    const none = stubGitHub({ "GET /repos/{owner}/{repo}/branches/{branch}": () => ({ name: "main" }), "GET /repos/{owner}/{repo}/rules/branches/{branch}": () => [] });
    assert.deepEqual(await none.host.requiredChecks!("o/r", "main"), []);
    const gone = stubGitHub({});
    assert.deepEqual(await gone.host.requiredChecks!("o/r", "main"), []);
  });

  test("reportedChecksOnSha names an unfinished check suite holding a run when every listed run and status has finished (#725, #1175)", async () => {
    const suites: { id: number; status: string; latest_check_runs_count: number }[] = [{ id: 5, status: "in_progress", latest_check_runs_count: 1 }];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [{ id: 1, name: "build", status: "completed", conclusion: "success", check_suite: { id: 5 } }] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: 0, statuses: [] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/check-suites": () => ({ check_suites: suites }),
    });
    assert.deepEqual(await host.reportedChecksOnSha!("acme/shop", "abc1234"), [{ name: "build", pending: false }, { name: "check suite 5", pending: true }]);
    suites[0]!.status = "completed";
    assert.deepEqual(await host.reportedChecksOnSha!("acme/shop", "abc1234"), [{ name: "build", pending: false }]);
  });

  test("ciChecksOnSha names each check run with its verdict and URL, and gives null when none reported (PBI 229)", async () => {
    const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion, html_url: `https://github.com/o/r/runs/${name}` });
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        run("ci", "completed", "success"), run("lint", "completed", "failure"), run("docs", "in_progress", null),
        run("skip", "completed", "skipped"), run("slow", "completed", "timed_out"), run("e2e", "completed", "cancelled"),
      ] }),
    });
    assert.deepEqual(await host.ciChecksOnSha("o/r", "abc"), [
      { name: "ci", conclusion: "success", url: "https://github.com/o/r/runs/ci" },
      { name: "lint", conclusion: "failure", url: "https://github.com/o/r/runs/lint", logUnread: true },
      { name: "docs", conclusion: "pending", url: "https://github.com/o/r/runs/docs" },
      { name: "skip", conclusion: "success", url: "https://github.com/o/r/runs/skip" },
      { name: "slow", conclusion: "failure", url: "https://github.com/o/r/runs/slow", logUnread: true },
      // PBI 423: a cancelled run neither failed nor passed.
      { name: "e2e", conclusion: "cancelled", url: "https://github.com/o/r/runs/e2e" },
    ]);
    assert.equal(calls[0].params.ref, "abc");
    const none = stubGitHub({ "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [] }) });
    assert.equal(await none.host.ciChecksOnSha("o/r", "abc"), null);
  });

  test("ciChecksOnSha names the tests a failed Actions job's log says failed, and marks a log it can't read (PBI 292, #1065)", async () => {
    const run = (id: number, name: string, conclusion: string, slug = "github-actions") =>
      ({ id, name, status: "completed", conclusion, html_url: `https://github.com/o/r/runs/${id}`, app: { slug } });
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        run(1, "lint", "success"), run(2, "ci", "failure"), run(3, "e2e", "failure"), run(4, "other", "failure", "circleci"),
      ] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": (p) => {
        if (p.job_id === 3) throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
        return "2026-11-15T01:02:03.4567890Z not ok 1 - parses the config\n2026-11-15T01:02:03.4567890Z ok 2 - reads\n";
      },
    });
    assert.deepEqual(await host.ciChecksOnSha("o/r", "abc"), [
      { name: "lint", conclusion: "success", url: "https://github.com/o/r/runs/1" },
      { name: "ci", conclusion: "failure", url: "https://github.com/o/r/runs/2", failingTests: ["parses the config"] },
      { name: "e2e", conclusion: "failure", url: "https://github.com/o/r/runs/3", logUnread: true },
      { name: "other", conclusion: "failure", url: "https://github.com/o/r/runs/4", logUnread: true },
    ]);
    assert.deepEqual(calls.filter((c) => c.route.endsWith("/logs")).map((c) => c.params.job_id), [2, 3]);
  });

  test("ciChecksOnSha throws a rate-limited log read as it is, so a missing log never skips the comparison with main (#826)", async () => {
    const limited = new RateLimited({ installation: "826", until: new Date("2026-12-24T14:30:00Z"), remaining: 0, limit: 5000 });
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        { id: 2, name: "ci", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/runs/2", app: { slug: "github-actions" } },
      ] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": () => { throw limited; },
    });
    assert.equal(await host.ciChecksOnSha("o/r", "abc").then(() => null, (e: unknown) => e), limited);
  });

  // #1410: a finished job's log doesn't change, and a re-run gets a job id of its own, so one download is enough.
  const failedJob = (id: number) => ({ id, name: "ci", status: "completed", conclusion: "failure", html_url: `https://github.com/o/r/runs/${id}`, app: { slug: "github-actions" } });
  /** A host whose commit `sha` has the one failed job `Number(sha)`, and the ids of the jobs whose log it downloaded. */
  function jobLogs(log: (p: Record<string, any>) => unknown) {
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": (p) => ({ check_runs: [failedJob(Number(p.ref))] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": log,
    });
    return { host, downloads: () => calls.filter((c) => c.route.endsWith("/logs")).map((c) => c.params.job_id as number) };
  }

  test("ciChecksOnSha downloads a finished job's log once, however often and however many at once ask (#1410)", async () => {
    const { host, downloads } = jobLogs(() => "not ok 1 - parses the config\n");
    const reads = [...await Promise.all([host.ciChecksOnSha("o/r", "2"), host.ciChecksOnSha("o/r", "2")]), await host.ciChecksOnSha("o/r", "2")];
    for (const r of reads) assert.deepEqual(r?.[0]?.failingTests, ["parses the config"]);
    assert.deepEqual(downloads(), [2]);
  });

  test("ciChecksOnSha downloads a log that names no failing test once (#1410)", async () => {
    const { host, downloads } = jobLogs(() => "the runner lost its disk\n");
    const first = await host.ciChecksOnSha("o/r", "2");
    assert.deepEqual(await host.ciChecksOnSha("o/r", "2"), first);
    assert.equal(first?.[0]?.failingTests, undefined);
    assert.equal(first?.[0]?.logUnread, undefined);
    assert.deepEqual(downloads(), [2]);
  });

  test("ciChecksOnSha downloads a log again after a read that failed, was refused or came back empty (#1410)", async () => {
    const limited = new RateLimited({ installation: "1410", until: new Date("2026-12-26T09:30:40Z"), remaining: 0, limit: 5000 });
    for (const [what, first] of [
      ["failed", () => { throw Object.assign(new Error("gone"), { status: 404 }); }],
      ["refused", () => { throw limited; }],
      ["empty", () => ""],
    ] as const) {
      let n = 0;
      const { host, downloads } = jobLogs(() => (n++ ? "not ok 1 - parses the config\n" : first()));
      await host.ciChecksOnSha("o/r", "2").catch((e: unknown) => assert.equal(e, limited));
      assert.deepEqual((await host.ciChecksOnSha("o/r", "2"))?.[0]?.failingTests, ["parses the config"], what);
      assert.deepEqual(downloads(), [2, 2], what);
    }
  });

  test("ciChecksOnSha keeps two repos' jobs with the same id apart (#1410)", async () => {
    const { host } = jobLogs((p) => `not ok 1 - ${p.owner}/${p.repo}\n`);
    for (const repo of ["o/r", "o/other", "o/r"]) assert.deepEqual((await host.ciChecksOnSha(repo, "2"))?.[0]?.failingTests, [repo]);
  });

  test("ciChecksOnSha remembers the last JOB_LOGS_KEPT jobs' failing tests, and drops the oldest past that (#1410)", async () => {
    const { host, downloads } = jobLogs(() => "not ok 1 - a\n");
    for (let id = 1; id <= JOB_LOGS_KEPT + 1; id++) await host.ciChecksOnSha("o/r", String(id));
    await host.ciChecksOnSha("o/r", "2");
    assert.equal(downloads().length, JOB_LOGS_KEPT + 1, "job 2 is still remembered");
    await host.ciChecksOnSha("o/r", "1");
    assert.equal(downloads().length, JOB_LOGS_KEPT + 2, "job 1, the oldest, was dropped");
  });

  test("rerunChecksOnSha re-runs the failed jobs of each workflow run once, re-requests another app's check, and leaves the rest (PBI 233)", async () => {
    const run = (id: number, name: string, conclusion: string, slug = "github-actions") => ({ id, name, status: "completed", conclusion, app: { slug } });
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        run(1, "lint", "success"), run(2, "ci", "failure"), run(3, "e2e", "failure"), run(4, "other", "failure", "circleci"),
      ] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}": () => ({ run_id: 77 }),
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs": () => ({}),
      "POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest": () => ({}),
    });
    assert.deepEqual(await host.rerunChecksOnSha!("o/r", "abc", ["ci", "e2e", "other"]), { rerun: ["other", "ci", "e2e"], refused: [] });
    // "ci" and "e2e" share workflow run 77: one re-run of its failed jobs, not a job re-run each that GitHub would refuse.
    assert.deepEqual(calls.filter((c) => c.route.startsWith("POST")).map((c) => [c.route, c.params.run_id ?? c.params.check_run_id]), [
      ["POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest", 4],
      ["POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs", 77],
    ]);
    assert.ok(!calls.some((c) => c.route.endsWith("/jobs/{job_id}/rerun")));
  });

  test("rerunChecksOnSha answers a partial re-run with the checks refused, and rejects only when none was re-run (PBI 233)", async () => {
    const run = (id: number, name: string, slug = "github-actions") => ({ id, name, status: "completed", conclusion: "failure", app: { slug } });
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [run(2, "ci"), run(3, "e2e"), run(4, "other", "circleci")] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}": (p) => ({ run_id: p.job_id === 2 ? 77 : 78 }),
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs": (p) => {
        if (p.run_id === 78) throw Object.assign(new Error("This workflow run is not retryable"), { status: 403 });
        return {};
      },
      "POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest": () => { throw new Error("Not Found"); },
    });
    assert.deepEqual(await host.rerunChecksOnSha!("o/r", "abc", ["ci", "e2e", "other"]), {
      rerun: ["ci"],
      refused: [
        { check: "other", reason: "Not Found" },
        { check: "e2e", reason: "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs: This workflow run is not retryable" },
      ],
    });
    const none = await host.rerunChecksOnSha!("o/r", "abc", ["e2e", "other"]).then(() => null, (e: unknown) => e);
    assert.match(String(none), /e2e: GitHub answered 403 to .+: This workflow run is not retryable/);
    // PBI 420: the rejection carries each check's reason, so the cell API can log one line per refused check.
    assert.deepEqual((none as { refused?: unknown }).refused, [
      { check: "other", reason: "Not Found" },
      { check: "e2e", reason: "GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs: This workflow run is not retryable" },
    ]);
  });

  test("rerunChecksOnSha throws GitHub's rate-limit refusal as it is, not as the host turning the re-run down (#826)", async () => {
    const limited = new RateLimited({ installation: "826", until: new Date("2026-12-24T14:30:00Z"), remaining: 0, limit: 5000 });
    const run = (id: number, name: string) => ({ id, name, status: "completed", conclusion: "failure", app: { slug: "github-actions" } });
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [run(2, "ci")] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}": () => ({ run_id: 77 }),
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs": () => { throw limited; },
    });
    assert.equal(await host.rerunChecksOnSha!("o/r", "abc", ["ci"]).then(() => null, (e: unknown) => e), limited);
    const { host: unread } = stubGitHub({ "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => { throw limited; } });
    assert.equal(await unread.rerunChecksOnSha!("o/r", "abc", ["ci"]).then(() => null, (e: unknown) => e), limited);
  });

  test("rerunChecksOnSha keeps the re-runs it started when the rate limit refuses a later one, counting that check refused (#826)", async () => {
    const limited = new RateLimited({ installation: "826", until: new Date("2026-12-24T14:30:00Z"), remaining: 0, limit: 5000 });
    const run = (id: number, name: string, slug = "github-actions") => ({ id, name, status: "completed", conclusion: "failure", app: { slug } });
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [run(4, "other", "circleci"), run(2, "ci"), run(3, "e2e")] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}": (p) => { if (p.job_id === 3) throw limited; return { run_id: 77 }; },
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs": () => { throw limited; },
      "POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest": () => ({}),
    });
    const answer = await host.rerunChecksOnSha!("o/r", "abc", ["ci", "e2e", "other"]);
    assert.deepEqual(answer.rerun, ["other"]);
    assert.deepEqual(answer.refused.map((x) => x.check).sort(), ["ci", "e2e"]);
  });

  test("rerunChecksOnSha refuses a check that didn't fail on the sha, and re-runs nothing (PBI 233)", async () => {
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        { id: 1, name: "lint", status: "completed", conclusion: "success" }, { id: 2, name: "ci", status: "completed", conclusion: "failure" },
      ] }),
    });
    await assert.rejects(host.rerunChecksOnSha!("o/r", "abc", ["ci", "lint"]), /no failed check named lint/);
    assert.ok(!calls.some((c) => c.route.startsWith("POST")));
  });

  test("rerunChecksOnSha refuses a check that was cancelled on the sha, since a cancelled run didn't fail (PBI 423)", async () => {
    const { host, calls } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        { id: 1, name: "e2e", status: "completed", conclusion: "cancelled" }, { id: 2, name: "ci", status: "completed", conclusion: "failure" },
      ] }),
    });
    await assert.rejects(host.rerunChecksOnSha!("o/r", "abc", ["e2e"]), /no failed check named e2e/);
    assert.ok(!calls.some((c) => c.route.startsWith("POST")));
  });

  test("rerunChecksOnSha refuses each named check, with GitHub's status and request, when GitHub refuses the read of the check runs (PBI 420)", async () => {
    const empty = () => Object.assign(new Error(""), { name: "HttpError", status: 403, response: { status: 403, data: "" } });
    const { host, calls } = stubGitHub({ "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => { throw empty(); } });
    const e = await host.rerunChecksOnSha!("o/r", "abc", ["ci", "e2e"]).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RerunRefused, String(e));
    const reason = "GitHub answered 403 to GET /repos/{owner}/{repo}/commits/{ref}/check-runs with no message";
    assert.deepEqual(e.refused, [{ check: "ci", reason }, { check: "e2e", reason }]);
    assert.ok(!calls.some((c) => c.route.startsWith("POST")));
    // A 5xx stays GitHub failing, so the cell API still answers 503.
    const down = Object.assign(new Error("Bad Gateway"), { name: "HttpError", status: 502 });
    const { host: h2 } = stubGitHub({ "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => { throw down; } });
    const e2 = await h2.rerunChecksOnSha!("o/r", "abc", ["ci"]).then(() => null, (x: unknown) => x);
    assert.equal(e2, down);
    assert.ok(githubFailed(e2));
  });

  test("rerunChecksOnSha marks a check whose re-run GitHub failed on to be asked again, and not one it turned down (#1019)", async () => {
    const run = (id: number, name: string) => ({ id, name, status: "completed", conclusion: "failure", app: { slug: "github-actions" } });
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [run(2, "ci"), run(3, "e2e")] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}": (p) => ({ run_id: p.job_id }),
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs": (p) => { throw Object.assign(new Error("no"), { name: "HttpError", status: p.run_id === 2 ? 502 : 403 }); },
    });
    const e = await host.rerunChecksOnSha!("o/r", "abc", ["ci", "e2e"]).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof RerunRefused, String(e));
    assert.deepEqual(e.refused.map((r) => [r.check, r.askAgain]), [["ci", true], ["e2e", undefined]]);
  });

  test("fakeRepoHost re-runs only checks that failed on the sha, and records each re-run", async () => {
    const fake = fakeRepoHost();
    fake.ciChecks.set("o/r@abc", [{ name: "ci", conclusion: "failure", url: "u" }, { name: "lint", conclusion: "success", url: "v" }]);
    assert.deepEqual(await fake.rerunChecksOnSha!("o/r", "abc", ["ci"]), { rerun: ["ci"], refused: [] });
    await assert.rejects(fake.rerunChecksOnSha!("o/r", "abc", ["lint"]));
    assert.deepEqual(fake.reruns, [{ key: "o/r@abc", checks: ["ci"] }]);
  });

  test("fakeRepoHost gives the checks set on a sha, and null for a sha with none", async () => {
    const fake = fakeRepoHost();
    fake.ciChecks.set("o/r@abc", [{ name: "ci", conclusion: "success", url: "u" }]);
    assert.deepEqual(await fake.ciChecksOnSha("o/r", "abc"), [{ name: "ci", conclusion: "success", url: "u" }]);
    assert.equal(await fake.ciChecksOnSha("o/r", "def"), null);
  });

  test("checksOnHead reads a head with no checks at all as pending", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => pr,
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [] }),
      "GET /repos/{owner}/{repo}/commits/{ref}/status": () => ({ total_count: 0 }),
    });
    assert.equal(await host.checksOnHead("o/r", 3), "pending");
  });

  test("onBranch is true when the branch is ahead of or at the sha, and false when diverged, behind or unknown", async () => {
    for (const [status, want] of [["ahead", true], ["identical", true], ["diverged", false], ["behind", false]] as const) {
      const { calls, host } = stubGitHub({ "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ status }) });
      assert.equal(await host.onBranch("o/r", "factory/pbi-1-r1", "abc"), want);
      assert.equal(calls[0].params.basehead, "abc...factory/pbi-1-r1");
    }
    assert.equal(await stubGitHub({}).host.onBranch("o/r", "main", "abc"), false);
  });

  test("checkRuns reads each check run's outcome and page, and a skipped or neutral one passes, and a cancelled one reads as cancelled (PBI 255)", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [
        { name: "test", status: "completed", conclusion: "failure", html_url: "u1" },
        { name: "lint", status: "completed", conclusion: "skipped", html_url: "u2" },
        { name: "bdd", status: "in_progress", conclusion: null, html_url: "u3" },
        { name: "build", status: "completed", conclusion: "timed_out", html_url: "u4" },
        { name: "e2e", status: "completed", conclusion: "cancelled", html_url: "u5" },
      ] }),
    });
    assert.deepEqual(await host.checkRuns("o/r", "abc"), [
      { name: "test", status: "failure", url: "u1" }, { name: "lint", status: "success", url: "u2" },
      { name: "bdd", status: "pending", url: "u3" }, { name: "build", status: "failure", url: "u4" },
      { name: "e2e", status: "cancelled", url: "u5" },
    ]);
  });

  test("checkLog reads the Actions job log of the named check run, and is null for an unknown check or a log that's gone (PBI 255)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [{ id: 31, name: "test" }, { id: 32, name: "bdd" }] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": (p) => (p.job_id === 31 ? "not ok 1 - a" : (() => { throw Object.assign(new Error("gone"), { status: 410 }); })()),
    });
    assert.equal(await host.checkLog("o/r", "abc", "test"), "not ok 1 - a");
    assert.equal(calls.find((c) => c.route.endsWith("/check-runs"))!.params.check_name, "test");
    assert.equal(await host.checkLog("o/r", "abc", "bdd"), null);
    assert.equal(await host.checkLog("o/r", "abc", "nope"), null);
  });

  test("checkLog gives each NUL in a job's log as U+FFFD, from a string or from bytes, so Postgres can store it (#1249)", async () => {
    const log = "✖ stores a\u0000b (1.2ms)\n\u0000";
    const want = "✖ stores a\uFFFDb (1.2ms)\n\uFFFD";
    for (const body of [log, new TextEncoder().encode(log).buffer]) {
      const { host } = stubGitHub({
        "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [{ id: 31, name: "test" }] }),
        "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": () => body,
      });
      assert.equal(await host.checkLog("o/r", "abc", "test"), want);
    }
  });

  test("checkLog throws a 403, an App without Actions: read, instead of reading it as no log (PBI 255)", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [{ id: 31, name: "test" }] }),
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs": () => { throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 }); },
    });
    await assert.rejects(host.checkLog("o/r", "abc", "test"), (e: { status?: number }) => e.status === 403);
  });

  test("firstParent is the commit's first parent, and null for a root commit (PBI 255)", async () => {
    const { host } = stubGitHub({ "GET /repos/{owner}/{repo}/commits/{ref}": (p) => ({ parents: p.ref === "m" ? [{ sha: "p1" }, { sha: "p2" }] : [] }) });
    assert.equal(await host.firstParent("o/r", "m"), "p1");
    assert.equal(await host.firstParent("o/r", "root"), null);
  });

  test("commitsAfter lists the branch's commits after the sha when it's ahead, and none when it's at, behind or off the sha", async () => {
    const ahead = stubGitHub({ "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ status: "ahead", total_commits: 2, commits: [commit("c2", "c1"), commit("c3", "c2")] }) });
    assert.deepEqual(await ahead.host.commitsAfter("o/r", "main", "c1"), ["c2", "c3"]);
    assert.equal(ahead.calls[0].params.basehead, "c1...main");
    for (const status of ["identical", "diverged", "behind"]) {
      const { host } = stubGitHub({ "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ status, commits: [{ sha: "x" }] }) });
      assert.deepEqual(await host.commitsAfter("o/r", "main", "c1"), []);
    }
    assert.deepEqual(await stubGitHub({}).host.commitsAfter("o/r", "main", "c1"), []);
  });

  test("commitsAfter follows the branch's first parents, leaving out a PR's commits that came in through a merge commit", async () => {
    // main: c1 -> m (merge of p2), p1 -> p2 branched from c1 and passed its own PR CI.
    const commits = [commit("p1", "c1"), commit("p2", "p1"), commit("m", "c1", "p2")];
    const { host } = stubGitHub({ "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ status: "ahead", total_commits: 3, commits }) });
    assert.deepEqual(await host.commitsAfter("o/r", "main", "c1"), ["m"]);
    // c2 landed on main while p1 was open: the line is c2, the merge, then c3, and p1 stays out.
    const later = [commit("c2", "c1"), commit("p1", "c1"), commit("m", "c2", "p1"), commit("c3", "m")];
    const { host: host2 } = stubGitHub({ "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ status: "ahead", total_commits: 4, commits: later }) });
    assert.deepEqual(await host2.commitsAfter("o/r", "main", "c1"), ["c2", "m", "c3"]);
  });

  test("commitsAfter reads the last pages when the branch is further ahead than one compare lists", async () => {
    const all = Array.from({ length: 300 }, (_, i) => commit(`c${i + 1}`, `c${i}`));
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/compare/{basehead}": (p) =>
        p.page ? { status: "ahead", total_commits: 300, commits: all.slice((p.page - 1) * p.per_page, p.page * p.per_page) } : { status: "ahead", total_commits: 300, commits: all.slice(0, 250) },
    });
    const got = await host.commitsAfter("o/r", "main", "c0");
    assert.equal(got.length, 200);
    assert.equal(got.at(-1), "c300");
    assert.deepEqual(calls.map((c) => c.params.page).filter(Boolean).sort(), [2, 3]);
  });

  // #1052: a compared or PR commit with its subject and committer time.
  const dated = (sha: string, subject: string, at: string, ...parents: string[]) => ({ ...commit(sha, ...parents), commit: { message: `${subject}\n\nbody`, committer: { date: at } } });

  test("branchCommits reads a merged item's commits from its PR once GitHub deleted its branch, base merges named (#1052)", async () => {
    const prCommits = [dated("a", "Write it", "2026-12-20T09:20:00Z", "m0"), dated("b", "Merge branch 'main'", "2026-12-20T10:00:00Z", "a", "m1"), dated("c", "Fix rounding", "2026-12-20T10:10:00Z", "b")];
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}": () => ({ default_branch: "main" }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits": (p) => (p.page === 1 ? prCommits : []),
    });
    const got = await host.branchCommits!("o/r", "factory/pbi-9-r1", 12);
    assert.deepEqual(got?.map((k) => [k.sha, k.subject, k.mergedBase]), [["a", "Write it", false], ["b", "Merge branch 'main'", true], ["c", "Fix rounding", false]]);
    assert.equal(got?.[1].at.toISOString(), "2026-12-20T10:00:00.000Z");
    assert.ok(calls.every((c) => !c.route.includes("compare")), "the deleted branch isn't compared");
    assert.equal(calls.find((c) => c.route.includes("pulls"))?.params.pull_number, 12);
  });

  test("branchCommits pages through a PR's commits (#1052)", async () => {
    const all = Array.from({ length: 150 }, (_, i) => dated(`c${i + 1}`, `Commit ${i + 1}`, "2026-12-20T09:00:00Z", `c${i}`));
    const { calls, host } = stubGitHub({ "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits": (p) => all.slice((p.page - 1) * p.per_page, p.page * p.per_page) });
    const got = await host.branchCommits!("o/r", "factory/pbi-9-r1", 12);
    assert.equal(got?.length, 150);
    assert.equal(got?.at(-1)?.sha, "c150");
    assert.deepEqual(calls.map((c) => c.params.page), [1, 2]);
  });

  test("branchCommits compares the branch when the run has no PR, and is null when the branch is gone too (#1052)", async () => {
    const commits = [dated("a", "Write it", "2026-12-20T09:20:00Z", "m0")];
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}": () => ({ default_branch: "main" }),
      "GET /repos/{owner}/{repo}/compare/{basehead}": (p) => { assert.equal(p.basehead, "main...factory/pbi-9-r1"); return { status: "ahead", total_commits: 1, commits }; },
    });
    assert.deepEqual((await host.branchCommits!("o/r", "factory/pbi-9-r1", null))?.map((k) => k.sha), ["a"]);
    // A PR GitHub no longer knows falls back to the branch.
    assert.deepEqual((await host.branchCommits!("o/r", "factory/pbi-9-r1", 12))?.map((k) => k.sha), ["a"]);
    const gone = stubGitHub({ "GET /repos/{owner}/{repo}": () => ({ default_branch: "main" }) });
    assert.equal(await gone.host.branchCommits!("o/r", "factory/pbi-9-r1", null), null);
  });

  test("branchCommits throws when GitHub fails another way, so it isn't read as no commits (#1052)", async () => {
    const { host } = stubGitHub({ "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits": () => { throw Object.assign(new Error("busy"), { status: 503 }); } });
    await assert.rejects(host.branchCommits!("o/r", "factory/pbi-9-r1", 12), /busy/);
  });

  test("fakeRepoHost's commitsAfter lists the commits after the sha on its branch, and none for a sha off it", async () => {
    const fake = fakeRepoHost();
    fake.branches.set("o/r@main", ["c1", "c2", "c3"]);
    assert.deepEqual(await fake.commitsAfter("o/r", "main", "c1"), ["c2", "c3"]);
    assert.deepEqual(await fake.commitsAfter("o/r", "main", "c3"), []);
    assert.deepEqual(await fake.commitsAfter("o/r", "main", "zz"), []);
  });
});

describe("refusedReason (PBI 420)", () => {
  const RERUN = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs";
  /** An error shaped as Octokit throws it. Octokit appends the documentation URL to an empty message. */
  const httpError = (status: number, message: string) => Object.assign(new Error(`${message} - https://docs.github.com/rest`), {
    name: "HttpError", status, response: { status, data: { message, documentation_url: "https://docs.github.com/rest" } },
  });

  test("an empty message names the status and the request GitHub refused", () => {
    assert.equal(refusedReason(httpError(403, ""), RERUN), `GitHub answered 403 to ${RERUN} with no message`);
  });

  test("a message of only blank lines and spaces counts as no message", () => {
    assert.equal(refusedReason(httpError(403, "  \n   \n"), RERUN), `GitHub answered 403 to ${RERUN} with no message`);
  });

  test("a message gives its first line with text in it, and the status", () => {
    assert.equal(refusedReason(httpError(422, "\n  \nThis workflow run is not completed\nSee the docs"), RERUN),
      `GitHub answered 422 to ${RERUN}: This workflow run is not completed`);
  });

  test("an error with no status gives its first line with text, or says the request failed with no message", () => {
    assert.equal(refusedReason(new Error("\nsocket hang up\nat x"), RERUN), "socket hang up");
    assert.equal(refusedReason(new Error(""), RERUN), `${RERUN} failed with no message`);
  });
});

describe("ownersOf", () => {
  const rules = [
    { pattern: "*", owners: ["@all"] },
    { pattern: "*.md", owners: ["@docs"] },
    { pattern: "/src/billing/", owners: ["@billing"] },
    { pattern: "apps/", owners: ["@apps"] },
  ];
  test("the last matching rule wins, and anchored, unanchored and directory patterns match as GitHub documents", () => {
    assert.deepEqual(ownersOf(rules, "src/a.ts"), ["@all"]);
    assert.deepEqual(ownersOf(rules, "deep/readme.md"), ["@docs"]);
    assert.deepEqual(ownersOf(rules, "src/billing/pay.ts"), ["@billing"]);
    assert.deepEqual(ownersOf(rules, "lib/src/billing/pay.ts"), ["@all"]);
    assert.deepEqual(ownersOf(rules, "x/apps/y.ts"), ["@apps"]);
  });

  test("a rule matches dotfiles and paths under dot directories, as gitignore rules do", () => {
    assert.deepEqual(ownersOf(rules, ".github/workflows/ci.yml"), ["@all"]);
    assert.deepEqual(ownersOf(rules, ".env"), ["@all"]);
    assert.deepEqual(ownersOf([{ pattern: "/docs/", owners: ["@docs"] }], "docs/.x"), ["@docs"]);
    assert.deepEqual(ownersOf([{ pattern: ".factory/", owners: ["@ops"] }], "a/.factory/config.yml"), ["@ops"]);
  });
});

describe("githubRepoHost merges (PBI 181)", () => {
  test("mergeView reads the merge state, head and body, and names each reviewer whose latest non-comment review approves", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ mergeable_state: "clean", head: { sha: "h1" }, body: "the body", title: "Add orders" }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [
        { state: "APPROVED", submitted_at: "2026-11-06T01:00:00Z", user: { login: "octo" } },
        { state: "COMMENTED", submitted_at: "2026-11-06T02:00:00Z", user: { login: "octo" } },
        { state: "APPROVED", submitted_at: "2026-11-06T01:00:00Z", user: { login: "kim" } },
        { state: "CHANGES_REQUESTED", submitted_at: "2026-11-06T03:00:00Z", user: { login: "kim" } },
        { state: "COMMENTED", submitted_at: "2026-11-06T03:00:00Z", user: { login: "lee" } },
        { state: "PENDING", submitted_at: null, user: { login: "pat" } },
      ],
    });
    assert.deepEqual(await host.mergeView("o/r", 3), {
      mergeState: "clean", headSha: "h1", body: "the body", approvedBy: ["octo"], title: "Add orders",
    });
  });

  test("mergeView reads no commits, and prCommitMessages reads each commit's message but a merge commit's, oldest first (#1132)", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ mergeable_state: "clean", head: { sha: "h1" }, body: "", title: "t" }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [],
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits": () => [
        { commit: { message: "Add order scenarios" }, parents: [{}] },
        { commit: { message: "Merge origin/main at 6b7dad1" }, parents: [{}, {}] },
        { commit: { message: "Make it pass [skip ci]" }, parents: [{}] },
      ],
    });
    await host.mergeView("o/r", 3);
    assert.ok(!calls.some((c) => c.route.endsWith("/commits")), "mergeView asked GitHub for the PR's commits");
    assert.deepEqual(await host.prCommitMessages("o/r", 3), ["Add order scenarios", "Make it pass [skip ci]"]);
  });

  test("mergeView reads a missing merge state or body as unknown and empty", async () => {
    const { host } = stubGitHub({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}": () => ({ head: { sha: "h1" }, body: null, title: "t" }),
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews": () => [],
    });
    assert.deepEqual(await host.mergeView("o/r", 3), { mergeState: "unknown", headSha: "h1", body: "", approvedBy: [], title: "t" });
  });

  test("mergePr squash-merges at the head it was given and returns the merge commit", async () => {
    const { calls, host } = stubGitHub({ "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge": () => ({ merged: true, sha: "m1" }) });
    assert.deepEqual(await host.mergePr("o/r", 3, { method: "squash", headSha: "h1" }), { merged: true, sha: "m1" });
    assert.deepEqual(calls[0].params, { owner: "o", repo: "r", pull_number: 3, merge_method: "squash", sha: "h1" });
  });

  test("mergePr sends the squash commit's title and message when it's given them (#1132)", async () => {
    const { calls, host } = stubGitHub({ "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge": () => ({ merged: true, sha: "m1" }) });
    await host.mergePr("o/r", 3, { method: "squash", headSha: "h1", commitTitle: "Add orders (#3)", commitMessage: "* Make it pass skip ci" });
    assert.deepEqual(calls[0].params, {
      owner: "o", repo: "r", pull_number: 3, merge_method: "squash", sha: "h1", commit_title: "Add orders (#3)", commit_message: "* Make it pass skip ci",
    });
  });

  test("mergePr returns GitHub's message when it refuses the merge, and throws on any other failure", async () => {
    for (const status of [405, 409, 422]) {
      const { host } = stubGitHub({
        "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge": () => {
          throw Object.assign(new Error("raw"), { status, response: { data: { message: "Head branch was modified. Review and try the merge again." } } });
        },
      });
      assert.deepEqual(await host.mergePr("o/r", 3, { method: "squash", headSha: "h1" }), { merged: false, reason: "Head branch was modified. Review and try the merge again." });
    }
    const { host } = stubGitHub({
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge": () => { throw Object.assign(new Error("boom"), { status: 500 }); },
    });
    await assert.rejects(host.mergePr("o/r", 3, { method: "squash", headSha: null }), /boom/);
  });
});

describe("logTail", () => {
  test("keeps the last 100 lines and a short log whole", () => {
    const log = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\r\n") + "\r\n";
    assert.equal(logTail(log), Array.from({ length: 100 }, (_, i) => `line ${i + 151}`).join("\n"));
    assert.equal(logTail("a\nb\n"), "a\nb");
  });

  test("cuts a long line and marks the cut", () => {
    const tail = logTail(`ok\n${"x".repeat(5_000_000)}\nend`);
    assert.deepEqual(tail.split("\n"), ["ok", `${"x".repeat(FAILED_LOG_LINE_CHARS)}…`, "end"]);
  });

  test("drops the oldest lines when 100 long lines outgrow the whole-tail cap", () => {
    const log = Array.from({ length: 100 }, (_, i) => `${i + 1} ${"y".repeat(1000)}`).join("\n");
    const tail = logTail(log);
    assert.ok(tail.length <= FAILED_LOG_CHARS);
    const lines = tail.split("\n");
    assert.ok(lines.at(-1)!.startsWith("100 "));
    assert.ok(lines.length < 100 && lines.length > 1);
  });
});

describe("githubRepoHost's merge check calls (#1073)", () => {
  const fail = (status: number) => () => { throw Object.assign(new Error(`${status}`), { status }); };

  test("holdsCommit reads whether the commit is ahead of or the same as the ancestor, and a commit GitHub doesn't know holds nothing", async () => {
    for (const [status, holds] of [["ahead", true], ["identical", true], ["behind", false], ["diverged", false]] as const) {
      const { calls, host } = stubGitHub({ "GET /repos/{owner}/{repo}/compare/{basehead}": () => ({ status }) });
      assert.equal(await host.holdsCommit!("o/r", "c0ffee1", "b4se002"), holds, status);
      assert.equal(calls[0].params.basehead, "b4se002...c0ffee1");
    }
    const { host } = stubGitHub({});
    assert.equal(await host.holdsCommit!("o/r", "c0ffee1", "b4se002"), false);
  });

  // The routes a merge check's branch move needs: each commit read answers a tree, and each new commit a sha in turn.
  const mergeRoutes = (refs: Record<string, (p: Record<string, any>) => unknown>, merged: unknown = { sha: "m3rg002" }) => {
    const made = ["scr4tch", "f1nal02"];
    return {
      "GET /repos/{owner}/{repo}/git/commits/{commit_sha}": (p: Record<string, any>) => ({ tree: { sha: `tree-of-${p.commit_sha}` } }),
      "POST /repos/{owner}/{repo}/git/commits": () => ({ sha: made.shift() }),
      "POST /repos/{owner}/{repo}/merges": () => merged,
      ...refs,
    };
  };

  test("mergeIntoBranch never pushes the branch at the base's tip or the head, and ends it on a merge of the two", async () => {
    const { calls, host } = stubGitHub(mergeRoutes({ "PATCH /repos/{owner}/{repo}/git/refs/{ref}": () => ({}) }));
    assert.equal(await host.mergeIntoBranch!({ repo: "o/r", branch: "merge-check/pr-57", baseSha: "b4se002", headSha: "c0ffee1" }), "f1nal02");
    const pushed = calls.filter((c) => c.route.includes("/git/refs")).map((c) => [c.params.ref, c.params.sha, c.params.force]);
    // Each push lands on a commit made here, so a run the next push cancels never sits on the base's tip or the head.
    assert.deepEqual(pushed, [["heads/merge-check/pr-57", "scr4tch", true], ["heads/merge-check/pr-57", "f1nal02", true]]);
    const made = calls.filter((c) => c.route === "POST /repos/{owner}/{repo}/git/commits").map((c) => [c.params.tree, c.params.parents]);
    assert.deepEqual(made, [["tree-of-b4se002", ["b4se002"]], ["tree-of-m3rg002", ["b4se002", "c0ffee1"]]]);
    const merge = calls.find((c) => c.route === "POST /repos/{owner}/{repo}/merges")!;
    assert.deepEqual([merge.params.base, merge.params.head], ["merge-check/pr-57", "c0ffee1"]);
  });

  test("mergeIntoBranch creates the branch at the scratch commit when it doesn't exist", async () => {
    const { calls, host } = stubGitHub(mergeRoutes({
      "PATCH /repos/{owner}/{repo}/git/refs/{ref}": (p) => { if (p.sha === "scr4tch") throw Object.assign(new Error("Reference does not exist"), { status: 422 }); return {}; },
      "POST /repos/{owner}/{repo}/git/refs": () => ({}),
    }));
    assert.equal(await host.mergeIntoBranch!({ repo: "o/r", branch: "merge-check/pr-57", baseSha: "b4se002", headSha: "c0ffee1" }), "f1nal02");
    const created = calls.find((c) => c.route === "POST /repos/{owner}/{repo}/git/refs")!;
    assert.deepEqual([created.params.ref, created.params.sha], ["refs/heads/merge-check/pr-57", "scr4tch"]);
  });

  test("mergeIntoBranch ends the branch on a merge of the pair with the base's tree when the base already holds the head", async () => {
    const { calls, host } = stubGitHub(mergeRoutes({ "PATCH /repos/{owner}/{repo}/git/refs/{ref}": () => ({}) }, null));
    assert.equal(await host.mergeIntoBranch!({ repo: "o/r", branch: "merge-check/pr-57", baseSha: "b4se002", headSha: "c0ffee1" }), "f1nal02");
    const made = calls.filter((c) => c.route === "POST /repos/{owner}/{repo}/git/commits").map((c) => [c.params.tree, c.params.parents]);
    // The last commit's parents are the pair, so branchMerge reads it as their merge and the next poll doesn't merge again.
    assert.deepEqual(made, [["tree-of-b4se002", ["b4se002"]], ["tree-of-b4se002", ["b4se002", "c0ffee1"]]]);
    const pushed = calls.filter((c) => c.route.includes("/git/refs")).map((c) => c.params.sha);
    assert.deepEqual(pushed, ["scr4tch", "f1nal02"]);
  });

  test("mergeIntoBranch deletes the branch and rethrows when GitHub can't merge the pair, and its scratch pushes skip CI", async () => {
    const { calls, host } = stubGitHub(mergeRoutes({
      "PATCH /repos/{owner}/{repo}/git/refs/{ref}": () => ({}),
      "POST /repos/{owner}/{repo}/merges": () => { throw Object.assign(new Error("Merge conflict"), { status: 409 }); },
      "DELETE /repos/{owner}/{repo}/git/refs/{ref}": () => ({}),
    }));
    await assert.rejects(host.mergeIntoBranch!({ repo: "o/r", branch: "merge-check/pr-57", baseSha: "b4se002", headSha: "c0ffee1" }), { status: 409 });
    const deleted = calls.find((c) => c.route === "DELETE /repos/{owner}/{repo}/git/refs/{ref}")!;
    assert.equal(deleted.params.ref, "heads/merge-check/pr-57");
    const scratch = calls.find((c) => c.route === "POST /repos/{owner}/{repo}/git/commits")!;
    assert.match(scratch.params.message, /\[skip ci\]/);
    const merge = calls.find((c) => c.route === "POST /repos/{owner}/{repo}/merges")!;
    assert.match(merge.params.commit_message, /\[skip ci\]/);
  });

  test("branchMerge answers the tip and the pair a merge tip merged, nulls for a tip that is no merge, and null for no branch", async () => {
    const tip = (parents: string[]) => stubGitHub({
      "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ object: { sha: "m3rg002" } }),
      "GET /repos/{owner}/{repo}/git/commits/{commit_sha}": () => ({ parents: parents.map((sha) => ({ sha })) }),
    }).host;
    assert.deepEqual(await tip(["b4se002", "c0ffee1"]).branchMerge!("o/r", "merge-check/pr-57"), { sha: "m3rg002", baseSha: "b4se002", headSha: "c0ffee1" });
    assert.deepEqual(await tip(["b4se002"]).branchMerge!("o/r", "merge-check/pr-57"), { sha: "m3rg002", baseSha: null, headSha: null });
    assert.equal(await stubGitHub({}).host.branchMerge!("o/r", "merge-check/pr-57"), null);
  });

  test("deleteBranch deletes the ref, and one that is already gone changes nothing", async () => {
    const { calls, host } = stubGitHub({ "DELETE /repos/{owner}/{repo}/git/refs/{ref}": () => ({}) });
    await host.deleteBranch!("o/r", "merge-check/pr-57");
    assert.equal(calls[0].params.ref, "heads/merge-check/pr-57");
    await stubGitHub({ "DELETE /repos/{owner}/{repo}/git/refs/{ref}": fail(422) }).host.deleteBranch!("o/r", "merge-check/pr-57");
    await stubGitHub({}).host.deleteBranch!("o/r", "merge-check/pr-57");
  });

  test("checkAttempts counts every run of the named check on the commit, its re-runs included", async () => {
    const { calls, host } = stubGitHub({
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs": () => ({ check_runs: [{ name: "merge-check" }, { name: "merge-check" }, { name: "merge-check-x" }] }),
    });
    assert.equal(await host.checkAttempts!("o/r", "m3rg002", "merge-check"), 2);
    assert.deepEqual([calls[0].params.check_name, calls[0].params.filter], ["merge-check", "all"]);
  });
});
