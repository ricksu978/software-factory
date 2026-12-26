-- #1137: a re-run the worker asks for itself, on the head of an InReview item's PR or on a merge check, records each
-- re-run check's first run: its URL and the tests its log named. Once the re-run has settled, each check that passed
-- has its first run's tests filed as flaky-test issues, and `flaky_filed_at` records that, so a later poll or webhook
-- delivery files nothing twice. A re-run a cell asks for through POST /rerun-checks leaves `first_runs` null, since
-- the cell files its own (#1065). `flaky_failed_at` is when a filing first failed for GitHub's sake, so the poller tries it
-- again for a day, even once the item has merged or gone back.
alter table ci_rerun add column first_runs jsonb, add column flaky_filed_at timestamptz, add column flaky_failed_at timestamptz;
