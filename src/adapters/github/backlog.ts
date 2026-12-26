// A GitHub Projects (v2) board as a BacklogAdapter. Board reads and writes use the project token on a user-owned
// board and the App on an org one. Issue comments, labels and closing always go through the App.
import { TimedOctokit } from "./timed.ts";
import { boardKey, githubOctokit, type GitHubRateLimits } from "./rate-limit.ts";
import { CLOSE_COMMENT_MS, type IssueClose } from "../../core/issue-close.ts";
import type { ItemState } from "../../core/states.ts";
import { CLAIM_MARKER } from "../contract.ts";
import type { ChildIssue, FileSplitDeps, SplitBoard } from "../../gate/file-split.ts";
import type { BacklogAdapter, CloseReason, FactoryItem, FactoryWebhookEvent, IssueStanding } from "../types.ts";
import type { AppLike, GitHubClient } from "./repo-host.ts";

export type FieldMap = {
  acceptanceCriteriaHeading: string;
  statusField: string;
  statusFor: Record<ItemState, string | null>;
  optInLabel: string;
  sprintField: string | null;
  readinessFields: string[];
};

export type GitHubBacklogConfig = {
  app: AppLike;
  installationId: number;
  owner: { type: "user" | "org"; login: string };
  projectToken: string | null;
  projectNumber: number;
  fieldMap: FieldMap;
  /**
   * #826: the rate-limit tracker the owner's board token's requests are paced by, under boardKey(owner login), since the
   * token's budget is the owner's own. Unset, they go unpaced.
   */
  rateLimits?: GitHubRateLimits;
};

type Field = { id: string; name: string; options?: { id: string; name: string }[] };
type Project = { id: string; fields: Field[] };
type RawItem = {
  id: string; updatedAt: string;
  fieldValues: { nodes: { text?: string; number?: number; name?: string; field?: { name: string } }[] };
  content: { number?: number; title?: string; body?: string; state?: string; createdAt?: string; updatedAt?: string; repository?: { nameWithOwner: string }; labels?: { nodes: { name: string }[] } } | null;
};
type Located = { item: FactoryItem; itemId: string };

const PROJECT = (scope: "user" | "organization") => `query($login: String!, $number: Int!) {
  ${scope}(login: $login) { projectV2(number: $number) { id fields(first: 50) { nodes {
    ... on ProjectV2FieldCommon { id name }
    ... on ProjectV2SingleSelectField { id name options { id name } } } } } } }`;

const ITEMS = `query($id: ID!, $after: String) { node(id: $id) { ... on ProjectV2 { items(first: 100, after: $after) {
  pageInfo { hasNextPage endCursor }
  nodes { id updatedAt
    fieldValues(first: 30) { nodes {
      ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } } }
    content { ... on Issue { number title body state createdAt updatedAt repository { nameWithOwner } labels(first: 50) { nodes { name } } } } } } } } }`;

const SET_STATUS = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }`;

// PBI 264: who has edited an issue's body. Each node names an editor, the App's own bot included; a deleted
// account's is null. An issue nobody has edited has none.
const BODY_EDITS = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) {
  userContentEdits(first: 100) { nodes { editor { __typename login } } } } } }`;
