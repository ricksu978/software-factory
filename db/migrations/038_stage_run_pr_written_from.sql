-- #1202: what an attempt that wrote the PR's description wrote it from, { summary, tier, reasons, selfReviewRounds,
-- scenarios }. The next claim's context hands back the newest, so address can write the PR addresser's new summary above
-- the factory's own parts, and a passing PR review can tell a person's edit to the summary from the factory's. Null for
-- every attempt that wrote no description.
alter table stage_run add column pr_written_from jsonb;
