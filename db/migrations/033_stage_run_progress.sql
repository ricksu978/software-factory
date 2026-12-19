-- PBI 739: when an attempt last showed progress, as the cell API's clock read it: its `started` report, or the latest
-- transcript upload, which carries the agent's output. A lease renewal isn't progress. The stall check fails an attempt
-- still started once the stall timeout passes after this. An attempt already started when this runs counts from now,
-- so a deploy fails none that was still working.
alter table stage_run add column progress_at timestamptz;
update stage_run set progress_at = now() where status = 'started';
