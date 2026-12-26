// GitHub as a RepoHost. The control plane runs it on the App's installation token; a cell gets only the PR methods
// it needs, on the short-lived token from /github-token (Run contract 6).
export type { CellPacing } from "./rate-limit.ts";
import { cellClient, rateLimited, type CellPacing } from "./rate-limit.ts";
import { githubFailed } from "./errors.ts";
import { matchesPath } from "../../core/glob.ts";
import { failingTests } from "../../core/failing-tests.ts";
import { type ChangeCause, factoryThread, LOGGED_CHECKS, logTail, newestCause, notApprovedOver, standingSummaries, THREAD_SETTLE_MS, type CheckRun, type CiCheck, type CiStatus, type DiffRange, type FailedCheck, type MergeState, type RepoHost, type ReportedCheck, RerunRefused, type RefusedCheck, type RerunAnswer, type Review, type ReviewComment, withoutNul } from "../types.ts";

/** The slice of an Octokit client this module uses, so tests can pass a stub. */
export type GitHubClient = {
  request(route: string, params?: Record<string, unknown>): Promise<{ data: any }>;
  graphql<T = any>(query: string, vars?: Record<string, unknown>): Promise<T>;
};
/** The slice of `@octokit/app`'s App this module uses. */
export type AppLike = {
  octokit: Pick<GitHubClient, "request">;
  getInstallationOctokit(installationId: number): Promise<unknown>;
};

// A cell token can push code, open a PR, comment, and post and resolve the PR review stage's own review threads. With nothing on statuses or checks it can't mark its own PR
// green, which only the control plane's risk-approval check may do (spec §9). Without an explicit set, GitHub gives
// the token every permission the App holds.
export const CELL_PERMISSIONS = { contents: "write", pull_requests: "write", issues: "write" } as const;
/** PBI 1076: a cache fill only clones, so its token reads contents and does nothing else. */
export const READ_PERMISSIONS = { contents: "read" } as const;

const LEVEL = { read: 1, write: 2, admin: 3 } as Record<string, number>;

/**
 * Each of CELL_PERMISSIONS the installation holds below the level asked, as "name: level" (PBI 264). The readiness
 * gate needs the same set: it comments on and edits issues, and the cell it hands an item to pushes and opens a PR.
 */
export function permissionsMissing(granted: Record<string, string> | undefined): string[] {
  return Object.entries(CELL_PERMISSIONS)
    .filter(([name, level]) => (LEVEL[granted?.[name] ?? ""] ?? 0) < LEVEL[level])
    .map(([name, level]) => `${name}: ${level}`);
}

const COMPARE_PAGE = 100;
type CompareCommit = { sha: string; parents?: { sha: string }[] };

/**
 * The first-parent line from the branch head back to `sha`, oldest first. The head is the newest listed commit no
 * other listed commit has as a parent. A commit that came in through a merge commit's second parent isn't on it.
 */
export function firstParentLine(commits: CompareCommit[], sha: string): string[] {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const parents = new Set(commits.flatMap((c) => (c.parents ?? []).map((p) => p.sha)));
  const head = commits.findLast((c) => !parents.has(c.sha));
  const line: string[] = [];
  for (let c = head; c && c.sha !== sha; c = bySha.get(c.parents?.[0]?.sha ?? "")) line.push(c.sha);
  return line.reverse();
}

/** #1052: a compared commit with what branchCommitLine reads of it. */
type ComparedCommit = CompareCommit & { commit?: { message?: string; committer?: { date?: string } | null } };

/**
 * #1052: the branch's first-parent line among the commits a compare of the base with the branch lists, oldest first,
 * each with its subject, its committer time, and whether it merged the base: a merge whose other parent isn't listed,
 * so the base holds it. ponytail: a compare cut to its newest pages can't list an old parent, so a merge of an old
 * branch commit would read as a base merge; the Retro only reads it.
 */
export function branchCommitLine(commits: ComparedCommit[]): { sha: string; subject: string; at: Date; mergedBase: boolean }[] {
  const listed = new Set(commits.map((c) => c.sha));
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  return firstParentLine(commits, "").map((sha) => {
    const c = bySha.get(sha)!;
    return {
      sha,
      subject: (c.commit?.message ?? "").split("\n")[0],
      at: new Date(c.commit?.committer?.date ?? 0),
      mergedBase: (c.parents ?? []).slice(1).some((p) => !listed.has(p.sha)),
    };
  });
}

/**
 * The new-side line ranges of one file's unified-diff patch, one per hunk, context lines included, since GitHub places
 * a line comment on any line a hunk shows (PBI 266). A hunk that only deletes shows no new-side line.
 */
export function hunkRanges(path: string, patch: string): DiffRange[] {
  const out: DiffRange[] = [];
  for (const m of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const from = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) out.push({ path, from, to: from + count - 1 });
  }
  return out;
}

/** GitHub lists at most this many of a PR's commits. */
const PR_COMMITS = 250;

/** GitHub's compare lists at most this many files, so a diff that reaches it may be cut short. */
const COMPARE_FILES = 300;

const split = (repo: string) => {
  const [owner, name] = repo.split("/");
  return { owner, repo: name };
};
const notFound = (e: unknown) => (e as { status?: number }).status === 404;

type PrMethods = Pick<RepoHost, "openOrUpdatePr" | "requestReviewers" | "replyToThread" | "commentOnPr" | "prState"
  | "openReviewComments" | "prReviews" | "postReview" | "resolveThread" | "diffLines">;

const REPLY = `mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } } }`;

/** An answer GitHub gave only in part, shaped as Octokit's error for a 502 so githubFailed reads it as GitHub failing. */
function githubIncomplete(message: string): Error {
  return Object.assign(new Error(message), { name: "HttpError", status: 502 });
}

