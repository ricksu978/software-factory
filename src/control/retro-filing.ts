// PBI 452: a Retro files a retro PBI for each mistake or inefficiency, or comments on an open one. Once a PBI's Retro
// (PBI 451) is recorded, each item under "What can be improved" becomes work. Each improvement says whether it is
// about the factory's process or the PBI's own code: a process problem goes to the factory's repo, and a code problem
// to the PBI's repo. There the factory files one PBI for the problem, carrying the factory's opt-in label and a `retro`
// label, written against that repo's Definition of Ready (its `.factory/dor.md`, or the factory's default), with the
// improvement's text, kind, stage and record, and a link back to the PBI it came from.
// When an open `retro` issue in that repo already covers the problem, the factory comments on it with the new
// occurrence and the link back instead, and files nothing. When only a closed `retro` issue covers it, the new PBI
// links to the closed one. A repo without a `retro` label gets one the first time the factory files there.
// Filing that the repo refuses is tried again later, and a Retro handled twice files and comments once.
//
// Red stub: the shapes below are the contract the BDD steps hold the factory to. Nothing here has behaviour yet.
import type pg from "pg";
import type { AgentArgs, AgentResult } from "../agent/run.ts";
import type { DefaultPolicies } from "../policy/policy.ts";
import type { RetroImprovement } from "./retro.ts";

/** The label every retro PBI carries, and that marks an issue as one when the factory looks for one covering a problem. */
export const RETRO_LABEL = "retro";

/** Where an improvement's problem lies: the factory's own process, or the code of the PBI it came from. */
export type RetroAbout = "process" | "code";

/** An issue in a repo, as the factory reads it when it looks for a retro PBI that already covers a problem. */
export type RetroIssue = { repo: string; number: number; title: string; body: string; open: boolean; labels: string[] };

/** A label in a repo. */
export type RepoLabel = { name: string; color: string; description: string };

/** The issue host the factory files retro PBIs, comments and labels through. GitHub's in the worker. */
export interface RetroTracker {
  /** Every issue in `repo` carrying `label`, open and closed. */
  issuesWithLabel(repo: string, label: string): Promise<RetroIssue[]>;
  /** Files an issue in `repo` with these labels, and answers its number. Throws when the repo refuses it. */
  fileIssue(repo: string, p: { title: string; body: string; labels: string[] }): Promise<number>;
  /** Adds a comment to issue `number` in `repo`. */
  comment(repo: string, number: number, body: string): Promise<void>;
  /** The label `name` in `repo`, or null when the repo has none by that name. */
  label(repo: string, name: string): Promise<RepoLabel | null>;
  createLabel(repo: string, label: RepoLabel): Promise<void>;
  /** A file at the head of `repo`'s default branch, or null when there is none. */
  readFile(repo: string, path: string): Promise<string | null>;
}

export type RetroFilingDeps = {
  pool: pg.Pool;
  now: () => Date;
  /** The factory's own repo, where a process problem is filed, as "owner/name". */
  factoryRepo: string;
  /** The factory's opt-in label, which each retro PBI carries beside RETRO_LABEL. */
  optInLabel: string;
  tracker: RetroTracker;
  /** The agent that writes a retro PBI against the Definition of Ready of `repo`, the repo it is filed in. */
  writer: (a: AgentArgs, repo: string) => Promise<AgentResult>;
  /** The model the writer runs on. */
  model: string;
  /** Of `candidates`, the numbers of the issues that cover the improvement's problem. */
  covering: (improvement: RetroImprovement, candidates: RetroIssue[]) => Promise<number[]>;
  /** The factory's default policies, read from `main` in the worker. Without them, the policy directory's. */
  defaults?: DefaultPolicies;
};

/** Files or comments for every recorded Retro whose filing isn't finished and is due at `now()`. */
export async function fileDueRetros(_d: RetroFilingDeps): Promise<void> {
  // Red stub: no behaviour yet.
}

/** Files or comments for the item's recorded Retro, as a sweep does. Handling it again files and comments nothing new. */
export async function fileRetro(_d: RetroFilingDeps, _itemId: string): Promise<void> {
  // Red stub: no behaviour yet.
}
