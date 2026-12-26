-- #1322: why a failed Open PR attempt sent the run back to Green for its live evidence, { criterion, sha, section,
-- lookedFor?, answer? }, and the log line Green's reply then named as one the branch prints. The next claim's context
-- hands both back, so Green's and Open PR's briefs hold them in a new cell, and the run is sent back once. evidence_judged is
-- true on an Open PR attempt whose body was checked after Green passed since then, so later briefs let its findings
-- stand. Null for every other attempt.
alter table stage_run add column evidence_back jsonb, add column evidence_line text, add column evidence_judged boolean;
