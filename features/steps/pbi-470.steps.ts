// Step definitions for features/pbi-470-one-board-read-per-poll.feature. They run the factory's own GitHub board
// adapter, githubBacklog, against a stand-in for GitHub that lives in the test process. The stand-in answers the
// adapter's GraphQL and REST calls the way GitHub does. It serves the board 100 items a page and counts each page it's
// asked for, and each issue whose dependencies it's asked about, from the start of each poll.
//
// The poll itself is PBI 12's harness: its fake repo host, its judge and its "When the poller runs once". This file
// hands that harness the GitHub adapter in place of its fake board, through the harness's `deps`. PBI 137's "the
// board's issue <n> is in the repo <r>" and PBI 395's "the factory holds item <n> in state <s>" come here too, when
// the scenario stood up this board.
//
// The board's Priority is a number field, as the factory reads it (PBI 320): "High" is 1, "Medium" 3 and "Low" 5. So
// the factory's stored priority tells High from Low.
//
// The judge is unavailable unless a step says it passes. A held Eligible item then stays Eligible, as a new item does
// on the poll that takes it in, and the gate only runs for the scenario that asks for it.
import { Before, BeforeStep, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { githubBacklog, type FieldMap } from "../../src/adapters/github/backlog.ts";
import type { BacklogAdapter } from "../../src/adapters/types.ts";
import { boardPriority, carriesBug } from "../../src/watcher/poller.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";
import { pbi578, runOnceMore } from "./pbi-578.steps.ts";
import { baseFiles, ctx as pollCtx, poll, polled, setup, type Ctx as PollCtx } from "./pbi-12.steps.ts";

export const PAGE = 100;
const LABEL = "factory";
const START = Date.parse("2026-11-01T00:00:00Z");
const LEVELS: Record<string, number> = { High: 1, Medium: 3, Low: 5 };
const STATUS = "Todo";

const fieldMap: FieldMap = {
  acceptanceCriteriaHeading: "Acceptance criteria", statusField: "Status", optInLabel: LABEL, sprintField: null, readinessFields: [],
  statusFor: {
    Eligible: STATUS, NotReady: STATUS, Queued: STATUS, InProgress: "In Progress", SignOff: "In Progress", NeedsInput: "In Progress",
    InReview: "In Review", FeatureChangeRequest: "In Review", Accepted: "Done", Done: "Done", Failed: null, Abandoned: null, Split: null,
  } as FieldMap["statusFor"],
};

type Blocker = { number: number; state: "open" | "closed" };
export type Issue = {
  ext: string; repo: string; title: string; body: string; labels: string[]; priority: number | null; closed: boolean;
  updatedAt: string; blockers: Blocker[];
};
/** PBI 579: an answer GitHub gives in place of what was asked for: an HTTP status and its message, or a timeout. */
export type Answer = { status: number; message: string; headers?: Record<string, string> } | { timeout: true };
type NoProject = { page: number; how: "null" | "missing"; once: boolean };

export type Board = {
  login: string;
  number: number;
  issues: Issue[];
  /** How often each page, from 1, was asked for since the poll started. */
  asks: Map<number, number>;
  /** Each issue whose open dependencies were asked for since the poll started, as `owner/name#n`. */
  depsAsked: string[];
  /** The page GitHub answers with no project node. */
  noProject?: NoProject;
  /**
   * PBI 520: how GitHub answers each of the next board reads, first to last. Each takes the board's issues and gives
   * back the ones the read holds, which GitHub then pages through as though they were the whole board.
   */
  reads: ((all: Issue[]) => Issue[])[];
  /** PBI 583: how GitHub answers every board read once `reads` runs out. Unset, such a read holds the whole board. */
  always?: (all: Issue[]) => Issue[];
  /** PBI 520: the issues the board read that's under way holds, once a step shaped it. Unset, it's the whole board. */
  serving?: Issue[];
  /** PBI 520: issues a person took off the board, which GitHub still answers a read of. */
  offBoard: Issue[];
  /** PBI 520: each issue read directly since the poll started, as `owner/name#n`. */
  issueReads: string[];
  /** PBI 520: how many of the next direct reads of each issue, by number, GitHub fails. */
  failReads: Map<string, number>;
  /** PBI 520: each issue closed through GitHub since the poll started, as `owner/name#n`. */
  closedIssues: string[];
  /** PBI 520: the comments on each issue, by number. */
  comments: Map<string, string[]>;
  /**
   * PBI 579: how GitHub answers the next direct reads of each issue, by number, in place of the issue: an HTTP failure
   * such as 410 Gone, or no answer before the read times out. `times` counts down; unset, every read is answered so.
   */
  issueAnswers: Map<string, { answer: Answer; times?: number }>;
  /** PBI 579: how GitHub answers a read of each repo, as `owner/name`. Unset, a repo the factory serves reads. */
  repoAnswers: Map<string, Answer | "repo">;
  /** PBI 579: each repo read since the poll started, as `owner/name`. */
  repoReads: string[];
  /** PBI 579: the repo every issue the board holds is in. Unset, odd issues are in acme/widgets and even in acme/gadgets. */
  onlyRepo?: string;
  /** PBI 520: the error of the poll before "the poller runs once more", if it failed. */
  earlierError?: unknown;
  /** A person's change on the board, made once a poll has been served its first page. */
  duringPoll?: () => void;
  /** The repos the factory serves, each with its row's id. */
  repos: Map<string, string>;
  /** The items the factory holds, by external id. */
  held: Map<string, string>;
  adapter: BacklogAdapter;
  clock: number;
  stepType?: string;
  c: PollCtx;
};

const pool = () => need().pool;

/** The stand-in board this scenario stood up, if it stood one up. PBI 137's and PBI 395's steps ask too. */
export function standIn(world: object): Board | undefined {
  return (world as { pbi470?: Board }).pbi470;
}

function at(b: Board): string {
  b.clock += 1000;
  return new Date(b.clock).toISOString();
}

Before({ tags: "@pbi-470 and @db", ...long }, async function () {
  const d = await testDb();
  if (d) await d.pool.query('truncate item, event, backlog_source, repo, "user", override cascade');
});

BeforeStep({ tags: "@pbi-470 or @pbi-520 or @pbi-579 or @pbi-583" }, function ({ pickleStep }) {
  const b = standIn(this);
  if (b) b.stepType = pickleStep.type;
  (this as { pbi470StepType?: string }).pbi470StepType = pickleStep.type;
});

// ---- the stand-in for GitHub ----

const defaultRepo = (n: number) => (n % 2 === 1 ? "acme/widgets" : "acme/gadgets");

function rawItem(i: Issue) {
  const values: Record<string, unknown>[] = [{ name: STATUS, field: { name: "Status" } }];
  if (i.priority !== null) values.push({ number: i.priority, field: { name: "Priority" } });
  return {
    id: `PVTI_${i.ext}`, updatedAt: i.updatedAt, fieldValues: { nodes: values },
    content: {
      number: Number(i.ext), title: i.title, body: i.body, state: i.closed ? "CLOSED" : "OPEN", createdAt: new Date(START).toISOString(),
      updatedAt: i.updatedAt, repository: { nameWithOwner: i.repo }, labels: { nodes: i.labels.map((name) => ({ name })) },
    },
  };
}

function client(b: Board) {
  const projectId = `PVT_${b.login}_${b.number}`;
  const page = (after: string | null) => {
    const n = after === null ? 1 : Number(after.replace(/^cursor-/, "")) + 1;
    b.asks.set(n, (b.asks.get(n) ?? 0) + 1);
    // A read starts at its first page. A read a step shaped holds only the issues it chose (PBI 520).
    if (n === 1) {
      const shape = b.reads.shift() ?? b.always;
      b.serving = shape ? shape(b.issues) : undefined;
    }
    const all = b.serving ?? b.issues;
    const np = b.noProject;
    let answer: unknown;
    if (np && np.page === n) {
      if (np.once) b.noProject = undefined;
      answer = np.how === "null" ? { node: null } : {};
    } else {
      const nodes = all.slice((n - 1) * PAGE, n * PAGE).map(rawItem);
      const more = n * PAGE < all.length;
      answer = { node: { items: { pageInfo: { hasNextPage: more, endCursor: more ? `cursor-${n}` : null }, nodes } } };
    }
    // The person's change lands once this page's answer is made, while the rest of the poll still runs.
    const change = b.duringPoll;
    b.duringPoll = undefined;
    change?.();
    return answer;
  };
  return {
    async graphql(query: string, vars: Record<string, any> = {}) {
      if (query.includes("projectV2(number")) {
        assert.equal(vars.login, b.login, `the adapter asked for the board of ${vars.login}`);
        assert.equal(vars.number, b.number, `the adapter asked for project ${vars.number}`);
        return { organization: { projectV2: { id: projectId, fields: { nodes: [
          { id: "F_status", name: "Status", options: ["Todo", "In Progress", "In Review", "Done"].map((name) => ({ id: `O_${name}`, name })) },
          { id: "F_priority", name: "Priority" },
        ] } } } };
      }
      if (query.includes("items(first: 100")) {
        assert.equal(vars.id, projectId, `the adapter paged through the project ${vars.id}`);
        return page(vars.after ?? null);
      }
      if (query.includes("updateProjectV2ItemFieldValue")) return { updateProjectV2ItemFieldValue: { projectV2Item: { id: vars.item } } };
      if (query.includes("addProjectV2ItemById")) return { addProjectV2ItemById: { item: { id: `PVTI_${vars.content}` } } };
      if (query.includes("userContentEdits")) return { repository: { issue: { userContentEdits: { nodes: [] } } } };
      throw new Error(`the stand-in for GitHub doesn't answer the query ${query.slice(0, 80)}`);
    },
    async request(route: string, params: Record<string, any> = {}) {
      if (route === "GET /app") return { data: { slug: "factory" } };
      if (route === "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by") {
        const repo = `${params.owner}/${params.repo}`;
        b.depsAsked.push(`${repo}#${params.issue_number}`);
        const issue = b.issues.find((i) => i.ext === String(params.issue_number) && i.repo === repo);
        return { data: (issue?.blockers ?? []).map((x) => ({ id: x.number, number: x.number, state: x.state })) };
      }
      // PBI 520: an issue is read from the issue itself, on the board or not, and its comments and close are kept.
      const known = () => {
        const repo = `${params.owner}/${params.repo}`;
        const found = [...b.issues, ...b.offBoard].find((i) => i.ext === String(params.issue_number) && i.repo === repo);
        return { repo, found, name: `${repo}#${params.issue_number}` };
      };
      if (route === "GET /repos/{owner}/{repo}/issues/{issue_number}") {
        const { repo, found, name } = known();
        b.issueReads.push(name);
        const fails = b.failReads.get(String(params.issue_number)) ?? 0;
        if (fails > 0) {
          b.failReads.set(String(params.issue_number), fails - 1);
          throw Object.assign(new Error(`GitHub fails this read of issue ${params.issue_number}: 502 Bad Gateway`), { status: 502 });
        }
        const scripted = b.issueAnswers.get(String(params.issue_number));
        if (scripted) {
          if (scripted.times !== undefined && --scripted.times <= 0) b.issueAnswers.delete(String(params.issue_number));
          throw refusal(scripted.answer, route, name);
        }
        if (!found) throw Object.assign(new Error(`Not Found: ${name}`), { status: 404 });
        return { data: restIssue(found, repo) };
      }
      // PBI 579: a read of a repo, which the stand-in answers with the repo unless a step says otherwise.
      if (route === "GET /repos/{owner}/{repo}") {
        const repo = `${params.owner}/${params.repo}`;
        b.repoReads.push(repo);
        const scripted = b.repoAnswers.get(repo);
        if (scripted !== undefined && scripted !== "repo") throw refusal(scripted, route, repo);
        if (scripted === undefined && !b.repos.has(repo)) throw refusal({ status: 404, message: "Not Found" }, route, repo);
        return { data: { id: 1, name: params.repo, full_name: repo, private: true, has_issues: true, owner: { login: params.owner } } };
      }
      if (route === "PATCH /repos/{owner}/{repo}/issues/{issue_number}") {
        const { found, name } = known();
        if (params.state === "closed") {
          b.closedIssues.push(name);
          if (found) found.closed = true;
        }
        if (found && typeof params.body === "string") found.body = params.body;
        return { data: found ? restIssue(found, found.repo) : {} };
      }
      if (route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments") {
        const list = b.comments.get(String(params.issue_number)) ?? [];
        return { data: list.map((body, k) => ({ id: k + 1, body, user: { type: "Bot", login: "factory[bot]" } })) };
      }
      if (route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments") {
        const ext = String(params.issue_number);
        b.comments.set(ext, [...(b.comments.get(ext) ?? []), String(params.body)]);
        return { data: { id: (b.comments.get(ext) ?? []).length } };
      }
      if (route.startsWith("GET")) return { data: [] };
      return { data: {} };
    },
  };
}

/**
 * The error Octokit throws for `answer`: its HttpError, with the status and GitHub's message. A request that times out
 * is aborted, and Octokit turns that into an HttpError with status 500 and no response (PBI 259's TimedOctokit).
 */
function refusal(answer: Answer, route: string, name: string): Error {
  if ("timeout" in answer) {
    return Object.assign(new Error("This operation was aborted"), {
      name: "HttpError", status: 500, request: { method: route.split(" ")[0], url: `https://api.github.com/${name}` },
      cause: Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
    });
  }
  const { status, message, headers = {} } = answer;
  return Object.assign(new Error(`${message} - https://docs.github.com/rest`), {
    name: "HttpError", status,
    request: { method: route.split(" ")[0], url: `https://api.github.com/${name}` },
    response: { status, url: `https://api.github.com/${name}`, headers, data: { message, documentation_url: "https://docs.github.com/rest" } },
  });
}

/** GitHub's REST answer for one issue. */
function restIssue(i: Issue, repo: string) {
  return {
    id: Number(i.ext), node_id: `I_${i.ext}`, number: Number(i.ext), title: i.title, body: i.body, state: i.closed ? "closed" : "open",
    labels: i.labels.map((name) => ({ name })), html_url: `https://github.com/${repo}/issues/${i.ext}`,
    repository_url: `https://api.github.com/repos/${repo}`, created_at: new Date(START).toISOString(), updated_at: i.updatedAt,
    user: { login: "owner", type: "User" },
  };
}

/** A github repo row for `fullName`, with valid readiness files on PBI 12's fake host. */
async function serve(b: Board, fullName: string): Promise<string> {
  const known = b.repos.get(fullName);
  if (known) return known;
  for (const [path, text] of Object.entries(baseFiles)) b.c.host!.files.set(`${fullName}@c1:${path}`, text);
  b.c.host!.heads.set(fullName, "c1");
  const id = (await pool().query<{ id: string }>(
    "insert into repo (host_adapter, url) values ('github', $1) on conflict (url) do update set host_adapter = 'github' returning id",
    [`https://github.com/${fullName}`],
  )).rows[0].id;
  b.repos.set(fullName, id);
  return id;
}

/** The board `login` project `number`, holding `count` issues numbered from 1, each labelled for the factory. */
export async function standUp(world: object, login: string, number: number, count: number): Promise<Board> {
  assert.equal(standIn(world), undefined, "the scenario stood up a board already");
  const c = pollCtx(world);
  assert.ok(await setup(c), "the poller's fakes or the test database aren't there");
  const b: Board = {
    login, number, issues: [], asks: new Map(), depsAsked: [], reads: [], offBoard: [], issueReads: [], failReads: new Map(), issueAnswers: new Map(), repoAnswers: new Map(), repoReads: [], closedIssues: [], comments: new Map(), repos: new Map(), held: new Map(), clock: START, c,
    stepType: (world as { pbi470StepType?: string }).pbi470StepType,
    adapter: undefined as unknown as BacklogAdapter,
  };
  const gh = client(b);
  b.adapter = githubBacklog({
    app: { octokit: gh, getInstallationOctokit: async () => gh } as never, installationId: 1,
    owner: { type: "org", login }, projectToken: null, projectNumber: number, fieldMap,
  });
  (world as { pbi470?: Board }).pbi470 = b;
  // The factory took the board's items in on an earlier poll, so its cursor stands just past them, and a poll lists
  // only an issue someone has changed since, or a new one.
  await pool().query("update backlog_source set adapter = 'github', url = $2, cursor = $3 where id = $1",
    [c.sourceId, `https://github.com/orgs/${login}/projects/${number}`, new Date(START + 1).toISOString()]);
  for (let n = 1; n <= count; n++) b.issues.push(issueFor(b, String(n)));
  for (const repo of new Set(b.issues.map((i) => i.repo))) await serve(b, repo);
  await serve(b, "acme/widgets");
  await serve(b, "acme/gadgets");
  c.judge = "throw";
  c.deps = { ...c.deps, adapter: b.adapter };
  c.beforePoll = async () => {
    b.asks.clear();
    b.depsAsked.length = 0;
    b.issueReads.length = 0;
    b.repoReads.length = 0;
    b.closedIssues.length = 0;
  };
  return b;
}

function issueFor(b: Board, ext: string): Issue {
  return {
    ext, repo: b.onlyRepo ?? defaultRepo(Number(ext)), title: `Issue ${ext}`, body: `Lead.\n\n## Acceptance criteria\n\n- Issue ${ext} works\n`,
    labels: [LABEL], priority: null, closed: false, updatedAt: new Date(b.clock).toISOString(), blockers: [],
  };
}

/** The board's issue `ext`, put on the board if it isn't there. */
export function issue(b: Board, ext: string): Issue {
  let found = b.issues.find((i) => i.ext === ext);
  if (!found) b.issues.push((found = issueFor(b, ext)));
  return found;
}

/** The scenario's board, stood up empty as "acme" project 7 when no step named one. */
async function board(world: object): Promise<Board> {
  return standIn(world) ?? standUp(world, "acme", 7, 0);
}

function level(name: string): number {
  assert.ok(name in LEVELS, `no Priority "${name}"`);
  return LEVELS[name];
}

/** A person's edit to an issue on the board, which moves its updatedAt on, as GitHub's does. */
export function edit(b: Board, ext: string, change: (i: Issue) => void): void {
  const i = b.issues.find((x) => x.ext === ext);
  assert.ok(i, `issue ${ext} isn't on the board`);
  change(i);
  i.updatedAt = at(b);
}

// ---- the items the factory holds ----

export type Hold = { repo?: string | null; priority?: number | null; bug?: boolean; blockedBy?: string[]; pr?: number | true };

export async function hold(b: Board, ext: string, state: string, h: Hold = {}): Promise<string> {
  const i = issue(b, ext);
  await serve(b, i.repo);
  const repo = h.repo === undefined ? i.repo : h.repo;
  const priority = h.priority === undefined ? (i.priority === null ? null : boardPriority({ Priority: String(i.priority) })) : h.priority;
  const bug = h.bug ?? carriesBug(i.labels);
  const leased = state === "InProgress";
  const id = (await pool().query<{ id: string }>(
    `insert into item (source_id, external_id, title, state, repo, board_priority, bug_label, blocked_by, lease_generation, lease_owner, lease_expires)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10) returning id`,
    [b.c.sourceId, ext, i.title, state, repo, priority, bug, h.blockedBy ?? [], leased ? "cell-a" : null, leased ? new Date(Date.now() + 300_000) : null],
  )).rows[0].id;
  b.held.set(ext, id);
  if (h.pr !== undefined) {
    const host = b.c.host!;
    const number = h.pr === true ? 1000 + host.prs.length : h.pr;
    const branch = `factory/pbi-${ext}-r1`;
    host.prs.push({
      number, repo: i.repo, branch, base: "main", title: i.title, body: "b", headSha: null, open: true, merged: false, mergeSha: null,
      mergeable: true, reviewers: [], comments: [], reviews: [],
    });
    // A run that opened a PR was pinned by its first claim, so a later claim of the item reads no board to pin it
    // (PBI 583), which would take a board read a step shaped for the poll.
    await pool().query(
      `insert into run (item_id, run_number, next_stage, branch, pr_number, pr_url, reviews_seen_at, repo_id, config_sha, sop_version)
       values ($1, 1, 'open-pr', $2, $3, $4, now() - interval '1 hour', $5, 'c0nf1g', '0.1.0')`,
      [id, branch, number, `https://github.com/${i.repo}/pull/${number}`, b.repos.get(i.repo)],
    );
  }
  return id;
}

export async function row(b: Board, ext: string) {
  const r = await pool().query<{ state: string; repo: string | null; board_priority: number | null; bug_label: boolean; blocked_by: string[] }>(
    "select state, repo, board_priority, bug_label, blocked_by from item where source_id = $1 and external_id = $2", [b.c.sourceId, ext],
  );
  assert.ok(r.rows[0], `the factory doesn't hold item ${ext}`);
  return r.rows[0];
}

/** PBI 395's "the factory holds item <n> in state <s>", on this board: a Given holds it, a Then reads its state. */
export async function heldInState(b: Board, ext: string, state: string): Promise<void> {
  if (b.stepType === "Context") {
    await hold(b, ext, state);
    return;
  }
  // A poll the scenario expects to fail, such as PBI 520's on a short board read, leaves the state it left to read.
  if (!(b.c.failureExpected && b.c.error !== undefined)) polled(b.c);
  assert.equal((await row(b, ext)).state, state);
}

/** PBI 137's "the board's issue <n> is in the repo <r>", on this board. */
export async function inRepo(b: Board, ext: string, repo: string): Promise<void> {
  issue(b, ext).repo = repo;
  await serve(b, repo);
}

// ---- the board ----

Given("the board {string} project {int} holds {int} items, so GitHub serves it in {int} page(s)", long, async function (login: string, number: number, count: number, pages: number) {
  const b = await standUp(this, login, number, count);
  assert.equal(Math.ceil(b.issues.length / PAGE), pages, `${count} items don't make ${pages} pages of ${PAGE}`);
});

Given("the board {string} project {int} holds a new issue {string} labelled {string} that the factory has never seen", long, async function (login: string, number: number, ext: string, label: string) {
  const b = await standUp(this, login, number, 0);
  const i = issue(b, ext);
  i.labels = [label];
  i.updatedAt = at(b);
});

Given("the board's issue {string} is in the repo {string}, has Priority {string} and carries the label {string}", long, async function (ext: string, repo: string, priority: string, label: string) {
  const b = await board(this);
  await inRepo(b, ext, repo);
  const i = issue(b, ext);
  i.priority = level(priority);
  i.labels = [...new Set([...i.labels, label])];
});

Given("the board's issue {string} is in the repo {string} and is blocked by the open issue {string}", long, async function (ext: string, repo: string, blocker: string) {
  const b = await board(this);
  await inRepo(b, ext, repo);
  issue(b, ext).blockers = [{ number: Number(blocker), state: "open" }];
});

Given("the board's issue {string} is in the repo {string} and is blocked by the closed issue {string} and the open issue {string}", long, async function (ext: string, repo: string, closed: string, open: string) {
  const b = await board(this);
  await inRepo(b, ext, repo);
  issue(b, ext).blockers = [{ number: Number(closed), state: "closed" }, { number: Number(open), state: "open" }];
});

Given("the board's issue {string} has Priority {string}", long, async function (ext: string, priority: string) {
  issue(await board(this), ext).priority = level(priority);
});

Given(/^GitHub answers the board's (first|second) page( once)? with an answer that (names the project as null|leaves the project out)$/, long, async function (which: string, once: string | undefined, how: string) {
  const b = await board(this);
  b.noProject = { page: which === "first" ? 1 : 2, how: how.startsWith("names") ? "null" : "missing", once: Boolean(once) };
  // The poll this answer fails is the one the scenario's Thens read, so "When the poller runs once" doesn't stop on it.
  b.c.failureExpected = true;
});

