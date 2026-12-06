-- PBI 452: a recorded Retro's improvements are filed as retro PBIs, or as comments on an open one that covers the
-- problem. filed_at is when every improvement of the Retro was handled, null until then. filing_due_at is when a
-- filing that a repo refused or that failed is next tried, and filing_tries counts the sweeps that tried it.
-- filing_given_up_at is set once MAX_TRIES sweeps have failed, and a Retro given up on isn't tried again. A
-- retro_filing row records each improvement handled, by its place in the Retro's list, with the repo and the issue it
-- filed or commented on, so a Retro handled again or tried again files and comments on each improvement once.
alter table retro add column filed_at timestamptz;
alter table retro add column filing_due_at timestamptz;
alter table retro add column filing_tries int not null default 0;
alter table retro add column filing_given_up_at timestamptz;
-- A Retro recorded before this was written down without saying whether each improvement is about process or code,
-- so there is nowhere to file it.
update retro set filed_at = recorded_at where recorded_at is not null;
create index retro_filing_due on retro (coalesce(filing_due_at, recorded_at)) where recorded_at is not null and filed_at is null and filing_given_up_at is null;

create table retro_filing (
  retro_id uuid not null references retro (id) on delete cascade,
  improvement int not null,
  repo text not null,
  action text not null check (action in ('filed', 'commented')),
  issue_number int not null,
  done_at timestamptz not null,
  primary key (retro_id, improvement)
);

grant select, insert on retro_filing to factory_app;
