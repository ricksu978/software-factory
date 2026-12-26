// What the SPA's Floor, Run detail, Phase 0 and Activity pages read and send (redesign step 8b, 2026-11-07 design §05
// and §12 step 8). Every call goes through the shell's call (web/src/shell.ts), so only to /bff/v1/*, which the BFF
// forwards one for one to the API's /v1/*:
//   GET  /bff/v1/floor                 FloorData: /v1/floor, today's Floor's data as JSON, with canOperate and claudeToken
//   GET  /bff/v1/items/{id}            ItemData: /v1/items/{id}, everything today's Run detail shows, as JSON
//   GET  /bff/v1/blobs/{ref}           a stored transcript as text, which the transcript page reads (PBI 326)
//   GET  /bff/v1/phase0                Phase0Data: /v1/phase0
//   GET  /bff/v1/activity              ActivityData: /v1/activity
//   GET  /bff/v1/configuration         ConfigurationData: /v1/configuration, the runtime and env-backed settings (PBI 175)
//   POST /bff/v1/configuration         SettingSent, answered 200 { ok, changed, notice }, or 4xx { error }
//   POST /bff/v1/overrides             OverrideSent, answered 201 { ok: true }, or 4xx { error }
//   POST /bff/v1/items/{id}/decisions  DecisionSent, answered 200 { outcome }, or 4xx { error }
//   POST /bff/v1/items/{id}/feature-change  FeatureChangeSent, answered 200 { outcome }, or 4xx { error }
//   POST /bff/v1/items/{id}/rule-approval   RuleApprovalSent, answered 200 { outcome }, or 4xx { error }
//   POST /bff/v1/items/{id}/rewrite-acceptance  RewriteAcceptanceSent, answered 200 { outcome }, or 4xx or 503 { error }
// The shapes follow src/api/shapes.ts, with each time as an ISO string and each Map as an object.
// Run detail's address in the SPA is /runs/{id}, Activity's /activity and the Phase 0 report's /phase0. Floor is /.
// This file is free of React and of the "@/" alias, so the BFF's and the tests' Node code can import its types.
import type { Shell } from "./shell.ts";

export type Call = Shell["call"];

/** The issue an item is: its number, and its GitHub repo as owner/name, or null when the factory can't tell. */
export type Issue = { external_id: string; repo: string | null };
export type Named = Issue & { id: string; title: string };
/** The PR an item's open run holds. A row with no open run, or a run with no PR yet, leaves these null. */
export type OpenPr = { pr_number?: number | null; pr_url?: string | null };

/** An item's claim key (PBI 320, PBI 378). */
export type ClaimKey = {
  own: number;
  priority: number;
  priorityFrom: { id: string; externalId: string } | null;
  finalStage: boolean;
  finalStageFrom: { id: string; externalId: string } | null;
  bug: boolean;
  /** PBI 1080: the items marked Start now that depend on it, so it counts as Start now too. */
  startNowFrom?: { id: string; externalId: string }[];
};

/**
 * PBI 1080: an open dependency of an item marked Start now, down the chain, with what it needs to start, in its own
 * repo. One the factory holds no item for has a null id, title and state. `waitingOnCi` marks one the scheduler passes
 * over while CI on its commit runs.
 */
export type OpenDependency = {
  id: string | null; external_id: string; title: string | null; state: string | null; held: boolean; answered: boolean; waitsOn: string[];
  repo: string | null; waitingOnCi?: boolean;
};

/** A CI failure Green is fixing (PBI 292). */
export type CiFailure = { sha: string; checks: { name: string; url: string; failingTests: string[] }[] };
/** A Split parent's child (PBI 227), with the state the factory holds it in, or null when it holds none. */
export type SplitChild = { externalId: string; title: string; url: string; state: string | null };

export type MainBreak = {
  branch: string; sha: string; repo: string; pr_number: number | null; charged: string | null;
  bug_external_id: string | null; bug_id: string | null; bug_title: string | null; bug_state?: string | null;
};

