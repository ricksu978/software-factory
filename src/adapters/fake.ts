import { CLAIM_MARKER, OPT_IN_LABEL, type ContractTarget } from "./contract.ts";
import { type ChangeCause, loginKey, type CheckRun, type FailedCheck, type MergeState, newestCause, notApprovedOver, standingSummaries, THREAD_SETTLE_MS, withoutFactoryThreads, type FactoryItem, type CiCheck, type CiStatus, type CloseReason, type DiffRange, type LineComment, type RepoHost, type ReviewComment } from "./types.ts";

/**
 * An in-memory backlog for tests. Its cursor is a change counter, so listEligible returns only items changed since the
 * last cursor. It has no webhooks, so parseWebhook ignores everything. Each item fileItem files is listed in `filed`,
 * by external id, once, so a test can read what the factory filed (PBI 255). It records how each issue was closed, as
 * GitHub does (PBI 426): `close`, the factory's own, closes as completed, and a test closes one as a person would with
 * `closeAs`, or reopens one with `reopen`.
 */
export function fakeBacklog(): ContractTarget & {
  setDependencies(externalId: string, open: string[]): void;
  filed: string[];
  closeAs(externalId: string, reason: CloseReason): Promise<void>;
  reopen(externalId: string): Promise<void>;
} {
  const items = new Map<string, FactoryItem & { seq: number }>();
  const filed: string[] = [];
  const filedByKey = new Map<string, string>();
  const comments = new Map<string, { body: string; key: string }[]>();
  const dependencies = new Map<string, string[]>();
  const closedAs = new Map<string, CloseReason>();
  let seq = 0;

  const get = (id: string) => {
    const item = items.get(id);
    if (!item) throw new Error(`no item ${id}`);
    return item;
  };
  const touch = (id: string, change: (item: FactoryItem) => void) => {
    const item = get(id);
    change(item);
    item.seq = ++seq;
    // Always later than before, even within one millisecond, so a test can't miss a change of updatedAt.
    item.updatedAt = new Date(Math.max(Date.now(), Date.parse(item.updatedAt) + 1)).toISOString();
  };
  // Items go in and out as deep copies, so neither a caller's arrays nor a returned item can reach the stored state.
  const copy = ({ seq: _, ...item }: FactoryItem & { seq: number }): FactoryItem => structuredClone(item);
  let lastAutoId = 0;
  const autoId = () => {
    do lastAutoId++;
    while (items.has(String(lastAutoId)));
    return String(lastAutoId);
  };

  return {
    adapter: {
      capabilities: { webhooks: false },
      async listEligible(cursor) {
        const since = Number(cursor ?? 0);
        const changed = [...items.values()].filter((i) => i.seq > since && !i.closed && i.labels.includes(OPT_IN_LABEL));
        return { items: changed.map(copy), cursor: String(seq) };
      },
      async getItem(id) {
        const item = items.get(id);
        return item ? copy(item) : null;
      },
      async readIssue(id) {
        const item = items.get(id);
        if (!item) throw new Error(`no issue ${id}`);
        const reason = item.closed ? closedAs.get(id) : undefined;
        return { closed: item.closed, labels: [...item.labels], ...(reason ? { closedAs: reason } : {}) };
      },
      async openDependencies(id) {
        return [...(dependencies.get(id) ?? [])];
      },
      async claim(id) {
        touch(id, (i) => {
          if (!i.labels.includes(CLAIM_MARKER)) i.labels.push(CLAIM_MARKER);
        });
      },
      async release(id) {
        touch(id, (i) => {
          i.labels = i.labels.filter((l) => l !== CLAIM_MARKER);
        });
      },
      async comment(id, body, key) {
        get(id);
        const list = comments.get(id) ?? [];
        if (list.some((c) => c.key === key)) return;
        list.push({ body, key });
        comments.set(id, list);
        // A new comment bumps the item's updatedAt, as it does on GitHub.
        touch(id, () => {});
      },
      async setStatus(id, status) {
        touch(id, (i) => {
          i.status = status;
        });
      },
      async linkPr(id, prUrl) {
        touch(id, (i) => {
          i.fields.pr = prUrl;
        });
      },
      async close(id) {
        touch(id, (i) => {
          i.closed = true;
        });
        closedAs.set(id, "completed");
      },
      async fileItem({ title, body, labels, repo }, key) {
        const known = filedByKey.get(key);
        if (known) return known;
        const externalId = autoId();
        items.set(externalId, {
          sourceId: "fake", externalId, title, body, acceptanceCriteria: [], labels: [...new Set([...labels, OPT_IN_LABEL])], status: "Backlog", rank: items.size + 1,
          repo, fields: {}, closed: false, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), seq: ++seq,
        });
        filedByKey.set(key, externalId);
        filed.push(externalId);
        return externalId;
      },
      parseWebhook() {
        return { kind: "ignored" };
      },
    },
    filed,
    async seed(partial) {
      // Seeding an explicit id that exists replaces that item, which is how a test edits one.
      const externalId = partial.externalId ?? autoId();
      items.set(externalId, {
        sourceId: "fake", title: `item ${externalId}`, body: "", acceptanceCriteria: ["it works"], labels: [OPT_IN_LABEL],
        status: "Backlog", rank: items.size + 1, repo: null, fields: {}, closed: false, updatedAt: new Date().toISOString(),
        ...structuredClone(partial), externalId, seq: ++seq,
      });
      return externalId;
    },
    async comments(id) {
      return (comments.get(id) ?? []).map((c) => c.body);
    },
    setDependencies(id, open) {
      dependencies.set(id, [...open]);
    },
    async closeAs(id, reason) {
      touch(id, (i) => {
        i.closed = true;
      });
      closedAs.set(id, reason);
    },
    async reopen(id) {
      touch(id, (i) => {
        i.closed = false;
      });
      closedAs.delete(id);
    },
  };
}

