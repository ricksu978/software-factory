-- PBI 520: how many items the source's last board read held. A read holding fewer than 90% of them ends the poll with
-- an error before anything is withdrawn or closed. Null until a poll first reads a board that hands back every item.
alter table backlog_source add column board_count int;
