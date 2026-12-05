-- PBI 451: a Retro whose calls kept failing or couldn't be read is given up after a set number of them, so it stops
-- spending a call a day. given_up_at is when, and a given-up Retro is never due again and no longer waits: the item's
-- next close, after a reopen, queues a new one.
alter table retro add column given_up_at timestamptz;
drop index retro_due;
create index retro_due on retro (due_at) where recorded_at is null and given_up_at is null;
drop index retro_one_waiting;
create unique index retro_one_waiting on retro (item_id) where recorded_at is null and given_up_at is null;
