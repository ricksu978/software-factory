-- #820: a Red attempt's red evidence, as its /stage report gave it: the report path the real run of bdd.run wrote during
-- the attempt, and each scenario Red expects with its verdict from that report, `not run` for one with none, as
-- { report, scenarios: [{ name, verdict }] }. Null for any other stage's attempt.
alter table stage_run add column red_evidence jsonb;
