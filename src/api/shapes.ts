// The shapes the API's reads answer in (2026-11-07 design §05): the rows behind the Floor, Run detail, the Phase 0
// report and the activity log, as src/api/reads.ts builds them and the SPA (web/src/api.ts) shows them.
import type { ItemDurations } from "../core/durations.ts";
import type { FeatureChangeFile } from "../core/feature-change.ts";
import type { RetroView } from "../control/retro-filing.ts";
import type { RuleChangeRead } from "../gate/rule-changes.ts";
import type { ClaimKey } from "../store/items.ts";
import type { StoredReadinessCheck } from "../store/readiness-checks.ts";
import type { SplitChildView } from "../store/splits.ts";

/** The issue an item is: its number, and its GitHub repo as owner/name, or null when the factory can't tell (PBI 131). */
export type Issue = { external_id: string; repo: string | null };

/** The PR an item's open run holds (PBI 145). A row with no open run, or a run with no PR yet, leaves these null. */
export type OpenPr = { pr_number?: number | null; pr_url?: string | null };

/** PBI 292: a CI failure on a commit one of the run's stages pushed, as the cell reported it for Green to fix. */
export type CiFailure = { sha: string; checks: { name: string; url: string; failingTests: string[] }[] };
/** An item waiting on a question that blames the base (PBI 215): the base commit and the tests that fail on it. */
export type BaseFailRow = Issue & { id: string; title: string; sha: string; tests: string[] };
/**
 * A break on main that still stands (PBI 255): the merge commit that broke the branch, the PR and the item it came
 * from, and its bug item, which is null until the factory has filed it, with the factory's own row once it holds one.
 */
export type MainBreakRow = { branch: string; sha: string; repo: string; pr_number: number | null; charged: string | null;
  bug_external_id: string | null; bug_id: string | null; bug_title: string | null; bug_state?: string | null };

/** A restart being prepared (PBI 140): how many cells still run. The factory stops none of them (PBI 300). */
export type Restart = { running: number; reason?: string };

/** The cell image the worker keeps current with main (PBI 210): the commit it was built from, and main's commit a restart would pick up. */
export type CellImage = { built: string | null; restart: string | null };

/** A @regression scenario is exempt from failing at Red, so the sign-off view says so. */
export type Scenario = { name: string; regression: boolean };

