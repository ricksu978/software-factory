-- PBI 735: the slot loan an item's claim took. A claim into the slot kept for a PR item waiting on CI records that PR
-- item as `lent_by`, with the lease generation of that claim, so the loan ends with the claim. The scheduler sets
-- `loan_recalled` once CI on the lender's PR finishes and no slot is free, and the cell then hands back its claim at
-- its next stage boundary.
alter table item
  add column lent_by uuid references item(id) on delete set null,
  add column lent_generation int,
  add column loan_recalled boolean not null default false;
