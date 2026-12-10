// PBI 741: the rules a repo's CLAUDE.md or AGENTS.md sets for commit messages, so the brief of every stage that commits names them
// and the stage's new commits meet them from the start. A rule is a paragraph or a list item, joined onto one line,
// that mentions commit messages. Headings and fenced code are never rules.

const MENTIONS = /\bcommit messages?\b/i;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;

/** The paragraphs and list items of `markdown` that mention commit messages, each on one line, in order. */
export function commitRulesOf(markdown: string): string[] {
  const blocks: string[] = [];
  let block: string[] = [];
  let fence: string | null = null;
  const close = () => {
    if (block.length) blocks.push(block.join(" "));
    block = [];
  };
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      close();
      fence = marker;
      continue;
    }
    if (!line.trim() || /^\s{0,3}#{1,6}(\s|$)/.test(line)) {
      close();
      continue;
    }
    if (ITEM.test(line)) close();
    block.push((block.length ? line.trim() : line.replace(ITEM, "")).trim());
  }
  close();
  return blocks.filter((b) => MENTIONS.test(b));
}

/**
 * The brief's section naming the rules for commit messages that the repo's CLAUDE.md and AGENTS.md set, empty when
 * neither sets any. A rule both files hold, as when CLAUDE.md imports AGENTS.md, is named once.
 */
export function commitRulesNote(...markdowns: string[]): string {
  const rules = [...new Set(markdowns.flatMap(commitRulesOf))];
  if (!rules.length) return "";
  return `## Commit messages\n\nThe repo's CLAUDE.md or AGENTS.md sets ${rules.length === 1 ? "this rule" : "these rules"} for commit messages. Every commit you make meets ${rules.length === 1 ? "it" : "them"}:\n\n${rules.map((r) => `- ${r}`).join("\n")}`;
}
