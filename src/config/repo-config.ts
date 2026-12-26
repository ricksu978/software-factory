// A repo's .factory/config.yml (spec §6 "Repo config", plan Task 9).
import YAML from "yaml";

/** The agent web tools a repo may allow its cells. The model gateway enforces the list (spec §6 "Web tools"). */
export const WEB_TOOLS = ["WebSearch", "WebFetch"] as const;
export type WebTool = (typeof WEB_TOOLS)[number];

export type RepoConfig = {
  sensitivePaths: string[];
  reviewers: string[];
  webTools: WebTool[];
  bdd: { parse: string; run: string; report: string };
  /** `setup` installs the repo's dependencies in a fresh checkout. The engine runs it before any stage. */
  commands: {
    test: string;
    /** #918: left out, Green's gate runs no lint command and no brief names one. */
    lint?: string;
    setup?: string;
    /**
     * PBI 1076: `setup_cache`, the folder, relative to the cell user's home, the repo's package manager keeps its
     * cache in, such as `.npm`. A starting cell copies the worker's filled cache for the repo into it before `setup`
     * runs. Left out, the cell has no cache mount and starts as before.
     */
    setupCache?: string;
  };
  /** PBI 369: how many hours apart the factory re-checks an item that failed its Definition of Done on main. */
  failedRecheckHours: number;
  /**
   * PBI 399: `command_timeout_minutes`, how many minutes the cell gives each command it runs before it stops it,
   * DEFAULT_COMMAND_TIMEOUT_MINUTES when the key is missing.
   */
  commandTimeoutMinutes?: number;
  /**
   * PBI 960: `live_evidence_hours`, how many hours after the running factory began running a commit with an item's
   * merge the factory waits for the item's live evidence before it lists the item under Floor's Waiting on you,
   * DEFAULT_LIVE_EVIDENCE_HOURS when the key is missing.
   */
  liveEvidenceHours?: number;
  /**
   * PBI 853: `ci_pending_minutes`, how many minutes the factory waits on CI still running on a commit a stage pushed
   * before it asks the pending-CI question, DEFAULT_CI_PENDING_MINUTES when the key is missing.
   */
  ciPendingMinutes?: number;
  /**
   * #1073: `merge_check`, the name of a GitHub check, such as "merge-check". Before the poller merges a PR whose head
   * doesn't hold the base's tip, it has GitHub merge the head into that tip on a temporary branch and waits for this
   * check to pass on the merged commit. It names a check, not a command: the factory runs nothing for it. Unset, a PR
   * behind its base merges as before.
   */
  mergeCheck?: string;
};

/** `failed_recheck_hours` when the key is missing (PBI 369). */
export const DEFAULT_FAILED_RECHECK_HOURS = 8;

/** `command_timeout_minutes` when the key is missing (PBI 399). */
export const DEFAULT_COMMAND_TIMEOUT_MINUTES = 15;

/** `live_evidence_hours` when the key is missing (PBI 960). */
export const DEFAULT_LIVE_EVIDENCE_HOURS = 24;

/** `ci_pending_minutes` when the key is missing (PBI 853): the 60 minutes every repo waited before the key. */
export const DEFAULT_CI_PENDING_MINUTES = 60;

/** Thrown for a missing or invalid config. `key` names the setting that's wrong. */
export class ConfigError extends Error {
  override name = "ConfigError";
  readonly key: string;
  constructor(key: string, detail = `missing or invalid ${key}`) {
    super(`.factory/config.yml: ${detail}`);
    this.key = key;
  }
}

function section<K extends string>(doc: Record<string, unknown>, key: string, fields: readonly K[]): Record<K, string> {
  const value = doc[key];
  if (!value || typeof value !== "object") throw new ConfigError(key);
  const out = {} as Record<K, string>;
  for (const f of fields) {
    const v = (value as Record<string, unknown>)[f];
    if (typeof v !== "string" || v.trim() === "") throw new ConfigError(`${key}.${f}`);
    out[f] = v;
  }
  return out;
}

function strings(doc: Record<string, unknown>, key: string): string[] {
  const v = doc[key] ?? [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) throw new ConfigError(key, `${key} must be a list of strings`);
  return v;
}

