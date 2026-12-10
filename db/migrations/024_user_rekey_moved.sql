-- PBI 489: an event names its human actor only by that user's id, and the event log is append-only. So when migrate
-- folds a user into another and deletes it, it records here which user the deleted one moved onto, and what the
-- activity log, a rule change approval and a feature change decision show names the user it moved onto.
--
-- user_id is a foreign key onto "user" (id), so a later fold of that user moves its row on too, as it moves every
-- other reference. old_id names a user that no longer exists, so it isn't one.
--
-- This sorts after 024_user_rekey.sql and before 025, so seed-owner's replaces= calls the function as replaced here.
create table user_moved (
  old_id uuid primary key,
  user_id uuid not null references "user" (id),
  moved_at timestamptz not null default now()
);
grant select on user_moved to factory_app;

-- 024_user_rekey.sql's function, which now records the fold before it deletes the old user.
--
-- A database that already applied 025 runs this file after it, since migrate applies whatever it hasn't recorded.
-- There 025 dropped both this function and "user".provider, which the function reads, so the function is made only
-- while provider still exists. Such a database gets user_moved alone, as a fresh one has after 025.
do $do$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = current_schema() and table_name = 'user' and column_name = 'provider') then
    return;
  end if;
  execute $fn$
create or replace function factory_rekey_user(old text, new_issuer text, new_subject text) returns void language plpgsql as $$
declare
  src record;
  target uuid;
  fk record;
begin
  select id, email, github_login, role, product_owner into src from "user"
    where issuer is null and provider || ':' || subject = old;
  if not found then
    raise exception 'replaces=% names no user known only by a provider', old;
  end if;
  select id into target from "user" where issuer = new_issuer and subject = new_subject;
  if target is null then
    update "user" set issuer = new_issuer, subject = new_subject, provider = null where id = src.id;
    return;
  end if;
  -- Every foreign key onto "user" (id): signed_off_by, answered_by, created_by, cleared_by, accepted_by, added_by,
  -- and user_moved's user_id.
  for fk in
    select c.conrelid::regclass as tbl, a.attname as col
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.confrelid = '"user"'::regclass and array_length(c.conkey, 1) = 1
  loop
    execute format('update %s set %I = $1 where %I = $2', fk.tbl, fk.col, fk.col) using target, src.id;
  end loop;
  insert into user_moved (old_id, user_id) values (src.id, target);
  -- The old user goes first, since github_login is unique.
  delete from "user" where id = src.id;
  update "user" set email = coalesce(email, src.email), github_login = coalesce(github_login, src.github_login),
    product_owner = product_owner or src.product_owner,
    role = (array['viewer', 'operator', 'owner'])[greatest(array_position(array['viewer', 'operator', 'owner'], role),
      array_position(array['viewer', 'operator', 'owner'], src.role))]
    where id = target;
end $$;
$fn$;
end $do$;