// ---- the items the factory holds ----

Given(/^the factory holds (\d+) of those items, spread across the states (.+)$/, long, async function (count: string, list: string) {
  const b = await board(this);
  const states = list.split(/, | and /).map((s) => s.trim());
  const n = Number(count);
  assert.ok(n <= b.issues.length, `the board holds only ${b.issues.length} items`);
  const step = Math.floor(b.issues.length / n);
  for (let k = 0; k < n; k++) {
    const state = states[k % states.length];
    await hold(b, b.issues[k * step].ext, state, ["InProgress", "InReview", "NeedsInput"].includes(state) ? { pr: true } : {});
  }
});

Given("the factory holds all {int} of those items in state {string}, each with an open PR", long, async function (count: number, state: string) {
  const b = await board(this);
  assert.equal(b.issues.length, count, `the board holds ${b.issues.length} items`);
  for (const i of [...b.issues]) await hold(b, i.ext, state, { pr: true });
});

Given("the factory holds item {string} in state {string} with no repo, no Priority and no bug label", long, async function (ext: string, state: string) {
  await hold(await board(this), ext, state, { repo: null, priority: null, bug: false });
});

Given("the factory holds item {string} in state {string} with open PR {int}", long, async function (ext: string, state: string, pr: number) {
  await hold(await board(this), ext, state, { pr });
});

