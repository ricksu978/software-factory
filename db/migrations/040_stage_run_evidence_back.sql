-- #1322: why a failed Open PR attempt sent the run back to Green for its live evidence, { criterion, sha, section,
-- lookedFor?, answer? }, and the log line Green's reply then named as one the branch prints. The next claim's context
-- hands both back, so Green's and Open PR's briefs hold them in a new cell, and the run is sent back once. Null for every
-- other attempt.
alter table stage_run add column evidence_back jsonb, add column evidence_line text;
