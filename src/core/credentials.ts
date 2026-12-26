// #1052: credentials taken out of text the factory hands on, such as a stored transcript's commands in the Retro's
// prompt, and the retro PBIs and comments it files in a repo that may be public.

/** What a removed credential reads as. */
export const REMOVED = "[removed]";

/**
 * The shapes of credential an agent's commands can hold, each with what it becomes. A credential's whole value goes, so
 * the text must be read before it's clipped: a token cut in half no longer matches.
 */
const SHAPES: [RegExp, string][] = [
  // GitHub's tokens: installation, OAuth, user-to-server, personal and refresh, and fine-grained personal tokens. An
  // installation token may be stateless, ghs_<app id>_<JWT>, so the value takes `_`, `.` and `-` as well.
  [/\bgh[pousr]_[A-Za-z0-9._-]{20,}/g, REMOVED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REMOVED],
  // Anthropic's API keys.
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, REMOVED],
  // A run credential, <uuid>.<generation>.<64 hex>, and a bare run token, 64 hex.
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.\d+\.[0-9a-f]{64}\b/gi, REMOVED],
  [/\b[0-9a-f]{64}\b/gi, REMOVED],
  // An Azure storage connection string's key.
  [/\b(AccountKey=)[^;\s"']+/gi, `$1${REMOVED}`],
  // An Authorization header's value, whatever its scheme.
  [/\b(Authorization:\s*(?:Bearer|Basic|token)\s+)[^\s"']+/gi, `$1${REMOVED}`],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, `$1${REMOVED}`],
  // A password in a URL: scheme://user:password@host.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REMOVED}@`],
];

/** `text` with each credential it holds replaced by REMOVED. */
export function removeCredentials(text: string): string {
  return SHAPES.reduce((t, [shape, as]) => t.replace(shape, as), text);
}