Given("the factory holds item {string} in state {string} with an open PR", long, async function (ext: string, state: string) {
  await hold(await board(this), ext, state, { pr: true });
});

Given("the factory holds item {string} in state {string}, blocked by {string} and {string}", long, async function (ext: string, state: string, a: string, z: string) {
  await hold(await board(this), ext, state, { blockedBy: [a, z] });
});

Given("the factory holds item {string} in state {string} with Priority {string}", long, async function (ext: string, state: string, priority: string) {
  await hold(await board(this), ext, state, { priority: boardPriority({ Priority: String(level(priority)) }) });
});

Given("the factory holds {int} items in state {string}, each blocked by an open issue", long, async function (count: number, state: string) {
  const b = await board(this);
  const step = Math.floor(b.issues.length / count);
  for (let k = 0; k < count; k++) {
    const i = b.issues[k * step];
    i.blockers = [{ number: 900 + k, state: "open" }];
    await hold(b, i.ext, state);
  }
});

// ---- what a person does ----

When("a person merges PR {int} in {string}", function (number: number, repo: string) {
  const b = standIn(this);
  assert.ok(b, "no board was stood up");
  const pr = b.c.host!.prs.find((p) => p.number === number && p.repo === repo);
  assert.ok(pr, `there's no PR ${repo}#${number}`);
  Object.assign(pr, { open: false, merged: true, mergeSha: `merge-${number}` });
});

