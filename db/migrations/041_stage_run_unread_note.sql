-- PBI 840: the findings an Open PR attempt's `started` report says wait for the PR review after it, such as the owner's
-- note on a turned-down feature change request. No agent has read them, so the next claim's context hands them on while
-- this is the run's last attempt, however it ended. Null when none wait.
alter table stage_run add column unread_note jsonb;
