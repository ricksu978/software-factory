-- PBI 474: whether a Failed item's issue was closed when a poll last read it. Floor's "Failed" list and its "Failed on
-- main" rows under "Waiting on you" leave such an item out, and the poll that reads the issue reopened puts it back.
alter table item add column issue_closed boolean not null default false;
