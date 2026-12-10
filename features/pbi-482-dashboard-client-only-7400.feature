@pbi-482
Feature: Keycloak's dashboard client sends people back only to 7400
  Step 5a (#169) let the realm import's `dashboard` client send people back to both 7403 and 7400, so that
  sign-in kept working when the BFF moved. The cut-over (step 9a, #281) moved the BFF from 7403 to 7400, and
  since then nothing listens on 7403. But the client still lets Keycloak send a signed-in person, or a person
  who just signed out, to 7403, and still trusts 7403 as a web origin. Anything that later listened on 7403
  would be handed people's sign-ins. So the client now names only 7400: its redirect URIs, its web origins
  and its post-logout redirect URIs. Signing in at http://localhost:7400/auth/login keeps working.
  Scenarios without a tag read the realm import the AppHost gives Keycloak, so CI and cells run them. The
  scenarios tagged @local need Docker, the Aspire CLI and the owner's secrets, so the owner runs them and the
  PR records the run.

  Rule: The dashboard client's sign-in redirects name only 7400

    @ac-1
    Scenario: Every sign-in redirect address of the dashboard client is on port 7400
      When I read the realm import the AppHost gives Keycloak
      Then the "dashboard" client has at least one sign-in redirect address
      And every sign-in redirect address of the "dashboard" client is on "http://localhost:7400"

    @ac-1
    Scenario: The dashboard client no longer accepts sign-in redirects to 7403
      When I read the realm import the AppHost gives Keycloak
      Then the "dashboard" client doesn't accept sign-in redirects to "http://localhost:7403"

    @ac-1 @regression
    Scenario: No sign-in redirect address of the dashboard client lets in any port
      When I read the realm import the AppHost gives Keycloak
      Then no sign-in redirect address of the "dashboard" client is a wildcard that matches any host or port

    @ac-1 @local @serial
    Scenario: Keycloak refuses to start sign-in for the dashboard client with a redirect back to 7403
      Given "aspire run" is up
      When a browser starts sign-in for the "dashboard" client with a redirect back to "http://localhost:7403"
      Then Keycloak refuses with an invalid redirect error

  Rule: The dashboard client trusts only 7400 as a web origin

    @ac-1
    Scenario: Every web origin of the dashboard client is http://localhost:7400
      When I read the realm import the AppHost gives Keycloak
      Then the "dashboard" client has at least one web origin
      And every web origin of the "dashboard" client is "http://localhost:7400"

    @ac-1
    Scenario: The dashboard client doesn't trust 7403 or every origin
      When I read the realm import the AppHost gives Keycloak
      Then no web origin of the "dashboard" client is "http://localhost:7403"
      And no web origin of the "dashboard" client is a wildcard that trusts every origin

  Rule: The dashboard client sends people back after sign-out only to 7400

    @ac-1
    Scenario: Every post-logout redirect address of the dashboard client is on port 7400
      When I read the realm import the AppHost gives Keycloak
      Then the "dashboard" client has at least one post-logout redirect address
      And every post-logout redirect address of the "dashboard" client is on "http://localhost:7400"

    @ac-1
    Scenario: The dashboard client no longer sends people to 7403 after sign-out
      When I read the realm import the AppHost gives Keycloak
      Then the "dashboard" client doesn't accept post-logout redirects to "http://localhost:7403"

    @ac-1 @local @serial
    Scenario: Keycloak won't send a person who signs out of the dashboard client to 7403
      Given "aspire run" is up
      And the test owner is signed in through the "dashboard" client
      When the browser asks Keycloak to sign the test owner out and send them back to "http://localhost:7403"
      Then Keycloak refuses with an invalid redirect error

  Rule: Signing in through Keycloak at 7400 still works

    @ac-2 @regression
    Scenario: The dashboard client still accepts the BFF's callback on 7400
      When I read the realm import the AppHost gives Keycloak
      Then the "dashboard" client accepts sign-in redirects to "http://localhost:7400/auth/callback"
      And the "dashboard" client accepts post-logout redirects to "http://localhost:7400"

    @ac-2 @regression @local @serial
    Scenario: Keycloak still starts sign-in for the dashboard client with a redirect back to 7400
      Given "aspire run" is up
      When a browser starts sign-in for the "dashboard" client with a redirect back to "http://localhost:7400"
      Then Keycloak shows its sign-in page rather than an invalid redirect error

    @ac-2 @regression @local @serial
    Scenario: The test owner signs in through Keycloak at http://localhost:7400/auth/login
      Given "aspire run" is up
      When I open "http://localhost:7400/auth/login" with no session
      Then I'm sent to Keycloak's sign-in page on port 7430
      When I sign in there as the test owner
      Then I'm back on "http://localhost:7400" signed in
      And the Floor shows

    @ac-2 @regression @local @serial
    Scenario: Keycloak refuses the test owner's wrong password and leaves them signed out at 7400
      Given "aspire run" is up
      When I open "http://localhost:7400/auth/login" with no session
      And I sign in on Keycloak's sign-in page as the test owner with a wrong password
      Then Keycloak shows its sign-in page again with an error
      And "http://localhost:7400" holds no session for the browser
