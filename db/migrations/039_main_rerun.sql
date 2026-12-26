-- #1019: each check the factory re-ran on a merge commit on main before recording a break, once at most per check and
-- commit, so a later read, or a restarted control plane, never re-runs it again. `first_url` and `tests` are the failed
-- first run's URL and the tests its log named, kept because the re-run replaces both on GitHub. `flaky_filed_at` is set
-- once the tests are filed as flaky after the re-run passed. `settled_at` is set when the merge is charged with the check
-- not passed on its re-run, so a later pass, as when a person re-runs CI, never files its tests as flaky.
create table main_rerun (
  repo_id uuid not null references repo(id) on delete cascade,
  merge_sha text not null,
  check_name text not null,
  first_url text not null default '',
  tests jsonb not null default '[]',
  requested_at timestamptz not null,
  flaky_filed_at timestamptz,
  settled_at timestamptz,
  -- The host refused, or failed, to re-run the check, so its first run stands as it failed.
  refused boolean not null default false,
  primary key (repo_id, merge_sha, check_name)
);
