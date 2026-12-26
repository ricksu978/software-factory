-- #725: the PR head a Queued item waiting for address was last seen at, and when its wait on that head began, so the
-- repo's pending-CI limit counts from when the item began waiting on the current head, not from the transition that
-- queued it. `queued_at` is that transition's time: a row with another one is a past wait's, and the next read starts
-- the wait afresh. A head that moves restarts the wait from when the scheduler saw it move.
create table head_wait (
  item_id uuid primary key references item (id) on delete cascade,
  queued_at timestamptz not null,
  sha text not null,
  since timestamptz not null
);
