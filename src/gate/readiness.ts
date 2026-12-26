// The readiness gate (plan Task 9): the engine's own rules first, then the judge on every dor.md line.
import type { BacklogAdapter, FactoryItem } from "../adapters/types.ts";
import type { AgentArgs, AgentResult, JudgeSpend } from "../agent/run.ts";
import type { CheckVerdict, ReadinessCheck, ReadinessCheckKind } from "../store/readiness-checks.ts";
import { jsonLines, parseJudgement, type Criterion, type Policy, type Verdict } from "../policy/policy.ts";
import { tmpdir } from "node:os";
import { childBody, factoryFiled, fileSplit, priorFiling, withoutSection, type ChildIssue } from "./file-split.ts";
import { keepingCriteria, leadOf, mayRewrite, missingPermission, ownerAction, ownerOnly, readRewrite, rewritePrompt, type RewriteOf } from "./repair.ts";
import { proposedBody } from "./propose.ts";
import { checkRuleChanges, judgedRuleNames, namesOtherRule, onlyOutsideRules, parseRuleChanges, placeKey, placeName, ruleChangesHash, RULES_HEADING, rulesSection, withoutRulesSection, type JudgedRule, type RuleChangeRead } from "./rule-changes.ts";
import { APPROVAL_CRITERION } from "../store/rule-changes.ts";
import { codingModelOf, itemTextHash, proposeSplit, splitComment, splitKey, splitUnanswered, type SplitChild, type SplitDeps, type SplitOutcome } from "./split.ts";

export type GateContext = {
  readinessSha: string;
  /** Null when the repo is unknown. */
  dor: Policy | null;
  dodExists: boolean;
  configValid: boolean;
  /** PBI 853: why .factory/config.yml is invalid, as the ConfigError's message names the setting, when it is. */
  configError?: string;
  repoKnown: boolean;
  /** `spent` hears what the call cost, whether it answers or throws (PBI 132). */
  judge: (item: FactoryItem, dor: Policy, spent?: (s: JudgeSpend) => void) => Promise<string>;
  /** Records each judge or split call's spend for the item, even when the call failed (PBI 132). */
  recordCheck?: (item: FactoryItem, check: ReadinessCheck) => Promise<void>;
  /** When a judge or split call runs. Defaults to the wall clock. */
  now?: () => Date;
  adapter: BacklogAdapter;
  /** Each PolicyError the caller hit loading the five policy files, such as a run: line outside dod.md. */
  policyErrors?: string[];
  /** How to ask for a split of an oversized item (PBI 143). */
  split?: SplitDeps;
  /**
   * Where the split being filed is kept (PBI 144). `get` reads the split kept for the item's text, or null. `keep` keeps
   * one unless a split is kept already, and returns the kept one. The gate keeps a split before it files any child and
   * reads it back before asking the coding model again, so a filing that stopped partway is finished after a restart
   * with the children it started with.
   */
  splits?: { get: (item: FactoryItem) => Promise<SplitChild[] | null>; keep: (item: FactoryItem, children: SplitChild[]) => Promise<SplitChild[]> };
  /**
   * Each permission the factory's App needs on the item's repo and hasn't been granted, by GitHub's name, such as
   * "issues: write" (PBI 264). Only the owner can grant one, so each is an engine rule failure the factory never
   * rewrites, and the readiness comment says what the owner has to do.
   */
  missingPermissions?: string[];
  /** Where a readiness check that couldn't be recorded is reported. Defaults to console.error. */
  log?: (line: string) => void;
  /**
   * Reads a file of the factory's own repo on `main`, or null when it isn't there (PBI 395), so each rule an item's
   * "Changes the factory's rules" section changes has its Before held to the rule's text on `main`. Without it, no
   * Before can be checked, and an entry that gives one fails.
   */
  factoryRules?: (path: string) => Promise<string | null>;
  /** The hash of the rule changes the owner last approved on the item, or null when none were (PBI 395). */
  ruleApproval?: string | null;
  /**
   * Where the rewrite proposed for an item a person wrote is kept (PBI 439). `asked` reads what the factory did for the
   * item's text: "standing" when a proposal for it stands, "spent" when the coding model was asked already or the text
   * is a rewrite the owner accepted, null when nothing was asked. `keep` keeps the proposed body, or null when the
   * coding model's reply carried none. `fresh` is true when the readiness check hasn't judged this version of the
   * item's text before: only then is the coding model asked, so a re-check after a policy or logic change asks nothing.
   * Without it, no rewrite is proposed.
   */
  rewrites?: { fresh: boolean; asked: (item: FactoryItem) => Promise<"standing" | "spent" | null>; keep: (item: FactoryItem, body: string | null) => Promise<void> };
  /**
   * #1185: true when the factory filed the item for a red main and its body is still the one it filed. The engine's
   * rules still apply, and then every dor.md line passes without the judge, so the factory can start on the fix by
   * itself. A person's edit to the body leaves it false, and the judge reads the item as any other.
   */
  filedForRedMain?: boolean;
};