function prMethods(client: () => Promise<GitHubClient>): PrMethods {
  return {
    async replyToThread(_repo, threadId, body) {
      await (await client()).graphql(REPLY, { thread: threadId, body });
    },

    async commentOnPr(repo, prNumber, body) {
      await (await client()).request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...split(repo), issue_number: prNumber, body });
    },

    async openReviewComments(repo, prNumber) {
      const r = split(repo);
      const res = await (await client()).graphql<any>(THREADS, { owner: r.owner, repo: r.repo, number: prNumber });
      const threads = res.repository.pullRequest.reviewThreads.nodes as { id: string; isResolved: boolean; path: string; line: number | null; comments: { nodes: { author: Author; body: string }[] } }[];
      const comments = threads.filter((t) => !t.isResolved).flatMap((t) =>
        t.comments.nodes.map((c): ReviewComment => ({ threadId: t.id, path: t.path, line: t.line, author: authorLogin(c.author), body: c.body })),
      );
      // ponytail: one page of 100 reviews, oldest first, as in prState; a PR with more would miss the newest summaries.
      const reviews = (res.repository.pullRequest.reviews.nodes as { id: string; state: string; body: string; author: Author }[])
        .filter((v) => v.state !== "PENDING")
        .map((v): Review => ({ id: v.id, author: authorLogin(v.author), state: v.state.toLowerCase() as Review["state"], body: v.body }));
      return [...comments, ...standingSummaries(reviews)];
    },

    async prReviews(repo, prNumber) {
      // ponytail: one page of 100 reviews, oldest first, as in prState; past that the newest rounds go uncounted.
      const reviews = (await (await client()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { ...split(repo), pull_number: prNumber, per_page: 100 }))
        .data as { id: number; state: string; body: string | null; user: { login: string } | null }[];
      return reviews.filter((v) => v.state !== "PENDING")
        .map((v): Review => ({ id: String(v.id), author: v.user?.login ?? "", state: v.state.toLowerCase() as Review["state"], body: v.body ?? "" }));
    },

    async postReview({ repo, prNumber, commitSha, body, comments }) {
      const gh = await client();
      const r = split(repo);
      // Built field by field, so an event a caller slips in never reaches GitHub. Only COMMENT is ever sent.
      const review = (await gh.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
        ...r, pull_number: prNumber, commit_id: commitSha, body, event: "COMMENT",
        comments: comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body })),
      })).data as { id: number };
      if (!comments.length) return { threads: [] };
      // REST answers with the review, not its threads, so the threads whose first comment belongs to it are looked up.
      // ponytail: the PR's first 100 threads; on a PR with more, a new thread past them goes untracked.
      const res = await gh.graphql<any>(OWN_THREADS, { owner: r.owner, repo: r.repo, number: prNumber });
      const nodes = res.repository.pullRequest.reviewThreads.nodes as { id: string; path: string; line: number | null; comments: { nodes: { body: string; pullRequestReview: { databaseId: number | null } | null }[] } }[];
      return { threads: nodes.filter((t) => t.comments.nodes[0]?.pullRequestReview?.databaseId === review.id)
        .map((t) => ({ threadId: t.id, path: t.path, line: t.line ?? 0, body: t.comments.nodes[0].body })) };
    },

    async diffLines(repo, prNumber, commitSha) {
      const gh = await client();
      const r = split(repo);
      const base = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: prNumber })).data.base.ref as string;
      // Three dots diff from the merge base, as the PR's own diff does. Files come only on the first page, so one
      // commit per page keeps the answer small.
      // GitHub answers 404 "Not Found" for a commit it doesn't have, as one a cell made and hasn't pushed (PBI 727).
      const compare = (await gh.request("GET /repos/{owner}/{repo}/compare/{basehead}", { ...r, basehead: `${base}...${commitSha}`, per_page: 1 })
        .catch((e: unknown) => {
          if ((e as { status?: number })?.status !== 404) throw e;
          throw Object.assign(new Error(`GitHub doesn't have commit ${commitSha}, so it can't give PR ${repo}#${prNumber}'s diff there: its compare of ${base}...${commitSha} answered 404 ${(e as Error).message}`), { status: 404 });
        })).data as unknown;
      // A compare always lists its files, empty when the head changes none, so one without the list didn't arrive whole.
      // It fails as GitHub failing rather than reading as a diff with no lines (PBI 334).
      const files = (compare as { files?: unknown } | null)?.files;
      if (!Array.isArray(files)) throw githubIncomplete(`GitHub's compare of ${base}...${commitSha} came without its files`);
      // A list cut at the cap, or a changed file GitHub gave no patch for, leaves lines the factory can't tell about.
      const changed = files as { filename: string; patch?: string; changes?: number }[];
      if (changed.length >= COMPARE_FILES || changed.some((f) => f.patch === undefined && (f.changes ?? 0) > 0)) return null;
      return changed.flatMap((f) => hunkRanges(f.filename, f.patch ?? ""));
    },

    async resolveThread(_repo, threadId) {
      // GitHub answers resolveReviewThread on a resolved thread with the thread as it stands, so a second call is a no-op.
      // Checked live on 2026-11-09: isResolved and resolvedBy came back unchanged, with no error.
      await (await client()).graphql(RESOLVE, { thread: threadId });
    },

    // A cell asks it too, with no trusted logins, to learn whether its branch's PR already merged (PBI 142).
    async prState(repo, prNumber, trustedLogins, trustedBot) {
      const gh = await client();
      const r = split(repo);
      const pr = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: prNumber })).data;
      // ponytail: one page of 100 reviews; a PR with more would miss the newest ones.
      const reviews = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { ...r, pull_number: prNumber, per_page: 100 })).data as { id: number; state: string; body: string | null; submitted_at: string | null; user: { login: string } | null }[];
      const trusted = new Set(trustedLogins.map((l) => l.toLowerCase()));
      // A review that only comments still asks for changes when it leaves a thread open, as the PR reviewer's do.
      // Only an open PR needs it, so a failed GraphQL call can't hold up merge and close detection.
      // ponytail: the first 100 threads and 100 comments each, oldest first; past that the newest, which trigger, are cut.
      // A comment counts once it has stood for THREAD_SETTLE_MS.
      const res = trusted.size && pr.state === "open" ? await gh.graphql<any>(THREADS, { owner: r.owner, repo: r.repo, number: prNumber }) : null;
      const settled = Date.now() - THREAD_SETTLE_MS;
      const threads = ((res?.repository.pullRequest.reviewThreads.nodes ?? []) as { id: string; isResolved: boolean; comments: { nodes: { author: Author; body: string; pullRequestReview: { databaseId: number | null; submittedAt: string | null } | null }[] } }[])
        .filter((t) => !factoryThread(t.comments.nodes[0] && authorLogin(t.comments.nodes[0].author), trustedBot));
      // A review that requests changes counts only when it has a summary or a comment in a person's thread that is still
      // unresolved. One whose only text is a reply inside the factory's thread would hand the address run nothing to read
      // (PBI 130), and so would one whose only text sits in a thread resolved since (PBI 258).
      const unresolved = threads.filter((t) => !t.isResolved);
      const withText = new Set(unresolved.flatMap((t) => t.comments.nodes.map((c) => c.pullRequestReview?.databaseId)));
      // A change request its reviewer approved over since asks for nothing, and one made after an approval still does.
      // Each reviewer's approval clears only their own requests (PBI 490).
      const asked = (state: string) => reviews.filter((v) => v.state === state && v.submitted_at)
        .map((v) => ({ id: v.id, author: String(v.user?.login), body: v.body ?? "", submittedAt: v.submitted_at as string }));
      const requested = notApprovedOver(asked("CHANGES_REQUESTED").filter((v) => trusted.has(v.author.toLowerCase()) && (v.body.trim() !== "" || withText.has(v.id))), asked("APPROVED"))
        .map(({ author, body, submittedAt }) => ({ kind: "review" as const, author, body, submittedAt }));
      const open = unresolved.flatMap((t) => t.comments.nodes.map((c) => ({ t, c })))
        .filter(({ c }) => c.pullRequestReview?.submittedAt && Date.parse(c.pullRequestReview.submittedAt) <= settled && trusted.has(authorLogin(c.author).toLowerCase()))
        .map(({ t, c }) => ({ kind: "thread_comment" as const, threadId: t.id, author: authorLogin(c.author), body: c.body, submittedAt: c.pullRequestReview!.submittedAt! }));
      const cause = newestCause<Exclude<ChangeCause, { kind: "not_mergeable" | "ci_failed" | "merge_check_failed" }>>([...requested, ...open]);
      return {
        merged: Boolean(pr.merged), mergeSha: pr.merged ? pr.merge_commit_sha : null, open: pr.state === "open",
        mergeable: pr.mergeable ?? null, headSha: pr.head?.sha ?? null, lastChangesRequestedAt: cause?.submittedAt ?? null, lastChangesRequested: cause,
        body: typeof pr.body === "string" ? pr.body : null,
      };
    },

    async openOrUpdatePr({ repo, branch, base, title, body }) {
      const gh = await client();
      const r = split(repo);
      const open = (await gh.request("GET /repos/{owner}/{repo}/pulls", { ...r, head: `${r.owner}:${branch}`, state: "open" })).data as { number: number; html_url: string }[];
      if (open[0]) {
        await gh.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: open[0].number, base, title, body });
        return { number: open[0].number, url: open[0].html_url };
      }
      const created = (await gh.request("POST /repos/{owner}/{repo}/pulls", { ...r, head: branch, base, title, body })).data;
      return { number: created.number, url: created.html_url };
    },

    async requestReviewers(repo, prNumber, fallback) {
      const gh = await client();
      const r = split(repo);
      const pr = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: prNumber })).data;
      const rules = await codeowners(gh, r, pr.base.ref);
      const author = String(pr.user?.login ?? "").toLowerCase();
      const clean = (list: string[]) => list.map((o) => o.replace(/^@/, "")).filter((o) => !o.includes("@") && o.toLowerCase() !== author);
      let names: string[] = [];
      if (rules) {
        // ponytail: one page of 100 files; a bigger PR asks owners of its first 100 files only.
        const files = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", { ...r, pull_number: prNumber, per_page: 100 })).data as { filename: string }[];
        names = clean([...new Set(files.flatMap((f) => ownersOf(rules, f.filename)))]);
      }
      // No CODEOWNERS, or it names nobody but the author for these files: the PR would otherwise get no reviewer.
      if (!names.length) names = clean(fallback);
      const reviewers = names.filter((o) => !o.includes("/"));
      const teams = names.filter((o) => o.includes("/")).map((o) => o.split("/")[1]);
      if (reviewers.length || teams.length) {
        await gh.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", { ...r, pull_number: prNumber, reviewers, team_reviewers: teams });
      }
      return names;
    },
  };
}