When("a person removes the {string} label from issue {string} on the board", async function (label: string, ext: string) {
  const b = await board(this);
  edit(b, ext, (i) => { i.labels = i.labels.filter((l) => l !== label); });
});

When("a person removes issue {string} from the board", async function (ext: string) {
  const b = await board(this);
  const at = b.issues.findIndex((i) => i.ext === ext);
  assert.ok(at >= 0, `issue ${ext} isn't on the board`);
  // Taking an issue off a project deletes no issue: GitHub still answers a read of it (PBI 520).
  b.offBoard.push(...b.issues.splice(at, 1));
});

async function pollWhile(world: object, ext: string, change: (i: Issue) => void): Promise<void> {
  const b = await board(world);
  let made = false;
  b.duringPoll = () => {
    edit(b, ext, change);
    made = true;
  };
  await poll(b.c);
  polled(b.c);
  assert.ok(made, "the poll asked for no board page, so the change wasn't made while it ran");
}

When("a person sets issue {string}'s Priority to {string} on the board while the poller runs", long, async function (ext: string, priority: string) {
  const to = level(priority);
  await pollWhile(this, ext, (i) => { i.priority = to; });
});

When("a person removes the {string} label from issue {string} on the board while the poller runs", long, async function (label: string, ext: string) {
  await pollWhile(this, ext, (i) => { i.labels = i.labels.filter((l) => l !== label); });
});

