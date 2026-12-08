// PBI 452: GitHub as the issue host a Retro files its retro PBIs, comments and `retro` label through, on the App's
// installation token.
import type { RepoLabel, RetroIssue, RetroTracker } from "../../control/retro-filing.ts";
import type { GitHubClient } from "./repo-host.ts";

/** The most pages of 100 issues read when looking for the retro PBIs that might cover a problem. */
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
  return {
    async issuesWithLabel(repo, label) {
      const gh = await client();
      const out: RetroIssue[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const list = (await gh.request("GET /repos/{owner}/{repo}/issues", { ...parts(repo), labels: label, state: "all", per_page: 100, page })).data as RestIssue[];
        for (const i of list) {
          // The issues API lists pull requests too, and a retro PBI is never one.
          if (i.pull_request) continue;
          out.push({
            repo, number: i.number, title: i.title, body: i.body ?? "", open: i.state === "open",
            labels: i.labels.map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
          });
        }
        if (list.length < 100) break;
      }
      return out;
    },
    async openIssues() {
      // PBI 547: not built yet.
      return [];
    },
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
