@pbi-485
Feature: Migrate run locally makes the Keycloak test owner a product owner, so the owner can sign off
  Under `aspire run`, people sign in to the dashboard through the local Keycloak realm, and migrate seeds the
  realm's test owner as the factory's owner. Only a product owner can sign off scenarios. Until now, migrate
  made the test owner a product owner only when a dev login was set. Without one, the test owner was an owner
  but no product owner, so nobody signed in to a local factory could sign off.
  Now migrate run locally always makes the realm's test owner a product owner, with or without a dev login.
  A published factory has no test owner. Its migrate job still makes no one a product owner unless seed-owner
  is told to.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.

  Rule: Migrate run locally makes the realm's test owner a product owner, with or without a dev login

    @ac-1 @db
    Scenario: With no dev login, migrate makes the realm's test owner a product owner
      Given no Keycloak is answering
      When migrate runs locally with no dev login and pinned ports
      Then it exits 0
      And the realm's test owner is an owner and a product owner
      And the realm's test owner has no GitHub login

    @ac-1 @db
    Scenario: A test owner seeded earlier without product owner becomes one on the next run
      Given migrate has run locally with no dev login and pinned ports
      And the realm's test owner is an owner but not a product owner
      When migrate runs locally with no dev login and pinned ports
      Then it exits 0
      And exactly one user from the issuer "http://localhost:7430/realms/factory" exists
      And the realm's test owner is an owner and a product owner

    @ac-1 @db
    Scenario: Under floating ports with no dev login, the test owner on Keycloak's issuer is a product owner
      Given Keycloak answers on a port other than 7430, and its realm names its issuer on that port
      When migrate runs locally with no dev login and floating ports
      Then it exits 0
      And the realm's test owner from the issuer Keycloak named is an owner and a product owner

  Rule: The test owner, signed in to the dashboard, can sign off scenarios

    @ac-2 @db
    Scenario: The test owner approves a scenario sign-off on the dashboard, and it applies
      Given migrate has run locally with no dev login and pinned ports
      And an item waits for sign-off on scenarios at "abc123"
      And the realm's test owner is signed in to the dashboard
      When the realm's test owner approves the sign-off with the dashboard button
      Then the approval is accepted
      And the item is ready to resume at "red"
      And its scenarios are locked at "abc123"
      And its sign-off question is answered "approve"

    @ac-2 @db
    Scenario: The test owner's approval applies after a run that had left it no product owner
      Given migrate has run locally with no dev login and pinned ports
      And the realm's test owner is an owner but not a product owner
      And migrate has run locally with no dev login and pinned ports again
      And an item waits for sign-off on scenarios at "abc123"
      And the realm's test owner is signed in to the dashboard
      When the realm's test owner approves the sign-off with the dashboard button
      Then the approval is accepted
      And the item is ready to resume at "red"
      And its scenarios are locked at "abc123"

  Rule: A published factory's migrate makes no one a product owner it didn't make before

    @ac-3 @db @regression
    Scenario: Migrate run as published seeds no test owner and makes no one a product owner
      Given a database where the owner "kc-1" is an owner but not a product owner
      When migrate runs as it does when published, with no local mode and no dev login
      Then it exits 0
      And no user from the issuer "http://localhost:7430/realms/factory" exists
      And the user "kc-1" is still an owner but not a product owner
      And no user is a product owner

    @ac-3 @db @regression
    Scenario: In a published factory, only seed-owner's product-owner word makes a product owner
      When the migrate job runs seed-owner with "issuer=https://id.example.com/realms/factory subject=kc-2"
      Then it exits 0
      And the user "kc-2" is an owner but not a product owner
      And no user is a product owner

    @ac-3 @regression
    Scenario: The published AppHost gives migrate neither local mode nor a dev login
      When the AppHost is published
      Then the migrate it publishes has no local mode
      And the migrate it publishes has no dev login
