// PBI 439: the owner accepts the rewrite the factory proposed for a NotReady item. Today's dashboard
// (src/http/routes.ts) and the orchestrator API (src/api/main.ts) both accept one through here.
import type pg from "pg";
import { withTx } from "../store/db.ts";
import { acceptRewrite } from "../store/rewrites.ts";

/** What accepting a proposed rewrite needs from the board, and how the item is checked again after. */
export type RewriteDeps = {
  /** Reads the item's issue body as it is now, or null when the issue isn't on the board. */
  readBody(externalId: string): Promise<string | null>;
  /** Writes the accepted text over the item's issue body, as the factory. */
  editBody(externalId: string, body: string): Promise<void>;
  /** Runs the readiness check on the item again, without waiting for the poller. */
  recheck(itemId: string): Promise<void>;
};

export type RewriteAccepted =
  | { outcome: "accepted" }
  | { outcome: "refused"; status: 404 | 409; text: string };

/**
 * In one transaction the proposal is accepted, with the owner's approval of a rules section it adds or changes and
 * the outbox row the worker posts the acceptance's comment from, retrying it until it's posted, and the issue's body
 * is edited to it, so a failed edit accepts nothing. An edit that lands under a transaction that then fails to commit
 * leaves the proposal standing with the issue reading its body: the poller neither withdraws it, nor moves the item
 * out of NotReady, nor asks for a rewrite of that text, so the owner's retry accepts it without editing again. Then
 * the readiness check runs at once.
 */
export async function acceptProposedRewrite(
  pool: pg.Pool, rw: RewriteDeps, a: { itemId: string; rewriteId: string; userId: string; login?: string; at: Date },
): Promise<RewriteAccepted> {
  const item = (await pool.query<{ external_id: string }>("select external_id from item where id = $1", [a.itemId])).rows[0];
  if (!item) return { outcome: "refused", status: 404, text: "No such item." };
  const issueBody = await rw.readBody(item.external_id);
  if (issueBody === null) return { outcome: "refused", status: 404, text: "The item's issue isn't on the board." };
  const out = await withTx(pool, async (c) => {
    const r = await acceptRewrite(c, { itemId: a.itemId, rewriteId: a.rewriteId, userId: a.userId, login: a.login, at: a.at, issueBody });
    if (r.outcome === "accepted" && r.edit) await rw.editBody(item.external_id, r.rewrite.body);
    return r;
  });
  if (out.outcome === "unknown") return { outcome: "refused", status: 404, text: "No such proposed rewrite." };
  if (out.outcome === "withdrawn") return { outcome: "refused", status: 409, text: "That proposed rewrite was withdrawn by an edit to the item." };
  if (out.outcome === "edited") return { outcome: "refused", status: 409, text: "The item was edited since the rewrite was proposed, so the proposal is withdrawn." };
  if (out.outcome === "accepted_already") return { outcome: "refused", status: 409, text: "That proposed rewrite was accepted already." };
  if (out.outcome === "not_waiting") return { outcome: "refused", status: 409, text: "That item isn't waiting in NotReady, so it takes no rewrite." };
  await rw.recheck(a.itemId);
  return { outcome: "accepted" };
}
