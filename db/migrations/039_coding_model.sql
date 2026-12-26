-- #1404: the coding model every coding call names, a runtime setting beside the effort. Null while no operator has set
-- one, and then the factory uses the SOP's `models.coding`. A cell reads it once, as it starts.
alter table wip_policy add column coding_model text;
