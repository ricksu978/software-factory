// #820: Red passes only on the factory's own red verdict for every scenario it expects, read from the report the real
// run of bdd.run wrote during the attempt, and only when its agent's last message asks nothing. An agent whose last
// message says it couldn't read the run's results, or asks how to go on, moves the item to Needs input with its words,
// whatever the report holds. A Red attempt that reaches the real run keeps red evidence: the report path and each
// expected scenario's verdict.
import type { RedEvidence } from "./api-client.ts";
import type { Results } from "../bdd/messages.ts";

/** #820's live evidence, printed once as the worker starts: the change acts only when a Red attempt ends. */
export const RED_END_LINE = "worker: Red passes only on its own red verdict for every expected scenario from a report written during the attempt, and an agent that couldn't read the run's results or asks how to go on moves the item to Needs input (#820)";

// Code can hold a `?` that asks nothing, as a regex or a URL's query does, and so can a quoted scenario name, step or page
// text, a table's row, or the compiler's own "Did you mean 'total'?", so each is read as blank. A quote opens after a
// non-word character and closes before one, on the same line, so an apostrophe opens none.
// Each is blanked at its own length, so a match's index in the prose is its index in the message too.
const blank = (m: string) => " ".repeat(m.length);
/** Blanks the lines of an indented code block: four spaces or a tab, after a blank line, and not inside a list item. */
const withoutIndentedCode = (text: string): string => {
  let inList = false, code = false, afterBlank = true;
  return text.split("\n").map((line) => {
    if (!line.trim()) { afterBlank = true; return line; }
    const indented = /^(?: {4}|\t)/.test(line);
    code = indented && !inList && (code || afterBlank);
    if (!indented) inList = /^ {0,3}(?:[-*+]|\d+[.)])\s/.test(line) || (inList && (!afterBlank || /^\s/.test(line)));
    afterBlank = false;
    return code ? blank(line) : line;
  }).join("\n");
};
const withoutBlocks = (text: string) => withoutIndentedCode(text.replace(/```[\s\S]*?(```|$)/g, blank).replace(/(?<=^|\n)[ \t]*~~~[\s\S]*?(?:\n[ \t]*~~~|$)/g, blank))
  .replace(/^[ \t]*\|.*$/gm, blank);
const DID_YOU_MEAN = /\bDid you mean (?:the (?:static|instance) member |to (?:use|write|call|import) )?(?:'[^'\n]+'|"[^"\n]+"|`[^`\n]+`|‘[^’\n]+’|“[^”\n]+”)\s?\?/gi;
// What a message says someone else said, "the fake agent ends with: …", isn't the agent's own word. What a report or the
// run's output says is how the agent tells what it read, so that stays.
const REPORTED = /(?:\b(?:ends?|ended|ending)\s+with|(?<!\b(?:I|we|results?|output|report|logs?|ndjson|summary|it)\s+)\bsays):[ \t]+[^\n]*?(?:[.!?](?=\s|$)|(?=\n|$))/gi;
const unquoted = (text: string) => withoutBlocks(text).replace(DID_YOU_MEAN, blank)
  .replace(/(?<!\w)"[^"\n]*"(?!\w)|“[^”\n]*”|«[^»\n]*»|(?<!\w)'(?=\S)[^\n]*?(?<=\S)'(?!\w)|‘[^\n]*?’(?!\w)/g, blank)
  .replace(REPORTED, blank);
// A code span opens and closes with the same number of backticks. One that holds only a report's path, or the tag @local,
// keeps its words.
const withoutSpans = (text: string) => text.replace(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g,
  (m: string, _ticks: string, code: string) => /^\s*(?:[\w./-]+\.ndjson|@local)\s*$/.test(code) ? m.replaceAll("`", " ") : blank(m));
const prose = (text: string) => unquoted(withoutSpans(withoutBlocks(text).replace(DID_YOU_MEAN, blank)));

