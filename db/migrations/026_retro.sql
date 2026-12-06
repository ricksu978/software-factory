-- PBI 451: a Retro runs after each PBI closes. The item keeps the final stage it closed at, null while it is open. A
-- retro row is queued with the close, in the same transaction, and a sweep runs it later: due_at is when it is next
-- tried, tries counts its calls, and body holds the Retro once a call's reply could be read. A retro_call row records
-- each Retro agent call, a failed one included, with what it spent, as readiness_check does for the gate (PBI 132).
alter table item add column final_stage text check (final_stage in ('Done', 'Not Done', 'Partially Done'));
-- An item already Done closed as Done before final stages were kept, with no Retro queued for it.
update item set final_stage = 'Done' where state = 'Done';

create table retro (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references item (id) on delete cascade,
  queued_at timestamptz not null,
  due_at timestamptz not null,
  tries int not null default 0,
  body jsonb,
  recorded_at timestamptz
);
create index retro_due on retro (due_at) where recorded_at is null;
create unique index retro_one_waiting on retro (item_id) where recorded_at is null;

create table retro_call (
  id uuid primary key default gen_random_uuid(),
  retro_id uuid not null references retro (id) on delete cascade,
  item_id uuid not null references item (id) on delete cascade,
  outcome text not null check (outcome in ('recorded', 'unreadable', 'failed', 'limited')),
  model text not null,
  effort text not null,
  tokens_in int not null,
  tokens_out int not null,
  cost_usd numeric not null,
  ran_at timestamptz not null
);
create index retro_call_item on retro_call (item_id, ran_at);

grant select, insert, update on retro to factory_app;
grant select, insert on retro_call to factory_app;
