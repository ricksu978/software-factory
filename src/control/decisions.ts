// Sign-off and answers (plan Task 15). The dashboard routes and item comments both go through `decide`, so the two
// channels can't drift.
import type pg from "pg";
import type { BacklogAdapter, RepoHost } from "../adapters/types.ts";
import type { ItemState } from "../core/states.ts";
import type { FeatureChangeFile } from "../core/feature-change.ts";
import { withTx } from "../store/db.ts";
import { appendEvent } from "../store/events.ts";
import { transitionItem } from "../store/items.ts";
import { CONSUMER, writeOutboxRows } from "../store/outbox.ts";
import { repoName, runBranch } from "../store/runs.ts";

export type DecisionKind = "approve" | "changes" | "answer";
/**
 * `askedBy`, when given, is the latest time the question may have been asked: a comment command run late from a
 * retried outbox row passes its webhook event's time, so it never answers a question asked after it was posted.
 */
export type Decision = {
  itemId: string; userId: string; kind: DecisionKind; text: string; via: "dashboard" | "comment"; askedBy?: Date;
  /**
   * PBI 525: what the question records as its answer, when not `text`: a sign-off comment's whole reply, its command
   * included, word for word. `text` stays the note alone, which the decision event and its announcement carry.
   */
  answer?: string;
  /** PBI 525: when the answer was given, as a comment's posted time. The time it's applied, without one. */
  answeredAt?: Date;
};
export type Outcome = "applied" | "ignored" | "forbidden";

/** Reads only a leading /approve, /changes or /answer, with the rest of the comment as its text. */
export function parseCommand(body: string): { kind: DecisionKind; text: string } | null {
  const m = /^\s*\/(approve|changes|answer)\b(.*)$/s.exec(body);
  return m ? { kind: m[1] as DecisionKind, text: m[2].trim() } : null;
}

/**
 * True when an Abandoned item may come back through a late decision: only one that timed out waiting for it. An
 * item withdrawn from the backlog stays gone, even with its question still open.
 */
export async function revivable(c: pg.Pool | pg.PoolClient, itemId: string): Promise<boolean> {
  const last = (await c.query<{ event: string }>(
    "select payload->>'event' as event from event where item_id = $1 and kind = 'transition' and payload->>'to' = 'Abandoned' order by at desc limit 1",
    [itemId],
  )).rows[0];
  return last?.event === "timed_out";
}

/** Who may make a decision of `kind`: a product owner signs off, and an operator or product owner answers. */
function allowed(kind: DecisionKind, u: { role: string; product_owner: boolean }): boolean {
  return kind === "answer" ? u.product_owner || u.role === "operator" || u.role === "owner" : u.product_owner;
}

/**
 * Answers the item's open question with the decision. Run contract 1 sets the resume point: approve resumes at red
 * and locks the scenarios, changes sends the run back to specify, and an answer leaves the resume point where the
 * question was asked. An Abandoned item comes back through `requeued`, or `reopened_question` off the board. A user without the right role gets
 * `forbidden`, and an item with no open question of the right kind gets `ignored`. An applied decision writes its
 * event and the event's decision announcement outbox row on the caller's transaction.
 */