/** The line `sop/prompts/red.md` gives Red's agent to say it couldn't read the results, or needs an answer: `QUESTION: …`. It asks nothing only when it's empty or "none" is all it says. */
const QUESTION_LINE = /^[ \t>*_#-]*QUESTION:(?![*_ \t]*(?:[Nn]one|NONE|[Nn]othing|NOTHING|[Nn]o [Qq]uestions?|[Nn]\/[Aa])[ \t.!*_]*$)[*_ \t]*[^\s*_]/m;

/** The names of a feature file's scenarios, which an agent may list without quotes, `?` and all. */
export const scenarioTitles = (feature: string): string[] =>
  [...feature.matchAll(/^\s*(?:Scenario(?: Outline| Template)?|Example):[ \t]*(\S.*?)\s*$/gm)].map((m) => m[1]!);

/** The text with each of `titles` blanked, an outline's `<placeholder>` standing for any words. A one-word title may be an ordinary word, so it stays. */
const withoutTitles = (text: string, titles: string[]): string => titles.filter((t) => /\s/.test(t)).sort((a, b) => b.length - a.length)
  .reduce((said, t) => said.replace(new RegExp(t.split(/<[^<>]+>/).map((x) => RegExp.escape(x)).join(String.raw`[^\n]+?`), "g"), blank), text);

// A request put as a plain sentence: "let me know how …", "tell me whether …". It must open a clause or follow "please"
// or "you to", so "the results tell me which scenarios fail" asks nothing. "Let me know if …" is mostly a polite close, so
// it counts only when it offers the owner a choice, as "if I should" or "if you want me to". An offer to "change anything"
// or "make any changes" names no choice, so it's a polite close too, unless an "or leave it …" gives one.
const EDIT = String.raw`(?:change|adjust|tweak|edit|alter|modify|revise|rework|redo|refine|update|fix|add|do|make|explain|clarify|go\s+over|look\s+at)`;
const ANYTHING = String.raw`(?:anything|something|any\s+of\s+(?:it|this|that|them)|(?:(?:any|some)\s+)?(?:(?:more|other|further|additional|small)\s+)*(?:changes?|adjustments?|tweaks?|edits?|updates?|fixes|modifications?|revisions?))`;
const OPEN_ENDED = String.raw`\s+${EDIT}(?:(?:\s+or\s+|,\s*(?:or\s+)?)${EDIT})*\s+${ANYTHING}\b(?![^.!?\n]*\bor\s+(?:to\s+)?(?:leave|keep|go\s+on|wait|stop|hand)\b)`;
const IF_CHOICE = String.raw`if\s+(?:(?:I|we)\s+should|you\s+(?:want|need|prefer)\s+(?:me|us)\s+to|you(?:['’]d|\s+would)\s+(?:(?:like|prefer|want)\s+(?:me|us)\s+to|(?:rather|prefer)\s+(?:I|we)))(?!${OPEN_ENDED})`;
// "Let me know what you think." is a polite close too.
const WHAT = String.raw`what(?!\s+you\s+think\s*(?:[.!,;)]|$|\n))`;
// Unblocking the agent: "please allow the read", "I need you to grant me access".
const ALLOW = String.raw`(?:allow|approve|grant|permit|authori[sz]e|unblock|(?:give|get)\s+(?:me|us)|let\s+(?:me|us)\s+(?!know\b))`;
const REQUEST = new RegExp(String.raw`(?:(?:^|[.!?:;,—–]\s|\n)[\s*_>\d.)-]*(?:(?:and|so|then|or|but|just)\s+)*|\b(?:please|you\s+to)\s+(?:just\s+)?)`
  + String.raw`(?:(?:let\s+(?:me|us)\s+know|tell\s+(?:me|us))\s+(?:how|whether|which|${WHAT}|${IF_CHOICE}))\b|\bplease\s+(?:(?:just|also|either)\s+)?(?:advise|choose|pick|decide|${ALLOW}|(?:confirm|say)\s+(?:how|whether|which|what|${IF_CHOICE}))\b`, "i");
// A request in the imperative: "Reply with 1 or 2", "Pick one: …", "Please confirm the approach", "Please run … and paste
// the output". It must open its sentence, or follow a colon, a dash or an "if …," so "the page asks you to please confirm"
// and "the stubs take the call, reply with 404" ask nothing.
const OPENS = String.raw`(?:^|[.!?:;—–]\s|\n)[\s*_>\d.)-]*(?:(?:if|to|before|once|when)\b[^.!?\n]*?,\s+)?(?:(?:and|so|then|or|but|just)\s+)*`;
const HAND_OVER = String.raw`(?:paste|send|share|post|attach|provide|copy|show\s+(?:me|us)|tell\s+(?:me|us)|let\s+(?:me|us)\s+know)`;
const IMPERATIVE = new RegExp(String.raw`${OPENS}(?:please\s+)?(?:(?:reply|respond|answer)\s+(?:(?:with|by)\b(?!\s+(?:an?\s+)?\d{3}\b)|here\b|\d\b)`
  + String.raw`|(?:pick|choose|select)\s+(?:(?:one|an?\s+option|either)(?=[\s*_]*(?:[.!:;,—–]|$|\n|\s(?:of\s+(?:these|them|the\s+(?:\w+\s+)?(?:options|ways|two|three))|and|before|so)\b))|between\b|option\b|from\s+(?:these|the\s+(?:options|list))\b)`
  + String.raw`|(?:re-?)?run\b[^.!?\n]*?\b(?:and|then)\s+(?:then\s+)?${HAND_OVER}\b|paste\s+(?:me\s+)?(?:the|its|their)\b|confirm\b[^.!?\n]*\b(?:before\s+I|and\s+I['’]ll|so\s+(?:that\s+)?I\s+can)\b)`
  + String.raw`|(?:${OPENS}|,\s+|\b(?:so|and|then|but)\s+)please\s+(?:(?:just|also|either)\s+)?(?:confirm|reply|respond|answer|select|(?:re-?)?run|${HAND_OVER})\b`, "i");
// A need the agent states for itself: "I need your decision on …", "I'd like to know whether …".
const NEEDS = String.raw`\b(?:I|we)(?:['’]ll)?\s+(?:(?:still|also|just|now|will|do)\s+)*(?:need|want)|\b(?:I|we)(?:['’]d|\s+would)\s+(?:(?:still|also|just)\s+)*(?:like|need)|\b(?:I|we)(?:['’](?:m|re)|\s+am|\s+are)\s+(?:(?:still|now)\s+)*(?:waiting\s+(?:for|on)|awaiting)`;
const YOURS = String.raw`your\s+(?:[\w'’-]+\s+)?(?:decision|answer|go[-\s]ahead|approval|permission|input|guidance|call|choice|reply|confirmation|sign-off|say-so|ok(?:ay)?)`;
// Access or permission is the agent's to ask for only when it's for its own read, command or work: "access to the output
// file", "permission to run it". "I need access to the store in the step" describes a step.
const ITS_FILE = String.raw`(?:(?:(?!(?:in|on|from|for|with|so)\b)[\w'’./-]+\s+){0,5}?(?:results?|output|report|logs?|[\w./-]*\.ndjson)\b|(?:the|that|this|my)\s+(?:[\w'’-]+\s+)?(?:read|commands?|tool|tool\s+call|terminal|shell|sandbox|workspace|files?|directory|folder)\b|\s+(?=[.!]|$|\n))`;
const TO_GO_ON = String.raw`(?:go\s+(?:on|ahead)|continue|proceed|finish)\b`;
const ITS_WORK = String.raw`(?:${TO_GO_ON}|(?:re-?run|run|execute|use|stub|install|edit|change|write|add)\b|(?:read|see|open|view|load|access)\s+${ITS_FILE})`;
const ITS_ACCESS = String.raw`(?:(?:(?:the|some)\s+)?|to\s+(?:have|be\s+(?:given|granted))\s+)(?:access\s+to\s+(?:${ITS_FILE}|[^.!?\n]*\b(?:to|before\s+I(?:\s+can)?|so\s+(?:that\s+)?I\s+can)\s+${TO_GO_ON})|(?:permission|approval)\s+(?:to\s+${ITS_WORK}|for\s+${ITS_FILE}))|to\s+be\s+(?:allowed|permitted)\s+to\s+${ITS_WORK}`;
// The need was met by the work: "…, so I exported it", "…, so the step reads the table". One that left the agent stopped,
// or only trying, as "so I stopped" or "so the step is unfinished", wasn't.
const DID = String.raw`(?:(?:I|we)(?:['’]ve|\s+have)?\s+(?:(?:now|also|just|then)\s+)*(?!(?:stopped|paused|held|left|waited|asked|tried|attempted|ran|re-?ran|skipped|can|could|may|might|must|should|would|will|am|are|was|were|have|had|do|did|need|want|know|cannot|not|never|haven|only)\b|\w+n['’]t\b)\w+|(?:it|(?:the|a|an|each|every|my)\s+(?:[\w'’-]+\s+){0,3}?(?:steps?|stubs?|hooks?|helpers?|fixtures?|Given|When|Then|modules?|support\s+files?)|[\w./-]+\.[cm]?[jt]sx?)\s+(?:(?:now|also|just|then)\s+)*(?!(?:is|are|was|were|has|have|had|can|cannot|could|will|would|should|must|may|might|stays?|waits?|remains?|needs?|fails?|does|do|did|still|only|depends?)\b|\w+n['’]t\b)\w+)`;
const UNMET = String.raw`(?!(?:[^.!?\n]|[.!?](?=\S))*?\bso\s+${DID}\b)`;
const MET_BY = String.raw`(?<!(?:^|[.!?,:;]\s|\n|\b(?:and|so)\s)[\s*_>-]*${DID}\b[^.!?\n]*\b(?:because|since|as)\s+)`;
const NEED = new RegExp(String.raw`(?:${NEEDS})\s+(?:${YOURS}|you\s+to\s+(?:decide|choose|pick|confirm|say|${ALLOW}))(?!\w)`
  + String.raw`|${MET_BY}(?:${NEEDS})\s+(?:(?:a|an|some)\s+(?:decision|answer|go-ahead|approval|guidance)\s+(?:on|about|from|before)\b|${ITS_ACCESS}|to\s+know\s+(?:how|whether|which|what|if)\b)${UNMET}`, "i");
// The agent's own read of the run's results, as a subject: "the read of the output file", "reading the report".
const ITS_READ = String.raw`(?:reads?\s+of|access\s+to|(?:reading|opening|seeing|viewing|accessing))\s+(?:[\w'’./-]+\s+){0,4}?(?:results?|output|report|logs?|[\w./-]*\.ndjson)(?:\s+files?)?`;
// The agent is stopped until the owner answers: "I won't go on without your go-ahead", "Waiting for your approval", "I'm
// stopped until you approve". A wait needs the agent as its subject, or none, so "the page is waiting for your answer"
// asks nothing.
const WAIT = String.raw`(?:wait(?:ing)?\s+(?:for|on)|awaiting|pending)\s+${YOURS}`;
// So does a stop "without your approval": the agent, its command or its read, or no subject at all, as "Can't go on without
// your approval". The words between may not start a clause about something else, as in "that can't merge without …".
const NOT_WITHOUT = String.raw`(?:can['’]t|cannot|can\s+not|couldn['’]t|could\s+not|won['’]t|will\s+not|wouldn['’]t|would\s+not|shouldn['’]t|should\s+not|don['’]t|do\s+not|(?:(?:['’](?:m|re)|am|are)\s+)?(?:not|unable|stuck|stopped|blocked|paused)|(?:['’]d|would)\s+rather\s+not)`;
const SAME_CLAUSE = String.raw`(?:(?!\b(?:why|how|whether|which|where|who|because|since|so|but|if|when|,\s+and\s+(?:the|an?|no|it)|that\s+(?:the|an?|no|it|they|can|cannot|could|is|are|was|will|won|never|stays?|needs?|waits?|\w+n['’]t))\b)[^.!?\n])*?`;
const STOPPED = new RegExp(String.raw`(?:\b(?:I|we)\s*(?:(?:still|also|just|now|really|simply)\s+)*${NOT_WITHOUT}|(?:^|[.!?]\s|\n)[\s*_>-]*(?:(?:and|so|but|now|still)\s+)*${NOT_WITHOUT}`
  + String.raw`|\b(?:Red|nothing(?:\s+(?:more|else))?|(?:my|the|that|this)\s+(?:[\w'’-]+\s+)?(?:read|command|tool\s+call)|${ITS_READ})\s+(?:can(?:['’]t|not)?|won['’]t|is|was)|\bno\s+way\s+(?:on|forward))\b${SAME_CLAUSE}\bwithout\s+${YOURS}\b`
  + String.raw`|(?:^|[.!?:;,—–]\s|\n)[\s*_>-]*(?:(?:and|so|but|now|still|just|only|currently)\s+)*${WAIT}\b`
  + String.raw`|\b(?:I|we)\b[^.!?\n]*?(?:\b(?:and|so|am|are|will)|['’](?:m|re|ll))\s+(?:(?:now|still|just|only|currently)\s+)*${WAIT}\b`
  + String.raw`|(?:\b(?:I|we)(?:['’]\w+|\s+(?:am|are|will|won['’]t|can['’]t|cannot|have|do\s+not|don['’]t))\b|(?:^|[.!?]\s|\n)[\s*_>-]*(?:stopped|paused|blocked|holding|waiting)\b)[^.!?\n]*\b(?:until|till|unless|before)\s+you(?:['’]ve|\s+have)?\s+(?:approved?|answer(?:ed)?|decided?|repl(?:y|ied)|confirm(?:ed)?|say|said|choose|chosen|agreed?)\b`, "i");

// The owner's input is needed on something: "your input is needed on whether …", or "your decision is needed" as its own
// sentence. "The page says your approval is needed on every order" is the product's, so "on" or "about" a thing counts
// only where the sentence opens with it.
const YOURS_IS_NEEDED = String.raw`${YOURS}\s+(?:is|will\s+be)\s+(?:(?:still|also|now|first)\s+)*(?:needed|required)`;
const NEEDED_ON = new RegExp(String.raw`\b${YOURS_IS_NEEDED}\s+(?:(?:on|about|for|as\s+to|to\s+(?:decide|choose|say|settle))\s+)?(?:whether|how|which|what|if)\b`
  + String.raw`|(?:^|[.!?;—–]\s|\n)[\s*_>\d.)-]*(?:(?:and|so|but|then)\s+)*${YOURS_IS_NEEDED}(?:\s+(?:on|about|here|now|to\s+${TO_GO_ON})(?!\w)|\s*[*_]*(?:[.!:;,—–]|$|\n))`, "i");

// What needs the owner is the agent's own read: "the read of the output file needs your approval", "allow the read of the
// output file". A product's order may need an approval too, so the read, or the agent's command, is named,
// and an approval that isn't called "your" counts only for "the read of …" or "my …".
const UNBLOCK = new RegExp(String.raw`\b(?:${ITS_READ}|(?:my|the|that|this)\s+(?:[\w'’-]+\s+)?(?:read|command|tool\s+call))\s+(?:(?:still|also|now|first)\s+)*(?:needs?|requires?)\s+(?:${YOURS}|(?<=\b(?:reads?\s+of|my)\s[^.!?\n]*)(?:an?\s+)?(?:approval|permission)|to\s+be\s+(?:allowed|approved|permitted|granted|unblocked))\b`
  + String.raw`|\b${YOURS}\s+is\s+(?:still\s+)?(?:needed|required)\s+(?:to\s+(?:read|open|see|view|access)|(?:for|before)\s+(?:me|my|I|${ITS_READ}))\b`
  + String.raw`|(?:^|[.!?:;,—–]\s|\n)[\s*_>\d.)-]*(?:(?:and|so|then|or|but|just)\s+)*(?:allow|approve|grant|permit|authori[sz]e|unblock)\s+(?:me\b|us\b|my\s+read|(?:the\s+)?${ITS_READ})`, "i");

// The agent leaves the choice to the owner: "I'm not sure how to go on", "it's up to you whether I stub it". One it went on
// to make itself, "I'm not sure which row to read, so the step reads both", asks nothing.
const OPEN_CHOICE = String.raw`(?:how\s+(?:best\s+)?|whether\s+(?:or\s+not\s+)?|if\s+|what\s+|which\s+(?:(?!to\b)[\w'’-]+\s+){0,4}?)(?:to\b|(?:I|we)\s+(?:should|can|ought\s+to)\b)`;
const UNDECIDED = String.raw`(?:(?:not|n['’]t)\s+(?:(?:entirely|quite|really|at\s+all)\s+)?(?:sure|certain|clear)|unsure|uncertain|undecided|stuck)(?:\s+(?:about|on|of|as\s+to))?`;
const LEFT_TO_YOU = new RegExp(String.raw`(?:\b(?:I|we)(?:['’](?:m|re)|\s+(?:am|are))\s+(?:(?:still|now|just|really|also)\s+)*${UNDECIDED}|(?:^|[.!?]\s|\n)[\s*_>-]*(?:still\s+)?${UNDECIDED}`
  + String.raw`|\b(?:I|we)\s+(?:(?:still|just|really|also)\s+)*(?:(?:don['’]t|do\s+not)\s+(?:(?:really|yet)\s+)*know|(?:can['’]t|cannot|can\s+not)\s+(?:decide|tell)))\s+${OPEN_CHOICE}${UNMET}`
  + String.raw`|(?:\b(?:it|that|this|(?:the\s+)?(?:rest|choice|decision))(?:['’]s|\s+(?:is|remains))|(?:^|[.!?]\s|\n)[\s*_>-]*(?:whether|how|which|what)\b[^.!?\n]*\bis)\s+(?:(?:still|now|really|entirely|completely|all)\s+)*up\s+to\s+you\b`
  + String.raw`|(?:\b(?:it|that|this)(?:['’]s|\s+is)|\bwhether\b[^.!?\n]*\bis|(?:^|[.!?]\s|\n)[\s*_>-]*)\s*(?:(?:still|now|really|entirely)\s+)*your\s+(?:call|decision|choice)(?=\s*(?:[.,;:!)*_—–]|$|\n)|\s+(?:whether|how|which|what|if)\b)`
  + String.raw`|\b(?:the|that|this)\s+(?:choice|decision|call)\s+is\s+(?:yours\b|with\s+you\b)|\b(?:I|we)(?:['’]ll|\s+will|['’]d|\s+would)?\s+(?:rather\s+)?leave\s+(?:it|that|this|the\s+(?:choice|decision|call))\s+(?:up\s+)?to\s+you\b`, "i");

/** Whether a message asks something, on any line of it, outside code and quoted text: a `?` that ends a sentence, or a plain request such as "let me know how" "I need your decision" or "please allow the read", a stop until the owner answers, or a choice left to the owner. */
export const asks = (text: string): boolean => {
  const said = prose(text);
  return /\?(?=[\s*_)"'»”’!]|$)/.test(said) || REQUEST.test(said) || IMPERATIVE.test(said) || NEED.test(said) || UNBLOCK.test(said) || NEEDED_ON.test(said) || STOPPED.test(said) || LEFT_TO_YOU.test(said);
};

const CANNOT = String.raw`(?:couldn['’]t|could not|can['’]t|cannot|can not|(?:(?:was|were|am|are|is|been)\s+)?(?:still\s+)?unable to|(?:(?:wasn|weren|haven|hadn|isn|aren)['’]t|(?:was|were|am|are|have|had)? ?not)\s+(?:been\s+)?(?:able|allowed|permitted) to|(?:(?:didn|haven|hadn)['’]t|(?:did|have|had)\s+not|never)\s+managed?\s+to|failed to|(?:have|had)\s+no\s+way\s+to|(?:(?:don|didn)['’]t|(?:do|did)\s+not)\s+have\s+(?:a|any)\s+way\s+to)`;
const LOOK = String.raw`(?:look\s+(?:at|through)|inspect|examine)`;
const ADVERBS = String.raw`(?:(?:still|also|then|again|just|even|actually|really|yet)\s+)*`;
// What makes a noun before it the product's own: "the report service", "the results component", "the logs table".
const PRODUCT = String.raw`\s+(?:(?:page|screen|view|tab|table|list|panel|service|component|module|api|endpoint|route|handler|store|database|collection|function|method|helper|builder|writer|reader|parser|exporter|generator|renderer|formatter|client|server|model|type|schema|interface|fixture|stub|mock|fake|widget|template|bucket|queue|topic|step|scenario|feature|button|section|form|dialog|modal|chart|card|column|row|field|record|link|url|prop|object|constant|package)s?|repositor(?:y|ies)|class(?:es)?|librar(?:y|ies)|code|logic)\b`;
const NOUN = String.raw`(?:results?|output|report|logs?|[\w./-]*\.ndjson)\b`;
// The words between the verb and the noun. One such as "in" or "wrong" means something else went unseen: "I couldn't see
// a crash in the report" comes from an agent that read it.
const GAP = String.raw`(?:files?\s+with\s+|(?!(?:in|on|among|with|why|how|whether|if|where|any\s+(?:problem|issue|error)s?|anything\s+wrong|that\s+the|propert(?:y|ies))\b)[\w'’./-]+\s+){0,7}?`;
// The run's results named by what the run did: "what the run wrote", "what it printed". A command in backticks is blank by
// now, so "what `npm run bdd` wrote" is "what" and a gap. "What the command printed" may be the product's.
const WROTE = String.raw`(?:wrote|printed|reported|logged|output|produced|returned|showed)\b`;
const WHAT_RUN_WROTE = String.raw`what\s+(?:(?:the|my|that|this)\s+)?(?:(?:[\w'’-]+\s+){0,2}?(?:run|bdd|bdd\.run|cucumber|tests|suite)\s+)(?:(?:had|has|have|actually)\s+)*${WROTE}`;
const WHAT_IT_WROTE = String.raw`what(?:\s+it\s+|\s{4,})(?:(?:had|has|actually)\s+)*(?:wrote|written|printed)\b`;
// A noun that no product word follows, or that is named as the run's.
const READ_NOUN = String.raw`(?:${WHAT_RUN_WROTE}|${WHAT_IT_WROTE}|(?:run['’]s|cucumber|bdd)\s+${NOUN}|${NOUN}(?!${PRODUCT}))`;
const READING = String.raw`(?:reading|seeing|opening|accessing|viewing|loading|getting at|looking at|inspecting|examining)`;
// A read the agent was refused, as "I was denied access to the run's results" or "I was blocked from reading the output".
const REFUSED = String.raw`(?:refused|denied|blocked|rejected|disallowed|forbidden)`;
const WAS_REFUSED = String.raw`(?:(?:have|has|had)\s+)?(?:was|were|am|are|been|got)\s+${ADVERBS}(?:refused|denied|(?:blocked|stopped|prevented|barred|kept)\s+from\s+${READING})`;
const NO_READ = String.raw`(?:${WAS_REFUSED}|${CANNOT}\s+${ADVERBS}(?:read|see|open|access|view|load|get at|${LOOK})|(?:(?:have|had)\s+no|(?:(?:don|didn)['’]t|(?:do|did)\s+not)\s+have\s+(?:a|any))\s+way\s+of\s+${READING}|(?:(?:don|didn)['’]t|do not|did not) have (?:any )?(?:access to|permission to (?:read|see|open|access|view|load))|(?:have|had) no (?:access to|permission to (?:read|see|open|access|view|load)))\s+${GAP}${READ_NOUN}`;
const RUN = String.raw`(?:run|tests?|bdd|bdd\.run|cucumber|scenarios?|suite|command)(?:['’]s?)?`;
// Getting or finding is said of much besides a read, "I couldn't get the page to list results", so what wasn't got must be
// the noun itself: the run's own, or one with "the" or "any" before it.
const RUNS_OWN_NOUN = String.raw`(?:(?:the|its|their|my|this|that|these|those|any)\s+)?(?:(?:(?!(?:to|in|on|of|for|from|with|that|which)\b)[\w'’./-]+\s+){0,2}?${RUN}\s+(?:(?:actual|full|final|real)\s+)?${NOUN}(?!${PRODUCT})(?:\s+files?)?|${NOUN}(?:\s+files?)?\s+(?:of|from)\s+(?:the|that|this|my)\s+(?:\w+\s+)?${RUN}|output\s+files?|[\w./-]*\.ndjson|${WHAT_RUN_WROTE})`;
const GOT_NOUN = String.raw`(?:${RUNS_OWN_NOUN}|(?:the|its|their|those|these|that|any)\s+(?:(?:actual|full|whole|final|real)\s+)?${NOUN}(?!${PRODUCT}|\s+to\b))`;
// "I haven't seen the run's results", "I've not read them", "I have yet to see the output".
const HAVE_NOT = String.raw`(?:(?:haven|hadn)['’]t|(?:(?:have|had)\s+)?(?:not|never))\s+${ADVERBS}(?:seen|read|opened|viewed|accessed|looked\s+at|got(?:ten)?|received|obtained|retrieved)`;
// What makes "the" results or output the product's by the words after it: "the log line", "the output format", "the results
// of the search", "the report the export writes". Naming the run, or where the agent would read it, leaves it the run's:
// "the output from the terminal", "the output the run wrote". A name in backticks is a wide gap by now, which rules nothing out.
const ITS_SOURCE = String.raw`(?:[\w'’-]+\s+){0,2}?(?:${RUN}|re-?runs?|attempts?|terminal|console|shell|bash|tool|stdout|stderr|file|results?|output|report|logs?|[\w./-]*\.ndjson)`;
const OF_THE_PRODUCT = String.raw`\s+(?:(?:format|line|message|entry|change)s?\b|entries\b|(?:of|from)\s{1,2}(?:the|an?)\s{1,2}(?=\w)(?!${ITS_SOURCE}s?\b)|the\s{1,2}(?=\w)(?!(?:[\w'’-]+\s+){0,2}?(?:(?:re-?)?runs?|tests|bdd|cucumber|suite|command|tool)\b))`;
const NO_GET = String.raw`(?:${HAVE_NOT}|(?:have\s+)?yet\s+to\s+(?:see|read|open|view|get|receive)|${CANNOT}\s+${ADVERBS}(?:get(?:\s+(?:to|hold\s+of))?|retrieve|obtain|find|fetch|receive)|(?:didn['’]t|did\s+not)\s+${ADVERBS}(?:get|see|read|receive|obtain|${LOOK})|never\s+(?:got|saw|received|obtained)|(?:(?:was|were)n['’]t|(?:was|were)\s+(?:not|never))\s+${ADVERBS}(?:shown|given|sent))\s+(?:${RUNS_OWN_NOUN}|${GOT_NOUN}(?!${OF_THE_PRODUCT}))`;
// "I don't have the run's results." A bare "the report" may be one the product has yet to make.
const HAS_NONE = String.raw`(?:(?:(?:don|didn)['’]t|(?:do|did)\s+not)\s+${ADVERBS}have|(?:have|had)\s+(?:no|none\s+of))\s+(?:${RUNS_OWN_NOUN}|(?:(?:the|its|their|those|these|that|any)\s+)?(?:(?:actual|full|whole|final|real)\s+)?(?:results|output)\b(?!${PRODUCT}|\s+to\b))`;
// The agent is the subject: "I" or "we", also as in "I ran them but couldn't read …", or left out at a sentence's start.
const AGENT_COULD_NOT = new RegExp(String.raw`(?:\b(?:I|we)(?:['’](?:m|ve|re|d))?\s+(?:[^.!?\n]*?\b(?:but|and|so|yet)\s+)?|(?:^|[.!?]\s|\n)[\s*_>-]*)${ADVERBS}(?:${NO_READ}|${NO_GET}|${HAS_NONE})`, "gi");
// In the passive no agent is named, so the noun must be the run's: "the run's results", "the output of the run", or a bare
// "the results", "the results file" or "the output file". A bare "the report" may be the product's own, as may one that explains a failure.
const RUNS_NOUN = String.raw`(?:(?:the|its|their|my|this|that|these|those)\s+)?(?:(?:[\w'’./-]+\s+){0,3}?${RUN}\s+(?:[\w'’-]+\s+){0,2}?${NOUN}(?:\s+files?)?|${NOUN}(?:\s+files?)?\s+(?:of|from)\b(?:\s+(?:the|that|this|my)\s+(?:\w+\s+)?${RUN})?|results(?:\s+files?)?|(?:output|report)\s+files?|[\w./-]*\.ndjson|${WHAT_RUN_WROTE})`;
// A read that was refused is the agent's, so there a bare "the output" is the run's too. So is any noun of "my read of …".
const REFUSED_NOUN = String.raw`(?:${RUNS_NOUN}|(?:the|its|their|my|that)\s+(?:(?:actual|full|whole|final|real)\s+)?output)`;
const MY_NOUN = String.raw`(?:${RUNS_NOUN}|(?:the|its|their|my|that)\s+(?:(?:actual|full|whole|final|real)\s+)?${NOUN})`;
const CLAUSE = String.raw`(?:(?:^|[.!?]\s|\n)[\s*_>-]*|[,;—–]\s*|\b(?:but|and|so|though|although|however,?)\s+|\bI\s+${CANNOT}\b[^.!?\n]*(?:\b(?:because|since|as)\s+|:\s*))`;
const UNREADABLE = String.raw`(?:is|are|was|were)\s+(?:(?:all|both|completely|entirely|simply)\s+)*${ADVERBS}(?:unreadable|inaccessible)`;
const RUNS_RESULTS_UNREAD = new RegExp(String.raw`${CLAUSE}${RUNS_NOUN}\s+${ADVERBS}(?:${CANNOT}\s+${ADVERBS}be\s+(?:read|seen|opened|accessed|viewed|loaded)|(?:(?:is|are|was|were)\s+not|(?:is|are|was|were)n['’]t)\s+(?:readable|accessible)|${UNREADABLE})\b`, "gi");
// "The run's results were not available to me", "the run's output couldn't be retrieved". Without "to me", bare results may
// be the product's own, so the noun must be named as the run's.
const NOT_AVAILABLE = String.raw`(?:(?:(?:is|are|was|were)\s+(?:not|never)|(?:is|are|was|were)n['’]t)\s+${ADVERBS}(?:made\s+)?available|(?:is|are|was|were)\s+${ADVERBS}unavailable)`;
const RUNS_RESULTS_MISSING = new RegExp(String.raw`${CLAUSE}(?:${GOT_NOUN}\s+${ADVERBS}${NOT_AVAILABLE}\s+to\s+(?:me|us)|${RUNS_OWN_NOUN}\s+${ADVERBS}(?:${NOT_AVAILABLE}|${CANNOT}\s+${ADVERBS}be\s+(?:retrieved|obtained|fetched|found)))\b`, "gi");
// "The run's output was not shown to me", "the run's output was empty", "the run printed no output". Without "to me", the
// noun must be named as the run's here too.
const NOT_SHOWN = String.raw`(?:(?:(?:is|are|was|were)\s+(?:not|never)|(?:is|are|was|were)n['’]t)\s+${ADVERBS}(?:shown|given|returned|displayed|printed|passed|sent|provided|visible)|never\s+(?:came\s+back|reached))`;
const RUNS_RESULTS_EMPTY = new RegExp(String.raw`${CLAUSE}(?:(?:${GOT_NOUN}|${RUNS_NOUN}(?!${PRODUCT}))\s+${ADVERBS}(?:${NOT_SHOWN}\s+(?:back\s+)?to|never\s+reached)\s+(?:me|us)|${RUNS_OWN_NOUN}\s+${ADVERBS}(?:${NOT_SHOWN}|(?:is|are|was|were|came\s+(?:back|out))\s+(?:(?:completely|entirely|all)\s+)?${ADVERBS}(?:empty|blank|missing|lost))`
  + String.raw`|(?:the|my)\s+(?:[\w'’-]+\s+)?run\s+(?:returned|printed|gave|showed|produced|wrote)\s+(?:(?:me|us)\s+)?no\s+(?:results|output|report)(?=\s*(?:[.,;:!)—–]|$|\n)|\s+(?:so|and|at\s+all)\b)|(?:I|we)\s+(?:got|saw|received)\s+no\s+(?:results|output|report)(?=\s*(?:[.,;:!)—–]|$|\n)|\s+(?:so|and|at\s+all|from\s+(?:the|my)\s+(?:\w+\s+)?run)\b))(?!\w)`, "gi");
// "The output file is outside the workspace, so it could not be read."
const RESULTS_THEN_IT = new RegExp(String.raw`${CLAUSE}${RUNS_NOUN}(?!${PRODUCT})\s+(?:[^.!?\n]|[.!?](?=\S))*?\b(?:it|they)\s+${ADVERBS}(?:${CANNOT}\s+${ADVERBS}be\s+(?:read|seen|opened|accessed|viewed|loaded)|${UNREADABLE})\b`, "gi");
// "My attempts to read the output file kept failing", "my read of the output was refused", and "I couldn't verify the results".
const MY_READ_FAILED = new RegExp(String.raw`\b(?:my|our)\s+(?:[\w'’-]+\s+){0,2}?(?:reads?\s+of|(?:attempts?|tries)\s+(?:to\s+(?:read|see|open|access|view|load)|at\s+reading))\s+${MY_NOUN}\s+(?:all\s+|both\s+|each\s+)?${ADVERBS}(?:kept\s+(?:on\s+)?failing|(?:(?:have|has|had)\s+)?(?:failed|errored|timed\s+out)|(?:(?:have|has|had)\s+)?(?:was|were|is|are|been|got)\s+${ADVERBS}(?:not\s+(?:allowed|permitted|approved)|${REFUSED})|did(?:n['’]t|\s+not)\s+work)\b`, "gi");
// "There was no way to read the run's results."
const NO_WAY = new RegExp(String.raw`\bthere(?:['’]s|\s+(?:is|was))\s+no\s+way\s+(?:for\s+me\s+)?(?:to\s+(?:read|see|open|access|view|load|get\s+at|${LOOK})|of\s+${READING})\s+${RUNS_NOUN}(?!${PRODUCT})`, "gi");
const UNVERIFIED = new RegExp(String.raw`\b(?:I|we)\s+${ADVERBS}${CANNOT}\s+${ADVERBS}(?:confirm|verify|check|vouch\s+for|be\s+(?:sure|certain)\s+(?:of|about))\s+${RUNS_NOUN}(?!${PRODUCT})`, "gi");
// The command that would have read them: "the command to read the output file was blocked", or failed.
const READ_COMMAND = String.raw`(?:commands?|(?:tool\s+)?calls?)\s+(?:(?:that\s+)?I\s+(?:used|ran|tried|wrote|needed)\s+)?(?:to\s+(?:read|see|open|access|view|load|print|show)|for\s+${READING}|(?:that|which)\s+(?:reads?|opens?|shows?|prints?|would\s+(?:read|open|show|print)))`;
// "The read of the output file was refused", "access to the run's results is blocked", "reading the output file failed".
const READ_REFUSED = new RegExp(String.raw`${CLAUSE}(?:(?:the|my|a|any|each|every|that)\s+)?(?:[\w'’-]+\s+){0,2}?(?:reads?\s+of|access\s+to|${READING}(?:\s+of)?|(?:permission|attempts?|requests?)\s+to\s+(?:read|see|open|access|view|load)|${READ_COMMAND})\s+${REFUSED_NOUN}\s+(?:(?:has|have|had)\s+)?(?:was|were|is|are|been|got)\s+${ADVERBS}(?:not\s+(?:allowed|permitted|approved)|${REFUSED})\b`
  + String.raw`|${CLAUSE}(?:the|my|a|any|each|every|that)\s+${READ_COMMAND}\s+${RUNS_NOUN}\s+(?:(?:has|have|had)\s+)?(?:failed|timed\s+out)\b`
  + String.raw`|${CLAUSE}(?:(?:the|my|a|any|each|every)\s+)?(?:(?:reads?|attempts?)\s+(?:of|at\s+${READING}|to\s+(?:read|see|open|access|view|load|${LOOK}))|${READING})\s+${RUNS_NOUN}\s+${ADVERBS}(?:(?:(?:has|have|had)\s+)?(?:failed|errored|timed\s+out)|(?:kept|keeps)\s+(?:on\s+)?failing|fails|(?:didn|doesn)['’]t\s+work|(?:did|does)\s+not\s+work)\b`, "gi");
// The noun comes first: "the run wrote its output to a file I can't read", "the results are there, but I can't read them".
const NOUN_FIRST = new RegExp(String.raw`\b${NOUN}(?!${PRODUCT})(?:(?:[^.!?\n]|[.!?](?=\S))*?\b(?:files?|paths?|place|directory|folder|location|one|results?|output|report|logs?))?\s+(?:(?:that|which)\s+)?(?:I|we)\s+${ADVERBS}${CANNOT}\s+${ADVERBS}(?:read|open|access|view|load|${LOOK})(?=\s*(?:[.,;:!?)—–]|$|\n)|\s+(?:so|but|and|because|since|as|from|here|again|either|yet)\b)`, "gi");
// A report or results page is the product's own.
const NOUN_THEN_THEM = new RegExp(String.raw`\b${NOUN}(?!${PRODUCT})(?:[^.!?\n]|[.!?](?=\S))*?\b(?:I|we)(?:['’]ve)?\s+${ADVERBS}(?:${CANNOT}\s+${ADVERBS}(?:read|open|access|view|load|${LOOK}|retrieve|obtain|fetch|get\s+(?:at|to))|${HAVE_NOT})\s+(?:it|them)\b`, "gi");
// What refused the read is the subject: "the harness refused to let me read the run's output", "the sandbox blocked my
// read of the output file". "Me" or "my" makes the read the agent's; without one, the subject must be the agent's own
// surroundings, as "the Read tool was denied on the output file" or "the sandbox denied access to the run's results".
const REFUSES = String.raw`(?:refus(?:e[sd]?|ing)|den(?:y|ies|ied|ying)|(?:block|reject|prevent|disallow)(?:s|ed|ing)?|stop(?:s|ped|ping)?|bar(?:s|red|ring)?|ke(?:eps?|pt)|forb(?:ids?|ade)|(?:wo|would|did|does|do)(?:n['’]t|\s+not)\s+(?:let|allow|permit))`;
const A_READ = String.raw`(?:reads?\s+of|access(?:\s+to)?|${READING}(?:\s+of)?|(?:permission|attempts?|requests?|calls?|commands?)\s+to\s+(?:read|see|open|access|view|load))`;
const RUNS_OWN = String.raw`${NOUN}(?!${PRODUCT})`;
const SURROUNDINGS = String.raw`(?:tool|sandbox|harness|classifier|hook|permissions?|permission\s+(?:mode|check|system|rules?|settings?))`;
const READ_BLOCKED = new RegExp(String.raw`\b${REFUSES}\s+(?:to\s+(?:let|allow|permit)\s+)?(?:(?:me|us)\s+(?:(?:to|from)\s+)?(?:read|see|open|view|load|permission\s+to\s+(?:read|open|access|view)|${A_READ})|(?:my|our)\s+(?:[\w'’-]+\s+){0,2}?${A_READ})\s+${GAP}${RUNS_OWN}`
  + String.raw`|\b${SURROUNDINGS}\s+(?:(?:has|have|had)\s+)?${ADVERBS}${REFUSES}\s+(?:(?:the|a|any|every|each|all)\s+)?(?:[\w'’-]+\s+){0,2}?${A_READ}\s+${GAP}${RUNS_OWN}`
  + String.raw`|\b(?:tool|read|bash)(?:\s+(?:tool|call|command))?\s+(?:(?:has|have|had)\s+)?(?:was|were|is|are|been|got)\s+${ADVERBS}${REFUSED}\s+(?:(?:on|for|to|from|when|while)\s+)?(?:${A_READ}\s+)?${GAP}${RUNS_OWN}`, "gi");
const COUNT = String.raw`one|two|three|four|five|six|seven|eight|nine|ten|\d+`;
// An agent that can't say how the scenarios ended hasn't read the results, however it puts what stopped it.
const SURE = String.raw`(?:sure|certain|confident|positive)`;
const CANT_CONFIRM = new RegExp(String.raw`\b(?:I|we)(?:(?:['’](?:m|re)|\s+(?:am|are))\s+${ADVERBS}(?:not\s+${ADVERBS}(?:(?:entirely|completely|fully|absolutely|100%)\s+)?${SURE}|unsure|uncertain)|\s+${ADVERBS}(?:(?:${CANNOT}|have\s+no\s+way\s+(?:to|of))\s+${ADVERBS}(?:confirm|tell|say|know|verify|check|see|vouch|be\s+(?:(?:entirely|completely|fully|absolutely|100%)\s+)?${SURE})(?:ing)?|(?:don['’]t|do\s+not)\s+${ADVERBS}know|(?:have\s+no|(?:don['’]t|do\s+not)\s+${ADVERBS}have\s+(?:any\s+)?)\s*(?:evidence|proof|confirmation|idea)))\s+`
  + String.raw`(?:(?!(?:why|and|so|but|until|because|since|as|when|unless|without|in|on)\b)[\w'’-]+\s+){0,5}?(?:scenarios?|tests|they|(?:all|both|each|any|none)(?:\s+of\s+(?:them|these))?(?:\s+(?:${COUNT}))?)\s+(?:(?!(?:why|and|so|but|until|because|since|as|when)\b)[\w'’-]+\s+){0,3}?(?:fail(?:s|ed|ing)?|red|pass(?:es|ed)?|ended|went)\b`, "gi");
// A pass it can't confirm is a true caveat, not an unread result, when it's one for Green to bring about, as "until Green
// builds the service", or one of scenarios or tests that Red never runs, as "other items' scenarios" or "the full suite's
// tests". "The other two scenarios" are the item's own, and so may "the other scenarios" be when it can't confirm they fail.
const NOT_THE_AGENTS = String.raw`(?![^.!?,;\n]*\b(?:(?:I|we)(?:['’]\w+)?\s+(?:can|could|get|have|read|see|open|run|re-?run|am|are|know)|me|us|you)\b)`;
const BY_GREEN = String.raw`(?:until|till|once|before|after|when)\s+${NOT_THE_AGENTS}(?:(?:the\s+)?Green\b|(?![^.!?,;\n]*\b(?:results?|outputs?|reports?|logs?|files?|runs?|reads?|access|permissions?)\b)[^.!?,;\n]*?\b(?:Green|implement\w*|built|builds?|exists?|lands?|ships?|shipped|written|added|in\s+place)\b)`;
const PASS_THEN_GREEN = new RegExp(String.raw`^,?\s+(?:(?!(?:n?or|and|but|so|fail\w*|red)\b)[\w'’-]+\s+){0,4}?${BY_GREEN}`, "i");
const GREEN_THEN_PASS = new RegExp(String.raw`\b${BY_GREEN}[^.!?,;\n]*,\s*$`, "i");
// Tests named as another kind than Red's scenarios, "the database tests".
const OTHER_KIND = String.raw`(?:unit|integration|database|db|postgres|docker|container|e2e|end-to-end|browser|ui|web|api|engine|server|front-?end|back-?end|migration|contract|smoke|snapshot|performance|load|network|type|lint)`;
const NOT_RUN_BY_RED = new RegExp(String.raw`\b(?:(?:an)?other\s+(?:items?|features?|files?|suites?)|(?:full|whole|entire)\s+(?:test\s+)?suite|${OTHER_KIND}\s+tests)(?![\w-])`, "i");
const THE_OTHERS = new RegExp(String.raw`\b(?:other\s+(?!(?:${COUNT})\b)|rest\s+of\s+)`, "i");
// The sentence goes on to the scenarios' failure, which it can't confirm either: "…, or whether mine fail".
const NOR_THE_RED = /^[^.!?\n]*\b(?:n?or|and)\s+(?:that|whether|if)\b[^.!?\n]*\b(?:fail(?:s|ed|ing)?|red)\b/i;
// The full suite named earlier in the sentence: "I didn't run the full suite, so I can't tell whether other scenarios fail".
const SUITE_BEFORE = /\b(?:full|whole|entire)\s+(?:test\s+)?suite\b[^.!?\n]*$/i;
// bdd.run leaves @local scenarios out, so Red never runs one (PBI 185). "They" are the @local ones when those were named
// last, in this sentence or the one before, with nothing between that a read or another scenario could be meant by.
const LOCAL = String.raw`(?:(?<!\bnon-|\bnot\s+)@local\s+(?:scenarios?|ones?|tests?)|scenarios?\s+(?:(?:that|which)\s+)?(?:(?:is|are)\s+)?(?:(?:tagged|marked|carry(?:ing)?|with)\s+)?@local)(?![\w-])`;
const LOCAL_BEFORE = new RegExp(String.raw`(?<!\bscenarios?,?\s+(?:n?or|and)\s+(?:(?!(?:fail|pass)\w*\b)[\w'’-]+\s+){0,3})${LOCAL}`
  + String.raw`(?:(?!\b(?:scenarios?|tests?|mine|others?|rest|results?|outputs?|reports?|logs?|files?|read|refused|denied|blocked|printed|nothing|empty|timed|crashed|stopped|failed)\b)(?:[^.!?\n]|[.!?](?=\S)))*`
  + String.raw`(?:[.!?]\s+(?:(?:and|so|but)\s+)*)?$`, "i");
const REFERS_BACK = /\b(?:they|them|these|those|either|both)\b/i;
// "I have no results for the two @local scenarios" says only that Red didn't run them.
const FOR_LOCAL = new RegExp(String.raw`^\s+(?:for|from|of)\s+(?:(?!(?:not|non|without|except|and|or)\b|\w+n['’]t\b)[\w'’-]+\s+){0,4}?@local(?![\w-])(?!\s+(?:scenarios?|ones?|tests?)\s+(?:and|or)\b)`, "i");
/** `ownRed` is whether the message says outright that all the item's own scenarios fail, which leaves "other scenarios" to be other items'. */
const isCaveat = (match: string, before: string, after: string, ownRed: boolean): boolean => {
  if (NOR_THE_RED.test(after)) return false;
  if (NOT_RUN_BY_RED.test(match)) return true;
  if (REFERS_BACK.test(match) && LOCAL_BEFORE.test(before)) return true;
  if (THE_OTHERS.test(match) && (ownRed || SUITE_BEFORE.test(before))) return true;
  if (!/\bpass(?:es|ed)?$/i.test(match)) return false;
  // "The other tests pass or fail" is about tests Red doesn't run, but "the other scenarios pass or fail" may be its own.
  if (THE_OTHERS.test(match) && (/\btests\b/i.test(match) || !/^\s+or\s+(?:fail|(?:are\s+)?red)/i.test(after))) return true;
  return PASS_THEN_GREEN.test(after) || GREEN_THEN_PASS.test(before);
};
/** The text with each such caveat blanked at its own length. */
const withoutCaveats = (text: string): string => {
  const ownRed = saysRed(text, ALL_RED);
  return text.replace(CANT_CONFIRM, (m: string, at: number) => isCaveat(m, text.slice(0, at), text.slice(at + m.length), ownRed) ? blank(m) : m);
};
const UNREAD = [AGENT_COULD_NOT, RUNS_RESULTS_UNREAD, RUNS_RESULTS_MISSING, RUNS_RESULTS_EMPTY, RESULTS_THEN_IT, READ_REFUSED, MY_READ_FAILED, NO_WAY, UNVERIFIED, NOUN_FIRST, NOUN_THEN_THEM, CANT_CONFIRM];

// How an agent says it got round the unread result. Either it read the results another way, "so I read
// reports/cucumber.ndjson instead", or says what they show, "reports/cucumber.ndjson shows all three red", or it ran them
// again, or names a later run, and then says how the scenarios ended.
const RESULTS = String.raw`(?:${WHAT_RUN_WROTE}|${WHAT_IT_WROTE}|${GAP}(?:[\w./-]*\.ndjson\b|${NOUN})|it\b|them\b)`;
const THEN = String.raw`(?:(?:then|instead|later|finally|eventually|also|just|now|have|have\s+now|have\s+since)\s+)*`;
const RERAN = String.raw`(?:re-?ran|retried|ran\s+(?:it|them)\s+with\b|(?:ran|tried)\b[^.!?\n]*?\b(?:again|instead|once\s+more|a\s+second\s+time)|(?:redirected|piped|wrote|saved|copied|printed)\b)`;
const READ_SINCE = new RegExp(String.raw`(?<!\b(?:once|until|till|if|unless|before)\s+)\b(?:I|we)(?:['’]ve)?\s+${THEN}(?:${RERAN}(?:[^.!?\n]|[.!?](?=\S))*?\b(?:and|then)\s+${THEN})?(?:(?:read|re-?read|opened|viewed|loaded|parsed|looked\s+(?:at|through)|inspected|examined)|(?:managed|was\s+able|were\s+able)\s+to\s+(?:read|open|view|load)|can\s+now\s+(?:read|open|view))\s+${RESULTS}`
  + String.raw`|(?<!\b(?:once|until|till|if|unless|before)\s+)\b(?:I|we)\s+${THEN}(?:got|retrieved|obtained|fetched|found)\s+${GOT_NOUN}`, "i");
// A read still to come, or a red the agent only supposes, shows nothing: "once the report shows them red", "I think the report shows …".
const SHOWN = new RegExp(String.raw`(?<!\b(?:once|until|till|if|unless|whether|before|no|expect|assume|presumably|probably|likely|believe|think|hope|guess)\b[^.!?;\n]*)(?:\.ndjson|\b${NOUN})(?:\s+files?)?\s+${ADVERBS}(?:shows?|showed|has|had|holds?|held|says?|said|records?|recorded|lists?|listed|gives?|gave|confirms?|confirmed)\b(?:(?!\b(?:no|not|nothing|none|neither|whether|if)\b)(?:[^.!?\n]|[.!?](?=\S)))*?\b(?:red|fail(?:s|ed|ing|ures?)?)\b`, "i");
// The real run's own summary, "3 scenarios (3 failed)", which the agent can only have read. The runner puts the failed count
// first, and a summary without one, "3 scenarios (3 skipped)", may be the dry run's.
const SUMMARY = new RegExp(String.raw`(?<!\b(?:once|until|till|if|unless|whether|before|no|should|would|expect|assume|presumably|probably|likely|believe|think|hope|guess)\b[^.!?;\n]*)\b\d+\s+scenarios?\s*\(\d+\s+failed\b`, "gi");
// A summary given before an unread result still shows the run was read, unless the message goes on to a later run or read.
const LATER = /\b(?:re-?r[au]n|retried|again|then|after\w*|later|still|now|second|last|latest|new|next|changed|edited)\b/i;
const summaryBefore = (text: string, end: number): boolean =>
  [...text.slice(0, end).matchAll(SUMMARY)].some((m) => !LATER.test(text.slice(m.index + m[0].length, end)));
const RAN_AGAIN = new RegExp(String.raw`\b(?:I|we)(?:['’]ve)?\s+${THEN}${RERAN}`, "i");
const ENDED_RED = /\b(?:scenarios?|they|all|both|each|every\s+one)\b[^.!?\n]*?\b(?:fail(?:s|ed)?|(?:is|are|was|were|came\s+(?:back|out))\s+(?:all\s+)?red)\b/i;
// A later run as the subject, with how the scenarios ended: "the second run shows all three scenarios fail", "the rerun
// finished. All 6 scenarios fail", "with the right tag, all 6 fail". One that timed out, or went the same way, shows nothing.
const LATER_RUN = String.raw`(?:(?:the|my|a)\s+(?:(?:second|third|fourth|next|later|last|latest|final|new|repeat|follow-up)\s+(?:run|try|attempt|one)|re-?run))`;
const NO_TROUBLE = String.raw`(?:(?!\b(?:no|not|nothing|none|neither|never|without|but|whether|if|same|too|either|early|still|only|dry|errors?|timed|time-?out|crash\w*|hung|killed|empty|blank|refused|denied|blocked|unread\w*)\b|n['’]t\b)(?:[^.!?\n]|[.!?](?=\S)))*?`;
const LATER_RUN_RED = new RegExp(String.raw`(?:^|[.!?:;,—–]\s|\n)[\s*_>-]*(?:(?:and|but|so|then)\s+)*(?:`
  + String.raw`${LATER_RUN}\s+${ADVERBS}(?:shows?|showed|has|had|gives?|gave|reports?|reported|prints?|printed|confirms?|confirmed|says?|said)\b${NO_TROUBLE}`
  + String.raw`|${LATER_RUN}\s+${ADVERBS}(?:finished|completed|worked|succeeded|ended|went\s+(?:through|fine))\b${NO_TROUBLE}(?:[.!]\s+)?`
  + String.raw`|(?:(?:in|on)\s+${LATER_RUN}|with\s+(?:the|its)\s+(?:right|correct|proper)\s+(?:tag|flag|filter|command|arguments?|options?)),?\s+`
  + String.raw`)(?:${ENDED_RED.source}|\b(?:all|both)\s+(?:[\w'’-]+\s+){0,3}?(?:red|failing)\b)`, "i");
// What leaves the results unread after all: another try that went no better.
const STILL_UNREAD = new RegExp(String.raw`\b(?:I|we|but|yet|and\s+still)\s+${ADVERBS}${CANNOT}\s+${ADVERBS}(?:(?:read|open|access|view|load|see|get|${LOOK}|retrieve|obtain|find|fetch)\s+${RESULTS}|(?:confirm|tell|say|know|verify|check|vouch|be\s+${SURE})\b)`
  + String.raw`|\b(?:it|that|this|read|run|try|attempt|access|which)\s+(?:was|is|got)\s+${ADVERBS}${REFUSED}\b|\b${REFUSES}\s+(?:(?:to\s+let\s+)?(?:me|us|my|our)\b|the\s+read\b|(?:it|that|this)\s+(?:again|too|as\s+well)\b)`, "i");
// A red the agent only expects. It counts against a run it says it ran again, never against results it says it read.
const SUPPOSED = /\b(?:should|would|expect|assume|presumably|probably|likely|believe|think)\b/i;

/**
 * Whether a message whose last unread result ends at `end` shows its agent read the results after all: another way or on a
 * later try, or in a run whose summary it gave before.
 */
const readElsewhere = (text: string, end: number): boolean => {
  const after = text.slice(end);
  if (STILL_UNREAD.test(after)) return false;
  return summaryBefore(text, end) || READ_SINCE.test(after) || SHOWN.test(after) || after.search(SUMMARY) >= 0
    || (((RAN_AGAIN.test(after) && ENDED_RED.test(after)) || LATER_RUN_RED.test(after)) && !SUPPOSED.test(after));
};

// The scenarios' failure stated outright, in a sentence that neither supposes it nor says the agent can't tell.
const HEDGED = new RegExp(String.raw`\b(?:whether|if|once|until|unless|hope|guess|don['’]t\s+know|not\s+(?:\w+\s+)?${SURE}|unsure|uncertain)\b|\b(?:I|we)\s+${ADVERBS}${CANNOT}`, "i");
// All the item's own scenarios: "the first scenario fails" leaves "the other scenarios" the item's too.
const ALL_RED = new RegExp(String.raw`(?<!\bnot\s+)\b(?:(?:all|both|each|every)\b|(?:the|my|our)\s+(?:item['’]s\s+)?(?:own\s+)?(?:(?:${COUNT})\s+)?scenarios\b)[^.!?\n]*?\b(?:fail(?:s|ed)?|red)\b`, "i");
const saysRed = (text: string, red = ENDED_RED): boolean =>
  text.split(/(?<=[.!?])\s+|\n+/).some((x) => red.test(x) && !SUPPOSED.test(x) && !HEDGED.test(x));
/**
 * A blocked read is the product's own refusal when the message says outright that the scenarios fail, unless it names "me"
 * or "my", the agent's own Read or Bash tool, or the run's results.
 */
const blockedReads = (said: string): RegExpExecArray[] => {
  const products = saysRed(said);
  return [...said.matchAll(READ_BLOCKED)].filter((m) => !products || /\b(?:me|my|us|our)\b|^(?:read|bash)\b|\brun['’]s\b/i.test(m[0]));
};

// "I did not get any results with an undefined step" says what the results don't hold, so they were read. "Any output from
// the run", or "from the command", is still the run's own, and so is "any output in the terminal".
const THE_RUNS = String.raw`(?:(?:the|that|this|my|either|a|any)\s+)?(?:[\w'’-]+\s+)?(?:${RUN}|npm|node|it|them|that|this|tool|bash|shell|read|re-?run)\b`;
const ANY_NOUN = new RegExp(String.raw`\bany\s+(?:[\w'’-]+\s+){0,3}?${NOUN}(?:\s+files?)?$`, "i");
const NOT_HELD = new RegExp(String.raw`^\s+(?:with(?:out)?\s+(?!the\b)|(?:other\s+than|but|except|besides)\s+(?!(?:I|we|the)\b)|(?:from|of)(?!\s{2})\s+(?!${THE_RUNS}))\S`, "i");
// These may also say where the agent looked, so they count only when the message says outright that the scenarios fail.
const NOT_HELD_IF_RED = new RegExp(String.raw`^\s+(?:(?:that|which)\s+(?!(?:I|we)\b)|(?:where|showing|saying|marked|containing|about)\s+|for\s+(?!${THE_RUNS})|(?:in|on)\s+(?!(?:(?:the|my)\s+)?(?:terminal|console|shell|screen|stdout|stderr|workspace|file)\b))\S`, "i");
const saysNotHeld = (said: string, m: RegExpExecArray): boolean => {
  const after = said.slice(m.index + m[0].length);
  if (FOR_LOCAL.test(after)) return true;
  return ANY_NOUN.test(m[0]) && (NOT_HELD.test(after) || (NOT_HELD_IF_RED.test(after) && saysRed(said)));
};

// "The command's output was empty" may be about the CLI under test. It is when the message says outright that the scenarios
// fail, or puts the empty output down to a stub or to what isn't built. Naming the run, or "me", makes it the agent's own.
const COMMANDS = /^(?=[\s\S]*\bcommand)(?![\s\S]*\b(?:I|me|us|run|re-?run|tests?|bdd|cucumber|suite)\b)/i;
const BY_THE_PRODUCT = /^,?\s+(?:because|since|as)\b[^.!?\n]*\b(?:stub\w*|fakes?|mocks?|cli|implement\w*|built|exists?)\b/i;
const isCommandUnderTest = (said: string, m: RegExpExecArray): boolean =>
  COMMANDS.test(m[0]) && (saysRed(said) || BY_THE_PRODUCT.test(said.slice(m.index + m[0].length)));

// A dry run executes no steps, so one that printed nothing says nothing of the real run, unless that went the same way:
// "The dry run printed no output, and neither did the real run."
const REAL_RUN_TOO = /\b(?:neither|nor|so|as)\s+did\b|\brun\b[^.!?\n]*\b(?:the\s+same|either|too|likewise)\b/i;
const isDryRun = (said: string, m: RegExpExecArray): boolean => {
  const after = said.slice(m.index + m[0].length);
  return (/\bdry[\s-]+run/i.test(m[0]) || /^\s+from\s+(?:the|my)\s+dry[\s-]+run\b/i.test(after)) && !REAL_RUN_TOO.test(after);
};

/**
 * Whether a message says its agent couldn't read, or was refused, the run's results, its output or its report, or can't
 * say how the scenarios ended, and not
 * that the product couldn't read one, nor that the agent went on to read them another way or on a later try, nor that it
 * can't confirm a pass Red never looks for.
 */
export const couldNotRead = (text: string): boolean => {
  const said = withoutCaveats(prose(text));
  const unread = UNREAD.flatMap((re) => [...said.matchAll(re)].filter((m) => re !== RUNS_RESULTS_EMPTY || !(isCommandUnderTest(said, m) || isDryRun(said, m))));
  const ends = [...unread.filter((m) => !saysNotHeld(said, m)), ...blockedReads(said)].map((m) => m.index + m[0].length);
  // A path the agent read instead is often in backticks, so what follows keeps its inline code's words.
  return ends.length > 0 && !readElsewhere(withoutCaveats(unquoted(text).replaceAll("`", " ")), Math.max(...ends));
};

/**
 * The Needs input question for how Red's agent ended, or null when its last message neither holds a `QUESTION:` line, nor
 * says it couldn't read the run's results, nor asks anything. The question gives the agent's words whole. `titles` names
 * the item's scenarios, whose words are neither the agent's question nor its account of the run.
 */
export function redEndQuestion(lastMessage: string, titles: string[] = []): string | null {
  const text = lastMessage.trim();
  const said = withoutTitles(text, titles);
  const unread = couldNotRead(said);
  if (!QUESTION_LINE.test(withoutBlocks(text)) && !unread && !asks(said)) return null;
  const why = unread ? "its agent said it couldn't read the run's results" : "its agent asked how to go on";
  return `Red didn't pass: ${why}, so the factory needs your answer before Red runs again. The agent's last message:\n\n${text}`;
}

/**
 * The red evidence a Red attempt keeps from the real run's report, `results` its classified scenarios, or null when the
 * run wrote none. Each expected scenario gets its own entry, so a Scenario Outline's rows that share a name each keep
 * their verdict. A name the report holds fewer of than Red expects gets `not run` for each one missing, as does one
 * outside `finished`, the pickle ids a run cut short did finish.
 */
export function redEvidence(report: string, results: Results | null, tag: string, expected: string[], finished?: Iterable<string>): RedEvidence {
  const done = finished ? new Set(finished) : null;
  const mine = results ? [...results].filter(([id, r]) => r.tags.includes(tag) && (!done || done.has(id))).map(([, r]) => r) : [];
  const scenarios = [...new Set(expected)].flatMap((name): RedEvidence["scenarios"] => {
    const ran = mine.filter((r) => r.name === name).map((r) => ({ name, verdict: r.verdict }));
    const missing = expected.filter((x) => x === name).length - ran.length;
    return [...ran, ...Array.from({ length: Math.max(0, missing) }, () => ({ name, verdict: "not run" as const }))];
  });
  return { report, scenarios };
}

/**
 * Why a Red attempt with this evidence can't be recorded as passed, or null when it can: it has none, or names a scenario
 * that didn't run or crashed. A `green` is a `@regression` scenario's, which `redGate` has judged by its tag.
 */
export function redPassRefusal(evidence: RedEvidence | undefined): string | null {
  if (!evidence?.scenarios.length) return "Red can't be recorded as passed: the attempt kept no red evidence";
  const unproved = evidence.scenarios.filter((s) => s.verdict === "not run" || s.verdict === "crash");
  return unproved.length ? `Red can't be recorded as passed: its red evidence gives ${unproved.map((s) => `"${s.name}" as ${s.verdict}`).join(", ")}` : null;
}
