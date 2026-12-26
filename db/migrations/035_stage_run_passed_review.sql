-- #713: on a self-review attempt whose reviewer answered APPROVED but which didn't pass, as when its push failed, the
-- review it reported: { attempt, sha, scenarioNotes }. The run's next claim hands it to the cell as the context's
-- `passedReview`, so a retry at the same commit reuses it and asks the self-reviewer nothing. Null otherwise.
alter table stage_run add column passed_review jsonb;
