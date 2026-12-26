// Board mirroring (Run contract 8). The worker runs it from each transition's and override's board mirror outbox row
// (src/worker/outbox.ts), so the watcher, the scheduler, the cell API and the dashboard all mirror the same way, and
// only once the transition has committed.
import type pg from "pg";
import { RateLimited, rateLimited, type RateLimitHold } from "../adapters/github/rate-limit.ts";
import type { BacklogAdapter, RepoHost } from "../adapters/types.ts";
import { featureChangeComment, type FeatureChangeFile } from "../core/feature-change.ts";
import type { ItemEvent, ItemState } from "../core/states.ts";
import { effectsDone, recordEffect } from "../store/outbox.ts";
import { repoName, runBranch } from "../store/runs.ts";
import { dropMergeCheckBranch } from "../watcher/merge-check.ts";

export type BoardDeps = { pool: pg.Pool; backlogFor: (sourceId: string) => BacklogAdapter; repoHost: RepoHost };

// What the item waits for, posted on the board item so people who never open the dashboard can act on it.
const waitingFor: Partial<Record<ItemState, string>> = {
  SignOff: "Waiting for sign-off on the scenarios. Reply `/approve`, or `/changes <note>`.",
  NeedsInput: "Waiting for an answer. Reply `/answer <text>`.",
  Failed: "Failed. It waits for an operator to re-queue it from Run detail.",
};

/**
 * The comment the mirror posts for a move into a wait, or none. PBI 583: the poller posts the off-board question itself,
 * before the move, so a move through `taken_off_board` gets no second comment.
 */
export function waitingNote(to: ItemState, event: ItemEvent | "override"): string | undefined {
  return event === "taken_off_board" ? undefined : waitingFor[to];
}

type Row = {
  external_id: string; source_id: string; field_map: { statusFor?: Record<string, string | null> } | null;
  run_number: number | null; branch: string | null; pr_number: number | null; pr_url: string | null; repo_url: string | null;
  final_stage: string | null; repo: string | null; off_board_from: string | null;
};

/**
 * The board status a Split parent mirrors to: the one the field map names for Split, or none when it names none, so
 * the parent's board status stays as it was (PBI 227).
 */
export function splitStatus(fieldMap: Row["field_map"]): string | null {
  return fieldMap?.statusFor?.Split || null;
}

/**
 * The board status an item moving to `to` mirrors to, or none. A Split parent's is `splitStatus`. A closed item, in
 * Done or Abandoned, shows its final stage, Not Done or Partially Done included, where the field map names a status for
 * it, and its state's status otherwise, so one board status follows the close (PBI 451).
 */
export function mirroredStatus(fieldMap: Row["field_map"], to: ItemState, finalStage: string | null): string | null {
  if (to === "Split") return splitStatus(fieldMap);
  const closed = (to === "Done" || to === "Abandoned") && finalStage ? fieldMap?.statusFor?.[finalStage] : null;
  return closed || fieldMap?.statusFor?.[to] || null;
}

/**
 * What a mirror needs from the event behind it: its id, which every idempotency key comes from, so a row handled again
 * after a crash repeats no comment, and the question the item was asked as it moved, from the event's payload. `seq` is
 * the board mirror outbox row's: each effect that succeeds is recorded against it, and one already recorded is skipped,
 * so a row handled again repeats no board call (PBI 220).
 */
export type MirrorEvent = { eventId: string; seq: string; question?: string | null; featureChange?: FeatureChangeFile[] | null };

/**
 * Mirrors one committed transition onto the item's board, and closes its open PR when the item is withdrawn. Each
 * effect runs on its own, so one failed call can't skip the rest, and each failure is logged. Once all have run, it
 * throws if any failed, so the worker keeps the row and tries it again. An effect that succeeded is recorded against the
 * row and skipped when the row is handled again, so a retry runs only what failed. A crash between an effect and its
 * record repeats that one effect, which can undo a change a person made on the board in that window. A record that
 * can't be written is logged as a failed record, not a failed call, and doesn't make the row throw, so a row whose calls
 * all succeeded is removed and none is made again. Only when another of its calls failed is the row tried again, and
 * then the unrecorded call is repeated too (PBI 362).
 */