type FakePr = {
  number: number; repo: string; branch: string; base: string; title: string; body: string; headSha: string | null;
  open: boolean; merged: boolean; mergeSha: string | null; mergeable: boolean | null; reviewers: string[]; comments: string[];
  reviews: { state: "changes_requested" | "approved" | "commented"; submittedAt: string; author: string; body?: string }[];
  /** PBI 181: what GitHub reports as the PR's merge state. Unset, it reads `unknown`, so no PR merges by accident. */
  mergeState?: MergeState;
  /** PBI 181: the commit a merge of this PR makes. Unset, `merge-<number>`. */
  mergeAs?: string;
  /** PBI 181: GitHub's messages for the next merges it refuses, the first one first. */
  refusals?: string[];
};
/** A merge mergePr was asked for, and what it answered. */
type MergeCall = { repo: string; prNumber: number; method: string; headSha: string | null; merged: boolean };
/** CI's verdict on a commit, as checksOnSha answers it; a commit with no entry answers `none`. */
type Status = Exclude<CiStatus, "none">;
/** A review postReview recorded. Its event is always COMMENT, as on GitHub. */
type PostedReview = { repo: string; prNumber: number; commitSha: string; body: string; comments: LineComment[]; event: "COMMENT" };

/**
 * An in-memory RepoHost for the tests in Tasks 7 to 17. Tests set its state directly: PRs, check results by
 * `repo@sha` and their failed checks' detail in `failedChecks`, files by `repo@ref:path`, default branch heads, each branch's commits by `repo@branch`, and review
 * comments by `repo#number`. A sha with no check result has no checks at all. A comment marked `resolved` sits in a
 * resolved thread, and openReviewComments leaves it out. An open one with a `submittedAt` counts in prState as
 * GitHub's does: on an open PR, from a trusted login in any case, once it has stood for THREAD_SETTLE_MS. A review that
 * requests changes counts when it has a body, or when a comment outside the factory's threads carries its author and
 * `submittedAt`, which is how the fake ties a comment to its review.
 * It records each review postReview posts in `postedReviews`, and as a `commented` review by `factory[bot]` in the PR's `reviews`, and each thread resolveThread resolves in `resolvedThreads`,
 * once, so the engine's tests can read what a stage posted. Each line comment a posted review carries opens a thread by
 * `factory[bot]` in `reviewComments`, which postReview returns. diffLines answers from `diffs`, by `repo#number@sha`, and
 * with null for a commit it holds no diff for, as GitHub's does when it can't give the whole diff (PBI 266). When
 * `branches` holds the PR's branch, it refuses a commit that line doesn't hold, naming it, as GitHub does (PBI 727).
 * PBI 255: each commit's check runs by `repo@sha` in `runs`, a check's log by `repo@sha:check` in `logs`, and each
 * commit's first parent by `repo@sha` in `parents`.
 */