When("the poller runs once more", long, async function () {
  // PBI 578's polls over first-page-only reads, which may fail.
  if (pbi578(this)) return runOnceMore(this);
  const b = await board(this);
  b.earlierError = b.c.error;
  b.c.error = undefined;
  b.c.failureExpected = false;
  const before = b.c.polls;
  await poll(b.c);
  polled(b.c);
  assert.equal(b.c.polls, before + 1, "the poller didn't run");
});

// ---- what the poll asked GitHub ----

function pagesAsked(b: Board, pages: number): void {
  assert.equal(Math.ceil(b.issues.length / PAGE), pages, `the board is ${Math.ceil(b.issues.length / PAGE)} pages`);
  const asked = [...b.asks.entries()].sort(([x], [y]) => x - y).map(([page, n]) => `page ${page}: ${n}`).join(", ") || "none";
  for (let p = 1; p <= pages; p++) assert.equal(b.asks.get(p) ?? 0, 1, `the poll asked for the board's pages ${asked}`);
  assert.equal(b.asks.size, pages, `the poll asked for the board's pages ${asked}`);
}

Then("the poll asked GitHub for each of the board's {int} pages exactly once", async function (pages: number) {
  const b = await board(this);
  polled(b.c);
  pagesAsked(b, pages);
});

