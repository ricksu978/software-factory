// #1404: the coding model every coding call names. It's a runtime setting on the Configuration page, beside the effort,
// kept on the one wip_policy row's `coding_model` column. While none is set, the factory uses the SOP's `models.coding`.
// A cell reads it once, when it starts; the control plane's split, rewrite and Retro calls read it each time they run.
import type pg from "pg";

/** The message a value that isn't a model ID is turned down with. */
export const MODEL_ID_RULE = "A model ID starts with claude- and holds only lowercase letters, digits and hyphens.";

/** True for a model ID: "claude-" and then only lowercase letters, digits and hyphens. */
export const isModelId = (v: unknown): v is string => typeof v === "string" && /^claude-[a-z0-9-]+$/.test(v);

/** The coding model set now, or null while none is set and the SOP's `models.coding` is the one in use. */
export async function currentCodingModel(c: pg.Pool | pg.PoolClient): Promise<string | null> {
  const v = (await c.query<{ coding_model: string | null }>("select coding_model from wip_policy limit 1")).rows[0]?.coding_model ?? null;
  return v === null || v === "" ? null : v;
}

/** The coding model in use: the one set, or the SOP's `models.coding` while none is set. */
export const codingModelInUse = (set: string | null | undefined, sop: { models: { coding: string } }): string => set || sop.models.coding;

/** The SOP with the coding model in use as its `models.coding`, so every call that names the SOP's coding model names it. */
export function withCodingModel<S extends { models: { coding: string } }>(sop: S, set: string | null | undefined): S {
  return set ? { ...sop, models: { ...sop.models, coding: set } } : sop;
}