/**
 * `oversized` is the judge's reading of the item's size, false when its last line doesn't say true. `split` is null
 * when the item isn't oversized or the judge was never asked. `filed` is true when the split was filed as child issues
 * (PBI 144), which leaves the item not ready whatever its verdicts. `children` are then the issues it filed, in the order
 * of the split (PBI 227).
 */
export type GateResult = {
  ready: boolean; results: Verdict[]; oversized?: boolean; split?: SplitOutcome | null; filed?: boolean; children?: ChildIssue[];
  /** The item as it was last gated, when the gate rewrote its body and gated it again (PBI 264). */
  item?: FactoryItem;
  /** What the gate read from the item's "Changes the factory's rules" section, each entry with what's wrong with it (PBI 395). */
  ruleChanges?: RuleChangeRead[];
  /** True when a rewrite of the item's text is proposed for the owner to accept (PBI 439). */
  proposed?: boolean;
};

/** #1185: why each dor.md line of a red main's bug item, as the factory filed it, passed without the judge. */
export const FILED_FOR_RED_MAIN = "The factory filed this item for a red main and its body is unchanged, so it passes without the judge (#1185).";

const engine = (reason: string): Verdict => ({ index: 0, criterion: "engine rule", status: "failed", reason });

/** PBI 853: what's wrong with the config, as ConfigError's message names the setting, so the reason names it too. */
function configDetail(error: string | undefined): string {
  const detail = error?.replace(/^\.factory\/config\.yml:\s*/, "").trim();
  return detail ? `: ${detail}` : "";
}

/**
 * The rules no policy file can weaken (spec §6). Any failure here means the judge is never asked.
 * Raise READINESS_VERSION in src/policy/policy.ts whenever these rules change (PBI 149).
 */
function engineRules(item: FactoryItem, ctx: GateContext): Verdict[] {
  const failed: Verdict[] = [];
  const policyErrors = ctx.policyErrors ?? [];
  if (!ctx.repoKnown) failed.push(engine("The factory doesn't know this item's repo"));
  for (const e of policyErrors) failed.push(engine(e));
  if (ctx.repoKnown && !ctx.dor && policyErrors.length === 0) failed.push(engine("dor.md couldn't be loaded"));
  if (!ctx.dodExists) failed.push(engine("No .factory/dod.md in this repo"));
  if (!ctx.configValid) failed.push(engine(`No valid .factory/config.yml in this repo${configDetail(ctx.configError)}`));
  if (item.acceptanceCriteria.length === 0) failed.push(engine("The item has no acceptance criteria"));
  for (const p of ctx.missingPermissions ?? []) failed.push(missingPermission(p));
  return failed;
}

/**
 * What a judge call records beside its spend (PBI 348): `verdict` reads what the call decided from what it returned,
 * and a call that threw records an error verdict. `child` is the title of the proposed child judged for its parent.
 */
type Judged<T> = { verdict: (r: T) => CheckVerdict; child?: string };

/**
 * Makes one AI call for the gate, then records what it spent as a readiness check of `kind`, whether it answered or
 * threw (PBI 132), with its verdict when `judged` says how to read one (PBI 348). A call that reports no spend records
 * nothing. A check that can't be recorded is logged, so the call's own reply or error is what comes out: a reply isn't
 * thrown away and paid for again on the next poll, and a usage limit still reads as a usage limit.
 */