type Rule = { pattern: string; owners: string[] };

async function codeowners(gh: GitHubClient, r: { owner: string; repo: string }, ref: string): Promise<Rule[] | null> {
  for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const text = await readText(gh, r, ref, path);
    if (text !== null) {
      return text.split(/\r?\n/).map((l) => l.replace(/#.*/, "").trim()).filter(Boolean).map((l) => {
        const [pattern, ...owners] = l.split(/\s+/);
        return { pattern, owners };
      });
    }
  }
  return null;
}

/** The owners of a path: the last matching CODEOWNERS rule wins, as GitHub documents. */
export function ownersOf(rules: Rule[], path: string): string[] {
  let owners: string[] = [];
  for (const { pattern, owners: o } of rules) if (globsFor(pattern).some((g) => matchesPath(path, g))) owners = o;
  return owners;
}

// ponytail: covers the common CODEOWNERS forms (anchored, unanchored, directory, *); full gitignore escaping isn't handled.
function globsFor(pattern: string): string[] {
  const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
  let p = pattern.replace(/^\//, "");
  if (p.endsWith("/")) p += "**";
  const base = anchored ? p : `**/${p}`;
  return /[*?[]/.test(p) && !p.endsWith("**") ? [base] : [base, `${base}/**`];
}

async function readText(gh: GitHubClient, r: { owner: string; repo: string }, ref: string, path: string): Promise<string | null> {
  try {
    const data = (await gh.request("GET /repos/{owner}/{repo}/contents/{path}", { ...r, path, ref })).data;
    return data.type === "file" ? Buffer.from(data.content, "base64").toString("utf8") : null;
  } catch (e) {
    if (notFound(e)) return null;
    throw e;
  }
}

/** A check run as the REST API gives it. The exported CheckRun is the RepoHost view of one. */
type GhCheckRun = {
  id: number; name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null;
  check_suite?: { id: number } | null;
};

/**
 * The text of a job's logs response: Octokit gives a string, an ArrayBuffer or a byte view, by runtime. Else null.
 * Each NUL is U+FFFD (#1249), so every caller gets a log Postgres can store.
 */
function logText(data: unknown): string | null {
  if (typeof data === "string") return withoutNul(data);
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return withoutNul(new TextDecoder().decode(data));
  return null;
}

/** The conclusions of a completed check run that pass. */
const PASSING = ["success", "neutral", "skipped"];

/**
 * PBI 423: a completed run that ended cancelled, as GitHub ends a push's run when a newer push to the branch starts
 * under `concurrency: cancel-in-progress`. It proves nothing about the commit, so it neither fails nor passes.
 */
const cancelledRun = (c: { status: string; conclusion: string | null }) => c.status === "completed" && c.conclusion === "cancelled";

/** A completed run that didn't pass and wasn't cancelled: a failure, a timeout or one that needs action. */
const failedRun = (c: GhCheckRun) => c.status === "completed" && !PASSING.includes(c.conclusion ?? "") && !cancelledRun(c);

/**
 * A failed check run's log, by its id, which for GitHub Actions is its job's id. A check from another CI, or a log
 * GitHub no longer keeps, has none to give, and so does a log GitHub fails to give: the check is still named.
 */
async function jobLog(gh: GitHubClient, r: { owner: string; repo: string }, id: number): Promise<string | null> {
  try {
    const data = (await gh.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { ...r, job_id: id })).data;
    const text = logText(data);
    return text === null ? null : logTail(text);
  } catch (e) {
    // A 403 means the App lacks Actions (read), so say so rather than pass it off as a check from another CI.
    if ((e as { status?: number }).status === 403) {
      console.error(`repo-host: GitHub refused the log of job ${id} on ${r.owner}/${r.repo}; does the App hold Actions (read)?`);
    }
    return null;
  }
}

async function failedOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string): Promise<FailedCheck[]> {
  // ponytail: one page of 100 check runs, as checksOn reads.
  const runs = (await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...r, ref: sha, per_page: 100 })).data.check_runs as GhCheckRun[];
  // Only the first LOGGED_CHECKS failed runs' logs reach the cell, so the rest aren't downloaded at all.
  return Promise.all(runs.filter(failedRun).map(async (c, i) => ({
    name: c.name,
    url: c.html_url || c.details_url || "",
    log: i < LOGGED_CHECKS ? await jobLog(gh, r, c.id) : null,
  })));
}