Then("the poll asked GitHub for the board's {int} page exactly once", async function (pages: number) {
  const b = await board(this);
  polled(b.c);
  pagesAsked(b, pages);
});

Then("the poll asked GitHub about the dependencies of issue {string} in the repo {string}", async function (ext: string, repo: string) {
  const b = await board(this);
  assert.ok(b.depsAsked.includes(`${repo}#${ext}`), `the poll asked about the dependencies of ${b.depsAsked.join(", ") || "no issue"}`);
});

Then("the poll asked GitHub about the dependencies of each of the {int} items in its own repo", async function (count: number) {
  const b = await board(this);
  assert.equal(b.held.size, count, `the factory holds ${b.held.size} items`);
  for (const ext of b.held.keys()) {
    const own = issue(b, ext).repo;
    assert.ok(b.depsAsked.includes(`${own}#${ext}`), `the poll didn't ask about the dependencies of ${own}#${ext}; it asked about ${b.depsAsked.join(", ") || "no issue"}`);
    const elsewhere = b.depsAsked.filter((d) => d.endsWith(`#${ext}`) && d !== `${own}#${ext}`);
    assert.deepEqual(elsewhere, [], `the poll asked about issue ${ext} in another repo`);
  }
});

// ---- what the factory holds ----

Then("the factory holds item {string} with the repo {string}, Priority {string} and the bug label", async function (ext: string, repo: string, priority: string) {
  const b = await board(this);
  polled(b.c);
  const r = await row(b, ext);
  assert.deepEqual({ repo: r.repo, priority: r.board_priority, bug: r.bug_label }, { repo, priority: level(priority), bug: true });
});

