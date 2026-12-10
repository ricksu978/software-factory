@pbi-489
Feature: A human event keeps showing its actor's name after migrate folds or deletes that user
  Since #282, migrate run locally moves the dev owner onto the realm's Keycloak owner and deletes the dev owner.
  seed-owner's replaces= folds a user known only by a provider into a user already seeded with the new issuer, and
  deletes the folded user too. Everything that points at a user by its key is moved onto the user that survives.
  But an event names its human actor only by that user's id. So once the user is gone, the activity log, the item
  page's rule change approval and its feature change decision name an id nobody knows, or no one at all.
  With this item, an event made by a user that migrate folded or deleted shows the name of the user it moved onto.
  The event log is append-only, so the event rows stay exactly as they were.
  Scenarios tagged @db need Postgres, which each test starts for itself.

  Rule: What the dev owner did shows the Keycloak owner's name once migrate has moved the dev owner onto it

    @ac-1 @db
    Scenario: The dev owner's setting change, rule approval and feature change decision show the Keycloak owner's name
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner changed review capacity from "3" to "5"
      And the dev owner approved the rule changes of item "Rules"
      And the dev owner approved the feature change request on item "Totals"
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And no dev owner exists
      And the activity log shows that "octo" changed review capacity from "3" to "5"
      And the item page of item "Rules" says "octo" approved the rule change
      And the feature change request on item "Totals" is recorded as approved by "octo"
      And the user the factory knows as "octo" is the realm's test owner

    @ac-1 @db
    Scenario: The dev owner's request for changes to a feature change shows the Keycloak owner's name
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner asked for changes to the feature change request on item "Totals"
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And the feature change request on item "Totals" is recorded as turned down by "octo"

    @ac-1 @db
    Scenario: Under floating ports, the dev owner's events show the name of the owner from the issuer Keycloak names
      Given a database that migrate set up locally before this change, with the dev login "octo"
      And Keycloak answers on a port other than 7430, and its realm names its issuer on that port
      And the dev owner changed review capacity from "3" to "5"
      And the dev owner approved the rule changes of item "Rules"
      When migrate runs locally with the dev login "octo" and floating ports
      Then it exits 0
      And the activity log shows that "octo" changed review capacity from "3" to "5"
      And the item page of item "Rules" says "octo" approved the rule change

    @ac-1 @db
    Scenario: With two dev owners, what each did shows the Keycloak owner's name
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And an older second dev owner holds the GitHub login "octo-old"
      And the dev owner changed review capacity from "3" to "5"
      And the older dev owner approved the rule changes of item "Rules"
      And the older dev owner approved the feature change request on item "Totals"
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And no dev owner exists
      And the activity log shows that "octo" changed review capacity from "3" to "5"
      And the item page of item "Rules" says "octo" approved the rule change
      And the feature change request on item "Totals" is recorded as approved by "octo"

  Rule: What a folded provider-only user did shows the name of the user it was folded into

    @ac-2 @db
    Scenario: The folded user's events show the surviving user's own name
      Given a database that migrate set up before this change
      And a user known only by provider "google" and subject "g-1" holds the GitHub login "ann"
      And a user seeded with issuer "https://id.example.com/realms/factory" and subject "ann" holds the GitHub login "lee"
      And the provider-only user "g-1" changed review capacity from "3" to "5"
      And the provider-only user "g-1" approved the rule changes of item "Rules"
      And the provider-only user "g-1" approved the feature change request on item "Totals"
      When the migrate job runs seed-owner with "issuer=https://id.example.com/realms/factory subject=ann replaces=google:g-1"
      Then it exits 0
      And no user "g-1" exists
      And the activity log shows that "lee" changed review capacity from "3" to "5"
      And the item page of item "Rules" says "lee" approved the rule change
      And the feature change request on item "Totals" is recorded as approved by "lee"

    @ac-2 @db
    Scenario: When the surviving user takes the folded user's GitHub login, the folded user's events show that login
      Given a database that migrate set up before this change
      And a user known only by provider "google" and subject "g-1" holds the GitHub login "ann"
      And a user seeded with issuer "https://id.example.com/realms/factory" and subject "ann" has no GitHub login
      And the provider-only user "g-1" changed review capacity from "3" to "5"
      And the provider-only user "g-1" approved the rule changes of item "Rules"
      And the provider-only user "g-1" asked for changes to the feature change request on item "Totals"
      When the migrate job runs seed-owner with "issuer=https://id.example.com/realms/factory subject=ann replaces=google:g-1"
      Then it exits 0
      And the user seeded with subject "ann" holds the GitHub login "ann"
      And the activity log shows that "ann" changed review capacity from "3" to "5"
      And the item page of item "Rules" says "ann" approved the rule change
      And the feature change request on item "Totals" is recorded as turned down by "ann"

    @ac-2 @db
    Scenario: A surviving user with no GitHub login is named on the item page by the email it took from the folded user
      Given a database that migrate set up before this change
      And a user known only by provider "microsoft" and subject "m-1" has the email "ann@example.com" and no GitHub login
      And a user seeded with issuer "https://id.example.com/realms/factory" and subject "ann" has no email and no GitHub login
      And the provider-only user "m-1" approved the rule changes of item "Rules"
      And the provider-only user "m-1" approved the feature change request on item "Totals"
      When the migrate job runs seed-owner with "issuer=https://id.example.com/realms/factory subject=ann replaces=microsoft:m-1"
      Then it exits 0
      And no user "m-1" exists
      And the item page of item "Rules" says "ann@example.com" approved the rule change
      And the feature change request on item "Totals" is recorded as approved by "ann@example.com"

  Rule: Migrate leaves the event log as it was, since events are never rewritten

    @ac-3 @regression @db
    Scenario: Moving the dev owner onto the Keycloak owner changes no event row
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner changed review capacity from "3" to "5"
      And the dev owner approved the rule changes of item "Rules"
      And the dev owner approved the feature change request on item "Totals"
      And I note every event row
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And every event row is exactly as noted, and no event row was added or removed

    @ac-3 @regression @db
    Scenario: Folding a provider-only user into another user changes no event row
      Given a database that migrate set up before this change
      And a user known only by provider "google" and subject "g-1" holds the GitHub login "ann"
      And a user seeded with issuer "https://id.example.com/realms/factory" and subject "ann" holds the GitHub login "lee"
      And the provider-only user "g-1" changed review capacity from "3" to "5"
      And the provider-only user "g-1" approved the rule changes of item "Rules"
      And I note every event row
      When the migrate job runs seed-owner with "issuer=https://id.example.com/realms/factory subject=ann replaces=google:g-1"
      Then it exits 0
      And every event row is exactly as noted, and no event row was added or removed

    @ac-3 @regression @db
    Scenario: When migrate fails moving the dev owner, no event row changes
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner changed review capacity from "3" to "5"
      And deleting the dev owner will fail
      And I note every event row
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits with an error
      And every event row is exactly as noted, and no event row was added or removed
