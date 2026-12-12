// PBI 735: the slot loans. A claim into the slot kept for a PR item waiting on CI records that PR item as its lender
// (claimNext's `lentBy`), for that claim alone: the loan is the item's while its lease generation is the claim's.
import type pg from "pg";

/** The loan the item's current claim holds: its lender, and whether the scheduler recalled it. Null without one. */
export async function loanOf(c: pg.Pool | pg.PoolClient, itemId: string): Promise<{ lender: string; recalled: boolean } | null> {
  const r = await c.query<{ lender: string; recalled: boolean }>(
    `select lent_by as lender, loan_recalled as recalled from item
     where id = $1 and state = 'InProgress' and lent_by is not null and lent_generation = lease_generation`,
    [itemId],
  );
  return r.rows[0] ?? null;
}

/** Every loan not recalled whose lender isn't running, so it may still want its slot back, in the order they were taken. */
export async function openLoans(c: pg.Pool | pg.PoolClient): Promise<{ borrower: string; lender: string }[]> {
  return (await c.query<{ borrower: string; lender: string }>(
    `select b.id as borrower, b.lent_by as lender from item b join item l on l.id = b.lent_by
     where b.state = 'InProgress' and b.lent_generation = b.lease_generation and not b.loan_recalled and l.state <> 'InProgress'
     order by b.lent_generation, b.id`,
  )).rows;
}

/** Recalls the loan the borrower's current claim holds, so its cell hands back its claim at its next stage boundary. */
export async function recallLoan(c: pg.Pool | pg.PoolClient, borrower: string): Promise<void> {
  await c.query("update item set loan_recalled = true where id = $1 and state = 'InProgress' and lent_generation = lease_generation", [borrower]);
}
