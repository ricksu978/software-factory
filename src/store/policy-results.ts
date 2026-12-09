import type pg from "pg";

/** One row of an item's "Policy results": the file it's from, the policy's source, the criterion and its verdict. */
export type PolicyRow = { file: string; source: string; criterion: string; status: string; reason: string | null };

/**
 * The policy results an item's page shows (PBI 339). Each policy line, numbered from 1, shows the newest result it has.
 * A line past the last one the file's newest line-judging check gave has left the file, so it shows nothing (PBI 478).
 * A check that judged no line, such as one that only raised a flag, leaves that bound where the check before it set it.
 * Index 0 holds the verdicts the engine gives itself, such as a readiness flag or an unknown repo, and a check can give
 * several or none. Those show only from the file's newest check, so a newer check that gives none clears them all.
 * A check's rows share one `at`, since each check writes them in one transaction.
 */
export async function itemPolicies(pool: pg.Pool, itemId: string): Promise<PolicyRow[]> {
  return (await pool.query<PolicyRow>(
    `select file, source, criterion, status, reason from (
       (select distinct on (file, criterion_index) file, source, criterion_index, criterion, status, reason from policy_result p
        where item_id = $1 and criterion_index <> 0
          and criterion_index <= (select max(criterion_index) from policy_result q where q.item_id = $1 and q.file = p.file
            and q.at = (select max(at) from policy_result l where l.item_id = $1 and l.file = p.file and l.criterion_index <> 0))
        order by file, criterion_index, at desc)
       union all
       (select file, source, criterion_index, criterion, status, reason from policy_result p
        where item_id = $1 and criterion_index = 0
          and at = (select max(at) from policy_result q where q.item_id = $1 and q.file = p.file))
     ) r order by file, criterion_index, criterion, reason`, [itemId],
  )).rows;
}