/** #1175: the worker prints this as it starts, as live evidence that an unfinished check suite holds CI back. */
export const CI_SUITE_UNFINISHED_LINE = "worker: CI on a commit reads as pending while a check suite holding a check run hasn't completed, so Green waits for CI instead of running its gate in the cell (#1175)";

/**
 * #1175: whether a check suite on the sha hasn't completed while it holds a check run. GitHub Actions lists a
 * workflow's later jobs only once its first job ends, so in that gap every listed run can have passed while the
 * workflow, its suite, still runs. A suite that holds no run, such as one an installed app opens and never runs,
 * doesn't count. A suite holds a run when GitHub counts one in it or a listed run names it.
 */
async function unfinishedSuiteOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string, runs: GhCheckRun[]): Promise<boolean> {
  return (await unfinishedSuiteIdOn(gh, r, sha, runs)) !== null;
}

/** #725: the id of the first such suite, or null when none is unfinished. */
async function unfinishedSuiteIdOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string, runs: GhCheckRun[]): Promise<number | null> {
  // ponytail: one page of 100 check suites, as checksOn reads one page of runs.
  const suites = (await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-suites", { ...r, ref: sha, per_page: 100 })).data.check_suites as
    { id: number; status: string | null; latest_check_runs_count?: number }[];
  const named = new Set(runs.map((c) => c.check_suite?.id).filter((id) => id !== undefined));
  return suites.find((s) => s.status !== "completed" && ((s.latest_check_runs_count ?? 0) > 0 || named.has(s.id)))?.id ?? null;
}

/**
 * CI's verdict on the sha. `failure` when a run failed. Otherwise `pending` while a run is still going or a check
 * suite holding a run hasn't completed (#1175), and then `cancelled` when a run was cancelled, since a cancelled run
 * neither failed nor passed (PBI 423). `success` only when every run passed, was skipped or ended neutral.
 */
async function checksOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string): Promise<CiStatus> {
  // ponytail: check runs only, one page of 100; commit statuses aren't read, since this repo's CI reports as check runs.
  const runs = (await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...r, ref: sha, per_page: 100 })).data.check_runs as GhCheckRun[];
  if (runs.some(failedRun)) return "failure";
  if (runs.length === 0) {
    // "none" only when no commit status has reported either, so a repo whose CI reports statuses still reads pending.
    const statuses = (await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/status", { ...r, ref: sha })).data.total_count;
    return statuses === 0 ? "none" : "pending";
  }
  if (runs.some((c) => c.status !== "completed")) return "pending";
  if (await unfinishedSuiteOn(gh, r, sha, runs)) return "pending";
  return runs.some(cancelledRun) ? "cancelled" : "success";
}

/** PBI 234: each check run not yet completed, by name, and each commit status still pending, by context. */
async function pendingChecksOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string): Promise<string[]> {
  // ponytail: one page of 100 check runs and the combined status's statuses, as checksOn reads.
  const runs = (await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...r, ref: sha, per_page: 100 })).data.check_runs as { name: string; status: string }[];
  const statuses = ((await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/status", { ...r, ref: sha })).data.statuses ?? []) as { context: string; state: string }[];
  return [...runs.filter((c) => c.status !== "completed").map((c) => c.name), ...statuses.filter((s) => s.state === "pending").map((s) => s.context)];
}

/**
 * #725: each check run and commit status on the sha, by name, and whether it is unfinished, from the check runs and the
 * combined status, and no job's log, however many checks failed. When none of those is unfinished, the check suites are
 * read too, as checksOn reads them (#1175): a suite holding a run that hasn't completed, such as a workflow between its
 * jobs, is named as `check suite <id>`, unfinished, so the head isn't read as finished while its workflow still runs.
 */
async function reportedOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string): Promise<ReportedCheck[]> {
  // ponytail: one page of 100 check runs and the combined status's statuses, as pendingChecksOn reads.
  const [runs, statuses] = await Promise.all([
    gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...r, ref: sha, per_page: 100 }).then((x) => x.data.check_runs as GhCheckRun[]),
    gh.request("GET /repos/{owner}/{repo}/commits/{ref}/status", { ...r, ref: sha }).then((x) => (x.data.statuses ?? []) as { context: string; state: string }[]),
  ]);
  const reported = [...runs.map((c) => ({ name: c.name, pending: c.status !== "completed" })),
    ...statuses.map((s) => ({ name: s.context, pending: !["success", "failure", "error"].includes(s.state), status: true as const }))];
  if (runs.length === 0 || reported.some((x) => x.pending)) return reported;
  const suite = await unfinishedSuiteIdOn(gh, r, sha, runs);
  return suite === null ? reported : [...reported, { name: `check suite ${suite}`, pending: true }];
}

/**
 * #725, #759: the checks a PR into `branch` must pass, by name, once each: its branch protection's required contexts, as the
 * branch itself shows them on a read any reader may make, then each ruleset's required_status_checks rule that applies
 * to it. The protection endpoint isn't read: it needs `administration: read`, which the factory doesn't ask for. A
 * branch or ruleset read that GitHub answers 404 requires none.
 */
async function requiredOn(gh: GitHubClient, r: { owner: string; repo: string }, branch: string): Promise<string[]> {
  const orNone = <T>(p: Promise<T>, none: T) => p.catch((e) => { if (notFound(e)) return none; throw e; });
  const [b, rules] = await Promise.all([
    orNone(gh.request("GET /repos/{owner}/{repo}/branches/{branch}", { ...r, branch }).then((x) => x.data as { protection?: { required_status_checks?: { contexts?: string[]; checks?: { context: string }[] } } }), {}),
    orNone(gh.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", { ...r, branch, per_page: 100 }).then((x) => x.data as { type: string; parameters?: { required_status_checks?: { context: string }[] } }[]), []),
  ]);
  const protection = b.protection?.required_status_checks;
  return [...new Set([
    ...(protection?.contexts ?? []),
    ...(protection?.checks ?? []).map((c) => c.context),
    ...rules.filter((x) => x.type === "required_status_checks").flatMap((x) => (x.parameters?.required_status_checks ?? []).map((c) => c.context)),
  ])];
}

/**
 * Each check run on the sha, by name: neutral and skipped pass, as checksOn reads them, a cancelled run is `cancelled`
 * (PBI 423), and any other end fails.
 */
async function namedChecksOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string, logs: JobLogs): Promise<CiCheck[] | null> {
  // ponytail: one page of 100 check runs, as checksOn reads.
  const runs = (await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...r, ref: sha, per_page: 100 })).data.check_runs as
    { id?: number; name: string; status: string; conclusion: string | null; html_url: string | null; completed_at?: string | null; app?: { slug?: string } | null }[];
  if (!runs.length) return null;
  return Promise.all(runs.map(async (c) => {
    const conclusion: CiCheck["conclusion"] = c.status !== "completed" ? "pending"
      : cancelledRun(c) ? "cancelled" : PASSING.includes(c.conclusion ?? "") ? "success" : "failure";
    const check: CiCheck = { name: c.name, url: c.html_url ?? "", conclusion };
    if (conclusion !== "pending" && c.completed_at) check.completedAt = c.completed_at;
    if (conclusion === "failure" && c.app?.slug === "github-actions") {
      const tests = await failingTestsOfJob(gh, r, c.id, logs);
      if (tests === null) check.logUnread = true;
      else if (tests.length) check.failingTests = tests;
    } else if (conclusion === "failure") check.logUnread = true;
    return check;
  }));
}

