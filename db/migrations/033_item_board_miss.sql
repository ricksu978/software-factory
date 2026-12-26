-- PBI 583: when a poll whose board read passed the 90% guard first left out the item while its issue stayed open and
-- labelled. A read that holds the item again clears it. Null when no miss is recorded.
alter table item add column board_missed_at timestamptz;
-- PBI 583: the state the poll moved the item to NeedsInput from, once a second read in a row left it out. Set, the
-- item is off the board: the scheduler doesn't claim it, whatever answer its question has, until a read holds it again.
alter table item add column off_board_from text;
