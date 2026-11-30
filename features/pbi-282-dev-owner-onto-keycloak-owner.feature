@pbi-282
Feature: Migrate moves the dev owner onto the Keycloak owner, and the provider column goes
  Step 9 of the control plane redesign (2026-11-07 design, §08 and §12) finishes the cut-over to sign-in through
  one issuer. Since step 5, the local factory has had two owners. The dev owner comes from FACTORY_DEV_LOGIN and
  holds the owner's GitHub login. The realm's test owner is known by the Keycloak realm's issuer and a subject,
  and has no GitHub login. Two users can't share a login. So migrate run locally now moves the login onto the
  Keycloak owner and deletes the dev owner, all in one transaction. After that, the owner's /approve comments
  and changes-requested reviews still count, and the person who signs in through Keycloak is the one GitHub
  knows. Anything the dev owner signed off, answered or set is credited to the Keycloak owner, so nothing in
  the factory's history points at a user who is gone.
  With the dev owner gone, nothing knows a user by a provider any more. So the provider column is dropped,
  and seed-owner takes only an issuer.
  Scenarios tagged @db need Postgres, which each test starts for itself.

  Rule: Migrate run locally leaves one owner, the Keycloak owner, holding the owner's GitHub login

    @ac-1 @db
    Scenario: Migrate moves the dev owner's GitHub login onto the Keycloak owner and deletes the dev owner
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner holds the GitHub login "octo" and the realm's test owner has none
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And the realm's test owner holds the GitHub login "octo"
      And the realm's test owner is an owner and a product owner
      And no dev owner exists
      And exactly one user holds the GitHub login "octo"

    @ac-1 @db
    Scenario: On a fresh database, migrate gives the dev login to the Keycloak owner and adds no dev owner
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And the realm's test owner holds the GitHub login "octo"
      And the realm's test owner is an owner and a product owner
      And no dev owner exists

    @ac-1 @db
    Scenario: Running migrate again leaves the login on the Keycloak owner and adds no dev owner
      Given migrate has run locally with the dev login "octo" and pinned ports
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And exactly one user holds the GitHub login "octo"
      And the realm's test owner holds the GitHub login "octo"
      And no dev owner exists

    @ac-1 @db
    Scenario: The dev owner's login moves even when it was stored in another case
      Given a database that migrate set up locally before this change, with the dev login "Octo" and pinned ports
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And exactly one user holds the GitHub login "octo", ignoring case
      And that user is the realm's test owner
      And no dev owner exists

    @ac-1 @db
    Scenario: Under floating ports, the login moves onto the owner from the issuer Keycloak names
      Given a database that migrate set up locally before this change, with the dev login "octo"
      And Keycloak answers on a port other than 7430, and its realm names its issuer on that port
      When migrate runs locally with the dev login "octo" and floating ports
      Then it exits 0
      And the realm's test owner from the issuer Keycloak named holds the GitHub login "octo"
      And no dev owner exists

  Rule: What the dev owner did is credited to the Keycloak owner, so deleting the dev owner loses nothing

    @ac-1 @db
    Scenario: The dev owner's sign-offs, answers, overrides and accepted rewrites become the Keycloak owner's
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner signed off the scenarios of item "Totals"
      And the dev owner answered a question on item "Totals"
      And the dev owner set an override and cleared another
      And the dev owner accepted a proposed rewrite of item "Totals"
      And the dev owner added the user "kim" as an operator
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits 0
      And no dev owner exists
      And the scenarios of item "Totals" were signed off by the realm's test owner
      And the question on item "Totals" was answered by the realm's test owner
      And both overrides name the realm's test owner where they named the dev owner
      And the proposed rewrite of item "Totals" was accepted by the realm's test owner
      And the user "kim" was added by the realm's test owner

  Rule: The move happens in one transaction, so a failure leaves the dev owner as it was

    @ac-1 @db
    Scenario: When deleting the dev owner fails, the dev owner keeps its login and nothing moves
      Given a database that migrate set up locally before this change, with the dev login "octo" and pinned ports
      And the dev owner signed off the scenarios of item "Totals"
      And deleting the dev owner will fail
      When migrate runs locally with the dev login "octo" and pinned ports
      Then it exits with an error
      And the dev owner still holds the GitHub login "octo" and is an owner and a product owner
      And the realm's test owner has no GitHub login
      And the scenarios of item "Totals" were still signed off by the dev owner

  Rule: After the move, the owner's GitHub comments and reviews still count

    @ac-1 @db
    Scenario: The owner's /approve comment signs off scenarios after the move
      Given migrate has run locally with the dev login "octo" and pinned ports
      And item "Totals" waits for scenario sign-off
      When GitHub delivers a comment "/approve" by "octo" on item "Totals"'s issue and the worker applies it
      Then the scenarios of item "Totals" are signed off by the realm's test owner
      And no refusal reply is posted on the issue

    @ac-1 @db
    Scenario: The owner's changes-requested review still counts after the move
      Given migrate has run locally with the dev login "octo" and pinned ports
      And item "Totals" is in review on PR 57
      When "octo" requests changes on PR 57
      Then the factory counts the review and sends item "Totals" back to address it
      And the user the factory knows as "octo" is the realm's test owner

  Rule: Users are known only by issuer and subject, so the provider column is gone

    @ac-2 @db
    Scenario: After migrate, a user has no provider
      When migrate runs on an empty database
      Then it exits 0
      And the user table has no provider column
      And every user must have an issuer and a subject

    @ac-2 @db
    Scenario: seed-owner refuses an owner named by a provider, and names issuer=
      When the migrate job runs seed-owner with "provider=google subject=g-7 email=me@example.com product-owner"
      Then it exits 1 naming "issuer="
      And no user "g-7" exists

    @ac-2 @db
    Scenario: seed-owner still adds a first owner from an issuer
      When the migrate job runs seed-owner with "issuer=https://id.example.com/realms/factory subject=kc-9 product-owner"
      Then it exits 0
      And the user "kc-9" is an owner and a product owner
      And the user table has no provider column

    @ac-2
    Scenario: No factory code reads a user's provider
      When I search the factory's code, its scripts and its test harness for a user's provider
      Then nothing outside the database migrations names it
