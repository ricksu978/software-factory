// PBI 452: GitHub as the issue host a Retro files its retro PBIs, comments and `retro` label through, on the App's
// installation token.
import type { RepoLabel, RetroIssue, RetroTracker } from "../../control/retro-filing.ts";
import type { GitHubClient } from "./repo-host.ts";

/** The most pages of 100 issues read when looking for the issues that might cover a problem. */
const MAX_PAGES = 10;

const parts = (repo: string) => {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`"${repo}" isn't a repo as owner/name`);
  return { owner, repo: name };
};
const status = (e: unknown) => (e as { status?: number }).status;

type RestIssue = { number: number; title: string; body?: string | null; state: string; labels: (string | { name?: string })[]; pull_request?: unknown };

/** The RetroTracker on `client`, the installation's Octokit. */
export function githubRetroTracker(client: () => Promise<Pick<GitHubClient, "request">>): RetroTracker {
  /** The issues of `repo` that `query` picks, up to MAX_PAGES pages of them. */
  async function list(repo: string, query: { labels?: string; state: "open" | "all" }): Promise<RetroIssue[]> {
    const gh = await client();
    const out: RetroIssue[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = (await gh.request("GET /repos/{owner}/{repo}/issues", { ...parts(repo), ...query, per_page: 100, page })).data as RestIssue[];
      for (const i of data) {
        // The issues API lists pull requests too, and an issue that covers a problem is never one.
        if (i.pull_request) continue;
        out.push({
          repo, number: i.number, title: i.title, body: i.body ?? "", open: i.state === "open",
          labels: i.labels.map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
        });
      }
      if (data.length < 100) break;
    }
    return out;
  }
  return {
    issuesWithLabel: (repo, label) => list(repo, { labels: label, state: "all" }),
    // PBI 547: an open ordinary PBI can cover a problem too, so the Retro reads every open issue, whatever its labels.
    openIssues: (repo) => list(repo, { state: "open" }),
    async fileIssue(repo, { title, body, labels }) {
      const { data } = await (await client()).request("POST /repos/{owner}/{repo}/issues", { ...parts(repo), title, body, labels });
      return data.number as number;
    },
    async comment(repo, number, body) {
      await (await client()).request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...parts(repo), issue_number: number, body });
    },
    async label(repo, name) {
      try {
        const { data } = await (await client()).request("GET /repos/{owner}/{repo}/labels/{name}", { ...parts(repo), name });
        return { name: data.name, color: data.color, description: data.description ?? "" } satisfies RepoLabel;
      } catch (e) {
        if (status(e) === 404) return null;
        throw e;
      }
    },
    async createLabel(repo, label) {
      try {
        await (await client()).request("POST /repos/{owner}/{repo}/labels", { ...parts(repo), ...label });
      } catch (e) {
        // Made meanwhile by someone else: the repo has the label, which is all the factory needs.
        if (status(e) === 422) return;
        throw e;
      }
    },
    async readFile(repo, path) {
      try {
        // With no ref, GitHub reads the default branch's head.
        const { data } = await (await client()).request("GET /repos/{owner}/{repo}/contents/{path}", { ...parts(repo), path });
        return data.type === "file" ? Buffer.from(data.content, "base64").toString("utf8") : null;
      } catch (e) {
        if (status(e) === 404) return null;
        throw e;
      }
    },
  };
}
