-- #756: why a failed attempt failed, as its failed /stage report gave it: the agent's last message when it said it
-- failed, the exit code when its process died first, the time limit when it timed out, or the error the engine hit.
-- A failed attempt's is never empty: with none of those, it is "unknown: no message captured". Null for an attempt
-- that didn't fail.
alter table stage_run add column failure_reason text;