/** Only the two known tool names pass, so a typo can't widen what a cell may do. */
function webTools(doc: Record<string, unknown>): WebTool[] {
  const list = strings(doc, "web_tools");
  const unknown = list.filter((t) => !(WEB_TOOLS as readonly string[]).includes(t));
  if (unknown.length > 0) throw new ConfigError("web_tools", `web_tools allows only ${WEB_TOOLS.join(" and ")}, not ${unknown.join(", ")}`);
  return list as WebTool[];
}

/** `commands.lint` (#918) and `commands.setup` may be left out, but a present one must be a command. */
function optionalCommand<K extends "lint" | "setup">(doc: Record<string, unknown>, key: K): { [P in K]?: string } {
  const v = (doc.commands as Record<string, unknown> | undefined)?.[key];
  if (v === undefined) return {};
  if (typeof v !== "string" || v.trim() === "") throw new ConfigError(`commands.${key}`);
  return { [key]: v } as { [P in K]?: string };
}

/**
 * PBI 1076: `commands.setup_cache` may be left out, but a present one must name a folder under the cell user's home, such
 * as `.npm`: relative, with no `..`, so neither a cell's copy of the cache nor a fill's read of it can leave the home
 * folder. It lies outside the clone, so a stage's commit never picks the copy up.
 */
function setupCache(doc: Record<string, unknown>): { setupCache?: string } {
  const v = (doc.commands as Record<string, unknown> | undefined)?.setup_cache;
  if (v === undefined) return {};
  const parts = typeof v === "string" ? v.trim().split(/[\\/]+/).filter((p) => p !== "" && p !== ".") : [];
  if (typeof v !== "string" || parts.length === 0 || /^([\\/]|[A-Za-z]:)/.test(v.trim()) || parts.includes("..")) {
    throw new ConfigError("commands.setup_cache", "commands.setup_cache must name a folder under the cell user's home, relative and with no .., such as .npm");
  }
  return { setupCache: parts.join("/") };
}

/**
 * 8 when the key is missing or isn't a number above zero (spec §6). It never throws: a setting that only paces
 * re-checks of Failed items mustn't make the whole config invalid and stop the repo's pipeline.
 */
function recheckHours(doc: Record<string, unknown>): number {
  const v = doc.failed_recheck_hours;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : DEFAULT_FAILED_RECHECK_HOURS;
}

/**
 * 15 when the key is missing (PBI 399). Unlike `failed_recheck_hours`, a wrong value makes the config invalid: a limit
 * the cell guessed at would stop a repo's long commands, or leave a hung one running, without saying why.
 */
function commandTimeout(doc: Record<string, unknown>): number {
  if (!("command_timeout_minutes" in doc)) return DEFAULT_COMMAND_TIMEOUT_MINUTES;
  const v = doc.command_timeout_minutes;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new ConfigError("command_timeout_minutes");
  return v;
}

/** 24 when the key is missing (PBI 960). A value that isn't a whole number above zero makes the config invalid. */
function liveEvidence(doc: Record<string, unknown>): number {
  if (!("live_evidence_hours" in doc)) return DEFAULT_LIVE_EVIDENCE_HOURS;
  const v = doc.live_evidence_hours;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new ConfigError("live_evidence_hours", `live_evidence_hours must be a whole number of hours above zero, not ${JSON.stringify(v)}`);
  }
  return v;
}

/**
 * DEFAULT_CI_PENDING_MINUTES when the key is missing (PBI 853). As with `command_timeout_minutes`, a wrong value makes
 * the config invalid, so a typo can't leave the factory asking about CI sooner, or later, than the repo said.
 */
function ciPending(doc: Record<string, unknown>): number {
  if (!("ci_pending_minutes" in doc)) return DEFAULT_CI_PENDING_MINUTES;
  const v = doc.ci_pending_minutes;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new ConfigError("ci_pending_minutes");
  return v;
}

/**
 * Only `live_evidence_hours` from config.yml (PBI 960), 24 when it's missing or wrong or the repo has no config. The
 * live evidence check reads it alone: the readiness check already turns down a config where it's wrong.
 */