export type FloorData = {
  /** PBI 430: every item that waits on the owner, oldest first by when it began waiting. */
  waitingOnYou: WaitingOnYouRow[];
  /** PBI 430: up to 10 rows, the InProgress items, then the claimable ones in claim order, then the rest of the queue, then those waiting on another PBI. */
  productionLine: ProductionLineRow[];
  /** PBI 430: how many queued items didn't fit in productionLine. */
  productionMore: number;
  /** PBI 337: every Failed item, oldest failure first. Absent from an API older than PBI 337. */
  failed?: FailedRow[];
  waitingCount: number;
  /** PBI 711: the factory's own open PRs, which review capacity caps. Absent from an API older than PBI 711. */
  openPrs?: number;
  /** The review capacity, set against openPrs. */
  capacity: number;
  /** The factory-wide overrides in force. */
  factory: { kind: string; reason: string }[];
  /** Every item's claim key, by item id. */
  keys: Record<string, ClaimKey>;
  baseFails: (Named & { sha: string; tests: string[] })[];
  mainBreaks: MainBreak[];
  restart: { running: number; reason?: string } | null;
  /** The cells still running, while a drain or a restart is in force. Absent when the factory gives no count. */
  running?: number;
  cellImage: { started?: string; built: string | null; restart: string | null } | null;
  canOperate: boolean;
  claudeToken: { createdAt: string; ageDays: number; banner: string | null } | null;
  workerHeartbeat?: string | null;
  /** The API's time when it read the floor. Floor ages workerHeartbeat against it, so the viewer's clock skew doesn't count. */
  at?: string;
  /** How many outbox rows the worker set aside after their tenth failed attempt (PBI 221, PBI 280). */
  outboxSetAside?: number;
};

/** PBI 430: the split parent a split child is part of, or null for an item that isn't one. */
export type PartOf = { id: string; external_id: string } | null;

/**
 * PBI 430: a row of "Waiting on you". `since` is when it began waiting, as an ISO time: the oldest open question's
 * asked_at, the move to InReview, FeatureChangeRequest, NotReady or Failed. `why` says what it waits on.
 */
export type WaitingOnYouRow = Named & OpenPr & {
  state: string;
  since: string | null;
  why: "sign-off" | "question" | "review" | "not-ready" | "failed-on-main" | "feature-change" | "live-evidence";
  /** The open question's text, for a question. */
  question?: string | null;
  /** The readiness lines it failed, for an item that's Not ready. */
  failed?: string[];
  /** When it was last re-checked, for an item that failed on main, or null before its first re-check. */
  rechecked?: string | null;
  /** PBI 366: true for an item in FeatureChangeRequest, waiting on the Product Owner's decision. */
  feature_change?: boolean;
  /** PBI 960: the live evidence check, what the factory found and the commit it runs, for an item whose evidence is overdue. */
  live_evidence?: { check: string; found: string; commit: string };
  /**
   * PBI 985: set while the poller passes the item's PR over because the cell's last Definition of Done check at its
   * head failed a line: the PR, the head and each failed line with its text and the cell's reason.
   */
  merge_withheld?: { prNumber: number; headSha: string; checkedSha: string; lines: { line: number; text: string; reason: string | null }[] };
  partOf: PartOf;
};

/**
 * PBI 337: a row of "Failed". `failed_at` is its last move to Failed, as an ISO time, and `event` the event it moved on:
 * `retries_exhausted`, `dod_failed`, or another. `stage` is the stage that move names, as `cell_died` does (PBI 549).
 */
export type FailedRow = Named & { failed_at: string | null; event: string | null; stage?: string | null; partOf: PartOf };