export type RunDetail = {
  item: Issue & { id: string; title: string; state: string };
  run: { sop_version: string | null; config_sha: string | null; scenarios_sha: string | null; features_lock_sha: string | null; risk_tier: string | null; tier_reasons: string[] | null; next_stage: string | null;
    /** The run's PR, and whether the run is still open: only an open run's PR shows (PBI 145). */
    pr_number?: number | null; pr_url?: string | null; open?: boolean } | null;
  policies: { file: string; source: string; criterion: string; status: string; reason: string | null }[];
  stages: { stage_id: string; attempt: number; model: string | null;
    /** The effort the attempt ran at, null on a row from before PBI 319, which ran at medium. */
    effort?: string | null; tokens_in: number | null; tokens_out: number | null; cost_usd: string | null; status: string; transcript_ref: string | null;
    /** When the attempt started and ended, null while it still runs (PBI 189). */
    started_at?: Date; ended_at?: Date | null;
    /** PBI 190: the PR reviewer's restates in the attempt. */
    restates?: { round: number; reason: string }[];
    /** What the attempt's cell, or the factory closing it, said about it, such as that the cell's lease ran out (PBI 239). */
    message?: string | null }[];
  /** Every readiness judge and split call on the item, oldest first, a failed one's included (PBI 132). */
  readiness: (Omit<StoredReadinessCheck, "effort"> & { effort?: string | null })[];
  question: { kind: string; body: string } | null;
  criteria: { criterion: string; scenarios: Scenario[] }[] | null;
  /** The issue's body as written on GitHub, shown at sign-off, or null when it's blank or no form shows. */
  scope: string | null;
  /** The feature files up for sign-off, at the scenarios sha, while the sign-off form shows. */
  pending: { path: string; text: string }[];
  /** The signed-off feature files at the lock sha. */
  features: { path: string; text: string }[];
  /** The item's scenarios with their verdicts in the latest red and green reports. */
  verdicts: { name: string; red: string; green: string }[];
  /** True when the stored transcripts can be served, so each one is a link. */
  linkBlobs: boolean;
  /** PBI 292: the CI failure the item is fixing at Green, or null when it fixes none. */
  fixingCi?: CiFailure | null;
  /** PBI 329: true for a SignOff or NeedsInput item whose question was answered, which waits for a cell. */
  answered?: boolean;
  /** PBI 329: the decision on an answered item's last question, approve, changes or answer, or null. */
  decision?: string | null;
  /**
   * An operator's override buttons for this item, or null for anyone else. `unlockable` says the item offers Unlock
   * scenarios: its open run has a lock (PBI 358).
   */
  controls: { held: boolean; stoppable: boolean; requeueable: boolean; startable?: boolean; movable?: boolean; unlockable?: boolean } | null;
  /** The item's active Start now override (PBI 265), with its reason and who set it, or null when it has none. */
  startNow?: { reason: string; by: string | null } | null;
  /** PBI 1080: for an item marked Start now, each of its open dependencies, down the chain, and what it needs to start. */
  openDependencies?: {
    id: string | null; external_id: string; title: string | null; state: string | null; held: boolean; answered: boolean; waitsOn: string[];
    repo: string | null; waitingOnCi?: boolean;
  }[];
  /** PBI 358: the item's active Unlock scenarios override, with its reason, who set it and when, or null. */
  unlocked?: { reason: string; by: string | null; at: Date } | null;
  /** PBI 311: the item's latest Move up or Move down, when a change to the board's order ended it, or null. */
  moveEnded?: { control: "Move up" | "Move down"; at: Date } | null;
  /** The item's claim key (PBI 320): its priority and whether it's final-stage, and the items they come from. */
  claim?: ClaimKey | null;
  /** The viewer's IANA time zone, from their browser's `tz` cookie (PBI 189). Defaults to UTC. */
  zone?: string;
  /** The time now, for how long a running attempt has taken so far (PBI 189). Defaults to the real time. */
  now?: Date;
  /** Where the item's time went (PBI 187). Without it, the Time section is left out. */
  durations?: ItemDurations;
  /** The children a Split parent's split filed, in order (PBI 227). Without any, no "Split into" shows. */
  splitInto?: SplitChildView[];
  /** PBI 369: for an item that failed its Definition of Done on main, when it was last re-checked, or null. */
  recheck?: { last: Date | null } | null;
  /** PBI 440: a re-queued merged item's feature files that are gone from the branch it waits on, or null. */
  featuresMissing?: { branch: string; files: string[] } | null;
  /**
   * PBI 395: the rule changes the item's last readiness check read, whether it waits for the owner's approval of them,
   * whether this viewer may give it, and the owner's approval of them as they read now. Null when it read none.
   */
  ruleChanges?: { changes: RuleChangeRead[]; waiting: boolean; canApprove: boolean; approval: { by: string; at: Date } | null } | null;
  /**
   * PBI 439: the rewrite the factory proposes for the item's body, beside the body it rewrites, and whether this viewer,
   * the owner, may accept it. Null when none stands.
   */
  rewrite?: { id: string; current: string; body: string; canAccept: boolean } | null;
  /** PBI 364: the feature change request the item waits on in FeatureChangeRequest. Without one, no such section shows. */
  featureChange?: FeatureChangeFile[] | null;
  /** PBI 365: true when the viewer is a product owner, who alone gets Approve the change and Ask for changes. */
  canDecideFeatureChange?: boolean;
  /** PBI 365: the latest decision on a feature change request of the item, shown once no request is open. */
  featureChangeDecision?: { kind: "approve" | "changes"; by: string; at: Date } | null;
  /** PBI 453: the item's Retro, pending until it has run, each improvement with the PBI it was filed as or commented on. */
  retro?: RetroView;
};

export type Phase0Row = Issue & { item_id: string; title: string; pr_url: string | null; merged_at: Date | null; cost: number; risk_tier: string | null; tier_reasons: string[] | null };

/** One event as the activity log reads it: only `from`, `to` and `event` come out of the payload, and a setting change's own fields. */
export type ActivityRow = { at: Date; external_id: string | null; repo: string | null; title: string | null; kind: string; from: string | null; to: string | null; event: string | null;
  /** Who made a `setting` change, the setting's name (PBI 175), and why (PBI 176). */
  actor?: string | null; setting?: string | null; reason?: string | null;
  /** #1404: a `setting` change that cleared the coding model. */
  cleared?: boolean };

// Only a move between states shows where the item came from and went. Another kind's from and to stay off the page.
// An SOP move (PBI 173) shows its old and new versions where a transition shows its states.
export const MOVES = new Set(["transition", "override", "sop_moved"]);

/** The factory's newest events, newest first, with the time in UTC (PBI 105). */
