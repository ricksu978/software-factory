// PBI 739: the stall check. An attempt counts as making progress only when its cell produces output or reports
// progress; a lease renewal is not progress. An attempt still started whose cell has shown no progress for the stall
// timeout, or whose cell process exited without reporting a result, is recorded as failed, with a message giving the
// reason, before its lease runs out, and the item's lease is released at that moment. The stage's attempt rules then
// work as for any failed attempt.
//
// Why #582's green attempt 3 was never caught: nothing watched an attempt's output. The only check on a cell was its
// lease, and a cell whose agent has gone quiet keeps renewing it, so the attempt stayed started for as long as its
// cell lived. stage_run.progress_at now holds the attempt's last progress, which the cell API writes on its `started`
// report and on every transcript upload, the agent's output, whatever stage it is and whichever launch path started it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { loadSop, type Sop } from "../config/sop.ts";
import { withTx } from "../store/db.ts";
import { cellExitDetail, closeStartedAttempts, transitionItem } from "../store/items.ts";
import type { CellExit } from "./launcher.ts";

/** The stall timeout when none is configured. */
export const STALL_TIMEOUT_MS = 10 * 60_000;

/** The SOP every cell runs (src/cell/main.ts reads the same file), whose retries and on_fail a stalled attempt follows. */
const defaultSop = (): Sop => loadSop(readFileSync(join(import.meta.dirname, "..", "..", "sop", "default.yml"), "utf8"));

export type StallDeps = {
  pool: pg.Pool;
  now: Date;
  /** How long an attempt may go without output or a progress report before it's failed for a stall. */
  stallTimeoutMs: number;
  /** True when the cell with this execution name has exited, as the launcher that started it knows. */
  exited: (executionName: string) => Promise<boolean>;
  /**
   * PBI 719: how the exited cell with this execution name ended; "pending" while the launcher's watch may still read it,
   * since Docker can say the cell is gone before the watch has read its exit; null when the launcher can't tell, such as
   * when the cell exited while the worker was down and `--rm` removed it, or `docker wait` failed. A cell whose exit is
   * pending isn't called exited yet, and one whose watch never ends is left to the stall timeout. Given an exit, the
   * failed attempt's message gives the exit code and the cell's last lines; given null, or absent, the launcher's word
   * that the cell exited is enough, as before, and the message holds no exit detail.
   */
  exit?: (executionName: string) => Promise<CellExit | "pending" | null>;
  /** The SOP whose stage retries and on_fail apply. sop/default.yml, the one every cell runs, by default. */
  sop?: Sop;
};

/** One attempt the stall check failed, and why. */
export type Stalled = { itemId: string; runId: string; stageId: string; attempt: number; reason: "stalled" | "exited" };

/** "10-minute", or "90-second" for a timeout under a minute. */
function span(ms: number): string {
  return ms >= 60_000 ? `${Number((ms / 60_000).toFixed(2))}-minute` : `${Math.round(ms / 1000)}-second`;
}

/** The message on an attempt the stall check failed. */
export function stallMessage(reason: Stalled["reason"], timeoutMs: number, lastProgress: Date, exit?: CellExit | null): string {
  const then = `The factory failed the attempt and released the item's lease, so the stage's attempt rules apply as for any failed attempt.`;
  return reason === "exited"
    ? `The attempt's cell exited without reporting a result, after its last progress at ${lastProgress.toISOString()}. ${then}${exit ? ` ${cellExitDetail(exit)}` : ""}`
    : `Stalled: the attempt's cell produced no output and no progress report since ${lastProgress.toISOString()}, past the ${span(timeoutMs)} stall timeout. A lease renewal isn't progress. ${then}`;
}

type Candidate = {
  item_id: string; run_id: string; stage_id: string; attempt: number; progress_at: Date; execution_name: string | null;
  /** #1292: the findings the attempt's brief held, as its `started` report gave them. */
  briefed_findings: string[] | null;
};

/** True for the message on an attempt the stall check failed, whichever its reason. */
const isStallMessage = (f: string) => f.startsWith("Stalled: ") || f.startsWith("The attempt's cell exited without reporting a result");