/** PBI 430: a row of "Production Line", with In flight's columns for an InProgress item and null ones for a queued item. */
export type ProductionLineRow = Named & OpenPr & {
  state: string;
  stage: string | null;
  since: string | null;
  cost: string | null;
  message: string | null;
  ci_failure: CiFailure | null;
  /** "held" and "override". */
  badges: string[];
  /** The external id of each open dependency it waits on, with no "#". Empty for an item that waits on none. */
  waitsOn: string[];
  partOf: PartOf;
  /** PBI 329: the stage a queued row's open run resumes at, or null without one. A queued SignOff or NeedsInput row is an answered one. */
  resumes_at?: string | null;
  /** PBI 329: an answered row's last decision, approve, changes or answer, which words its label. Null for a Queued row. */
  decision?: string | null;
  /** PBI 491: true on a row the claim can take next, from the claim's own list. Only such a row is marked first as a bug item. */
  claimable?: boolean;
  /** PBI 515: true on a Queued row the factory passes over while CI on its stage's commit still runs. */
  waiting_on_ci?: boolean;
};

export type Stage = {
  stage_id: string; attempt: number; model: string | null;
  /** The effort the attempt ran at, null on a row from before PBI 319, which ran at medium. */
  effort?: string | null; tokens_in: number | null; tokens_out: number | null; cost_usd: string | null;
  status: string; transcript_ref: string | null; started_at?: string; ended_at?: string | null;
  restates?: { round: number; reason: string }[]; message?: string | null;
};

export type CheckVerdict =
  | { outcome: "passed" }
  | { outcome: "failed"; lines: { criterion: string; reason: string }[]; flags: string[] }
  | { outcome: "unreadable" }
  | { outcome: "error" };

export type ReadinessCheck = {
  kind?: "judge" | "split"; model: string;
  /** The effort the call ran at, null on a check from before PBI 319, which ran at medium. */
  effort?: string | null; tokensIn: number; tokensOut: number; costUsd: number; ranAt: string; verdict?: CheckVerdict; child?: string;
};

export type ItemDurations = {
  totalMs: number | null;
  queuedMs: number;
  waiting: { signOffMs: number; needsInputMs: number; inReviewMs: number; totalMs: number };
  stages: { stageId: string; ms: number; attempts: number }[];
};

/** Everything Run detail shows (src/api/shapes.ts's RunDetail), as GET /v1/items/{id} answers it. */
export type ItemData = {
  item: Named & { state: string; held?: boolean };
  run: {
    sop_version: string | null; config_sha: string | null; scenarios_sha: string | null; features_lock_sha: string | null;
    risk_tier: string | null; tier_reasons: string[] | null; next_stage: string | null;
    pr_number?: number | null; pr_url?: string | null; open?: boolean;
  } | null;
  policies: { file: string; source: string; criterion: string; status: string; reason: string | null }[];
  stages: Stage[];
  readiness: ReadinessCheck[];
  /** The open question: kind "sign_off" shows the Sign off form, and "needs_input" the Answer form. */
  question: { kind: string; body: string } | null;
  criteria: { criterion: string; scenarios: { name: string; regression: boolean }[] }[] | null;
  scope: string | null;
  pending: { path: string; text: string }[];
  features: { path: string; text: string }[];
  verdicts: { name: string; red: string; green: string }[];
  /** True when the stored transcripts can be served, each from /bff/v1/blobs/{transcript_ref}. */
  linkBlobs: boolean;
  fixingCi?: CiFailure | null;
  /** #950: the message the item's cell handed back its claim with when its context request failed, and when, or null. */
  handedBack?: { message: string; at: string } | null;
  /** PBI 329: true for a SignOff or NeedsInput item whose question was answered, which waits for a cell. */
  answered?: boolean;
  /** PBI 329: the decision on an answered item's last question, approve, changes or answer, or null. */
  decision?: string | null;
  /**
   * An operator's override buttons for this item, or null for anyone else. PBI 358: `unlockable` says whether the item
   * offers Unlock scenarios, true when its open run has a lock.
   */
  controls: { held: boolean; stoppable: boolean; requeueable: boolean; startable?: boolean; movable?: boolean; unlockable?: boolean } | null;
  startNow?: { reason: string; by: string | null } | null;
  /** PBI 358: the item's active Unlock scenarios override, with its reason, who set it and when, or null. */
  unlocked?: { reason: string; by: string | null; at: string } | null;
  moveEnded?: { control: "Move up" | "Move down"; at: string } | null;
  claim?: ClaimKey | null;
  /** PBI 1080: for an item marked Start now, each of its open dependencies, down the chain. */
  openDependencies?: OpenDependency[];
  durations?: ItemDurations;
  splitInto?: SplitChild[];
  recheck?: { last: string | null } | null;
  /** PBI 440: a re-queued merged item's feature files that are gone from the branch it waits on, or null. */
  featuresMissing?: { branch: string; files: string[] } | null;
  /** PBI 366: the feature change request the item waits on in FeatureChangeRequest, or null. */
  featureChange?: { path: string; reason: string; before: string; after: string }[] | null;
  /** PBI 365: whether the viewer is a product owner, who decides on a feature change request. */
  canDecideFeatureChange?: boolean;
  /** PBI 365: the latest decision on a feature change request of the item, with who made it and when, or null. */
  featureChangeDecision?: { kind: "approve" | "changes"; by: string; at: string } | null;
  /** PBI 395: the rule changes the item's last readiness check read, or null when it read none. */
  ruleChanges?: RuleChanges | null;
  /**
   * PBI 439: the rewrite the factory proposes for a NotReady item's body, each side line by line, each word marked
   * when it changes, or null. `id` names the proposal, and `canAccept` says whether this caller, the owner, may accept
   * it here, which needs an API that can edit the issue.
   */
  rewrite?: { id?: string; canAccept?: boolean; current: DiffWord[][]; proposed: DiffWord[][] } | null;
  /** PBI 453: the item's Retro, pending until it has run. Without it, no Retro section shows. */
  retro?: RetroData;
};