export async function mirror(deps: BoardDeps, itemId: string, to: ItemState, event: ItemEvent | "override", e: MirrorEvent): Promise<void> {
  const r = await deps.pool.query<Row>(
    `select i.external_id, i.source_id, i.final_stage, i.repo, i.off_board_from, s.field_map, r.run_number, r.branch, r.pr_number, r.pr_url, repo.url as repo_url
     from item i
     join backlog_source s on s.id = i.source_id
     left join lateral (select * from run where run.item_id = i.id order by run.run_number desc limit 1) r on true
     left join repo on repo.id = r.repo_id
     where i.id = $1`,
    [itemId],
  );
  const row = r.rows[0];
  if (!row) return;
  const board = deps.backlogFor(row.source_id);
  const id = row.external_id;
  const failed: string[] = [];
  // #1167: the latest hold of the calls GitHub's rate limit refused, and how many of the failed calls they were.
  const refusals: { hold: RateLimitHold | null; count: number } = { hold: null, count: 0 };
  const done = await effectsDone(deps.pool, e.seq);
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    if (done.has(what)) return;
    try {
      await fn();
    } catch (err) {
      failed.push(what);
      if (rateLimited(err)) {
        refusals.count++;
        if (!refusals.hold || err.hold.until > refusals.hold.until) refusals.hold = err.hold;
      }
      console.error(`board mirroring: ${what} failed for item ${itemId}:`, err);
      return;
    }
    // The call took place, so a record that can't be written fails no call: it's logged as a failed record, and the row
    // still counts the call as done (PBI 362).
    try {
      await recordEffect(deps.pool, e.seq, what);
    } catch (err) {
      console.error(`board mirroring: recording ${what} failed for item ${itemId}, row ${e.seq}, though the call itself took place:`, err);
    }
  };
  // PBI 583: an item marked off the board, or moving through `taken_off_board`, isn't on the project, so a status call
  // can't find it there. It would fail on each retry and hold up the item's later board rows, so such a move sets none,
  // and the calls that go to the issue take the item's stored repo, which reaches the issue without the board.
  const offBoard = event === "taken_off_board" || row.off_board_from !== null;
  const repo = offBoard ? row.repo : undefined;
  const status = offBoard ? null : mirroredStatus(row.field_map, to, row.final_stage);
  if (status) await attempt("setStatus", () => board.setStatus(id, status));
  if (to === "InProgress") await attempt("claim", () => board.claim(id));
  if (event === "pr_opened" && row.pr_url) await attempt("linkPr", () => board.linkPr(id, row.pr_url!));
  if (to === "Done" || to === "Failed" || to === "Abandoned") await attempt("release", () => board.release(id, repo));
  if (to === "Done") await attempt("close", () => board.close(id));
  const note = waitingNote(to, event);
  if (note) await attempt("comment", () => board.comment(id, e.question ? `${note}\n\n${e.question}` : note, `waiting:${e.eventId}`, repo));
  if (event === "feature_change_requested" && e.featureChange?.length) {
    const featureChange = e.featureChange;
    await attempt("featureChange", () => mirrorFeatureChange(board, id, { eventId: e.eventId, featureChange }));
  }
  if (to === "Abandoned" && event === "withdrawn" && row.pr_number !== null && row.repo_url && row.run_number !== null) {
    const repo = repoName(row.repo_url);
    const pr = row.pr_number;
    const branch = runBranch({ branch: row.branch, externalId: id, runNumber: row.run_number });
    await attempt("closePr", async () => {
      if ((await deps.repoHost.prState(repo, pr, [])).open) {
        await deps.repoHost.closePr(repo, pr, `The item was withdrawn, so the factory closed this PR. The branch \`${branch}\` is kept.`);
      }
      // #1073: a merge check running on the PR leaves a branch nothing later deletes.
      await dropMergeCheckBranch(deps.repoHost, repo, pr, "closed");
    });
  }
  // #1167: when GitHub's rate limit refused every call that failed, the row throws the refusal, so the worker waits for
  // the reset rather than counting a failed attempt.
  if (failed.length && refusals.hold && refusals.count === failed.length) throw new RateLimited(refusals.hold);
  if (failed.length) throw new Error(`board mirroring failed for item ${itemId}: ${failed.join(", ")}`);
}

/**
 * PBI 364: posts a feature change request on the item's PBI as one comment, the way sign-off posts the scenarios: for
 * each file, its path, the stage's reason, and the lines that change from the lock commit to the proposed version,
 * before and after. The comment's key comes from the event, so the move handled twice posts it once.
 */
export async function mirrorFeatureChange(board: BacklogAdapter, externalId: string, e: { eventId: string; featureChange: FeatureChangeFile[] }): Promise<void> {
  if (!e.featureChange.length) return;
  await board.comment(externalId, featureChangeComment(e.featureChange), `feature-change:${e.eventId}`);
}