const ADD_TO_PROJECT = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`;

/** The list items under the `heading` heading of an issue body, up to the next heading. */
export function acceptanceCriteria(body: string, heading: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, "").trim().toLowerCase() === heading.toLowerCase());
  if (start === -1) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const m = line.match(/^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (m) out.push(m[1].trim());
  }
  return out;
}

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/**
 * Maps a GitHub webhook to a factory event. Comments and reviews by bot users, the App's own included, map to
 * `ignored`, so the factory never reacts to its own posts. Anything unknown or malformed is `ignored`; it never throws.
 */
export function parseGitHubWebhook(headers: Record<string, string>, body: unknown): FactoryWebhookEvent {
  try {
    const b = body as any;
    const event = headers["x-github-event"];
    if (!b || typeof b !== "object") return { kind: "ignored" };
    const repo = str(b.repository?.full_name);
    const bot = (u: any) => u?.type === "Bot" || str(u?.login).endsWith("[bot]");
    if (event === "issues" && b.issue?.number) return { kind: "item_changed", externalId: str(b.issue.number) };
    if (event === "issue_comment" && b.action === "created" && b.issue?.number && b.comment && repo) {
      if (bot(b.comment.user)) return { kind: "ignored" };
      return { kind: "comment", externalId: str(b.issue.number), repo, login: str(b.comment.user?.login), body: str(b.comment.body), commentId: str(b.comment.id),
        ...(b.comment.created_at ? { postedAt: str(b.comment.created_at) } : {}) };
    }
    if (event === "pull_request" && b.action === "closed" && b.pull_request?.number && repo) {
      // `by` lets the webhook tell the factory's own close, which already moved the item, from anyone else's,
      // another App's included (repo.trusted_bot names the factory's).
      return b.pull_request.merged
        ? { kind: "pr_merged", prNumber: b.pull_request.number, repo, mergeSha: str(b.pull_request.merge_commit_sha) }
        : { kind: "pr_closed", prNumber: b.pull_request.number, repo, by: str(b.sender?.login) };
    }
    if (event === "pull_request_review" && b.action === "submitted" && b.review && b.pull_request?.number && repo) {
      if (bot(b.review.user)) return { kind: "ignored" };
      const state = str(b.review.state).toLowerCase();
      if (state !== "approved" && state !== "changes_requested" && state !== "commented") return { kind: "ignored" };
      return { kind: "review", prNumber: b.pull_request.number, repo, state, submittedAt: str(b.review.submitted_at), author: str(b.review.user?.login), body: str(b.review.body) };
    }
    if (event === "check_suite" && b.action === "completed" && b.check_suite?.head_sha && repo) {
      return { kind: "checks_completed", sha: str(b.check_suite.head_sha), repo };
    }
    // ponytail: a dependency change re-reads the blocked issue; the payload field is read defensively.
    if (event === "issue_dependencies" && (b.blocked_issue?.number ?? b.issue?.number)) {
      return { kind: "item_changed", externalId: str(b.blocked_issue?.number ?? b.issue?.number) };
    }
    // projects_v2_item names an item node, not an issue number, so the next poll picks the change up instead.
    return { kind: "ignored" };
  } catch {
    return { kind: "ignored" };
  }
}

/** A GitHub backlog, with the board and repo writes that filing a split needs (PBI 144). */
export type GitHubBacklog = BacklogAdapter & { splitBoard: SplitBoard };

/**
 * What filing a split needs from a board's field map. A child goes in the status the board shows Eligible items in,
 * or NotReady ones. A field map with neither leaves the board alone, so its splits are only proposed.
 */
export function splitFiling(board: SplitBoard, fieldMap: FieldMap): FileSplitDeps | undefined {
  const backlogStatus = fieldMap.statusFor?.Eligible ?? fieldMap.statusFor?.NotReady ?? null;
  if (!backlogStatus) return undefined;
  return { board, optInLabel: fieldMap.optInLabel, backlogStatus, criteriaHeading: fieldMap.acceptanceCriteriaHeading };
}

const CLOSE_REASONS: readonly CloseReason[] = ["completed", "not_planned", "duplicate"];

/** What readIssue answers for an issue that was deleted: closed, with no labels and no close reason (PBI 579). */
const deleted = (): IssueStanding => ({ closed: true, labels: [], deleted: true });

type RestIssue = { id: number; node_id: string; number: number; title: string; body?: string | null; html_url: string; user?: { type?: string; login?: string }; pull_request?: unknown; repository_url?: string;
  state?: string; state_reason?: string | null; closed_by?: { login?: string } | null; closed_at?: string | null; labels?: (string | { name?: string })[] };

/**
 * #879: who closed the issue and when, and the comments posted around the close, which are all withdrawalDetail reads.
 * `since` skips the older ones, so one page holds them on an issue of any length. Comments that can't be read are left
 * out and logged: how the issue stands matters more than the comment it closed with.
 */
async function closeOf(gh: GitHubClient, at: { owner: string; repo: string; issue_number: number }, found: RestIssue): Promise<IssueClose> {
  const closedBy = found.closed_by?.login;
  const closedAt = found.closed_at;
  if (!closedBy || !closedAt) return {};
  try {
    const since = new Date(Date.parse(closedAt) - CLOSE_COMMENT_MS).toISOString();
    const list = (await gh.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...at, since, per_page: 100 })).data as
      { body?: string; created_at: string; user?: { login?: string } | null }[];
    return { closedBy, closedAt, comments: list.map((c) => ({ login: c.user?.login ?? "", body: c.body ?? "", postedAt: c.created_at })) };
  } catch (e) {
    console.error(`reading the comments issue ${at.issue_number} in ${at.owner}/${at.repo} closed with failed:`, e);
    return { closedBy, closedAt };
  }
}

export function githubBacklog(cfg: GitHubBacklogConfig): GitHubBacklog {
  if (cfg.owner.type === "user" && !cfg.projectToken) {
    throw new Error("githubBacklog: a user-owned project needs the github-project-token secret, and projectToken is null");
  }
  let installation: Promise<GitHubClient> | undefined;
  const app = () => (installation ??= cfg.app.getInstallationOctokit(cfg.installationId) as Promise<GitHubClient>);
  const BoardKit = cfg.rateLimits ? githubOctokit({ limits: cfg.rateLimits, installation: boardKey(cfg.owner.login) }) : TimedOctokit;
  const userBoard = cfg.projectToken ? (new BoardKit({ auth: cfg.projectToken }) as unknown as GitHubClient) : null;
  const board = async () => (cfg.owner.type === "user" && userBoard ? userBoard : app());

  let project: Promise<Project> | undefined;
  const resolve = (): Promise<Project> =>
    (project ??= (async () => {
      const scope = cfg.owner.type === "user" ? "user" : "organization";
      const res = await (await board()).graphql<any>(PROJECT(scope), { login: cfg.owner.login, number: cfg.projectNumber });
      const p = res[scope].projectV2;
      return { id: p.id, fields: p.fields.nodes.filter((f: Field) => f.id) };
    })().catch((e) => {
      // A failed lookup isn't cached, so one rate limit or token blip doesn't break the adapter until a restart.
      project = undefined;
      throw e;
    }));

  const toItem = (raw: RawItem, rank: number, projectId: string): FactoryItem | null => {
    const c = raw.content;
    if (!c?.number || !c.repository) return null;
    const values = new Map(raw.fieldValues.nodes.filter((v) => v.field?.name).map((v) => [v.field!.name, str(v.text ?? v.number ?? v.name)]));
    return {
      sourceId: projectId, externalId: String(c.number), title: c.title ?? "", body: c.body ?? "",
      acceptanceCriteria: acceptanceCriteria(c.body ?? "", cfg.fieldMap.acceptanceCriteriaHeading),
      labels: (c.labels?.nodes ?? []).map((l) => l.name), status: values.get(cfg.fieldMap.statusField) ?? "", rank,
      repo: c.repository.nameWithOwner,
      // The Priority field orders the claims (PBI 320), so it comes through beside the readiness fields. It's judged only
      // when the repo lists it as a readiness field too.
      fields: Object.fromEntries([...new Set([...cfg.fieldMap.readinessFields, "Priority"])].filter((f) => values.has(f)).map((f) => [f, values.get(f)!])),
      ...(cfg.fieldMap.readinessFields.includes("Priority") ? {} : { orderOnly: ["Priority"] }),
      closed: c.state !== "OPEN", updatedAt: [raw.updatedAt, c.updatedAt ?? ""].sort().at(-1)!,
      ...(c.createdAt ? { createdAt: c.createdAt } : {}),
    };
  };

  // Each read pages through the whole board, 100 items a page. A poll reads it once (PBI 470): listEligible hands the
  // poller every item it found, and the writes after it find an item's repo and project item in what the last read
  // saw, so none of them reads the board again. An item that read didn't see is looked for in a fresh read.
  // externalId is the issue number, so a board mixing repos with clashing numbers resolves to the first one, and the
  // poller resolves its board the same way. What a read saw is kept until the next read, a write made between polls
  // included, so setStatus retries a refused project item with a fresh read.
  let seen = new Map<string, Located>();
  const boardName = `the board ${cfg.owner.login} project ${cfg.projectNumber}`;
  const scan = async (): Promise<Located[]> => {
    const p = await resolve();
    const gh = await board();
    const out: Located[] = [];
    let after: string | null = null;
    do {
      const res: any = await gh.graphql(ITEMS, { id: p.id, after });
      const page = res?.node?.items;
      if (!page) throw new Error(`reading ${boardName} failed: GitHub's answer had no project`);
      for (const raw of page.nodes as RawItem[]) {
        const item = toItem(raw, out.length + 1, p.id);
        if (item) out.push({ item, itemId: raw.id });
      }
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    const fresh = new Map<string, Located>();
    for (const l of out) if (!fresh.has(l.item.externalId)) fresh.set(l.item.externalId, l);
    seen = fresh;
    return out;
  };
  const locate = async (externalId: string): Promise<Located> => {
    const found = seen.get(externalId) ?? (await scan()).find((l) => l.item.externalId === externalId);
    if (!found) throw new Error(`no issue #${externalId} on project ${cfg.projectNumber}`);
    return found;
  };
  const issue = async (externalId: string) => {
    const { item } = await locate(externalId);
    const [owner, repo] = (item.repo as string).split("/");
    return { owner, repo, issue_number: Number(externalId) };
  };

  const setItemStatus = async (itemId: string, status: string) => {
    const p = await resolve();
    const field = p.fields.find((f) => f.name === cfg.fieldMap.statusField);
    const option = field?.options?.find((o) => o.name === status);
    if (!field || !option) throw new Error(`project ${cfg.projectNumber} has no ${cfg.fieldMap.statusField} option "${status}"`);
    await (await board()).graphql(SET_STATUS, { project: p.id, item: itemId, field: field.id, option: option.id });
  };

  // A child the factory just filed isn't on the board yet, so filing remembers each issue's repo as it learns it.
  const repoOf = new Map<string, string>();
  const ref = async (externalId: string) => {
    const known = repoOf.get(externalId);
    if (!known) return issue(externalId);
    const [owner, repo] = known.split("/");
    return { owner, repo, issue_number: Number(externalId) };
  };
  const child = (repo: string, i: RestIssue): ChildIssue => {
    repoOf.set(String(i.number), repo);
    return { externalId: String(i.number), title: i.title, url: i.html_url };
  };
  // The App's own bot login, read once with the App's JWT. Filing trusts only the issues this App opened.
  let appLogin: Promise<string> | undefined;
  const ownLogin = () => (appLogin ??= cfg.app.octokit.request("GET /app").then(({ data }) => {
    const slug = (data as { slug?: string } | null)?.slug;
    if (!slug) throw new Error("GET /app returned no slug, so the factory can't tell its own issues apart");
    return `${slug}[bot]`;
  }).catch((e) => { appLogin = undefined; throw e; }));
  const rest = async (externalId: string) => (await (await app()).request("GET /repos/{owner}/{repo}/issues/{issue_number}", await ref(externalId))).data as RestIssue;
  const repoFromApi = (url: string | undefined, fallback: string) => url?.match(/\/repos\/([^/]+\/[^/]+)$/)?.[1] ?? fallback;

  const splitBoard: SplitBoard = {
    async subIssues(parentId) {
      const p = await ref(parentId);
      const list = (await (await app()).request("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { ...p, per_page: 100 })).data as RestIssue[];
      // Each sub-issue comes with its body and who opened it, so a filed child is found by its split marker here,
      // however old it is, and only one this App opened counts (PBI 226).
      const own = await ownLogin();
      return list.map((i) => ({ ...child(repoFromApi(i.repository_url, `${p.owner}/${p.repo}`), i), body: i.body ?? "",
        openedByApp: i.user?.type === "Bot" && i.user.login === own }));
    },
    async findIssues(repo, text) {
      const [owner, name] = repo.split("/");
      // ponytail: the repo's newest 100 issues, not search, which can lag a just-filed child by minutes. A child
      // filed more than 100 issues ago and never linked would be filed again.
      const list = (await (await app()).request("GET /repos/{owner}/{repo}/issues", { owner, repo: name, state: "all", sort: "created", direction: "desc", per_page: 100 })).data as RestIssue[];
      // Only this App's own issues count. The marker can be worked out from public data, so a person or another App
      // (say github-actions in a workflow) could otherwise plant one and stop a child from being filed.
      const own = await ownLogin();
      return list.filter((i) => !i.pull_request && i.user?.type === "Bot" && i.user.login === own && (i.title.includes(text) || (i.body ?? "").includes(text))).reverse().map((i) => child(repo, i));
    },
    async createIssue(repo, title, body, labels = []) {
      const [owner, name] = repo.split("/");
      // Labels go on in the same request, so a child never exists without the label it was filed with (PBI 237).
      const params = { owner, repo: name, title, body, ...(labels.length > 0 ? { labels } : {}) };
      const created = (await (await app()).request("POST /repos/{owner}/{repo}/issues", params)).data as RestIssue;
      return child(repo, created);
    },
    async addSubIssue(parentId, childId) {
      const { id } = await rest(childId);
      await (await app()).request("POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { ...(await ref(parentId)), sub_issue_id: id });
    },
    async boardStatus(externalId) {
      const repo = repoOf.get(externalId);
      const found = (await scan()).find((l) => l.item.externalId === externalId && (!repo || l.item.repo === repo));
      return found ? found.item.status : null;
    },
    async addToBoard(externalId, status) {
      const p = await resolve();
      // Adding an issue that's already on the board returns its existing item, so a retry only sets the status.
      const res: any = await (await board()).graphql(ADD_TO_PROJECT, { project: p.id, content: (await rest(externalId)).node_id });
      await setItemStatus(res.addProjectV2ItemById.item.id, status);
    },
    async addRepoIssue(repo, number, status) {
      const [owner, name] = repo.split("/");
      const { node_id } = (await (await app()).request("GET /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo: name, issue_number: number })).data as RestIssue;
      const res: any = await (await board()).graphql(ADD_TO_PROJECT, { project: (await resolve()).id, content: node_id });
      await setItemStatus(res.addProjectV2ItemById.item.id, status);
    },
    async blockedBy(externalId) {
      const list = (await (await app()).request("GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { ...(await ref(externalId)), per_page: 100 })).data as RestIssue[];
      return list.map((i) => String(i.number));
    },
    async addBlockedBy(externalId, blockerId) {
      const { id } = await rest(blockerId);
      await (await app()).request("POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { ...(await ref(externalId)), issue_id: id });
    },
    async removeLabel(externalId, label) {
      try {
        await (await app()).request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", { ...(await ref(externalId)), name: label });
      } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e;
      }
    },
    async authorship(externalId) {
      // GraphQL names a bot by its slug, REST by `<slug>[bot]`, so both are compared without the suffix.
      const own = (await ownLogin()).replace(/\[bot\]$/, "");
      const ours = (u: { __typename?: string; type?: string; login?: string } | null | undefined) =>
        !!u && (u.__typename ?? u.type) === "Bot" && (u.login ?? "").replace(/\[bot\]$/, "") === own;
      const opened = await rest(externalId);
      const { owner, repo, issue_number } = await ref(externalId);
      const res: any = await (await app()).graphql(BODY_EDITS, { owner, name: repo, number: issue_number });
      const editors = ((res.repository?.issue?.userContentEdits?.nodes ?? []) as { editor: { __typename?: string; login?: string } | null }[]).map((n) => n.editor);
      return { openedByApp: ours(opened.user), editedByOthers: editors.some((e) => !ours(e)), editedByApp: editors.some(ours) };
    },
    async editBody(externalId, body) {
      await (await app()).request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", { ...(await ref(externalId)), body });
    },
  };

  return {
    capabilities: { webhooks: true },
    splitBoard,

    async listEligible(cursor) {
      const all = await scan();
      // >= rather than >: timestamps have one-second precision, and the poller's upsert makes a repeat harmless.
      const changed = (c: string | null) => all.map((l) => l.item).filter((i) => !i.closed && i.labels.includes(cfg.fieldMap.optInLabel) && i.updatedAt >= (c ?? ""));
      const newest = all.map((l) => l.item.updatedAt).sort().at(-1);
      return { items: changed(cursor), cursor: newest ?? cursor ?? "", board: all.map((l) => l.item), since: changed };
    },

    async getItem(externalId) {
      return (await scan()).find((l) => l.item.externalId === externalId)?.item ?? null;
    },

    async readIssue(externalId, repo) {
      // The issue itself, over REST, so an item a board read left out is judged on what its issue says (PBI 520).
      const [owner, name] = repo ? repo.split("/") : [];
      // With no repo given or known from the last read, it throws rather than read the board again (PBI 470).
      const known = owner && name ? `${owner}/${name}` : repoOf.get(externalId);
      if (!known) throw new Error(`no repo known for issue ${externalId}`);
      const [o, r] = known.split("/");
      const gh = await app();
      let found: RestIssue;
      try {
        found = (await gh.request("GET /repos/{owner}/{repo}/issues/{issue_number}", { owner: o, repo: r, issue_number: Number(externalId) })).data as RestIssue;
      } catch (e) {
        // A deleted issue counts as closed (#579). GitHub answers 410 Gone for one, or sometimes 404. It also answers
        // 404 for an issue in a repo the App can't see, and 410 for every issue in a repo with Issues turned off, so
        // either means deleted only when the repo itself reads and has Issues turned on.
        const status = (e as { status?: number })?.status;
        if (status !== 404 && status !== 410) throw e;
        let hasIssues: unknown;
        try {
          hasIssues = ((await gh.request("GET /repos/{owner}/{repo}", { owner: o, repo: r })).data as { has_issues?: boolean }).has_issues;
        } catch {
          throw e;
        }
        if (hasIssues !== true) throw e;
        return deleted();
      }
      const closed = found.state !== "open";
      const labels = (found.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? ""));
      // How a closed issue was closed (PBI 426). An issue closed before GitHub kept a reason has none, and says nothing.
      const reason = closed && CLOSE_REASONS.find((r) => r === found.state_reason);
      return { closed, labels, ...(reason ? { closedAs: reason } : {}), ...(closed ? await closeOf(gh, { owner: o, repo: r, issue_number: Number(externalId) }, found) : {}) };
    },

    async openDependencies(externalId, repo) {
      const [owner, name] = repo ? repo.split("/") : [];
      const i = owner && name ? { owner, repo: name, issue_number: Number(externalId) } : await issue(externalId);
      const blockers = (await (await app()).request("GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { ...i, per_page: 100 })).data as { number: number; state: string }[];
      return blockers.filter((b) => b.state === "open").map((b) => String(b.number));
    },

    async claim(externalId) {
      await (await app()).request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", { ...(await issue(externalId)), labels: [CLAIM_MARKER] });
    },

    async release(externalId) {
      try {
        await (await app()).request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", { ...(await issue(externalId)), name: CLAIM_MARKER });
      } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e;
      }
    },

    async comment(externalId, body, dedupeKey) {
      const gh = await app();
      const i = await issue(externalId);
      const marker = `<!-- factory:${dedupeKey} -->`;
      // ponytail: one page of 100 comments is checked for the marker; an issue with more could get a repeat.
      const existing = (await gh.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...i, per_page: 100 })).data as { body?: string; user?: { type?: string } }[];
      // Only a bot's comment counts. The repo is public and the keys are guessable, so a person could otherwise post
      // the marker first and stop the factory's comment from ever appearing.
      if (existing.some((c) => c.user?.type === "Bot" && c.body?.includes(marker))) return;
      await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...i, body: `${marker}\n${body}` });
    },

    async setStatus(externalId, status) {
      // The last read's project item goes stale when the issue is taken off the board and put back, which gives it a
      // new one, so a write refused for a remembered one tries again with a fresh read.
      const remembered = seen.get(externalId);
      if (remembered) {
        try {
          return await setItemStatus(remembered.itemId, status);
        } catch {
          seen.delete(externalId);
        }
      }
      const { itemId } = await locate(externalId);
      await setItemStatus(itemId, status);
    },

    async linkPr(externalId, prUrl) {
      await this.comment(externalId, `Pull request: ${prUrl}`, `pr:${prUrl}`);
    },

    async close(externalId) {
      await (await app()).request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", { ...(await issue(externalId)), state: "closed", state_reason: "completed" });
    },

    // PBI 255: a filed issue carries the dedupe key as a marker, so a retry finds the App's own issue and files no
    // second one, since findIssues trusts only the App's own issues. It gets the board's opt-in label along with the caller's, and goes on the board where the factory
    // reads new work, so the poller takes it in as it does any item.
    async fileItem({ title, body, labels, repo }, dedupeKey) {
      if (!repo) throw new Error("filing an item needs a repo to open its issue in");
      const marker = `<!-- factory:${dedupeKey} -->`;
      // A retry after a lost answer finds the issue and still puts it on the board, which a second add leaves as it is.
      const [owner, name] = repo.split("/");
      const filed = (await splitBoard.findIssues(repo, marker))[0] ?? child(repo, (await (await app()).request("POST /repos/{owner}/{repo}/issues", {
        owner, repo: name, title, body: `${marker}\n${body}`, labels: [...new Set([...labels, cfg.fieldMap.optInLabel])],
      })).data as RestIssue);
      const status = cfg.fieldMap.statusFor.Eligible ?? cfg.fieldMap.statusFor.NotReady;
      if (status) await splitBoard.addToBoard(filed.externalId, status);
      else await (await board()).graphql(ADD_TO_PROJECT, { project: (await resolve()).id, content: (await rest(filed.externalId)).node_id });
      return filed.externalId;
    },

    parseWebhook: parseGitHubWebhook,
  };
}
