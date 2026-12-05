// PBI 451: a Retro runs after each PBI closes. When a PBI closes as Done, Not Done or Partially Done, the factory
// queues a Retro on it in the same transaction as the close, and a later sweep runs it: one agent call that reads the
// PBI's records and writes down "What went well" and "What can be improved". The close, its final stage and its board
// status never wait for the Retro, and a Retro that fails, can't be read, or meets a usage limit is tried again later
// and never changes the final stage. A split parent gets no Retro of its own, since each of its children gets one.
// Every Retro call records its model, effort, tokens, cost and time, as a readiness check does (PBI 132).
//
// The reply the Retro agent is asked for is one JSON object, with the keys "What went well" and "What can be improved".
// "What went well" holds a list of { "text" }, and "What can be improved" a list of { "text", "kind", "stage",
// "record" }, where kind is "mistake" or "inefficiency", stage is the stage the item was in, and record names one of
// the records the call was given. A reply missing either key, or with an improvement missing its kind, stage or
// record, or with a kind other than those two, isn't a Retro: it's recorded as a call, and the Retro is tried again.
import type pg from "pg";
import type { BacklogAdapter } from "../adapters/types.ts";
import type { AgentArgs, AgentResult } from "../agent/run.ts";
import type { Effort } from "../store/effort.ts";

/** The stages a closed PBI ends in. */
export type FinalStage = "Done" | "Not Done" | "Partially Done";

/** One record of a PBI's run the Retro reads and cites: a stage attempt's transcript, a review round's findings, a CI run. */
export type RetroRecord = { stage: string; record: string };

export type RetroImprovement = { text: string; kind: "mistake" | "inefficiency"; stage: string; record: string };

/** A recorded Retro: its two sections. */
export type Retro = { wentWell: { text: string }[]; canBeImproved: RetroImprovement[] };

/** One Retro agent call, a failed one included, with what it spent. */
export type RetroCall = { model: string; effort: Effort; tokensIn: number; tokensOut: number; costUsd: number; ranAt: Date };

/** A Retro queued for a PBI and not yet recorded: when it is next due, and how many calls it has made so far. */
export type RetroWaiting = { dueAt: Date; tries: number };

export type RetroDeps = {
  pool: pg.Pool;
  /** The board each close sets the PBI's status on, to its final stage's name. */
  board: BacklogAdapter;
  /** The Retro agent, runAgent in the worker. */
  agent: (a: AgentArgs) => Promise<AgentResult>;
  /** The model each Retro call runs on. The effort is the effort setting as it is when the call runs (PBI 319). */
  model: string;
  now: () => Date;
  /** The records of the item's run the Retro is given to cite. */
  records: (itemId: string) => Promise<RetroRecord[]>;
};

/**
 * Closes the item as Done or Not Done: stores its final stage, sets its board status, queues its Retro, and closes a
 * split parent whose children have all closed, as Done, Not Done or Partially Done, with no Retro of its own. Handling
 * the same close a second time changes nothing and queues no second Retro.
 */
export async function closeItem(_d: RetroDeps, _itemId: string, _final: "Done" | "Not Done"): Promise<void> {}

/** Runs every queued Retro due at `now()`. A failed or unreadable call or a usage limit leaves it queued for later. */
export async function runDueRetros(_d: RetroDeps): Promise<void> {}

/** The item's final stage, or null while it is open. */
export async function finalStageOf(_c: pg.Pool | pg.PoolClient, _itemId: string): Promise<FinalStage | null> {
  return null;
}

/** The Retros recorded for the item, oldest first. */
export async function retrosOf(_c: pg.Pool | pg.PoolClient, _itemId: string): Promise<Retro[]> {
  return [];
}

/** The item's Retro calls, oldest first. */
export async function retroCalls(_c: pg.Pool | pg.PoolClient, _itemId: string): Promise<RetroCall[]> {
  return [];
}

/** The item's queued Retro that isn't recorded yet, or null when it has none. */
export async function retroWaiting(_c: pg.Pool | pg.PoolClient, _itemId: string): Promise<RetroWaiting | null> {
  return null;
}

/** The Retro agent's prompt for the item: its title, each record by stage and name, and the reply shape asked for. */
export function retroPrompt(_title: string, _records: RetroRecord[]): string {
  return "";
}

/** The Retro in the agent's reply, or null when the reply isn't one. */
export function parseRetro(_text: string): Retro | null {
  return null;
}