export async function decide(c: pg.PoolClient, d: Decision): Promise<Outcome> {
  const user = (await c.query<{ role: string; product_owner: boolean }>(`select role, product_owner from "user" where id = $1`, [d.userId])).rows[0];
  if (!user || !allowed(d.kind, user)) return "forbidden";
  const item = (await c.query<{ state: ItemState; off_board_from: string | null }>("select state, off_board_from from item where id = $1 for update", [d.itemId])).rows[0];
  const kind = d.kind === "answer" ? "needs_input" : "sign_off";
  const question = (await c.query<{ id: string; asked_at: Date; body: string }>(
    "select id, asked_at, body from question where item_id = $1 and kind = $2 and answer is null and closed_at is null order by asked_at desc limit 1",
    [d.itemId, kind],
  )).rows[0];
  const waiting = d.kind === "answer" ? "NeedsInput" : "SignOff";
  if (!item || !question) return "ignored";
  // The open question was asked after the command was posted, so its author never saw it: the command is dropped.
  if (d.askedBy && question.asked_at.getTime() > d.askedBy.getTime()) return "ignored";
  if (item.state !== waiting && !(item.state === "Abandoned" && (await revivable(c, d.itemId)))) return "ignored";

  // PBI 583: an item that timed out while off the board takes a late answer through `reopened_question`, the move a
  // re-queue makes: back to NeedsInput, still off the board, with its question open again and its clock reset. So no
  // cell claims it, and a board read that holds it again answers the question as it does for any off-board item. The
  // announcement says it waits until it's back on the board.
  const offBoard = item.off_board_from !== null;
  if (item.state === "Abandoned" && offBoard) {
    await transitionItem(c, d.itemId, "reopened_question", { actor: "human", actorId: d.userId }, { question: question.body });
    await c.query("update question set asked_at = now(), reminders_sent = 0 where id = $1", [question.id]);
    return announce(c, d, true);
  }
  await c.query(
    "update question set answer = $2, decision = $3, answered_by = $4, answered_at = coalesce($5, now()) where id = $1",
    [question.id, d.answer ?? d.text, d.kind, d.userId, d.answeredAt ?? null],
  );
  const run = "(select id from run where item_id = $1 and ended_at is null order by started_at desc limit 1)";
  if (d.kind === "approve") {
    await c.query(`update run set next_stage = 'red', features_lock_sha = scenarios_sha, signed_off_by = $2, signed_off_at = now() where id = ${run}`, [d.itemId, d.userId]);
  } else if (d.kind === "changes") {
    await c.query(`update run set next_stage = 'specify' where id = ${run}`, [d.itemId]);
  }
  if (item.state === "Abandoned") await transitionItem(c, d.itemId, "requeued", { actor: "human", actorId: d.userId });
  return announce(c, d, offBoard);
}

/** Writes the applied decision's event and its announcement outbox row on the caller's transaction. */
async function announce(c: pg.PoolClient, d: Decision, offBoard: boolean): Promise<Outcome> {
  const eventId = await appendEvent(c, {
    actor: "human", actorId: d.userId, itemId: d.itemId, kind: "decision",
    payload: { kind: d.kind, via: d.via, text: d.text, ...(offBoard ? { offBoard: true } : {}) },
  });
  await writeOutboxRows(c, CONSUMER.decisionAnnouncement, eventId, [d.itemId]);
  return "applied";
}

const announcements: Record<DecisionKind, string> = {
  approve: "Scenarios signed off. The factory locks them and starts Red.",
  changes: "Scenarios sent back for changes. The factory rewrites them and asks for sign-off again.",
  answer: "Answer received. The factory picks the item up again.",
};

/**
 * PBI 583: the announcement of an answer given while the item is off the board. The factory doesn't pick it up until a
 * board read holds it again.
 */
export const OFF_BOARD_ANSWER = "Answer received. The item is still off the board, so it waits until it's back on the board.";

/** The `about` of a decision event on a feature change request (PBI 365). A sign-off or an answer has none. */
export const FEATURE_CHANGE = "feature_change";

const featureChangeAnnouncements: Record<"approve" | "changes", string> = {
  approve: "Feature change approved. The factory committed the proposed feature files to the branch, locked them there, and resumes the stage that asked.",
  changes: "Feature change turned down. The locked feature files stay as they were, and the stage that asked runs again with this note.",
};
/** PBI 840: the same for a request a merge of the base asked, where no stage asked. */
const mergeChangeAnnouncements: typeof featureChangeAnnouncements = {
  approve: "Feature change approved. The factory committed the proposed feature files to the branch, locked them there, and resumes the run at the stage the merge came before.",
  changes: "Feature change turned down. The locked feature files stay as they were, and the stage the merge came before runs with this note.",
};

/**
 * The comment that announces an applied decision on the item, quoting its text. The worker posts it from the decision's
 * outbox row (PBI 219), so the dashboard and a comment command only apply the decision, and it's announced once.
 */
