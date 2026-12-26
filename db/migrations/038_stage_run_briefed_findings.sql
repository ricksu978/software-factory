-- #1292: the findings an attempt's brief held, as the cell reported them when the attempt started, such as the failed
-- CI checks Green was sent to fix or the lint failure of its last attempt. The stall check hands them to the attempt's
-- retry after its own message, so a stall doesn't lose what the stalled attempt was working on. Null when the brief
-- held none, and for an attempt started before this column existed.
alter table stage_run add column briefed_findings jsonb;