export function liveEvidenceHours(yamlText: string | null): number {
  try {
    return liveEvidence(parseYaml(yamlText));
  } catch {
    return DEFAULT_LIVE_EVIDENCE_HOURS;
  }
}

/**
 * Only `ci_pending_minutes` from config.yml, in milliseconds, 60 minutes when the key is missing, the value is wrong or
 * the repo has no config (PBI 853). The scheduler and Floor read it alone, as they read `failed_recheck_hours`: a
 * config that's invalid fails the item's readiness check anyway, and the cap then only decides when it's claimed.
 */
export function ciPendingCapMs(yamlText: string | null): number {
  let minutes = DEFAULT_CI_PENDING_MINUTES;
  try {
    minutes = ciPending(parseYaml(yamlText));
  } catch {
    // an invalid config keeps the default cap
  }
  return minutes * 60_000;
}

/** #1073: `merge_check` trimmed, or nothing when the key is missing. A value that isn't a check's name is invalid. */
function mergeCheck(doc: Record<string, unknown>): { mergeCheck?: string } {
  if (!("merge_check" in doc)) return {};
  const v = doc.merge_check;
  if (typeof v !== "string" || v.trim() === "") throw new ConfigError("merge_check", `merge_check must name a GitHub check, not ${JSON.stringify(v)}`);
  return { mergeCheck: v.trim() };
}

/**
 * Only `merge_check` from config.yml (#1073), null when it's missing or wrong or the repo has no config. The poller reads
 * it alone at the tip of the PR's base: a config wrong elsewhere fails the readiness check, and shouldn't change how a
 * PR already in review merges.
 */
export function mergeCheckName(yamlText: string | null): string | null {
  try {
    return mergeCheck(parseYaml(yamlText)).mergeCheck ?? null;
  } catch {
    return null;
  }
}

/**
 * #1031: the line the worker prints as it starts, naming the minutes its own repo's config.yml gives each command a cell
 * runs. The limit acts only when a command runs past it, so this line is the live evidence of the limit the factory
 * runs with. A missing key or file names the default 15, as a cell would use. A wrong value, or YAML that won't parse,
 * names the ConfigError instead, since a cell blocks its run on that config rather than run any command.
 */
export function commandTimeoutLine(yamlText: string | null): string {
  let minutes: number;
  try {
    minutes = commandTimeout(parseYaml(yamlText));
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return `worker: ${e.message}, so a cell blocks its run (#1031)`;
  }
  return `worker: the factory's own .factory/config.yml gives each command a cell runs ${minutes} minutes (#1031)`;
}

function parseYaml(yamlText: string | null): Record<string, unknown> {
  let doc: unknown = null;
  if (yamlText !== null) {
    try {
      doc = YAML.parse(yamlText);
    } catch (e) {
      throw new ConfigError("yaml", `not valid YAML: ${(e as Error).message}`);
    }
  }
  return (doc && typeof doc === "object" ? doc : {}) as Record<string, unknown>;
}

/**
 * Only `failed_recheck_hours` from config.yml, 8 when it's missing or wrong or the repo has no config (PBI 369). The scheduler
 * reads it alone, so a config that's wrong elsewhere still sets how often Failed items are re-checked.
 */
export function failedRecheckHours(yamlText: string | null): number {
  return recheckHours(parseYaml(yamlText));
}

/** Parses config.yml. Null means the repo has none, which fails on `bdd`, since such a repo can't run BDD. */
export function parseRepoConfig(yamlText: string | null): RepoConfig {
  const d = parseYaml(yamlText);
  return {
    sensitivePaths: strings(d, "sensitive_paths"),
    reviewers: strings(d, "reviewers"),
    webTools: webTools(d),
    bdd: section(d, "bdd", ["parse", "run", "report"] as const),
    commands: { ...section(d, "commands", ["test"] as const), ...optionalCommand(d, "lint"), ...optionalCommand(d, "setup"), ...setupCache(d) },
    failedRecheckHours: recheckHours(d),
    commandTimeoutMinutes: commandTimeout(d),
    liveEvidenceHours: liveEvidence(d),
    ciPendingMinutes: ciPending(d),
    ...mergeCheck(d),
  };
}
