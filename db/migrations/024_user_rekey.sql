-- The way out for a user known only by a provider (redesign step 9, PBI 282). Migration 025 refuses to drop provider
-- while such a user remains, and before step 9 Azure's owners were seeded with seed-owner provider=google|microsoft.
-- `seed-owner issuer=<url> subject=<id> replaces=<provider>:<subject>` calls this before 025 runs, in its own
-- committed transaction, so each run gives one such user an issuer and subject in place, and every reference to it
-- stays. Migration 025 drops the function with provider.
create function factory_rekey_user(old text, new_issuer text, new_subject text) returns void language plpgsql as $$
declare
  n int;
begin
  update "user" set issuer = new_issuer, subject = new_subject, provider = null
    where issuer is null and provider || ':' || subject = old;
  get diagnostics n = row_count;
  if n = 0 then
    raise exception 'replaces=% names no user known only by a provider', old;
  end if;
end $$;