export function announcement(kind: DecisionKind, text: string, about?: string, offBoard = false, byMerge = false): string {
  const said = offBoard && kind === "answer" ? OFF_BOARD_ANSWER
    : about === FEATURE_CHANGE && kind !== "answer" ? (byMerge ? mergeChangeAnnouncements : featureChangeAnnouncements)[kind] : announcements[kind];
  return text ? `${said}\n\n> ${text.replace(/\n/g, "\n> ")}` : said;
}

const featureChangeRefusal =
  "Only a product owner can approve or turn down a feature change request. Ask the factory's owner to add your GitHub login as a product owner.";

const refusal: Record<DecisionKind, string> = {
  approve: "Only a product owner can sign off scenarios. Ask the factory's owner to add your GitHub login as a product owner.",
  changes: "Only a product owner can sign off scenarios. Ask the factory's owner to add your GitHub login as a product owner.",
  answer: "Only an operator or a product owner can answer the factory. Ask the factory's owner to add your GitHub login.",
};

/**
 * Applies an item comment that starts with /approve, /changes or /answer. It must be on the item's own repo, since
 * the same issue number exists in every repo. The author's GitHub login must map to an allowlisted user with the
 * right role. A refused command gets one reply naming who may decide, keyed on the comment, and changes nothing. An
 * applied one goes through `decide` alone, so its announcement comes from the decision's outbox row. The worker runs
 * it from the comment's outbox row (PBI 219), passing the webhook event's time as `postedAt`, so a command handled
 * late, as from a retried row, applies only to a question asked by the time it was posted.
 *
 * PBI 525: a sign-off question records the owner's whole reply, "/approve" or "/changes" with its reason, word for
 * word, and the comment's own posted time (`e.postedAt`, GitHub's `created_at`) as when it was answered. A reply with
 * empty text on an item with an open question isn't taken as an answer: it's logged as an error, and the question
 * stays open.
 */
export async function applyComment(
  deps: { pool: pg.Pool; adapter: BacklogAdapter; sourceId: string; /** PBI 365: commits an approved feature change to the run's branch. */ repoHost?: Pick<RepoHost, "commitFiles"> },
  e: { externalId: string; repo: string; login: string; body: string; commentId: string; postedAt?: string },
  postedAt?: Date,
): Promise<Outcome> {
  const command = parseCommand(e.body);
  const empty = e.body.trim() === "";
  if (!command && !empty) return "ignored";
  const item = (await deps.pool.query<{ id: string; state: ItemState }>("select id, state from item where source_id = $1 and external_id = $2", [deps.sourceId, e.externalId])).rows[0];
  if (!item) return "ignored";
  const fi = await deps.adapter.getItem(e.externalId);
  if (!fi?.repo || fi.repo.toLowerCase() !== e.repo.toLowerCase()) return "ignored";
  if (!command) {
    await refuseEmpty(deps.pool, item.id, e);
    return "ignored";
  }
  const posted = e.postedAt ? new Date(e.postedAt) : undefined;
  const answeredAt = posted && !Number.isNaN(posted.getTime()) ? posted : undefined;
  const answer = command.kind === "answer" ? command.text : e.body;
  const user = (await deps.pool.query<{ id: string }>(`select id from "user" where lower(github_login) = lower($1)`, [e.login])).rows[0];
  // PBI 365: the /approve and /changes that sign off scenarios answer a feature change request too.
  const featureChange = item.state === "FeatureChangeRequest" && command.kind !== "answer";
  const outcome = !user
    ? "forbidden"
    : featureChange
      ? await decideFeatureChange(deps, { itemId: item.id, userId: user.id, kind: command.kind as "approve" | "changes", text: command.text, via: "comment", askedBy: postedAt })
      : await withTx(deps.pool, (c) => decide(c, { itemId: item.id, userId: user.id, kind: command.kind, text: command.text, via: "comment", askedBy: postedAt, answer, answeredAt }));
  if (outcome === "forbidden") await deps.adapter.comment(e.externalId, `@${e.login} ${featureChange ? featureChangeRefusal : refusal[command.kind]}`, `refused:${e.commentId}`);
  return outcome;
}