export function fakeRepoHost(): RepoHost & {
  prs: FakePr[];
  checks: Map<string, Status>;
  failedChecks: Map<string, FailedCheck[]>;
  /** The names of the checks still pending, by `repo@sha`. A sha with none set has none pending. */
  pendingChecks: Map<string, string[]>;
  /** The named checks CI reported, by `repo@sha` (PBI 229). */
  ciChecks: Map<string, CiCheck[]>;
  /** Each re-run asked for, as `<repo>@<sha>` with the checks named (PBI 233). */
  reruns: { key: string; checks: string[] }[];
  files: Map<string, string>;
  heads: Map<string, string>;
  branches: Map<string, string[]>;
  reviewComments: Map<string, (ReviewComment & { resolved?: boolean; submittedAt?: string })[]>;
  postedReviews: PostedReview[];
  resolvedThreads: { repo: string; threadId: string }[];
  diffs: Map<string, DiffRange[]>;
  mergeCalls: MergeCall[];
  runs: Map<string, CheckRun[]>;
  logs: Map<string, string>;
  parents: Map<string, string>;
  /** The permissions the App lacks, by repo (PBI 264). A repo not here lacks none. */
  permissionsMissing: Map<string, string[]>;
} {
  const diffs = new Map<string, DiffRange[]>();
  const mergeCalls: MergeCall[] = [];
  const permissionsMissing = new Map<string, string[]>();
  const postedReviews: PostedReview[] = [];
  const resolvedThreads: { repo: string; threadId: string }[] = [];
  let openedThreads = 0;
  const prs: FakePr[] = [];
  const checks = new Map<string, Status>();
  const failedChecks = new Map<string, FailedCheck[]>();
  const pendingChecks = new Map<string, string[]>();
  const ciChecks = new Map<string, CiCheck[]>();
  const reruns: { key: string; checks: string[] }[] = [];
  const files = new Map<string, string>();
  const heads = new Map<string, string>();
  const branches = new Map<string, string[]>();
  const reviewComments = new Map<string, (ReviewComment & { resolved?: boolean; submittedAt?: string })[]>();
  const runs = new Map<string, CheckRun[]>();
  const logs = new Map<string, string>();
  const parents = new Map<string, string>();
  const pr = (repo: string, n: number) => {
    const found = prs.find((p) => p.repo === repo && p.number === n);
    if (!found) throw new Error(`no PR ${repo}#${n}`);
    return found;
  };
  const url = (p: FakePr) => `https://github.com/${p.repo}/pull/${p.number}`;
  /** A file's text at a commit: the nearest commit at or below it, by `parents`, that holds the file (PBI 412). */
  const fileAt = (repo: string, sha: string, path: string): string | null => {
    for (let at: string | undefined = sha; at; at = parents.get(`${repo}@${at}`)) {
      const text = files.get(`${repo}@${at}:${path}`);
      if (text !== undefined) return text;
    }
    return null;
  };

  return {
    prs,
    checks,
    failedChecks,
    pendingChecks,
    ciChecks,
    reruns,
    files,
    heads,
    branches,
    reviewComments,
    postedReviews,
    resolvedThreads,
    diffs,
    mergeCalls,
    runs,
    logs,
    parents,
    permissionsMissing,
    async cellToken(repo) {
      return { token: `fake-token-${repo}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    },
    async missingPermissions(repo) {
      return [...(permissionsMissing.get(repo) ?? [])];
    },
    async openOrUpdatePr({ repo, branch, base, title, body }) {
      const open = prs.find((p) => p.repo === repo && p.branch === branch && p.open);
      if (open) {
        Object.assign(open, { base, title, body });
        return { number: open.number, url: url(open) };
      }
      const created: FakePr = {
        number: prs.length + 1, repo, branch, base, title, body, headSha: null, open: true, merged: false,
        mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
      };
      prs.push(created);
      return { number: created.number, url: url(created) };
    },
    async checksOnHead(repo, n) {
      const head = pr(repo, n).headSha;
      return (head && checks.get(`${repo}@${head}`)) || "pending";
    },
    async checksOnSha(repo, sha) {
      return checks.get(`${repo}@${sha}`) ?? "none";
    },
    async failedChecksOnSha(repo, sha) {
      return failedChecks.get(`${repo}@${sha}`) ?? [];
    },
    async pendingChecksOnSha(repo, sha) {
      return [...(pendingChecks.get(`${repo}@${sha}`) ?? [])];
    },
    async ciChecksOnSha(repo, sha) {
      return ciChecks.get(`${repo}@${sha}`) ?? null;
    },
    async rerunChecksOnSha(repo, sha, names) {
      const failed = (ciChecks.get(`${repo}@${sha}`) ?? []).filter((c) => c.conclusion === "failure").map((c) => c.name);
      const not = names.filter((n) => !failed.includes(n));
      if (not.length) throw new Error(`${not.join(", ")} didn't fail on ${sha}`);
      reruns.push({ key: `${repo}@${sha}`, checks: [...names] });
      return { rerun: [...names], refused: [] };
    },
    async onBranch(repo, branch, sha) {
      return branches.get(`${repo}@${branch}`)?.includes(sha) ?? false;
    },
    async commitsAfter(repo, branch, sha) {
      // `branches` holds a branch's first-parent line, so there are no merged-in PR commits to leave out.
      const list = branches.get(`${repo}@${branch}`) ?? [];
      const at = list.indexOf(sha);
      return at < 0 ? [] : list.slice(at + 1);
    },
    async requestReviewers(repo, n, fallback) {
      pr(repo, n).reviewers = [...fallback];
      return [...fallback];
    },
    async prState(repo, n, trustedLogins, trustedBot) {
      const p = pr(repo, n);
      const settled = Date.now() - THREAD_SETTLE_MS;
      const trusted = new Set(trustedLogins.map(loginKey));
      const own = withoutFactoryThreads(p.open ? reviewComments.get(`${repo}#${n}`) ?? [] : [], trustedBot);
      const open = own.filter((c) => !c.resolved && c.submittedAt && Date.parse(c.submittedAt) <= settled && trusted.has(loginKey(c.author)));
      // A comment belongs to the review its author submitted at its submittedAt. Only one in a thread still unresolved
      // gives the review text (PBI 258).
      const withText = (r: FakePr["reviews"][number]) => (r.body ?? "").trim() !== "" || own.some((c) => !c.resolved && c.submittedAt === r.submittedAt && loginKey(c.author) === loginKey(r.author));
      const cause = newestCause<Exclude<ChangeCause, { kind: "not_mergeable" | "ci_failed" }>>([
        // A change request its reviewer approved over asks for nothing (PBI 490).
        ...notApprovedOver(p.reviews.filter((r) => r.state === "changes_requested" && trusted.has(loginKey(r.author)) && withText(r)),
          p.reviews.filter((r) => r.state === "approved"))
          .map((r) => ({ kind: "review" as const, author: r.author, body: r.body ?? "", submittedAt: r.submittedAt })),
        ...open.map((c) => ({ kind: "thread_comment" as const, threadId: c.threadId, author: c.author, body: c.body, submittedAt: c.submittedAt! })),
      ]);
      return { merged: p.merged, mergeSha: p.mergeSha, open: p.open, mergeable: p.mergeable, headSha: p.headSha, lastChangesRequestedAt: cause?.submittedAt ?? null, lastChangesRequested: cause };
    },
    async closePr(repo, n, comment) {
      const p = pr(repo, n);
      p.open = false;
      p.comments.push(comment);
    },
    async readFile(repo, ref, path) {
      return files.get(`${repo}@${ref}:${path}`) ?? null;
    },
    async commitFiles({ repo, branch, files: changed }) {
      // A branch's line in `branches`, oldest first: the new commit goes on its head, holding the files given. When every
      // file already reads the same at the head, no commit is added and the head is answered (PBI 412).
      const line = branches.get(`${repo}@${branch}`);
      if (!line?.length) throw new Error(`no branch ${branch} in ${repo}`);
      const top = line.at(-1)!;
      if (changed.every((f) => fileAt(repo, top, f.path) === f.text)) return top;
      const sha = `commit-${branch}-${line.length + 1}`;
      parents.set(`${repo}@${sha}`, line.at(-1)!);
      for (const f of changed) files.set(`${repo}@${sha}:${f.path}`, f.text);
      line.push(sha);
      return sha;
    },
    async defaultBranchSha(repo) {
      const head = heads.get(repo);
      if (!head) throw new Error(`no default branch head for ${repo}`);
      return head;
    },
    async openReviewComments(repo, n) {
      const comments = (reviewComments.get(`${repo}#${n}`) ?? []).filter((c) => !c.resolved).map(({ resolved: _, submittedAt: __, ...c }) => c);
      const reviews = [...(prs.find((p) => p.repo === repo && p.number === n)?.reviews ?? [])]
        .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
        .map((r, i) => ({ id: `review-${i + 1}`, author: r.author, state: r.state, body: r.body ?? "" }));
      return [...comments, ...standingSummaries(reviews)];
    },
    async replyToThread(repo, threadId, body) {
      const key = [...reviewComments.keys()].find((k) => k.startsWith(`${repo}#`) && reviewComments.get(k)!.some((c) => c.threadId === threadId));
      if (!key) throw new Error(`no review thread ${threadId} in ${repo}`);
      const thread = reviewComments.get(key)!.find((c) => c.threadId === threadId)!;
      reviewComments.get(key)!.push({ threadId, path: thread.path, line: thread.line, author: "factory[bot]", body });
    },
    async commentOnPr(repo, n, body) {
      pr(repo, n).comments.push(body);
    },
    async prReviews(repo, n) {
      return [...pr(repo, n).reviews].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
        .map((r, i) => ({ id: `review-${i + 1}`, author: r.author, state: r.state, body: r.body ?? "" }));
    },
    async postReview({ repo, prNumber, commitSha, body, comments }) {
      postedReviews.push({ repo, prNumber, commitSha, body, comments: comments.map(({ path, line, body }) => ({ path, line, body })), event: "COMMENT" });
      // The review is one of the PR's, by the factory's bot, as on GitHub (PBI 318).
      prs.find((p) => p.repo === repo && p.number === prNumber)?.reviews.push({ state: "commented", submittedAt: new Date().toISOString(), author: "factory[bot]", body });
      // Each line comment opens a thread by the factory's bot, as on GitHub.
      const key = `${repo}#${prNumber}`;
      const threads = comments.map(({ path, line, body }) => ({ threadId: `review-thread-${++openedThreads}`, path, line, body }));
      if (threads.length) reviewComments.set(key, [...(reviewComments.get(key) ?? []), ...threads.map((t) => ({ ...t, author: "factory[bot]" }))]);
      return { threads };
    },
    async diffLines(repo, prNumber, commitSha) {
      // As GitHub does, it can't give the diff of a commit the PR's branch on it doesn't hold, as one the cell hasn't
      // pushed (PBI 727). A PR whose branch has no line in `branches` answers from `diffs` alone.
      const p = prs.find((x) => x.repo === repo && x.number === prNumber);
      const line = p ? branches.get(`${repo}@${p.branch}`) : undefined;
      if (line && !line.includes(commitSha)) throw new Error(`The repo host doesn't have commit ${commitSha}, so it can't give PR ${repo}#${prNumber}'s diff there.`);
      return diffs.get(`${repo}#${prNumber}@${commitSha}`)?.map((r) => ({ ...r })) ?? null;
    },
    async resolveThread(repo, threadId) {
      const thread = [...reviewComments.entries()].find(([k, cs]) => k.startsWith(`${repo}#`) && cs.some((c) => c.threadId === threadId))?.[1]
        .filter((c) => c.threadId === threadId);
      if (!thread) throw new Error(`no review thread ${threadId} in ${repo}`);
      if (thread.every((c) => c.resolved)) return;
      for (const c of thread) c.resolved = true;
      resolvedThreads.push({ repo, threadId });
    },
    async mergeView(repo, n) {
      const p = pr(repo, n);
      const latest = new Map<string, { author: string; state: string }>();
      for (const r of [...p.reviews].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))) {
        if (r.state !== "commented") latest.set(loginKey(r.author), r);
      }
      const approvedBy = [...latest.values()].filter((r) => r.state === "approved").map((r) => r.author);
      return { mergeState: p.mergeState ?? "unknown", headSha: p.headSha, body: p.body, approvedBy };
    },
    // Merges any open PR it isn't told to refuse, as an admin's token could, so only the factory's own checks hold one.
    async mergePr(repo, n, { method, headSha }) {
      const p = pr(repo, n);
      const refusal = p.refusals?.shift()
        ?? (!p.open ? "Pull Request is not mergeable" : headSha !== null && headSha !== p.headSha ? "Head branch was modified. Review and try the merge again." : null);
      mergeCalls.push({ repo, prNumber: n, method, headSha, merged: refusal === null });
      if (refusal !== null) return { merged: false, reason: refusal };
      Object.assign(p, { open: false, merged: true, mergeSha: p.mergeAs ?? `merge-${n}` });
      return { merged: true, sha: p.mergeSha! };
    },
    async checkRuns(repo, sha) {
      return structuredClone(runs.get(`${repo}@${sha}`) ?? []);
    },
    async checkLog(repo, sha, check) {
      return logs.get(`${repo}@${sha}:${check}`) ?? null;
    },
    async firstParent(repo, sha) {
      return parents.get(`${repo}@${sha}`) ?? null;
    },
  };
}
