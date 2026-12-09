-- PBI 680: Green's gate run on an attempt that passed, as its passed report gave it: {"sha": "...", "commands": ["...",
-- "...", "..."], "passed": 12, "failed": 0}, the commit, bdd.run, commands.test and commands.lint, and the scenarios
-- the run passed and failed. A later claim's context hands each back as `gateRuns`, so a self-review claim after a
-- hand-back can tell its reviewer where the full suite passed. Null for every other attempt.
alter table stage_run add column gate_run jsonb;