/**
 * #1292: the findings a stalled attempt hands its retry: the stall's message, then the findings its own brief held, so
 * the retry still knows what the stalled attempt was working on, such as the CI failure Green was sent to fix. An
 * earlier stall's message among them is dropped, so a second stall in a row names only its own.
 */
export function stallFindings(message: string, briefed: string[] | null): string[] {
  return [...new Set([message, ...(briefed ?? []).filter((f) => !isStallMessage(f))])];
}

/** Fails every started attempt whose cell stalled or exited without a result, and releases its item's lease. */
export async function checkStalls(d: StallDeps): Promise<Stalled[]> {
  // An attempt the cell API never saw start has no progress time, so there's nothing to count its silence from. A claim
  // the factory stopped, under the kill switch, is marked through run.cell_stopped_generation: its cell's exit is the
  // factory's doing, not the attempt's, so its attempt is left to lease expiry, which stops it and spends no try.
  const r = await d.pool.query<Candidate>(
    `select i.id as item_id, r.id as run_id, s.stage_id, s.attempt, s.progress_at, r.execution_name, s.briefed_findings
     from stage_run s join run r on r.id = s.run_id and r.ended_at is null join item i on i.id = r.item_id
     where s.status = 'started' and i.state = 'InProgress' and s.progress_at is not null
       and r.cell_stopped_generation is distinct from i.lease_generation
     order by s.progress_at`,
  );
  const sop = d.sop ?? defaultSop();
  const failed: Stalled[] = [];
  for (const a of r.rows) {
    let exit: CellExit | null = null;
    let exited = a.execution_name !== null && (await d.exited(a.execution_name));
    if (exited && d.exit) {
      const e = await d.exit(a.execution_name!);
      if (e === "pending") exited = false;
      else exit = e;
    }
    const reason: Stalled["reason"] | null = exited ? "exited"
      : d.now.getTime() - a.progress_at.getTime() >= d.stallTimeoutMs ? "stalled" : null;
    if (!reason) continue;
    const done = await withTx(d.pool, (c) => fail(c, sop, d, a, reason, exit));
    if (done) failed.push({ itemId: a.item_id, runId: a.run_id, stageId: a.stage_id, attempt: a.attempt, reason });
  }
  return failed;
}

/**
 * How many of the stage's tries the item's claim has spent, this attempt's included, as the engine counts them: it
 * counts a claim's tries only from the carry `/context` hands it (src/cell/engine.ts `carriedOver`). So the count stops
 * at the item's latest `claimed` transition, and adds the tries the stage's last attempt before that claim carried
 * over, if it holds a carry (PBI 393). A re-queue of a Failed item, or a NeedsInput item resumed, keeps the run, but its
 * claim gets the stage's full tries, since an exhausted attempt carries none. A stopped attempt spends none.
 * For a stage other than green, the failed attempts in a row before this one in the claim count, back to a passed one.
 * Green's budget is the claim's (src/cell/engine.ts `greenTries`): open-pr, pr-review or address sending the item back
 * to green within the claim spends the same tries, so every earlier green attempt in the claim counts, a passed one too.
 * Green's carry is the run's last attempt before the claim, as the cell API reads it for a pass back to green.
 */
async function triesSpent(c: pg.PoolClient, itemId: string, runId: string, stageId: string, attempt: number): Promise<number> {
  const earlier = await c.query<{ status: string; started_at: Date; retry_carry: { tried: number } | null }>(
    "select status, started_at, retry_carry from stage_run where run_id = $1 and stage_id = $2 and attempt < $3 order by attempt desc",
    [runId, stageId, attempt],
  );
  const claim = await c.query<{ at: Date | null }>(
    "select max(at) as at from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'claimed'",
    [itemId],
  );
  const claimedAt = claim.rows[0]?.at ?? null;
  let spent = 1;
  if (stageId !== "green") {
    for (const e of earlier.rows) {
      // The stage's last attempt before the claim: `/context` hands the claim its carry, if it holds one, and no more.
      if (claimedAt && e.started_at < claimedAt) {
        return spent + ((e.status === "failed" || e.status === "stopped") && e.retry_carry ? e.retry_carry.tried : 0);
      }
      if (e.status === "stopped") continue;
      if (e.status !== "failed") break;
      if (e.retry_carry) return spent + e.retry_carry.tried;
      spent++;
    }
    return spent;
  }
  for (const e of earlier.rows) {
    if (claimedAt && e.started_at < claimedAt) return spent + (await carriedInto(c, runId, claimedAt));
    if (e.status === "stopped") continue;
    if (e.retry_carry) return spent + e.retry_carry.tried;
    spent++;
  }
  return spent;
}