/** PBI 453: an improvement a Retro found, with the PBI it was filed as or commented on, or null until it's filed. */
export type RetroImprovementData = {
  text: string; kind: string; stage: string; record: string; about?: string;
  pbi: { repo: string; number: number; action: "filed" | "commented"; url: string } | null;
};

/**
 * PBI 453: an item's Retro (src/control/retro-filing.ts's RetroView): pending until it runs, given up after its calls
 * kept failing, none for a closed item that gets no Retro (a split parent, or one that ran no stage, PBI 710), or recorded with both its sections. `filing` says whether a
 * later try may still file an improvement with no PBI (`due`) or none will (`done`, `given up`).
 */
export type RetroData =
  | { state: "pending" | "none" }
  | { state: "given up"; tries: number }
  | { state: "recorded"; filing: "due" | "done" | "given up"; wentWell: { text: string }[]; canBeImproved: RetroImprovementData[] };

/** A word of a rule's Before or After, marked when it changes. */
export type DiffWord = { text: string; changed: boolean };

/**
 * PBI 395: an item's changes to the factory's own rules. Each names its place, its `key` ("§6" or the policy file's
 * path) and `name` ("spec section §6"), its Before and After, what's wrong with it, and, when it has both sides, its
 * words. `waiting` says the item waits for the owner's approval, `canApprove` that this viewer may give it, `approval`
 * who gave it for the changes as they read now, and `hash` what the approval sends back.
 */
export type RuleChanges = {
  changes: {
    place: { kind: "spec"; section: string } | { kind: "policy"; path: string };
    key: string; name: string; before: string | null; after: string | null; problem?: string;
    words: { before: DiffWord[]; after: DiffWord[] } | null;
  }[];
  waiting: boolean;
  canApprove: boolean;
  approval: { by: string; at: string } | null;
  hash: string;
};

export type Phase0Data = {
  runs: (Issue & { item_id: string; title: string; pr_url: string | null; merged_at: string | null; cost: number; risk_tier: string | null; tier_reasons: string[] | null })[];
  readinessSpend: number;
};

export type ActivityData = {
  events: { at: string; external_id: string | null; repo: string | null; title: string | null; kind: string; from: string | null; to: string | null; event: string | null;
    actor?: string | null; setting?: string | null; reason?: string | null; cleared?: boolean }[];
};

