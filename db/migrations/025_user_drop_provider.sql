-- Redesign step 9 (2026-11-07 design, §08 and §12, PBI 282): a user is known only by issuer and subject.
--
-- Locally, migrate sets factory.owner_issuer and factory.owner_subject for this transaction to the Keycloak realm's
-- test owner. Any dev owner (provider 'dev', from FACTORY_DEV_LOGIN) is folded into that owner here: every reference
-- to the dev owner names the Keycloak owner instead, the Keycloak owner takes the dev owner's GitHub login and is an
-- owner and a product owner, the move is recorded in user_moved (PBI 489), and the dev owner is deleted. All of it,
-- and the drop of provider, is one transaction, so a failure leaves the dev owner as it was.
do $$
declare
  owner_issuer text := nullif(current_setting('factory.owner_issuer', true), '');
  owner_subject text := nullif(current_setting('factory.owner_subject', true), '');
  target uuid;
  dev record;
  login text;
  fk record;
  remaining text;
begin
  if exists (select 1 from "user" where provider = 'dev') then
    if owner_issuer is null or owner_subject is null then
      raise exception 'a dev owner exists, and only migrate run locally knows the Keycloak owner to move it onto: outside a local run, give it an issuer with seed-owner issuer=<url> subject=<id> replaces=dev:<subject>';
    end if;
    insert into "user" (issuer, subject, role, product_owner) values (owner_issuer, owner_subject, 'owner', true)
      on conflict (issuer, subject) do update set role = 'owner', product_owner = true
      returning id into target;
    for dev in select id, github_login from "user" where provider = 'dev' order by added_at desc loop
      -- Every foreign key onto "user" (id): signed_off_by, answered_by, created_by, cleared_by, accepted_by, added_by.
      for fk in
        select c.conrelid::regclass as tbl, a.attname as col
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and c.confrelid = '"user"'::regclass and array_length(c.conkey, 1) = 1
      loop
        execute format('update %s set %I = $1 where %I = $2', fk.tbl, fk.col, fk.col) using target, dev.id;
      end loop;
      login := coalesce(login, dev.github_login);
      -- PBI 489: the events the dev owner made still name its id, so the Keycloak owner's name is shown for them.
      insert into user_moved (old_id, user_id) values (dev.id, target);
      delete from "user" where id = dev.id;
    end loop;
    if login is not null then
      update "user" set github_login = login where id = target;
    end if;
  end if;
  -- seed-owner's replaces= gives each such user an issuer in place (024_user_rekey.sql) and commits before this runs.
  select string_agg(provider || ':' || subject, ', ' order by added_at) into remaining from "user" where issuer is null;
  if remaining is not null then
    raise exception 'users known only by a provider remain (%): give each an issuer with seed-owner issuer=<url> subject=<id> replaces=<provider>:<subject>, which keeps each user''s role', remaining;
  end if;
end $$;

drop function factory_rekey_user(text, text, text);
alter table "user" drop column provider;
alter table "user" alter column issuer set not null;