/** #1410: the failing tests of each finished job whose log was read, by repo and job id. One per host, so per process. */
type JobLogs = Map<string, Promise<string[] | null>>;
/** How many jobs' failing tests a host remembers. Past that it drops the one it read longest ago. */
export const JOB_LOGS_KEPT = 500;

/**
 * #1410: a finished job's failing tests, downloading its log once. The log doesn't change, and a re-run gets a job id of
 * its own. Reads that ask at once share the download. One that failed, was refused or came back empty isn't kept.
 */
function failingTestsOfJob(gh: GitHubClient, r: { owner: string; repo: string }, jobId: number | undefined, logs: JobLogs): Promise<string[] | null> {
  if (typeof jobId !== "number") return Promise.resolve(null);
  const key = `${r.owner}/${r.repo}#${jobId}`;
  const known = logs.get(key);
  if (known) return known;
  const read = readFailingTests(gh, r, jobId, () => logs.delete(key));
  logs.set(key, read);
  if (logs.size > JOB_LOGS_KEPT) logs.delete(logs.keys().next().value!);
  return read;
}

/**
 * PBI 292: the tests a failed GitHub Actions job's log names as failing. An Actions check run's id is its job's id. The
 * log needs the App's `actions: read`; a log naming no test gives none, and one the factory can't read gives null
 * (#1065), so the check still goes back to Green with its name and URL. A rate-limited read throws instead (#826), so
 * a missing log never skips the comparison with main. `forget` is called when the answer says nothing about the job.
 */
async function readFailingTests(gh: GitHubClient, r: { owner: string; repo: string }, jobId: number, forget: () => void): Promise<string[] | null> {
  try {
    const { data } = await gh.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { ...r, job_id: jobId });
    const text = logText(data) ?? "";
    if (!text) forget();
    return failingTests(text);
  } catch (e) {
    forget();
    // #826: a refused read says nothing about the log, so the caller waits for the limit rather than comparing without it.
    if (rateLimited(e)) throw e;
    const why = (e as { status?: unknown })?.status === 403 ? " (the App needs `actions: read`; grant it and accept the new permission on the installation)" : "";
    console.error(`reading the log of job ${jobId} failed${why}, so its check names no failing test:`, e);
    return null;
  }
}

const CHECK_RUNS = "GET /repos/{owner}/{repo}/commits/{ref}/check-runs";
const JOB = "GET /repos/{owner}/{repo}/actions/jobs/{job_id}";
const REREQUEST = "POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest";
const RERUN_FAILED_JOBS = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs";

/**
 * PBI 420: why GitHub refused `request`, one of the re-run's requests by its route, such as
 * "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs", from the error Octokit threw. It is never empty:
 * an HTTP error names its status and the request, and gives the first line of GitHub's message that has text in it, or
 * says there was no message. GitHub's own message is read from the response, since Octokit appends the documentation
 * URL to an empty one. An error with no status, such as a dropped connection, gives its own first line with text.
 */
export function refusedReason(e: unknown, request: string): string {
  const err = (e ?? {}) as { status?: unknown; message?: unknown; response?: { data?: { message?: unknown } } };
  const status = typeof err.status === "number" ? err.status : null;
  const said = err.response?.data?.message;
  const message = typeof said === "string" ? said : e instanceof Error ? e.message : String(e ?? "");
  const line = message.split("\n").map((l) => l.trim()).find((l) => l !== "");
  if (status === null) return line ?? `${request} failed with no message`;
  return line ? `GitHub answered ${status} to ${request}: ${line}` : `GitHub answered ${status} to ${request} with no message`;
}

/**
 * PBI 233: re-runs each named check that failed on `sha`. A named check that didn't fail on `sha` is refused before any
 * re-run starts. A GitHub Actions check run's id is its job's id. Re-running one job starts a new attempt of its whole
 * workflow run, and GitHub won't re-run another job of that run while the attempt runs, so the failed jobs are grouped
 * by their workflow run and each run gets one `rerun-failed-jobs`, which needs the App's `actions: write`. That re-runs
 * every failed job of the run, which are the checks the cell names, since it names each check that failed. A check from
 * another app is re-requested from that app. Each re-run is asked for apart, so one refused leaves the others started;
 * the answer says which checks were re-run and which were refused, and it rejects only when none was re-run. A rate-limit
 * refusal (#826) is thrown as it is while nothing has been re-run, and after that is one more refused check. A check
 * GitHub failed on, or its rate limit refused, carries `askAgain` (#1019), since GitHub never turned its re-run down.
 */