/** One setting as the Configuration page lists it: its value is null when it has none. */
/** `fromSop` marks the coding model while none is set, so its value is the SOP's `models.coding` (#1404). */
export type ConfigSetting = { key: string; label: string; value: string | null; editable?: boolean; clearable?: boolean; note?: string | null; fromSop?: boolean };

export type ConfigurationData = {
  runtime: ConfigSetting[];
  env: ConfigSetting[];
  canOperate: boolean;
  /** The API's time when it read the settings, against which a usage pause counts as active. */
  at?: string;
};

/** What POST /bff/v1/configuration takes: a runtime setting's key, its new value, empty to clear it, and why. */
export type SettingSent = { setting: string; value: string; reason: string };

/** What POST /bff/v1/overrides takes: a factory-wide override has no itemId. */
export type OverrideSent = { kind: string; reason: string; itemId?: string };
/** What POST /bff/v1/items/{id}/decisions takes: the sign-off note or the answer is its text. */
export type DecisionSent = { kind: "approve" | "changes" | "answer"; text: string };
/** What POST /bff/v1/items/{id}/feature-change takes: the Product Owner's decision and their note, which may be empty. */
export type FeatureChangeSent = { decision: "approve" | "changes"; note: string };
/** What POST /bff/v1/items/{id}/rule-approval takes: the hash of the rule changes the page showed. */
export type RuleApprovalSent = { ruleChangesHash: string };
/** What POST /bff/v1/items/{id}/rewrite-acceptance takes: the id of the proposed rewrite the page showed (PBI 439). */
export type RewriteAcceptanceSent = { rewrite: string };

/**
 * What a form's submit handler did:
 *   refused   it sent nothing, since the named field was empty or held only spaces
 *   failed    the factory refused it, or accepted it but the page's data couldn't be read again after, and the page
 *             shows `message`, such as "That item isn't waiting for this decision."
 *   accepted  the factory accepted it, and `data` is the page's data read again from the factory after
 */
export type Submitted<T> =
  | { outcome: "refused"; field: string }
  | { outcome: "failed"; message: string }
  | { outcome: "accepted"; data: T };

/** What each page draws with. `zone` is the viewer's IANA time zone, and `now` the time ages and running attempts count to. */
/** `onSubmit` takes a form's submit, with the button pressed by its text and the form's field as typed. Without it, as
 * when react-dom/server renders the page, a submit does nothing. */
export type FormName = "Controls" | "Sign off" | "Answer" | "Feature change" | "Rule approval" | "Rewrite acceptance";
export type OnSubmit = (form: FormName, button: string, value: string) => void;
export type FloorProps = {
  data: FloorData; zone: string; now: Date; message?: string | null; onSubmit?: OnSubmit;
  /** Told what the Controls' Reason field holds and whether it has focus, each time either changes (PBI 280). */
  onReasonField?: (field: { value: string; focused: boolean }) => void;
  /** Changes each time the factory accepts the Controls form, which draws the form afresh with its Reason field empty. */
  controlsKey?: number;
};
export type RunDetailProps = { data: ItemData; zone: string; now: Date; message?: string | null; onSubmit?: OnSubmit };
export type Phase0Props = { data: Phase0Data };
/** PBI 326: the transcript page draws with its one read, readTranscript's. */
export type TranscriptProps = { data: TranscriptData };
export type ActivityProps = { data: ActivityData };
/** `notice` says which setting the last change saved. `onChange` takes a setting's key, its new value and the reason. */
export type ConfigurationProps = {
  data: ConfigurationData; message?: string | null; notice?: string | null;
  onChange?: (setting: string, value: string, reason: string) => void;
};

/**
 * The pages' modules, web/src/pages/*.tsx, export these beside their components. A submit handler takes the button
 * pressed, by its text, and the form's field as typed.
 */
