-- The way out for a user known only by a provider (redesign step 9, PBI 282). Migration 025 refuses to drop provider
-- while such a user remains, and before step 9 Azure's owners were seeded with seed-owner provider=google|microsoft.
-- `seed-owner issuer=<url> subject=<id> replaces=<provider>:<subject>` calls this before 025 runs, in its own
-- committed transaction, so each run gives one such user an issuer and subject, and every reference to it stays.
--
-- Since step 5, seed-owner issuer= may already have seeded a user with the new issuer and subject beside the old one.
-- Then the old user is folded into that user, as 025 folds the dev owner: every reference to the old user names the
-- existing one instead, the existing one takes the old one's email and GitHub login where it has none, keeps the
-- higher of the two roles and is a product owner if either was, and the old user is deleted. Otherwise the old user takes the issuer and subject in place. Migration 025 drops the function
-- with provider.
create function factory_rekey_user(old text, new_issuer text, new_subject text) returns void language plpgsql as $$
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
  -- Every foreign key onto "user" (id): signed_off_by, answered_by, created_by, cleared_by, accepted_by, added_by.
  for fk in
    select c.conrelid::regclass as tbl, a.attname as col
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.confrelid = '"user"'::regclass and array_length(c.conkey, 1) = 1
  loop
    execute format('update %s set %I = $1 where %I = $2', fk.tbl, fk.col, fk.col) using target, src.id;
  end loop;
  -- The old user goes first, since github_login is unique.
  delete from "user" where id = src.id;
  update "user" set email = coalesce(email, src.email), github_login = coalesce(github_login, src.github_login),
    product_owner = product_owner or src.product_owner,
    role = (array['viewer', 'operator', 'owner'])[greatest(array_position(array['viewer', 'operator', 'owner'], role),
      array_position(array['viewer', 'operator', 'owner'], src.role))]
    where id = target;
end $$;