async function rerunChecksOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string, names: string[]): Promise<RerunAnswer> {
  // ponytail: one page of 100 check runs, as checksOn reads. GitHub refusing this read refuses every re-run, with its
  // reason (PBI 420); a 5xx stays as it was thrown, so the cell API still answers 503.
  let runs: (GhCheckRun & { app?: { slug?: string } | null })[];
  try {
    runs = (await gh.request(CHECK_RUNS, { ...r, ref: sha, per_page: 100 })).data.check_runs;
  } catch (e) {
    // #826: a rate-limit refusal isn't GitHub turning the re-run down, so it's thrown as it is and the re-run asked again.
    if (githubFailed(e) || rateLimited(e)) throw e;
    throw new RerunRefused(names.map((check) => ({ check, reason: refusedReason(e, CHECK_RUNS) })));
  }
  const failed = runs.filter(failedRun);
  const missing = names.filter((n) => !failed.some((c) => c.name === n));
  if (missing.length) throw new Error(`no failed check named ${missing.join(", ")} on ${sha}`);
  const rerun = new Set<string>();
  const refused = new Map<string, Omit<RefusedCheck, "check">>();
  const refusal = (e: unknown, request: string): Omit<RefusedCheck, "check"> =>
    ({ reason: refusedReason(e, request), ...(githubFailed(e) || rateLimited(e) ? { askAgain: true as const } : {}) });
  const byWorkflowRun = new Map<number, string[]>();
  for (const c of failed.filter((x) => names.includes(x.name))) {
    let request = JOB;
    try {
      if (c.app?.slug === "github-actions") {
        const runId = (await gh.request(JOB, { ...r, job_id: c.id })).data.run_id as number;
        byWorkflowRun.set(runId, [...(byWorkflowRun.get(runId) ?? []), c.name]);
      } else {
        request = REREQUEST;
        await gh.request(REREQUEST, { ...r, check_run_id: c.id });
        rerun.add(c.name);
      }
    } catch (e) {
      // #826: a rate-limit refusal is thrown only while nothing has been re-run, so a started re-run is never lost to
      // the caller; after one, the limited check counts as refused and the partial answer stands.
      if (rateLimited(e) && !rerun.size) throw e;
      refused.set(c.name, refusal(e, request));
    }
  }
  for (const [runId, checks] of byWorkflowRun) {
    try {
      await gh.request(RERUN_FAILED_JOBS, { ...r, run_id: runId });
      for (const x of checks) rerun.add(x);
    } catch (e) {
      if (rateLimited(e) && !rerun.size) throw e;
      for (const x of checks) refused.set(x, refusal(e, RERUN_FAILED_JOBS));
    }
  }
  // A name two check runs share counts as re-run when either was.
  for (const x of rerun) refused.delete(x);
  const answer = { rerun: [...rerun], refused: [...refused].map(([check, why]) => ({ check, ...why })) };
  if (!rerun.size) throw answer.refused.length ? new RerunRefused(answer.refused) : new Error(`nothing to re-run on ${sha}`);
  return answer;
}

const THREADS = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes {
    id isResolved path line comments(first: 100) { nodes { author { __typename login } body pullRequestReview { databaseId submittedAt } } } } }
  reviews(first: 100) { nodes { id state body author { __typename login } } } } } }`;

type Author = { __typename: string; login: string } | null;

/** GraphQL names a bot without the "[bot]" suffix REST adds. Adding it back keeps a user with the same name apart (issue #79). */
function authorLogin(a: Author): string {
  if (!a) return "ghost";
  return a.__typename === "Bot" ? `${a.login}[bot]` : a.login;
}

const OWN_THREADS = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes {
    id path line comments(first: 1) { nodes { body pullRequestReview { databaseId } } } } } } } }`;

const RESOLVE = `mutation($thread: ID!) {
  resolveReviewThread(input: { threadId: $thread }) { thread { id isResolved } } }`;

