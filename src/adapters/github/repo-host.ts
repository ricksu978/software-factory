// GitHub as a RepoHost. The control plane runs it on the App's installation token; a cell gets only the PR methods
// it needs, on the short-lived token from /github-token (Run contract 6).
import { TimedOctokit } from "./timed.ts";
import { githubFailed } from "./errors.ts";
import { matchesPath } from "../../core/glob.ts";
import { failingTests } from "../../core/failing-tests.ts";
import { type ChangeCause, factoryThread, LOGGED_CHECKS, logTail, newestCause, notApprovedOver, standingSummaries, THREAD_SETTLE_MS, type CheckRun, type CiCheck, type CiStatus, type DiffRange, type FailedCheck, type MergeState, type RepoHost, RerunRefused, type RerunAnswer, type Review, type ReviewComment } from "../types.ts";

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
      const cause = newestCause<Exclude<ChangeCause, { kind: "not_mergeable" | "ci_failed" }>>([...requested, ...open]);
      return {
        merged: Boolean(pr.merged), mergeSha: pr.merged ? pr.merge_commit_sha : null, open: pr.state === "open",
        mergeable: pr.mergeable ?? null, headSha: pr.head?.sha ?? null, lastChangesRequestedAt: cause?.submittedAt ?? null, lastChangesRequested: cause,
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
type GhCheckRun = { id: number; name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null };

/** The text of a job's logs response: Octokit gives a string, an ArrayBuffer or a byte view, by runtime. Else null. */
function logText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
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

/**
 * CI's verdict on the sha. `failure` when a run failed. Otherwise `pending` while a run is still going, and then
 * `cancelled` when a run was cancelled, since a cancelled run neither failed nor passed (PBI 423). `success` only when
 * every run passed, was skipped or ended neutral.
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
 * Each check run on the sha, by name: neutral and skipped pass, as checksOn reads them, a cancelled run is `cancelled`
 * (PBI 423), and any other end fails.
 */
async function namedChecksOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string): Promise<CiCheck[] | null> {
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
      const tests = await failingTestsOfJob(gh, r, c.id);
      if (tests.length) check.failingTests = tests;
    }
    return check;
  }));
}

/**
 * PBI 292: the tests a failed GitHub Actions job's log names as failing. An Actions check run's id is its job's id. The
 * log needs the App's `actions: read`; a log the factory can't read, or one naming no test, gives none, so the check
 * still goes back to Green with its name and URL.
 */
async function failingTestsOfJob(gh: GitHubClient, r: { owner: string; repo: string }, jobId: number | undefined): Promise<string[]> {
  if (typeof jobId !== "number") return [];
  try {
    const { data } = await gh.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { ...r, job_id: jobId });
    return failingTests(logText(data) ?? "");
  } catch (e) {
    const why = (e as { status?: unknown })?.status === 403 ? " (the App needs `actions: read`; grant it and accept the new permission on the installation)" : "";
    console.error(`reading the log of job ${jobId} failed${why}, so its check names no failing test:`, e);
    return [];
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
 * the answer says which checks were re-run and which were refused, and it rejects only when none was re-run.
 */
async function rerunChecksOn(gh: GitHubClient, r: { owner: string; repo: string }, sha: string, names: string[]): Promise<RerunAnswer> {
  // ponytail: one page of 100 check runs, as checksOn reads. GitHub refusing this read refuses every re-run, with its
  // reason (PBI 420); a 5xx stays as it was thrown, so the cell API still answers 503.
  let runs: (GhCheckRun & { app?: { slug?: string } | null })[];
  try {
    runs = (await gh.request(CHECK_RUNS, { ...r, ref: sha, per_page: 100 })).data.check_runs;
  } catch (e) {
    if (githubFailed(e)) throw e;
    throw new RerunRefused(names.map((check) => ({ check, reason: refusedReason(e, CHECK_RUNS) })));
  }
  const failed = runs.filter(failedRun);
  const missing = names.filter((n) => !failed.some((c) => c.name === n));
  if (missing.length) throw new Error(`no failed check named ${missing.join(", ")} on ${sha}`);
  const rerun = new Set<string>();
  const refused = new Map<string, string>();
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
      refused.set(c.name, refusedReason(e, request));
    }
  }
  for (const [runId, checks] of byWorkflowRun) {
    try {
      await gh.request(RERUN_FAILED_JOBS, { ...r, run_id: runId });
      for (const x of checks) rerun.add(x);
    } catch (e) {
      for (const x of checks) refused.set(x, refusedReason(e, RERUN_FAILED_JOBS));
    }
  }
  // A name two check runs share counts as re-run when either was.
  for (const x of rerun) refused.delete(x);
  const answer = { rerun: [...rerun], refused: [...refused].map(([check, reason]) => ({ check, reason })) };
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
  return {
    ...prMethods(client),

    async cellToken(repo) {
      const { data } = await app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
        installation_id: installationId, repositories: [split(repo).repo], permissions: { ...CELL_PERMISSIONS },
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
      return namedChecksOn(await client(), split(repo), sha);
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
      };
    },

    // GitHub answers a merge it refuses with 405 (not mergeable), 409 (the head moved) or 422, and its message says why.
    async mergePr(repo, prNumber, { method, headSha }) {
      const gh = await client();
      try {
        const res = (await gh.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", {
          ...split(repo), pull_number: prNumber, merge_method: method, ...(headSha ? { sha: headSha } : {}),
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
  };
}

/** What a cell may do on GitHub, on the token the control plane minted for its run. Checks come through the cell API. */
export function cellRepoHost(getToken: () => Promise<string>): PrMethods {
  return prMethods(async () => new TimedOctokit({ auth: await getToken() }) as unknown as GitHubClient);
}