Then("the factory holds item {string} in state {string}, blocked by {string}", async function (ext: string, state: string, blocker: string) {
  const b = await board(this);
  polled(b.c);
  const r = await row(b, ext);
  assert.deepEqual({ state: r.state, blockedBy: r.blocked_by }, { state, blockedBy: [blocker] });
});

Then("the factory holds item {string} blocked by {string} alone", async function (ext: string, blocker: string) {
  const b = await board(this);
  polled(b.c);
  assert.deepEqual((await row(b, ext)).blocked_by, [blocker]);
});

Then("the factory holds item {string} with Priority {string}", async function (ext: string, priority: string) {
  const b = await board(this);
  polled(b.c);
  assert.equal((await row(b, ext)).board_priority, level(priority));
});

// ---- a board page with no project ----

function failure(world: object): Error {
  const b = standIn(world);
  assert.ok(b, "no board was stood up");
  assert.ok(b.c.error !== undefined, "the poll didn't fail");
  return b.c.error as Error;
}

Then("the poll fails with an error that names the board {string} project {int}", function (login: string, number: number) {
  const e = failure(this);
  const message = String((e as { message?: unknown }).message ?? e);
  assert.ok(message.includes(login) && new RegExp(`project\\D{0,20}\\b${number}\\b`, "i").test(message), `the error doesn't name the board ${login} project ${number}: ${message}`);
});

Then("the error says GitHub's answer had no project", function () {
  const e = failure(this);
  const message = String((e as { message?: unknown }).message ?? e);
  assert.match(message, /GitHub/, `the error doesn't say it was GitHub's answer: ${message}`);
  assert.match(message, /no project/i, `the error doesn't say the answer had no project: ${message}`);
});

Then("the error is not a TypeError", function () {
  const e = failure(this);
  assert.ok(!(e instanceof TypeError), `the poll failed with a TypeError: ${String(e)}`);
});