/** RepoHost on the App's installation token. The control plane alone holds the App key. */
export function githubRepoHost(app: AppLike, installationId: number): RepoHost {
  let cached: Promise<GitHubClient> | undefined;
  const client = () => (cached ??= app.getInstallationOctokit(installationId) as Promise<GitHubClient>);
  const logs: JobLogs = new Map();
  return {
    ...prMethods(client),

    async cellToken(repo) {
      const { data } = await app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
        installation_id: installationId, repositories: [split(repo).repo], permissions: { ...CELL_PERMISSIONS },
      });
      return { token: data.token, expiresAt: data.expires_at };
    },

    async readToken(repo) {
      const { data } = await app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
        installation_id: installationId, repositories: [split(repo).repo], permissions: { ...READ_PERMISSIONS },
      });
      return { token: data.token, expiresAt: data.expires_at };
    },

    async missingPermissions(repo) {
      const { data } = await app.octokit.request("GET /repos/{owner}/{repo}/installation", split(repo));
      return permissionsMissing(data.permissions);
    },

    async checksOnSha(repo, sha) {
      return checksOn(await client(), split(repo), sha);
    },

    async failedChecksOnSha(repo, sha) {
      return failedOn(await client(), split(repo), sha);
    },

    async pendingChecksOnSha(repo, sha) {
      return pendingChecksOn(await client(), split(repo), sha);
    },

    async ciChecksOnSha(repo, sha) {
      return namedChecksOn(await client(), split(repo), sha, logs);
    },

    async reportedChecksOnSha(repo, sha) {
      return reportedOn(await client(), split(repo), sha);
    },

    async requiredChecks(repo, branch) {
      return requiredOn(await client(), split(repo), branch);
    },

    async rerunChecksOnSha(repo, sha, checks) {
      return rerunChecksOn(await client(), split(repo), sha, checks);
    },

    async checksOnHead(repo, prNumber) {
      const gh = await client();
      const pr = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...split(repo), pull_number: prNumber })).data;
      const state = await checksOn(gh, split(repo), pr.head.sha);
      return state === "none" ? "pending" : state;
    },

    async changedPaths(repo, from, to) {
      const { data } = await (await client()).request("GET /repos/{owner}/{repo}/compare/{basehead}", { ...split(repo), basehead: `${from}...${to}` });
      const files = (data as { files?: { filename: string; previous_filename?: string }[] }).files;
      if (!Array.isArray(files)) throw githubIncomplete(`GitHub's compare of ${from}...${to} came without its files`);
      const paths = files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
      return { paths, complete: files.length < COMPARE_FILES };
    },

    async onBranch(repo, branch, sha) {
      // "ahead" means the branch contains the sha and "identical" means it is the head; "diverged" and "behind" don't.
      try {
        const { status } = (await (await client()).request("GET /repos/{owner}/{repo}/compare/{basehead}", { ...split(repo), basehead: `${sha}...${branch}` })).data;
        return status === "ahead" || status === "identical";
      } catch (e) {
        if (notFound(e)) return false; // a sha GitHub doesn't know
        throw e;
      }
    },

    async commitsAfter(repo, branch, sha) {
      // Compare lists every commit the branch holds that `sha` doesn't, so a PR merged with a merge commit brings in
      // the PR's own commits, whose checks come from PR CI. Only the branch's first-parent line is the base's history.
      const gh = await client();
      const compare = async (page?: number) =>
        (await gh.request("GET /repos/{owner}/{repo}/compare/{basehead}", { ...split(repo), basehead: `${sha}...${branch}`, ...(page ? { per_page: COMPARE_PAGE, page } : {}) })).data;
      try {
        const first = await compare();
        if (first.status !== "ahead") return [];
        let commits: CompareCommit[] = first.commits ?? [];
        if ((first.total_commits ?? 0) > commits.length) {
          // ponytail: unpaged, compare stops at its 250 oldest commits. The last two pages hold the newest, which is
          // enough for the 20 the poller reads; a first-parent line longer than the window is cut at its edge.
          const last = Math.ceil(first.total_commits / COMPARE_PAGE);
          commits = (await Promise.all([last - 1, last].filter((p) => p >= 1).map(compare))).flatMap((d) => d.commits ?? []);
        }
        return firstParentLine(commits, sha);
      } catch (e) {
        if (notFound(e)) return [];
        throw e;
      }
    },

    // PBI 838: GitHub answers a PR with no body as null, which is an empty body.
    async prText(repo, prNumber) {
      const pr = (await (await client()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...split(repo), pull_number: prNumber })).data;
      return { title: pr.title as string, body: (pr.body as string | null) ?? "" };
    },

    async branchCommits(repo, branch, prNumber) {
      const gh = await client();
      const r = split(repo);
      // GitHub deletes a merged PR's branch, but its PR still lists every commit it held, base merges included, up to 250.
      if (prNumber !== null) {
        try {
          const commits: ComparedCommit[] = [];
          for (let page = 1; ; page++) {
            const data = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", { ...r, pull_number: prNumber, per_page: 100, page })).data as ComparedCommit[];
            commits.push(...data);
            if (data.length < 100 || commits.length >= PR_COMMITS) break;
          }
          return branchCommitLine(commits);
        } catch (e) {
          if (!notFound(e)) throw e; // a PR GitHub no longer knows: the branch may still be there
        }
      }
      try {
        const base = (await gh.request("GET /repos/{owner}/{repo}", r)).data.default_branch;
        const compare = async (page?: number) =>
          (await gh.request("GET /repos/{owner}/{repo}/compare/{basehead}", { ...r, basehead: `${base}...${branch}`, ...(page ? { per_page: COMPARE_PAGE, page } : {}) })).data;
        const first = await compare();
        let commits: ComparedCommit[] = first.commits ?? [];
        if ((first.total_commits ?? 0) > commits.length) {
          // As commitsAfter does: the last two pages hold the newest commits, which the Retro's last attempts read.
          const last = Math.ceil(first.total_commits / COMPARE_PAGE);
          commits = (await Promise.all([last - 1, last].filter((p) => p >= 1).map(compare))).flatMap((d) => d.commits ?? []);
        }
        return branchCommitLine(commits);
      } catch (e) {
        if (notFound(e)) return null; // the branch is gone and no PR lists its commits
        throw e;
      }
    },

    async closePr(repo, prNumber, comment) {
      const gh = await client();
      const r = split(repo);
      await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...r, issue_number: prNumber, body: comment });
      await gh.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: prNumber, state: "closed" });
    },

    async readFile(repo, ref, path) {
      return readText(await client(), split(repo), ref, path);
    },

    // PBI 365: through the Git data API, one tree on the head's with every file replaced, and one commit on the head.
    // The ref moves without force, so a push that moved the branch meanwhile fails the call instead of being lost.
    async commitFiles({ repo, branch, message, files }) {
      const gh = await client();
      const r = split(repo);
      const head = (await gh.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { ...r, ref: `heads/${branch}` })).data.object.sha as string;
      const baseTree = (await gh.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...r, commit_sha: head })).data.tree.sha as string;
      const tree = (await gh.request("POST /repos/{owner}/{repo}/git/trees", {
        ...r, base_tree: baseTree, tree: files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.text })),
      })).data.sha as string;
      // PBI 412: a tree is named by its content, so the head's own tree means every file already reads the same there.
      // No commit is made and the head is the commit the files are at, as when a decision is handled again after its
      // transaction rolled back.
      if (tree === baseTree) return head;
      const sha = (await gh.request("POST /repos/{owner}/{repo}/git/commits", { ...r, message, tree, parents: [head] })).data.sha as string;
      await gh.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { ...r, ref: `heads/${branch}`, sha, force: false });
      return sha;
    },

    async defaultBranchSha(repo) {
      const gh = await client();
      const r = split(repo);
      const branch = (await gh.request("GET /repos/{owner}/{repo}", r)).data.default_branch;
      return (await gh.request("GET /repos/{owner}/{repo}/branches/{branch}", { ...r, branch })).data.commit.sha;
    },

    // PBI 181: what decides the factory's merge. GitHub computes mergeable_state lazily, so a first read can say
    // `unknown`, which holds the merge until a later poll.
    async mergeView(repo, prNumber) {
      const gh = await client();
      const r = split(repo);
      const pr = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: prNumber })).data;
      // ponytail: one page of 100 reviews, oldest first, as in prState; a PR with more would miss the newest ones.
      const reviews = (await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { ...r, pull_number: prNumber, per_page: 100 })).data as { state: string; user: { login: string } | null }[];
      // A reviewer's latest review that isn't a plain comment is the one that stands, as on GitHub.
      const latest = new Map<string, { login: string; state: string }>();
      for (const v of reviews) {
        if (!v.user || v.state === "COMMENTED" || v.state === "PENDING") continue;
        latest.set(v.user.login.toLowerCase(), { login: v.user.login, state: v.state });
      }
      return {
        mergeState: (pr.mergeable_state ?? "unknown") as MergeState, headSha: pr.head?.sha ?? null, body: pr.body ?? "",
        approvedBy: [...latest.values()].filter((v) => v.state === "APPROVED").map((v) => v.login),
        title: pr.title ?? "",
      };
    },

    // #1132: each commit's message, which GitHub's squash commit carries, so a skip-CI marker in one can be kept out of
    // main. Read only just before a merge, so a poll pays no extra request. ponytail: one page of 100 commits, as the
    // reviews; a PR with more misses the newest.
    async prCommitMessages(repo, prNumber) {
      const data = (await (await client()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", { ...split(repo), pull_number: prNumber, per_page: 100 })).data as { commit: { message: string }; parents?: unknown[] }[];
      // GitHub's squash message leaves out merge commits, such as a cell's merge of the base.
      return data.filter((c) => (c.parents?.length ?? 0) < 2).map((c) => c.commit.message);
    },

    // GitHub answers a merge it refuses with 405 (not mergeable), 409 (the head moved) or 422, and its message says why.
    async mergePr(repo, prNumber, { method, headSha, commitTitle, commitMessage }) {
      const gh = await client();
      try {
        const res = (await gh.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", {
          ...split(repo), pull_number: prNumber, merge_method: method, ...(headSha ? { sha: headSha } : {}),
          ...(commitTitle !== undefined ? { commit_title: commitTitle } : {}), ...(commitMessage !== undefined ? { commit_message: commitMessage } : {}),
        })).data as { merged: boolean; sha: string; message?: string };
        return res.merged ? { merged: true, sha: res.sha } : { merged: false, reason: res.message ?? "GitHub didn't merge the PR" };
      } catch (e) {
        const err = e as { status?: number; message?: string; response?: { data?: { message?: string } } };
        if (err.status !== 405 && err.status !== 409 && err.status !== 422) throw e;
        return { merged: false, reason: err.response?.data?.message ?? err.message ?? `GitHub answered ${err.status}` };
      }
    },

    async checkRuns(repo, sha) {
      // ponytail: one page of 100 check runs, as checksOn reads; commit statuses aren't check runs, so they aren't listed.
      const runs = (await (await client()).request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...split(repo), ref: sha, per_page: 100 })).data.check_runs as { name: string; status: string; conclusion: string | null; html_url: string }[];
      // A cancelled run proves nothing either way: GitHub cancels a push's run when the next push to the branch starts
      // under `concurrency: cancel-in-progress`. It's reported as its own status, so compareWithParent can read it as a
      // check that didn't run on a first parent, and a merge whose only unpassed runs were cancelled isn't charged.
      return runs.map((c): CheckRun => ({
        name: c.name, url: c.html_url,
        status: c.status !== "completed" ? "pending" : cancelledRun(c) ? "cancelled" : PASSING.includes(c.conclusion ?? "") ? "success" : "failure",
      }));
    },

    async checkLog(repo, sha, check) {
      // A GitHub Actions check run's id is its job's id, so the job's log is the check's. A check run another App
      // reports has no such log, and GitHub expires old logs, so either one reads as no log. A 403 isn't one of those: it
      // means the App lacks Actions: read, so it's thrown for the caller to log rather than read as a log that's gone.
      const gh = await client();
      const r = split(repo);
      const run = ((await gh.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", { ...r, ref: sha, check_name: check, per_page: 1 })).data.check_runs as { id: number; name: string }[])
        .find((c) => c.name === check);
      if (!run) return null;
      try {
        const data = (await gh.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { ...r, job_id: run.id })).data;
        return logText(data);
      } catch (e) {
        if ([404, 410].includes((e as { status?: number }).status ?? 0)) return null;
        throw e;
      }
    },

    async firstParent(repo, sha) {
      const commit = (await (await client()).request("GET /repos/{owner}/{repo}/commits/{ref}", { ...split(repo), ref: sha })).data as { parents: { sha: string }[] };
      return commit.parents[0]?.sha ?? null;
    },

    // #1073: "ahead" means `sha` holds `ancestor` and more, "identical" that it is `ancestor`.
    async holdsCommit(repo, sha, ancestor) {
      try {
        const { status } = (await (await client()).request("GET /repos/{owner}/{repo}/compare/{basehead}", { ...split(repo), basehead: `${ancestor}...${sha}` })).data;
        return status === "ahead" || status === "identical";
      } catch (e) {
        if (notFound(e)) return false;
        throw e;
      }
    },

    // #1073: the branch is the factory's own scratch branch, so it's moved by force, or created, and GitHub merges the
    // head into it. The PR's own branch isn't touched, and nothing is checked out anywhere. The branch is never pushed at
    // the base's tip or the head itself: a push starts CI on the commit it lands on, the next push cancels that run, and
    // the cancelled run would sit on the base's tip (or the head) beside its own, so checksOn would read it `cancelled`.
    // So the branch first takes a scratch commit with the base's tree on top of the base, GitHub merges the head into
    // that, and the branch ends on a commit with the merge's tree whose parents are the base's tip and the head, as
    // branchMerge reads them. The scratch commit and GitHub's merge carry `[skip ci]`, so their pushes start no run at
    // all: only the last commit, the one checksOn reads, runs CI. When GitHub can't merge the pair (409 on a conflict,
    // which a PR whose mergeable state still reads `unknown`, or a stale `clean`, can bring), the branch is deleted
    // before the error is rethrown, so it isn't left at the scratch commit on GitHub until the PR merges or closes.
    async mergeIntoBranch({ repo, branch, baseSha, headSha }) {
      const gh = await client();
      const r = split(repo);
      const treeOf = async (sha: string) =>
        ((await gh.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...r, commit_sha: sha })).data as { tree: { sha: string } }).tree.sha;
      const commit = async (tree: string, parents: string[], message: string) =>
        ((await gh.request("POST /repos/{owner}/{repo}/git/commits", { ...r, tree, parents, message })).data as { sha: string }).sha;
      const point = (sha: string) => gh.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { ...r, ref: `heads/${branch}`, sha, force: true });
      const scratch = await commit(await treeOf(baseSha), [baseSha], `merge-check: start from ${baseSha} [skip ci]`);
      try {
        await point(scratch);
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status !== 404 && status !== 422) throw e;
        await gh.request("POST /repos/{owner}/{repo}/git/refs", { ...r, ref: `refs/heads/${branch}`, sha: scratch });
      }
      let merged: { sha?: string } | undefined;
      try {
        merged = (await gh.request("POST /repos/{owner}/{repo}/merges", {
          ...r, base: branch, head: headSha, commit_message: `merge-check: merge ${headSha} into ${scratch} [skip ci]`,
        })).data as { sha?: string } | undefined;
      } catch (e) {
        await gh.request("DELETE /repos/{owner}/{repo}/git/refs/{ref}", { ...r, ref: `heads/${branch}` }).catch(() => undefined);
        throw e;
      }
      // GitHub answers 204 with no body when the base already holds the head, so the merge's tree is the base's own. The
      // branch still ends on a commit whose parents are the pair, so branchMerge reads it as this pair's merge and the
      // next poll reads the check on it, instead of merging the pair again at every poll.
      const tree = merged?.sha ? await treeOf(merged.sha) : await treeOf(baseSha);
      const sha = await commit(tree, [baseSha, headSha], `merge-check: merge ${headSha} into ${baseSha}`);
      await point(sha);
      return sha;
    },

    async branchMerge(repo, branch) {
      const gh = await client();
      const r = split(repo);
      let sha: string;
      try {
        sha = (await gh.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { ...r, ref: `heads/${branch}` })).data.object.sha;
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
      const parents = ((await gh.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...r, commit_sha: sha })).data.parents ?? []) as { sha: string }[];
      return parents.length === 2 ? { sha, baseSha: parents[0].sha, headSha: parents[1].sha } : { sha, baseSha: null, headSha: null };
    },

    async deleteBranch(repo, branch) {
      try {
        await (await client()).request("DELETE /repos/{owner}/{repo}/git/refs/{ref}", { ...split(repo), ref: `heads/${branch}` });
      } catch (e) {
        // GitHub answers 422 "Reference does not exist" for a branch already gone.
        const status = (e as { status?: number }).status;
        if (status !== 404 && status !== 422) throw e;
      }
    },

    // #1073: GitHub keeps each run of a re-run check as its own check run, which `filter: all` lists.
    async checkAttempts(repo, sha, check) {
      const runs = (await (await client()).request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
        ...split(repo), ref: sha, check_name: check, filter: "all", per_page: 100,
      })).data.check_runs as { name: string }[];
      return runs.filter((c) => c.name === check).length;
    },
  };
}

/**
 * What a cell may do on GitHub, on the token the control plane minted for its run. Checks come through the cell API.
 * #1166: with `pacing`, every request keeps to the factory's rate-limit holds, learnt and reported through the cell API.
 */
export function cellRepoHost(getToken: () => Promise<string>, pacing?: CellPacing): PrMethods {
  const client = cellClient(getToken, pacing);
  return prMethods(async () => (await client()) as unknown as GitHubClient);
}
