import type pg from "pg";

export type Actor = { actor: "agent" | "human" | "system"; actorId: string };

/**
 * Joins "user" as `u` onto the human actor of the event `e`, which names that user by its id. A user migrate folded into
 * another and deleted is followed, through user_moved, to the user it moved onto (PBI 489), since events are never
 * rewritten. `on` narrows which events are joined.
 */
export function actorJoin(on = "true"): string {
  return `left join user_moved moved on moved.old_id::text = e.actor_id
    left join "user" u on ${on} and u.id::text = coalesce(moved.user_id::text, e.actor_id)`;
}

/**
 * Appends one row to the append-only event log, wakes LISTEN factory_events listeners, and returns the event's id. `at`
 * is when it happened, clock_timestamp() when left out as the column's default, so events in one transaction keep
 * their order. The scheduler passes its own clock for what it times by.
 */
export async function appendEvent(c: pg.ClientBase, e: Actor & { itemId: string | null; kind: string; payload: unknown; at?: Date }): Promise<string> {
  const r = await c.query<{ id: string }>(
    "insert into event (actor, actor_id, item_id, kind, payload, at) values ($1, $2, $3, $4, $5, coalesce($6, clock_timestamp())) returning id",
    [e.actor, e.actorId, e.itemId, e.kind, JSON.stringify(e.payload ?? {}), e.at ?? null],
  );
  await c.query("select pg_notify('factory_events', $1)", [JSON.stringify({ id: r.rows[0].id, itemId: e.itemId, kind: e.kind })]);
  return r.rows[0].id;
}
