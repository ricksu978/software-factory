-- PBI 549: how many times in a row the run's cell died at one stage, its lease running out, and that stage. A passed
-- or failed attempt sets the count back to 0. The third death in a row at one stage sends the item to Failed.
alter table run add column cell_deaths integer not null default 0;
alter table run add column cell_death_stage text;