export type FloorModule = {
  submitFloorControls(call: Call, button: string, reason: string): Promise<Submitted<FloorData>>;
};
export type RunDetailModule = {
  submitItemControls(call: Call, item: ItemData, button: string, reason: string): Promise<Submitted<ItemData>>;
  submitSignOff(call: Call, item: ItemData, button: string, note: string): Promise<Submitted<ItemData>>;
  submitAnswer(call: Call, item: ItemData, button: string, answer: string): Promise<Submitted<ItemData>>;
  submitFeatureChange(call: Call, item: ItemData, button: string, note: string): Promise<Submitted<ItemData>>;
  submitRuleApproval(call: Call, item: ItemData, button: string, value: string): Promise<Submitted<ItemData>>;
  submitRewriteAcceptance(call: Call, item: ItemData, button: string, value: string): Promise<Submitted<ItemData>>;
};

/** Reads `path` from the BFF as JSON. Any answer but a 2xx rejects, naming the status and the API's error. */
async function read<T>(call: Call, path: string): Promise<T> {
  const r = await call(path);
  if (!r.ok) {
    const error = ((await r.json().catch(() => null)) as { error?: string } | null)?.error;
    throw new Error(`${path} answered ${r.status}${error ? `: ${error}` : ""}`);
  }
  return (await r.json()) as T;
}

/** Floor's one read of the factory. */
export const readFloor = (call: Call) => read<FloorData>(call, "/bff/v1/floor");

/**
 * PBI 326: what the transcript page shows for one stage attempt: the item, the attempt's row as Run detail has it,
 * whether it's still running, the raw JSON Lines file's address, and the transcript as stored, or null when it isn't.
 */
export type TranscriptData = {
  item: Named & { state: string };
  stage: Stage;
  running: boolean;
  /** The raw JSON Lines file, /bff/v1/blobs/{transcript_ref}, or null when the attempt has none. */
  rawHref: string | null;
  jsonl: string | null;
};

/**
 * The attempt still running, as Run detail has it (PBI 209, PBI 239): the item's newest attempt, if it has no end and the
 * item is In progress on an open run. A row a dead cell left open is never running.
 */
export function runningAttempt(d: ItemData): Stage | null {
  const at = (s: Stage) => (s.started_at ? Date.parse(s.started_at) : NaN);
  const newest = d.stages.reduce<Stage | null>((a, s) => (s.started_at && (!a?.started_at || at(s) >= at(a)) ? s : a), null);
  return newest && d.item.state === "InProgress" && d.run?.open === true && newest.status === "started" && !newest.ended_at ? newest : null;
}

/**
 * PBI 326: the transcript page's one read of the factory, for the item's `stage` attempt `attempt`: the item as Run
 * detail reads it, then the attempt's stored transcript as text from /bff/v1/blobs/{transcript_ref}, as the cell last
 * uploaded it. A transcript no longer stored, or one that can't be served, reads as null.
 */
export async function readTranscript(call: Call, id: string, stage: string, attempt: number): Promise<TranscriptData> {
  const d = await readItem(call, id);
  const s = d.stages.find((x) => x.stage_id === stage && x.attempt === attempt);
  if (!s) throw new Error(`the item has no "${stage}" attempt ${attempt}`);
  const rawHref = s.transcript_ref && d.linkBlobs ? `/bff/v1/blobs/${s.transcript_ref}` : null;
  let jsonl: string | null = null;
  if (rawHref) {
    const r = await call(rawHref);
    if (r.ok) jsonl = await r.text();
    else if (r.status !== 404) throw new Error(`${rawHref} answered ${r.status}`);
  }
  return { item: d.item, stage: s, running: runningAttempt(d) === s, rawHref, jsonl };
}

/** Run detail's one read of the factory. */
export const readItem = (call: Call, id: string) => read<ItemData>(call, `/bff/v1/items/${encodeURIComponent(id)}`);

/** The Phase 0 report's one read of the factory. */
export const readPhase0 = (call: Call) => read<Phase0Data>(call, "/bff/v1/phase0");

/** Activity's one read of the factory. */
export const readActivity = (call: Call) => read<ActivityData>(call, "/bff/v1/activity");

/** The Configuration page's one read of the factory. */
export const readConfiguration = (call: Call) => read<ConfigurationData>(call, "/bff/v1/configuration");
