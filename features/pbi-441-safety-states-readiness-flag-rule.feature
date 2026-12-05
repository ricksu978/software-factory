@pbi-441
Feature: Spec §9 states the readiness flag rule as §6 does
  PBI 433 changed what the readiness check flags. Spec §6 now says the check flags item text that asks for
  credentials, CI changes or access outside the repo that building the item needs. A feature the item builds that
  handles credentials or other repos once it runs isn't flagged, as long as the item's tests use stand-ins.
  Spec §9, Safety, still says the old rule in its "Untrusted item text" bullet: the readiness gate flags items that
  ask for credentials, CI changes or access outside the repo, whatever building the item needs.
  With this item, §9 says the rule as §6 does, and either says the stand-in rule or points to §6 for it.
  "The spec" is docs/superpowers/specs/2026-11-05-software-factory-design.html. The scenarios read the repo's own
  files and run the repo's own prose lint, so cells and CI run them all.

  Rule: §9's Safety bullet says the readiness gate flags only what building the item needs

    @ac-1
    Scenario: The Safety bullet says the gate flags credentials, CI changes or outside access that building the item needs
      When the owner reads the "Untrusted item text" bullet of the spec's §9, Safety
      Then the bullet says the readiness gate flags credentials, CI changes or access outside the repo that building the item needs

    @ac-1
    Scenario: The Safety bullet no longer says the gate flags every item that asks for credentials, CI changes or outside access
      When the owner reads the "Untrusted item text" bullet of the spec's §9, Safety
      Then the bullet doesn't say the readiness gate flags items that ask for credentials, CI changes or access outside the repo without saying it means what building the item needs

    @ac-1
    Scenario: §9 and §6 state the same flag rule
      When the owner reads the readiness flag rule in the spec's §9, Safety, and in the spec's §6, SOP
      Then both say the readiness check flags credentials, CI changes or access outside the repo only when building the item needs them

  Rule: §9 says a feature that handles credentials or other repos once it runs isn't flagged when tests use stand-ins, or points to §6 for it

    @ac-2
    Scenario: §9 states the stand-in rule or points to §6 for it
      When the owner reads the spec's §9, Safety
      Then §9 either says a feature the item builds that handles credentials or other repos once it runs isn't flagged when the item's tests use stand-ins, or points to §6 for that rule

  Rule: The spec still passes the prose lint

    @ac-3 @regression
    Scenario: The prose lint passes on the spec
      When I run "node scripts/prose-lint.mjs" on the spec
      Then the lint passes with no findings
