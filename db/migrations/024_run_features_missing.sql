-- PBI 440: a Failed item whose PR merged goes back to Accepted when a person re-queues it, and waits on main. It's Done
-- once CI passes on a main commit that contains its merge and still holds every feature file its run added or changed.
-- When CI passes on such a commit and some of those files are gone from it, as when the change was reverted, the run
-- records the missing ones here, so the item page can say so. Null when none is known to be missing.
alter table run add column features_missing text[];