/**
 * PBI 525: logs a reply with empty text on the item's issue as an error when the item has an open question, which it
 * leaves open. A reply with no command on an item with nothing to answer is just a comment.
 */
async function refuseEmpty(pool: pg.Pool, itemId: string, e: { externalId: string; login: string; commentId: string }): Promise<void> {
  const open = (await pool.query<{ kind: "sign_off" | "needs_input" }>(
    "select kind from question where item_id = $1 and answer is null and closed_at is null order by asked_at desc limit 1", [itemId],
  )).rows[0];
  if (!open) return;
  const question = open.kind === "sign_off" ? "sign-off question" : "question";
  console.error(
    `An answer with empty text arrived for item ${itemId} (#${e.externalId})'s ${question}, from ${e.login} in comment ${e.commentId}. ` +
    `The factory didn't record it as the answer, and the ${question} stays open.`,
  );
}

/**
 * The finding a turned-down feature change request hands the stage that asked, the Product Owner's note whole. For a
 * request a merge of the base asked (PBI 840), the stage the merge came before gets it, and it says whose request it was.
 */
export function turnedDownFinding(note: string, byMerge = false): string {
  const asked = byMerge ? "the feature change request made when the base was merged into this branch" : "your feature change request";
  const head = `The Product Owner turned down ${asked}, so the locked feature files stay as they were at the lock commit. Make the scenarios pass as they're locked.`;
  return note ? `${head} Their note:\n\n${note}` : head;
}

/**
 * PBI 840: an approval moves the run's lock, so the note on a merge's earlier request that was turned down no longer
 * holds. It may still wait for an agent on any of the run's attempts: the `merge` one, the ones that handed it on in
 * their carry, and the Open PR one that held it for the PR review. Only that note goes, since the same lists can hold
 * findings that still stand, and the tries a carry spent stay spent.
 */
async function dropMergeNotes(c: pg.PoolClient, runId: string): Promise<void> {
  const head = turnedDownFinding("", true);
  const kept = (findings: string[]) => findings.filter((f) => !f.startsWith(head));
  const rows = (await c.query<{ id: string; retry_carry: { tried: number; findings: string[] } | null; unread_note: string[] | null }>(
    "select id, retry_carry, unread_note from stage_run where run_id = $1 and (retry_carry is not null or unread_note is not null)", [runId])).rows;
  for (const { id, retry_carry: carry, unread_note: unread } of rows) {
    const findings = kept(carry?.findings ?? []);
    const held = kept(unread ?? []);
    if (findings.length === (carry?.findings.length ?? 0) && held.length === (unread?.length ?? 0)) continue;
    await c.query("update stage_run set retry_carry = $2::jsonb, unread_note = $3::jsonb where id = $1", [
      id,
      carry && (findings.length || carry.tried > 0) ? JSON.stringify({ ...carry, findings }) : null,
      held.length ? JSON.stringify(held) : null,
    ]);
  }
}

/**
 * PBI 365: the Product Owner's decision on the feature change request the item waits on in FeatureChangeRequest. Only
 * a product owner's applies, as at sign-off (spec §8). Approve commits each file's proposed version to the run's
 * branch in one commit on top of its head, through the repo host, and moves the run's lock to that commit, so every
 * later gate compares the feature files against it. Changes keeps the lock and puts the note in the findings of the
 * run's last attempt, which `/context` hands the stage's next attempt as its retry. A merge's request puts it on the
 * `merge` attempt, which `/context` hands the next attempt of the stage the merge came before (PBI 840). Either way the item goes back to
 * Queued at the stage that asked, and the decision is logged with `about: "feature_change"` and announced from its
 * outbox row. The item's row stays locked while the commit is made, so the same decision handled twice commits once:
 * the second finds the item Queued and is ignored. The commit outlives a transaction that then rolls back, so a decision
 * handled again after one finds the files already on the branch's head, and commitFiles adds no second commit but
 * answers the head (PBI 412). A decision posted before the request was asked is ignored too.
 */