async function recorded<T>(item: FactoryItem, ctx: GateContext, kind: ReadinessCheckKind, call: (spent: (s: JudgeSpend) => void) => Promise<T>,
  judged?: Judged<T>): Promise<T> {
  const ranAt = (ctx.now ?? (() => new Date()))();
  let spend: JudgeSpend | null = null;
  let verdict: CheckVerdict | undefined = judged ? { outcome: "error" } : undefined;
  try {
    const r = await call((s) => { spend = s; });
    if (judged) verdict = judged.verdict(r);
    return r;
  } finally {
    if (spend && ctx.recordCheck) {
      const check: ReadinessCheck = { ...(spend as JudgeSpend), kind, ranAt };
      if (verdict) check.verdict = verdict;
      if (judged?.child !== undefined) check.child = judged.child;
      try {
        await ctx.recordCheck(item, check);
      } catch (e) {
        (ctx.log ?? console.error)(`readiness: couldn't record the ${kind} call's cost for item ${item.externalId}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }
}

/** `agent`, telling `spent` what each run cost. */
function spending(agent: SplitDeps["agent"], spent: (s: JudgeSpend) => void): SplitDeps["agent"] {
  return async (a: AgentArgs): Promise<AgentResult> => {
    let r: AgentResult;
    try {
      r = await agent(a);
    } catch (e) {
      // A run that throws never started, so it spent nothing, and says so.
      spent({ model: a.model, effort: a.effort, tokensIn: 0, tokensOut: 0, costUsd: 0 });
      throw e;
    }
    spent({ model: r.model, effort: a.effort, tokensIn: r.tokensIn, tokensOut: r.tokensOut, costUsd: r.costUsd });
    return r;
  };
}

/** Asks for a split through `recorded`, so the coding model's call is a `split` readiness check. A cached split asks nothing. */
function recordedSplit(item: FactoryItem, ctx: GateContext, deps: SplitDeps): Promise<SplitOutcome> {
  return recorded(item, ctx, "split", (spent) => proposeSplit(item, { ...deps, agent: spending(deps.agent, spent) }, ctx.dor ?? undefined));
}

/**
 * `rules` is each factory rule the judge finds the item changes, keyed "§N" or by a policy file's path (PBI 395).
 * `outside` is true when the judge's raw list names only §7 or §8, read as onlyOutsideRules reads it (PBI 687).
 */
type Judgement = { results: Verdict[]; oversized: boolean; rules: JudgedRule[]; outside: boolean; verdict: CheckVerdict };

/** Reads the judge's reply on `dor`: its verdicts, its reading of the subject's size, and the call's verdict as recorded. */
function readJudgement(reply: string, dor: Policy): Judgement {
  // Every flags line counts, so an early or echoed {"flags":[]} can't cancel a real flag later in the reply.
  const flagLines = jsonLines(reply).filter((o) => Array.isArray(o.flags));
  if (flagLines.length === 0) {
    // The engine verdict fails the item even when dor.md has no criteria, so the flag check can't be skipped.
    return {
      results: [
        engine("readiness check output unreadable"),
        ...dor.criteria.map((c): Verdict => ({ index: c.index, criterion: c.text, status: "failed", reason: "readiness check output unreadable" })),
      ],
      oversized: false,
      rules: [],
      outside: false,
      verdict: { outcome: "unreadable" },
    };
  }
  const flags = [...new Set(flagLines.flatMap((o) => (o.flags as unknown[]).map(String)))];
  const lines = parseJudgement(reply, dor);
  const failed = lines.filter((r) => r.status !== "passed").map((r) => ({ criterion: r.criterion, reason: r.reason }));
  // Only a literal true on the last flags line counts. Size never becomes a verdict, so it can't fail the item.
  return {
    results: [...lines, ...flags.map((f) => ({ ...engine(`The item text ${f}`), criterion: "readiness flag" }))],
    oversized: flagLines.at(-1)!.oversized === true,
    rules: judgedRuleNames(flagLines.at(-1)!.rules),
    outside: onlyOutsideRules(flagLines.at(-1)!.rules),
    verdict: failed.length === 0 && flags.length === 0 ? { outcome: "passed" } : { outcome: "failed", lines: failed, flags },
  };
}

/**
 * The judge's verdicts on `subject` against `dor`, with its reading of the subject's size. The call is recorded as a
 * `judge` check against `owner`, the item whose row pays for it: the subject itself, or the parent of a proposed child,
 * whose check then names the child (PBI 348).
 */
async function judgement(subject: FactoryItem, owner: FactoryItem, dor: Policy, ctx: GateContext): Promise<{ results: Verdict[]; oversized: boolean; rules: JudgedRule[]; outside: boolean; readable: boolean }> {
  const { results, oversized, rules, outside, verdict } = await recorded(owner, ctx, "judge", async (spent) => readJudgement(await ctx.judge(subject, dor, spent), dor),
    { verdict: (j) => j.verdict, child: subject === owner ? undefined : subject.title });
  return { results, oversized, rules, outside, readable: verdict.outcome !== "unreadable" };
}

/** The dor.md line about the factory's own rules, as the repo words it: the one that names "the factory's rules". */
export const RULES_LINE = /factory['’]s\s+(own\s+)?rules/i;

const names = (places: string[]) => (places.length <= 1 ? places.join("") : `${places.slice(0, -1).join(", ")} and ${places.at(-1)}`);

/**
 * PBI 395: the item's "Changes the factory's rules" section, held to `main` and to what the judge found. An entry that
 * gives no Before or no After, or whose Before isn't on `main` word for word, fails the item, naming its section. A rule
 * the judge finds that the section doesn't cover fails dor.md's rules line, its finding naming each place the section
 * should cover, or fails on its own when dor.md has no such line. When every entry holds and the section covers every
 * rule the judge finds, the engine passes the rules line whatever the judge said of it (PBI 414), as long as the judge's
 * reply was `readable`: an unreadable one named no rules, so the line keeps its unreadable failure. When nothing else
 * failed, a section the owner hasn't approved as it reads now leaves the item waiting for that approval, unless
 * `awaitApproval` is false: a proposed split child can't be approved before it's filed, so its section is held to `main`
 * and to what the judge found, and the approval is asked for once it's filed (PBI 444).
 * PBI 687: an item with no section at all whose judge named only §7 or §8 (`outside`) passes the rules line, unless the
 * judge failed it for a reason that names another rule.
 */
async function ruleVerdicts(item: FactoryItem, ctx: GateContext, judged: Verdict[], found: JudgedRule[], outside: boolean, readable: boolean, awaitApproval = true): Promise<{ results: Verdict[]; changes: RuleChangeRead[]; approved: boolean }> {
  const changes = await checkRuleChanges(parseRuleChanges(item.body), ctx.factoryRules);
  const results = judged.map((r) => ({ ...r }));
  for (const c of changes) if (c.problem) results.push({ ...engine(c.problem), criterion: "rule change" });
  const covered = new Set(changes.map((c) => placeKey(c.place)));
  const line = results.find((r) => r.index > 0 && RULES_LINE.test(r.criterion));
  const sectionHolds = readable && changes.length > 0 && changes.every((c) => !c.problem);
  // PBI 687: an item with no section at all whose judge named only §7 or §8 (`outside`, read from the judge's raw list,
  // each entry naming §7 or §8 and nothing else) changes none of the factory's rules, unless the judge failed the line
  // for a reason that names another rule.
  const onlyOutside = found.length > 0 && found.every((f) => !f.rule);
  const outsidePass = readable && onlyOutside && outside && rulesSection(item.body) === null && !!line && (line.status === "passed" || !namesOtherRule(line.reason));
  // WIP and scheduling in spec §7 and the dashboard in §8 aren't the factory's rules, so no section has to cover a
  // plain "§7" beside a rule that is. An entry that says more of §7 or §8, such as "§7 and the state machine", may name
  // another rule in words, so its key needs cover (`rule`), whether or not the section holds and whatever else the judge
  // named. When only plain §7 or §8 entries were named and the engine can't pass the line on them, as when the judge's
  // reason names another rule or the item has a section the engine can't read, the line asks for the section too.
  const missing = found.filter((f) => !covered.has(f.key) && (f.rule || (onlyOutside && !outsidePass && !sectionHolds)));
  if (missing.length > 0) {
    const cover = `The item changes ${names(missing.map((m) => m.name))}, so its "${RULES_HEADING.slice(3)}" section has to cover ${missing.length === 1 ? "it" : "each"}, quoting the rule's text on main as Before and giving its After.`;
    if (line) {
      line.reason = line.status === "passed" ? cover : `${line.reason} ${cover}`;
      line.status = "failed";
    } else results.push({ ...engine(cover), criterion: "rule change" });
  } else if (sectionHolds) {
    // PBI 414: for an item with the section, the engine alone decides the rules line once every entry holds against
    // main and the section covers every rule the judge found, whatever verdict the judge gave it. A judge that reads
    // the line as "the owner hasn't approved this yet" would otherwise fail the item instead of leaving it to wait.
    if (line) {
      line.status = "passed";
      line.reason = `The engine held each entry's Before to main and found it there word for word, and the item's "${RULES_HEADING.slice(3)}" section covers every rule the judge named.`;
    }
  } else if (outsidePass && line) {
    // PBI 687: an item with no section whose every judged change is to §7 or §8 changes none of the factory's rules,
    // so the engine passes the rules line, whatever the judge said of a missing section. Each entry of the judge's list
    // has to name §7 or §8 alone, and a failure whose reason names another rule, such as a §6 stage, stands.
    line.status = "passed";
    line.reason = `The item changes only ${names(found.map((f) => f.name))}, which ${found.length === 1 ? "isn't" : "aren't"} among the factory's own rules, so it needs no "${RULES_HEADING.slice(3)}" section.`;
  }
  const approved = changes.length > 0 && ctx.ruleApproval === ruleChangesHash(changes);
  if (awaitApproval && changes.length > 0 && !approved && results.every((r) => r.status === "passed")) {
    results.push({
      ...engine(`The item waits for the owner to approve its change to ${names(changes.map((c) => placeName(c.place)))}. The owner approves it on the item's page in the factory's dashboard.`),
      criterion: APPROVAL_CRITERION,
    });
  }
  return { results, changes, approved };
}

const REWRITE_TIMEOUT_MS = 120_000;

/**
 * Asks the SOP's coding model, with no tool, for one rewrite of `subject`'s body given the lines it failed (PBI 264),
 * recorded as a `split` check against `owner`. Returns the new body, or null when the reply carries none. A failed or
 * thrown run throws, so the poller leaves the item Eligible and the next poll asks again.
 * PBI 687: `whole` is the item's whole body as it stands or would be filed, which `subject` may hold only part of. When
 * it has no rules section and passed dor.md's rules line, it needs none: the coding model isn't given that line to
 * meet, and a section it adds anyway is dropped from the body returned, or null when nothing else is left.
 */
async function rewrite(subject: FactoryItem, owner: FactoryItem, failed: Verdict[], dor: Policy, ctx: GateContext, deps: SplitDeps, of: RewriteOf = "child", whole = subject.body): Promise<string | null> {
  const rulesLine = dor.criteria.find((c) => RULES_LINE.test(c.text));
  const needsNoRules = !!rulesLine && rulesSection(whole) === null && !failed.some((r) => r.index === rulesLine.index);
  const asked = needsNoRules ? withoutCriterion(dor, rulesLine) : dor;
  const effort = await deps.effort();
  const model = await codingModelOf(deps);
  const r = await recorded(owner, ctx, "split", (spent) => spending(deps.agent, spent)({
    prompt: rewritePrompt(subject, asked, failed, of), model, effort, cwd: tmpdir(), maxTurns: 1, mode: "judge",
    signal: AbortSignal.timeout(REWRITE_TIMEOUT_MS),
  }));
  if (!r.ok) throw new Error(`the coding model gave no answer for the rewrite of "${subject.title}"`);
  const text = readRewrite(r.text);
  return text !== null && needsNoRules ? withoutRulesSection(text) || null : text;
}

/** Each failed verdict as the readiness and proposal comments list it, with what the owner has to do when only they can. */
function failedLines(failed: Verdict[]): string {
  return failed.map((r) => {
    if (r.index > 0) return `- ${r.criterion}\n  ${r.reason}`;
    return ownerOnly(r) ? `- ${r.reason}\n  ${ownerAction(r)}` : `- ${r.reason}`;
  }).join("\n");
}

/** A dor.md failure the coding model can fix by rewriting the body: a failed line, and no engine rule or flag beside it. */
const rewritable = (failed: Verdict[]) => failed.length > 0 && failed.every((v) => v.index > 0);

/**
 * Judges each proposed child against the parent's dor.md before the split is filed (PBI 264), as the issue it would
 * be filed as. A child that fails only dor.md lines gets one rewrite of its body, given the judge's reasons, and is
 * judged again. A child's "Changes the factory's rules" section is held to `main` and to the rules the judge finds, as
 * an item's is, but its wait for the owner's approval doesn't fail it: that's asked for once it's filed (PBI 444).
 * Returns the children, rewritten where they were, and for each one that still fails, its failed lines.
 */
async function checkChildren(parent: FactoryItem, children: SplitChild[], dor: Policy, ctx: GateContext, deps: SplitDeps, heading: string):
  Promise<{ children: SplitChild[]; failing: (Verdict[] | undefined)[] }> {
  const out: SplitChild[] = [];
  const failing: (Verdict[] | undefined)[] = [];
  const asFiled = (ch: SplitChild, n: number): FactoryItem => ({
    ...parent, externalId: `${parent.externalId}/split-${n}`, title: ch.title, body: childBody(parent, ch, n, heading),
    acceptanceCriteria: ch.criteria.map((c) => parent.acceptanceCriteria[c - 1]), labels: [], fields: {},
  });
  const failedOf = async (ch: SplitChild, n: number) => {
    const subject = asFiled(ch, n);
    const { results, rules, outside, readable } = await judgement(subject, parent, dor, ctx);
    return (await ruleVerdicts(subject, ctx, results, rules, outside, readable, false)).results.filter((r) => r.status !== "passed");
  };
  for (const [i, child] of children.entries()) {
    let ch = child;
    let failed = await failedOf(ch, i + 1);
    if (rewritable(failed)) {
      const body = await rewrite({ ...asFiled(ch, i + 1), body: ch.body }, parent, failed, dor, ctx, deps, "child", asFiled(ch, i + 1).body);
      if (body !== null) {
        ch = { ...ch, body };
        failed = await failedOf(ch, i + 1);
      }
    }
    out.push(ch);
    failing.push(failed.length > 0 ? failed : undefined);
  }
  return { children: out, failing };
}

/**
 * Rewrites a filed child that failed dor.md lines once (PBI 264), keeping its criteria section and the line saying
 * where it came from word for word, and returns it as edited. Null when the factory may not edit it: the board can't
 * say who wrote it, it isn't an issue the App opened with a split marker and nobody has edited since, an engine rule
 * or flag failed beside the lines, or the coding model's reply carries no body.
 */
async function repairChild(item: FactoryItem, failed: Verdict[], ctx: GateContext): Promise<FactoryItem | null> {
  const deps = ctx.split;
  const board = deps?.file?.board;
  if (!deps || !board?.authorship || !board.editBody || !ctx.dor || !rewritable(failed)) return null;
  // The marker is read first, so an item a person filed costs no board lookup.
  if (!factoryFiled(item)) return null;
  if (!mayRewrite(item, await board.authorship(item.externalId))) return null;
  const heading = deps.file!.criteriaHeading;
  const text = await rewrite({ ...item, body: leadOf(item.body, heading) }, item, failed, ctx.dor, ctx, deps, "child", item.body);
  const body = text === null ? null : keepingCriteria(item.body, text, heading);
  if (body === null) return null;
  await board.editBody(item.externalId, body);
  const fresh = await ctx.adapter.getItem(item.externalId);
  return fresh && fresh.body === body ? fresh : { ...item, body };
}

/**
 * PBI 439: proposes one rewrite of an item a person wrote that fails only dor.md lines, once per version of its text,
 * when the readiness check judges that version first.
 * The coding model is asked as for a split's child, given the body without its criteria section, and the proposal is
 * kept, not applied: the owner accepts it on the item's page. Returns true when a proposal for the text stands. A
 * failed or thrown run throws, so the poller leaves the item Eligible and the next poll asks again.
 */
async function proposeRewrite(item: FactoryItem, failed: Verdict[], ctx: GateContext): Promise<boolean> {
  const deps = ctx.split;
  if (!ctx.rewrites || !deps || !ctx.dor || !rewritable(failed) || factoryFiled(item)) return false;
  const asked = await ctx.rewrites.asked(item);
  if (asked !== null || !ctx.rewrites.fresh) return asked === "standing";
  const heading = deps.file?.criteriaHeading ?? "Acceptance criteria";
  const text = await rewrite({ ...item, body: withoutSection(item.body, heading).trim() }, item, failed, ctx.dor, ctx, deps, "item", item.body);
  const proposed = text === null ? null : proposedBody(item.body, item.acceptanceCriteria, text, failed);
  // PBI 880: the proposed body's rules section is held to main as the item's own is. One entry that fails keeps no
  // proposal, so the owner is never offered a rules section to approve with one click that doesn't hold. The attempt
  // is still kept, so this version of the text doesn't ask the coding model again.
  const body = proposed !== null && (await rulesHold(proposed, ctx)) ? proposed : null;
  if (proposed !== null && body === null) (ctx.log ?? console.error)(`readiness: the rewrite proposed for item ${item.externalId} quotes a rule that doesn't hold against main, so it isn't kept`);
  await ctx.rewrites.keep(item, body);
  return body !== null;
}

/** `dor` without the criterion `c`, in its text and its criteria, as a rewrite is asked to meet it. */
function withoutCriterion(dor: Policy, c: Criterion): Policy {
  const text = dor.text.split(/\r?\n/).filter((l) => !(/^\s*[-*]\s*\[[ xX]?\]/.test(l) && l.includes(c.text))).join("\n");
  return { ...dor, text, criteria: dor.criteria.filter((k) => k !== c) };
}

/** #687: the live evidence that readiness passes the rules line for an item that changes only spec §7 or §8; the worker prints it as it starts. */
export const OUTSIDE_RULES_LINE = "readiness: an item with no rules section that changes only spec §7 or §8 passes the rules line, and its rewrite adds no rules section (#687)";

/** #880: the live evidence for proposed rewrites whose rules section doesn't hold, which are rare; the worker prints it as it starts. */
export const RULES_HOLD_LINE = "readiness: a proposed rewrite is kept only when its rules section holds against main (#880)";

/** PBI 880: true when every entry of `body`'s rules section holds against main, or it has none. */
async function rulesHold(body: string, ctx: GateContext): Promise<boolean> {
  const changes = await checkRuleChanges(parseRuleChanges(body), ctx.factoryRules);
  return changes.every((c) => !c.problem);
}

/** The readiness comment's paragraph when a rewrite is proposed for the owner to accept (PBI 439). */
export const PROPOSED_NOTE = "The factory proposed a rewrite of this item's body to meet these checks. The owner can read it beside the current body, and accept it, on the item's page in the factory's dashboard. Any edit to the item withdraws the proposal.";

/**
 * Checks one item. It's ready only when every engine rule holds, every dor.md criterion passed and the judge raised
 * no flag. A not-ready item gets one comment naming each failed line in the repo's own words, keyed so a re-gate
 * after any readiness input changes posts a fresh one. The gate never edits the item, except that filing a split takes
 * the parent's opt-in label off once its children are filed (PBI 144), and a filed child that fails dor.md lines has
 * its body rewritten once (PBI 264).
 */
export function gate(item: FactoryItem, ctx: GateContext): Promise<GateResult> {
  return gateOnce(item, ctx, true);
}

async function gateOnce(item: FactoryItem, ctx: GateContext, mayRepair: boolean): Promise<GateResult> {
  let results = engineRules(item, ctx);
  let oversized = false;
  let ruleChanges: RuleChangeRead[] = [];
  let rulesApproved = false;
  if (results.length === 0 && ctx.dor && ctx.filedForRedMain) {
    results = ctx.dor.criteria.map((cr) => ({ index: cr.index, criterion: cr.text, status: "passed" as const, reason: FILED_FOR_RED_MAIN }));
  } else if (results.length === 0 && ctx.dor) {
    let found: JudgedRule[];
    let outside: boolean;
    let readable: boolean;
    ({ results, oversized, rules: found, outside, readable } = await judgement(item, item, ctx.dor, ctx));
    ({ results, changes: ruleChanges, approved: rulesApproved } = await ruleVerdicts(item, ctx, results, found, outside, readable));
  } else ruleChanges = await checkRuleChanges(parseRuleChanges(item.body), ctx.factoryRules);
  // PBI 143: an oversized item gets a proposed split, posted as its own comment, once per item text and split prompt.
  // PBI 144: when splits are filed, a split already kept for this text is the one filed, so the coding model isn't
  // asked again and a filing that stopped partway is finished with the same children, after a restart too. A kept
  // split means filing started for this text, so it's read whatever this judge says: a judge that now answers not
  // oversized, an unreadable reply, or an engine rule that kept the judge from being asked still finishes the filing.
  const filing = !!ctx.split?.file;
  const kept = filing && ctx.splits ? await ctx.splits.get(item) : null;
  let split: SplitOutcome | null = kept ? { proposed: true, children: kept } : oversized && ctx.split ? await recordedSplit(item, ctx, ctx.split) : null;
  // PBI 264: before a new split is kept or filed, the judge checks each child against the same dor.md, and a failing
  // child gets one rewrite. A child that still fails files no child of the split, and the proposal says why. A kept
  // split passed this check before it was kept.
  let failing: (Verdict[] | undefined)[] = [];
  if (split?.proposed && filing && !kept && ctx.dor) {
    ({ children: split.children, failing } = await checkChildren(item, split.children, ctx.dor, ctx, ctx.split!, ctx.split!.file!.criteriaHeading));
  }
  const blocked = failing.some((f) => f !== undefined);
  // A valid split is kept before any child is filed. When another gate kept one first, that one is filed instead.
  if (split?.proposed && filing && ctx.splits && !kept && !blocked) split = { proposed: true, children: await ctx.splits.keep(item, split.children) };
  // A valid split is filed as child issues, unless the parent is already split another way (by hand, or from an
  // earlier text's split). That's read first, so the proposal comment only says the factory files the children when
  // it will. A failed write throws, so the poller gates the parent again.
  const file = split?.proposed && !blocked ? ctx.split?.file : undefined;
  const prior = split?.proposed && file ? await priorFiling(item, split.children, file.board) : null;
  // PBI 159: the key holds the split prompt too, so a new prompt posts one fresh proposal for the same text. A split
  // that's saved for filing is never replaced, so a new prompt can't change it: its proposal is keyed on the item text
  // alone, from the first gate that saves it, and a new prompt doesn't post the same children again.
  const saved = filing && !!ctx.splits;
  const proposalKey = saved ? `split:${itemTextHash(item)}` : ctx.split ? `split:${splitKey(item, ctx.split)}` : null;
  // A blocked split's proposal has its own key, per policy, so a later gate whose children pass posts the filing one.
  if (split?.proposed && proposalKey) {
    const notes = failing.map((f) => f && `This child fails the team's Definition of Ready, so no child of this split is filed:\n${failedLines(f)}`);
    await ctx.adapter.comment(item.externalId, splitComment(item, split.children, !!prior, blocked ? notes : undefined),
      blocked ? `${proposalKey}:unfiled:${ctx.readinessSha}` : proposalKey);
  }
  // A parent whose split is filed has left the factory, so it's never ready and gets no readiness comment.
  const children = split?.proposed && file && prior ? await fileSplit(item, split.children, ctx.adapter, file, prior) : null;
  if (children) return { ready: false, results, oversized, split, filed: true, children, ruleChanges };
  const failed = results.filter((r) => r.status !== "passed");
  // PBI 264: a child the factory filed that fails dor.md lines is rewritten once and gated again, its result standing.
  if (mayRepair && failed.length > 0 && !split?.proposed) {
    const edited = await repairChild(item, failed, ctx);
    if (edited) return { ...(await gateOnce(edited, ctx, false)), item: edited };
  }
  // PBI 439: an item a person wrote that fails only dor.md lines gets a proposed rewrite for the owner to accept. One the
  // judge found too big for a Sprint is split instead, since a rewrite of its body can't make it smaller.
  const proposed = failed.length > 0 && !oversized && !split && (await proposeRewrite(item, failed, ctx));
  if (failed.length > 0) {
    const lines = failedLines(failed);
    const noSplit = split && !split.proposed ? `\nThe judge found the item too big for one Sprint, but a split couldn't be proposed because ${split.reason}.\n` : "";
    // An item that waits only for the owner's approval of its rule changes passed every check (PBI 395).
    const waitsOnly = failed.every((r) => r.criterion === APPROVAL_CRITERION);
    const body = waitsOnly
      ? `The factory can't start this item yet. It passed every readiness check, and it changes the factory's own rules:\n\n${lines}\n${noSplit}`
      : `The factory can't start this item yet. It failed these readiness checks:\n\n${lines}\n${noSplit}${proposed ? `\n${PROPOSED_NOTE}\n` : ""}`;
    // A comment that says the coding model gave no answer is keyed on the item text, not updatedAt: the poller keeps
    // that item Eligible and gates it again, and the comment itself bumps updatedAt on GitHub, so an updatedAt key
    // would post it again on every poll. Its own key also lets the re-gate that gets an answer post a readiness
    // comment without that line instead of being deduplicated against it.
    const key = splitUnanswered(split)
      ? `readiness:split-unanswered:${itemTextHash(item)}:${ctx.readinessSha}`
      : `readiness:${item.updatedAt}:${ctx.readinessSha}${rulesApproved ? ":rules-approved" : ""}`;
    await ctx.adapter.comment(item.externalId, body, key);
  }
  return { ready: failed.length === 0, results, oversized, split, ruleChanges, ...(proposed ? { proposed } : {}) };
}
