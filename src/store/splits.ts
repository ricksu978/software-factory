// The split the factory files for an item (PBI 144), kept before any child is filed so a restart finishes the same one,
// and the children it filed, read back to tell when a Split parent is done (PBI 226).
import type pg from "pg";
import type { ChildIssue } from "../gate/file-split.ts";
import type { SplitChild } from "../gate/split.ts";
import type { ItemState } from "../core/states.ts";
import type { DoneChild } from "../gate/split-done.ts";
import type { FinalStage } from "../core/final-stage.ts";
import type { CloseReason } from "../adapters/types.ts";

/** The split kept for the item's text, or null when none is. */
export async function keptSplit(c: pg.Pool | pg.PoolClient, itemId: string, textHash: string): Promise<SplitChild[] | null> {
  const r = await c.query<{ children: SplitChild[] }>("select children from item_split where item_id = $1 and text_hash = $2", [itemId, textHash]);
  return r.rows[0]?.children ?? null;
}

/**
 * Keeps `children` as the item's split for this text, unless one is kept already, and returns the kept split. A split
 * once kept is never replaced, so every filing of this text, before and after a restart, files the same children.
 */
export async function keepSplit(c: pg.Pool | pg.PoolClient, itemId: string, textHash: string, children: SplitChild[]): Promise<SplitChild[]> {
  await c.query("insert into item_split (item_id, text_hash, children) values ($1, $2, $3) on conflict do nothing",
    [itemId, textHash, JSON.stringify(children)]);
  return (await keptSplit(c, itemId, textHash))!;
}

/** A child a parent's split filed, with the state the factory holds it in, or null while it isn't in the factory. */
export type SplitChildView = ChildIssue & { state: ItemState | null };

/** Keeps the issues the parent's split filed, in order (PBI 227). A parent's children are kept once and never replaced. */
export async function keepSplitChildren(c: pg.Pool | pg.PoolClient, parentId: string, children: ChildIssue[]): Promise<void> {
  await c.query(
    `insert into split_child (parent_id, position, external_id, title, url)
     select $1, k.n, k.external_id, k.title, k.url from unnest($2::text[], $3::text[], $4::text[]) with ordinality as k(external_id, title, url, n)
     where not exists (select 1 from split_child where parent_id = $1)
     on conflict do nothing`,
    [parentId, children.map((k) => k.externalId), children.map((k) => k.title), children.map((k) => k.url)],
  );
}

/**
 * Each parent's filed children in the order of the split, by parent id, with each child's state when the factory
 * holds it on the parent's board. A parent with none filed has no entry.
 */
export async function splitChildren(c: pg.Pool | pg.PoolClient, parentIds: string[]): Promise<Map<string, SplitChildView[]>> {
  const out = new Map<string, SplitChildView[]>();
  if (!parentIds.length) return out;
  const r = await c.query<{ parent_id: string; external_id: string; title: string; url: string; state: ItemState | null }>(
    `select sc.parent_id, sc.external_id, sc.title, sc.url, ci.state from split_child sc
     join item p on p.id = sc.parent_id
     left join item ci on ci.source_id = p.source_id and ci.external_id = sc.external_id
     where sc.parent_id = any($1::uuid[]) order by sc.parent_id, sc.position`,
    [parentIds],
  );
  for (const k of r.rows) {
    const list = out.get(k.parent_id) ?? [];
    list.push({ externalId: k.external_id, title: k.title, url: k.url, state: k.state });
    out.set(k.parent_id, list);
  }
  return out;
}

/** Every split kept for the item, newest first, each with the text hash it was kept for (PBI 226). */
export async function keptSplits(c: pg.Pool | pg.PoolClient, itemId: string): Promise<{ textHash: string; children: SplitChild[] }[]> {
  const r = await c.query<{ text_hash: string; children: SplitChild[] }>(
    "select text_hash, children from item_split where item_id = $1 order by created_at desc", [itemId]);
  return r.rows.map((x) => ({ textHash: x.text_hash, children: x.children }));
}

/**
 * The children the factory filed for a Split parent, in filing order, as its move to Split recorded them (PBI 226).
 * Null when that move recorded none, as a parent split before PBI 226 did: the poller then finds them by their split
 * markers (`filedFromMarkers`).
 */
export async function filedChildren(c: pg.Pool | pg.PoolClient, itemId: string): Promise<ChildIssue[] | null> {
  const r = await c.query<{ children: ChildIssue[] | null }>(
    `select payload->'children' as children from event
     where item_id = $1 and kind = 'transition' and payload->>'event' = 'split_filed' order by at desc, id desc limit 1`,
    [itemId],
  );
  const children = r.rows[0]?.children;
  return Array.isArray(children) && children.length > 0 ? children : null;
}

/**
 * Each filed child as a closed child with its final stage and the PR that closed it, or null when any child is still
 * open: one the factory doesn't hold, because it never entered the factory or a person closed it first, counts as open
 * (PBI 226). A child is closed once it has a final stage (PBI 451), or is Done from before final stages were kept. The
 * PR is the child's newest merged one, or else its newest one.
 * PBI 426: with `closedAs`, each child the factory doesn't hold Done has its issue read, and one closed as completed
 * counts as Done, closed by hand, whatever state the factory holds it in. Closed as not planned or a duplicate, or
 * open, it counts as the factory holds it. A child Done in the factory isn't read.
 */
export async function closedChildren(
  c: pg.Pool | pg.PoolClient, sourceId: string, children: ChildIssue[], closedAs?: (child: ChildIssue) => Promise<CloseReason | null>,
): Promise<DoneChild[] | null> {
  const r = await c.query<{ external_id: string; final: FinalStage | null; pr_number: number | null; pr_url: string | null }>(
    `select i.external_id, coalesce(i.final_stage, case when i.state = 'Done' then 'Done' end) as final, r.pr_number, r.pr_url from item i
     left join lateral (
       select pr_number, pr_url from run where item_id = i.id and pr_number is not null
       order by (merge_sha is not null) desc, started_at desc limit 1
     ) r on true
     where i.source_id = $1 and i.external_id = any($2)`,
    [sourceId, children.map((ch) => ch.externalId)],
  );
  const held = new Map(r.rows.map((x) => [x.external_id, x]));
  const closed: DoneChild[] = [];
  for (const ch of children) {
    const x = held.get(ch.externalId);
    if (x?.final !== "Done" && closedAs && (await closedAs(ch)) === "completed") {
      closed.push({ title: ch.title, url: ch.url, prNumber: null, prUrl: null, final: "Done", byHand: true });
      continue;
    }
    if (!x?.final) return null;
    closed.push({ title: ch.title, url: ch.url, prNumber: x.pr_number, prUrl: x.pr_url, final: x.final });
  }
  return closed;
}