export async function decideFeatureChange(
  deps: { pool: pg.Pool; repoHost?: Pick<RepoHost, "commitFiles"> },
  d: Omit<Decision, "kind"> & { kind: "approve" | "changes" },
): Promise<Outcome> {
  return withTx(deps.pool, async (c) => {
    const user = (await c.query<{ product_owner: boolean }>(`select product_owner from "user" where id = $1`, [d.userId])).rows[0];
    if (!user?.product_owner) return "forbidden";
    const item = (await c.query<{ state: ItemState; external_id: string }>("select state, external_id from item where id = $1 for update", [d.itemId])).rows[0];
    if (item?.state !== "FeatureChangeRequest") return "ignored";
    const run = (await c.query<{ id: string; branch: string | null; run_number: number; feature_change: FeatureChangeFile[] | null; repo_url: string | null }>(
      `select r.id, r.branch, r.run_number, r.feature_change, repo.url as repo_url from run r left join repo on repo.id = r.repo_id
       where r.item_id = $1 order by r.run_number desc, r.started_at desc limit 1`, [d.itemId])).rows[0];
    if (!run?.feature_change?.length) return "ignored";
    if (d.askedBy) {
      const asked = (await c.query<{ at: Date }>(
        `select at from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'feature_change_requested' order by at desc limit 1`,
        [d.itemId])).rows[0];
      // The request was asked after the command was posted, so its author never saw it.
      if (asked && asked.at.getTime() > d.askedBy.getTime()) return "ignored";
    }
    // PBI 840: a merge's request is told by its files, not by the run's last attempt: Green sends one held at address or
    // PR review, after the `merge` attempt has ended. Its note goes on the run's newest `merge` attempt all the same.
    // Any other request was asked by the run's last attempt.
    const byMerge = run.feature_change.some((f) => f.merge);
    const asker = (await c.query<{ id: string }>(
      `select id from stage_run where run_id = $1 and (stage_id = 'merge' or not $2)
       order by started_at desc, attempt desc limit 1`, [run.id, byMerge])).rows[0];
    if (d.kind === "approve") {
      if (!deps.repoHost) throw new Error("approving a feature change request needs a repo host to commit the proposed files");
      if (!run.repo_url) throw new Error(`run ${run.id} has no repo`);
      const files = run.feature_change;
      const sha = await deps.repoHost.commitFiles({
        repo: repoName(run.repo_url),
        branch: runBranch({ branch: run.branch, externalId: item.external_id, runNumber: run.run_number }),
        message: `Feature change approved: ${files.map((f) => f.path).join(", ")}\n\n${files.map((f) => `${f.path}: ${f.reason}`).join("\n")}`,
        files: files.map((f) => ({ path: f.path, text: f.after })),
      });
      await c.query("update run set features_lock_sha = $2 where id = $1", [run.id, sha]);
      await dropMergeNotes(c, run.id);
    } else {
      // `/context` reads the note on the attempt that asked as the next claim's retry. For pr-review, which runs while
      // the run stays at open-pr or address, `/context` hands it as pr-review's, and the engine keeps it for pr-review's addresser. No tries are spent: the owner's answer
      // gives the stage its tries afresh.
      if (asker) {
        await c.query("update stage_run set retry_carry = $2 where id = $1",
          [asker.id, JSON.stringify({ tried: 0, findings: [turnedDownFinding(d.text, byMerge)] })]);
      }
    }
    await transitionItem(c, d.itemId, "feature_change_decided", { actor: "human", actorId: d.userId }, { decision: d.kind });
    const eventId = await appendEvent(c, {
      actor: "human", actorId: d.userId, itemId: d.itemId, kind: "decision", payload: { about: FEATURE_CHANGE, kind: d.kind, via: d.via, text: d.text, ...(byMerge ? { byMerge } : {}) },
    });
    await writeOutboxRows(c, CONSUMER.decisionAnnouncement, eventId, [d.itemId]);
    return "applied";
  });
}
