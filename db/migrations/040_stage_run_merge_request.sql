-- #840: the feature change request a merge of the base made, { head, lockSha, files }, recorded on the `merge` attempt
-- before the merge is pushed, with the commit the push puts on the branch. The next claim's context hands it back when
-- the claim ended before the request went out. Null once a request is sent, and for every attempt that made none.
alter table stage_run add column merge_request jsonb;
