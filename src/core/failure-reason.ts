// #756: why a failed stage attempt failed, as its failed /stage report and stage_run.failure_reason hold it. Never empty.

/** The reason a failed attempt gets when nothing says why it failed. */
export const FALLBACK_REASON = "unknown: no message captured";

/** A reason keeps its first 2000 characters, counted by code point, so a long last message still shows how it starts. */
const MAX = 2000;

/** What is known of why an attempt failed. Any may be missing. */
export type FailureDetail = {
  /** The stage's time limit, in minutes, when the attempt was stopped at it. */
  timeoutMinutes?: number;
  /** The text of an error the engine didn't expect. */
  error?: string;
  /** The exit code of an agent process that exited non-zero before it said anything. */
  exitCode?: number;
  /**
   * The last message of a stage's own agent call that ended without success, as one that says it failed. It's the
   * reason over any findings, and a blank one falls through to them.
   */
  lastMessage?: string;
  /** What the attempt's gate found, when it failed on them. */
  findings?: string[];
  /** The attempt's own message, the last thing its agent said. */
  message?: string;
};

const has = (s: string | undefined): s is string => typeof s === "string" && s.trim() !== "";
const cut = (s: string) => Array.from(s.trim()).slice(0, MAX).join("");

export const limitText = (minutes: number) => `${minutes} minute${minutes === 1 ? "" : "s"}`;

/**
 * The exit code in the SDK's error for a Claude Code process that exited non-zero, if the text is that error. Only the
 * error's own start matches, so an agent's message that quotes an exit code isn't read as one.
 */
export function exitCodeOf(text: string): number | undefined {
  const m = /^Claude Code process exited with code (-?\d+)/.exec(text);
  return m ? Number(m[1]) : undefined;
}

/**
 * The reason, in order: a time limit, an unexpected error's text, an exit code, a failed call's last message, the
 * findings, the attempt's message, else the fallback. A time limit wins over a message, since an agent stopped
 * mid-work said something that isn't why it failed.
 */
export function failureReason(d: FailureDetail): string {
  if (d.timeoutMinutes !== undefined) return `timed out: the attempt was still running at its time limit of ${limitText(d.timeoutMinutes)}`;
  if (has(d.error)) return cut(d.error);
  if (d.exitCode !== undefined) return cut(`the agent's process ended with exit code ${d.exitCode} before it sent any message`);
  if (has(d.lastMessage)) return cut(d.lastMessage);
  const found = (d.findings ?? []).filter(has);
  if (found.length) return cut(found.join("\n"));
  if (has(d.message)) return cut(d.message);
  return FALLBACK_REASON;
}

/** What stage_run.failure_reason holds for a report: a failed one's reason, the fallback in place of none, else null. */
export function storedFailureReason(status: string, reason: unknown): string | null {
  if (status !== "failed") return null;
  return typeof reason === "string" && reason.trim() !== "" ? cut(reason) : FALLBACK_REASON;
}