/**
 * The green tries an earlier claim carried into the one claimed at `claimedAt`: the carry on the run's last attempt
 * before it, a merge aside, when that attempt was green's and failed, or stopped on running CI, as the cell API reads it.
 */
async function carriedInto(c: pg.PoolClient, runId: string, claimedAt: Date): Promise<number> {
  const last = await c.query<{ stage_id: string; status: string; retry_carry: { tried: number } | null }>(
    `select stage_id, status, retry_carry from stage_run where run_id = $1 and stage_id <> 'merge' and started_at < $2
     order by started_at desc, attempt desc limit 1`,
    [runId, claimedAt],
  );
  const l = last.rows[0];
  return l?.stage_id === "green" && (l.status === "failed" || l.status === "stopped") && l.retry_carry ? l.retry_carry.tried : 0;
}

/** Fails the attempt, if it's still started under the same claim, and moves the item on. False when it wasn't. */
async function fail(c: pg.PoolClient, sop: Sop, d: StallDeps, a: Candidate, reason: Stalled["reason"], exit: CellExit | null): Promise<boolean> {
  const item = await c.query<{ state: string }>("select state from item where id = $1 for update", [a.item_id]);
  if (item.rows[0]?.state !== "InProgress") return false;
  const message = stallMessage(reason, d.stallTimeoutMs, a.progress_at, exit);
  const tried = await triesSpent(c, a.item_id, a.run_id, a.stage_id, a.attempt);
  const stage = sop.stages.find((s) => s.id === a.stage_id);
  const tries = Number(stage?.retries ?? 0) + 1;
  // As the engine does, only an attempt with tries left carries them and its findings to the next claim. An exhausted
  // one carries none, so a re-queue, or an answered question, gives the next claim the stage's full tries.
  const carry = tried < tries ? JSON.stringify({ tried, findings: stallFindings(message, a.briefed_findings) }) : null;
  // The attempt's progress was read before the lock, and the cell API moves progress_at under this same item lock, so
  // a stall is decided again here: an attempt that showed progress since the read is no longer silent and isn't failed.
  const silentSince = reason === "stalled" ? new Date(d.now.getTime() - d.stallTimeoutMs) : null;
  const updated = await c.query(
    `update stage_run set status = 'failed', ended_at = $4, message = $5, failure_reason = $5, retry_carry = $6::jsonb
     where run_id = $1 and stage_id = $2 and attempt = $3 and status = 'started'
       and ($7::timestamptz is null or progress_at <= $7::timestamptz)`,
    [a.run_id, a.stage_id, a.attempt, d.now, message, carry, silentSince],
  );
  if (updated.rowCount === 0) return false;
  // Any other attempt of the run still started goes with its cell, as when a lease runs out.
  await closeStartedAttempts(c, a.item_id, d.now, exit);
  const actor = { actor: "system" as const, actorId: "stall-check" };
  const detail = { stageId: a.stage_id, attempt: a.attempt, reason };
  // Leaving InProgress raises the lease generation and clears the lease, so the stalled cell's next renewal is "lost".
  if (tried < tries) {
    await transitionItem(c, a.item_id, "stalled", actor, detail);
  } else if (stage?.on_fail === "needs_input" || !stage) {
    // A stage the SOP doesn't list, such as a base merge, gets what the engine gives a merge it can't finish: a question.
    const question = `${a.stage_id} attempt ${a.attempt} used up the stage's tries. ${message}`;
    await c.query("insert into question (item_id, kind, body) values ($1, 'needs_input', $2)", [a.item_id, question]);
    await transitionItem(c, a.item_id, "blocked", actor, { ...detail, question });
  } else {
    const attempts = await c.query("select stage_id, attempt, status from stage_run where run_id = $1 order by started_at, attempt", [a.run_id]);
    await transitionItem(c, a.item_id, "retries_exhausted", actor, { ...detail, attempts: attempts.rows, question: message });
  }
  return true;
}
